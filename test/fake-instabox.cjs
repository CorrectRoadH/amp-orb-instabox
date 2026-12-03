#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");

const args = process.argv.slice(2);
const previous = readFileSync(process.env.FAKE_LOG, "utf8").trim();
const index = previous ? previous.split("\n").length : 0;
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\n");
const step = JSON.parse(readFileSync(process.env.FAKE_STEPS, "utf8"))[index];
const separator = args.indexOf("--");
const json = args.indexOf("--json");
if (!step || !step.starts.every((arg, position) => args[position] === arg) ||
    json === -1 || (separator !== -1 && json > separator)) {
  process.stderr.write("Unexpected fake instabox call\n");
  process.exit(97);
}
if (step.hang) {
  setInterval(() => {}, 10_000);
} else {
  process.stdout.write(JSON.stringify(step.output ?? {}));
  process.exitCode = step.exit ?? 0;
}
