import { createHash, randomUUID } from "node:crypto";
import { z } from "zod/v4";
import {
  type Action,
  type ActionContext,
  type Tier,
  DEFAULT_TIMEOUT_MS,
  tierAllows,
  toMcpName,
} from "./action.ts";
import { AncpError, type AncpErrorJson, toAncpError } from "./errors.ts";
import { readPath, resolveRefs, type StepRef } from "./refs.ts";
import type { AncpStore } from "../store/db.ts";

export type CallOptions = {
  actor?: string;
  tier?: Tier;
  /** Re-entrancy depth. Incremented by nested `ctx.invoke`; guards runaway recursion. */
  depth?: number;
  signal?: AbortSignal;
  /** Correlates every invocation in one pipeline / one agent turn. */
  traceId?: string;
};

export type ActionSuccess = {
  ok: true;
  action: string;
  traceId: string;
  durationMs: number;
  output: unknown;
};

export type ActionFailure = {
  ok: false;
  action: string;
  traceId: string;
  durationMs: number;
  error: AncpErrorJson;
};

export type ActionResult = ActionSuccess | ActionFailure;

export type PipelineStep = {
  id?: string;
  action: string;
  input?: unknown;
};

export type PipelineResult = {
  ok: boolean;
  traceId: string;
  steps: Array<ActionResult & { id: string }>;
};

export const MAX_DEPTH = 8;

export type RegistryOptions = {
  root: string;
  store: AncpStore;
  /** Ceiling on caller tier, regardless of what a caller claims. */
  maxTier?: Tier;
  now?: () => number;
};

/**
 * The registry is the whole contract surface. Every transport (MCP, HTTP, CLI,
 * in-process) funnels through `invoke`, so validation, tier enforcement,
 * timeouts, and audit happen exactly once and cannot be bypassed by reaching
 * for a "direct" path.
 */
export class Registry {
  readonly root: string;
  readonly store: AncpStore;
  readonly maxTier: Tier;
  private readonly clock: () => number;
  private readonly byName = new Map<string, Action>();
  private readonly byMcpName = new Map<string, Action>();

  constructor(options: RegistryOptions) {
    this.root = options.root;
    this.store = options.store;
    this.maxTier = options.maxTier ?? "admin";
    this.clock = options.now ?? Date.now;
  }

  register(...actions: Action[]): this {
    for (const action of actions) {
      const existing = this.byName.get(action.name);
      if (existing) {
        throw new AncpError("CONFLICT", `Action ${action.name} is already registered`);
      }
      const mcpClash = this.byMcpName.get(action.mcpName);
      if (mcpClash) {
        throw new AncpError(
          "CONFLICT",
          `Actions ${mcpClash.name} and ${action.name} collide as MCP tool ${action.mcpName}`,
        );
      }
      this.byName.set(action.name, action);
      this.byMcpName.set(action.mcpName, action);
    }
    return this;
  }

  /** Runtime hot-swap: replace an action in place, keeping the catalog live. */
  replace(action: Action): this {
    const existing = this.byName.get(action.name);
    if (existing) {
      this.byName.delete(existing.name);
      this.byMcpName.delete(existing.mcpName);
    }
    return this.register(action);
  }

  unregister(name: string): boolean {
    const action = this.byName.get(name);
    if (!action) return false;
    this.byName.delete(action.name);
    this.byMcpName.delete(action.mcpName);
    return true;
  }

  /** Accepts canonical dotted names and their MCP `_` transport form. */
  get(name: string): Action | undefined {
    return this.byName.get(name) ?? this.byMcpName.get(toMcpName(name));
  }

  list(filter?: { tier?: Tier; tag?: string; prefix?: string }): Action[] {
    let actions = [...this.byName.values()];
    if (filter?.tier) {
      const ceiling = filter.tier;
      actions = actions.filter((a) => tierAllows(ceiling, a.tier));
    }
    if (filter?.tag) actions = actions.filter((a) => a.tags.includes(filter.tag!));
    if (filter?.prefix) actions = actions.filter((a) => a.name.startsWith(filter.prefix!));
    return actions.sort((a, b) => a.name.localeCompare(b.name));
  }

