// Stands in for `copilot --headless --stdio`: Content-Length framed JSON-RPC.
let buffer = Buffer.alloc(0);
let writing = Promise.resolve();
const send = (message) => {
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const frame = Buffer.concat([Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`), bytes]);
  // Two writes, cut inside the body, so a reader that assumes whole frames fails.
  writing = writing.then(async () => {
    process.stdout.write(frame.subarray(0, frame.length - 3));
    await new Promise((done) => setTimeout(done, 1));
    process.stdout.write(frame.subarray(frame.length - 3));
  });
};
if (process.argv.includes("refuse-to-start")) process.exit(2);
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const at = buffer.indexOf("\r\n\r\n");
    if (at < 0) return;
    const length = Number(/content-length: (\d+)/i.exec(buffer.subarray(0, at).toString())[1]);
    if (buffer.length < at + 4 + length) return;
    const message = JSON.parse(buffer.subarray(at + 4, at + 4 + length).toString());
    buffer = buffer.subarray(at + 4 + length);
    if (message.method === "connect") send({ id: message.id, result: { ok: true, protocolVersion: 4 } });
    else if (message.method === "echo") send({ id: message.id, result: message.params });
    else if (message.method === "env") send({ id: message.id, result: { pid: process.pid, env: process.env } });
    else if (message.method === "fail") send({ id: message.id, error: { code: -32602, message: "bad", data: { kind: "tooLarge" } } });
    else if (message.method === "die") process.exit(7);
    // "hang" is never answered.
  }
});
