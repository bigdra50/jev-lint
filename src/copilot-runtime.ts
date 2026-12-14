/**
 * A GitHub Copilot CLI process, spoken to over its stdio JSON-RPC server.
 *
 * Not `@github/copilot-sdk`: it would run in the process that holds the API
 * keys, and of its surface this needs one framed call. The methods are the
 * ones the CLI publishes in its own `schemas/api.schema.json`.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";

const FEATURE_FLAGS = "COPILOT_CLI_ENABLED_FEATURE_FLAGS";
const DECISIONS_FLAG = "DECISIONS_API";
const RUNTIME_ARGS = ["--headless", "--no-auto-update", "--stdio"];
/** Credentials of the other providers. Copilot signs in on its own, so it is never handed these. */
const OTHER_PROVIDER_KEYS = /^(?:TYPESAFE(?:AI)?_|OPENROUTER_|CLOUDFLARE_)/;

type Env = Record<string, string | undefined>;

/**
 * Requests one connection carries at once. With CLI 1.0.119, 20 one-question
 * requests together were all answered and 32 lost 12 to `overloaded`; 16 took
 * 1.8 s and 8 took 1.3 s.
 */
export const COPILOT_MAX_IN_FLIGHT = 16;

/** The `copilot` to run, or null when there is none to run. */
export function copilotCommand(env: Env = process.env): string | null {
  const override = env.JEV_LINT_COPILOT?.trim();
  if (override) return executable(override) ? override : null;
  // A `.cmd` shim cannot be spawned without a shell, so Windows needs the real binary.
  const name = process.platform === "win32" ? "copilot.exe" : "copilot";
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && executable(join(dir, name))) return join(dir, name);
  }
  return null;
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

export function runtimeEnv(env: Env = process.env): Env {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !OTHER_PROVIDER_KEYS.test(name)));
  const flags = (env[FEATURE_FLAGS] ?? "").split(",").map((flag) => flag.trim()).filter(Boolean);
  return { ...kept, [FEATURE_FLAGS]: [...new Set([...flags, DECISIONS_FLAG])].join(",") };
}

/**
 * startup  the CLI could not be run, or left before it answered the handshake
 * exited   it died after that; the next request starts another
 * rpc      it answered with an error; `code` and `data` are the CLI's own
 */
export type RuntimeFailureKind = "startup" | "exited" | "rpc";

export class RuntimeFailure extends Error {
  readonly kind: RuntimeFailureKind;
  readonly code: number | null;
  readonly data: unknown;
  constructor(kind: RuntimeFailureKind, message: string, { code = null, data }: { code?: number | null; data?: unknown } = {}) {
    super(message);
    this.name = "RuntimeFailure";
    this.kind = kind;
    this.code = code;
    this.data = data;
  }
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** Content-Length frames out of arbitrary chunks. Bytes, not text: a chunk can end inside a character. */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    // Each pass removes at least a header, so the buffer shrinks until one is incomplete.
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return messages;
      const length = /^content-length: *(\d+) *$/im.exec(this.buffer.subarray(0, headerEnd).toString("ascii"));
      if (!length) throw new Error("invalid frame header");
      const start = headerEnd + 4, end = start + Number(length[1]);
      if (this.buffer.length < end) return messages;
      messages.push(JSON.parse(this.buffer.subarray(start, end).toString("utf8")));
      this.buffer = this.buffer.subarray(end);
    }
  }
}

/** At most `size` pieces of work at once, first come first served. */
export class Slots {
  private free: number;
  private readonly waiting: Array<() => void> = [];
  constructor(size: number) { this.free = size; }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try { return await work(); }
    finally {
      // Handed straight to the next in line; freeing it first would let a newcomer take it as well.
      const next = this.waiting.shift();
      if (next) next(); else this.free += 1;
    }
  }
}

interface Waiter { resolve: (result: unknown) => void; reject: (error: unknown) => void }
interface Connection { child: ChildProcessByStdio<Writable, Readable, null>; waiters: Map<number, Waiter>; ready: Promise<unknown>; open: boolean }

export interface RuntimeOptions { command?: string | null; args?: readonly string[]; env?: Env }

/** What the decisions client needs of a runtime; a test hands in one with no process behind it. */
export interface DecisionsRuntime {
  readonly slots: Slots;
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
}

