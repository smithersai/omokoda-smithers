import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { defineAction } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";
import type { Message } from "../store/db.ts";

/**
 * Agent-to-agent messaging: a durable mailbox so peer agents can coordinate
 * without a human relaying between them.
 *
 * Smithers already models human-in-the-loop (approvals) and run-in-the-loop
 * (signals, waitForEvent). Neither is peer-to-peer: a signal targets a run, not
 * an agent, and dies with it. This mailbox is addressed by agent identity and
 * survives every run.
 *
 * Delivery is at-least-once with explicit ack. A message stays pending until
 * its recipient acks it, so a crashed agent's work item is still there when it
 * restarts -- the failure mode that silently drops work is the one worth
 * engineering against.
 *
 * Broadcast (`to: "*"`) fans out at send time into one row per recipient. The
 * alternative -- a single row every reader marks separately -- makes "has
 * everyone processed this?" unanswerable without a second table.
 */

const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;
const BROADCAST = "*";
const POLL_INTERVAL_MS = 100;

const messageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  sender: z.string(),
  recipient: z.string(),
  kind: z.string(),
  body: z.unknown(),
  createdAt: z.number(),
  ackedAt: z.number().nullable(),
});

export const a2aSend = defineAction({
  name: "a2a.send",
  title: "Send a message to another agent",
  description:
    'Deliver a durable message to another agent\'s mailbox, or to every other registered agent with to:"*". The recipient must have a profile (send fails NOT_FOUND otherwise, rather than dropping the message into a void). Pass an existing threadId to continue a conversation; omit it to start one. Messages persist until the recipient acks them.',
  tier: "write",
  sideEffect: true,
  idempotent: false,
  tags: ["a2a"],
  input: z.object({
    to: z
      .string()
      .trim()
      .min(1)
      .refine((v) => v === BROADCAST || AGENT_ID.test(v), 'Must be an agent id or "*" for broadcast.')
      .describe('Recipient profile id, or "*" to broadcast to every other agent.'),
    kind: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default("message")
      .describe('Message type, e.g. "task", "result", "critique". Recipients filter on it.'),
    body: z.unknown().describe("Any JSON payload."),
    threadId: z.string().trim().min(1).max(120).optional().describe("Continue an existing conversation."),
  }),
  output: z.object({
    threadId: z.string(),
    delivered: z.array(z.object({ recipient: z.string(), messageId: z.string() })),
  }),
  handler: (input, ctx) => {
    const now = ctx.now();
    const threadId = input.threadId ?? `thread-${randomUUID()}`;

    const recipients =
      input.to === BROADCAST
        ? ctx.store
            .listProfiles()
            .map((p) => p.id)
            .filter((id) => id !== ctx.actor)
        : [input.to];

    if (input.to !== BROADCAST && !ctx.store.getProfile(input.to)) {
      throw new AncpError(
        "NOT_FOUND",
        `No agent profile ${JSON.stringify(input.to)}. Register it with profile.upsert before sending.`,
      );
    }

    const delivered = recipients.map((recipient) => {
      const messageId = `msg-${randomUUID()}`;
      ctx.store.insertMessage({
        id: messageId,
        threadId,
        sender: ctx.actor,
        recipient,
        kind: input.kind,
        body: input.body ?? null,
        createdAt: now,
        ackedAt: null,
      });
      return { recipient, messageId };
    });

    return { threadId, delivered };
  },
});

