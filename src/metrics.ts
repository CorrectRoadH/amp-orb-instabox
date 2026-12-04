import { createServer, type IncomingMessage, type Server } from "node:http";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import { accounts, baseSnapshots, defaultImage, owner, readyNewest, type Account } from "./config.js";
import { Deadline, Instabox, type Box, type Snapshot } from "./instabox.js";
import { jobEvent } from "./job-event.js";

const usage = z.object({ org: z.object({ tier: z.string() }) });
const buckets = [1, 5, 10, 30, 60, 120, 180, 300, 450, 600];
const maxEventBytes = 8192;

interface Inventory {
  boxes: Box[];
  snapshots: Snapshot[];
}
interface AccountMetrics {
  account: Account;
  tier?: { name: string; expires: number };
  inventory?: Inventory;
  lastSuccess?: number;
  duration?: number;
}
type Labels = Record<string, string>;

function series(name: string, labels: Labels): string {
  const pairs = Object.entries(labels).map(([key, value]) =>
    key + '="' + value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"') + '"');
  return name + (pairs.length ? "{" + pairs.join(",") + "}" : "");
}

function increment<K>(counts: Map<K, number>, key: K): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export class Metrics {
  private readonly inventory: AccountMetrics[];
  private readonly jobs = new Map<string, number>();
  private readonly durations = new Map<string, { labels: Labels; count: number; sum: number; counts: number[] }>();
  private gauges: string[];
  private rejected = 0;

  constructor(private readonly env: NodeJS.ProcessEnv) {
    this.inventory = accounts(env).map(account => ({ account }));
    this.gauges = this.renderInventory();
  }

  async collect(): Promise<void> {
    await Promise.all(this.inventory.map(async entry => {
      const started = performance.now();
      const client = new Instabox(new Deadline(30_000, started), entry.account, this.env);
      try {
        const boxes = await client.boxes();
        const snapshots = await client.snapshots();
        if (!entry.tier || started >= entry.tier.expires) {
          const { org } = usage.parse(await client.call(["usage"], "usage"));
          entry.tier = { name: org.tier, expires: performance.now() + 30 * 60_000 };
        }
        entry.inventory = { boxes, snapshots };
        entry.lastSuccess = Date.now() / 1000;
      } catch {
        entry.inventory = undefined;
        process.stderr.write("Metrics collection failed for account " + JSON.stringify(entry.account.name) + "\n");
      } finally {
        entry.duration = (performance.now() - started) / 1000;
      }
    }));
    this.gauges = this.renderInventory();
  }

  record(raw: unknown): boolean {
    const parsed = jobEvent.safeParse(raw);
    if (!parsed.success) {
      this.rejected++;
      return false;
    }
    const { operation, outcome, account, path, durationSeconds } = parsed.data;
    increment(this.jobs, series("aoi_jobs_total", { operation, outcome, account, path }));

    const labels = { operation, outcome };
    const key = operation + "/" + outcome;
    let duration = this.durations.get(key);
    if (!duration) {
      duration = { labels, count: 0, sum: 0, counts: buckets.map(() => 0) };
      this.durations.set(key, duration);
    }
    duration.count++;
    duration.sum += durationSeconds;
    for (const [index, bound] of buckets.entries()) {
      if (durationSeconds <= bound) duration.counts[index]++;
    }
    return true;
  }

  private renderInventory(): string[] {
    const families = new Map<string, string[]>();
    function add(name: string, value: number, labels?: Labels): void {
      const lines = families.get(name) ?? [];
      lines.push(series(name, labels ?? {}) + " " + value);
      families.set(name, lines);
    }
    add("aoi_build_info", 1, { version: packageInfo.version });
    add("aoi_accounts_configured", this.inventory.length);
    for (const entry of this.inventory) {
      const account = entry.account.name;
      add("aoi_account_up", Number(Boolean(entry.inventory)), { account });
      add("aoi_account_info", 1, { account, tier: entry.tier?.name ?? "unknown", proxy: String(Boolean(entry.account.proxy)) });
      if (entry.lastSuccess !== undefined) add("aoi_account_last_success_timestamp_seconds", entry.lastSuccess, { account });
      if (entry.duration !== undefined) add("aoi_collect_duration_seconds", entry.duration, { account });
      if (!entry.inventory) continue;

      const states = new Map(["running", "suspended", "stopped", "error"].map(state => [state, 0]));
      let unmanaged = 0;
      for (const box of entry.inventory.boxes) {
        if (box.metadata?.["managed-by"] === owner) increment(states, box.state);
        else unmanaged++;
      }
      for (const [state, count] of states) add("aoi_sandboxes", count, { account, state });
      add("aoi_sandboxes_unmanaged", unmanaged, { account });
      const kinds = { base: new Map<string, number>(), project: new Map<string, number>(), orb: new Map<string, number>(), other: new Map<string, number>() };
      for (const snapshot of entry.inventory.snapshots) {
        const kind = snapshot.name.startsWith("aoi-img-") ? "base" : snapshot.name.startsWith("aoi-snap-") ? "project" : snapshot.name.startsWith("aoi-orb-") ? "orb" : "other";
        increment(kinds[kind], snapshot.status);
      }
      for (const [kind, statuses] of Object.entries(kinds)) {
        for (const [status, count] of statuses) add("aoi_snapshots", count, { account, kind, status });
      }
      const base = readyNewest(baseSnapshots(entry.inventory.snapshots, this.env.ORB_IMAGE || defaultImage));
      if (base) {
        const created = Date.parse(base.createdAt);
        if (Number.isFinite(created)) add("aoi_base_snapshot_age_seconds", Math.max(0, (Date.now() - created) / 1000), { account });
      }
    }

    return [...families].flatMap(([name, samples]) => [`# TYPE ${name} gauge`, ...samples]);
  }

  render(): string {
    const lines = [...this.gauges];
    lines.push("# TYPE aoi_jobs_total counter");
    for (const [key, count] of this.jobs) lines.push(key + " " + count);
    lines.push("# TYPE aoi_job_duration_seconds histogram");
    for (const { labels, count, sum, counts } of this.durations.values()) {
      for (const [index, bound] of [...buckets, "+Inf"].entries()) {
        lines.push(series("aoi_job_duration_seconds_bucket", { ...labels, le: String(bound) }) + " " + (counts[index] ?? count));
      }
      lines.push(series("aoi_job_duration_seconds_sum", labels) + " " + (Number.isFinite(sum) ? sum : "+Inf"));
      lines.push(series("aoi_job_duration_seconds_count", labels) + " " + count);
    }
    lines.push("# TYPE aoi_events_rejected_total counter", "aoi_events_rejected_total " + this.rejected);
    return lines.join("\n") + "\n";
  }
}

function eventBody(req: IncomingMessage): Promise<unknown> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxEventBytes) {
        chunks.length = 0;
        resolve(undefined);
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(undefined);
      }
    });
    req.on("error", () => resolve(undefined));
  });
}

