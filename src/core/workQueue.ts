import PQueue from "p-queue";
import pRetry from "p-retry";
import { env } from "../config/env.js";
import { logger } from "../observability/logger.js";

export interface Job<T> {
  /** Stable label for logs and dead-letter records (e.g. "analyze_member"). */
  type: string;
  /** Serializable description of the work — what gets dead-lettered on failure. */
  payload: T;
  /** The actual unit of work. Must be idempotent: it may run more than once. */
  run: () => Promise<void>;
}

type DeadLetterFn = (jobType: string, payload: unknown, error: string) => Promise<void>;

/**
 * In-process, concurrency-bounded work queue. This is what turns a burst of
 * Slack joins into a controlled trickle of LLM calls instead of a thundering
 * herd that trips rate limits.
 *
 *   - `concurrency` caps simultaneous jobs (backpressure).
 *   - each job is retried with exponential backoff (transient LLM/DB errors).
 *   - a job that exhausts its retries is dead-lettered, never silently dropped.
 *
 * To scale beyond a single process, this class can be backed by Redis/BullMQ
 * for cross-process durability and a separate worker tier; the `enqueue` API
 * and the Job contract stay the same, so only this file would change.
 */
export class WorkQueue {
  private readonly queue: PQueue;

  constructor(private readonly deadLetter: DeadLetterFn) {
    this.queue = new PQueue({ concurrency: env.QUEUE_CONCURRENCY });
  }

  enqueue<T>(job: Job<T>): void {
    void this.queue.add(async () => {
      try {
        await pRetry(job.run, {
          retries: env.JOB_MAX_RETRIES,
          onFailedAttempt: (error) => {
            logger.warn("Job attempt failed; will retry", {
              jobType: job.type,
              attempt: error.attemptNumber,
              retriesLeft: error.retriesLeft,
              error: error.message,
            });
          },
        });
      } catch (error) {
        await this.deadLetter(job.type, job.payload, (error as Error).message).catch((dlErr) =>
          logger.error("Failed to write to dead-letter queue", {
            error: (dlErr as Error).message,
          }),
        );
      }
    });
  }

  /** Jobs waiting + jobs in flight — useful for health/metrics. */
  get depth(): number {
    return this.queue.size + this.queue.pending;
  }

  /** Resolves when the queue has fully drained (used during graceful shutdown). */
  async onIdle(): Promise<void> {
    await this.queue.onIdle();
  }
}
