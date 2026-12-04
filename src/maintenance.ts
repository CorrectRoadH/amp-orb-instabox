import { randomUUID } from "node:crypto";
import { z } from "zod";
import { accountAutoSuspend, accounts, baseSnapshotName, baseSnapshots, defaultImage, missingAmpDomains, orbPolicy, orbSnapshotOwner, owner, projectStem, readyNewest, snapshotPrefix, types, type Account } from "./config.js";
import { evictIdleOrb } from "./hibernate.js";
import { command, CommandError, Deadline, Instabox, sizeSchema, type Snapshot } from "./instabox.js";

function log(message: string, prefix = ""): void {
  process.stdout.write(prefix + message + "\n");
}

async function importBaseImage(
  instabox: Instabox, pinned: string, name: string, existing: Snapshot[], prefix: string,
): Promise<CommandError | undefined> {
  const builderName = "aoi-import-" + randomUUID();
  log("Importing " + name, prefix);
  let importReturned = false;
  try {
    const result = await instabox.call([
      "snapshot", "import", pinned, "--name", name, "--builder-name", builderName, "--no-entrypoint", "--platform", "linux/amd64",
    ], "snapshot import", instabox.deadline.remaining() - 30_000);
    importReturned = true;
    z.object({ verified: z.literal(true) }).parse(result);
    if (!(await instabox.snapshots()).some(snapshot => snapshot.name === name && snapshot.status === "ready")) {
      throw new Error("Imported base snapshot is not ready: " + name);
    }
  } catch (error) {
    const known = new Set(existing.map(snapshot => snapshot.id));
    const builder = (await instabox.boxes()).find(box => box.name === builderName);
    if (builder) await instabox.removeBox(builder.id);
    for (const snapshot of await instabox.snapshots()) {
      if (snapshot.name === name && snapshot.status !== "ready" && !known.has(snapshot.id)) {
        await instabox.removeSnapshot(snapshot.id);
      }
    }
    if (!importReturned && error instanceof CommandError && error.limited) return error;
    throw error;
  }
  log("Verified " + pinned, prefix);
}

async function syncAccountImage(instabox: Instabox, ref: string, pinned: string, digest: string, prefix: string): Promise<void> {
  const existing = baseSnapshots(await instabox.snapshots(), ref);
  const name = baseSnapshotName(ref, digest);
  if (existing.some(snapshot => snapshot.name === name && snapshot.status === "ready")) {
    log("Base snapshot is ready: " + name, prefix);
    return;
  }

  let limit = await importBaseImage(instabox, pinned, name, existing, prefix);
  if (limit && await evictIdleOrb([{ client: instabox, boxes: [] }], { preserveOrbSnapshots: true })) {
    limit = await importBaseImage(instabox, pinned, name, existing, prefix);
  }
  if (limit) {
    log("Deferred image sync on " + instabox.account.name + ": " + limit.message, prefix);
    return;
  }

  for (const snapshot of existing) {
    if (snapshot.name !== name && snapshot.status === "ready") {
      await instabox.removeSnapshot(snapshot.id);
    }
  }
  log("Base snapshot is ready: " + name, prefix);
}

export async function syncImage(ref: string, env: NodeJS.ProcessEnv): Promise<void> {
  const accountList = accounts(env);
  const deadline = new Deadline(60 * 60_000);
  const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(
    await command("crane", ["digest", "--platform", "linux/amd64", "--", ref], "resolve OCI image digest", deadline.remaining(60_000), "text", env),
  );
  // Pin to the manifest just resolved, even if its tag moves.
  const pinned = ref.split("@")[0] + "@" + digest;
  const multi = accountList.length > 1;
  const failures: string[] = [];
  for (const account of accountList) {
    const prefix = multi ? "[" + account.name + "] " : "";
    const instabox = new Instabox(new Deadline(60 * 60_000), account, env);
    try {
      await syncAccountImage(instabox, ref, pinned, digest, prefix);
    } catch (error) {
      if (!multi) throw error;
      const message = error instanceof Error ? error.message : "Unknown failure";
      log("Sync failed: " + message, prefix);
      failures.push(account.name + ": " + message);
    }
  }
  if (failures.length) throw new Error("image sync failed for " + failures.join("; "));
}

const ampSnapshots = z.array(z.object({ snapshotId: z.string().min(1) }));

