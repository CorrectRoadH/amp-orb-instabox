import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, copyFile, chmod, readFile, writeFile, rm } from "node:fs/promises";
import { join, delimiter } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { baseName, snapshotPrefix } from "../src/config.js";
import { dispatchDeadline } from "../src/dispatch.js";
import { command } from "../src/instabox.js";

const exec = promisify(execFile);
const orbId = "amp-Thread";
const image = "example.org/orb:latest";

function box(state: string) {
  return { id: "m_orb", name: orbId.toLowerCase(), state, metadata: { "managed-by": "amp-orb-instabox", "orb-id": orbId } };
}
function snapshot(id: string, name: string, status = "ready", createdAt = "2026-01-01T00:00:00Z") {
  return { id, name, status, createdAt };
}
const base = snapshot("sn_base", baseName(image));
const prepare = [{ starts: ["exec", "m_orb"] }, { starts: ["exec", "m_orb", "--background"] }];
interface Step {
  starts: string[];
  output?: unknown;
  exit?: number;
  hang?: boolean;
  stderr?: string;
  idempotencyKey?: string;
  advanceClock?: boolean;
}
function list(...states: string[]): Step {
  return { starts: ["ls"], output: states.map(box) };
}
function snapshots(...values: unknown[]): Step {
  return { starts: ["snapshot", "ls"], output: values };
}

const tmp = "/tmp/agent-runs/amp-orb-instabox/impl-sync-limits";
let buildFolder: string;
let executable: string;
let folder: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  await mkdir(tmp, { recursive: true });
  buildFolder = await mkdtemp(join(tmp, "aoi-build-"));
  executable = join(buildFolder, "dispatch.mjs");
  await build({ entryPoints: ["src/cli.ts"], bundle: true, platform: "node", target: "node20", format: "esm", loader: { ".sh": "text" }, outfile: executable });
  await chmod(executable, 0o755);
});
afterAll(async () => { await rm(buildFolder, { recursive: true, force: true }); });
beforeEach(async () => {
  folder = await mkdtemp(join(tmp, "aoi-test-"));
  const fake = join(folder, "instabox");
  await copyFile("test/fake-instabox.cjs", fake);
  await chmod(fake, 0o755);
  env = {
    PATH: folder + delimiter + process.env.PATH,
    FAKE_LOG: join(folder, "calls.jsonl"),
    FAKE_STEPS: join(folder, "steps.json"),
    AOI_ACCOUNTS: JSON.stringify([{ name: "default", apiKey: "ibk_test", pause: "suspend" }]),
    ORB_OPERATION: "spawn",
    ORB_ID: orbId,
    ORB_IMAGE: image,
    ORB_TOKEN: "test-token",
    AMP_URL: "https://amp.example",
  };
});
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

async function script(steps: Step[]): Promise<void> {
  await writeFile(join(folder, "steps.json"), JSON.stringify(steps));
  await writeFile(join(folder, "calls.jsonl"), "");
}
async function run(steps: Step[], overrides: NodeJS.ProcessEnv = {}, args: string[] = []) {
  await script(steps);
  const child = await exec(executable, args, { env: { ...env, ...overrides }, timeout: 10_000 });
  const records = await readFile(join(folder, "calls.jsonl"), "utf8");
  const calls: string[][] = records.trim() ? records.trim().split("\n").map(line => JSON.parse(line)) : [];
  expect(calls).toHaveLength(steps.length);
  expect(child.stdout).not.toContain("test-token");
  expect(child.stderr).not.toContain("test-token");
  return calls;
}

