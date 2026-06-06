import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import type { Analysis, Member, ResearchSource } from "../../domain/schemas.js";
import type { LlmPort } from "./llmPort.js";

/** Used only when EVERY model attempt fails — we still return a safe shape. */
const FALLBACK: Analysis = {
  fitScore: 0,
  insights: ["Unable to analyze member due to an upstream error."],
  recommendations: ["Manually review this member for potential engagement."],
};

/**
 * The tiering strategy. Owns *when* to spend which model — independent of the
 * provider, which it only touches through LlmPort.
 *
 *   1. Triage every member on the cheap model.
 *   2. If the cheap score is promising (>= ESCALATION_THRESHOLD), re-run on the
 *      strong model for a more authoritative read — we only spend premium
 *      tokens on the leads a human will actually act on.
 *   3. If the cheap model itself fails, fall back to the strong model so a
 *      single provider/model hiccup doesn't drop the analysis entirely.
 *
 * Every call's model + token cost is logged for the cost-observability story.
 */
export class MemberAnalyzer {
  constructor(private readonly llm: LlmPort) {}

  async analyze(member: Member, research: ResearchSource[]): Promise<Analysis> {
    // Tier 1: cheap triage (with strong-model fallback on hard failure).
    let triage;
    try {
      triage = await this.llm.analyzeMember(env.OPENAI_MODEL, member, research);
    } catch (cheapError) {
      logger.warn("Cheap model failed; falling back to strong model", {
        member: member.name,
        error: (cheapError as Error).message,
      });
      try {
        triage = await this.llm.analyzeMember(env.OPENAI_STRONG_MODEL, member, research);
      } catch (strongError) {
        logger.error("All models failed; using fallback analysis", {
          member: member.name,
          error: (strongError as Error).message,
        });
        return FALLBACK;
      }
    }
    this.logSpend("triage", member, triage);

    // Tier 2: escalate promising leads to the strong model.
    if (triage.analysis.fitScore >= env.ESCALATION_THRESHOLD && triage.model !== env.OPENAI_STRONG_MODEL) {
      try {
        const refined = await this.llm.analyzeMember(env.OPENAI_STRONG_MODEL, member, research);
        this.logSpend("escalation", member, refined);
        return refined.analysis;
      } catch (error) {
        // Escalation is an enhancement — if it fails, keep the triage result.
        logger.warn("Escalation to strong model failed; keeping triage result", {
          member: member.name,
          error: (error as Error).message,
        });
      }
    }

    return triage.analysis;
  }

  private logSpend(
    stage: string,
    member: Member,
    result: { model: string; usage: { inputTokens: number; outputTokens: number }; estimatedCostUsd: number },
  ): void {
    logger.info("LLM call", {
      stage,
      member: member.name,
      model: result.model,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      estimatedCostUsd: Number(result.estimatedCostUsd.toFixed(6)),
    });
  }
}
