/**
 * GitHub Copilot decision models for the existing System One runner.
 *
 * Three question kinds map one to one (noul/boolean, score, choice). What
 * differs is the envelope: instructions are a string, scales and options are
 * named, at most 32 questions travel together, and a question can be refused.
 */
import { COPILOT_MODEL_PREFIX, Jev, JevError, type JevOptions } from "./jev.ts";
import { RuntimeFailure, copilotCommand, sharedRuntime, type DecisionsRuntime } from "./copilot-runtime.ts";
import type { Criterion, Question, Spend, SystemOneResponse } from "./types.ts";

export { COPILOT_MAX_IN_FLIGHT } from "./copilot-runtime.ts";
export const COPILOT_MAX_QUESTIONS = 32;
/** Levels of a score and options of a choice, both inclusive. */
const SCALE = { min: 2, max: 10 };
/** The longest deadline the CLI accepts; its default of 5 s includes time spent queueing there. */
const DEADLINE_MS = 30_000;
export const COPILOT_ENDPOINT = "copilot-cli:decisions.ask";
/** Part of the cache path: raise it when the same question starts reaching the model in different words. */
export const COPILOT_MAPPING = 1;
export const COPILOT_SETUP = "Install the GitHub Copilot CLI (https://github.com/github/copilot-cli), run: copilot login (JEV_LINT_COPILOT names a binary that is not on PATH)";

export const copilotAvailable = (): boolean => copilotCommand() !== null;

/** The id after `copilot:`. Which ids exist is the account's, so only the shape is checked here. */
export function copilotModel(selected: string): string {
  const id = selected.slice(COPILOT_MODEL_PREFIX.length);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`invalid Copilot decision model: ${selected}`);
  return id;
}

export type DecisionQuestion = { name: string; instructions: string } & (
  | { kind: "boolean"; whenTrue: string; whenFalse: string }
  | { kind: "score"; levels: Array<{ label: string; description: string }> }
  | { kind: "choice"; options: Array<{ value: string; description: string }> }
);
export interface DecisionsRequest { model: string; context: { kind: "json"; value: unknown }; questions: DecisionQuestion[]; timeoutMs: number }

export interface CopilotOptions extends Omit<JevOptions, "apiKey" | "baseUrl" | "model" | "fetch"> {
  model: string;
  runtime?: DecisionsRuntime;
}

export class Copilot extends Jev {
  private readonly runtime: DecisionsRuntime;

  constructor({ model, runtime = sharedRuntime(), ...options }: CopilotOptions) {
    super({ ...options, model,
      // The CLI holds the credential. Left empty, the base class would go and read another provider's.
      apiKey: "copilot-cli", baseUrl: COPILOT_ENDPOINT,
      fetch: (_url, init) => decide(runtime, JSON.parse(String(init?.body)), init?.signal ?? undefined),
    });
    this.runtime = runtime;
  }

  override get endpointIdentity(): string { return COPILOT_ENDPOINT; }
  // No price is published, so the total is marked as unknown; `maxUsd` has nothing to bind on.
  override get usd(): number { return 0; }
  override get spent(): Spend { return { ...super.spent, unpriced: true }; }
  protected override estimateUsd(): number { return 0; }

  /** The slot is held across retries: a connection that said `overloaded` is not helped by one more request. */
  override ask(state: unknown, questions: Record<string, Question>): Promise<SystemOneResponse> {
    return this.runtime.slots.run(() => super.ask(state, questions));
  }

