import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CopilotRuntime, FrameReader, RuntimeFailure, Slots, copilotCommand, encodeFrame, runtimeEnv } from "../src/copilot-runtime.ts";
import { test, testAsync } from "./harness.ts";

const fixture = resolve(import.meta.dirname, "fixtures/copilot/runtime.mjs");
const start = (...extra: string[]) => new CopilotRuntime({ command: process.execPath, args: [fixture, ...extra] });

test("copilot runtime: frames survive every chunk boundary, including inside a multibyte character", () => {
  const messages = [{ id: 1, result: "日本語 🦀" }, { id: 2, result: "" }];
  const bytes = Buffer.concat(messages.map(encodeFrame));
  for (let size = 1; size <= bytes.length; size++) {
    const reader = new FrameReader(), got: unknown[] = [];
    for (let at = 0; at < bytes.length; at += size) got.push(...reader.push(bytes.subarray(at, at + size)));
    assert.deepEqual(got, messages, `chunks of ${size}`);
  }
  assert.throws(() => new FrameReader().push(Buffer.from("Nonsense: 1\r\n\r\n{}")), /frame/);
});

test("copilot runtime: provider keys stay out of the child, and an existing feature flag is kept", () => {
  const env = runtimeEnv({ PATH: "/bin", TYPESAFE_API_KEY: "a", TYPESAFEAI_API_KEY: "b", OPENROUTER_API_KEY: "c", CLOUDFLARE_API_TOKEN: "d", GH_TOKEN: "login", COPILOT_CLI_ENABLED_FEATURE_FLAGS: "OTHER" });
  assert.deepEqual(env, { PATH: "/bin", GH_TOKEN: "login", COPILOT_CLI_ENABLED_FEATURE_FLAGS: "OTHER,DECISIONS_API" });
  assert.equal(runtimeEnv({ COPILOT_CLI_ENABLED_FEATURE_FLAGS: "DECISIONS_API" }).COPILOT_CLI_ENABLED_FEATURE_FLAGS, "DECISIONS_API");
});

test("copilot runtime: the command is the override when it is executable, else copilot on PATH, else nothing", () => {
  assert.equal(copilotCommand({ JEV_LINT_COPILOT: process.execPath, PATH: "" }), process.execPath);
  assert.equal(copilotCommand({ JEV_LINT_COPILOT: "/missing/copilot", PATH: process.env.PATH }), null);
  assert.equal(copilotCommand({ PATH: "/missing" }), null);
});

await testAsync("copilot runtime: concurrent requests are answered by id and errors keep their data", async () => {
  const runtime = start();
  try {
    const values = Array.from({ length: 20 }, (_, i) => ({ text: `値${i}` }));
    assert.deepEqual(await Promise.all(values.map((v) => runtime.request("echo", v))), values);
    await assert.rejects(() => runtime.request("fail", {}), (e: unknown) => e instanceof RuntimeFailure && e.kind === "rpc" && (e.data as { kind: string }).kind === "tooLarge");
  } finally { runtime.close(); }
});

await testAsync("copilot runtime: a dead process fails everything waiting and the next request starts another", async () => {
  const runtime = start();
  try {
    const first = await runtime.request("env", {}) as { pid: number };
    const waiting = [runtime.request("hang", {}), runtime.request("die", {})];
    for (const r of await Promise.allSettled(waiting)) assert.ok(r.status === "rejected" && r.reason instanceof RuntimeFailure && r.reason.kind === "exited");
    const second = await runtime.request("env", {}) as { pid: number };
    assert.notEqual(second.pid, first.pid);
  } finally { runtime.close(); }
});

await testAsync("copilot runtime: one that cannot start is told apart from one that died", async () => {
  for (const runtime of [start("refuse-to-start"), new CopilotRuntime({ command: "/missing/copilot" })]) {
    await assert.rejects(() => runtime.request("echo", {}), (e: unknown) => e instanceof RuntimeFailure && e.kind === "startup");
  }
});

await testAsync("copilot runtime: an aborted request rejects without disturbing the others", async () => {
  const runtime = start();
  try {
    const abort = new AbortController();
    const hanging = runtime.request("hang", {}, abort.signal);
    const other = runtime.request("echo", { ok: 1 });
    abort.abort(new Error("stop"));
    await assert.rejects(() => hanging, /stop/);
    assert.deepEqual(await other, { ok: 1 });
  } finally { runtime.close(); }
});

test("copilot runtime: an idle runtime does not keep the process alive", () => {
  const module = pathToFileURL(resolve(import.meta.dirname, "../src/copilot-runtime.ts")).href;
  const script = `import { CopilotRuntime } from ${JSON.stringify(module)};
    const r = new CopilotRuntime({ command: process.execPath, args: [${JSON.stringify(fixture)}] });
    console.log(JSON.stringify(await r.request("echo", { done: true })));`;
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(ran.signal, null, "killed by the timeout: the child held the loop open");
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), '{"done":true}');
});

await testAsync("copilot runtime: slots bound what is in flight and are returned when the work throws", async () => {
  const slots = new Slots(3); let now = 0, peak = 0;
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => slots.run(async () => {
    now++; peak = Math.max(peak, now);
    await new Promise((r) => setTimeout(r, 1));
    now--;
    if (i % 2) throw new Error("x");
    return i;
  })));
  assert.equal(peak, 3); assert.equal(now, 0);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 10);
});
