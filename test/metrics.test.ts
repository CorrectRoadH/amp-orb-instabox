import { mkdir, mkdtemp, copyFile, chmod, writeFile, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Server } from "node:http";
import { expect, it, vi } from "vitest";
import { baseName, defaultImage } from "../src/config.js";
import { Metrics, serveMetrics } from "../src/metrics.js";

function url(server: Server): string {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected a TCP listener");
  return "http://127.0.0.1:" + addr.port;
}

const tmp = "/tmp/agent-runs/amp-orb-instabox/impl-hibernate";

it("collects managed inventory and caches each account tier across failure and recovery", async () => {
  await mkdir(tmp, { recursive: true });
  const folder = await mkdtemp(join(tmp, "collector-"));
  const fake = join(folder, "instabox");
  const ls = { starts: ["ls"], output: [
    { id: "1", name: "amp-1", state: "running", metadata: { "managed-by": "amp-orb-instabox" } },
    { id: "2", name: "amp-2", state: "creating", metadata: { "managed-by": "amp-orb-instabox" } },
    { id: "3", name: "amp-3", state: "running" },
  ] };
  const snapshots = { starts: ["snapshot", "ls"], output: [
    { id: "1", name: baseName(defaultImage), status: "ready", createdAt: "2020-01-01T00:00:00Z" },
    { id: "2", name: "aoi-snap-project", status: "creating", createdAt: "2020-01-01T00:00:00Z" },
    { id: "3", name: "other", status: "ready", createdAt: "2020-01-01T00:00:00Z" },
    { id: "4", name: "aoi-orb-amp-4-1767225600", status: "ready", createdAt: "2026-01-01T00:00:00Z" },
  ] };
  const usage = { starts: ["usage"], output: { org: { tier: "free" } } };
  const now = performance.now.bind(performance);
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await copyFile("test/fake-instabox.cjs", fake);
    await chmod(fake, 0o755);
    const routes = join(folder, "routes.json");
    await writeFile(routes, JSON.stringify({
      key1: [ls, snapshots, usage, ls, snapshots, { starts: ["ls"], exit: 1, stderr: "secret diagnostic" }, ls, snapshots, ls, snapshots, { starts: ["usage"], output: { org: { tier: "paid" } } }],
      key2: [{ starts: ["ls"], exit: 1 }, { starts: ["ls"], exit: 1 }, { starts: ["ls"], exit: 1 }, { starts: ["ls"], exit: 1 }, { starts: ["ls"], exit: 1 }],
    }));
    const collector = new Metrics({
      PATH: folder + delimiter + process.env.PATH,
      FAKE_LOG: join(folder, "calls"),
      FAKE_ROUTES: routes,
      AOI_ACCOUNTS: JSON.stringify([{ name: "free-1", apiKey: "key1" }, { name: "free-2", apiKey: "key2" }]),
    });

    await collector.collect();
    const first = collector.render();
    expect(first).toContain('aoi_accounts_configured 2');
    expect(first).toContain('aoi_account_up{account="free-1"} 1');
    expect(first).toContain('aoi_account_info{account="free-1",tier="free",proxy="false"} 1');
    expect(first).toContain('aoi_account_info{account="free-2",tier="unknown",proxy="false"} 1');
    expect(first).toContain('aoi_account_up{account="free-2"} 0');
    expect(first).toContain('aoi_sandboxes_unmanaged{account="free-1"} 1');
    for (const [state, count] of Object.entries({ running: 1, creating: 1, suspended: 0, stopped: 0, error: 0 })) {
      expect(first).toContain(`aoi_sandboxes{account="free-1",state="${state}"} ${count}`);
    }
    for (const [kind, status] of Object.entries({ base: "ready", project: "creating", orb: "ready", other: "ready" })) {
      expect(first).toContain(`aoi_snapshots{account="free-1",kind="${kind}",status="${status}"} 1`);
    }
    expect(first).toMatch(/aoi_base_snapshot_age_seconds\{account="free-1"\} [1-9]/);

    await collector.collect();
    const previous = collector.render();
    expect(previous).toContain('aoi_account_up{account="free-1"} 1');
    const lastSuccess = previous.split("\n").find(line => line.startsWith("aoi_account_last_success_timestamp_seconds{"));
    expect(lastSuccess).toBeDefined();

    await collector.collect();
    const failed = collector.render();
    expect(failed).toContain('aoi_account_up{account="free-1"} 0');
    expect(failed).toContain('aoi_account_info{account="free-1",tier="free",proxy="false"} 1');
    expect(failed.split("\n")).toContain(lastSuccess);
    expect(failed).not.toMatch(/aoi_(sandboxes|snapshots|base_snapshot_age_seconds).*\{account="free-1"/);
    expect(stderr).toHaveBeenCalledWith('Metrics collection failed for account "free-1"\n');
    expect(stderr.mock.calls.flat().join(" ")).not.toContain("secret diagnostic");

    await collector.collect();
    expect(collector.render()).toContain('aoi_account_up{account="free-1"} 1');

    elapsed = 31 * 60_000;
    await collector.collect();
    expect(collector.render()).toContain('aoi_account_info{account="free-1",tier="paid",proxy="false"} 1');
  } finally {
    clock.mockRestore();
    stderr.mockRestore();
    await rm(folder, { recursive: true, force: true });
  }
});

