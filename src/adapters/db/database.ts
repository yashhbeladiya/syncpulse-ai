import pg from "pg";
import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import type { Member, Analysis, ResearchSource } from "../../domain/schemas.js";

const { Pool } = pg;

/**
 * Owns the connection pool and all SQL. The rest of the app talks to this
 * repository, never to `pg` directly, which keeps storage concerns contained.
 *
 * Schema creation currently lives in `init()`; a real deployment would move
 * this to versioned migrations.
 */
export class Database {
  private readonly pool: pg.Pool;

  constructor() {
    this.pool = new Pool({
      connectionString: env.DATABASE_URL,
      ssl: env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 2_000,
    });

    this.pool.on("error", (err) =>
      logger.error("Unexpected database pool error", { error: err.message }),
    );
  }

  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS member_analyses (
          id SERIAL PRIMARY KEY,
          member_id VARCHAR(255),
          member_name VARCHAR(255) NOT NULL,
          member_email VARCHAR(255),
          member_title VARCHAR(255),
          member_timezone VARCHAR(100),
          fit_score INTEGER NOT NULL,
          insights JSONB,
          recommendations JSONB,
          research_data JSONB,
          analyzed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          sent_to_slack BOOLEAN DEFAULT FALSE,
          sent_to_slack_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_member_id ON member_analyses(member_id);`,
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_analyzed_at ON member_analyses(analyzed_at);`,
      );

      // Delivery bookkeeping for the transactional outbox / relayer.
      await client.query(
        `ALTER TABLE member_analyses ADD COLUMN IF NOT EXISTS delivery_attempts INTEGER NOT NULL DEFAULT 0;`,
      );
      await client.query(
        `ALTER TABLE member_analyses ADD COLUMN IF NOT EXISTS last_delivery_error TEXT;`,
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_pending_delivery
           ON member_analyses(sent_to_slack) WHERE sent_to_slack = FALSE;`,
      );

      // Human-in-the-loop: a high-fit lead waits in PENDING until a human
      // clicks Approve/Reject in Slack. NULL = no approval was required.
      await client.query(
        `ALTER TABLE member_analyses ADD COLUMN IF NOT EXISTS decision VARCHAR(20);`,
      );
      await client.query(
        `ALTER TABLE member_analyses ADD COLUMN IF NOT EXISTS decided_by VARCHAR(255);`,
      );
      await client.query(
        `ALTER TABLE member_analyses ADD COLUMN IF NOT EXISTS decided_at TIMESTAMP;`,
      );

      // Idempotency: one claim per Slack member id. The atomic INSERT below is
      // what collapses duplicate events (two event types + Slack redelivery).
      await client.query(`
        CREATE TABLE IF NOT EXISTS processed_events (
          member_id VARCHAR(255) PRIMARY KEY,
          claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);

      // Dead-letter store for jobs that exhausted their retries.
      await client.query(`
        CREATE TABLE IF NOT EXISTS dead_letter_jobs (
          id SERIAL PRIMARY KEY,
          job_type VARCHAR(100) NOT NULL,
          payload JSONB,
          error TEXT,
          failed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);

      logger.info("Database schema initialized");
    } catch (error) {
      logger.error("Failed to initialize database", { error: (error as Error).message });
      throw error;
    } finally {
      client.release();
    }
  }

  /** Persists an analysis and returns its row id. */
  async saveAnalysis(
    member: Member,
    analysis: Analysis,
    research: ResearchSource[],
  ): Promise<number> {
    const result = await this.pool.query<{ id: number }>(
      `INSERT INTO member_analyses (
        member_id, member_name, member_email, member_title, member_timezone,
        fit_score, insights, recommendations, research_data
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)
      RETURNING id`,
      [
        member.id ?? null,
        member.name,
        member.email ?? null,
        member.title ?? null,
        member.timezone ?? null,
        analysis.fitScore,
        JSON.stringify(analysis.insights),
        JSON.stringify(analysis.recommendations),
        JSON.stringify(research),
      ],
    );

    const id = result.rows[0]?.id;
    if (id === undefined) {
      throw new Error("INSERT did not return an id");
    }
    logger.info("Saved analysis to database", { analysisId: id, member: member.name });
    return id;
  }

  /**
   * Marks an analysis as delivered to Slack. If it was posted with approval
   * buttons, also moves it into the PENDING decision state so a human click
   * can later resolve it.
   */
  async markPosted(analysisId: number, awaitingApproval = false): Promise<void> {
    await this.pool.query(
      `UPDATE member_analyses
       SET sent_to_slack = TRUE,
           sent_to_slack_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP,
           decision = CASE WHEN $2 THEN 'PENDING' ELSE decision END
       WHERE id = $1`,
      [analysisId, awaitingApproval],
    );
    logger.debug("Marked analysis as sent to Slack", { analysisId, awaitingApproval });
  }

  /**
   * Records a human's Approve/Reject. Guarded by `decision = 'PENDING'` so a
   * double-click (or a second reviewer) can't overwrite the first decision —
   * returns true only if THIS call was the one that resolved it.
   */
  async recordDecision(
    analysisId: number,
    decision: "APPROVED" | "REJECTED",
    decidedBy: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE member_analyses
         SET decision = $2,
             decided_by = $3,
             decided_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND decision = 'PENDING'
       RETURNING id`,
      [analysisId, decision, decidedBy],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Atomically claims a member for processing. Returns true if THIS caller won
   * the claim, false if it was already claimed (duplicate event / redelivery).
   */
  async claimMember(memberId: string): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO processed_events (member_id) VALUES ($1)
       ON CONFLICT (member_id) DO NOTHING
       RETURNING member_id`,
      [memberId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Crash recovery: members that were claimed but have no persisted analysis
   * (process died between claim and persist). These need re-processing.
   */
  async findClaimedButUnpersisted(): Promise<string[]> {
    const result = await this.pool.query<{ member_id: string }>(
      `SELECT pe.member_id
         FROM processed_events pe
         LEFT JOIN member_analyses ma ON ma.member_id = pe.member_id
        WHERE ma.id IS NULL`,
    );
    return result.rows.map((r) => r.member_id);
  }

  /** Analyses that have been persisted but not yet delivered to Slack. */
  async listPendingDeliveries(maxAttempts: number): Promise<PendingDelivery[]> {
    const result = await this.pool.query<PendingDeliveryRow>(
      `SELECT id, member_id, member_name, member_email, member_title, member_timezone,
              fit_score, insights, recommendations
         FROM member_analyses
        WHERE sent_to_slack = FALSE AND delivery_attempts < $1
        ORDER BY analyzed_at ASC
        LIMIT 50`,
      [maxAttempts],
    );
    return result.rows.map(toPendingDelivery);
  }

  async recordDeliveryFailure(analysisId: number, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE member_analyses
         SET delivery_attempts = delivery_attempts + 1,
             last_delivery_error = $2,
             updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [analysisId, error],
    );
  }

  async deadLetter(jobType: string, payload: unknown, error: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO dead_letter_jobs (job_type, payload, error) VALUES ($1, $2::jsonb, $3)`,
      [jobType, JSON.stringify(payload), error],
    );
    logger.warn("Job moved to dead-letter queue", { jobType, error });
  }

