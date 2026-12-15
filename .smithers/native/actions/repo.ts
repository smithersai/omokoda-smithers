import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { defineAction } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";
import { exec } from "../kernel/exec.ts";
import { isDirectory, resolveInside, toRelative } from "../kernel/paths.ts";

/**
 * The repository as a tool surface.
 *
 * Smithers exposes read/write/grep *inside a run's tool context*. Outside a
 * run -- an agent planning, an MCP client browsing, a critic reviewing -- there
 * is nothing. These actions close that gap, sandboxed to the repo root and
 * capped in bytes so a curious agent cannot exhaust its own context window on
 * one call.
 *
 * Every action here is read-only. Writing is Smithers' job: edits belong in a
 * run, where they are durable, reviewable, and revertible.
 */

const DEFAULT_MAX_BYTES = 200_000;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".smithers/executions",
  "dist",
  "build",
  ".next",
  "target",
]);

export const repoTree = defineAction({
  name: "repo.tree",
  title: "List repository files",
  description:
    "List files and directories under a repository path, breadth-first to a bounded depth. Skips .git, node_modules, and build output. Use it to orient in an unfamiliar repo before reading anything; prefer repo.search when you already know what you are looking for.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["repo", "discovery"],
  input: z.object({
    path: z.string().default(".").describe("Directory relative to the repo root."),
    depth: z.number().int().min(1).max(10).default(2),
    includeHidden: z.boolean().default(false),
    limit: z.number().int().min(1).max(2000).default(400),
  }),
  output: z.object({
    root: z.string(),
    entries: z.array(
      z.object({
        path: z.string(),
        type: z.enum(["file", "dir"]),
        bytes: z.number().nullable(),
      }),
    ),
    truncated: z.boolean(),
  }),
  handler: (input, ctx) => {
    const start = resolveInside(ctx.root, input.path);
    if (!isDirectory(start)) {
      throw new AncpError("INVALID_INPUT", `${input.path} is not a directory`);
    }
    const entries: Array<{ path: string; type: "file" | "dir"; bytes: number | null }> = [];
    const queue: Array<{ dir: string; depth: number }> = [{ dir: start, depth: 0 }];
    let truncated = false;

    while (queue.length > 0) {
      const { dir, depth } = queue.shift()!;
      if (depth >= input.depth) continue;
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (!input.includeHidden && name.startsWith(".") && name !== ".smithers") continue;
        const abs = join(dir, name);
        const rel = toRelative(ctx.root, abs);
        if (SKIP_DIRS.has(name) || SKIP_DIRS.has(rel)) continue;
        if (entries.length >= input.limit) {
          truncated = true;
          return { root: toRelative(ctx.root, start), entries, truncated };
        }
        let stats: ReturnType<typeof statSync>;
        try {
          stats = statSync(abs);
        } catch {
          continue;
        }
        if (stats.isDirectory()) {
          entries.push({ path: rel, type: "dir", bytes: null });
          queue.push({ dir: abs, depth: depth + 1 });
        } else if (stats.isFile()) {
          entries.push({ path: rel, type: "file", bytes: stats.size });
        }
      }
    }
    return { root: toRelative(ctx.root, start), entries, truncated };
  },
});

export const repoRead = defineAction({
  name: "repo.read",
  title: "Read a repository file",
  description:
    "Read a UTF-8 text file from the repository, optionally a line range. Binary files return binary:true with no content rather than corrupting the caller's context with mojibake. Output is capped at maxBytes and reports truncated:true when it hits the cap, so a large file degrades instead of failing.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["repo"],
  input: z.object({
    path: z.string().min(1).describe("File path relative to the repo root."),
    startLine: z.number().int().min(1).optional().describe("1-based, inclusive."),
    endLine: z.number().int().min(1).optional().describe("1-based, inclusive."),
    maxBytes: z.number().int().min(1024).max(1_000_000).default(DEFAULT_MAX_BYTES),
  }),
  output: z.object({
    path: z.string(),
    content: z.string(),
    lines: z.number(),
    bytes: z.number(),
    binary: z.boolean(),
    truncated: z.boolean(),
  }),
  handler: (input, ctx) => {
    const abs = resolveInside(ctx.root, input.path);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(abs);
    } catch {
      throw new AncpError("NOT_FOUND", `No such file: ${input.path}`);
    }
    if (!stats.isFile()) throw new AncpError("INVALID_INPUT", `${input.path} is not a file`);

    const buffer = readFileSync(abs);
    if (buffer.subarray(0, 8192).includes(0)) {
      return {
        path: toRelative(ctx.root, abs),
        content: "",
        lines: 0,
        bytes: stats.size,
        binary: true,
        truncated: false,
      };
    }

    let text = buffer.toString("utf8");
    const allLines = text.split("\n");
    let truncated = false;

    if (input.startLine !== undefined || input.endLine !== undefined) {
      const start = (input.startLine ?? 1) - 1;
      const end = input.endLine ?? allLines.length;
      if (input.endLine !== undefined && input.startLine !== undefined && end < input.startLine) {
        throw new AncpError("INVALID_INPUT", "endLine must be >= startLine");
      }
      text = allLines.slice(start, end).join("\n");
    }

    const encoded = Buffer.from(text, "utf8");
    if (encoded.length > input.maxBytes) {
      // Cut on a character boundary. A plain decode of a sliced buffer emits
      // U+FFFD for the dangling multi-byte sequence at the end; `stream: true`
      // buffers that partial sequence instead, and since we never flush the
      // decoder those bytes are simply dropped.
      text = new TextDecoder("utf8").decode(encoded.subarray(0, input.maxBytes), { stream: true });
      truncated = true;
    }

    return {
      path: toRelative(ctx.root, abs),
      content: text,
      lines: text.length === 0 ? 0 : text.split("\n").length,
      bytes: stats.size,
      binary: false,
      truncated,
    };
  },
});