/**
 * Started by the first request and kept for the rest, since a start costs
 * about a second and a run makes many requests. While nothing is waiting it
 * does not hold the event loop open; when this process ends its stdin closes
 * and it exits by itself.
 */
export class CopilotRuntime implements DecisionsRuntime {
  readonly slots = new Slots(COPILOT_MAX_IN_FLIGHT);
  private readonly command: string | null;
  private readonly args: readonly string[];
  private readonly env: Env;
  private connection: Connection | null = null;
  private nextId = 0;

  constructor({ command, args = RUNTIME_ARGS, env = process.env }: RuntimeOptions = {}) {
    this.command = command === undefined ? copilotCommand(env) : command;
    this.args = args;
    this.env = runtimeEnv(env);
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const connection = this.connection ?? this.connect();
    await connection.ready;
    return this.send(connection, method, params, signal);
  }

  close(): void { this.connection?.child.kill(); }

  private connect(): Connection {
    if (!this.command) throw new RuntimeFailure("startup", "the GitHub Copilot CLI was not found");
    const child = spawn(this.command, this.args, {
      env: this.env,
      // Not the working directory: that is the code under review, and its Copilot settings are not ours to load.
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const connection: Connection = { child, waiters: new Map(), ready: Promise.resolve(), open: true };
    this.connection = connection;
    let greeted = false;
    const down = (why: string) => {
      if (!connection.open) return;
      connection.open = false;
      if (this.connection === connection) this.connection = null;
      child.kill();
      const failure = new RuntimeFailure(greeted ? "exited" : "startup", `the GitHub Copilot CLI ${why}`);
      for (const waiter of connection.waiters.values()) waiter.reject(failure);
      connection.waiters.clear();
    };
    child.once("error", (error) => down(`could not be run: ${error.message}`));
    child.once("exit", (code, signal) => down(`stopped (${signal ?? `exit code ${code}`})`));
    // A write to a process that has just died reports here as well as through `exit`.
    child.stdin.on("error", (error) => down(`closed its input: ${error.message}`));
    const reader = new FrameReader();
    child.stdout.on("data", (chunk: Buffer) => {
      try { for (const message of reader.push(chunk)) this.receive(connection, message); }
      catch (error) { down(`sent something that is not JSON-RPC: ${(error as Error).message}`); }
    });
    connection.ready = this.send(connection, "connect", {}).then(() => { greeted = true; });
    return connection;
  }

  private send(connection: Connection, method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!connection.open) return Promise.reject(new RuntimeFailure("exited", "the GitHub Copilot CLI stopped"));
    signal?.throwIfAborted();
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      const settled = () => {
        connection.waiters.delete(id);
        signal?.removeEventListener("abort", aborted);
        hold(connection);
      };
      const aborted = () => { settled(); reject(signal!.reason); };
      connection.waiters.set(id, { resolve: (result) => { settled(); resolve(result); }, reject: (error) => { settled(); reject(error); } });
      signal?.addEventListener("abort", aborted, { once: true });
      hold(connection);
      connection.child.stdin.write(encodeFrame({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private receive(connection: Connection, message: unknown): void {
    if (message === null || typeof message !== "object") return;
    const { id, method, result, error } = message as { id?: unknown; method?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
    if (method !== undefined) {
      // The CLI asking us for something. Nothing is offered, and saying so beats leaving it waiting.
      if (id !== undefined) connection.child.stdin.write(encodeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: "not supported" } }));
      return;
    }
    const waiter = connection.waiters.get(id as number);
    if (!waiter) return; // Aborted: the CLI finishes a request whose caller has gone.
    if (error) waiter.reject(new RuntimeFailure("rpc", String(error.message ?? "request failed"), { code: typeof error.code === "number" ? error.code : null, data: error.data }));
    else waiter.resolve(result);
  }
}

/** Keep the event loop open exactly while an answer is owed. */
function hold({ child, waiters }: Connection): void {
  const pipes = [child.stdin, child.stdout] as unknown as Array<{ ref?: () => void; unref?: () => void }>;
  for (const handle of [child, ...pipes]) {
    if (waiters.size > 0) handle.ref?.(); else handle.unref?.();
  }
}

let shared: CopilotRuntime | null = null;
/** One process for every client here: `eval` makes a client per suite, and each start costs about a second. */
export function sharedRuntime(): CopilotRuntime {
  return shared ??= new CopilotRuntime();
}
