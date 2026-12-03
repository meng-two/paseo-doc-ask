import assert from "node:assert/strict";
import { test } from "node:test";
import { explainToEnd, matchesAgentModel, providerModelId, sameModelConfig } from "../shared/explain.ts";

test("explainToEnd keeps waiting until the answer arrives", async () => {
  const waits = [];
  const replies = [{ answer: null }, { answer: null }, { answer: "답" }];
  const result = await explainToEnd(
    async () => ({ answer: null }),
    async (input) => {
      waits.push(input.requestId);
      return replies.shift();
    },
    { requestId: "r1" },
  );
  assert.deepEqual(result, { answer: "답" });
  assert.deepEqual(waits, ["r1", "r1", "r1"]);
});

test("explainToEnd returns a quick answer without waiting", async () => {
  const result = await explainToEnd(
    async () => ({ answer: "바로" }),
    async () => assert.fail("should not wait"),
    { requestId: "r2" },
  );
  assert.deepEqual(result, { answer: "바로" });
});

test("explainToEnd keeps agentId when provided and omits it when null", async () => {
  const withId = await explainToEnd(
    async () => ({ answer: null, agentId: null }),
    async () => ({ answer: "완료", agentId: "ag-42" }),
    { requestId: "r3" },
  );
  assert.deepEqual(withId, { answer: "완료", agentId: "ag-42" });

  const withoutId = await explainToEnd(
    async () => ({ answer: "완료", agentId: null }),
    async () => assert.fail("should not wait"),
    { requestId: "r4" },
  );
  assert.deepEqual(withoutId, { answer: "완료" });
});

test("providerModelId preserves slashes inside the model id", () => {
  assert.equal(providerModelId("claude", "claude-sonnet-5-5"), "claude/claude-sonnet-5-5");
  assert.equal(providerModelId("opencode", "opencode/flint-40b-free"), "opencode/opencode/flint-40b-free");
});

test("sameModelConfig and matchesAgentModel compare provider, model, and thinkingOptionId", () => {
  const base = { provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium" };
  assert.equal(sameModelConfig(base, { provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium" }), true);
  assert.equal(sameModelConfig(base, { provider: "codex", model: "gpt-5.4", thinkingOptionId: "high" }), false);
  assert.equal(
    sameModelConfig(
      { provider: "opencode", model: "opencode/big-pickle", thinkingOptionId: null },
      { provider: "opencode", model: "opencode/big-pickle", thinkingOptionId: null },
    ),
    true,
  );
  assert.equal(matchesAgentModel({ provider: "codex", model: "gpt-5.4", thinkingOptionId: "medium" }, base), true);
  assert.equal(matchesAgentModel({ provider: "codex", model: "gpt-5.4", thinkingOptionId: null }, base), false);
  assert.equal(
    matchesAgentModel(
      { provider: "opencode", model: "opencode/big-pickle", thinkingOptionId: null },
      { provider: "opencode", model: "opencode/big-pickle", thinkingOptionId: null },
    ),
    true,
  );
});
