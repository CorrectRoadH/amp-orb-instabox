import { randomUUID } from "node:crypto";
import { sendJobEvent, type JobProgress } from "./job-event.js";
import { accountAutoSuspend, accounts, baseSnapshots, hash, orbPolicy, owner, projectStem, readyNewest, snapshotPrefix, types } from "./config.js";
import { CommandError, Deadline, Instabox, type Box, type Size, type Snapshot } from "./instabox.js";

const starting = new Set(["creating", "starting", "resuming"]);
const settling = new Set([...starting, "suspending", "stopping"]);

export function dispatchDeadline(operation: string, snapshotId?: string, now?: number): Deadline {
  return new Deadline(operation === "pause" && snapshotId ? 580_000 : 280_000, now);
}

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error(key + " is required");
  return value;
}

function log(message: string): void {
  process.stdout.write(message + "\n");
}

function verifyBox(boxes: Box[], name: string, id: string): Box | undefined {
  const box = boxes.find(candidate => candidate.name === name);
  if (box && (box.metadata?.["managed-by"] !== owner || box.metadata?.["orb-id"] !== id)) {
    throw new Error("Sandbox " + name + " exists with different ownership metadata");
  }
  return box;
}

async function lookup(instabox: Instabox, name: string, id: string): Promise<Box | undefined> {
  return verifyBox(await instabox.boxes(), name, id);
}

interface HealthyClient {
  client: Instabox;
  boxCount: number;
}

async function lookupAcross(clients: Instabox[], name: string, id: string): Promise<{ box?: Box; client?: Instabox; healthy: HealthyClient[] }> {
  const results = await Promise.allSettled(clients.map(client => client.boxes()));
  const healthy: HealthyClient[] = [];
  let found: { box: Box; client: Instabox } | undefined;
  let firstError: unknown;
  for (let i = 0; i < clients.length; i++) {
    const result = results[i];
    if (result.status === "rejected") {
      firstError ??= result.reason;
      if (clients.length > 1) {
        log("Skipping account " + clients[i].account.name + " during lookup: " + (result.reason instanceof Error ? result.reason.message : "unknown error"));
      }
      continue;
    }
    const box = verifyBox(result.value, name, id);
    healthy.push({ client: clients[i], boxCount: result.value.length });
    if (box && !found) found = { box, client: clients[i] };
  }
  if (!healthy.length && firstError) throw firstError;
  return { box: found?.box, client: found?.client, healthy };
}

async function settle(instabox: Instabox, box: Box, name: string, orbId: string): Promise<Box | undefined> {
  log("Waiting for " + name + " (" + box.state + ")");
  if (starting.has(box.state)) {
    try {
      await instabox.call(["wait", box.id], "wait");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const current = await lookup(instabox, name, orbId);
      if (!current || current.state !== box.state) return current;
      throw error;
    }
  } else {
    await instabox.deadline.poll();
  }
  return lookup(instabox, name, orbId);
}

function selectSource(snapshots: Snapshot[], env: NodeJS.ProcessEnv, imageRef: string): { source?: Snapshot; hasProjectSnapshot: boolean } {
  const prefix = env.ORB_SNAPSHOT_ID && snapshotPrefix(env.ORB_SNAPSHOT_ID);
  const saved = prefix ? readyNewest(snapshots.filter(snapshot => projectStem(snapshot.name) === prefix)) : undefined;
  if (saved) return { source: saved, hasProjectSnapshot: true };
  return { source: readyNewest(baseSnapshots(snapshots, imageRef)), hasProjectSnapshot: false };
}

async function createOnClient(
  instabox: Instabox,
  env: NodeJS.ProcessEnv,
  name: string,
  orbId: string,
  size: Size,
  source: Snapshot,
  failedId?: string,
): Promise<void> {
  const locked = source.sizeLocked && source.defaultSpec;
  if (locked && (locked.vcpus !== size.vcpus || locked.memMiB !== size.memMiB)) {
    log("Snapshot size is locked at " + locked.vcpus + " vCPU / " + locked.memMiB + " MiB");
  }

  const sizeFlags = source.sizeLocked ? [] : ["--vcpus", String(size.vcpus), "--mem-mib", String(size.memMiB)];
  const key = orbId + "-" + source.id + (failedId ? "-" + hash(failedId, 12) : "");
  const create = (idempotencyKey: string) => {
    const readyTimeout = Math.max(1, Math.floor(instabox.deadline.remaining(240_000) / 1000));
    return instabox.call([
      "create", "--name", name, "--snapshot", source.id, "--user", "user", ...sizeFlags,
      "--auto-suspend", accountAutoSuspend(instabox.account, env), "--meta", "managed-by=" + owner,
      "--meta", "orb-id=" + orbId, "--no-vault", ...orbPolicy(env),
      "--ready-timeout", readyTimeout + "s", "--idempotency-key", idempotencyKey,
    ], "create");
  };
  log("Creating " + name + " from " + source.name + " on " + instabox.account.name);
  try {
    await create(key);
  } catch (error) {
    if (!(error instanceof CommandError) || (!error.conflict && error.exitCode !== 4)) throw error;
    if (await lookup(instabox, name, orbId)) return;
    if (error.exitCode !== 4) throw error;
    log("Retrying create for " + name + " on " + instabox.account.name + " after exit 4 and missing sandbox");
    await create(key + "-" + hash(randomUUID(), 12));
  }
}

