#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");

const args = process.argv.slice(2);
const routesPath = process.env.FAKE_ROUTES;
const key = process.env.INSTABOX_API_KEY || "default";
const logPath = routesPath ? process.env.FAKE_LOG + "." + key : process.env.FAKE_LOG;
const previous = existsSync(logPath) ? readFileSync(logPath, "utf8").trim() : "";
const index = previous ? previous.split("\n").length : 0;
appendFileSync(logPath, JSON.stringify({
  args,
  apiKey: process.env.INSTABOX_API_KEY,
  httpsProxy: process.env.HTTPS_PROXY,
  httpProxy: process.env.HTTP_PROXY,
  allProxy: process.env.ALL_PROXY,
}) + "\n");
if (!routesPath) {
  // Keep legacy single-file format (JSON array of args per line) for existing tests.
  const legacyLines = previous ? previous.split("\n") : [];
  const legacyEntry = JSON.stringify(args);
  require("node:fs").writeFileSync(logPath, [...legacyLines, legacyEntry].join("\n") + "\n");
}
const step = routesPath
  ? (JSON.parse(readFileSync(routesPath, "utf8"))[key] || [])[index]
  : JSON.parse(readFileSync(process.env.FAKE_STEPS, "utf8"))[index];
const separator = args.indexOf("--");
const json = args.indexOf("--json");
const idempotencyKeyFlag = args.indexOf("--idempotency-key");
if (!step || !step.starts.every((arg, position) => args[position] === arg) ||
    (step.idempotencyKey !== undefined &&
      (idempotencyKeyFlag === -1 || args[idempotencyKeyFlag + 1] !== step.idempotencyKey)) ||
    json === -1 || (separator !== -1 && json > separator)) {
  process.stderr.write("Unexpected fake instabox call for " + key + ": " + JSON.stringify(args) + "\n");
  process.exit(97);
}
if (step.advanceClock) appendFileSync(process.env.FAKE_LOG + ".advance", "");
if (step.hang) {
  setInterval(() => {}, 10_000);
} else {
  if (step.stderr) process.stderr.write(step.stderr);
  const importCall = args[0] === "ls" && previous && previous.split("\n").map(line => {
    const entry = JSON.parse(line);
    return Array.isArray(entry) ? entry : entry.args;
  }).findLast(call => call[0] === "snapshot" && call[1] === "import");
  const builder = importCall && importCall[importCall.indexOf("--builder-name") + 1];
  process.stdout.write(JSON.stringify(step.output ?? {}, (_, value) =>
    value === "$importBuilder" ? builder : value));
  process.exitCode = step.exit ?? 0;
}
