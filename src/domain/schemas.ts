import { z } from "zod";

/**
 * A community member, normalized from a Slack user profile.
 * Email is kept as a loose string (not strict-validated) because we never want
 * to reject a real member over an odd email format — downstream code guards it.
 */
export const MemberSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, "member name is required"),
  username: z.string().optional(),
  email: z.string().optional(),
  title: z.string().optional(),
  timezone: z.string().optional(),
  profile: z
    .object({
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      statusText: z.string().optional(),
    })
    .optional(),
});
export type Member = z.infer<typeof MemberSchema>;

/** A single piece of external research about a member. */
export const ResearchSourceSchema = z.object({
  type: z.enum(["company", "github"]),
  url: z.string(),
  title: z.string(),
  content: z.string(),
});
export type ResearchSource = z.infer<typeof ResearchSourceSchema>;

/**
 * The contract the LLM MUST satisfy. Passed to `withStructuredOutput`, so the
 * model is constrained to this shape and the result is schema-validated before
 * it ever reaches our code — no more brittle JSON.parse of fenced text.
 * `.describe()` text is surfaced to the model as field guidance.
 */
export const AnalysisSchema = z.object({
  fitScore: z
    .number()
    .int()
    .min(0)
    .max(100)
    .describe("Likelihood (0-100) the member would be interested in our product"),
  insights: z
    .array(z.string())
    .min(1)
    .max(8)
    .describe("3-5 key observations about the member"),
  recommendations: z
    .array(z.string())
    .min(1)
    .max(8)
    .describe("2-4 concrete engagement suggestions"),
});
export type Analysis = z.infer<typeof AnalysisSchema>;