describe("spawn", () => {
  const originalKey = orbId + "-sn_base";
  const missingMachine = { starts: ["create"], exit: 4, stderr: "machine not found" };
  const staleCreate = { ...missingMachine, idempotencyKey: originalKey };

  it("retries a stale create key once with a fresh suffix", async () => {
    const calls = await run([
      list(), snapshots(base), staleCreate, list(), { starts: ["create"] }, list("running"), ...prepare,
    ]);
    expect(calls[4][calls[4].indexOf("--idempotency-key") + 1]).toMatch(new RegExp("^" + originalKey + "-[0-9a-f]{12}$"));
  });

  it("propagates exit 4 if the fresh create key also fails", async () => {
    const steps = [list(), snapshots(base), staleCreate, list(), missingMachine];
    await script(steps);
    await expect(exec(executable, [], { env })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("instabox create exited 4"),
    });
    const records = await readFile(join(folder, "calls.jsonl"), "utf8");
    expect(records.trim().split("\n")).toHaveLength(steps.length);
  });

  it("uses a matching sandbox discovered after a create exit 4", async () => {
    await run([list(), snapshots(base), staleCreate, list("running"), list("running"), ...prepare]);
  });

  it("creates a missing sandbox with a configured size and bootstraps detached", async () => {
    const calls = await run([list(), snapshots(base), { starts: ["create"] }, list("running"), ...prepare], { ORB_TYPE: "small" });
    expect(calls[2]).toEqual(expect.arrayContaining([
      "--name", "amp-thread", "--snapshot", "sn_base", "--user", "user",
      "--vcpus", "2", "--mem-mib", "4096", "managed-by=amp-orb-instabox", "orb-id=amp-Thread",
      "--no-vault", "none", "--ready-timeout", "240s", "--idempotency-key", orbId + "-sn_base",
    ]));
    expect(calls[2][calls[2].indexOf("--auto-suspend") + 1]).toBe("0");
    expect(calls[5]).toEqual(expect.arrayContaining(["ORB_TOKEN=test-token", "AMP_URL=https://amp.example"]));
    expect(calls[5].at(-1)).toContain("exec /usr/local/bin/amp orb bootstrap");
  });

  it("passes Secrets and network policy to the orb sandbox", async () => {
    const calls = await run([list(), snapshots(base), { starts: ["create"] }, list("running"), ...prepare],
      { AOI_SECRETS: "OPENAI,GH", AOI_ALLOW_DOMAINS: "ampcode.com, *.ampcode.com ,github.com" });
    expect(calls[2]).toEqual(expect.arrayContaining(["--secrets", "OPENAI,GH"]));
    expect(calls[2].filter((_, i) => calls[2][i - 1] === "--allow-domain")).toEqual(["ampcode.com", "*.ampcode.com", "github.com"]);
  });

  it("starts from a template-built base snapshot", async () => {
    const built = snapshot("sn_tpl", baseName(image) + "-cccccccccccc-t-minimal", "ready", "2026-02-01T00:00:00Z");
    const calls = await run([list(), snapshots(base, built), { starts: ["create"] }, list("running"), ...prepare]);
    expect(calls[2]).toContain("sn_tpl");
  });

  it("returns an actionable error when the base snapshot is missing", async () => {
    await script([list(), snapshots()]);
    await expect(exec(executable, [], { env })).rejects.toMatchObject({ stderr: expect.stringContaining("image sync") });
  });

  it("chooses the newest ready project snapshot and lets a locked source select the size", async () => {
    const prefix = snapshotPrefix("project/branch");
    const current = {
      ...snapshot("sn_current", prefix + "1767312000", "ready", "2026-01-02T00:00:00Z"),
      sizeLocked: true,
      defaultSpec: { vcpus: 4, memMiB: 8192 },
    };
    const calls = await run([
      list(),
      snapshots(base, current, snapshot("sn_old", prefix + "1767225600"),
        snapshot("sn_pending", prefix + "1767398400", "pending", "2026-01-03T00:00:00Z")),
      { starts: ["create"] }, list("running"), ...prepare,
    ], { ORB_SNAPSHOT_ID: "project/branch", ORB_TYPE: "small", AOI_AUTO_SUSPEND: "30m" });
    expect(calls[2]).toContain("sn_current");
    expect(calls[2]).toContain("30m");
    expect(calls[2]).not.toContain("--vcpus");
  });

  it.each([
    ["suspended", "resume"],
    ["stopped", "start"],
    ["creating", "wait"],
    ["starting", "wait"],
    ["resuming", "wait"],
  ])("handles %s with %s", async (state, action) => {
    await run([list(state), { starts: [action, "m_orb"] }, list("running"), ...prepare]);
  });

  it.each([["suspending", "suspended", "resume"], ["stopping", "stopped", "start"]])(
    "polls when %s until %s", async (state, settled, action) => {
      await run([list(state), list(settled), { starts: [action, "m_orb"] }, list("running"), ...prepare]);
    },
  );

  it("uses the running sandbox without restarting it", async () => {
    await run([list("running"), ...prepare]);
  });

  it("deletes an errored sandbox before recreating it", async () => {
    await run([list("error"), { starts: ["rm", "--yes", "m_orb"] }, list(), snapshots(base),
      { starts: ["create"] }, list("running"), ...prepare]);
  });

  it("rejects an unknown ORB_TYPE before calling Instabox", async () => {
    await script([]);
    await expect(exec(executable, [], { env: { ...env, ORB_TYPE: "toString" } }))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/Unknown ORB_TYPE .*default.*xxlarge/) });
    expect(await readFile(join(folder, "calls.jsonl"), "utf8")).toBe("");
  });

  it("passes through exit 75 from create", async () => {
    await script([list(), snapshots(base), { starts: ["create"], exit: 75 }]);
    await expect(exec(executable, [], { env })).rejects.toMatchObject({ code: 75, stderr: expect.stringContaining("no capacity") });
  });
});

