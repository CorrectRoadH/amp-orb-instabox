import { randomUUID } from "node:crypto";
import { z } from "zod";
import setupScript from "../base/setup.sh";
import { baseSnapshotName, baseSnapshots, defaultImage, missingAmpDomains, orbPolicy, owner, projectStem, readyNewest, snapshotPrefix, types } from "./config.js";
import { command, CommandError, Deadline, Instabox, sizeSchema } from "./instabox.js";

function log(message: string): void {
  process.stdout.write(message + "\n");
}

type Built = "built" | "unavailable";

// Template mode: replay the image on a lean template (see base/setup.sh).
async function buildFromTemplate(instabox: Instabox, env: NodeJS.ProcessEnv, pinned: string, name: string, template: string): Promise<Built> {
  // Named by digest: a builder left by a crashed run is found and replaced.
  const builder = "aoi-build-" + pinned.split("@sha256:")[1].slice(0, 12);
  const size = types(env.AOI_TYPES).default;
  const stale = (await instabox.boxes()).find(candidate => candidate.name === builder && candidate.metadata?.["build-run"] === builder);
  if (stale) {
    log("Removing stale builder " + builder);
    await instabox.removeBox(stale.id);
  }
  log("Building " + name + " on template " + template + " in " + builder);
  try {
    await instabox.call([
      "create", "--name", builder, "--template", template, "--user", "user",
      "--vcpus", String(size.vcpus), "--mem-mib", String(size.memMiB),
      "--auto-suspend", env.AOI_AUTO_SUSPEND || "0", "--meta", "managed-by=" + owner, "--meta", "build-run=" + builder,
      "--no-vault", "--secrets", "none", "--ready-timeout", "5m",
    ], "create builder");
  } catch (error) {
    if (error instanceof CommandError && /template_not_allowed|spec_not_allowed/.test(error.diagnostic)) {
      log("Template " + template + " is not available on this plan");
      return "unavailable";
    }
    throw error;
  }
  try {
    const box = (await instabox.boxes()).find(candidate => candidate.name === builder && candidate.metadata?.["build-run"] === builder);
    if (!box) throw new Error("Could not find builder sandbox " + builder);
    const encoded = Buffer.from(setupScript).toString("base64");
    await instabox.exec(box.id, "echo " + encoded + " | base64 -d > /tmp/aoi-base.sh");
    const job = z.object({ jobId: z.string().min(1) }).parse(await instabox.call([
      "exec", box.id, "--background", "--env", "AOI_IMAGE=" + pinned, "--",
      "sudo -n --preserve-env=AOI_IMAGE bash /tmp/aoi-base.sh",
    ], "start base setup"));
    try {
      await instabox.call(["jobs", "wait", box.id, job.jobId], "base setup");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const logs = await command("instabox", ["jobs", "logs", box.id, job.jobId], "base setup logs", instabox.deadline.remaining(60_000), "text").catch(() => "");
      process.stdout.write(String(logs).split("\n").slice(-40).join("\n") + "\n");
      if (error.exitCode === 3) return "unavailable";
      throw new Error("Base setup failed with exit " + error.exitCode);
    }
    log("Stopping " + builder + " and saving " + name);
    await instabox.call(["stop", box.id], "stop builder");
    await instabox.call(["snapshot", "save", box.id, "--name", name, "--description", "amp-orb-instabox base from " + pinned + " on " + template], "snapshot save");
    return "built";
  } finally {
    const box = (await instabox.boxes()).find(candidate => candidate.name === builder && candidate.metadata?.["build-run"] === builder);
    if (box) await instabox.removeBox(box.id);
  }
}

