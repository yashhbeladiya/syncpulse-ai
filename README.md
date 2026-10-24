# syncpulse-ai

An event-driven service that automatically qualifies new Slack community members as
potential leads. When someone joins, syncpulse gathers lightweight public context about
them, scores their fit for your product with an LLM, and posts a reviewable report to a
private channel — with a human approval step for the promising ones.

The interesting part isn't the AI call; it's everything around it. The service is built
to behave correctly under the messy realities of event-driven systems: duplicate events,
bursty load, flaky downstreams, and process restarts.

## What it does

1. A member joins a workspace or channel → Slack sends an event.
2. The member is claimed (once), then queued for processing.
3. A worker pulls the job, fetches the member's profile, gathers research (company site,
   GitHub), and scores fit with an LLM.
4. The analysis is persisted, then delivered to a private Slack channel.
5. High-fit leads are posted with **Approve / Reject** buttons; a click is recorded and
   the message is updated in place.

## Architecture

```
Slack event ──▶ claim (idempotency) ──▶ work queue (bounded, retried)
                     │ duplicate?              │
                     └─ dropped                ▼
                                    research → LLM scoring → PERSIST
                                                              │ (poke)
                                                              ▼
                                              outbox relayer ──▶ Slack delivery
                                                              │
                                              high-fit lead ──▶ Approve / Reject ──▶ decision recorded
```

Each layer guards a specific failure mode:

| Concern | How it's handled |
| --- | --- |
| Duplicate events (two join events fire per user; Slack also redelivers) | Atomic claim on the member id — exactly-once processing |
| Bursty load tripping LLM rate limits | Concurrency-bounded in-process queue with exponential-backoff retries |
| A failed job vanishing silently | Exhausted jobs are written to a dead-letter table |
| A Slack outage destroying a paid-for analysis | Transactional outbox: persist first, deliver separately and retry |
| A crash mid-job | On boot, claimed-but-unpersisted members are re-enqueued |
| LLM cost | Cheap model triages everyone; only promising leads escalate to the strong model |
| Acting on a weak lead | Human Approve/Reject gate on high-fit leads |

## Tech stack

- **TypeScript** (strict) on Node.js
- **Slack Bolt** (Socket Mode) for events and interactivity
- **LangChain** + OpenAI for structured LLM output
- **Zod** for env, domain, and LLM-output validation
- **PostgreSQL** (`pg`) for persistence and durable state
- **p-queue** / **p-retry** for the in-process work queue
- Node's built-in test runner

## Project structure

```
src/
├── config/env.ts            validated configuration (fail-fast at boot)
├── domain/schemas.ts        Zod schemas → inferred domain types
├── observability/logger.ts  structured JSON logging
├── adapters/
│   ├── db/database.ts       repository: all SQL + durable state
│   ├── research/            external context gathering
│   ├── llm/                 LlmPort contract, OpenAI impl, tiering analyzer
│   └── slack/               events, Block Kit, approval buttons
├── core/
│   ├── pipeline.ts          analyze + persist
│   ├── workQueue.ts         bounded queue + retries + dead-letter
│   └── outboxRelayer.ts     delivery with retries
├── server.ts                /health, /metrics, dev test endpoint
└── index.ts                 composition root + lifecycle
```

## Getting started

### Prerequisites

- Node.js 20+
- A PostgreSQL database
- A Slack app (Socket Mode enabled)
- An OpenAI API key

### Slack app setup

1. Create an app at <https://api.slack.com/apps> ("From scratch").
2. **OAuth & Permissions** → add bot scopes: `channels:read`, `chat:write`, `users:read`,
   `users:read.email`. Install to the workspace and copy the Bot token (`xoxb-…`).
3. **Socket Mode** → enable it; create an App-Level token with `connections:write` (`xapp-…`).
4. **Event Subscriptions** → subscribe to `team_join` and `member_joined_channel`.
5. **Interactivity & Shortcuts** → turn it on (Socket Mode needs no request URL) so the
   Approve/Reject buttons work.
6. **Basic Information** → copy the Signing Secret.

### Install and configure

```bash
npm install
cp .env.example .env   # then fill in your values
```

See `.env.example` for every variable. The required ones are the Slack tokens, the channel
id, `OPENAI_API_KEY`, and `DATABASE_URL`; the rest have sensible defaults.

### Run

```bash
npm run dev     # watch mode (tsx)
npm run build   # compile to dist/
npm start       # run the compiled build
npm test        # run the test suite
```

In development a test endpoint is available so you can exercise the pipeline without a real
join:

```bash
curl -X POST http://localhost:3000/test/analyze-member \
  -H "Content-Type: application/json" \
  -d '{"memberInfo":{"name":"Jane Doe","email":"jane@acme.com","title":"VP Engineering"}}'
```

Operational counters are exposed at `GET /metrics`:

```json
{ "queueDepth": 0, "totalAnalyses": 42, "pendingDelivery": 0,
  "awaitingApproval": 3, "approved": 12, "rejected": 5, "deadLettered": 0 }
```

## Deployment

A `render.yaml` blueprint is included. On [Render](https://render.com), create a Blueprint
from the repo: it provisions a PostgreSQL database, builds with `npm install && npm run build`,
and starts with `npm start`. Set the secret env vars (Slack tokens, `OPENAI_API_KEY`,
company context) in the dashboard; the rest are defined in the blueprint.

## Design notes

- **Why no agent framework?** The processing flow is deterministic, so it's a pipeline, not
  an autonomous agent. The "wait for a human, then resume" behavior is modeled as a row state
  in the database rather than a framework's checkpointer — simpler, and it reuses durability
  the system already has.
- **Why an in-process queue?** It keeps the service self-contained (Postgres is the only
  dependency) and easy to run. The queue is isolated behind a small interface, so it can be
  backed by Redis/BullMQ for cross-process durability without touching business logic.
- **Schema migrations** are created at boot via `CREATE TABLE IF NOT EXISTS`; a production
  deployment would move these to versioned migrations.

## Data handling

The service stores profile data (name, email, title) for the members it analyzes and gathers
limited public information about them. If you run this for real, treat that data accordingly:
restrict access to the reporting channel, set a retention policy, and make sure your use is
consistent with your community's expectations and applicable privacy law.

<img width="1226" height="670" alt="syncpluse1" src="https://github.com/user-attachments/assets/1f12e727-60fc-4e3e-bbb6-0ef85ddd45d5" />
<img width="1197" height="632" alt="syncpluse2" src="https://github.com/user-attachments/assets/932f989a-58e4-4307-8b0e-7d203e588289" />
<img width="1211" height="632" alt="syncpluse3" src="https://github.com/user-attachments/assets/1f6227ff-3ca0-449c-813f-173d24c71fcb" />


