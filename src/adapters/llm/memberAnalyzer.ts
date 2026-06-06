import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import { AnalysisSchema, type Analysis, type Member, type ResearchSource } from "../../domain/schemas.js";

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

/** Fallback used only when the model call itself fails (network, rate limit). */
const FALLBACK: Analysis = {
  fitScore: 0,
  insights: ["Unable to analyze member due to an upstream error."],
  recommendations: ["Manually review this member for potential engagement."],
};

/**
 * Wraps the LLM call with `withStructuredOutput`, so the model is constrained
 * to `AnalysisSchema` and the returned object is already validated — no manual
 * JSON parsing, no fence-stripping, no shape guessing.
 */
export class MemberAnalyzer {
  private readonly model: ChatOpenAI;

  constructor() {
    this.model = new ChatOpenAI({
      model: env.OPENAI_MODEL,
      temperature: env.OPENAI_TEMPERATURE,
      apiKey: env.OPENAI_API_KEY,
    });
  }

  async analyze(member: Member, research: ResearchSource[]): Promise<Analysis> {
    const researchSummary =
      research.length > 0
        ? research.map((r) => `- ${r.type.toUpperCase()}: ${r.title} (${r.url})`).join("\n")
        : "No additional research data found.";

    const structured = this.model.withStructuredOutput(AnalysisSchema, {
      name: "member_analysis",
    });

    try {
      const chain = PROMPT.pipe(structured);
      const analysis = await chain.invoke({
        company: env.COMPANY_NAME,
        product: env.COMPANY_PRODUCT,
        name: member.name,
        email: member.email ?? "N/A",
        title: member.title ?? "N/A",
        research: researchSummary,
      });
      return analysis;
    } catch (error) {
      logger.error("AI analysis failed; using fallback", {
        error: (error as Error).message,
        member: member.name,
      });
      return FALLBACK;
    }
  }
}
