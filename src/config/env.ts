import { z } from "zod";
import dotenv from "dotenv";

dotenv.config();

/**
 * Single source of truth for configuration. Parsed and validated once, at boot.
 * If anything required is missing or malformed, the process exits immediately
 * with a precise error rather than failing deep inside a request later.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),

  // Slack
  SLACK_BOT_TOKEN: z.string().min(1, "SLACK_BOT_TOKEN is required"),
  SLACK_APP_TOKEN: z.string().min(1, "SLACK_APP_TOKEN is required"),
  SLACK_SIGNING_SECRET: z.string().min(1, "SLACK_SIGNING_SECRET is required"),
  SLACK_PRIVATE_CHANNEL_ID: z.string().min(1, "SLACK_PRIVATE_CHANNEL_ID is required"),

  // LLM
  OPENAI_API_KEY: z.string().min(1, "OPENAI_API_KEY is required"),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"), // cheap triage model (tier 1)
  OPENAI_STRONG_MODEL: z.string().default("gpt-4o"), // strong model for promising leads (tier 2)
  OPENAI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.3),
  // Re-run promising leads (cheap score >= this) on the strong model.
  ESCALATION_THRESHOLD: z.coerce.number().int().min(0).max(100).default(60),
  // Leads scoring >= this require a human Approve/Reject before action.
  APPROVAL_THRESHOLD: z.coerce.number().int().min(0).max(100).default(60),

  // Database
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: z.enum(["true", "false"]).default("true"),

  // Work queue + delivery (in-process; see WorkQueue for the Redis scale path)
  QUEUE_CONCURRENCY: z.coerce.number().int().positive().default(2),
  JOB_MAX_RETRIES: z.coerce.number().int().min(0).default(3),
  DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RELAYER_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),

  // Company context (used to ground the analysis prompt)
  COMPANY_NAME: z.string().default("Your Company"),
  COMPANY_PRODUCT: z.string().default("Your Product"),
  COMPANY_WEBSITE: z.string().optional(),
  COMPANY_DESCRIPTION: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    // Logger depends on env, so we cannot use it here — write directly.
    console.error(`[FATAL] Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export const isDev = env.NODE_ENV === "development";
