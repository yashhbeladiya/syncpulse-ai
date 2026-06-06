import pkg from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type { KnownBlock } from "@slack/web-api";
import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import { MemberSchema, type Analysis, type Member } from "../../domain/schemas.js";

const { App } = pkg;

type MemberEventHandler = (userId: string) => void;

/**
 * Inbound + outbound Slack adapter. Inbound: listens for member-join events,
 * resolves the full profile, and hands a validated `Member` to the registered
 * handler. Outbound: renders and posts the analysis card.
 *
 * The handler is injected (`onMember`) so this adapter has no knowledge of the
 * analysis pipeline — it just translates between Slack and the domain model.
 */
export class SlackGateway {
  private readonly app: InstanceType<typeof App>;
  private readonly client: WebClient;
  private handler: MemberEventHandler | null = null;

  constructor() {
    this.app = new App({
      token: env.SLACK_BOT_TOKEN,
      signingSecret: env.SLACK_SIGNING_SECRET,
      socketMode: true,
      appToken: env.SLACK_APP_TOKEN,
    });
    this.client = new WebClient(env.SLACK_BOT_TOKEN);
    this.registerEvents();
  }

  /**
   * Register the function that ingests a newly-joined member id. This runs on
   * the event path, so it must be cheap and non-blocking (claim + enqueue) —
   * the expensive work happens later in the worker via `getUserInfo`.
   */
  onMemberEvent(handler: MemberEventHandler): void {
    this.handler = handler;
  }

  private registerEvents(): void {
    this.app.event("team_join", async ({ event }) => {
      try {
        const userId = (event as { user: { id: string } }).user.id;
        this.dispatch(userId);
      } catch (error) {
        logger.error("Error handling team_join", { error: (error as Error).message });
      }
    });

    this.app.event("member_joined_channel", async ({ event }) => {
      try {
        const e = event as { channel_type?: string; user: string };
        if (e.channel_type !== "C") return; // public channels only
        this.dispatch(e.user);
      } catch (error) {
        logger.error("Error handling member_joined_channel", {
          error: (error as Error).message,
        });
      }
    });

    this.app.error(async (error) => {
      logger.error("Slack app error", { error: error.message });
    });
  }

  private dispatch(userId: string): void {
    if (!this.handler) {
      logger.warn("Member event received but no handler registered", { userId });
      return;
    }
    this.handler(userId);
  }

  async getUserInfo(userId: string): Promise<Member> {
    const response = await this.client.users.info({ user: userId });
    const user = response.user;
    if (!user) {
      throw new Error(`Slack returned no user for id ${userId}`);
    }

    return MemberSchema.parse({
      id: user.id,
      name: user.real_name || user.name,
      username: user.name,
      email: user.profile?.email,
      title: user.profile?.title,
      timezone: user.tz,
      profile: {
        firstName: user.profile?.first_name,
        lastName: user.profile?.last_name,
        statusText: user.profile?.status_text,
      },
    });
  }

  async postAnalysis(member: Member, analysis: Analysis): Promise<void> {
    const color =
      analysis.fitScore >= 80
        ? "#36a64f"
        : analysis.fitScore >= 60
          ? "#ffb84d"
          : analysis.fitScore >= 40
            ? "#ff9500"
            : "#ff4444";

    const blocks: KnownBlock[] = [
      {
        type: "header",
        text: { type: "plain_text", text: `🔍 New Member: ${member.name}`, emoji: true },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Fit Score:*\n${analysis.fitScore}/100` },
          { type: "mrkdwn", text: `*Email:*\n${member.email ?? "N/A"}` },
          { type: "mrkdwn", text: `*Title:*\n${member.title ?? "N/A"}` },
        ],
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Key Insights:*\n${analysis.insights.map((i) => `• ${i}`).join("\n")}`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Recommendations:*\n${analysis.recommendations.map((r) => `• ${r}`).join("\n")}`,
        },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `📊 Analyzed: ${new Date().toISOString()}` }],
      },
    ];

    await this.client.chat.postMessage({
      channel: env.SLACK_PRIVATE_CHANNEL_ID,
      text: `New Member Analysis: ${member.name} (${analysis.fitScore}/100)`,
      attachments: [{ color, blocks }],
    });

    logger.info("Posted analysis to Slack", { member: member.name, fitScore: analysis.fitScore });
  }

  async start(): Promise<void> {
    await this.app.start();
    logger.info("Slack app connected (Socket Mode)");
  }

  async stop(): Promise<void> {
    await this.app.stop();
  }
}
