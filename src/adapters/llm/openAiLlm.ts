import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { env } from "../../config/env.js";
import { AnalysisSchema, type Member, type ResearchSource } from "../../domain/schemas.js";
import type { LlmPort, LlmResult, TokenUsage } from "./llmPort.js";

const PROMPT = ChatPromptTemplate.fromTemplate(
  `You are a B2B lead-qualification analyst. Assess how well a new community
member fits our commercial product.

Company: {company}
Product: {product}

Member:
- Name: {name}
- Email: {email}
- Title: {title}

Research data:
{research}

Score fit on job title, company profile, technical background, and likely
budget authority. Be specific and grounded in the data provided; do not invent
facts that are not supported by the research.`,
);

/**
 * Approximate USD price per 1M tokens, by model. Used only to log an estimated
 * spend per analysis — not for billing. Override/extend as pricing changes.
 */
const PRICING_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10 },
};

function estimateCostUsd(model: string, usage: TokenUsage): number {
  const price = PRICING_PER_MILLION[model];
  if (!price) return 0;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
}

/**
 * OpenAI implementation of LlmPort. Caches one client per model name and uses
 * `withStructuredOutput(..., { includeRaw: true })` so we get BOTH the
 * schema-validated analysis AND the raw response (for token usage).
 */
export class OpenAiLlm implements LlmPort {
  private readonly clients = new Map<string, ChatOpenAI>();

  private clientFor(model: string): ChatOpenAI {
    let client = this.clients.get(model);
    if (!client) {
      client = new ChatOpenAI({
        model,
        temperature: env.OPENAI_TEMPERATURE,
        apiKey: env.OPENAI_API_KEY,
      });
      this.clients.set(model, client);
    }
    return client;
  }

  async analyzeMember(
    model: string,
    member: Member,
    research: ResearchSource[],
  ): Promise<LlmResult> {
    const researchSummary =
      research.length > 0
        ? research.map((r) => `- ${r.type.toUpperCase()}: ${r.title} (${r.url})`).join("\n")
        : "No additional research data found.";

    const structured = this.clientFor(model).withStructuredOutput(AnalysisSchema, {
      name: "member_analysis",
      includeRaw: true,
    });

    const chain = PROMPT.pipe(structured);
    const result = await chain.invoke({
      company: env.COMPANY_NAME,
      product: env.COMPANY_PRODUCT,
      name: member.name,
      email: member.email ?? "N/A",
      title: member.title ?? "N/A",
      research: researchSummary,
    });

    const raw = result.raw as { usage_metadata?: { input_tokens?: number; output_tokens?: number } };
    const usage: TokenUsage = {
      inputTokens: raw.usage_metadata?.input_tokens ?? 0,
      outputTokens: raw.usage_metadata?.output_tokens ?? 0,
    };

    return {
      analysis: result.parsed,
      model,
      usage,
      estimatedCostUsd: estimateCostUsd(model, usage),
    };
  }
}
