import { strict as assert } from "node:assert";
import { Copilot, COPILOT_MAX_IN_FLIGHT, COPILOT_MAX_QUESTIONS, type DecisionsRequest } from "../src/copilot.ts";
import { RuntimeFailure, Slots } from "../src/copilot-runtime.ts";
import { JevError, type JevErrorKind } from "../src/jev.ts";
import { readAnswer, readChoice } from "../src/questions.ts";
import { testAsync } from "./harness.ts";
import type { Question } from "../src/types.ts";

const MODEL = "gpt-6-luna-decisions";
const noul: Question = { type: "noul", instructions: { statement: "The name contradicts the body." }, criteria: { true: "Contradiction.", false: "Consistent." } };
const score: Question = { type: "score", instructions: { rule: "Pure names are pure." }, criteria: ["n/a", "Fine.", "Arguable.", "Broken."] };
const choice: Question = { type: "choice", instructions: { task: "Why?" }, criteria: { "SQL injection": "A query is built from input.", other: "Something else." } };

/** A client over a stand-in for the CLI; every request it would send is recorded. */
function client(reply: (request: DecisionsRequest) => unknown, options: Record<string, unknown> = {}) {
  const sent: DecisionsRequest[] = [];
  const copilot = new Copilot({ model: MODEL, retries: 0, rateLimitRetries: 0, rateLimitWaitMs: 1, ...options,
    runtime: { slots: new Slots(COPILOT_MAX_IN_FLIGHT), request: async (method: string, params: unknown) => {
      assert.equal(method, "decisions.ask");
      sent.push(params as DecisionsRequest);
      return reply(params as DecisionsRequest);
    } } });
  return { copilot, sent };
}
const yes = (request: DecisionsRequest) => ({ model: MODEL, latencyMs: 1, usage: { inputTokens: 10, outputTokens: 1 }, answers: request.questions.map((q) => ({ name: q.name, kind: "boolean", probability: 0.9 })) });

await testAsync("copilot: each question kind is translated and its answer read back by position", async () => {
  const state = { source: "function isEmpty() {}" };
  const { copilot, sent } = client(() => ({ model: MODEL, latencyMs: 1, usage: { inputTokens: 100, outputTokens: 3 }, answers: [
    { name: "n", kind: "boolean", probability: 0.8 },
    { name: "s", kind: "score", score: 3.0000000000000004, level: "level-3", confidence: 1.0000000000000002, probabilities: [0, 0, 0, 1].map((probability, i) => ({ label: `level-${i}`, probability })) },
    { name: "c", kind: "choice", value: "option-0", tied: false, confidence: 0.4, probabilities: [{ value: "option-0", probability: 0.7 }, { value: "option-1", probability: 0.3 }] },
  ] }));
  const { answers } = await copilot.askSplitting(state, { n: noul, s: score, c: choice });
  assert.deepEqual(sent[0]!.context, { kind: "json", value: state });
  assert.equal(sent[0]!.model, MODEL);
  assert.deepEqual(sent[0]!.questions, [
    { kind: "boolean", name: "n", instructions: JSON.stringify(noul.instructions), whenTrue: "Contradiction.", whenFalse: "Consistent." },
    { kind: "score", name: "s", instructions: JSON.stringify(score.instructions), levels: ["n/a", "Fine.", "Arguable.", "Broken."].map((description, i) => ({ label: `level-${i}`, description })) },
    { kind: "choice", name: "c", instructions: JSON.stringify(choice.instructions), options: [{ value: "option-0", description: "SQL injection: A query is built from input." }, { value: "option-1", description: "other: Something else." }] },
  ]);
  assert.equal(readAnswer(answers, "n", "noul")?.value, 0.8);
  assert.deepEqual(readAnswer(answers, "s", "score"), { value: 3, confidence: 1, kind: "score", probabilities: { 0: 0, 1: 0, 2: 0, 3: 1 } });
  assert.deepEqual(readChoice(answers, "c", ["SQL injection", "other"]), { choice: "SQL injection", confidence: 0.4, probabilities: { "SQL injection": 0.7, other: 0.3 } });
  assert.equal(copilot.spent.inputTokens, 100); assert.equal(copilot.servedModel, MODEL);
});

await testAsync("copilot: a criterion written with examples reaches the model whole", async () => {
  const detailed = { what: "Contradiction.", examples: ["isEmpty that writes"], not_for: "style" };
  const { copilot, sent } = client(yes);
  await copilot.askSplitting({}, { n: { ...noul, criteria: { true: detailed, false: "Consistent." } } as Question });
  const asked = sent[0]!.questions[0]!;
  assert.ok(asked.kind === "boolean"); assert.deepEqual(JSON.parse(asked.whenTrue), detailed); assert.equal(asked.whenFalse, "Consistent.");
});

await testAsync("copilot: refused, missing, mistyped and out-of-range answers are no verdict, never a low one", async () => {
  const { copilot } = client(() => ({ model: MODEL, latencyMs: 1, answers: [
    { name: "refused", kind: "refused" },
    { name: "kind", kind: "boolean", probability: 0.1 },
    { name: "range", kind: "boolean", probability: 1.5 },
    { name: "short", kind: "score", score: 1, level: "level-1", confidence: 0.5, probabilities: [{ label: "level-1", probability: 1 }] },
    { name: "stranger", kind: "boolean", probability: 0.9 },
    { name: "good", kind: "boolean", probability: 0.2 },
  ] }));
  const { answers } = await copilot.askSplitting({}, { refused: noul, kind: score, range: noul, short: score, absent: noul, good: noul });
  assert.deepEqual(answers, { good: { type: "noul", noul: 0.2 } });
});