describe("pause and delete", () => {
  it("suspends running sandboxes without a snapshot request", async () => {
    await run([list("running"), { starts: ["suspend", "m_orb"] }], { ORB_OPERATION: "pause" });
  });

  it.each(["suspended", "stopped"])("leaves %s sandboxes alone without a snapshot request", async state => {
    await run([list(state)], { ORB_OPERATION: "pause" });
  });

  it("deletes older snapshots only after the new one is ready", async () => {
    const id = "group/branch";
    const prefix = snapshotPrefix(id);
    const old = snapshot("sn_old", prefix + "1767225600");
    const other = snapshot("sn_other", prefix + "feature-1767225600");
    const name = prefix + Math.floor(Date.now() / 1000);
    const recent = snapshot("sn_new", name, "ready", new Date().toISOString());
    // The fake uses a fixed clock so subprocess startup cannot cross a name boundary.
    const clock = join(folder, "clock.cjs");
    await writeFile(clock, "Date.now = () => " + name.slice(prefix.length) + "000;\n");
    const calls = await run([
      list("running"), snapshots(old, other), { starts: ["snapshot", "save", "m_orb", "--name", name] },
      snapshots(old, { ...recent, status: "pending" }, other),
      snapshots(old, recent, other), { starts: ["snapshot", "rm", "--yes", "sn_old"] },
      { starts: ["suspend", "m_orb"] },
    ], { ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: id, AOI_ACCOUNTS: accountsWithPause("hibernate"), NODE_OPTIONS: "--require=" + clock });
    expect(calls[2]).toContain("--no-wait");
  });

  it("resumes a suspended sandbox to save its snapshot, then suspends it again", async () => {
    const id = "group/branch";
    const prefix = snapshotPrefix(id);
    const name = prefix + Math.floor(Date.now() / 1000);
    const clock = join(folder, "clock.cjs");
    await writeFile(clock, "Date.now = () => " + name.slice(prefix.length) + "000;\n");
    const recent = snapshot("sn_new", name, "ready", new Date().toISOString());
    await run([
      list("suspended"), { starts: ["resume", "m_orb"] }, snapshots(),
      { starts: ["snapshot", "save", "m_orb", "--name", name] }, snapshots(recent),
      { starts: ["suspend", "m_orb"] },
    ], { ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: id, AOI_ACCOUNTS: accountsWithPause("hibernate"), NODE_OPTIONS: "--require=" + clock });
  });

  it.each(["pause", "delete"])("makes %s of a missing sandbox a no-op", async op => {
    await run([list(), ...(op === "delete" ? [snapshots()] : [])], { ORB_OPERATION: op, ORB_SNAPSHOT_ID: "project" });
  });

  it("removes the sandbox by id and tolerates a concurrent deletion", async () => {
    await run([list("suspending"), { starts: ["rm", "--yes", "m_orb"], exit: 4 }, snapshots()], { ORB_OPERATION: "delete" });
  });
});

it("bounds and disambiguates sanitized snapshot names", () => {
  expect(snapshotPrefix("Ab_1.2-")).toBe("aoi-snap-Ab_1.2--");
  expect(snapshotPrefix("a+b")).not.toBe(snapshotPrefix("a/b"));
  expect(snapshotPrefix("safe".repeat(100)) + "1234567890123").toMatch(/^[A-Za-z0-9._-]{128}$/);
});

it("uses 5 and 10 minute budgets minus the margin and refuses further calls after expiry", () => {
  const now = performance.now();
  expect(dispatchDeadline("spawn", "id", now).remaining()).toBeGreaterThan(279_900);
  expect(dispatchDeadline("pause", undefined, now).remaining()).toBeLessThanOrEqual(280_000);
  expect(dispatchDeadline("pause", "id", now).remaining()).toBeGreaterThan(579_900);
  expect(dispatchDeadline("pause", "id", now).remaining(480_000)).toBe(480_000);
  expect(() => dispatchDeadline("delete", undefined, now - 281_000).remaining()).toThrow("deadline");
});

it("kills a hung subprocess at its timeout", async () => {
  await expect(command(process.execPath, ["-e", "setInterval(() => {}, 10000)"], "test child", 100))
    .rejects.toThrow("test child exceeded its deadline");
});

async function fakeOutput(program: string, output: string): Promise<void> {
  await writeFile(join(folder, program),
    "#!/usr/bin/env node\nprocess.stdout.write(" + JSON.stringify(output) + ");\n", { mode: 0o755 });
}

