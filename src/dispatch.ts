import { baseSnapshots, hash, orbPolicy, owner, projectStem, readyNewest, snapshotPrefix, types } from "./config.js";
import { CommandError, Deadline, Instabox, type Box, type Size } from "./instabox.js";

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

async function lookup(instabox: Instabox, name: string, id: string): Promise<Box | undefined> {
  const box = (await instabox.boxes()).find(candidate => candidate.name === name);
  if (box && (box.metadata?.["managed-by"] !== owner || box.metadata?.["orb-id"] !== id)) {
    throw new Error("Sandbox " + name + " exists with different ownership metadata");
  }
  return box;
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

async function create(instabox: Instabox, env: NodeJS.ProcessEnv, name: string, orbId: string, size: Size, failedId?: string): Promise<void> {
  const snapshots = await instabox.snapshots();
  const prefix = env.ORB_SNAPSHOT_ID && snapshotPrefix(env.ORB_SNAPSHOT_ID);
  const saved = prefix ? readyNewest(snapshots.filter(snapshot => projectStem(snapshot.name) === prefix)) : undefined;
  const source = saved ?? readyNewest(baseSnapshots(snapshots, requireEnv(env, "ORB_IMAGE")));
  if (!source) throw new Error("No ready base snapshot for ORB_IMAGE. Run amp-orb-instabox image sync --image REF");
  const locked = source.sizeLocked && source.defaultSpec;
  if (locked && (locked.vcpus !== size.vcpus || locked.memMiB !== size.memMiB)) {
    log("Snapshot size is locked at " + locked.vcpus + " vCPU / " + locked.memMiB + " MiB");
  }

  const sizeFlags = source.sizeLocked ? [] : ["--vcpus", String(size.vcpus), "--mem-mib", String(size.memMiB)];
  const key = orbId + "-" + source.id + (failedId ? "-" + hash(failedId, 12) : "");
  const readyTimeout = Math.max(1, Math.floor(instabox.deadline.remaining(240_000) / 1000));
  log("Creating " + name + " from " + source.name);
  try {
    await instabox.call([
      "create", "--name", name, "--snapshot", source.id, "--user", "user", ...sizeFlags,
      "--auto-suspend", env.AOI_AUTO_SUSPEND || "0", "--meta", "managed-by=" + owner,
      "--meta", "orb-id=" + orbId, "--no-vault", ...orbPolicy(env),
      "--ready-timeout", readyTimeout + "s", "--idempotency-key", key,
    ], "create");
  } catch (error) {
    if (!(error instanceof CommandError && error.conflict && await lookup(instabox, name, orbId))) throw error;
  }
}

async function spawn(instabox: Instabox, env: NodeJS.ProcessEnv, name: string, orbId: string): Promise<void> {
  const token = requireEnv(env, "ORB_TOKEN");
  const type = env.ORB_TYPE || "default";
  const sizes = types(env.AOI_TYPES);
  if (!Object.hasOwn(sizes, type)) throw new Error("Unknown ORB_TYPE " + type + ". Known types: " + Object.keys(sizes).join(", "));
  let box = await lookup(instabox, name, orbId);
  let failedId: string | undefined;
  let created = false;
  while (box?.state !== "running") {
    if (!box) {
      if (created) throw new Error("Sandbox disappeared after create: " + name);
      created = true;
      await create(instabox, env, name, orbId, sizes[type], failedId);
    } else if (box.state === "error") {
      if (created) throw new Error("New sandbox entered error state: " + name);
      log("Removing failed sandbox " + name);
      failedId = box.id;
      await instabox.removeBox(box.id);
    } else if (box.state === "suspended" || box.state === "stopped") {
      const action = box.state === "suspended" ? "resume" : "start";
      log(action + " " + name);
      await instabox.call([action, box.id, "--no-vault"], action);
    } else if (settling.has(box.state)) {
      box = await settle(instabox, box, name, orbId);
      continue;
    } else {
      throw new Error("Unsupported sandbox state: " + box.state);
    }
    box = await lookup(instabox, name, orbId);
  }

  log("Preparing " + name);
  await instabox.exec(box.id, 'test "$(id -un)" = user && sudo -n hostname localhost && sudo -n mkdir -p /home/user && sudo -n chown user /home/user && test -w /home/user');
  log("Starting bootstrap for " + name);
  await instabox.exec(box.id, "cd /home/user && HOME=/home/user exec /usr/local/bin/amp orb bootstrap >>/home/user/.amp-bootstrap.log 2>&1", {
    ORB_TOKEN: token,
    ...(env.AMP_URL ? { AMP_URL: env.AMP_URL } : {}),
  });
}

async function save(instabox: Instabox, box: Box, snapshotId: string): Promise<void> {
  const limit = new Deadline(instabox.deadline.remaining(480_000));
  const snapshotCli = new Instabox(limit);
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
  if (!["spawn", "pause", "delete"].includes(op)) throw new Error("Unknown ORB_OPERATION: " + op);
  const orbId = requireEnv(env, "ORB_ID");
  const name = orbId.toLowerCase();
  if (!/^amp-[a-z0-9][a-z0-9-]{0,58}$/.test(name)) throw new Error("ORB_ID must be a valid amp- sandbox name");
  const instabox = new Instabox(dispatchDeadline(op, env.ORB_SNAPSHOT_ID));
  if (op === "spawn") return spawn(instabox, env, name, orbId);

  let box = await lookup(instabox, name, orbId);
  if (op === "delete") {
    if (box) {
      log("Deleting " + name);
      await instabox.removeBox(box.id);
    }
    return;
  }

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
    await save(instabox, box, env.ORB_SNAPSHOT_ID);
  }
  if (box.state === "running") {
    log("Suspending " + name);
    await instabox.call(["suspend", box.id], "suspend");
  }
}
