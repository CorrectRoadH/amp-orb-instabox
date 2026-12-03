import { randomUUID } from "node:crypto";
import { z } from "zod";
import { baseName, baseSnapshots, defaultImage, owner, projectStem, readyNewest, snapshotPrefix, types } from "./config.js";
import { command, CommandError, Deadline, Instabox, sizeSchema } from "./instabox.js";

function log(message: string): void {
  process.stdout.write(message + "\n");
}

export async function syncImage(ref: string): Promise<void> {
  const deadline = new Deadline(45 * 60_000);
  const instabox = new Instabox(deadline);
  const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(
    await command("crane", ["digest", "--platform", "linux/amd64", "--", ref], "resolve OCI image digest", deadline.remaining(60_000), "text"),
  );
  const name = baseName(ref) + "-" + digest.slice(7, 19);
  const existing = baseSnapshots(await instabox.snapshots(), ref);
  if (!existing.some(snapshot => snapshot.name === name && snapshot.status === "ready")) {
    // Pin the import to the manifest just resolved, even if its tag moves.
    const pinned = ref.split("@")[0] + "@" + digest;
    log("Importing " + name);
    const result = z.object({ verified: z.literal(true), digest: z.literal(digest) }).parse(
      await instabox.call(["snapshot", "import", pinned, "--name", name, "--no-entrypoint", "--platform", "linux/amd64"], "snapshot import"),
    );
    log("Verified " + result.digest);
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
      "--meta", marker, "--no-vault", "--secrets", "none", "--auto-suspend", env.AOI_AUTO_SUSPEND || "0",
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
