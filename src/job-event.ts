import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { z } from "zod";

export const jobOperation = z.enum(["spawn", "pause", "delete"]);
const paths = {
  spawn: ["running", "resumed", "started", "created_project", "created_base", "restored", "none"],
  pause: ["suspended", "snapshot_saved", "already_paused", "stopped", "hibernated", "none"],
  delete: ["deleted", "missing", "none"],
};

export const jobEvent = z.strictObject({
  operation: jobOperation,
  outcome: z.enum(["success", "failure", "limited"]),
  durationSeconds: z.number().nonnegative(),
  account: z.string(),
  path: z.enum([
    "running", "resumed", "started", "created_project", "created_base", "suspended",
    "snapshot_saved", "already_paused", "stopped", "hibernated", "restored", "deleted", "missing", "none",
  ]),
}).refine(event => paths[event.operation].includes(event.path), { path: ["path"] });

type JobEvent = z.infer<typeof jobEvent>;
export type JobProgress = Pick<JobEvent, "account" | "path">;

export async function sendJobEvent(base: string, event: JobEvent): Promise<void> {
  try {
    const url = new URL(base.replace(/\/+$/, "") + "/events");
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const body = JSON.stringify(event);
    await new Promise<void>((resolve, reject) => {
      const req = request(url, {
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, response => {
        response.destroy();
        resolve();
      });
      const timer = setTimeout(() => req.destroy(), 1000);
      req.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      req.once("error", reject);
      req.end(body);
    });
  } catch {
    // Metrics delivery must not affect dispatch.
  }
}
