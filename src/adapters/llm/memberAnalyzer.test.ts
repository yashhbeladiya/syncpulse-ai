import test from "node:test";
import assert from "node:assert/strict";
import type { LlmPort, LlmResult } from "./llmPort.js";
import type { Member, ResearchSource } from "../../domain/schemas.js";

// Provide config before importing modules that validate env at load time, and
// pin the model names + escalation threshold so the assertions are stable.
process.env.NODE_ENV = "test";
process.env.SLACK_BOT_TOKEN ??= "test";
process.env.SLACK_APP_TOKEN ??= "test";
process.env.SLACK_SIGNING_SECRET ??= "test";
process.env.SLACK_PRIVATE_CHANNEL_ID ??= "test";
process.env.OPENAI_API_KEY ??= "test";
process.env.DATABASE_URL ??= "postgres://test";
process.env.OPENAI_MODEL = "cheap";
process.env.OPENAI_STRONG_MODEL = "strong";
process.env.ESCALATION_THRESHOLD = "60";

const { MemberAnalyzer } = await import("./memberAnalyzer.js");

const member: Member = { name: "Test User" };
const research: ResearchSource[] = [];

function result(model: string, fitScore: number): LlmResult {
  return {
    analysis: { fitScore, insights: ["insight"], recommendations: ["rec"] },
    model,
    usage: { inputTokens: 10, outputTokens: 5 },
    estimatedCostUsd: 0,
  };
}

/** A scriptable LlmPort that records which models were called. */
class FakeLlm implements LlmPort {
  readonly calls: string[] = [];
  constructor(private readonly behavior: (model: string) => LlmResult) {}
  async analyzeMember(model: string, _m: Member, _r: ResearchSource[]): Promise<LlmResult> {
    this.calls.push(model);
    return this.behavior(model);
  }
}

test("low triage score is not escalated — only the cheap model runs", async () => {
  const llm = new FakeLlm((m) => result(m, 30));
  const out = await new MemberAnalyzer(llm).analyze(member, research);
  assert.equal(out.fitScore, 30);
  assert.deepEqual(llm.calls, ["cheap"]);
});

test("promising triage score escalates to the strong model and keeps its result", async () => {
  const llm = new FakeLlm((m) => result(m, m === "strong" ? 85 : 75));
  const out = await new MemberAnalyzer(llm).analyze(member, research);
  assert.deepEqual(llm.calls, ["cheap", "strong"]);
  assert.equal(out.fitScore, 85);
});

test("cheap model failure falls back to the strong model", async () => {
  const llm = new FakeLlm((m) => {
    if (m === "cheap") throw new Error("rate limited");
    return result(m, 90);
  });
  const out = await new MemberAnalyzer(llm).analyze(member, research);
  assert.deepEqual(llm.calls, ["cheap", "strong"]);
  assert.equal(out.fitScore, 90);
});

test("all model attempts failing yields the safe fallback analysis", async () => {
  const llm = new FakeLlm(() => {
    throw new Error("provider down");
  });
  const out = await new MemberAnalyzer(llm).analyze(member, research);
  assert.equal(out.fitScore, 0);
  assert.deepEqual(llm.calls, ["cheap", "strong"]);
});

test("escalation failure keeps the triage result rather than dropping it", async () => {
  const llm = new FakeLlm((m) => {
    if (m === "strong") throw new Error("timeout");
    return result(m, 70);
  });
  const out = await new MemberAnalyzer(llm).analyze(member, research);
  assert.equal(out.fitScore, 70);
  assert.deepEqual(llm.calls, ["cheap", "strong"]);
});
