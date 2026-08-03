import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { defineAction } from "../kernel/action.ts";
import { exec } from "../kernel/exec.ts";
import { smithersDir } from "../kernel/paths.ts";

/**
 * The delegation boundary.
 *
 * Smithers already ships an MCP server with ~96 tools covering runs, approvals,
 * events, time travel, and cron. Reimplementing any of that here would produce
 * two sources of truth for run state, and the second one would be wrong.
 *
 * So this surface does exactly two things Smithers' own tools do not:
 *
 *  1. Answers "what is in this pack?" from disk, with no subprocess and no
 *     database -- the orientation call an agent makes before it knows whether
 *     a run is even relevant. `smithers workflow list` needs the CLI and a
 *     store; this needs neither and always answers.
 *  2. Points at Smithers for everything else, in the tool descriptions
 *     themselves, so an agent reading the catalog learns where run control
 *     actually lives instead of guessing.
 */

const HEADER = /^\/\/\s*smithers-([a-z-]+):\s*(.*)$/;

type WorkflowMeta = {
  id: string;
  file: string;
  displayName: string | null;
  description: string | null;
  tags: string[];
  system: boolean;
  hasUi: boolean;
};

function readWorkflows(root: string): WorkflowMeta[] {
  const dir = join(smithersDir(root), "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".tsx") || name.endsWith(".ts"))
    .sort()
    .map((name) => {
      const source = readFileSync(join(dir, name), "utf8");
      const meta: Record<string, string> = {};
      // Metadata lives in a leading comment block; stop at the first
      // non-comment line so we never scan a whole workflow file.
      for (const line of source.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        if (!trimmed.startsWith("//") && !trimmed.startsWith("/*")) break;
        const match = HEADER.exec(trimmed);
        if (match) meta[match[1]!] = match[2]!.trim();
      }
      return {
        id: name.replace(/\.tsx?$/, ""),
        file: `.smithers/workflows/${name}`,
        displayName: meta["display-name"] ?? null,
        description: meta["description"] ?? null,
        tags: (meta["tags"] ?? "")
          .split(",")
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0),
        system: meta["system"] === "true",
        hasUi: /<UI\b/.test(source),
      };
    });
}

export const smithersWorkflows = defineAction({
  name: "smithers.workflows",
  title: "Catalog the workflows in this pack",
  description:
    "List every workflow in .smithers/workflows with its declared display name, description, tags, and whether it exposes a browser UI. Reads source files directly, so it answers with no CLI, no database, and no running gateway -- this is the orientation call before deciding what to run. To actually start, inspect, approve, or replay a run, use the Smithers MCP server's own tools.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["smithers", "discovery"],
  input: z.object({
    includeSystem: z.boolean().default(false).describe("Include workflows marked smithers-system."),
  }),
  output: z.object({
    workflows: z.array(
      z.object({
        id: z.string(),
        file: z.string(),
        displayName: z.string().nullable(),
        description: z.string().nullable(),
        tags: z.array(z.string()),
        system: z.boolean(),
        hasUi: z.boolean(),
      }),
    ),
  }),
  handler: (input, ctx) => {
    const workflows = readWorkflows(ctx.root);
    return {
      workflows: input.includeSystem ? workflows : workflows.filter((w) => !w.system),
    };
  },
});

export const smithersPack = defineAction({
  name: "smithers.pack",
  title: "Summarize the Smithers pack",
  description:
    "One-call census of this project's Smithers pack: counts of workflows, UI modules, prompts, skills, and spec features, plus which agent provider keys are configured in the environment. Use it as the very first call in a fresh session to learn what the project can do before probing anything individually.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["smithers", "discovery"],
  input: z.object({}),
  output: z.object({
    root: z.string(),
    workflows: z.number(),
    uiModules: z.number(),
    prompts: z.number(),
    skills: z.number(),
    specFeatures: z.number(),
    configuredProviders: z.array(z.string()),
  }),
  handler: (_input, ctx) => {
    const dir = smithersDir(ctx.root);
    const count = (sub: string, ext?: string) => {
      const target = join(dir, sub);
      if (!existsSync(target)) return 0;
      return readdirSync(target).filter(
        (name) => !name.startsWith(".") && (ext === undefined || name.endsWith(ext)),
      ).length;
    };

    let specFeatures = 0;
    const featuresPath = join(dir, "spec", "features.json");
    if (existsSync(featuresPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(featuresPath, "utf8"));
        if (Array.isArray(parsed)) specFeatures = parsed.length;
      } catch {
        specFeatures = 0;
      }
    }

    // Report only *which* provider credentials are present, never their values.
    const providerEnv: Record<string, string> = {
      OPENROUTER_API_KEY: "openrouter",
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      GEMINI_API_KEY: "gemini",
      OMOKODA_KERNEL_URL: "omokoda-kernel",
    };
    const configuredProviders = Object.entries(providerEnv)
      .filter(([key]) => (process.env[key] ?? "").length > 0)
      .map(([, name]) => name);

    return {
      root: ctx.root,
      workflows: count("workflows", ".tsx"),
      uiModules: count("ui", ".tsx"),
      prompts: count("prompts"),
      skills: count("skills"),
      specFeatures,
      configuredProviders,
    };
  },
});

export const smithersRuns = defineAction({
  name: "smithers.runs",
  title: "List Smithers runs (delegated)",
  description:
    "Thin pass-through to `smithers ps --json` for a quick look at active and recent runs. This is a convenience read only: it delegates to the Smithers CLI and returns available:false with a reason when the CLI or its store is missing, instead of pretending there are no runs. For anything beyond a listing -- inspect, approve, deny, events, time travel -- use the Smithers MCP server directly.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["smithers", "delegation"],
  timeoutMs: 45_000,
  input: z.object({
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    available: z.boolean(),
    reason: z.string().nullable(),
    runs: z.unknown().nullable().describe("Raw `smithers ps --json` payload, passed through unmodified."),
  }),
  handler: async (input, ctx) => {
    const bin = join(ctx.root, ".smithers", "node_modules", ".bin", "smithers");
    const command = existsSync(bin) ? bin : "smithers";
    try {
      const result = await exec(command, ["ps", "--json", "--limit", String(input.limit)], {
        cwd: ctx.root,
        signal: ctx.signal,
        timeoutMs: 40_000,
      });
      if (result.code !== 0) {
        return {
          available: false,
          reason: result.stderr.trim().slice(0, 500) || `smithers ps exited ${result.code}`,
          runs: null,
        };
      }
      try {
        return { available: true, reason: null, runs: JSON.parse(result.stdout) };
      } catch {
        return { available: false, reason: "smithers ps did not return JSON", runs: null };
      }
    } catch (cause) {
      return {
        available: false,
        reason: cause instanceof Error ? cause.message : String(cause),
        runs: null,
      };
    }
  },
});

export const smithersActions = [smithersWorkflows, smithersPack, smithersRuns];