function address(value: string) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  if (!match || Number(match[3]) > 65535) throw new Error("Metrics listener address must be host:port");
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}

function listen(server: Server, options: ReturnType<typeof address>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export async function serveMetrics(env: NodeJS.ProcessEnv) {
  const metricsAddress = address(env.AOI_METRICS_ADDR || "0.0.0.0:9464");
  const eventsAddress = address(env.AOI_METRICS_EVENTS_ADDR || "127.0.0.1:9465");
  const interval = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(env.AOI_METRICS_INTERVAL || "60s");
  const unit = interval?.[2];
  const milliseconds = interval ? Number(interval[1]) * (unit === "ms" ? 1 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 1000) : 0;
  if (milliseconds < 1 || milliseconds > 2_147_483_647) throw new Error("Invalid AOI_METRICS_INTERVAL");
  const metrics = new Metrics(env);
  const scrape = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }).end(metrics.render());
    } else if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200).end("ok\n");
    } else {
      res.writeHead(404).end();
    }
  });
  const events = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/events") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(metrics.record(await eventBody(req)) ? 204 : 400).end();
  });

  try {
    await listen(scrape, metricsAddress);
    await listen(events, eventsAddress);
  } catch (error) {
    scrape.close();
    events.close();
    throw error;
  }

  let collecting: Promise<void> | undefined;
  const collect = () => {
    collecting ??= metrics.collect().finally(() => { collecting = undefined; });
  };
  collect();
  const timer = setInterval(collect, milliseconds);
  return {
    scrape, events,
    async close() {
      clearInterval(timer);
      await Promise.all([scrape, events].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
      await collecting;
    },
  };
}
