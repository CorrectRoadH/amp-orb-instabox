import { execFile } from "node:child_process";
import { mkdtemp, copyFile, chmod, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
}
function list(...states: string[]): Step {
  return { starts: ["ls"], output: states.map(box) };
}
function snapshots(...values: unknown[]): Step {
  return { starts: ["snapshot", "ls"], output: values };
}

let buildFolder: string;
let executable: string;
let folder: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  buildFolder = await mkdtemp(join(tmpdir(), "aoi-build-"));
  executable = join(buildFolder, "dispatch.mjs");
  await build({ entryPoints: ["src/cli.ts"], bundle: true, platform: "node", target: "node20", format: "esm", loader: { ".sh": "text" }, outfile: executable });
  await chmod(executable, 0o755);
});
afterAll(async () => { await rm(buildFolder, { recursive: true, force: true }); });
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "aoi-test-"));
  const fake = join(folder, "instabox");
  await copyFile("test/fake-instabox.cjs", fake);
  await chmod(fake, 0o755);
  env = {
    PATH: folder + delimiter + process.env.PATH,
    FAKE_LOG: join(folder, "calls.jsonl"),
    FAKE_STEPS: join(folder, "steps.json"),
    AOI_ACCOUNTS: JSON.stringify([{ name: "default", apiKey: "ibk_test" }]),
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
    ], { ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: id, NODE_OPTIONS: "--require=" + clock });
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
    ], { ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: id, NODE_OPTIONS: "--require=" + clock });
  });

  it.each(["pause", "delete"])("makes %s of a missing sandbox a no-op", async op => {
    await run([list()], { ORB_OPERATION: op, ORB_SNAPSHOT_ID: "project" });
  });

  it("removes the sandbox by id and tolerates a concurrent deletion", async () => {
    await run([list("suspending"), { starts: ["rm", "--yes", "m_orb"], exit: 4 }], { ORB_OPERATION: "delete" });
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
      { starts: ["snapshot", "import", image + "@" + digest, "--name", name], output: { digest, verified: true } },
      snapshots(base, snapshot("sn_new", name)),
      { starts: ["snapshot", "rm", "--yes", "sn_base"] },
    ], { AOI_BASE_TEMPLATE: "none" }, ["image", "sync", "--image", image]);
    await run([snapshots(snapshot("sn_new", name)), snapshots(snapshot("sn_new", name))],
      { AOI_BASE_TEMPLATE: "none" }, ["image", "sync", "--image", image]);
  });

  it("keeps the old image when import verification fails", async () => {
    const digest = "sha256:" + "a".repeat(64);
    await fakeOutput("crane", digest + "\n");
    await script([snapshots(base), { starts: ["snapshot", "import"], output: { digest, verified: false } }]);
    await expect(exec(executable, ["image", "sync", "--image", image], { env: { ...env, AOI_BASE_TEMPLATE: "none" } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("verified") });
    expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
  });

  const digest = "sha256:" + "b".repeat(64);
  const templateName = baseName(image) + "-bbbbbbbbbbbb-t-minimal";
  const importName = baseName(image) + "-bbbbbbbbbbbb";
  const buildName = "aoi-build-bbbbbbbbbbbb";
  function builder(state = "running") {
    return { starts: ["ls"], output: [{ id: "m_build", name: buildName, state, metadata: { "build-run": buildName } }] };
  }
  async function templateRun(steps: Step[]) {
    await fakeOutput("crane", digest + "\n");
    return run(steps, {}, ["image", "sync", "--image", image]);
  }
  async function templateFail(steps: Step[]) {
    await fakeOutput("crane", digest + "\n");
    await script(steps);
    return exec(executable, ["image", "sync", "--image", image], { env });
  }

  it("builds the base on the minimal template and removes the builder", async () => {
    const calls = await templateRun([
      snapshots(base),
      list(),
      { starts: ["create", "--name", buildName, "--template", "minimal", "--user", "user"] },
      builder(),
      { starts: ["exec", "m_build"] },
      { starts: ["exec", "m_build", "--background", "--env", "AOI_IMAGE=" + image + "@" + digest], output: { jobId: "j1" } },
      { starts: ["jobs", "wait", "m_build", "j1"] },
      { starts: ["stop", "m_build"] },
      { starts: ["snapshot", "save", "m_build", "--name", templateName] },
      builder("stopped"),
      { starts: ["rm", "--yes", "m_build"] },
      snapshots(base, snapshot("sn_tpl", templateName)),
      { starts: ["snapshot", "rm", "--yes", "sn_base"] },
    ]);
    expect(calls[2]).toEqual(expect.arrayContaining(["--secrets", "none", "--no-vault"]));
    expect(calls[4].at(-1)).toMatch(/^echo [A-Za-z0-9+\/=]+ \| base64 -d > \/tmp\/aoi-base.sh$/);
  });

  it("falls back to snapshot import when the plan cannot use the template", async () => {
    await templateRun([
      snapshots(),
      builder("error"),
      { starts: ["rm", "--yes", "m_build"] },
      { starts: ["create", "--name", buildName], exit: 1, output: { error: { code: "template_not_allowed" } } },
      { starts: ["snapshot", "import", image + "@" + digest, "--name", importName], output: { digest, verified: true } },
      snapshots(snapshot("sn_new", importName)),
    ]);
  });

  it("falls back to snapshot import when setup reports a different distribution", async () => {
    await templateRun([
      snapshots(),
      list(),
      { starts: ["create", "--name", buildName] },
      builder(),
      { starts: ["exec", "m_build"] },
      { starts: ["exec", "m_build", "--background"], output: { jobId: "j1" } },
      { starts: ["jobs", "wait", "m_build", "j1"], exit: 3 },
      { starts: ["jobs", "logs", "m_build", "j1"] },
      builder(),
      { starts: ["rm", "--yes", "m_build"] },
      { starts: ["snapshot", "import", image + "@" + digest, "--name", importName], output: { digest, verified: true } },
      snapshots(snapshot("sn_new", importName)),
    ]);
  });

  it("fails and still removes the builder when setup fails", async () => {
    await expect(templateFail([
      snapshots(base),
      list(),
      { starts: ["create", "--name", buildName] },
      builder(),
      { starts: ["exec", "m_build"] },
      { starts: ["exec", "m_build", "--background"], output: { jobId: "j1" } },
      { starts: ["jobs", "wait", "m_build", "j1"], exit: 1 },
      { starts: ["jobs", "logs", "m_build", "j1"] },
      builder(),
      { starts: ["rm", "--yes", "m_build"] },
    ])).rejects.toMatchObject({ stderr: expect.stringContaining("Base setup failed") });
    expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n").at(-1)).toContain("rm");
  });

  it("preserves referenced project snapshots and removes owned failed sandboxes", async () => {
    await fakeOutput("amp", JSON.stringify([{ snapshotId: "referenced/project" }]));
    await run([
      snapshots(base, snapshot("sn_live", snapshotPrefix("referenced/project") + "1767225600"),
        snapshot("sn_old", snapshotPrefix("old/project") + "1767225600")),
      { starts: ["snapshot", "rm", "--yes", "sn_old"] },
      { starts: ["ls"], output: [box("error"), { ...box("error"), id: "m_other", metadata: {} }] },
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

describe("multi-account and per-key proxy", () => {
  const orbName = orbId.toLowerCase();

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
    const twoAccounts = JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two" }]);
    await runMulti({
      ibk_one: [list()],
      ibk_two: [list("running"), { starts: ["suspend", "m_orb"] }],
    }, { AOI_ACCOUNTS: twoAccounts, ORB_OPERATION: "pause" });

    await runMulti({
      ibk_one: [list()],
      ibk_two: [list("suspended"), { starts: ["rm", "--yes", "m_orb"] }],
    }, { AOI_ACCOUNTS: twoAccounts, ORB_OPERATION: "delete" });
  });

  it("surfaces the normal limit error when every account is full", async () => {
    const routesFile = join(folder, "routes.json");
    await writeFile(routesFile, JSON.stringify({
      ibk_one: [list(), snapshots(base), { starts: ["create"], exit: 75 }],
      ibk_two: [list(), snapshots(base), { starts: ["create"], exit: 75 }],
    }));
    await expect(exec(executable, [], {
      env: { ...env, FAKE_ROUTES: routesFile, AOI_ACCOUNTS: JSON.stringify([{ apiKey: "ibk_one" }, { apiKey: "ibk_two" }]) },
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
    }, { AOI_ACCOUNTS: inline, AOI_BASE_TEMPLATE: "none" }, ["image", "sync", "--image", image]);
  });
});
