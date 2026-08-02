import { z } from "zod/v4";
import { type ActionContext, defineAction } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";

/**
 * Per-agent memory with hard namespace isolation.
 *
 * Every agent owns `agent/<id>` and everything beneath it. Reaching into a
 * sibling's namespace requires `admin`, which means a swarm of agents sharing
 * one control plane cannot corrupt or exfiltrate each other's state by
 * accident -- the common failure mode when "shared memory" means one flat
 * key-value bag.
 *
 * Deliberately distinct from Smithers' `memory_*` cross-run fact store: that
 * one is scoped to workflow runs. This one is scoped to agent identity and
 * outlives every run.
 */

const namespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(
    /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/,
    "Namespaces are slash-separated lowercase segments, e.g. agent/planner/scratch.",
  );

const memorySchema = z.object({
  namespace: z.string(),
  key: z.string(),
  value: z.unknown(),
  tags: z.array(z.string()),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

/**
 * Resolve which namespace this call may touch.
 *
 * Fails closed: an unregistered actor gets `agent/<actor>` rather than
 * global access, so a caller that forgets to register a profile is confined,
 * not unconstrained.
 */
export function resolveNamespace(ctx: ActionContext, requested?: string): string {
  const own = ctx.store.getProfile(ctx.actor)?.namespace ?? `agent/${ctx.actor}`;
  if (!requested) return own;
  if (requested === own || requested.startsWith(`${own}/`)) return requested;
  if (ctx.tier === "admin") return requested;
  throw new AncpError(
    "FORBIDDEN",
    `Actor ${JSON.stringify(ctx.actor)} owns ${JSON.stringify(own)} and may not access ${JSON.stringify(requested)}. Cross-namespace access requires tier "admin".`,
    { owned: own, requested },
  );
}

export const memoryPut = defineAction({
  name: "memory.put",
  title: "Write a memory entry",
  description:
    "Write or overwrite one entry in the calling agent's memory namespace. The value is any JSON. Optional tags support later filtering and ttlMs sets an expiry, after which reads skip the entry and memory.gc reclaims it. Omitting namespace targets the caller's own; naming another agent's namespace requires tier admin.",
  tier: "write",
  sideEffect: true,
  idempotent: true,
  tags: ["memory"],
  input: z.object({
    key: z.string().trim().min(1).max(200).describe("Entry key, unique within the namespace."),
    value: z.unknown().describe("Any JSON value. Stored verbatim."),
    tags: z.array(z.string().trim().min(1)).max(32).default([]).describe("Labels for memory.search filtering."),
    ttlMs: z
      .number()
      .int()
      .positive()
      .max(31_536_000_000)
      .optional()
      .describe("Lifetime in milliseconds. Omit for a permanent entry."),
    namespace: namespaceSchema.optional().describe("Defaults to the caller's own namespace."),
  }),
  output: z.object({ record: memorySchema }),
  handler: (input, ctx) => {
    const namespace = resolveNamespace(ctx, input.namespace);
    const now = ctx.now();
    return {
      record: ctx.store.putMemory(
        {
          namespace,
          key: input.key,
          value: input.value ?? null,
          tags: input.tags,
          expiresAt: input.ttlMs ? now + input.ttlMs : null,
        },
        now,
      ),
    };
  },
});

export const memoryGet = defineAction({
  name: "memory.get",
  title: "Read one memory entry",
  description:
    "Read a single memory entry by key from the calling agent's namespace. Expired entries read as NOT_FOUND. Prefer this over memory.search when you already know the exact key -- it is a point lookup and returns the full value.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["memory"],
  input: z.object({
    key: z.string().trim().min(1).max(200),
    namespace: namespaceSchema.optional().describe("Defaults to the caller's own namespace."),
  }),
  output: z.object({ record: memorySchema }),
  handler: (input, ctx) => {
    const namespace = resolveNamespace(ctx, input.namespace);
    const record = ctx.store.getMemory(namespace, input.key, ctx.now());
    if (!record) {
      throw new AncpError("NOT_FOUND", `No memory entry ${namespace}/${input.key}`);
    }
    return { record };
  },
});

export const memorySearch = defineAction({
  name: "memory.search",
  title: "Search memory entries",
  description:
    "Search the calling agent's namespace and everything nested beneath it, newest first. Optional query does a substring match across keys and serialized values; optional tag narrows to entries carrying that exact tag. Use this to recall context at the start of a task when the exact key is unknown.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["memory", "discovery"],
  input: z.object({
    query: z.string().trim().min(1).max(200).optional().describe("Substring matched against key and value."),
    tag: z.string().trim().min(1).optional().describe("Exact tag to filter on."),
    limit: z.number().int().min(1).max(200).default(25),
    namespace: namespaceSchema.optional().describe("Defaults to the caller's own namespace."),
  }),
  output: z.object({ records: z.array(memorySchema), namespace: z.string(), truncated: z.boolean() }),
  handler: (input, ctx) => {
    const namespace = resolveNamespace(ctx, input.namespace);
    const records = ctx.store.searchMemory(
      { namespace, query: input.query, tag: input.tag, limit: input.limit },
      ctx.now(),
    );
    return { records, namespace, truncated: records.length === input.limit };
  },
});

export const memoryForget = defineAction({
  name: "memory.forget",
  title: "Delete a memory entry",
  description:
    "Permanently delete one memory entry by key from the calling agent's namespace. Returns forgotten:false if the key was already absent, so it is safe to call speculatively during cleanup.",
  tier: "write",
  sideEffect: true,
  idempotent: true,
  tags: ["memory"],
  input: z.object({
    key: z.string().trim().min(1).max(200),
    namespace: namespaceSchema.optional().describe("Defaults to the caller's own namespace."),
  }),
  output: z.object({ forgotten: z.boolean() }),
  handler: (input, ctx) => ({
    forgotten: ctx.store.forgetMemory(resolveNamespace(ctx, input.namespace), input.key),
  }),
});

export const memoryNamespaces = defineAction({
  name: "memory.namespaces",
  title: "List memory namespaces",
  description:
    "List every memory namespace in the control plane with its entry count. Read-only census used to see which agents hold state and how much. It reports namespaces and sizes only, never the entries themselves, so it does not leak across the isolation boundary.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["memory", "discovery"],
  input: z.object({}),
  output: z.object({
    namespaces: z.array(z.object({ namespace: z.string(), entries: z.number() })),
  }),
  handler: (_input, ctx) => ({ namespaces: ctx.store.listNamespaces() }),
});

export const memoryGc = defineAction({
  name: "memory.gc",
  title: "Reclaim expired memory",
  description:
    "Delete every entry across all namespaces whose ttl has elapsed. Expired entries are already invisible to reads, so this only reclaims space -- it can never remove a live entry, and is safe to run on a schedule.",
  tier: "admin",
  sideEffect: true,
  idempotent: false,
  tags: ["memory", "maintenance"],
  input: z.object({}),
  output: z.object({ reclaimed: z.number() }),
  handler: (_input, ctx) => ({ reclaimed: ctx.store.gcMemory(ctx.now()) }),
});

export const memoryActions = [
  memoryPut,
  memoryGet,
  memorySearch,
  memoryForget,
  memoryNamespaces,
  memoryGc,
];