export const repoSearch = defineAction({
  name: "repo.search",
  title: "Search repository contents",
  description:
    "Regex-search the contents of tracked and untracked-but-not-ignored files, returning file, line number, and the matching line. Honors .gitignore, so build output and node_modules never pollute results. Use it to find a symbol or string across the repo in one call instead of walking the tree.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["repo", "discovery"],
  timeoutMs: 45_000,
  input: z.object({
    pattern: z.string().min(1).max(500).describe("JavaScript regular expression source."),
    pathPrefix: z.string().default("").describe("Only search paths starting with this repo-relative prefix."),
    ignoreCase: z.boolean().default(false),
    maxResults: z.number().int().min(1).max(500).default(100),
    maxFileBytes: z
      .number()
      .int()
      .min(1024)
      .max(5_000_000)
      .default(2_000_000)
      .describe("Files larger than this are skipped."),
  }),
  output: z.object({
    matches: z.array(z.object({ path: z.string(), line: z.number(), text: z.string() })),
    filesScanned: z.number(),
    truncated: z.boolean(),
  }),
  handler: async (input, ctx) => {
    let regex: RegExp;
    try {
      regex = new RegExp(input.pattern, input.ignoreCase ? "i" : "");
    } catch (cause) {
      throw new AncpError("INVALID_INPUT", `Invalid regular expression: ${String(cause)}`);
    }

    const files = await listCandidateFiles(ctx.root, ctx.signal);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let filesScanned = 0;
    let truncated = false;

    for (const rel of files) {
      if (input.pathPrefix && !rel.startsWith(input.pathPrefix)) continue;
      let abs: string;
      try {
        abs = resolveInside(ctx.root, rel);
      } catch {
        continue; // A tracked path that escapes the root is not ours to read.
      }
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(abs);
      } catch {
        continue;
      }
      if (!stats.isFile() || stats.size > input.maxFileBytes) continue;

      const buffer = readFileSync(abs);
      if (buffer.subarray(0, 8192).includes(0)) continue;
      filesScanned += 1;

      const lines = buffer.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (!regex.test(lines[i]!)) continue;
        if (matches.length >= input.maxResults) {
          truncated = true;
          return { matches, filesScanned, truncated };
        }
        matches.push({ path: rel, line: i + 1, text: lines[i]!.slice(0, 500) });
      }
    }
    return { matches, filesScanned, truncated };
  },
});

export const repoStat = defineAction({
  name: "repo.stat",
  title: "Stat a repository path",
  description:
    "Report whether a repository path exists and, if so, its type, byte size, and last-modified time. Cheaper than repo.read when the question is only whether a file is there or how big it is before deciding to read it.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  tags: ["repo"],
  input: z.object({ path: z.string().min(1) }),
  output: z.object({
    path: z.string(),
    exists: z.boolean(),
    type: z.enum(["file", "dir", "other"]).nullable(),
    bytes: z.number().nullable(),
    modifiedAt: z.number().nullable(),
  }),
  handler: (input, ctx) => {
    const abs = resolveInside(ctx.root, input.path);
    const path = toRelative(ctx.root, abs);
    try {
      const stats = statSync(abs);
      return {
        path,
        exists: true,
        type: stats.isFile() ? ("file" as const) : stats.isDirectory() ? ("dir" as const) : ("other" as const),
        bytes: stats.isFile() ? stats.size : null,
        modifiedAt: Math.floor(stats.mtimeMs),
      };
    } catch {
      return { path, exists: false, type: null, bytes: null, modifiedAt: null };
    }
  },
});

/**
 * Prefer git's own index: it honors .gitignore for free and is far faster than
 * walking. Fall back to a bounded walk when git is unavailable or this is not
 * a repository, so the action degrades instead of disappearing.
 */
async function listCandidateFiles(root: string, signal: AbortSignal): Promise<string[]> {
  try {
    const result = await exec(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: root, signal, maxBytes: 8_000_000 },
    );
    if (result.code === 0) {
      return result.stdout.split("\0").filter((entry) => entry.length > 0);
    }
  } catch {
    // fall through to the walk
  }
  return walk(root, root, 0);
}

function walk(root: string, dir: string, depth: number): string[] {
  if (depth > 12) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const abs = join(dir, name);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(abs);
    } catch {
      continue;
    }
    if (stats.isDirectory()) found.push(...walk(root, abs, depth + 1));
    else if (stats.isFile()) found.push(toRelative(root, abs));
  }
  return found;
}

export const repoActions = [repoTree, repoRead, repoSearch, repoStat];