export async function prune(projects: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const deadline = new Deadline(280_000);
  const live = new Set<string>();
  if (projects.length) {
    // Gather the full inventory before performing any deletions.
    for (const project of projects) {
      const result = await command("amp", ["projects", "snapshots", "list", "--json", "--", project], "list Amp project snapshots", deadline.remaining(), "json", env);
      const parsed = ampSnapshots.safeParse(result);
      if (!parsed.success) throw new Error("Unexpected Amp project snapshot JSON. Prune aborted before deletion");
      for (const snapshot of parsed.data) live.add(snapshotPrefix(snapshot.snapshotId));
    }
  } else {
    log("AOI_PROJECTS is empty; skipping project snapshots");
  }

  const accountList = accounts(env);
  const multi = accountList.length > 1;
  for (const account of accountList) {
    const prefix = multi ? "[" + account.name + "] " : "";
    const instabox = new Instabox(deadline, account, env);
    const boxes = await instabox.boxes();
    const running = new Map(boxes.filter(box => box.state === "running" &&
      box.metadata?.["managed-by"] === owner && !box.operationId && box.runStartedAt)
      .map(box => [box.name, Date.parse(box.runStartedAt ?? "")]));
    if (projects.length || running.size) {
      for (const snapshot of await instabox.snapshots()) {
        const stem = projectStem(snapshot.name);
        const orb = orbSnapshotOwner(snapshot.name);
        const started = orb ? running.get(orb) : undefined;
        if (started !== undefined && Date.parse(snapshot.createdAt) < started) {
          log("Removing restored orb snapshot " + snapshot.name, prefix);
          await instabox.removeSnapshot(snapshot.id);
        } else if (projects.length && stem && !live.has(stem) && snapshot.status === "ready") {
          log("Removing unreferenced project snapshot " + snapshot.name, prefix);
          await instabox.removeSnapshot(snapshot.id);
        }
      }
    }
    for (const box of boxes) {
      if (box.metadata?.["managed-by"] === owner && box.state === "error") {
        log("Removing failed sandbox " + box.name, prefix);
        await instabox.removeBox(box.id);
      }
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

async function verifyScopes(instabox: Instabox, key: string, orgId: string, prefix: string): Promise<string[]> {
  let result: unknown;
  try {
    result = await instabox.call(["keys", "ls", "--org", orgId], "keys ls");
  } catch (error) {
    if (!(error instanceof CommandError && error.exitCode === 3)) throw error;
    log("Signing in to Instabox locally enables key scope inspection. Check write/delete scopes in the dashboard", prefix);
    return [];
  }
  const keys = keysSchema.parse(result).keys.filter(candidate => key.startsWith("ibk_" + candidate.prefix));
  if (keys.length !== 1) {
    log("API key scope inventory did not identify this key. Check its write/delete scopes in the dashboard", prefix);
    return [];
  }
  const missing = requiredScopes.filter(scope => !keys[0].scopes.includes(scope));
  if (!missing.length) log("All required API key scopes are present", prefix);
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

async function doctorAccount(account: Account, env: NodeJS.ProcessEnv, checkOnly: boolean, multi: boolean): Promise<void> {
  const prefix = multi ? "[" + account.name + "] " : "";
  if (multi && account.proxy) log("Proxy configured", prefix);
  const deadline = new Deadline(280_000);
  const instabox = new Instabox(deadline, account, env);
  const { org } = usageSchema.parse(await instabox.call(["usage"], "usage"));
  const { orgs } = workspaceSchema.parse(await instabox.call(["workspace", "ls"], "workspace ls"));
  const workspace = orgs.find(candidate => candidate.id === org.id);
  if (!workspace) throw new Error("Current workspace is missing from instabox workspace ls");
  const problems: string[] = [];
  const autoSuspend = accountAutoSuspend(account, env);
  log("Instabox plan: " + org.tier, prefix);
  if (org.tier.toLowerCase() === "free") {
    log("Free plan requires AOI_AUTO_SUSPEND=30m and allows idle pauses", prefix);
    if (autoSuspend !== "30m") problems.push("Set AOI_AUTO_SUSPEND=30m on the free plan");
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
  log("Machine and snapshot read access verified", prefix);
  problems.push(...await verifyScopes(instabox, account.apiKey, org.id, prefix));
  if (problems.length) throw new Error(problems.join(". "));
  if (checkOnly || !source) return;

  const name = "aoi-doctor-" + randomUUID();
  const probe = new Instabox(new Deadline(deadline.remaining() - 30_000), account, env);
  const marker = "doctor-run=" + name;
  try {
    await probe.call([
      "create", "--name", name, "--snapshot", source.id, "--user", "user",
      "--meta", marker, "--no-vault", ...orbPolicy(env), "--auto-suspend", autoSuspend,
      "--ready-timeout", "3m",
    ], "create doctor sandbox");
    const box = (await probe.boxes()).find(candidate => candidate.name === name && candidate.metadata?.["doctor-run"] === name);
    if (!box) throw new Error("Could not find the doctor sandbox");
    await probe.exec(box.id, guestCheck);
    log("Guest user, passwordless sudo, Git, Amp, Node and tmux verified", prefix);
  } finally {
    const box = (await instabox.boxes()).find(candidate => candidate.name === name && candidate.metadata?.["doctor-run"] === name);
    if (box) await instabox.removeBox(box.id);
  }
}

export async function doctor(env: NodeJS.ProcessEnv, checkOnly: boolean): Promise<void> {
  const accountList = accounts(env);
  const multi = accountList.length > 1;
  const failures: string[] = [];
  for (const account of accountList) {
    try {
      await doctorAccount(account, env, checkOnly, multi);
    } catch (error) {
      if (!multi) throw error;
      const message = error instanceof Error ? error.message : "Unknown failure";
      log("Doctor failed: " + message, "[" + account.name + "] ");
      failures.push(account.name + ": " + message);
    }
  }
  if (failures.length) throw new Error("doctor failed for " + failures.join("; "));
}
