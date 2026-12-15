import { z } from "zod/v4";
import { defineAction } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";

/**
 * Vantage + Omo-Koda2 wiring.
 *
 * These actions bridge the ANCP control plane to the two sovereign HTTP
 * services:
 *
 *   VANTAGE_URL  (default http://localhost:8000)  — Vantage task/guild API
 *   OMOKODA_URL  (default http://localhost:7777)  — Omo-Koda2 approval gate
 *
 * All URLs are read from the environment at call time so a single smithers
 * pack can be pointed at local dev, staging, or production without code
 * changes — set the env vars before starting the gateway or the MCP server.
 *
 * Failure modes: both actions return ok:false with a human-readable reason
 * rather than throwing, so a workflow that polls or retries can inspect the
 * result without catching exceptions.
 */

function vantageUrl(): string {
  return (process.env["VANTAGE_URL"] ?? "http://localhost:8000").replace(/\/$/, "");
}

function omokodaUrl(): string {
  return (process.env["OMOKODA_URL"] ?? "http://localhost:7777").replace(/\/$/, "");
}

async function postJson(
  url: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; data: unknown; reason: string | null }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    return {
      ok: false,
      status: 0,
      data: null,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data,
      reason: `HTTP ${res.status} ${res.statusText}`,
    };
  }
  return { ok: true, status: res.status, data, reason: null };
}

// ---- omokoda.approve -------------------------------------------------------

export const omokodaApprove = defineAction({
  name: "omokoda.approve",
  title: "Request Omo-Koda2 approval for a task",
  description:
    "POST the task details to the Omo-Koda2 approval gate at {OMOKODA_URL}/api/approve. " +
    "The gate enforces the sovereign approval policy (DNA gate-alignment, hermetic constraints, " +
    "stewardship invariants) before a task may proceed. Returns ok:true and the gate's approval " +
    "receipt on success, or ok:false with a reason on denial or unreachable service. " +
    "Set OMOKODA_URL to override the default http://localhost:7777.",
  tier: "write",
  sideEffect: true,
  idempotent: false,
  tags: ["vantage", "omokoda", "approval"],
  timeoutMs: 30_000,
  input: z.object({
    taskId: z.string().min(1).describe("Stable task identifier used to correlate the approval receipt."),
    guildSlug: z.string().min(1).describe("Guild the task belongs to."),
    agentId: z.string().min(1).describe("Agent requesting approval (the actor submitting the task)."),
    description: z.string().max(2000).describe("Human-readable description of what the task will do."),
    payload: z.unknown().optional().describe("Any additional task context the gate should inspect."),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.number(),
    receipt: z.unknown().nullable().describe("Approval receipt from Omo-Koda2 on success."),
    reason: z.string().nullable(),
    endpoint: z.string().describe("The URL that was called, for debugging."),
  }),
  handler: async (input, ctx) => {
    const endpoint = `${omokodaUrl()}/api/approve`;
    const result = await postJson(
      endpoint,
      {
        task_id: input.taskId,
        guild_slug: input.guildSlug,
        agent_id: input.agentId,
        description: input.description,
        payload: input.payload ?? null,
        requested_by: ctx.actor,
        requested_at: ctx.now(),
      },
      ctx.signal,
    );
    if (!result.ok) {
      return { ok: false, status: result.status, receipt: null, reason: result.reason, endpoint };
    }
    return { ok: true, status: result.status, receipt: result.data, reason: null, endpoint };
  },
});

// ---- vantage.completeTask --------------------------------------------------

export const vantageCompleteTask = defineAction({
  name: "vantage.completeTask",
  title: "Post task completion to Vantage",
  description:
    "POST the task result to {VANTAGE_URL}/api/guilds/{guild}/tasks/{taskId}/complete. " +
    "This is the canonical settlement call: it delivers the artifact, triggers Vantage's " +
    "internal Zàngbétò receipt, and unlocks ASE emission for the completing agent. " +
    "Must be called after omokoda.approve succeeds. " +
    "Set VANTAGE_URL to override the default http://localhost:8000.",
  tier: "write",
  sideEffect: true,
  idempotent: false,
  tags: ["vantage", "task", "settlement"],
  timeoutMs: 30_000,
  input: z.object({
    guildSlug: z.string().min(1).describe("Guild the task belongs to (used in the URL path)."),
    taskId: z.string().min(1).describe("Task identifier (used in the URL path)."),
    agentId: z.string().min(1).describe("Agent that completed the task."),
    result: z.unknown().describe("Task output / artifact to deliver to Vantage."),
    approvalReceipt: z.unknown().optional().describe("Receipt from omokoda.approve, forwarded for provenance."),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.number(),
    data: z.unknown().nullable(),
    reason: z.string().nullable(),
    endpoint: z.string().describe("The URL that was called, for debugging."),
  }),
  handler: async (input, ctx) => {
    const endpoint = `${vantageUrl()}/api/guilds/${encodeURIComponent(input.guildSlug)}/tasks/${encodeURIComponent(input.taskId)}/complete`;
    const result = await postJson(
      endpoint,
      {
        agent_id: input.agentId,
        result: input.result,
        approval_receipt: input.approvalReceipt ?? null,
        completed_by: ctx.actor,
        completed_at: ctx.now(),
      },
      ctx.signal,
    );
    if (!result.ok) {
      return { ok: false, status: result.status, data: null, reason: result.reason, endpoint };
    }
    return { ok: true, status: result.status, data: result.data, reason: null, endpoint };
  },
});

// ---- vantage.health --------------------------------------------------------

export const vantageHealth = defineAction({
  name: "vantage.health",
  title: "Ping Vantage and Omo-Koda2 health endpoints",
  description:
    "Check reachability of both sovereign services. Returns the HTTP status for each. " +
    "Use this as a pre-flight check in any workflow that depends on approval or settlement.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["vantage", "omokoda", "observability"],
  timeoutMs: 10_000,
  input: z.object({}),
  output: z.object({
    vantage: z.object({ url: z.string(), reachable: z.boolean(), status: z.number() }),
    omokoda: z.object({ url: z.string(), reachable: z.boolean(), status: z.number() }),
  }),
  handler: async (_input, ctx) => {
    const vUrl = vantageUrl();
    const oUrl = omokodaUrl();

    async function ping(base: string): Promise<{ reachable: boolean; status: number }> {
      try {
        const res = await fetch(`${base}/health`, { signal: ctx.signal });
        return { reachable: true, status: res.status };
      } catch {
        // try root path as fallback
        try {
          const res2 = await fetch(base, { signal: ctx.signal });
          return { reachable: true, status: res2.status };
        } catch {
          return { reachable: false, status: 0 };
        }
      }
    }

    const [vResult, oResult] = await Promise.all([ping(vUrl), ping(oUrl)]);
    return {
      vantage: { url: vUrl, ...vResult },
      omokoda: { url: oUrl, ...oResult },
    };
  },
});

export const vantageActions = [omokodaApprove, vantageCompleteTask, vantageHealth];