export async function syncImage(ref: string, env: NodeJS.ProcessEnv): Promise<void> {
  const deadline = new Deadline(60 * 60_000);
  const instabox = new Instabox(deadline);
  const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(
    await command("crane", ["digest", "--platform", "linux/amd64", "--", ref], "resolve OCI image digest", deadline.remaining(60_000), "text"),
  );
  // Pin to the manifest just resolved, even if its tag moves.
  const pinned = ref.split("@")[0] + "@" + digest;
  const template = env.AOI_BASE_TEMPLATE ?? "minimal";
  const existing = baseSnapshots(await instabox.snapshots(), ref);
  const isReady = (candidate: string) => existing.some(snapshot => snapshot.name === candidate && snapshot.status === "ready");

  let name = template === "none" ? undefined : baseSnapshotName(ref, digest, template);
  if (name && !isReady(name) && await buildFromTemplate(instabox, env, pinned, name, template) === "unavailable") {
    log("Falling back to snapshot import");
    name = undefined;
  }
  if (!name) {
    name = baseSnapshotName(ref, digest);
    if (!isReady(name)) {
      log("Importing " + name);
      const result = z.object({ verified: z.literal(true), digest: z.string().optional() }).parse(
        await instabox.call(["snapshot", "import", pinned, "--name", name, "--no-entrypoint", "--platform", "linux/amd64"], "snapshot import"),
      );
      log("Verified " + (result.digest || digest));
    }
  }

  const ready = baseSnapshots(await instabox.snapshots(), ref);
  if (!ready.some(snapshot => snapshot.name === name && snapshot.status === "ready")) {
    throw new Error("Imported base snapshot is not ready: " + name);
  }
  for (const snapshot of existing) {
    if (snapshot.name !== name && snapshot.status === "ready") {
      await instabox.removeSnapshot(snapshot.id);
    }
  }
  log("Base snapshot is ready: " + name);
}

const ampSnapshots = z.array(z.object({ snapshotId: z.string().min(1) }));

export async function prune(projects: string[]): Promise<void> {
  const deadline = new Deadline(280_000);
  const instabox = new Instabox(deadline);
  if (projects.length) {
    // Gather the full inventory before performing any deletions.
    const live = new Set<string>();
    for (const project of projects) {
      const result = await command("amp", ["projects", "snapshots", "list", "--json", "--", project], "list Amp project snapshots", deadline.remaining());
      const parsed = ampSnapshots.safeParse(result);
      if (!parsed.success) throw new Error("Unexpected Amp project snapshot JSON. Prune aborted before deletion");
      for (const snapshot of parsed.data) live.add(snapshotPrefix(snapshot.snapshotId));
    }
    for (const snapshot of await instabox.snapshots()) {
      const prefix = projectStem(snapshot.name);
      if (prefix && !live.has(prefix) && snapshot.status === "ready") {
        log("Removing unreferenced project snapshot " + snapshot.name);
        await instabox.removeSnapshot(snapshot.id);
      }
    }
  } else {
    log("AOI_PROJECTS is empty; skipping project snapshots");
  }
  for (const box of await instabox.boxes()) {
    if (box.metadata?.["managed-by"] === owner && box.state === "error") {
      log("Removing failed sandbox " + box.name);
      await instabox.removeBox(box.id);
    }
  }
}

const usageSchema = z.object({
  org: z.object({ id: z.string(), tier: z.string() }),
});
const workspaceSchema = z.object({
  orgs: z.array(z.object({ id: z.string(), allowedSpecs: z.array(sizeSchema) })),
});

const requiredScopes = [
  "machines:read", "machines:write", "machines:delete",
  "images:read", "images:write", "images:delete",
];
const keysSchema = z.object({
  keys: z.array(z.object({ prefix: z.string().min(1), scopes: z.array(z.string()) })),
});

