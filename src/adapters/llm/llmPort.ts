import type { Analysis, Member, ResearchSource } from "../../domain/schemas.js";

/** Token counts returned by the provider for one call. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** The outcome of one structured LLM call: the validated data plus metadata. */
export interface LlmResult {
  analysis: Analysis;
  model: string;
  usage: TokenUsage;
  estimatedCostUsd: number;
}

/**
 * Provider-agnostic contract for "analyze a member with a named model."
 *
 * Everything above this line (tiering, fallback, the pipeline) depends only on
 * this interface — never on a concrete provider. Swapping or A/B-testing
 * providers (a different vendor, a self-hosted model) means writing one new
 * class that implements this, with no changes to the business logic.
 */
export interface LlmPort {
  analyzeMember(model: string, member: Member, research: ResearchSource[]): Promise<LlmResult>;
}
