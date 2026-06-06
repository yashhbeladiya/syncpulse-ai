import pg from "pg";
import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import type { Member, Analysis, ResearchSource } from "../../domain/schemas.js";

const { Pool } = pg;

/**
 * Owns the connection pool and all SQL. The rest of the app talks to this
 * repository, never to `pg` directly — so swapping the store or adding the
 * transactional-outbox relayer (Phase 2) stays contained here.
 *
 * NOTE: schema creation lives in `init()` for now; this moves to versioned
 * migrations in a later phase.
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

  /** Marks an analysis as successfully delivered to Slack. */
  async markPosted(analysisId: number): Promise<void> {
    await this.pool.query(
      `UPDATE member_analyses
       SET sent_to_slack = TRUE,
           sent_to_slack_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [analysisId],
    );
    logger.debug("Marked analysis as sent to Slack", { analysisId });
  }

  async close(): Promise<void> {
    await this.pool.end();
    logger.info("Database connection pool closed");
  }
}