  async invoke(name: string, rawInput: unknown, options: CallOptions = {}): Promise<ActionResult> {
    const traceId = options.traceId ?? randomUUID();
    const actor = options.actor ?? "anonymous";
    const requested = options.tier ?? "read";
    const tier = tierAllows(this.maxTier, requested) ? requested : this.maxTier;
    const depth = options.depth ?? 0;
    const started = this.clock();

    const action = this.get(name);
    if (!action) {
      return this.fail(
        name,
        traceId,
        started,
        actor,
        new AncpError("UNKNOWN_ACTION", `No action named ${JSON.stringify(name)}`, {
          didYouMean: this.suggest(name),
        }),
      );
    }

    if (depth > MAX_DEPTH) {
      return this.fail(
        action.name,
        traceId,
        started,
        actor,
        new AncpError("FORBIDDEN", `Re-entrant invoke exceeded depth ${MAX_DEPTH}`),
      );
    }

    if (!tierAllows(tier, action.tier)) {
      return this.fail(
        action.name,
        traceId,
        started,
        actor,
        new AncpError(
          "FORBIDDEN",
          `Action ${action.name} requires tier "${action.tier}"; caller holds "${tier}"`,
        ),
      );
    }

    const parsed = action.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      return this.fail(
        action.name,
        traceId,
        started,
        actor,
        new AncpError("INVALID_INPUT", `Input rejected by ${action.name}'s schema`, {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          })),
        }),
      );
    }

    const controller = new AbortController();
    const abortOuter = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abortOuter, { once: true });
    const timeoutMs = action.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new AncpError("TIMEOUT", "deadline")), timeoutMs);

    const ctx: ActionContext = {
      root: this.root,
      actor,
      tier,
      store: this.store,
      now: this.clock,
      signal: controller.signal,
      invoke: async (nestedName, nestedInput) => {
        const nested = await this.invoke(nestedName, nestedInput, {
          actor,
          tier,
          depth: depth + 1,
          traceId,
          signal: controller.signal,
        });
        if (!nested.ok) {
          throw new AncpError(nested.error.code, nested.error.message, nested.error.details);
        }
        return nested.output;
      },
    };

    try {
      const raced = await Promise.race([
        Promise.resolve(action.handler(parsed.data, ctx)),
        deadline(controller.signal, timeoutMs, action.name),
      ]);
      const validated = action.output.safeParse(raced);
      if (!validated.success) {
        throw new AncpError(
          "INVALID_OUTPUT",
          `Action ${action.name} produced output its own schema rejects`,
          {
            issues: validated.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        );
      }
      const durationMs = this.clock() - started;
      this.audit(traceId, action, actor, tier, durationMs, rawInput, null);
      return { ok: true, action: action.name, traceId, durationMs, output: validated.data };
    } catch (thrown) {
      const error = toAncpError(thrown);
      return this.fail(action.name, traceId, started, actor, error, action, tier, rawInput);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortOuter);
    }
  }

  /**
   * Run steps in order, letting later steps reference earlier outputs. One
   * round trip instead of N, which is the difference between a chainable tool
   * surface and a chatty one.
   *
   * Fails closed: the first failing step ends the pipeline. Steps that already
   * ran are reported as-is -- side effects are not rolled back, and the result
   * shows exactly how far it got.
   */
  async pipeline(steps: PipelineStep[], options: CallOptions = {}): Promise<PipelineResult> {
    const traceId = options.traceId ?? randomUUID();
    const results: Array<ActionResult & { id: string }> = [];
    const byId = new Map<string, unknown>();

    for (const [index, step] of steps.entries()) {
      const id = step.id ?? String(index);
      let input: unknown;
      try {
        input = resolveRefs(step.input ?? {}, (ref) => this.lookupRef(ref, results, byId));
      } catch (thrown) {
        const error = toAncpError(thrown);
        results.push({
          ok: false,
          id,
          action: step.action,
          traceId,
          durationMs: 0,
          error: error.toJSON(),
        });
        return { ok: false, traceId, steps: results };
      }

      const result = await this.invoke(step.action, input, { ...options, traceId });
      results.push({ ...result, id });
      if (!result.ok) return { ok: false, traceId, steps: results };
      byId.set(id, result.output);
    }
    return { ok: true, traceId, steps: results };
  }

  private lookupRef(
    ref: StepRef,
    results: Array<ActionResult & { id: string }>,
    byId: Map<string, unknown>,
  ): unknown {
    const label = `$from ${JSON.stringify(ref.$from)}`;
    if (typeof ref.$from === "number") {
      if (!Number.isInteger(ref.$from) || ref.$from < 0 || ref.$from >= results.length) {
        throw new AncpError(
          "BAD_REFERENCE",
          `${label}: no completed step at index ${ref.$from} (${results.length} completed so far)`,
        );
      }
      const target = results[ref.$from]!;
      if (!target.ok) throw new AncpError("BAD_REFERENCE", `${label}: that step failed`);
      return readPath(target.output, ref.path, label);
    }
    if (!byId.has(ref.$from)) {
      throw new AncpError("BAD_REFERENCE", `${label}: no completed step with that id`, {
        available: [...byId.keys()],
      });
    }
    return readPath(byId.get(ref.$from), ref.path, label);
  }

  private suggest(name: string): string[] {
    const needle = name.toLowerCase();
    return this.list()
      .map((a) => a.name)
      .filter((candidate) => {
        const c = candidate.toLowerCase();
        return c.includes(needle) || needle.includes(c.split(".")[0]!);
      })
      .slice(0, 5);
  }

  private fail(
    actionName: string,
    traceId: string,
    started: number,
    actor: string,
    error: AncpError,
    action?: Action,
    tier?: Tier,
    rawInput?: unknown,
  ): ActionFailure {
    const durationMs = this.clock() - started;
    if (action && tier) this.audit(traceId, action, actor, tier, durationMs, rawInput, error);
    return { ok: false, action: actionName, traceId, durationMs, error: error.toJSON() };
  }

  /**
   * Audit records the shape of a call, never its payload: inputs routinely
   * carry secrets and file contents, and an audit log that leaks them is worse
   * than no audit log. A digest is enough to correlate retries and duplicates.
   */
  private audit(
    traceId: string,
    action: Action,
    actor: string,
    tier: Tier,
    durationMs: number,
    rawInput: unknown,
    error: AncpError | null,
  ): void {
    try {
      const serialized = safeStringify(rawInput);
      this.store.recordInvocation({
        traceId,
        action: action.name,
        actor,
        tier,
        sideEffect: action.sideEffect,
        durationMs,
        ok: error === null,
        errorCode: error?.code ?? null,
        inputDigest: createHash("sha256").update(serialized).digest("hex").slice(0, 32),
        inputBytes: Buffer.byteLength(serialized),
        at: this.clock(),
      });
    } catch {
      // Audit must never take down the call it is recording.
    }
  }
}

function deadline(signal: AbortSignal, timeoutMs: number, actionName: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal, timeoutMs, actionName));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(abortReason(signal, timeoutMs, actionName)),
      { once: true },
    );
  });
}

function abortReason(signal: AbortSignal, timeoutMs: number, actionName: string): AncpError {
  const reason = signal.reason;
  if (reason instanceof AncpError && reason.code === "TIMEOUT") {
    return new AncpError("TIMEOUT", `Action ${actionName} exceeded ${timeoutMs}ms`);
  }
  return toAncpError(reason ?? new AncpError("INTERNAL", `Action ${actionName} was aborted`));
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

export const pipelineStepSchema = z.object({
  id: z.string().min(1).optional().describe("Stable id for later steps to reference via $from."),
  action: z.string().min(1).describe("Canonical action name, e.g. memory.put."),
  input: z.unknown().optional().describe('Action input. May embed {"$from":0,"path":"a.b"} references to earlier steps.'),
});
