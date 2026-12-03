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
  await build({ entryPoints: ["src/cli.ts"], bundle: true, platform: "node", target: "node20", format: "esm", outfile: executable });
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
    ], {}, ["image", "sync", "--image", image]);
    await run([snapshots(snapshot("sn_new", name)), snapshots(snapshot("sn_new", name))],
      {}, ["image", "sync", "--image", image]);
  });

  it("keeps the old image when import verification fails", async () => {
    const digest = "sha256:" + "a".repeat(64);
    await fakeOutput("crane", digest + "\n");
    await script([snapshots(base), { starts: ["snapshot", "import"], output: { digest, verified: false } }]);
    await expect(exec(executable, ["image", "sync", "--image", image], { env }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("verified") });
    expect((await readFile(join(folder, "calls.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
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
    const config = { INSTABOX_API_KEY: "ibk_test", AOI_TYPES: configuredSizes };
    await script(steps);
    await expect(exec(executable, ["doctor", "--check-only"], { env: { ...env, ...config } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("AOI_AUTO_SUSPEND=30m") });
    await run(steps, { ...config, AOI_AUTO_SUSPEND: "30m" }, ["doctor", "--check-only"]);
  });
});
