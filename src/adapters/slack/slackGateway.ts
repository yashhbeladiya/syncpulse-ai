import pkg from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type { KnownBlock, MessageAttachment } from "@slack/web-api";
import { env } from "../../config/env.js";
import { logger } from "../../observability/logger.js";
import { MemberSchema, type Analysis, type Member } from "../../domain/schemas.js";

const { App } = pkg;

type MemberEventHandler = (userId: string) => void;
type Decision = "APPROVED" | "REJECTED";
/** Returns true if THIS click resolved the lead (false = it was already decided). */
type DecisionHandler = (analysisId: number, decision: Decision, userId: string) => Promise<boolean>;

interface PostOptions {
  analysisId: number;
  requireApproval: boolean;
}

/** Minimal shape we read off a button-click payload (Bolt types it loosely). */
interface BlockActionBody {
  user: { id: string };
  channel?: { id: string };
  message?: { ts: string; attachments?: MessageAttachment[] };
}

/**
 * Inbound + outbound Slack adapter. Inbound: member-join events + Approve/Reject
 * button clicks. Outbound: renders/posts the analysis card and edits it once a
 * decision is made. It translates between Slack and the domain model only — the
 * actual processing/decision logic is injected via onMemberEvent / onDecision.
 */
export class SlackGateway {
  private readonly app: InstanceType<typeof App>;
  private readonly client: WebClient;
  private memberHandler: MemberEventHandler | null = null;
  private decisionHandler: DecisionHandler | null = null;

  constructor() {
    this.app = new App({
      token: env.SLACK_BOT_TOKEN,
      signingSecret: env.SLACK_SIGNING_SECRET,
      socketMode: true,
      appToken: env.SLACK_APP_TOKEN,
    });
    this.client = new WebClient(env.SLACK_BOT_TOKEN);
    this.registerEvents();
    this.registerActions();
  }

  /**
   * Register the function that ingests a newly-joined member id. This runs on
   * the event path, so it must be cheap and non-blocking (claim + enqueue).
   */
  onMemberEvent(handler: MemberEventHandler): void {
    this.memberHandler = handler;
  }

  /** Register the function that records a human Approve/Reject decision. */
  onDecision(handler: DecisionHandler): void {
    this.decisionHandler = handler;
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

  private registerActions(): void {
    // One handler for both buttons; the action_id tells them apart.
    const handle = async ({
      ack,
      body,
      action,
    }: {
      ack: () => Promise<void>;
      body: unknown;
      action: unknown;
    }): Promise<void> => {
      await ack(); // ALWAYS ack first, or Slack shows the user an error
      try {
        const a = action as { action_id: string; value?: string };
        const analysisId = Number(a.value);
        const decision: Decision = a.action_id === "lead_approve" ? "APPROVED" : "REJECTED";
        const b = body as BlockActionBody;

        if (!this.decisionHandler || Number.isNaN(analysisId)) return;
        const applied = await this.decisionHandler(analysisId, decision, b.user.id);
        await this.finalizeMessage(b, decision, b.user.id, applied);
      } catch (error) {
        logger.error("Error handling decision action", { error: (error as Error).message });
      }
    };

    this.app.action("lead_approve", handle);
    this.app.action("lead_reject", handle);
  }

  private dispatch(userId: string): void {
    if (!this.memberHandler) {
      logger.warn("Member event received but no handler registered", { userId });
      return;
    }
    this.memberHandler(userId);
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

  async postAnalysis(member: Member, analysis: Analysis, opts: PostOptions): Promise<void> {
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
    ];

    if (opts.requireApproval) {
      blocks.push({
        type: "actions",
        block_id: `lead_decision_${opts.analysisId}`,
        elements: [
          {
            type: "button",
            action_id: "lead_approve",
            style: "primary",
            text: { type: "plain_text", text: "Approve", emoji: true },
            value: String(opts.analysisId),
          },
          {
            type: "button",
            action_id: "lead_reject",
            style: "danger",
            text: { type: "plain_text", text: "Reject", emoji: true },
            value: String(opts.analysisId),
          },
        ],
      });
    }

    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `📊 Analyzed: ${new Date().toISOString()}` }],
    });

    await this.client.chat.postMessage({
      channel: env.SLACK_PRIVATE_CHANNEL_ID,
      text: `New Member Analysis: ${member.name} (${analysis.fitScore}/100)`,
      attachments: [{ color, blocks }],
    });

    logger.info("Posted analysis to Slack", {
      member: member.name,
      fitScore: analysis.fitScore,
      requireApproval: opts.requireApproval,
    });
  }

  /** Edits the original card: strips the buttons and appends the decision. */
  private async finalizeMessage(
    body: BlockActionBody,
    decision: Decision,
    userId: string,
    applied: boolean,
  ): Promise<void> {
    const channel = body.channel?.id;
    const ts = body.message?.ts;
    if (!channel || !ts) return;

    const label = decision === "APPROVED" ? "Approved" : "Rejected";
    const note = applied ? `${label} by <@${userId}>` : "Already decided — no change";

    const attachments = (body.message?.attachments ?? []).map((att) => ({
      ...att,
      blocks: [
        ...((att.blocks ?? []) as KnownBlock[]).filter((bl) => bl.type !== "actions"),
        { type: "context", elements: [{ type: "mrkdwn", text: note }] } as KnownBlock,
      ],
    }));

    await this.client.chat.update({ channel, ts, text: note, attachments });
  }

  async start(): Promise<void> {
    await this.app.start();
    logger.info("Slack app connected (Socket Mode)");
  }

  async stop(): Promise<void> {
    await this.app.stop();
  }
}