describe("maintenance", () => {
  it("imports a pinned base image and retires the old one only after ready verification", async () => {
    const digest = "sha256:" + "a".repeat(64);
    const name = baseName(image) + "-aaaaaaaaaaaa";
    await fakeOutput("crane", digest + "\n");
    await run([
      snapshots(base),
      { starts: ["snapshot", "import", image + "@" + digest, "--name", name], output: { digest: "sha256:" + "c".repeat(64), verified: true } },
      snapshots(base, snapshot("sn_new", name)),
      { starts: ["snapshot", "rm", "--yes", "sn_base"] },
    ], {}, ["image", "sync", "--image", image]);
    await run([snapshots(snapshot("sn_new", name))],
      {}, ["image", "sync", "--image", image]);
  });

  describe("image sync limits", () => {
    const digest = "sha256:" + "a".repeat(64);
    const name = baseName(image) + "-aaaaaaaaaaaa";
    const args = ["image", "sync", "--image", image];
    const limited = { starts: ["snapshot", "import"], exit: 5 };
    const importSucceeded = { starts: ["snapshot", "import"], output: { verified: true } };
    const newBase = snapshot("sn_new", name);
    const hibernateAccount = {
      AOI_ACCOUNTS: JSON.stringify([{ name: "default", apiKey: "ibk_test", pause: "hibernate" }]),
    };
    const failedCleanup = [list(), snapshots(base)];

    beforeEach(async () => fakeOutput("crane", digest + "\n"));

    it("hibernates the oldest eligible orb and retries once while preserving its old snapshot", async () => {
      const older = { ...box("suspended"), updatedAt: "2026-01-02T00:00:00Z" };
      const oldestIneligible = "2026-01-01T00:00:00Z";
      const oldOrb = snapshot("sn_old_orb", "aoi-orb-" + older.name + "-1767000000");
      const savedOrb = snapshot("sn_orb", "aoi-orb-" + older.name + "-1767312000", "ready", "2026-01-02T00:00:01Z");
      const calls = await run([
        snapshots(base, oldOrb), limited, ...failedCleanup,
        { starts: ["ls"], output: [
          { ...box("running"), id: "m_running", updatedAt: oldestIneligible },
          { ...box("stopped"), id: "m_pending", operationId: "op", updatedAt: oldestIneligible },
          { ...box("stopped"), id: "m_unmanaged", metadata: {}, updatedAt: oldestIneligible },
          { ...box("stopped"), id: "m_newer", updatedAt: "2026-01-03T00:00:00Z" },
          { ...older, runStartedAt: "2026-01-02T00:00:00Z" },
        ] },
        { starts: ["resume", "m_orb", "--no-vault"] },
        snapshots(base, oldOrb, savedOrb),
        { starts: ["rm", "--yes", "m_orb"] },
        importSucceeded, snapshots(base, newBase, oldOrb, savedOrb),
        { starts: ["snapshot", "rm", "--yes", "sn_base"] },
      ], hibernateAccount, args);
      const imports = calls.filter(call => call[0] === "snapshot" && call[1] === "import");
      const builders = imports.map(call => call[call.indexOf("--builder-name") + 1]);
      expect(new Set(builders).size).toBe(2);
    });

    it.each([
      { mode: "hibernate", steps: [list("running")] },
      { mode: "suspend", steps: [] },
    ])("defers on a $mode account without eligible eviction", async ({ mode, steps }) => {
      const expected = [snapshots(base), limited, ...failedCleanup, ...steps];
      await script(expected);
      const result = await exec(executable, args, { env: {
        ...env, AOI_ACCOUNTS: JSON.stringify([{ name: "default", apiKey: "ibk_test", pause: mode }]),
      } });
      expect(result.stdout).toContain("Deferred image sync on default: instabox snapshot import exited 5");
      expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n")).toHaveLength(expected.length);
    });

    it("keeps unrelated hibernated state when no snapshot slot can be freed", async () => {
      const orphan = snapshot("sn_orphan", "aoi-orb-amp-orphan-1767000000");
      await script([
        snapshots(base, orphan), limited, list(), snapshots(base, orphan), list("stopped"),
        snapshots(base, orphan),
        { starts: ["usage"], output: { org: { tier: "free" }, limits: { maxSnapshots: 3 } } },
      ]);
      const result = await exec(executable, args, { env: { ...env, ...hibernateAccount } });
      expect(result.stdout).toContain("Deferred image sync on default: instabox snapshot import exited 5");
      expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n")).toHaveLength(7);
    });

    it("defers after one failed retry", async () => {
      const stopped = { ...box("stopped"), runStartedAt: "2026-01-01T00:00:00Z" };
      const saved = snapshot("sn_orb", "aoi-orb-" + stopped.name + "-1767312000", "ready", "2026-01-02T00:00:01Z");
      await script([
        snapshots(base), limited, ...failedCleanup,
        { starts: ["ls"], output: [stopped] }, snapshots(base, saved),
        { starts: ["rm", "--yes", "m_orb"] }, limited, ...failedCleanup,
      ]);
      const result = await exec(executable, args, { env: { ...env, ...hibernateAccount } });
      expect(result.stdout).toContain("Deferred image sync on default: instabox snapshot import exited 5");
    });

    it("keeps ready and preexisting snapshots while cleaning this attempt's leftovers on a non-limit error", async () => {
      const preexisting = snapshot("sn_preexisting", name, "error");
      const expected = [
        snapshots(base, preexisting),
        { starts: ["snapshot", "import"], exit: 7 },
        { starts: ["ls"], output: [
          { id: "m_other_builder", name: "aoi-import-someone-else", state: "stopped" },
          { id: "m_leftover", name: "$importBuilder", state: "stopped" },
        ] },
        { starts: ["rm", "--yes", "m_leftover"] },
        snapshots(base, preexisting, snapshot("sn_leftover", name, "pending"), snapshot("sn_ready", name)),
        { starts: ["snapshot", "rm", "--yes", "sn_leftover"] },
      ];
      await script(expected);
      await expect(exec(executable, args, { env: { ...env, ...hibernateAccount } }))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("instabox snapshot import exited 7") });
      const calls = (await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(calls.map((call, i) => call.slice(0, expected[i]?.starts.length))).toEqual(expected.map(step => step.starts));
    });

    it("keeps the old image when import verification fails", async () => {
      await script([snapshots(base), { starts: ["snapshot", "import"], output: { verified: false } }, ...failedCleanup]);
      await expect(exec(executable, args, { env })).rejects.toMatchObject({ stderr: expect.stringContaining("verified") });
      expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n")).toHaveLength(4);
    });
  });

  it("preserves referenced project snapshots and removes owned failed sandboxes", async () => {
    await fakeOutput("amp", JSON.stringify([{ snapshotId: "referenced/project" }]));
    await run([
      { starts: ["ls"], output: [box("error"), { ...box("error"), id: "m_other", metadata: {} }] },
      snapshots(base, snapshot("sn_live", snapshotPrefix("referenced/project") + "1767225600"),
        snapshot("sn_old", snapshotPrefix("old/project") + "1767225600")),
      { starts: ["snapshot", "rm", "--yes", "sn_old"] },
      { starts: ["rm", "--yes", "m_orb"] },
    ], { AOI_PROJECTS: "my-project" }, ["prune"]);
  });

  it("aborts prune before any Instabox requests when Amp JSON is unexpected", async () => {
    await fakeOutput("amp", JSON.stringify([{ environmentResource: "small" }]));
    await script([]);
    await expect(exec(executable, ["prune"], { env: { ...env, AOI_PROJECTS: "my-project" } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("before deletion") });
    expect(await readFile(join(folder, "calls.jsonl"), "utf8")).toBe("");
  });

  it("uses the current workspace and reports the Free plan's 30m restriction", async () => {
    const configuredSizes = join(folder, "types.json");
    const spec = { vcpus: 4, memMiB: 8192 };
    await writeFile(configuredSizes, JSON.stringify({ default: spec }));
    const steps = [
      { starts: ["usage"], output: { org: { id: "org_free", tier: "free" } } },
      { starts: ["workspace", "ls"], output: { orgs: [{ id: "org_free", allowedSpecs: [spec] }] } },
      snapshots(base), list(),
      { starts: ["keys", "ls", "--org", "org_free"], exit: 3 },
    ];
    const config = { AOI_TYPES: configuredSizes };
    await script(steps);
    await expect(exec(executable, ["doctor", "--check-only"], { env: { ...env, ...config } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("AOI_AUTO_SUSPEND=30m") });
    await run(steps, { ...config, AOI_AUTO_SUSPEND: "30m" }, ["doctor", "--check-only"]);
  });
});

async function runMulti(routes: Record<string, Step[]>, overrides: NodeJS.ProcessEnv = {}, args: string[] = []) {
  const routesFile = join(folder, "routes.json");
  await writeFile(routesFile, JSON.stringify(routes));
  for (const key of Object.keys(routes)) {
    await writeFile(join(folder, "calls.jsonl." + key), "");
  }
  const child = await exec(executable, args, { env: { ...env, FAKE_ROUTES: routesFile, ...overrides }, timeout: 10_000 });
  const logs: Record<string, Array<{ args: string[]; apiKey?: string; httpsProxy?: string; httpProxy?: string; allProxy?: string }>> = {};
  for (const key of Object.keys(routes)) {
    const content = await readFile(join(folder, "calls.jsonl." + key), "utf8").catch(() => "");
    logs[key] = content.trim() ? content.trim().split("\n").map(line => JSON.parse(line)) : [];
    expect(logs[key]).toHaveLength(routes[key].length);
  }
  return { child, logs };
}

describe("multi-account and per-key proxy", () => {
  const orbName = orbId.toLowerCase();


  it("loads ./accounts.json automatically when AOI_ACCOUNTS is unset, and errors when missing", async () => {
    const { AOI_ACCOUNTS: _unused, ...withoutAccounts } = env;
    await expect(exec(executable, ["doctor", "--check-only"], { env: withoutAccounts, cwd: folder }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("accounts.json not found") });

    await writeFile(join(folder, "accounts.json"), JSON.stringify([{ apiKey: "ibk_auto" }]));
    await script([list()]);
    await exec(executable, ["prune"], { env: withoutAccounts, cwd: folder });
  });

  it("passes per-key proxy and autoSuspend from AOI_ACCOUNTS and fails over on free-plan limit", async () => {
    const accountsFile = join(folder, "accounts.json");
    await writeFile(accountsFile, JSON.stringify([
      { name: "free-1", apiKey: "ibk_one", proxy: "http://user:secret@proxy1.test:8080", autoSuspend: "30m" },
      { name: "free-2", apiKey: "ibk_two", proxy: "socks5://127.0.0.1:1081", autoSuspend: "30m" },
    ]));
    const { child, logs } = await runMulti({
      ibk_one: [
        list(),
        snapshots(base),
        { starts: ["create", "--name", orbName], exit: 1, output: { error: { code: "quota_exceeded", message: "Free plan allows at most 1 sandbox" } } },
      ],
      ibk_two: [
        list(),
        snapshots(base),
        { starts: ["create", "--name", orbName, "--snapshot", "sn_base"] },
        list("running"),
        ...prepare,
      ],
    }, { AOI_ACCOUNTS: accountsFile });

    expect(logs.ibk_one[0].httpsProxy).toBe("http://user:secret@proxy1.test:8080");
    expect(logs.ibk_two[0].httpsProxy).toBe("socks5://127.0.0.1:1081");
    expect(logs.ibk_two[0].allProxy).toBe("socks5://127.0.0.1:1081");
    expect(logs.ibk_two[2].args).toEqual(expect.arrayContaining(["--auto-suspend", "30m"]));
    expect(child.stdout).toContain("Account free-1 reached its limit");
    expect(child.stdout).not.toContain("ibk_one");
    expect(child.stdout).not.toContain("secret");
  });

  it("prefers an empty account over one already holding a sandbox when spawning without proxy", async () => {
    const other = { id: "m_other", name: "amp-other", state: "running", metadata: { "managed-by": "amp-orb-instabox", "orb-id": "amp-other" } };
    const { logs } = await runMulti({
      ibk_busy: [{ starts: ["ls"], output: [other] }, snapshots(base)],
      ibk_free: [
        list(),
        snapshots(base),
        { starts: ["create", "--name", orbName, "--snapshot", "sn_base"] },
        list("running"),
        ...prepare,
      ],
    }, { AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_busy" }, { apiKey: "ibk_free" }]) });

    expect(logs.ibk_busy).toHaveLength(2);
    expect(logs.ibk_free[0].httpsProxy).toBeUndefined();
    expect(logs.ibk_free[2].args).toEqual(expect.arrayContaining(["create", "--name", orbName]));
  });

  it("routes pause and delete to the account owning the sandbox", async () => {
    const twoAccounts = JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two", pause: "suspend" }]);
    await runMulti({
      ibk_one: [list()],
      ibk_two: [list("running"), { starts: ["suspend", "m_orb"] }],
    }, { AOI_ACCOUNTS: twoAccounts, ORB_OPERATION: "pause" });

    await runMulti({
      ibk_one: [list(), snapshots()],
      ibk_two: [list("suspended"), { starts: ["rm", "--yes", "m_orb"] }, snapshots()],
    }, { AOI_ACCOUNTS: twoAccounts, ORB_OPERATION: "delete" });
  });

  it("surfaces the normal limit error when every account is full", async () => {
    const routesFile = join(folder, "routes.json");
    await writeFile(routesFile, JSON.stringify({
      ibk_one: [list(), snapshots(base), { starts: ["create"], exit: 75 }],
      ibk_two: [list(), snapshots(base), { starts: ["create"], exit: 75 }],
    }));
    await expect(exec(executable, [], {
      env: { ...env, FAKE_ROUTES: routesFile, AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_one", pause: "suspend" }, { apiKey: "ibk_two", pause: "suspend" }]) },
    })).rejects.toMatchObject({ code: 75, stderr: expect.stringContaining("no capacity") });
  });

  it("syncs base image across all accounts using inline AOI_ACCOUNTS JSON", async () => {
    const digest = "sha256:" + "c".repeat(64);
    const name = baseName(image) + "-cccccccccccc";
    await fakeOutput("crane", digest + "\n");
    const inline = JSON.stringify([
      { name: "acc-1", apiKey: "ibk_one", proxy: "http://proxy1.test:8080" },
      { name: "acc-2", apiKey: "ibk_two", proxy: "http://proxy2.test:8080" },
    ]);
    await runMulti({
      ibk_one: [
        snapshots(),
        { starts: ["snapshot", "import", image + "@" + digest, "--name", name], output: { verified: true } },
        snapshots(snapshot("sn_1", name)),
      ],
      ibk_two: [
        snapshots(),
        { starts: ["snapshot", "import", image + "@" + digest, "--name", name], output: { verified: true } },
        snapshots(snapshot("sn_2", name)),
      ],
    }, { AOI_ACCOUNTS: inline }, ["image", "sync", "--image", image]);
  });
});

describe("dispatch metrics", () => {
  it("reports completed job paths and limited failures without dispatch credentials", async () => {
    const events: unknown[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      events.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(204).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const AOI_METRICS_URL = "http://127.0.0.1:" + address.port;
    try {
      await run([list(), snapshots(base), { starts: ["create"] }, list("running"), ...prepare], { AOI_METRICS_URL });
      await run([list("suspended"), { starts: ["resume"] }, list("running"), ...prepare], { AOI_METRICS_URL });
      const snapshotId = "project";
      // Freeze Date.now in the dispatch child so its generated snapshot name is deterministic.
      const injection = join(folder, "clock.cjs");
      const timestamp = 1767225600;
      await writeFile(injection, "Date.now = () => " + timestamp * 1000);
      await run([list("running"), snapshots(), { starts: ["snapshot", "save"] },
        snapshots(snapshot("saved", snapshotPrefix(snapshotId) + timestamp)), { starts: ["suspend"] }], {
        AOI_METRICS_URL, ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: snapshotId, NODE_OPTIONS: "--require=" + injection,
      });
      await run([list(), snapshots()], { AOI_METRICS_URL, ORB_OPERATION: "delete" });
      await run([list(), snapshots(orbSnapshot), { starts: ["create"] }, list("running"),
        snapshots(orbSnapshot), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }, ...prepare], { AOI_METRICS_URL });
      await run([listing({ ...box("running"), runStartedAt: "2026-01-01T00:00:00Z" }), snapshots(orbSnapshot), removeOrb], {
        AOI_METRICS_URL, ORB_OPERATION: "pause", AOI_ACCOUNTS: accountsWithPause("hibernate"),
      });
      await expect(run([list(), snapshots(base), { starts: ["create"], exit: 75 }], { AOI_METRICS_URL }))
        .rejects.toMatchObject({ code: 75 });

      expect(events).toEqual([
        ["spawn", "success", "default", "created_base"],
        ["spawn", "success", "default", "resumed"],
        ["pause", "success", "default", "snapshot_saved"],
        ["delete", "success", "", "missing"],
        ["spawn", "success", "default", "restored"],
        ["pause", "success", "default", "hibernated"],
        ["spawn", "limited", "", "none"],
      ].map(([operation, outcome, account, path]) => ({
        path: "/events", body: { operation, outcome, account, path, durationSeconds: expect.any(Number) },
      })));
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("preserves output and exit code when the sidecar is unset, unreachable, or stalls", async () => {
    const child = async (url?: string) => {
      await script([{ starts: ["ls"], exit: 75 }]);
      return exec(executable, [], { env: { ...env, AOI_METRICS_URL: url }, timeout: 2500 })
        .catch(({ code, stdout, stderr }) => ({ code, stdout, stderr }));
    };
    const expected = await child();
    expect(expected).toEqual({ code: 75, stdout: "", stderr: expect.stringContaining("instabox ls") });

    const hung = createServer(() => {});
    hung.listen(0, "127.0.0.1");
    await once(hung, "listening");
    const address = hung.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const url = "http://127.0.0.1:" + address.port;
    try {
      expect(await child(url)).toEqual(expected);
    } finally {
      hung.closeAllConnections();
      await new Promise<void>(resolve => hung.close(() => resolve()));
    }
    expect(await child(url)).toEqual(expected);
  });
});

function accountsWithPause(pause?: string): string {
  return JSON.stringify([{ apiKey: "ibk_test", name: "default", pause }]);
}

const orbSnapshotName = "aoi-orb-amp-thread-1767312000";
const orbSnapshot = snapshot("sn_orb", orbSnapshotName, "ready", "2026-01-02T00:00:00Z");
const otherOrbSnapshot = snapshot("sn_other", "aoi-orb-amp-other-1767225600");
const saveOrb: Step = { starts: ["snapshot", "save", "m_orb", "--name", orbSnapshotName, "--no-wait"] };
const suspendOrb: Step = { starts: ["suspend", "m_orb"] };
const removeOrb: Step = { starts: ["rm", "--yes", "m_orb"] };
const usage = (tier: string, maxSnapshots = 5): Step => ({
  starts: ["usage"], output: { org: { tier }, limits: { maxSnapshots } },
});
const listing = (...boxes: object[]): Step => ({ starts: ["ls"], output: boxes });
const copying = listing({ ...box("stopped"), desiredState: "running", operationId: "op_copy" });

async function hibernatePause(steps: Step[], pause: string | undefined = "hibernate", advanceClock = false) {
  const clock = join(folder, "hibernate-clock.cjs");
  await writeFile(clock, [
    "Date.now = () => 1767312000000;",
    ...(advanceClock ? [
      "const realNow = performance.now.bind(performance);",
      "const { existsSync } = require('node:fs');",
      "Object.defineProperty(performance, 'now', { value: () => realNow() + (existsSync(process.env.FAKE_LOG + '.advance') ? 260000 : 0) });",
    ] : []),
  ].join("\n"));
  return run(steps, {
    ORB_OPERATION: "pause",
    AOI_ACCOUNTS: accountsWithPause(pause === "default" ? undefined : pause),
    NODE_OPTIONS: "--require=" + clock,
  });
}

describe("hibernate", () => {
  it.each(["running", "suspended", "stopped"])("saves a %s sandbox and removes it only after ready", async state => {
    const old = snapshot("sn_old", "aoi-orb-amp-thread-1767225600");
    const wake = state === "suspended" ? [{ starts: ["resume", "m_orb", "--no-vault"] }] : [];
    await hibernatePause([
      list(state), ...wake, snapshots(base, old), usage("paid"), saveOrb,
      snapshots(base, old, { ...orbSnapshot, status: "pending" }),
      snapshots(base, old, orbSnapshot), removeOrb, { starts: ["snapshot", "rm", "--yes", "sn_old"] },
    ]);
  });

  it("drops the oldest ready snapshot of an orb without a box to reserve an image-sync slot", async () => {
    const pending = { ...orbSnapshot, id: "sn_pending", name: "aoi-orb-amp-pending-1767225600", status: "pending" };
    const newer = { ...orbSnapshot, id: "sn_newer", name: "aoi-orb-amp-newer-1767312000" };
    const liveByName = snapshot("sn_live_name", "aoi-orb-amp-live-1767139200", "ready", "2025-12-31T00:00:00Z");
    const liveById = snapshot("sn_live_id", "aoi-orb-amp-renamed-1767139200", "ready", "2025-12-31T00:00:00Z");
    const original = [base, newer, pending, liveByName, liveById];
    await hibernatePause([
      list("running"), snapshots(...original, otherOrbSnapshot), usage("free", 7),
      listing(box("running"), { ...box("running"), name: "amp-live", metadata: { "orb-id": "amp-Renamed" } }),
      { starts: ["snapshot", "rm", "--yes", "sn_other"] },
      snapshots(...original), saveOrb, snapshots(...original, orbSnapshot), removeOrb,
    ]);
  });

  it("suspends when the account cannot reserve a snapshot slot without deleting a live orb's snapshot", async () => {
    await hibernatePause([
      list("running"), snapshots(base, otherOrbSnapshot), usage("free", 3),
      listing(box("running"), { ...box("stopped"), name: "amp-other" }), suspendOrb,
    ]);
  });

  it("suspends and preserves a pending snapshot when the copy budget runs out", async () => {
    await hibernatePause([
      list("running"), snapshots(base), usage("free"), saveOrb,
      { ...snapshots({ ...orbSnapshot, status: "pending" }), advanceClock: true }, suspendOrb,
    ], "hibernate", true);
  });

  it("removes a failed snapshot and suspends the box", async () => {
    await hibernatePause([
      list("running"), snapshots(base), usage("free"), saveOrb,
      snapshots({ ...orbSnapshot, status: "error" }), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }, suspendOrb,
    ]);
  });

  it.each(["ready", "pending"])("reuses a fresh %s snapshot without usage or another save", async status => {
    await hibernatePause([
      listing({ ...box("running"), runStartedAt: "2026-01-01T00:00:00Z" }),
      snapshots({ ...orbSnapshot, status }),
      ...(status === "pending" ? [snapshots(orbSnapshot)] : []),
      removeOrb,
    ]);
  });

  it("does not delete the box if the new snapshot name collides with an older run", async () => {
    await hibernatePause([
      listing({ ...box("running"), runStartedAt: orbSnapshot.createdAt }),
      snapshots(orbSnapshot), suspendOrb,
    ]);
  });

  it("reads usage once on default Free mode and suspends in auto on paid", async () => {
    await hibernatePause([list("running"), usage("free"), snapshots(base), saveOrb, snapshots(orbSnapshot), removeOrb], "default");
    await hibernatePause([list("running"), usage("paid"), suspendOrb], "auto");
  });

  it("prefers an orb snapshot over the project snapshot on another account", async () => {
    await runMulti({
      ibk_one: [list(), snapshots(base, snapshot("sn_project", snapshotPrefix("project") + "1767225600"))],
      ibk_two: [
        list(), snapshots(orbSnapshot),
        { starts: ["create", "--name", "amp-thread", "--snapshot", "sn_orb"] }, list("running"),
        snapshots(orbSnapshot, otherOrbSnapshot), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }, ...prepare,
      ],
    }, {
      AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two" }]), ORB_SNAPSHOT_ID: "project",
    });
  });

  it("waits for the pending restore operation without starting the stopped sandbox", async () => {
    await run([
      copying, copying, list("running"), snapshots(orbSnapshot),
      { starts: ["snapshot", "rm", "--yes", "sn_orb"] }, ...prepare,
    ]);
  });

  it("reports that an exit 6 restore is still copying", async () => {
    await script([
      list(), snapshots(orbSnapshot), { starts: ["create"], exit: 6, output: { createRunning: true } },
    ]);
    await expect(exec(executable, [], { env })).rejects.toMatchObject({
      stderr: expect.stringContaining("Restoring hibernated orb amp-thread on default; it is still copying, retry to continue"),
    });
  });

  it("hibernates the oldest eligible idle box and retries create on that account", async () => {
    const idle = { ...box("stopped"), id: "m_idle", name: "amp-idle", updatedAt: "2026-01-01T00:00:00Z" };
    const newer = { ...idle, id: "m_newer", name: "amp-newer", updatedAt: "2026-01-02T00:00:00Z" };
    const operation = { ...idle, name: "amp-copying", operationId: "op_copy" };
    const idleSnapshot = { ...orbSnapshot, id: "sn_idle", name: "aoi-orb-amp-idle-1767312000" };
    const clock = join(folder, "eviction-clock.cjs");
    await writeFile(clock, "Date.now = () => 1767312000000;");
    await run([
      listing(idle, newer, operation), snapshots(orbSnapshot),
      { starts: ["create", "--name", "amp-thread", "--snapshot", "sn_orb"], exit: 5 },
      usage("free", 4), listing(newer, operation, idle), snapshots(orbSnapshot, otherOrbSnapshot, base),
      listing(newer, operation, idle),
      { starts: ["snapshot", "rm", "--yes", "sn_other"] }, snapshots(orbSnapshot, base),
      { starts: ["snapshot", "save", "m_idle", "--name", idleSnapshot.name] }, snapshots(orbSnapshot, base, idleSnapshot),
      { starts: ["rm", "--yes", "m_idle"] },
      { starts: ["create", "--name", "amp-thread", "--snapshot", "sn_orb"] }, list("running"),
      snapshots(orbSnapshot, base, idleSnapshot), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }, ...prepare,
    ], { AOI_ACCOUNTS: accountsWithPause("auto"), NODE_OPTIONS: "--require=" + clock });
  });

  it("reports occupied slots if the only candidate is a suspend account", async () => {
    await script([listing({ ...box("suspended"), name: "amp-occupied" }), snapshots(base), { starts: ["create"], exit: 5 }]);
    await expect(exec(executable, [], { env })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("default: amp-occupied"),
    });
  });

  it("deletes boxes and matching snapshots across accounts", async () => {
    await runMulti({
      ibk_one: [list("running"), removeOrb, snapshots(orbSnapshot, base), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }],
      ibk_two: [list(), snapshots({ ...orbSnapshot, status: "pending" }, otherOrbSnapshot), { starts: ["snapshot", "rm", "--yes", "sn_orb"] }],
    }, {
      AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two" }]), ORB_OPERATION: "delete",
    });
  });

  it("prunes only orb snapshots created before the running box's current run on the same account", async () => {
    const currentRun = snapshot("sn_current_run", "aoi-orb-amp-thread-1767484800", "ready", "2026-01-04T00:00:00Z");
    const timeUnknown = { ...orbSnapshot, id: "sn_no_time", name: "aoi-orb-amp-thread-1767225600", createdAt: undefined };
    const differentOrb = { ...box("running"), name: "amp-different", runStartedAt: "2026-01-03T00:00:00Z" };
    await runMulti({
      ibk_one: [
        listing({ ...box("running"), runStartedAt: "2026-01-03T00:00:00Z" }),
        snapshots(orbSnapshot, currentRun, timeUnknown, otherOrbSnapshot, base),
        { starts: ["snapshot", "rm", "--yes", "sn_orb"] },
      ],
      ibk_two: [listing(box("running"), differentOrb), snapshots(orbSnapshot)],
    }, {
      AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two" }]),
    }, ["prune"]);
  });
});