  override async askSplitting(state: unknown, questions: Record<string, Question>): Promise<SystemOneResponse> {
    const askable = Object.entries(questions).filter(([name, question]) => toDecision(name, question) !== null);
    const merged: SystemOneResponse = { answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    this.splits += Math.max(0, Math.ceil(askable.length / COPILOT_MAX_QUESTIONS) - 1);
    for (let i = 0; i < askable.length; i += COPILOT_MAX_QUESTIONS) {
      const response = await super.askSplitting(state, Object.fromEntries(askable.slice(i, i + COPILOT_MAX_QUESTIONS)));
      Object.assign(merged.answers!, response.answers);
      merged.usage!.input_tokens! += response.usage?.input_tokens ?? 0;
      merged.usage!.output_tokens! += response.usage?.output_tokens ?? 0;
      merged.model = response.model ?? merged.model;
    }
    return merged;
  }
}

/**
 * Null when the service has no shape for the question. One such question fails
 * the whole request, so it is left out and reads as no verdict.
 *
 * Levels and options go by position: an option value may hold only letters,
 * digits and `._:/@-`, which a rule's own labels need not respect.
 */
function toDecision(name: string, question: Question): DecisionQuestion | null {
  const instructions = JSON.stringify(question.instructions);
  if (question.type === "noul") return { kind: "boolean", name, instructions, whenTrue: criterion(question.criteria.true), whenFalse: criterion(question.criteria.false) };
  const size = question.type === "score" ? question.criteria.length : Object.keys(question.criteria).length;
  if (size < SCALE.min || size > SCALE.max) return null;
  if (question.type === "score") return { kind: "score", name, instructions, levels: question.criteria.map((description, i) => ({ label: `level-${i}`, description })) };
  return { kind: "choice", name, instructions, options: Object.entries(question.criteria).map(([label, text], i) => ({ value: `option-${i}`, description: `${label}: ${text}` })) };
}

const criterion = (value: Criterion): string => typeof value === "string" ? value : JSON.stringify(value);

async function decide(runtime: DecisionsRuntime, body: { model: string; state: unknown; questions: Record<string, Question> }, signal?: AbortSignal): Promise<Response> {
  const request: DecisionsRequest = {
    model: body.model,
    context: { kind: "json", value: body.state },
    questions: Object.entries(body.questions).map(([name, question]) => toDecision(name, question)).filter((q) => q !== null),
    timeoutMs: DEADLINE_MS,
  };
  let result: unknown;
  try { result = await runtime.request("decisions.ask", request, signal); }
  catch (error) {
    if (error instanceof RuntimeFailure) return failed(error, body.model);
    throw error;
  }
  if (!record(result) || typeof result.model !== "string" || !Array.isArray(result.answers)) return new Response("the GitHub Copilot CLI returned no answer set", { status: 502 });
  const answers: Record<string, unknown> = {};
  for (const raw of result.answers) {
    if (!record(raw) || typeof raw.name !== "string" || !Object.hasOwn(body.questions, raw.name)) continue;
    const answer = fromDecision(raw, body.questions[raw.name]!);
    if (answer) answers[raw.name] = answer;
  }
  const usage = record(result.usage) ? { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens } : undefined;
  return Response.json({ model: result.model, answers, usage });
}

/** Null for a refusal, or for anything that does not answer the question that was asked. */
function fromDecision(raw: Record<string, unknown>, question: Question): Record<string, unknown> | null {
  if (question.type === "noul") {
    const noul = raw.kind === "boolean" ? within(raw.probability, 1) : null;
    return noul === null ? null : { type: "noul", noul };
  }
  if (raw.kind !== question.type) return null;
  const labels = question.type === "score" ? question.criteria.map((_, i) => String(i)) : Object.keys(question.criteria);
  const mass = masses(raw.probabilities, question.type === "score" ? "label" : "value", question.type === "score" ? "level" : "option", labels.length);
  const confidence = within(raw.confidence, 1);
  if (!mass || confidence === null) return null;
  const probabilities = Object.fromEntries(labels.map((label, i) => [label, mass[i]]));
  if (question.type === "score") {
    const score = within(raw.score, labels.length - 1);
    return score === null ? null : { type: "score", score, confidence, probabilities };
  }
  const chosen = labels.findIndex((_, i) => raw.value === `option-${i}`);
  return chosen < 0 ? null : { type: "choice", choice: labels[chosen], confidence, probabilities };
}

/** The probability of every position in order, or null if any is absent, out of place or out of range. */
function masses(raw: unknown, key: "label" | "value", prefix: "level" | "option", size: number): number[] | null {
  if (!Array.isArray(raw) || raw.length !== size) return null;
  const values = raw.map((entry, i) => record(entry) && entry[key] === `${prefix}-${i}` ? within(entry.probability, 1) : null);
  return values.every((value) => value !== null) ? values : null;
}

/** A number in 0..max. Only floating-point residue is absorbed: an expected level comes back as 3.0000000000000004. */
function within(value: unknown, max: number): number | null {
  if (typeof value !== "number" || !(value >= -1e-9 && value <= max + 1e-9)) return null;
  return Math.min(max, Math.max(0, value));
}

/** Thrown where sending again cannot help; a status, read by the base class's retries, where it can. */
function failed(failure: RuntimeFailure, model: string): Response {
  const data = record(failure.data) ? failure.data : {};
  const rules = Array.isArray(data.violations) ? data.violations.map((v) => record(v) ? String(v.rule) : "") : [];
  const refuse = (message: string) => new JevError(message, { kind: "auth" });
  if (failure.kind === "startup") throw refuse(`${failure.message}. ${COPILOT_SETUP}`);
  if (failure.kind === "exited") return new Response(failure.message, { status: 503 });
  if (failure.code === -32601) throw refuse("this GitHub Copilot CLI has no decision models; run: copilot update");
  switch (data.kind) {
    case "unauthenticated": throw refuse(`GitHub Copilot is not signed in. ${COPILOT_SETUP}`);
    case "notEnabled": throw refuse("decision models are turned off for this GitHub Copilot CLI or account");
    case "noModel": throw refuse(`GitHub Copilot offers this account no decision model named ${model}`);
    case "tooLarge": throw new JevError(`GitHub Copilot: ${failure.message}`, { kind: "too_big" });
    case "invalidRequest":
      if (rules.includes("maxQuestions")) throw new JevError(`GitHub Copilot: ${failure.message}`, { kind: "too_big" });
      return new Response(`${failure.message} ${rules.join(", ")}`.trim(), { status: 400 });
    case "rateLimited": case "overloaded":
      return new Response(failure.message, { status: 429, headers: typeof data.retryAfterMs === "number" && data.retryAfterMs >= 0 ? { "retry-after": String(data.retryAfterMs / 1000) } : {} });
    default:
      return new Response(`${failure.message} (${String(data.kind ?? failure.code)})`, { status: 503 });
  }
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
