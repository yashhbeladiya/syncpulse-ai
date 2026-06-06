import { env } from "../config/env.js";
import { logger } from "../observability/logger.js";
import type { Database } from "../adapters/db/database.js";
import type { SlackGateway } from "../adapters/slack/slackGateway.js";

/**
 * The delivery half of the transactional outbox. The worker only *persists* an
 * analysis; this relayer is the only thing that posts to Slack.
 *
 * Decoupling persistence from delivery means a Slack outage can never lose an
 * analysis — the row simply stays `sent_to_slack = FALSE` and is retried on the
 * next pass. Delivery becomes at-least-once and self-healing.
 *
 * It runs on an interval (the safety net that retries past failures) and can be
 * `poke()`d for immediate delivery right after a new analysis is persisted, so
 * the happy path has low latency.
 */
export class OutboxRelayer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly slack: SlackGateway,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.flush(), env.RELAYER_INTERVAL_MS);
    this.timer.unref(); // don't keep the process alive solely for the relayer
    logger.info("Outbox relayer started", { intervalMs: env.RELAYER_INTERVAL_MS });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Request an immediate delivery pass (best-effort, fire-and-forget). */
  poke(): void {
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.running) return; // never run two passes concurrently
    this.running = true;
    try {
      const pending = await this.db.listPendingDeliveries(env.DELIVERY_MAX_ATTEMPTS);
      for (const item of pending) {
        try {
          // High-fit leads get Approve/Reject buttons and enter PENDING; weaker
          // leads are posted as informational only.
          const requireApproval = item.analysis.fitScore >= env.APPROVAL_THRESHOLD;
          await this.slack.postAnalysis(item.member, item.analysis, {
            analysisId: item.analysisId,
            requireApproval,
          });
          await this.db.markPosted(item.analysisId, requireApproval);
        } catch (error) {
          const message = (error as Error).message;
          await this.db.recordDeliveryFailure(item.analysisId, message);
          logger.warn("Delivery failed; will retry on next pass", {
            analysisId: item.analysisId,
            error: message,
          });
        }
      }
    } catch (error) {
      logger.error("Relayer flush error", { error: (error as Error).message });
    } finally {
      this.running = false;
    }
  }
}