async function createAcross(
  healthy: HealthyClient[],
  env: NodeJS.ProcessEnv,
  name: string,
  orbId: string,
  size: Size,
  progress: JobProgress,
  failedId?: string,
): Promise<Instabox> {
  const imageRef = requireEnv(env, "ORB_IMAGE");
  const results = await Promise.allSettled(healthy.map(entry => entry.client.snapshots()));
  const candidates: Array<{ client: Instabox; source: Snapshot; hasProjectSnapshot: boolean; boxCount: number }> = [];
  let firstError: unknown;
  for (let i = 0; i < healthy.length; i++) {
    const result = results[i];
    if (result.status === "rejected") {
      firstError ??= result.reason;
      if (healthy.length > 1) log("Skipping account " + healthy[i].client.account.name + " during snapshot lookup");
      continue;
    }
    const { source, hasProjectSnapshot } = selectSource(result.value, env, imageRef);
    if (!source) {
      if (healthy.length > 1) log("Account " + healthy[i].client.account.name + " has no ready base snapshot for ORB_IMAGE");
      continue;
    }
    candidates.push({ client: healthy[i].client, source, hasProjectSnapshot, boxCount: healthy[i].boxCount });
  }
  if (!candidates.length) {
    if (firstError && healthy.length === 1) throw firstError;
    throw new Error("No ready base snapshot for ORB_IMAGE. Run amp-orb-instabox image sync --image REF");
  }

  candidates.sort((a, b) => Number(b.hasProjectSnapshot) - Number(a.hasProjectSnapshot) || a.boxCount - b.boxCount);

  let lastLimitError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      await createOnClient(candidate.client, env, name, orbId, size, candidate.source, failedId);
      progress.account = candidate.client.account.name;
      progress.path = candidate.hasProjectSnapshot ? "created_project" : "created_base";
      return candidate.client;
    } catch (error) {
      if (error instanceof CommandError && error.limited && i + 1 < candidates.length) {
        lastLimitError = error;
        log("Account " + candidate.client.account.name + " reached its limit (" + error.message + "), trying next account");
        continue;
      }
      throw error;
    }
  }
  throw lastLimitError;
}

async function spawn(clients: Instabox[], env: NodeJS.ProcessEnv, name: string, orbId: string, progress: JobProgress): Promise<void> {
  const token = requireEnv(env, "ORB_TOKEN");
  const type = env.ORB_TYPE || "default";
  const sizes = types(env.AOI_TYPES);
  if (!Object.hasOwn(sizes, type)) throw new Error("Unknown ORB_TYPE " + type + ". Known types: " + Object.keys(sizes).join(", "));
  const initial = await lookupAcross(clients, name, orbId);
  let box = initial.box;
  let active = initial.client;
  if (active) progress.account = active.account.name;
  const healthy = initial.healthy;
  let failedId: string | undefined;
  let created = false;
  while (box?.state !== "running") {
    if (!box) {
      if (created) throw new Error("Sandbox disappeared after create: " + name);
      created = true;
      const targets = active ? [{ client: active, boxCount: 0 }] : healthy;
      active = await createAcross(targets, env, name, orbId, sizes[type], progress, failedId);
    } else if (box.state === "error") {
      if (created) throw new Error("New sandbox entered error state: " + name);
      log("Removing failed sandbox " + name);
      failedId = box.id;
      await active!.removeBox(box.id);
    } else if (box.state === "suspended" || box.state === "stopped") {
      const action = box.state === "suspended" ? "resume" : "start";
      if (!created) progress.path = action === "resume" ? "resumed" : "started";
      log(action + " " + name);
      await active!.call([action, box.id, "--no-vault"], action);
    } else if (settling.has(box.state)) {
      box = await settle(active!, box, name, orbId);
      continue;
    } else {
      throw new Error("Unsupported sandbox state: " + box.state);
    }
    box = await lookup(active!, name, orbId);
  }

  if (progress.path === "none") progress.path = "running";
  log("Preparing " + name);
  await active!.exec(box.id, 'test "$(id -un)" = user && sudo -n hostname localhost && sudo -n mkdir -p /home/user && sudo -n chown user /home/user && test -w /home/user');
  log("Starting bootstrap for " + name);
  await active!.exec(box.id, "cd /home/user && HOME=/home/user exec /usr/local/bin/amp orb bootstrap >>/home/user/.amp-bootstrap.log 2>&1", {
    ORB_TOKEN: token,
    ...(env.AMP_URL ? { AMP_URL: env.AMP_URL } : {}),
  });
}

