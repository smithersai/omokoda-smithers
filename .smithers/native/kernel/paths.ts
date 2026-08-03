import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AncpError } from "./errors.ts";

/**
 * Walk up from `start` until we find the directory that owns a `.smithers/`
 * pack. This is the sandbox root: every path-taking action resolves against
 * it, and nothing may escape it.
 */
export function findRepoRoot(start: string = process.cwd()): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".smithers"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fall back to the directory that contains this file's pack, so the control
  // plane still boots when invoked from an unrelated cwd (MCP clients often
  // spawn servers from `/`).
  const here = dirname(dirname(new URL(import.meta.url).pathname)); // .smithers/
  const packParent = dirname(here);
  if (existsSync(join(packParent, ".smithers"))) return packParent;
  throw new AncpError(
    "NOT_FOUND",
    `Could not locate a .smithers/ pack walking up from ${resolve(start)}`,
  );
}

export function smithersDir(root: string): string {
  return join(root, ".smithers");
}

/** Directory for control-plane runtime state. Gitignored via `.smithers/.gitignore` (`state`). */
export function stateDir(root: string): string {
  return join(smithersDir(root), "native", "state");
}

/**
 * Resolve `candidate` inside `root`, refusing anything that escapes.
 *
 * Two escapes are blocked, and they need different treatment:
 *
 *  1. Lexical (`../../etc/passwd`, or an absolute path outside root) -- caught
 *     by comparing the resolved path against root.
 *  2. Symlink (`link -> /etc`, then read `link/passwd`) -- lexical resolution
 *     says "inside root", the kernel disagrees. So we realpath the deepest
 *     component that actually exists and re-check. Paths that do not exist yet
 *     (writes) are anchored on their nearest existing ancestor, which is the
 *     component an attacker would have had to subvert.
 */
export function resolveInside(root: string, candidate: string): string {
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new AncpError("INVALID_INPUT", "path must be a non-empty string");
  }
  if (candidate.includes("\0")) {
    throw new AncpError("INVALID_INPUT", "path must not contain NUL bytes");
  }

  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const target = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(realRoot, candidate);

  assertContained(realRoot, target, candidate);

  // Anchor on the nearest existing ancestor, then re-verify after symlink
  // resolution. `rest` is the not-yet-existing tail, which cannot be a symlink.
  let existing = target;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length + 1));
    existing = parent;
  }

  const realExisting = existsSync(existing) ? realpathSync(existing) : existing;
  const realTarget = rest.length > 0 ? join(realExisting, ...rest) : realExisting;
  assertContained(realRoot, realTarget, candidate);
  return realTarget;
}

function assertContained(root: string, target: string, original: string): void {
  if (target === root) return;
  const rel = relative(root, target);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return;
  throw new AncpError("PATH_ESCAPE", `Path escapes the sandbox root: ${original}`, {
    root,
    resolved: target,
  });
}

/** Root-relative POSIX-ish path, for stable identifiers in tool output. */
export function toRelative(root: string, absolute: string): string {
  const rel = relative(root, absolute);
  return rel === "" ? "." : rel.split(sep).join("/");
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
