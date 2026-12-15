import { z } from "zod/v4";
import { defineAction } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";
import { assertNotFlag, exec } from "../kernel/exec.ts";

/**
 * Git history as a tool surface -- read-only, by construction.
 *
 * Every subcommand here is hardcoded; the caller never supplies one. Revisions
 * and paths are validated and passed after `--` where git accepts it, so a
 * caller-supplied string can never become a flag. That matters more than usual
 * with git: several of its options (`--upload-pack`, `--exec`) are
 * command-execution primitives, and an agent that can pass arbitrary flags to
 * git can run arbitrary code.
 *
 * There is no `git.write`, `git.commit`, or `git.checkout` on purpose. Mutating
 * the working tree from a stateless tool call, outside a durable run, is how
 * agents lose work. Commits belong in a Smithers run.
 */

const REV = /^[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$/;

const revSchema = z
  .string()
  .trim()
  .min(1)
  .refine((v) => REV.test(v), "Not a valid git revision.")
  .describe('A git revision: sha, branch, tag, or expression like "HEAD~3".');

async function git(
  root: string,
  args: string[],
  signal: AbortSignal,
  maxBytes = 1_000_000,
): Promise<string> {
  const result = await exec("git", args, { cwd: root, signal, maxBytes });
  if (result.code !== 0) {
    throw new AncpError("DELEGATE_FAILED", `git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`, {
      exitCode: result.code,
    });
  }
  return result.stdout;
}

export const gitLog = defineAction({
  name: "git.log",
  title: "Read commit history",
  description:
    "Read commit history as structured records (sha, author, ISO date, subject), newest first, optionally limited to one path. Use it to understand how a file reached its current state, or to find the change that introduced a behavior, before reading the diff.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["git", "discovery"],
  input: z.object({
    limit: z.number().int().min(1).max(200).default(20),
    path: z.string().min(1).optional().describe("Only commits touching this repo-relative path."),
    rev: revSchema.default("HEAD"),
  }),
  output: z.object({
    commits: z.array(
      z.object({
        sha: z.string(),
        author: z.string(),
        date: z.string(),
        subject: z.string(),
      }),
    ),
  }),
  handler: async (input, ctx) => {
    const args = [
      "log",
      `--max-count=${input.limit}`,
      "--date=iso-strict",
      "--format=%H%x1f%an%x1f%aI%x1f%s",
      assertNotFlag(input.rev, "rev"),
    ];
    if (input.path) args.push("--", assertNotFlag(input.path, "path"));
    const stdout = await git(ctx.root, args, ctx.signal);
    const commits = stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const [sha = "", author = "", date = "", subject = ""] = line.split("\x1f");
        return { sha, author, date, subject };
      });
    return { commits };
  },
});

export const gitShow = defineAction({
  name: "git.show",
  title: "Show one commit",
  description:
    "Show a single commit: its metadata plus the full patch it introduced. Output is byte-capped and reports truncated:true when a commit is too large to return whole, so a huge merge degrades instead of failing.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["git"],
  input: z.object({
    rev: revSchema,
    maxBytes: z.number().int().min(1024).max(1_000_000).default(200_000),
  }),
  output: z.object({ rev: z.string(), patch: z.string(), truncated: z.boolean() }),
  handler: async (input, ctx) => {
    const result = await exec(
      "git",
      ["show", "--no-color", "--stat", "--patch", assertNotFlag(input.rev, "rev")],
      { cwd: ctx.root, signal: ctx.signal, maxBytes: input.maxBytes },
    );
    if (result.code !== 0) {
      throw new AncpError("NOT_FOUND", `No such revision: ${input.rev}`, {
        stderr: result.stderr.trim(),
      });
    }
    return { rev: input.rev, patch: result.stdout, truncated: result.truncated };
  },
});

export const gitDiff = defineAction({
  name: "git.diff",
  title: "Diff working tree or revisions",
  description:
    "Produce a unified diff: uncommitted changes by default, or between two revisions when both are given. Set nameOnly to get just the changed paths, which is much cheaper when you only need to know what moved before deciding what to read.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["git"],
  input: z.object({
    from: revSchema.optional().describe("Base revision. Omit to diff the working tree."),
    to: revSchema.optional().describe("Target revision. Requires from."),
    path: z.string().min(1).optional(),
    nameOnly: z.boolean().default(false),
    maxBytes: z.number().int().min(1024).max(1_000_000).default(200_000),
  }),
  output: z.object({ diff: z.string(), files: z.array(z.string()), truncated: z.boolean() }),
  handler: async (input, ctx) => {
    if (input.to && !input.from) {
      throw new AncpError("INVALID_INPUT", "`to` requires `from`");
    }
    const args = ["diff", "--no-color"];
    if (input.nameOnly) args.push("--name-only");
    if (input.from) args.push(assertNotFlag(input.from, "from"));
    if (input.to) args.push(assertNotFlag(input.to, "to"));
    if (input.path) args.push("--", assertNotFlag(input.path, "path"));

    const result = await exec("git", args, {
      cwd: ctx.root,
      signal: ctx.signal,
      maxBytes: input.maxBytes,
    });
    if (result.code !== 0) {
      throw new AncpError("DELEGATE_FAILED", `git diff failed: ${result.stderr.trim()}`, {
        exitCode: result.code,
      });
    }

    const files = input.nameOnly
      ? result.stdout.split("\n").filter((line) => line.length > 0)
      : [
          ...new Set(
            result.stdout
              .split("\n")
              .filter((line) => line.startsWith("+++ b/"))
              .map((line) => line.slice(6)),
          ),
        ];
    return { diff: result.stdout, files, truncated: result.truncated };
  },
});

export const gitStatus = defineAction({
  name: "git.status",
  title: "Read working tree status",
  description:
    "Report the current branch, upstream tracking, and every modified, staged, or untracked path in porcelain form. Call it first when reasoning about uncommitted work -- it is the cheapest way to know whether the tree is clean before diffing.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["git"],
  input: z.object({}),
  output: z.object({
    branch: z.string().nullable(),
    clean: z.boolean(),
    entries: z.array(z.object({ status: z.string(), path: z.string() })),
  }),
  handler: async (_input, ctx) => {
    const stdout = await git(ctx.root, ["status", "--porcelain=v1", "--branch"], ctx.signal);
    const lines = stdout.split("\n").filter((line) => line.length > 0);
    let branch: string | null = null;
    const entries: Array<{ status: string; path: string }> = [];

    for (const line of lines) {
      if (line.startsWith("## ")) {
        branch = line.slice(3).split("...")[0]!.trim() || null;
        continue;
      }
      entries.push({ status: line.slice(0, 2).trim(), path: line.slice(3) });
    }
    return { branch, clean: entries.length === 0, entries };
  },
});

export const gitActions = [gitLog, gitShow, gitDiff, gitStatus];
