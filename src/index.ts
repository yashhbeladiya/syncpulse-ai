import type { Server } from "node:http";
import { env, isDev } from "./config/env.js";
import { logger } from "./observability/logger.js";
import { Database } from "./adapters/db/database.js";
import { ResearchService } from "./adapters/research/researchService.js";
import { MemberAnalyzer } from "./adapters/llm/memberAnalyzer.js";
import { OpenAiLlm } from "./adapters/llm/openAiLlm.js";
import { SlackGateway } from "./adapters/slack/slackGateway.js";
import { AnalysisPipeline } from "./core/pipeline.js";
import { WorkQueue } from "./core/workQueue.js";
import { OutboxRelayer } from "./core/outboxRelayer.js";
import { createServer } from "./server.js";

/**
 * Composition root. Constructs every adapter once and wires the reliability
 * pipeline:
 *
 *   Slack event ──▶ claim (idempotency) ──▶ WorkQueue (bounded, retried)
 *                                              │
 *                                              ▼
 *                                   analyze + PERSIST  (outbox write)
 *                                              │ poke
 *                                              ▼
 *                                   OutboxRelayer ──▶ Slack delivery
 *
 * Duplicate events lose the claim and are dropped; a Slack outage leaves the
 * analysis persisted and retried by the relayer; a crash mid-flight is
 * recovered on the next boot.
 */
class Application {
  private readonly db = new Database();
  private readonly slack = new SlackGateway();
  private readonly pipeline = new AnalysisPipeline({
    db: this.db,
    research: new ResearchService(),
    analyzer: new MemberAnalyzer(new OpenAiLlm()),
  });
  private readonly queue = new WorkQueue((type, payload, error) =>
    this.db.deadLetter(type, payload, error),
  );
  private readonly relayer = new OutboxRelayer(this.db, this.slack);
  private httpServer: Server | null = null;

  /** Worker job: fetch the full profile, analyze, persist, then nudge delivery. */
  private processMember = async (userId: string): Promise<void> => {
    const member = await this.slack.getUserInfo(userId);
    await this.pipeline.analyzeAndPersist(member);
    this.relayer.poke();
  };

  /**
   * Handles a human Approve/Reject. Persists the decision (idempotently — the
   * DB guard means a double-click is a no-op) and is where a real system would
   * trigger the downstream action: enqueue outreach, sync to CRM, etc.
   * Returns whether THIS click was the one that resolved the lead.
   */
  private recordDecision = async (
    analysisId: number,
    decision: "APPROVED" | "REJECTED",
    userId: string,
  ): Promise<boolean> => {
    const applied = await this.db.recordDecision(analysisId, decision, userId);
    if (!applied) {
      logger.info("Lead decision ignored (already decided)", { analysisId, decision });
      return false;
    }
    logger.info("Lead decision recorded", { analysisId, decision, decidedBy: userId });
    if (decision === "APPROVED") {
      // TODO: trigger downstream action (outreach queue / CRM sync).
      logger.info("Lead approved — downstream action would fire here", { analysisId });
    }
    return true;
  };

  /** Event-path ingest: cheap claim + enqueue, so the Slack ack isn't blocked. */
  private ingest = async (userId: string): Promise<void> => {
    const claimed = await this.db.claimMember(userId);
    if (!claimed) {
      logger.info("Duplicate member event ignored", { userId });
      return;
    }
    this.queue.enqueue({
      type: "analyze_member",
      payload: { userId },
      run: () => this.processMember(userId),
    });
  };

  async start(): Promise<void> {
    logger.info("Starting syncpulse-ai", { env: env.NODE_ENV, model: env.OPENAI_MODEL });

    await this.db.init();
    await this.recoverInFlight();

    this.slack.onMemberEvent((userId) => void this.ingest(userId));
    this.slack.onDecision((analysisId, decision, userId) => this.recordDecision(analysisId, decision, userId));
    this.relayer.start();

    this.httpServer = createServer({
      pipeline: this.pipeline,
      relayer: this.relayer,
      getMetrics: async () => ({ queueDepth: this.queue.depth, ...(await this.db.stats()) }),
    }).listen(env.PORT, () => {
      logger.info("HTTP server listening", { port: env.PORT });
    });

    await this.slack.start();

    logger.info("syncpulse-ai is running 🎉");
    if (isDev) {
      logger.info(`Test endpoint: POST http://localhost:${env.PORT}/test/analyze-member`);
    }
  }

  /** Re-enqueue members claimed before a crash that never got persisted. */
  private async recoverInFlight(): Promise<void> {
    const stuck = await this.db.findClaimedButUnpersisted();
    if (stuck.length === 0) return;
    logger.info("Recovering unpersisted members from previous run", { count: stuck.length });
    for (const userId of stuck) {
      this.queue.enqueue({
        type: "analyze_member",
        payload: { userId, recovered: true },
        run: () => this.processMember(userId),
      });
    }
  }

  async stop(): Promise<void> {
    logger.info("Shutting down...", { queueDepth: this.queue.depth });
    try {
      await this.slack.stop(); // stop accepting new events
      this.relayer.stop();
      await this.queue.onIdle(); // let in-flight analyses finish persisting
      if (this.httpServer) {
        await new Promise<void>((resolve) => this.httpServer?.close(() => resolve()));
      }
      await this.db.close();
      logger.info("Stopped cleanly");
    } catch (error) {
      logger.error("Error during shutdown", { error: (error as Error).message });
    }
  }
}

const app = new Application();

process.on("SIGINT", () => void app.stop().then(() => process.exit(0)));
process.on("SIGTERM", () => void app.stop().then(() => process.exit(0)));

app.start().catch((error: unknown) => {
  logger.error("Fatal startup error", { error: (error as Error).message });
  process.exit(1);
});

export default app;
