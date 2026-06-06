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
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  OPENAI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.3),

  // Database
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: z.enum(["true", "false"]).default("true"),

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
