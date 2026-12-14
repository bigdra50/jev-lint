import { strict as assert } from "node:assert";
import { createModelClient, modelSpec, modelCachePath } from "../src/model.ts";
import { Copilot } from "../src/copilot.ts";
import { Jev } from "../src/jev.ts";
import { OpenRouter } from "../src/openrouter.ts";
import { test } from "./harness.ts";

test("model: an explicit native prefix selects OpenRouter while the Jev default is preserved", () => {
  const selected = "openrouter:perplexity/pplx-decider-v1.3:free";
  assert.equal(modelSpec(selected).provider, "openrouter");
  assert.equal(modelSpec(selected).model, "perplexity/pplx-decider-v1.3:free");
  assert.equal(modelSpec(selected).inputUsdPerMillion, 0);
  assert.ok(createModelClient({ model: selected, apiKey: "fixture" }) instanceof OpenRouter);
  assert.equal(modelSpec("jev-1.14.0").provider, "jev");
});

test("model: native caches cannot read Jev verdicts or another model's cache", () => {
  const a = modelCachePath("cache.json", "openrouter:liquid/d1.2-ultra");
  assert.notEqual(a, "cache.json");
  assert.notEqual(a, modelCachePath("cache.json", "openrouter:perplexity/pplx-decider-v1.3:free"));
  assert.equal(modelCachePath("cache.json", "jev-1.14.0"), "cache.json");
  assert.equal(modelCachePath(null, "openrouter:liquid/d1.2-ultra"), null);
});

test("model: invalid native IDs and endpoint overrides fail before requests", () => {
  assert.throws(() => modelSpec("openrouter:unknown/model"), /unknown.*model/i);
  assert.throws(() => createModelClient({ model: "openrouter:liquid/d1.2-ultra", baseUrl: "https://example.com", apiKey: "fixture" }), /base.url|endpoint/i);
});

test("model: ambient router settings cannot redirect an explicitly supplied direct API key", () => {
  const previous = process.env.JEV_LINT_MODEL, routerKey = process.env.OPENROUTER_API_KEY;
  try {
    process.env.JEV_LINT_MODEL = "openrouter:typesafe/jev-1.14";
    process.env.OPENROUTER_API_KEY = "router-fixture";
    assert.ok(!(createModelClient({ apiKey: "direct-fixture" }) instanceof OpenRouter));
    assert.ok(createModelClient({ model: "openrouter:typesafe/jev-1.14", apiKey: "router-fixture" }) instanceof OpenRouter);
  } finally {
    if (previous === undefined) delete process.env.JEV_LINT_MODEL; else process.env.JEV_LINT_MODEL = previous;
    if (routerKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = routerKey;
  }
});

test("model: copilot: is never answered by a client that sends to another provider", () => {
  const selected = "copilot:gpt-6-luna-decisions";
  const names = ["JEV_LINT_MODEL", "OPENROUTER_API_KEY", "TYPESAFE_API_KEY"] as const;
  const previous = names.map((name) => process.env[name]);
  try {
    process.env.OPENROUTER_API_KEY = "router-fixture"; process.env.TYPESAFE_API_KEY = "direct-fixture";
    assert.ok(createModelClient({ model: selected }) instanceof Copilot);
    assert.ok(createModelClient({ model: selected, apiKey: "direct-fixture" }) instanceof Copilot);
    assert.throws(() => new Jev({ model: selected, apiKey: "direct-fixture" }), /copilot/);
    process.env.JEV_LINT_MODEL = selected;
    assert.ok(createModelClient() instanceof Copilot);
    assert.throws(() => new Jev({ apiKey: "direct-fixture" }), /copilot/);
  } finally { names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; }); }
});

test("model: a Copilot selection names its provider, has no price, and rejects ids and endpoints it cannot use", () => {
  const spec = modelSpec("copilot:microsoft-decision-1-1");
  assert.equal(spec.provider, "copilot"); assert.equal(spec.model, "microsoft-decision-1-1");
  assert.equal(spec.inputUsdPerMillion, null); assert.equal(spec.implicitOpenRouter, false);
  assert.match(spec.setup, /copilot login/);
  for (const bad of ["copilot:", "copilot:a b", "copilot:../x"]) assert.throws(() => modelSpec(bad), /copilot/i);
  assert.throws(() => modelSpec("copilot:microsoft-decision-1-1", "https://example.com"), /base-url/);
});

test("model: Copilot verdicts are kept apart from every other model's", () => {
  const paths = ["jev-1.14.0", "openrouter:typesafe/jev-1.14", "copilot:gpt-6-luna-decisions", "copilot:microsoft-decision-1-1"].map((id) => modelCachePath(".jev-lint/verdicts", id));
  assert.equal(new Set(paths).size, paths.length);
  assert.match(paths[2]!, /^\.jev-lint\/verdicts\.copilot-[0-9a-f]{12}$/);
});
