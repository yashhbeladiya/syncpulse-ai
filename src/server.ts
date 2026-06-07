import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { isDev } from "./config/env.js";
import { logger } from "./observability/logger.js";
import { MemberSchema } from "./domain/schemas.js";
import type { AnalysisPipeline } from "./core/pipeline.js";
import type { OutboxRelayer } from "./core/outboxRelayer.js";

interface ServerDeps {
  pipeline: AnalysisPipeline;
  relayer: OutboxRelayer;
  /** Returns a snapshot of operational metrics (queue depth + analysis counts). */
  getMetrics: () => Promise<Record<string, number>>;
}

/**
 * Builds the HTTP surface: a health check for the platform's probe, a metrics
 * snapshot, and a development-only endpoint to exercise the pipeline without a
 * real Slack join.
 */
export function createServer({ pipeline, relayer, getMetrics }: ServerDeps): Express {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "healthy", timestamp: new Date().toISOString() });
  });

  app.get("/metrics", async (_req: Request, res: Response) => {
    try {
      res.json({ ...(await getMetrics()), timestamp: new Date().toISOString() });
    } catch (error) {
      logger.error("Failed to gather metrics", { error: (error as Error).message });
      res.status(500).json({ error: "Failed to gather metrics" });
    }
  });

  if (isDev) {
    app.post("/test/analyze-member", async (req: Request, res: Response) => {
      const parsed = MemberSchema.safeParse(req.body?.memberInfo);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid memberInfo", issues: parsed.error.issues });
        return;
      }
      try {
        // Bypasses the idempotency claim on purpose (dev tool). Persists the
        // analysis, then pokes the relayer so it's delivered like a real one.
        const { analysis } = await pipeline.analyzeAndPersist(parsed.data);
        relayer.poke();
        res.json({ success: true, analysis, timestamp: new Date().toISOString() });
      } catch (error) {
        logger.error("Test analyze-member failed", { error: (error as Error).message });
        res.status(500).json({ error: "Analysis failed", message: (error as Error).message });
      }
    });
  }

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error("Unhandled Express error", { error: err.message });
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
