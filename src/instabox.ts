import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout } from "node:timers/promises";
import { accountEnv, type Account } from "./config.js";

const execute = promisify(execFile);

export class Deadline {
  private readonly end: number;

  constructor(milliseconds: number, now = performance.now()) {
    this.end = now + milliseconds;
  }

  remaining(cap = Infinity): number {
    const available = Math.floor(Math.min(cap, this.end - performance.now()));
    if (available < 1) throw new Error("operation deadline exceeded");
    return available;
  }

  async poll(): Promise<void> {
    await setTimeout(this.remaining(1000));
  }
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly conflict: boolean,
    readonly diagnostic = "",
    readonly limited = false,
  ) {
    super(message);
  }
}

const limitPattern = /\b(quota_exceeded|limit_exceeded|machine_limit|sandbox_limit|max_machines|plan_limit|spec_not_allowed|template_not_allowed|no_capacity|insufficient_capacity|rate_limit|too_many_requests)\b|limit (reached|exceeded)|quota exceeded|maximum (number of )?(machines?|sandboxes?|instances?)|plan allows (at most|only)|too many requests/i;

export async function command(
  program: string,
  args: string[],
  label: string,
  timeout: number,
  format: "json" | "text" = "json",
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  let output: string;
  try {
    ({ stdout: output } = await execute(program, args, {
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      env,
    }));
  } catch (cause) {
    const error = cause as { code?: unknown; killed?: boolean; stderr?: string; stdout?: string };
    const exitCode = typeof error.code === "number" ? error.code : 1;
    const diagnostic = [error.stderr, error.stdout].join("\n");
    if (error.killed) throw new Error(label + " exceeded its deadline");
    if (error.code === "ENOENT") throw new Error(program + " was not found on PATH");
    const createsMachine = args[0] === "create" || (args[0] === "snapshot" && args[1] === "import");
    const limited = (program === "instabox" && (exitCode === 75 || (createsMachine && exitCode === 5)))
      || limitPattern.test(diagnostic);
    throw new CommandError(
      label + (exitCode === 75 && program === "instabox" ? ": instabox has no capacity or reported a retryable server error" : " exited " + exitCode),
      exitCode,
      /\b(name_conflict|already_exists|name_taken)\b|already (exists|in use)|name is taken/i.test(diagnostic),
      diagnostic,
      limited,
    );
  }
  if (format === "text") return output.trim();
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error(label + " returned invalid JSON");
  }
}

export const sizeSchema = z.object({
  vcpus: z.int().positive(),
  memMiB: z.int().positive(),
});
export type Size = z.infer<typeof sizeSchema>;

const boxSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  state: z.string(),
  operationId: z.string().nullish(),
  runStartedAt: z.string().nullish(),
  updatedAt: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).optional(),
});
export type Box = z.infer<typeof boxSchema>;

const snapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string(),
  createdAt: z.string().nullish().transform(value => value ?? ""),
  sizeLocked: z.boolean().optional(),
  defaultSpec: sizeSchema.optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const dispatchUsageSchema = z.object({
  org: z.object({ tier: z.string() }),
  limits: z.object({ maxSnapshots: z.int().nonnegative() }).optional(),
});

export class Instabox {
  readonly env: NodeJS.ProcessEnv;
  private usageRequest?: Promise<z.infer<typeof dispatchUsageSchema>>;

  constructor(readonly deadline: Deadline, readonly account: Account, baseEnv: NodeJS.ProcessEnv = process.env) {
    this.env = accountEnv(account, baseEnv);
  }

  async call(args: string[], label: string, cap?: number): Promise<unknown> {
    const separator = args.indexOf("--");
    const flags = separator === -1
      ? [...args, "--json"]
      : [...args.slice(0, separator), "--json", ...args.slice(separator)];
    return await command("instabox", flags, "instabox " + label, this.deadline.remaining(cap), "json", this.env);
  }

  usage(cap?: number) {
    return this.usageRequest ??= this.call(["usage"], "usage", cap).then(result => dispatchUsageSchema.parse(result));
  }

  async boxes(): Promise<Box[]> {
    return z.array(boxSchema).parse(await this.call(["ls"], "ls"));
  }

  async snapshots(): Promise<Snapshot[]> {
    return z.array(snapshotSchema).parse(await this.call(["snapshot", "ls"], "snapshot ls"));
  }

  async removeBox(id: string): Promise<void> {
    try {
      await this.call(["rm", "--yes", id], "rm");
    } catch (error) {
      if (!(error instanceof CommandError && error.exitCode === 4)) throw error;
    }
  }

  async removeSnapshot(id: string, cap?: number): Promise<void> {
    try {
      await this.call(["snapshot", "rm", "--yes", id], "snapshot rm", cap);
    } catch (error) {
      if (!(error instanceof CommandError && error.exitCode === 4)) throw error;
    }
  }

  async exec(id: string, script: string, vars?: Record<string, string>): Promise<void> {
    const options = vars
      ? ["--background", ...Object.entries(vars).flatMap(([name, value]) => ["--env", name + "=" + value])]
      : ["--timeout", String(Math.max(1, Math.floor(this.deadline.remaining(60000) / 1000)))];
    await this.call(["exec", id, ...options, "--", script], vars ? "bootstrap" : "exec", vars ? undefined : 60000);
  }
}