  /** Aggregate counts for the /metrics endpoint. */
  async stats(): Promise<AnalysisStats> {
    const analyses = await this.pool.query<{
      total: number;
      pending_delivery: number;
      awaiting_approval: number;
      approved: number;
      rejected: number;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE sent_to_slack = FALSE)::int AS pending_delivery,
         COUNT(*) FILTER (WHERE decision = 'PENDING')::int AS awaiting_approval,
         COUNT(*) FILTER (WHERE decision = 'APPROVED')::int AS approved,
         COUNT(*) FILTER (WHERE decision = 'REJECTED')::int AS rejected
       FROM member_analyses`,
    );
    const dlq = await this.pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM dead_letter_jobs`,
    );

    const row = analyses.rows[0];
    return {
      totalAnalyses: row?.total ?? 0,
      pendingDelivery: row?.pending_delivery ?? 0,
      awaitingApproval: row?.awaiting_approval ?? 0,
      approved: row?.approved ?? 0,
      rejected: row?.rejected ?? 0,
      deadLettered: dlq.rows[0]?.count ?? 0,
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
    logger.info("Database connection pool closed");
  }
}

export interface AnalysisStats {
  totalAnalyses: number;
  pendingDelivery: number;
  awaitingApproval: number;
  approved: number;
  rejected: number;
  deadLettered: number;
}

interface PendingDeliveryRow {
  id: number;
  member_id: string | null;
  member_name: string;
  member_email: string | null;
  member_title: string | null;
  member_timezone: string | null;
  fit_score: number;
  insights: string[];
  recommendations: string[];
}

/** A persisted analysis awaiting delivery, rehydrated into domain shapes. */
export interface PendingDelivery {
  analysisId: number;
  member: Member;
  analysis: Analysis;
}

function toPendingDelivery(row: PendingDeliveryRow): PendingDelivery {
  return {
    analysisId: row.id,
    member: {
      id: row.member_id ?? undefined,
      name: row.member_name,
      email: row.member_email ?? undefined,
      title: row.member_title ?? undefined,
      timezone: row.member_timezone ?? undefined,
    },
    analysis: {
      fitScore: row.fit_score,
      insights: row.insights,
      recommendations: row.recommendations,
    },
  };
}