await testAsync("copilot: a question outside the service's shape is left unanswered without failing the rest", async () => {
  const long: Question = { ...score, criteria: Array.from({ length: 11 }, (_, i) => `l${i}`) };
  const { copilot, sent } = client(yes);
  const { answers } = await copilot.askSplitting({}, { long, ok: noul });
  assert.deepEqual(Object.keys(answers!), ["ok"]);
  assert.deepEqual(sent[0]!.questions.map((q) => q.name), ["ok"]);
  assert.deepEqual((await copilot.askSplitting({}, { long })).answers, {});
  assert.deepEqual((await copilot.askSplitting({}, {})).answers, {});
  assert.equal(sent.length, 1);
});

await testAsync("copilot: any number of questions goes out in requests within the limit, with the state unchanged", async () => {
  for (const n of [1, 32, 33, 64, 65, 100]) {
    const state = { source: "x" }, { copilot, sent } = client(yes);
    const questions: Record<string, Question> = Object.fromEntries(Array.from({ length: n }, (_, i) => [`q${i}`, noul]));
    const result = await copilot.askSplitting(state, questions);
    assert.deepEqual(Object.keys(result.answers!), Object.keys(questions));
    assert.ok(sent.every((r) => r.questions.length <= COPILOT_MAX_QUESTIONS));
    assert.ok(sent.every((r) => r.context.value === state || JSON.stringify(r.context.value) === JSON.stringify(state)));
    assert.equal(sent.length, Math.ceil(n / COPILOT_MAX_QUESTIONS));
    assert.equal(result.usage!.input_tokens, 10 * sent.length);
  }
});

await testAsync("copilot: at most the connection's capacity is in flight, however many batches the runner starts", async () => {
  let now = 0, peak = 0;
  const { copilot } = client(async () => { peak = Math.max(peak, ++now); await new Promise((r) => setTimeout(r, 2)); now--; return { model: MODEL, latencyMs: 1, answers: [] }; });
  await Promise.all(Array.from({ length: 50 }, () => copilot.askSplitting({}, { q: noul })));
  assert.equal(peak, COPILOT_MAX_IN_FLIGHT);
});

await testAsync("copilot: every failure lands on the action a caller can take", async () => {
  const rpc = (kind: string, extra = {}) => new RuntimeFailure("rpc", "said no", { code: -32603, data: { kind, ...extra } });
  const cases: Array<[RuntimeFailure, JevErrorKind, number]> = [
    [rpc("unauthenticated"), "auth", 1], [rpc("notEnabled"), "auth", 1], [rpc("noModel"), "auth", 1],
    [new RuntimeFailure("startup", "no binary"), "auth", 1],
    [new RuntimeFailure("rpc", "Unhandled method", { code: -32601 }), "auth", 1],
    [rpc("tooLarge"), "too_big", 1], [rpc("invalidRequest", { violations: [{ rule: "maxQuestions" }] }), "too_big", 1],
    [rpc("invalidRequest", { violations: [{ rule: "jsonDepth" }] }), "other", 1],
    [rpc("timeout"), "other", 2], [rpc("unavailable"), "other", 2], [rpc("upstreamProtocol"), "other", 2],
    [rpc("a kind added later"), "other", 2], [new RuntimeFailure("exited", "died"), "other", 2],
    [rpc("overloaded"), "other", 4], [rpc("rateLimited", { retryAfterMs: 1 }), "other", 4],
  ];
  for (const [failure, kind, attempts] of cases) {
    const { copilot, sent } = client(() => { throw failure; }, { retries: 1, rateLimitRetries: 3 });
    await assert.rejects(() => copilot.askSplitting({}, { q: noul }), (e: unknown) => e instanceof JevError && e.kind === kind, `${failure.kind} ${JSON.stringify(failure.data)}`);
    assert.equal(sent.length, attempts, JSON.stringify(failure.data));
  }
});

await testAsync("copilot: a request over the size limit is halved and its answers joined", async () => {
  const { copilot } = client((request) => { if (request.questions.length > 1) throw new RuntimeFailure("rpc", "too large", { code: -32602, data: { kind: "tooLarge" } }); return yes(request); });
  const result = await copilot.askSplitting({}, { a: noul, b: noul, c: noul });
  assert.deepEqual(Object.keys(result.answers!), ["a", "b", "c"]);
});

await testAsync("copilot: a reply that is not an answer set is an error, not an empty pass", async () => {
  for (const reply of [null, [], {}, { model: MODEL }, { model: MODEL, answers: {} }, { model: 1, answers: [] }]) {
    await assert.rejects(() => client(() => reply).copilot.askSplitting({}, { q: noul }), JevError);
  }
});

await testAsync("copilot: spend is marked unpriced, and request budgets still bind", async () => {
  const { copilot, sent } = client(yes, { budget: { maxRequests: 1 } });
  await copilot.askSplitting({}, { q: noul });
  assert.equal(copilot.spent.unpriced, true);
  await assert.rejects(() => copilot.askSplitting({}, { q: noul }), /budget/);
  assert.equal(sent.length, 1);
});
