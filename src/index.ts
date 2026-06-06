import type { Server } from "node:http";
import { env, isDev } from "./config/env.js";
import { logger } from "./observability/logger.js";
import { Database } from "./adapters/db/database.js";
import { ResearchService } from "./adapters/research/researchService.js";
import { MemberAnalyzer } from "./adapters/llm/memberAnalyzer.js";
import { SlackGateway } from "./adapters/slack/slackGateway.js";
import { AnalysisPipeline } from "./core/pipeline.js";
import { createServer } from "./server.js";

/**
 * Composition root: construct every adapter once, wire them together, and own
 * the start/stop lifecycle. Nothing else in the app constructs its own
 * dependencies — they are injected from here.
 */
class Application {
  private readonly db = new Database();
  private readonly slack = new SlackGateway();
  private readonly pipeline = new AnalysisPipeline({
    db: this.db,
    research: new ResearchService(),
    analyzer: new MemberAnalyzer(),
    slack: this.slack,
  });
  private httpServer: Server | null = null;

  async start(): Promise<void> {
    logger.info("Starting syncpulse-ai", { env: env.NODE_ENV, model: env.OPENAI_MODEL });

    await this.db.init();

    this.slack.onMember((member) => this.pipeline.handleMember(member).then(() => undefined));

    this.httpServer = createServer(this.pipeline).listen(env.PORT, () => {
      logger.info("HTTP server listening", { port: env.PORT });
    });

    await this.slack.start();

    logger.info("syncpulse-ai is running 🎉");
    if (isDev) {
      logger.info(`Test endpoint: POST http://localhost:${env.PORT}/test/analyze-member`);
    }
  }

  async stop(): Promise<void> {
    logger.info("Shutting down...");
    try {
      await this.slack.stop();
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
