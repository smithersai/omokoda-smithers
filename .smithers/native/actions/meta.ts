import { z } from "zod/v4";
import { type Action, defineAction, TIERS } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";
import { pipelineStepSchema, type Registry } from "../kernel/registry.ts";

/**
 * The reflective surface: the control plane describing and driving itself.
 *
 * `meta.catalog` is the entry point for any agent meeting this plane for the
 * first time -- it returns the full typed contract, so capability discovery is
 * a runtime call rather than documentation an agent has to have been trained
 * on. `meta.pipeline` then lets it chain what it found in one round trip.
 */

const catalogEntrySchema = z.object({
  name: z.string(),
  mcpName: z.string(),
  title: z.string(),
  description: z.string(),
  tier: z.enum(TIERS),
  sideEffect: z.boolean(),
  idempotent: z.boolean(),
  tags: z.array(z.string()),
  timeoutMs: z.number(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
});

export function createMetaActions(getRegistry: () => Registry): Action[] {
  const metaCatalog = defineAction({
    name: "meta.catalog",
    title: "Describe every available action",
    description:
      "Return the full typed catalog of this control plane: every action with its JSON Schema, capability tier, side-effect and idempotency flags, and tags. This is the discovery call -- an agent that has never seen this plane can call it once and know exactly what it can do and what each call will cost in permissions. Filter by tag or prefix to keep the response small.",
    tier: "read",
    sideEffect: false,
    idempotent: true,
    tags: ["meta", "discovery"],
    input: z.object({
      tag: z.string().trim().min(1).optional().describe('Only actions carrying this tag, e.g. "memory".'),
      prefix: z.string().trim().min(1).optional().describe('Only actions whose name starts with this, e.g. "git.".'),
      tier: z
        .enum(TIERS)
        .optional()
        .describe("Only actions callable at this tier or below."),
      includeOutputSchema: z
        .boolean()
        .default(false)
        .describe("Include output schemas. Roughly doubles response size; usually unnecessary for planning."),
    }),
    output: z.object({
      actions: z.array(catalogEntrySchema),
      total: z.number(),
      callerTier: z.enum(TIERS),
    }),
    handler: (input, ctx) => {
      const registry = getRegistry();
      const all = registry.list();
      const filtered = registry.list({ tag: input.tag, prefix: input.prefix, tier: input.tier });
      return {
        total: all.length,
        callerTier: ctx.tier,
        actions: filtered.map((action) => ({
          name: action.name,
          mcpName: action.mcpName,
          title: action.title,
          description: action.description,
          tier: action.tier,
          sideEffect: action.sideEffect,
          idempotent: action.idempotent,
          tags: [...action.tags],
          timeoutMs: action.timeoutMs,
          inputSchema: action.inputJsonSchema,
          ...(input.includeOutputSchema ? { outputSchema: action.outputJsonSchema } : {}),
        })),
      };
    },
  });

  const metaInvoke = defineAction({
    name: "meta.invoke",
    title: "Invoke any action by name",
    description:
      "Call any catalogued action by name with a JSON input. Useful for clients that can only bind a handful of tools: bind meta.catalog and meta.invoke and the entire surface becomes reachable. The call is validated, tier-checked, and audited exactly as a direct call would be -- indirection grants no extra privilege.",
    tier: "read",
    sideEffect: true,
    idempotent: false,
    tags: ["meta"],
    timeoutMs: 75_000,
    input: z.object({
      action: z.string().trim().min(1).describe("Canonical action name from meta.catalog."),
      input: z.unknown().optional().describe("Input object for that action."),
    }),
    output: z.object({ output: z.unknown() }),
    handler: async (input, ctx) => {
      if (input.action === "meta.invoke") {
        throw new AncpError("INVALID_INPUT", "meta.invoke cannot invoke itself");
      }
      return { output: await ctx.invoke(input.action, input.input ?? {}) };
    },
  });

  const metaPipeline = defineAction({
    name: "meta.pipeline",
    title: "Run several actions in one call",
    description:
      'Execute actions in order, letting later steps consume earlier outputs via {"$from":0,"path":"a.b[0]"} references anywhere in their input. Collapses a multi-turn tool conversation into one round trip. Fails closed: the first failing step stops the pipeline and the response shows exactly how far it got. Side effects from completed steps are NOT rolled back, so put reads before writes when a step might fail.',
    tier: "read",
    sideEffect: true,
    idempotent: false,
    tags: ["meta", "composition"],
    timeoutMs: 120_000,
    input: z.object({
      steps: z.array(pipelineStepSchema).min(1).max(25),
    }),
    output: z.object({
      ok: z.boolean(),
      steps: z.array(
        z.object({
          id: z.string(),
          action: z.string(),
          ok: z.boolean(),
          durationMs: z.number(),
          output: z.unknown().optional(),
          error: z.unknown().optional(),
        }),
      ),
    }),
    handler: async (input, ctx) => {
      const result = await getRegistry().pipeline(input.steps, {
        actor: ctx.actor,
        tier: ctx.tier,
        depth: 1,
        signal: ctx.signal,
      });
      return {
        ok: result.ok,
        steps: result.steps.map((step) => ({
          id: step.id,
          action: step.action,
          ok: step.ok,
          durationMs: step.durationMs,
          ...(step.ok ? { output: step.output } : { error: step.error }),
        })),
      };
    },
  });

  const metaHealth = defineAction({
    name: "meta.health",
    title: "Report control-plane health",
    description:
      "Report whether the control plane is serviceable: sandbox root, store location, action count, and current profile, memory, and pending-message counts. Cheap and side-effect free -- call it to confirm the plane is live and pointed at the repository you expect before doing real work.",
    tier: "read",
    sideEffect: false,
    idempotent: true,
    tags: ["meta"],
    input: z.object({}),
    output: z.object({
      ok: z.boolean(),
      root: z.string(),
      storePath: z.string(),
      actions: z.number(),
      profiles: z.number(),
      memoryEntries: z.number(),
      pendingMessages: z.number(),
      actor: z.string(),
      tier: z.enum(TIERS),
      maxTier: z.enum(TIERS),
    }),
    handler: (_input, ctx) => {
      const registry = getRegistry();
      return {
        ok: true,
        root: ctx.root,
        storePath: ctx.store.path,
        actions: registry.list().length,
        profiles: ctx.store.countProfiles(),
        memoryEntries: ctx.store.countMemory(),
        pendingMessages: ctx.store.pendingCount(ctx.actor),
        actor: ctx.actor,
        tier: ctx.tier,
        maxTier: registry.maxTier,
      };
    },
  });

  const metaAudit = defineAction({
    name: "meta.audit",
    title: "Read the invocation audit log",
    description:
      "Read recent action invocations: who called what, at which tier, how long it took, and whether it failed. Inputs are recorded as a SHA-256 digest and byte count, never as values, so the log is safe to read without leaking secrets or file contents. Use failuresOnly to debug a misbehaving agent quickly.",
    tier: "admin",
    sideEffect: false,
    idempotent: true,
    tags: ["meta", "observability"],
    input: z.object({
      limit: z.number().int().min(1).max(500).default(50),
      action: z.string().trim().min(1).optional(),
      actor: z.string().trim().min(1).optional(),
      failuresOnly: z.boolean().default(false),
    }),
    output: z.object({
      invocations: z.array(
        z.object({
          seq: z.number(),
          traceId: z.string(),
          action: z.string(),
          actor: z.string(),
          tier: z.string(),
          sideEffect: z.boolean(),
          durationMs: z.number(),
          ok: z.boolean(),
          errorCode: z.string().nullable(),
          inputDigest: z.string(),
          inputBytes: z.number(),
          at: z.number(),
        }),
      ),
    }),
    handler: (input, ctx) => ({
      invocations: ctx.store.recentInvocations({
        limit: input.limit,
        action: input.action,
        actor: input.actor,
        okOnly: input.failuresOnly ? false : undefined,
      }),
    }),
  });

  return [metaCatalog, metaInvoke, metaPipeline, metaHealth, metaAudit];
}
