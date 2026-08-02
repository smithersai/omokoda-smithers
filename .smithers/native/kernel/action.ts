import { z } from "zod/v4";
import { AncpError } from "./errors.ts";
import type { AncpStore } from "../store/db.ts";

/**
 * Capability tiers. A caller carries one; an action requires one. `read`
 * observes, `write` mutates project or control-plane state, `admin` can
 * reconfigure the plane itself. The orchestrator runs privileged-but-sandboxed:
 * it may hold `admin`, but every call still passes the same gate, so a
 * misbehaving orchestrator is auditable rather than invisible.
 */
export const TIERS = ["read", "write", "admin"] as const;
export type Tier = (typeof TIERS)[number];

export const TIER_RANK: Readonly<Record<Tier, number>> = Object.freeze({
  read: 0,
  write: 1,
  admin: 2,
});

export function tierAllows(caller: Tier, required: Tier): boolean {
  return TIER_RANK[caller] >= TIER_RANK[required];
}

/**
 * What a handler gets. `invoke` is the re-entrant call into the registry, so
 * one action can compose others without knowing how they are transported --
 * the same handler works under MCP, HTTP, the CLI, and in-process.
 */
export type ActionContext = {
  /** Sandbox root. Every path-taking action resolves against this. */
  readonly root: string;
  /** Profile id of the calling agent, or `"anonymous"`. */
  readonly actor: string;
  /** Caller's capability tier. */
  readonly tier: Tier;
  readonly store: AncpStore;
  /** Re-entrant registry call, tier-checked and audited like any other. */
  readonly invoke: (name: string, input: unknown) => Promise<unknown>;
  readonly signal: AbortSignal;
  /** Injectable clock -- tests pin it, production uses Date.now. */
  readonly now: () => number;
};

export type ActionHandler<I extends z.ZodTypeAny, O extends z.ZodTypeAny> = (
  input: z.output<I>,
  ctx: ActionContext,
) => Promise<z.input<O>> | z.input<O>;

export type ActionSpec<I extends z.ZodTypeAny, O extends z.ZodTypeAny> = {
  /** Canonical dotted name, e.g. `memory.put`. Unique across the registry. */
  name: string;
  /** One-line human label. */
  title: string;
  /**
   * What this does, when to reach for it, and what it will refuse. Written for
   * an agent deciding whether to call it -- this text is the entire basis for
   * that decision, so vagueness here costs real tool calls.
   */
  description: string;
  tier: Tier;
  /** True if calling it changes state anywhere. Drives audit + dry-run policy. */
  sideEffect: boolean;
  /** True if repeating the identical call is safe. Drives retry policy. */
  idempotent: boolean;
  tags?: readonly string[];
  input: I;
  output: O;
  /** Wall-clock budget. Exceeding it aborts `ctx.signal` and returns TIMEOUT. */
  timeoutMs?: number;
  handler: ActionHandler<I, O>;
};

export type Action = {
  readonly name: string;
  readonly mcpName: string;
  readonly title: string;
  readonly description: string;
  readonly tier: Tier;
  readonly sideEffect: boolean;
  readonly idempotent: boolean;
  readonly tags: readonly string[];
  readonly timeoutMs: number;
  readonly input: z.ZodTypeAny;
  readonly output: z.ZodTypeAny;
  readonly handler: ActionHandler<z.ZodTypeAny, z.ZodTypeAny>;
  readonly inputJsonSchema: Record<string, unknown>;
  readonly outputJsonSchema: Record<string, unknown>;
};

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * MCP tool names must match `^[a-zA-Z0-9_-]{1,64}$` in every client we care
 * about, so dotted names are transported with `.` -> `_`. The mapping is
 * total and reversible for our name grammar (segments never contain `_`),
 * which is why the grammar forbids underscores.
 */
export function toMcpName(name: string): string {
  return name.replace(/\./g, "_");
}

export function defineAction<I extends z.ZodTypeAny, O extends z.ZodTypeAny>(
  spec: ActionSpec<I, O>,
): Action {
  if (!NAME_PATTERN.test(spec.name)) {
    throw new AncpError(
      "INVALID_INPUT",
      `Action name ${JSON.stringify(spec.name)} must be dotted lowercase, e.g. "memory.put"`,
    );
  }
  const mcpName = toMcpName(spec.name);
  if (mcpName.length > 64) {
    throw new AncpError(
      "INVALID_INPUT",
      `Action name ${spec.name} exceeds the 64-character MCP tool-name limit`,
    );
  }
  if (spec.description.trim().length < 20) {
    // A tool an agent cannot choose is a tool that does not exist.
    throw new AncpError(
      "INVALID_INPUT",
      `Action ${spec.name} needs a real description (>= 20 chars)`,
    );
  }
  return Object.freeze({
    name: spec.name,
    mcpName,
    title: spec.title,
    description: spec.description,
    tier: spec.tier,
    sideEffect: spec.sideEffect,
    idempotent: spec.idempotent,
    tags: Object.freeze([...(spec.tags ?? [])]),
    timeoutMs: spec.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    input: spec.input,
    output: spec.output,
    handler: spec.handler as ActionHandler<z.ZodTypeAny, z.ZodTypeAny>,
    inputJsonSchema: jsonSchema(spec.input, "input", spec.name),
    outputJsonSchema: jsonSchema(spec.output, "output", spec.name),
  });
}

function jsonSchema(
  schema: z.ZodTypeAny,
  io: "input" | "output",
  actionName: string,
): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<
      string,
      unknown
    >;
  } catch (cause) {
    throw new AncpError(
      "INTERNAL",
      `Action ${actionName} has a ${io} schema that cannot be expressed as JSON Schema`,
      { cause: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}