it("isolates the event listener and renders validated counters and buckets", async () => {
  await mkdir(tmp, { recursive: true });
  const folder = await mkdtemp(join(tmp, "listeners-"));
  const fake = join(folder, "instabox");
  await copyFile("test/fake-instabox.cjs", fake);
  await chmod(fake, 0o755);
  const steps = join(folder, "steps.json");
  await writeFile(steps, JSON.stringify([
    { starts: ["ls"], output: [] },
    { starts: ["snapshot", "ls"], output: [] },
    { starts: ["usage"], output: { org: { tier: "free" } } },
  ]));
  const service = await serveMetrics({
    PATH: folder + delimiter + process.env.PATH, FAKE_LOG: join(folder, "calls"), FAKE_STEPS: steps,
    AOI_ACCOUNTS: '[{"name":"free-1","apiKey":"fake"}]',
    AOI_METRICS_ADDR: "127.0.0.1:0", AOI_METRICS_EVENTS_ADDR: "127.0.0.1:0",
  });
  try {
    const scrape = url(service.scrape);
    const events = url(service.events);
    const event = { operation: "spawn", outcome: "success", durationSeconds: 5, account: "free-1", path: "created_base" };
    const post = (base: string, body: unknown) => fetch(base + "/events", { method: "POST", body: JSON.stringify(body) });
    expect((await fetch(scrape + "/healthz")).status).toBe(200);
    expect((await fetch(events + "/metrics")).status).toBe(404);
    expect((await post(scrape, event)).status).toBe(404);
    expect((await post(events, { ...event, durationSeconds: -1 })).status).toBe(400);
    expect((await post(events, { ...event, path: "deleted" })).status).toBe(400);
    expect((await fetch(events + "/events", { method: "POST", body: "{" })).status).toBe(400);
    expect((await post(events, event)).status).toBe(204);
    expect((await post(events, { ...event, durationSeconds: 4 })).status).toBe(204);
    expect((await post(events, { ...event, path: "restored" })).status).toBe(204);
    expect((await post(events, { ...event, operation: "pause", path: "hibernated" })).status).toBe(204);
    expect((await post(events, { ...event, path: "hibernated" })).status).toBe(400);
    const response = await fetch(scrape + "/metrics");
    expect(response.headers.get("content-type")).toContain("version=0.0.4");
    const body = await response.text();
    expect(body).toContain('aoi_jobs_total{operation="spawn",outcome="success",account="free-1",path="created_base"} 2');
    expect(body).toContain('aoi_jobs_total{operation="spawn",outcome="success",account="free-1",path="restored"} 1');
    expect(body).toContain('aoi_jobs_total{operation="pause",outcome="success",account="free-1",path="hibernated"} 1');
    expect(body).toContain('aoi_job_duration_seconds_bucket{operation="spawn",outcome="success",le="1"} 0');
    expect(body).toContain('aoi_job_duration_seconds_bucket{operation="spawn",outcome="success",le="5"} 3');
    expect(body).toContain('aoi_job_duration_seconds_bucket{operation="spawn",outcome="success",le="+Inf"} 3');
    expect(body).toContain('aoi_job_duration_seconds_sum{operation="spawn",outcome="success"} 14');
    expect(body).toContain('aoi_job_duration_seconds_count{operation="spawn",outcome="success"} 3');
    expect(body).toContain("aoi_events_rejected_total 4");
  } finally {
    await service.close();
    await rm(folder, { recursive: true, force: true });
  }
});
