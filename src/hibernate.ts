import { orbSnapshotOwner, owner, readyNewest } from "./config.js";
import { CommandError, Deadline, Instabox, type Box, type Snapshot } from "./instabox.js";

export async function pauseMode(client: Instabox): Promise<"suspend" | "hibernate"> {
  const mode = client.account.pause ?? "auto";
  if (mode !== "auto") return mode;
  return (await client.usage(15_000)).org.tier === "free" ? "hibernate" : "suspend";
}

export function orbSnapshots(snapshots: Snapshot[], name: string): Snapshot[] {
  return snapshots.filter(snapshot => orbSnapshotOwner(snapshot.name) === name);
}

function log(message: string): void {
  process.stdout.write(message + "\n");
}

export async function suspend(client: Instabox, box: Box): Promise<void> {
  if (box.state !== "running") return;
  log("Suspending " + box.name);
  await client.call(["suspend", box.id], "suspend");
}

class NoSnapshotRoom extends Error {
  constructor() {
    super("no snapshot slot available with one reserved for image sync");
  }
}

interface HibernateOptions {
  protectedOrb?: string;
  preserveOrbSnapshots?: boolean;
}

export async function evictIdleOrb<T extends { client: Instabox; boxes: Box[] }>(
  candidates: T[],
  options: HibernateOptions & { onInspectionError?: (client: Instabox, error: unknown) => void } = {},
): Promise<{ candidate: T; box: Box } | undefined> {
  const eligible: { candidate: T; box: Box }[] = [];
  for (const candidate of candidates) {
    const { client } = candidate;
    try {
      if (await pauseMode(client) !== "hibernate") continue;
      candidate.boxes = await client.boxes();
    } catch (error) {
      if (!options.onInspectionError) throw error;
      options.onInspectionError(client, error);
      continue;
    }
    for (const box of candidate.boxes) {
      if (box.name !== options.protectedOrb && box.metadata?.["managed-by"] === owner &&
          (box.state === "suspended" || box.state === "stopped") && !box.operationId) {
        eligible.push({ candidate, box });
      }
    }
  }
  const time = (box: Box) => Date.parse(box.updatedAt ?? "") || Infinity;
  const [oldest] = eligible.sort((a, b) => time(a.box) - time(b.box) || a.box.name.localeCompare(b.box.name));
  if (!oldest) return undefined;
  const { candidate, box } = oldest;
  log("Evicting idle orb " + box.name + " from " + candidate.client.account.name);
  if (await hibernate(candidate.client, box, options) === "hibernated") return oldest;
}

async function makeRoom(
  client: Instabox,
  initial: Snapshot[],
  limit: number,
  name: string,
  options: HibernateOptions,
): Promise<void> {
  let snapshots = initial;
  while (snapshots.length + 1 >= limit) {
    if (options.preserveOrbSnapshots) throw new NoSnapshotRoom();
    const boxes = await client.boxes();
    const live = new Set(boxes.flatMap(box => {
      const id = box.metadata?.["orb-id"];
      return id ? [box.name.toLowerCase(), id.toLowerCase()] : [box.name.toLowerCase()];
    }));
    const oldest = snapshots.filter(snapshot => {
      const orb = orbSnapshotOwner(snapshot.name);
      return snapshot.status === "ready" && orb && orb !== name && orb !== options.protectedOrb && !live.has(orb);
    }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.name.localeCompare(b.name))[0];
    if (!oldest) throw new NoSnapshotRoom();
    log("Dropping hibernated state of " + orbSnapshotOwner(oldest.name));
    await client.removeSnapshot(oldest.id);
    snapshots = await client.snapshots();
  }
}

async function readySnapshot(
  parent: Instabox,
  client: Instabox,
  box: Box,
  options: HibernateOptions,
): Promise<Snapshot[]> {
  let snapshots = await client.snapshots();
  const started = Date.parse(box.runStartedAt ?? "");
  const candidates = orbSnapshots(snapshots, box.name).filter(snapshot => Date.parse(snapshot.createdAt) > started);
  const reused = readyNewest(candidates) ?? candidates.filter(snapshot => snapshot.status === "pending")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const name = reused?.name ?? "aoi-orb-" + box.name + "-" + Math.floor(Date.now() / 1000);

  if (!reused) {
    if (snapshots.some(snapshot => snapshot.name === name)) {
      throw new Error("snapshot name already exists for a previous sandbox run");
    }
    const limit = (await parent.usage(client.deadline.remaining())).limits?.maxSnapshots;
    if (limit === undefined) throw new Error("snapshot limit missing from instabox usage");
    await makeRoom(client, snapshots, limit, box.name, options);
    log("Saving " + name);
    try {
      await client.call(["snapshot", "save", box.id, "--name", name, "--no-wait"], "snapshot save");
    } catch (error) {
      // A different pause may have started this same snapshot. Validate its generation below.
      if (!(error instanceof CommandError && error.conflict) || !Number.isFinite(started)) throw error;
    }
    snapshots = await client.snapshots();
  }

  while (true) {
    const saved = snapshots.find(snapshot => snapshot.name === name);
    if (saved?.status === "ready") {
      if (!reused && Number.isFinite(started) && !(Date.parse(saved.createdAt) > started)) {
        throw new Error("snapshot predates the sandbox run");
      }
      return snapshots;
    }
    if (saved && saved.status !== "pending" && saved.status !== "creating") {
      if (saved.status === "error" && !options.preserveOrbSnapshots) await client.removeSnapshot(saved.id);
      throw new Error("snapshot " + name + " entered state " + saved.status);
    }
    await client.deadline.poll();
    snapshots = await client.snapshots();
  }
}

export async function hibernate(client: Instabox, box: Box, options: HibernateOptions = {}): Promise<"hibernated" | "suspended"> {
  let current = box;
  let snapshots: Snapshot[];
  try {
    // Leave time for suspend if copying times out, or for rm once the snapshot is ready.
    const snapshotClient = new Instabox(new Deadline(client.deadline.remaining() - 30_000), client.account, client.env);
    if (box.state === "suspended") {
      log("Resuming " + box.name + " to save its snapshot");
      await snapshotClient.call(["resume", box.id, "--no-vault"], "resume");
      current = { ...box, state: "running" };
    }
    snapshots = await readySnapshot(client, snapshotClient, current, options);
  } catch (error) {
    log("Could not hibernate " + box.name + ": " + (error instanceof Error ? error.message : "unknown error"));
    await suspend(client, current);
    if (options.preserveOrbSnapshots && !(error instanceof NoSnapshotRoom) &&
        !(error instanceof CommandError && error.limited)) throw error;
    return "suspended";
  }
  const matching = orbSnapshots(snapshots, box.name);
  const keep = readyNewest(matching);
  if (!keep) throw new Error("No ready snapshot for " + box.name);
  await client.removeBox(box.id);
  if (options.preserveOrbSnapshots) return "hibernated";
  for (const snapshot of matching) {
    if (snapshot.id !== keep.id && Date.parse(snapshot.createdAt) <= Date.parse(keep.createdAt)) {
      await client.removeSnapshot(snapshot.id);
    }
  }
  return "hibernated";
}