async function save(instabox: Instabox, box: Box, snapshotId: string, progress: JobProgress): Promise<void> {
  const limit = new Deadline(instabox.deadline.remaining(480_000));
  const snapshotCli = new Instabox(limit, instabox.account, instabox.env);
  const prefix = snapshotPrefix(snapshotId);
  const name = prefix + Math.floor(Date.now() / 1000);
  let snapshots = await snapshotCli.snapshots();
  if (!snapshots.some(snapshot => snapshot.name === name)) {
    log("Saving " + name);
    try {
      await snapshotCli.call(["snapshot", "save", box.id, "--name", name, "--no-wait"], "snapshot save");
    } catch (error) {
      if (!(error instanceof CommandError && error.conflict)) throw error;
    }
  }

  while (true) {
    snapshots = await snapshotCli.snapshots();
    const saved = snapshots.find(snapshot => snapshot.name === name);
    if (saved?.status === "ready") break;
    if (saved && !["pending", "creating"].includes(saved.status)) {
      throw new Error("Snapshot " + name + " entered state " + saved.status);
    }
    await limit.poll();
  }

  progress.path = "snapshot_saved";
  const matching = snapshots.filter(snapshot => projectStem(snapshot.name) === prefix);
  const keep = readyNewest(matching);
  for (const snapshot of matching) {
    if (snapshot.id !== keep?.id && snapshot.name < name && snapshot.status !== "pending" && snapshot.status !== "creating") {
      log("Removing old snapshot " + snapshot.name);
      await instabox.removeSnapshot(snapshot.id);
    }
  }
}

export async function dispatch(env: NodeJS.ProcessEnv): Promise<void> {
  const op = requireEnv(env, "ORB_OPERATION");
  if (op !== "spawn" && op !== "pause" && op !== "delete") throw new Error("Unknown ORB_OPERATION: " + op);
  const url = env.AOI_METRICS_URL;
  const progress: JobProgress = { account: "", path: "none" };
  if (!url) return dispatchOperation(op, env, progress);

  const started = performance.now();
  let outcome: "success" | "failure" | "limited" = "success";
  try {
    await dispatchOperation(op, env, progress);
  } catch (error) {
    outcome = error instanceof CommandError && error.limited ? "limited" : "failure";
    throw error;
  } finally {
    await sendJobEvent(url, {
      operation: op, outcome, durationSeconds: (performance.now() - started) / 1000, ...progress,
    });
  }
}

async function dispatchOperation(op: string, env: NodeJS.ProcessEnv, progress: JobProgress): Promise<void> {
  const orbId = requireEnv(env, "ORB_ID");
  const name = orbId.toLowerCase();
  if (!/^amp-[a-z0-9][a-z0-9-]{0,58}$/.test(name)) throw new Error("ORB_ID must be a valid amp- sandbox name");
  const deadline = dispatchDeadline(op, env.ORB_SNAPSHOT_ID);
  const clients = accounts(env).map(account => new Instabox(deadline, account, env));
  if (op === "spawn") return spawn(clients, env, name, orbId, progress);

  const located = await lookupAcross(clients, name, orbId);
  let box = located.box;
  const instabox = located.client;
  if (instabox) progress.account = instabox.account.name;
  if (op === "delete") {
    if (box && instabox) {
      progress.path = "deleted";
      log("Deleting " + name);
      await instabox.removeBox(box.id);
    } else {
      progress.path = "missing";
    }
    return;
  }

  if (!box || !instabox) return;
  while (box && settling.has(box.state)) box = await settle(instabox, box, name, orbId);
  if (!box) return;
  if (!["running", "suspended", "stopped"].includes(box.state)) {
    throw new Error("Cannot pause sandbox in state: " + box.state);
  }
  if (env.ORB_SNAPSHOT_ID) {
    // instabox refuses to save a paused sandbox (409): wake it, save, pause again.
    if (box.state === "suspended") {
      log("Resuming " + name + " to save its snapshot");
      await instabox.call(["resume", box.id, "--no-vault"], "resume");
      box = { ...box, state: "running" };
    }
    await save(instabox, box, env.ORB_SNAPSHOT_ID, progress);
  }
  if (box.state === "running") {
    if (!env.ORB_SNAPSHOT_ID) progress.path = "suspended";
    log("Suspending " + name);
    await instabox.call(["suspend", box.id], "suspend");
  } else if (!env.ORB_SNAPSHOT_ID) {
    progress.path = "already_paused";
  }
}