export const a2aInbox = defineAction({
  name: "a2a.inbox",
  title: "Read this agent's mailbox",
  description:
    "Read messages addressed to the calling agent, oldest first, unacked only by default. Set waitMs to block until at least one message arrives (long-poll) instead of busy-looping -- it returns early the moment mail lands, and returns an empty list on timeout. Messages stay pending until you ack them, so reading is safe to retry.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["a2a"],
  timeoutMs: 70_000,
  input: z.object({
    includeAcked: z.boolean().default(false).describe("Include messages already acked."),
    kind: z.string().trim().min(1).optional().describe("Only messages of this kind."),
    limit: z.number().int().min(1).max(200).default(25),
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(0)
      .describe("Block up to this long for the first message. 0 returns immediately."),
  }),
  output: z.object({
    messages: z.array(messageSchema),
    pending: z.number().describe("Total unacked messages for this agent, including any beyond limit."),
    waited: z.boolean(),
  }),
  handler: async (input, ctx) => {
    const read = (): Message[] =>
      ctx.store.inbox({
        recipient: ctx.actor,
        includeAcked: input.includeAcked,
        kind: input.kind,
        limit: input.limit,
      });

    let messages = read();
    let waited = false;

    if (messages.length === 0 && input.waitMs > 0) {
      waited = true;
      const deadline = ctx.now() + input.waitMs;
      while (messages.length === 0 && ctx.now() < deadline && !ctx.signal.aborted) {
        await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - ctx.now())), ctx.signal);
        messages = read();
      }
    }

    return { messages, pending: ctx.store.pendingCount(ctx.actor), waited };
  },
});

export const a2aAck = defineAction({
  name: "a2a.ack",
  title: "Acknowledge processed messages",
  description:
    "Mark messages as processed so a2a.inbox stops returning them. Only the calling agent's own messages are acked -- ids belonging to another agent, or already acked, are silently skipped and reported in the returned list, so this is safe to call with a stale id set.",
  tier: "write",
  sideEffect: true,
  idempotent: true,
  tags: ["a2a"],
  input: z.object({
    ids: z.array(z.string().trim().min(1)).min(1).max(200).describe("Message ids from a2a.inbox."),
  }),
  output: z.object({ acked: z.array(z.string()), skipped: z.array(z.string()) }),
  handler: (input, ctx) => {
    const acked = ctx.store.ackMessages(ctx.actor, input.ids, ctx.now());
    const ackedSet = new Set(acked);
    return { acked, skipped: input.ids.filter((id) => !ackedSet.has(id)) };
  },
});

export const a2aThread = defineAction({
  name: "a2a.thread",
  title: "Read a conversation thread",
  description:
    "Read a full conversation in order. Non-admin callers see only the messages they sent or received in that thread, so reading a thread never exposes a conversation the caller was not part of. Use it to reconstruct context before replying.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["a2a"],
  input: z.object({
    threadId: z.string().trim().min(1),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({ messages: z.array(messageSchema), redacted: z.number() }),
  handler: (input, ctx) => {
    const all = ctx.store.thread(input.threadId, input.limit);
    if (ctx.tier === "admin") return { messages: all, redacted: 0 };
    const visible = all.filter((m) => m.sender === ctx.actor || m.recipient === ctx.actor);
    return { messages: visible, redacted: all.length - visible.length };
  },
});

export const a2aPeers = defineAction({
  name: "a2a.peers",
  title: "List reachable agents",
  description:
    "List every agent that can be messaged, with its advertised skills and current unacked mail count. Use it to pick a delegate: skills say who is suited, the pending count says who is already saturated.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["a2a", "discovery"],
  input: z.object({}),
  output: z.object({
    peers: z.array(
      z.object({
        id: z.string(),
        display: z.string(),
        skills: z.array(z.string()),
        tier: z.string(),
        pending: z.number(),
        isSelf: z.boolean(),
      }),
    ),
  }),
  handler: (_input, ctx) => ({
    peers: ctx.store.listProfiles().map((profile) => ({
      id: profile.id,
      display: profile.display,
      skills: profile.skills,
      tier: profile.tier,
      pending: ctx.store.pendingCount(profile.id),
      isSelf: profile.id === ctx.actor,
    })),
  }),
});

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export const a2aActions = [a2aSend, a2aInbox, a2aAck, a2aThread, a2aPeers];
