import { randomUUID } from "node:crypto";
import { hibernate, orbSnapshots, pauseMode, suspend } from "./hibernate.js";
import { sendJobEvent, type JobProgress } from "./job-event.js";
import { accountAutoSuspend, accounts, baseSnapshots, hash, orbPolicy, owner, projectStem, readyNewest, snapshotPrefix, types } from "./config.js";
import { CommandError, Deadline, Instabox, type Box, type Size, type Snapshot } from "./instabox.js";

const starting = new Set(["creating", "starting", "resuming"]);
const settling = new Set([...starting, "suspending", "stopping"]);

function isSettling(box: Box): boolean {
  return Boolean(box.operationId) || settling.has(box.state);
}

async function removeOrbSnapshots(client: Instabox, name: string): Promise<number> {
  const matching = orbSnapshots(await client.snapshots(), name);
  for (const snapshot of matching) await client.removeSnapshot(snapshot.id);
  return matching.length;
}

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
  boxes: Box[];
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
    healthy.push({ client: clients[i], boxes: result.value });
    if (box && !found) found = { box, client: clients[i] };
  }
  if (!healthy.length && firstError) throw firstError;
  return { box: found?.box, client: found?.client, healthy };
}

async function settle(instabox: Instabox, box: Box, name: string, orbId: string): Promise<Box | undefined> {
  log("Waiting for " + name + " (" + box.state + ")");
  if (!box.operationId && starting.has(box.state)) {
    try {
      await instabox.call(["wait", box.id], "wait");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const current = await lookup(instabox, name, orbId);
      if (!current || current.state !== box.state || current.operationId) return current;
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
    const readyTimeout = Math.max(1, Math.floor((instabox.deadline.remaining(260_000) - 20_000) / 1000));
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

type CreatePath = "restored" | "created_project" | "created_base";

interface CreateCandidate extends HealthyClient {
  source: Snapshot;
  path: CreatePath;
}

function isLimit(error: unknown): error is CommandError {
  return error instanceof CommandError && error.limited;
}

function stillCreating(error: unknown): boolean {
  if (!(error instanceof CommandError) || error.exitCode !== 6) return false;
  // The CLI may send the JSON to stdout or stderr.
  return /"createRunning"\s*:\s*true\b/.test(error.diagnostic);
}

async function idleOrbs(candidates: CreateCandidate[], name: string) {
  const eligible: { candidate: CreateCandidate; box: Box }[] = [];
  for (const candidate of candidates) {
    const { client } = candidate;
    try {
      if (await pauseMode(client) !== "hibernate") continue;
      candidate.boxes = await client.boxes();
    } catch (error) {
      log("Could not inspect " + client.account.name + " for eviction: " + (error instanceof Error ? error.message : "unknown error"));
      continue;
    }
    for (const box of candidate.boxes) {
      if (box.name !== name && box.metadata?.["managed-by"] === owner &&
          (box.state === "suspended" || box.state === "stopped") && !box.operationId) {
        eligible.push({ candidate, box });
      }
    }
  }
  const time = (box: Box) => Date.parse(box.updatedAt ?? "") || Infinity;
  return eligible.sort((a, b) => time(a.box) - time(b.box) || a.box.name.localeCompare(b.box.name));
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
  const results = await Promise.allSettled(healthy.map(entry => entry.client.snapshots()));
  const restores: CreateCandidate[] = [];
  const candidates: CreateCandidate[] = [];
  let firstError: unknown;
  for (const [i, result] of results.entries()) {
    const entry = healthy[i];
    if (result.status === "rejected") {
      firstError ??= result.reason;
      if (healthy.length > 1) log("Skipping account " + entry.client.account.name + " during snapshot lookup");
      continue;
    }
    const restore = readyNewest(orbSnapshots(result.value, name));
    if (restore) {
      restores.push({ ...entry, source: restore, path: "restored" });
      continue;
    }
    const { source, hasProjectSnapshot } = selectSource(result.value, env, env.ORB_IMAGE ?? "");
    if (source) candidates.push({ ...entry, source, path: hasProjectSnapshot ? "created_project" : "created_base" });
  }

  if (restores.length) {
    restores.sort((a, b) => Date.parse(b.source.createdAt) - Date.parse(a.source.createdAt) ||
      b.source.name.localeCompare(a.source.name));
    candidates.splice(0, candidates.length, restores[0]);
  } else {
    requireEnv(env, "ORB_IMAGE");
    candidates.sort((a, b) => Number(b.path === "created_project") - Number(a.path === "created_project") ||
      a.boxes.length - b.boxes.length);
  }
  if (!candidates.length) {
    if (firstError && healthy.length === 1) throw firstError;
    throw new Error("No ready base snapshot for ORB_IMAGE. Run amp-orb-instabox image sync --image REF");
  }

  const create = async ({ client, source, path }: CreateCandidate) => {
    try {
      await createOnClient(client, env, name, orbId, size, source, failedId);
    } catch (error) {
      if (path !== "restored" || !stillCreating(error)) throw error;
      progress.account = client.account.name;
      progress.path = path;
      throw new Error("Restoring hibernated orb " + name + " on " + client.account.name + "; it is still copying, retry to continue");
    }
    progress.account = client.account.name;
    progress.path = path;
    return client;
  };

  let lastLimit: CommandError | undefined;
  for (const candidate of candidates) {
    try {
      return await create(candidate);
    } catch (error) {
      if (!isLimit(error)) throw error;
      lastLimit = error;
      log("Account " + candidate.client.account.name + " reached its limit (" + error.message + ")");
    }
  }

  const [oldest] = await idleOrbs(candidates, name);
  if (oldest) {
    const { candidate, box } = oldest;
    log("Evicting idle orb " + box.name + " from " + candidate.client.account.name);
    if (await hibernate(candidate.client, box, name) === "hibernated") {
      try {
        return await create(candidate);
      } catch (error) {
        if (!isLimit(error)) throw error;
        lastLimit = error;
        candidate.boxes = candidate.boxes.filter(box => box !== oldest.box);
      }
    }
  }
  const occupied = candidates.map(({ client, boxes }) =>
    client.account.name + ": " + (boxes.map(box => box.name).join(", ") || "(none)")).join("; ");
  throw new CommandError((lastLimit?.message ?? "Instabox limit reached") + ". Sandboxes by account: " + occupied,
    lastLimit?.exitCode ?? 5, false, "", true);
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
  let failedId: string | undefined;
  let created = false;
  let waitedForOperation = false;
  while (!box || box.state !== "running" || isSettling(box)) {
    if (!box) {
      if (created) throw new Error("Sandbox disappeared after create: " + name);
      created = true;
      active = await createAcross(initial.healthy, env, name, orbId, sizes[type], progress, failedId);
    } else if (isSettling(box)) {
      waitedForOperation ||= Boolean(box.operationId);
      box = await settle(active!, box, name, orbId);
      continue;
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
    } else {
      throw new Error("Unsupported sandbox state: " + box.state);
    }
    box = await lookup(active!, name, orbId);
  }

  if (progress.path === "restored" || (waitedForOperation && progress.path === "none")) {
    if (await removeOrbSnapshots(active!, name)) progress.path = "restored";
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

  if (op === "delete") {
    await deleteAcross(clients, name, orbId, progress);
    return;
  }

  const located = await lookupAcross(clients, name, orbId);
  let box = located.box;
  const instabox = located.client;
  if (instabox) progress.account = instabox.account.name;
  if (!box || !instabox) return;
  while (box && isSettling(box)) box = await settle(instabox, box, name, orbId);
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
  } else {
    const mode = await pauseMode(instabox).catch((error: unknown) => {
      log("Could not determine pause mode for " + instabox.account.name + ": " +
        (error instanceof Error ? error.message : "unknown error"));
      return "suspend";
    });
    if (mode === "hibernate") {
      progress.path = await hibernate(instabox, box);
      return;
    }
  }
  if (box.state === "running") {
    if (!env.ORB_SNAPSHOT_ID) progress.path = "suspended";
    await suspend(instabox, box);
  } else if (!env.ORB_SNAPSHOT_ID) {
    progress.path = "already_paused";
  }
}

async function deleteAcross(clients: Instabox[], name: string, orbId: string, progress: JobProgress): Promise<void> {
  const results = await Promise.allSettled(clients.map(async client => {
    const box = await lookup(client, name, orbId);
    if (box) {
      log("Deleting " + name + " on " + client.account.name);
      await client.removeBox(box.id);
    }
    const removedSnapshots = await removeOrbSnapshots(client, name);
    return box || removedSnapshots ? client.account.name : undefined;
  }));
  progress.path = "missing";
  for (const result of results) {
    if (result.status === "fulfilled" && result.value !== undefined) {
      if (progress.path === "missing") progress.account = result.value;
      progress.path = "deleted";
    }
  }
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}
