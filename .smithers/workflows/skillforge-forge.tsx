// smithers-display-name: SkillForge Forge
// smithers-description: Runs Omo-Koda2's SkillForge pipeline against a GitHub URL via the kernel's real /v1/act endpoint. If the audit gate flags the forge for human review, the run pauses on a real Smithers approval node (Gateway console / `smithers approve <run> --node approve`) instead of the old file-based review-ticket system -- and resumes exactly where it left off if the process crashes while waiting.
/** @jsxImportSource smithers-orchestrator */
import { createSmithers } from "smithers-orchestrator";
import { z } from "zod/v4";

const KERNEL_URL = process.env.OMOKODA_KERNEL_URL ?? "http://localhost:7777";

const { Workflow, Task, smithers, outputs } = createSmithers({
  input: z.object({
    url: z.string(),
  }),
  forgeResult: z.object({
    status: z.string(),
    skillName: z.string().optional(),
    riskScore: z.number().optional(),
    requiresReview: z.boolean().optional(),
    reasons: z.array(z.string()).optional(),
  }),
  approvedResult: z.object({
    status: z.string(),
  }),
});

/** Calls the real Omo-Koda2 kernel skillforge tool over its own /v1/act HTTP
 * API -- the same primitive `omokoda act skillforge ...` uses, not a
 * reimplementation. `skillforge` is allowlisted at WorkspaceWrite in
 * permissions.rs and the server's default active_mode is also
 * WorkspaceWrite, so this passes the permission gate without needing an
 * interactive prompter (unlike write-tier tools not on that allowlist). */
async function callSkillforge(url: string, approve: boolean) {
  const res = await fetch(`${KERNEL_URL}/v1/act`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tool: "skillforge",
      params: JSON.stringify({ url, approve, store: false }),
    }),
  });
  const data = (await res.json()) as { tool_output?: string; error?: string };
  if (data.error) throw new Error(`skillforge call failed: ${data.error}`);
  return JSON.parse(data.tool_output ?? "{}");
}

export default smithers((ctx) => (
  <Workflow name="skillforge-forge">
    <Task id="forge" output={outputs.forgeResult}>
      {async () => {
        const result = await callSkillforge(ctx.input.url, false);
        return {
          status: result.status as string,
          skillName: result.skill?.name as string | undefined,
          riskScore: result.audit?.risk_score as number | undefined,
          requiresReview: result.audit?.requires_review as boolean | undefined,
          reasons: result.audit?.reasons as string[] | undefined,
        };
      }}
    </Task>

    <Task
      id="approve"
      output={outputs.approvedResult}
      needsApproval={true}
      skipIf={!ctx.latest(outputs.forgeResult, "forge")?.requiresReview}
    >
      {async () => {
        const result = await callSkillforge(ctx.input.url, true);
        return { status: result.status as string };
      }}
    </Task>
  </Workflow>
));
