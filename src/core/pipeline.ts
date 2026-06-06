import { logger } from "../observability/logger.js";
import type { Analysis, Member } from "../domain/schemas.js";
import type { Database } from "../adapters/db/database.js";
import type { ResearchService } from "../adapters/research/researchService.js";
import type { MemberAnalyzer } from "../adapters/llm/memberAnalyzer.js";
import type { SlackGateway } from "../adapters/slack/slackGateway.js";

interface PipelineDeps {
  db: Database;
  research: ResearchService;
  analyzer: MemberAnalyzer;
  slack: SlackGateway;
}

/**
 * Orchestrates the qualification flow for one member:
 *   research → analyze → persist → deliver → mark delivered.
 *
 * Persisting before delivering is deliberate: the analysis is durably saved
 * even if Slack delivery fails. Phase 2 turns this ordering into a true
 * transactional-outbox with a retrying relayer.
 */
export class AnalysisPipeline {
  constructor(private readonly deps: PipelineDeps) {}

  async handleMember(member: Member): Promise<Analysis | null> {
    const { db, research, analyzer, slack } = this.deps;
    let analysisId: number | null = null;

    try {
      logger.info("Processing member", { member: member.name, id: member.id });

      const researchData = await research.research(member);
      const analysis = await analyzer.analyze(member, researchData);

      analysisId = await db.saveAnalysis(member, analysis, researchData);

      await slack.postAnalysis(member, analysis);
      await db.markPosted(analysisId);

      logger.info("Member processed successfully", {
        member: member.name,
        analysisId,
        fitScore: analysis.fitScore,
      });
      return analysis;
    } catch (error) {
      logger.error("Failed to process member", {
        member: member.name,
        error: (error as Error).message,
        // If we have an id, the analysis is safely persisted; only delivery failed.
        ...(analysisId !== null ? { analysisId, persisted: true } : {}),
      });
      throw error;
    }
  }
}
