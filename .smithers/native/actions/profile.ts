import { z } from "zod/v4";
import { defineAction, TIERS } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";

/**
 * Agent profiles: the persistent identity a sandboxed agent instance carries
 * across runs. A profile pins what an agent is for (goals), how it should
 * behave (preferences), what it can do (skills), what it may do (tier), and
 * which memory namespace it owns.
 *
 * Smithers owns runs; it has no concept of a long-lived agent identity that
 * outlives them. That gap is what this surface fills.
 */

const profileIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    "Profile ids are lowercase kebab-case; they become memory namespace segments.",
  )
  .describe("Stable agent id, e.g. \"planner\" or \"harsh-critic\".");

const profileSchema = z.object({
  id: z.string(),
  display: z.string(),
  goals: z.array(z.string()),
  preferences: z.record(z.string(), z.unknown()),
  skills: z.array(z.string()),
  namespace: z.string(),
  tier: z.enum(TIERS),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const profileUpsert = defineAction({
  name: "profile.upsert",
  title: "Create or update an agent profile",
  description:
    "Create or update a persistent agent profile: goals, preferences, skills, capability tier, and the memory namespace it owns. Idempotent by id -- calling twice with the same id updates in place and preserves createdAt. Use this before an agent's first memory.put or a2a.send so its namespace and tier are defined.",
  tier: "write",
  sideEffect: true,
  idempotent: true,
  tags: ["identity"],
  input: z.object({
    id: profileIdSchema,
    display: z.string().trim().min(1).max(120).optional().describe("Human label; defaults to the id."),
    goals: z
      .array(z.string().trim().min(1))
      .max(50)
      .default([])
      .describe("What this agent is trying to achieve, most important first."),
    preferences: z
      .record(z.string(), z.unknown())
      .default({})
      .describe("Free-form behavioral knobs the agent reads back at startup."),
    skills: z
      .array(z.string().trim().min(1))
      .max(100)
      .default([])
      .describe("Capability labels used for routing work to this agent."),
    tier: z
      .enum(TIERS)
      .default("read")
      .describe("Highest capability tier this agent may request. Never escalates past the plane's own ceiling."),
    namespace: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Memory namespace. Defaults to agent/<id>."),
  }),
  output: z.object({ profile: profileSchema, created: z.boolean() }),
  handler: (input, ctx) => {
    const existing = ctx.store.getProfile(input.id);
    const profile = ctx.store.upsertProfile(
      {
        id: input.id,
        display: input.display ?? input.id,
        goals: input.goals,
        preferences: input.preferences,
        skills: input.skills,
        namespace: input.namespace ?? `agent/${input.id}`,
        tier: input.tier,
      },
      ctx.now(),
    );
    return { profile, created: existing === null };
  },
});

export const profileGet = defineAction({
  name: "profile.get",
  title: "Read one agent profile",
  description:
    "Fetch a single agent profile by id, including its goals, preferences, skills, tier, and owned memory namespace. Returns NOT_FOUND if no such profile exists. An agent should call this at startup to load its own standing instructions.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["identity"],
  input: z.object({ id: profileIdSchema }),
  output: z.object({ profile: profileSchema }),
  handler: (input, ctx) => {
    const profile = ctx.store.getProfile(input.id);
    if (!profile) throw new AncpError("NOT_FOUND", `No profile ${JSON.stringify(input.id)}`);
    return { profile };
  },
});

export const profileList = defineAction({
  name: "profile.list",
  title: "List agent profiles",
  description:
    "List every registered agent profile, optionally filtered to those advertising a given skill. This is the discovery surface for multi-agent routing: find who can do the work before delegating it.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["identity", "discovery"],
  input: z.object({
    skill: z.string().trim().min(1).optional().describe("Only profiles whose skills include this exact label."),
  }),
  output: z.object({ profiles: z.array(profileSchema), total: z.number() }),
  handler: (input, ctx) => {
    const all = ctx.store.listProfiles();
    const profiles = input.skill ? all.filter((p) => p.skills.includes(input.skill!)) : all;
    return { profiles, total: all.length };
  },
});

export const profileRemove = defineAction({
  name: "profile.remove",
  title: "Delete an agent profile",
  description:
    "Delete an agent profile by id. This removes the identity only -- memory written under its namespace and messages already in flight are left intact, so deleting a profile never silently destroys work. Returns removed:false if the id was already absent.",
  tier: "admin",
  sideEffect: true,
  idempotent: true,
  tags: ["identity"],
  input: z.object({ id: profileIdSchema }),
  output: z.object({ removed: z.boolean() }),
  handler: (input, ctx) => ({ removed: ctx.store.removeProfile(input.id) }),
});

export const profileActions = [profileUpsert, profileGet, profileList, profileRemove];
