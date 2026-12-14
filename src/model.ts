import { createHash } from "node:crypto";
import { extname } from "node:path";
import { Copilot, COPILOT_ENDPOINT, COPILOT_MAPPING, COPILOT_SETUP, copilotAvailable, copilotModel } from "./copilot.ts";
import { Jev, API_KEY_VARS, API_KEY_SETUP, COPILOT_MODEL_PREFIX, DEFAULT_MODEL, USD_PER_MTOK, fromEnv, type JevOptions, type AskClient } from "./jev.ts";
import { OpenRouter, OPENROUTER_MODELS, OPENROUTER_JEV, OPENROUTER_ENDPOINT, OPENROUTER_KEY_SETUP, type OpenRouterModel } from "./openrouter.ts";

export interface ModelSpec { provider: "jev" | "openrouter" | "copilot"; model: string; implicitOpenRouter: boolean; /** Null when the provider publishes none. */ inputUsdPerMillion: number | null; keyAvailable: boolean; setup: string }
export function modelSpec(requested: string | null = null, baseUrl: string | null = null): ModelSpec {
  const model = requested ?? process.env.JEV_LINT_MODEL ?? DEFAULT_MODEL;
  if (model.startsWith(COPILOT_MODEL_PREFIX)) {
    if (baseUrl) throw new Error("--base-url cannot override the Copilot CLI");
    return { provider: "copilot", model: copilotModel(model), implicitOpenRouter: false, inputUsdPerMillion: null, keyAvailable: copilotAvailable(), setup: COPILOT_SETUP };
  }
  const routerKey = fromEnv(["OPENROUTER_API_KEY"]);
  const id = model.startsWith("openrouter:") ? model.slice("openrouter:".length)
    : model === DEFAULT_MODEL && routerKey ? OPENROUTER_JEV : null;
  if (id === null) return { provider: "jev", model, implicitOpenRouter: false, inputUsdPerMillion: USD_PER_MTOK, keyAvailable: !!fromEnv(API_KEY_VARS), setup: API_KEY_SETUP };
  if (!Object.hasOwn(OPENROUTER_MODELS, id)) throw new Error(`unknown OpenRouter decisions model: ${id}`);
  if (baseUrl && baseUrl.replace(/\/+$/, "") !== OPENROUTER_ENDPOINT) throw new Error("--base-url cannot override the OpenRouter endpoint");
  return { provider: "openrouter", model: id, implicitOpenRouter: !model.startsWith("openrouter:"), inputUsdPerMillion: OPENROUTER_MODELS[id as OpenRouterModel].inputUsdPerMillion,
    keyAvailable: !!routerKey, setup: OPENROUTER_KEY_SETUP };
}
/** The model id a client created for `requested` reports as its `model`: what recorded answers are keyed on. */
export function answeringModel(requested: string | null = null, baseUrl: string | null = null): string {
  return modelSpec(requested, baseUrl).model;
}
export function createModelClient(options: JevOptions = {}): AskClient {
  const requested = options.model ?? process.env.JEV_LINT_MODEL ?? DEFAULT_MODEL;
  // An explicit direct-client credential must never follow an ambient provider selection.
  if (options.apiKey != null && !options.model?.startsWith("openrouter:") && !options.model?.startsWith(COPILOT_MODEL_PREFIX)) {
    return new Jev({ ...options, model: requested.startsWith("openrouter:") || requested.startsWith(COPILOT_MODEL_PREFIX) ? DEFAULT_MODEL : requested });
  }
  const spec = modelSpec(requested, options.baseUrl);
  if (spec.provider === "jev") return new Jev({ ...options, model: spec.model });
  if (spec.provider === "copilot") {
    const { model: _model, baseUrl: _baseUrl, apiKey: _apiKey, fetch: _fetch, ...rest } = options;
    return new Copilot({ ...rest, model: spec.model });
  }
  const { model: _model, baseUrl, ...rest } = options;
  return new OpenRouter({ ...rest, model: spec.model as OpenRouterModel });
}
/** Keep all existing Jev cache locations; native backends use a separate model-scoped file. */
export function modelCachePath(path: string | null, model: string | null = null): string | null {
  const spec = modelSpec(model);
  if (!path || spec.provider === "jev") return path;
  const identity = spec.provider === "copilot" ? `copilot-v${COPILOT_MAPPING}\0${COPILOT_ENDPOINT}` : `native-v1\0${OPENROUTER_ENDPOINT}`;
  const suffix = createHash("sha256").update(`${identity}\0${spec.model}`).digest("hex").slice(0, 12);
  const extension = extname(path);
  return `${extension ? path.slice(0, -extension.length) : path}.${spec.provider}-${suffix}${extension}`;
}
