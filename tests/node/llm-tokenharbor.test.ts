import assert from "node:assert/strict";
import test from "node:test";

import { providerChain, settlementModels } from "../../lib/llm";

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

const KEYS = { TOKENHARBOR_API_KEY: "th", GEMINI_API_KEY: "g", LLM_PROVIDER: undefined, SETTLEMENT_MODELS: undefined, GROQ_API_KEY: undefined, OPENROUTER_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };

test("TokenHarbor (DeepSeek) is tried first, Gemini is the fallback", () => {
  withEnv(KEYS, () => {
    assert.deepEqual(providerChain({ role: "web" }), ["tokenharbor", "gemini"]);
    assert.deepEqual(providerChain({ role: "web", preferFree: true }), ["tokenharbor", "gemini"]);
  });
});

test("settlement may use DeepSeek, the audit role never spends TokenHarbor", () => {
  withEnv(KEYS, () => {
    assert.ok(settlementModels().includes("deepseek-v4.1-flash:free"));
    assert.equal(providerChain({ role: "oracle", settlement: true })[0], "tokenharbor");
    assert.ok(!providerChain({ role: "audit" }).includes("tokenharbor"));
  });
});

test("Gemini ':free' ids stay off the settlement list", () => {
  withEnv({ ...KEYS, SETTLEMENT_MODELS: "gemini-x:free,deepseek-v4.1-flash:free,gemini-3.5-flash" }, () => {
    assert.deepEqual(settlementModels(), ["deepseek-v4.1-flash:free", "gemini-3.5-flash"]);
  });
});
