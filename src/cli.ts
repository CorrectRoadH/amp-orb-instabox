#!/usr/bin/env node
import { ZodError } from "zod";
import { defaultImage } from "./config.js";
import { dispatch } from "./dispatch.js";
import { CommandError } from "./instabox.js";
import { serveMetrics } from "./metrics.js";
import { doctor, prune, syncImage } from "./maintenance.js";

async function main(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (!args.length || (args.length === 1 && args[0] === "dispatch")) return dispatch(env);
  if (args[0] === "image" && args[1] === "sync") {
    if (args.length === 2) return syncImage(defaultImage, env);
    if (args.length === 4 && args[2] === "--image" && args[3]) return syncImage(args[3], env);
  }
  if (args.length === 1 && args[0] === "prune") {
    return prune((env.AOI_PROJECTS ?? "").split(",").map(project => project.trim()).filter(Boolean), env);
  }
  if (args[0] === "doctor" && (args.length === 1 || (args.length === 2 && args[1] === "--check-only"))) {
    return doctor(env, args[1] === "--check-only");
  }
  if (args.length === 2 && args[0] === "metrics" && args[1] === "serve") {
    await serveMetrics(env);
    return;
  }
  throw new Error("Usage: amp-orb-instabox [dispatch | image sync [--image REF] | prune | doctor [--check-only] | metrics serve]");
}

try {
  await main(process.argv.slice(2), process.env);
} catch (error) {
  const message = error instanceof ZodError
    ? "Unexpected configuration or CLI JSON at " + error.issues.map(issue => issue.path.join(".") || "(root)").join(", ")
    : error instanceof Error ? error.message : "Unknown failure";
  process.stderr.write(message.replace(/\s*\n\s*/g, " ") + "\n");
  process.exitCode = error instanceof CommandError && error.exitCode === 75 ? 75 : 1;
}
