import { logger } from "../observability/logger.js";
import type { Analysis, Member } from "../domain/schemas.js";
import type { Database } from "../adapters/db/database.js";
import type { ResearchService } from "../adapters/research/researchService.js";
import type { MemberAnalyzer } from "../adapters/llm/memberAnalyzer.js";

interface PipelineDeps {
  db: Database;
  research: ResearchService;
  analyzer: MemberAnalyzer;
}

export interface AnalysisResult {
  analysisId: number;
  analysis: Analysis;
}

/**
 * Computes and PERSISTS a member's analysis — it does not deliver to Slack.
 * Delivery is the OutboxRelayer's job. This split is the transactional-outbox
 * boundary: once `analyzeAndPersist` returns, the work is durable, and Slack
 * delivery can fail and retry independently without losing anything.
 *
 * Runs inside the WorkQueue worker, so it may be retried; every step is safe to
 * repeat (a retry just produces another analysis row for the same member, which
 * the idempotency claim prevents from happening on the event path).
 */
export class AnalysisPipeline {
  constructor(private readonly deps: PipelineDeps) {}

  async analyzeAndPersist(member: Member): Promise<AnalysisResult> {
    const { db, research, analyzer } = this.deps;
    logger.info("Processing member", { member: member.name, id: member.id });

    const researchData = await research.research(member);
    const analysis = await analyzer.analyze(member, researchData);
    const analysisId = await db.saveAnalysis(member, analysis, researchData);

    logger.info("Analysis persisted (pending delivery)", {
      member: member.name,
      analysisId,
      fitScore: analysis.fitScore,
    });
    return { analysisId, analysis };
  }
}