async function verifyScopes(instabox: Instabox, key: string, orgId: string): Promise<string[]> {
  let result: unknown;
  try {
    result = await instabox.call(["keys", "ls", "--org", orgId], "keys ls");
  } catch (error) {
    if (!(error instanceof CommandError && error.exitCode === 3)) throw error;
    log("Signing in to Instabox locally enables key scope inspection. Check write/delete scopes in the dashboard");
    return [];
  }
  const keys = keysSchema.parse(result).keys.filter(candidate => key.startsWith("ibk_" + candidate.prefix));
  if (keys.length !== 1) {
    log("API key scope inventory did not identify this key. Check its write/delete scopes in the dashboard");
    return [];
  }
  const missing = requiredScopes.filter(scope => !keys[0].scopes.includes(scope));
  if (!missing.length) log("All required API key scopes are present");
  return missing.map(scope => "Missing Instabox API key scope " + scope);
}

const guestCheck = [
  'test "$(id -un)" = user',
  "sudo -n true",
  "test -x /usr/local/bin/amp",
  "command -v node >/dev/null",
  "command -v tmux >/dev/null",
  'version=$(git --version | cut -d" " -f3) && test -n "$version"',
  'test "$(printf "%s\\n" 2.34 "$version" | sort -V | head -n1)" = 2.34',
].join(" && ");

export async function doctor(env: NodeJS.ProcessEnv, checkOnly: boolean): Promise<void> {
  if (!env.INSTABOX_API_KEY) throw new Error("INSTABOX_API_KEY is required");
  const deadline = new Deadline(280_000);
  const instabox = new Instabox(deadline);
  const { org } = usageSchema.parse(await instabox.call(["usage"], "usage"));
  const { orgs } = workspaceSchema.parse(await instabox.call(["workspace", "ls"], "workspace ls"));
  const workspace = orgs.find(candidate => candidate.id === org.id);
  if (!workspace) throw new Error("Current workspace is missing from instabox workspace ls");
  const problems: string[] = [];
  log("Instabox plan: " + org.tier);
  if (org.tier.toLowerCase() === "free") {
    log("Free plan requires AOI_AUTO_SUSPEND=30m and allows idle pauses");
    if ((env.AOI_AUTO_SUSPEND || "0") !== "30m") problems.push("Set AOI_AUTO_SUSPEND=30m on the free plan");
  }
  for (const [name, size] of Object.entries(types(env.AOI_TYPES))) {
    if (!workspace.allowedSpecs.some(spec => spec.vcpus === size.vcpus && spec.memMiB === size.memMiB)) {
      problems.push("ORB_TYPE " + name + " is unavailable on the current plan");
    }
  }
  for (const domain of missingAmpDomains(env)) problems.push("AOI_ALLOW_DOMAINS lacks " + domain + ", which orbs need");
  const ref = env.ORB_IMAGE || defaultImage;
  const source = readyNewest(baseSnapshots(await instabox.snapshots(), ref));
  if (!source) problems.push("No ready base snapshot. Run amp-orb-instabox image sync");
  await instabox.boxes();
  log("Machine and snapshot read access verified");
  problems.push(...await verifyScopes(instabox, env.INSTABOX_API_KEY, org.id));
  if (problems.length) throw new Error(problems.join(". "));
  if (checkOnly || !source) return;

  const name = "aoi-doctor-" + randomUUID();
  const probe = new Instabox(new Deadline(deadline.remaining() - 30_000));
  const marker = "doctor-run=" + name;
  try {
    await probe.call([
      "create", "--name", name, "--snapshot", source.id, "--user", "user",
      "--meta", marker, "--no-vault", ...orbPolicy(env), "--auto-suspend", env.AOI_AUTO_SUSPEND || "0",
      "--ready-timeout", "3m",
    ], "create doctor sandbox");
    const box = (await probe.boxes()).find(candidate => candidate.name === name && candidate.metadata?.["doctor-run"] === name);
    if (!box) throw new Error("Could not find the doctor sandbox");
    await probe.exec(box.id, guestCheck);
    log("Guest user, passwordless sudo, Git, Amp, Node and tmux verified");
  } finally {
    const box = (await instabox.boxes()).find(candidate => candidate.name === name && candidate.metadata?.["doctor-run"] === name);
    if (box) await instabox.removeBox(box.id);
  }
}
