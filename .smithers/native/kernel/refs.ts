import { AncpError } from "./errors.ts";

/**
 * Cross-step references for pipelines.
 *
 * A pipeline step may substitute a value produced by an earlier step by
 * placing `{ "$from": 0, "path": "items[2].id" }` anywhere in its input. The
 * object form is deliberate: string interpolation (`"${0.items[2].id}"`) is
 * ambiguous the moment a literal string legitimately contains `${`, and
 * agents produce literal strings constantly.
 *
 * `$from` is the zero-based index of a prior step, or that step's `id`.
 * Omitting `path` yields the whole output.
 */
export type StepRef = { $from: number | string; path?: string };

export function isStepRef(value: unknown): value is StepRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!keys.includes("$from")) return false;
  if (keys.some((k) => k !== "$from" && k !== "path")) return false;
  const from = (value as StepRef).$from;
  if (typeof from !== "number" && typeof from !== "string") return false;
  const path = (value as StepRef).path;
  return path === undefined || typeof path === "string";
}

/** Recursively replace every `StepRef` in `input` using `lookup`. */
export function resolveRefs(
  input: unknown,
  lookup: (ref: StepRef) => unknown,
): unknown {
  if (isStepRef(input)) return lookup(input);
  if (Array.isArray(input)) return input.map((item) => resolveRefs(item, lookup));
  if (typeof input === "object" && input !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      out[key] = resolveRefs(value, lookup);
    }
    return out;
  }
  return input;
}

type Segment = { kind: "key"; key: string } | { kind: "index"; index: number };

/**
 * Parse `a.b[0].c` into segments. Strict on purpose: a malformed path is an
 * agent bug worth reporting loudly, not something to silently resolve to
 * undefined halfway through a pipeline.
 */
export function parsePath(path: string): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  const n = path.length;
  let expectKey = true;

  while (i < n) {
    if (path[i] === "[") {
      const end = path.indexOf("]", i);
      if (end === -1) throw badPath(path, "unclosed '['");
      const raw = path.slice(i + 1, end);
      if (!/^\d+$/.test(raw)) throw badPath(path, `non-numeric index ${JSON.stringify(raw)}`);
      segments.push({ kind: "index", index: Number(raw) });
      i = end + 1;
      expectKey = false;
      continue;
    }
    if (path[i] === ".") {
      if (expectKey) throw badPath(path, "empty path segment");
      i += 1;
      expectKey = true;
      continue;
    }
    if (!expectKey) throw badPath(path, `expected '.' or '[' at offset ${i}`);
    let end = i;
    while (end < n && path[end] !== "." && path[end] !== "[") end += 1;
    const key = path.slice(i, end);
    if (key.length === 0) throw badPath(path, "empty path segment");
    segments.push({ kind: "key", key });
    i = end;
    expectKey = false;
  }
  if (expectKey && n > 0) throw badPath(path, "trailing '.'");
  return segments;
}

function badPath(path: string, why: string): AncpError {
  return new AncpError("BAD_REFERENCE", `Invalid reference path ${JSON.stringify(path)}: ${why}`);
}

/** Read `path` out of `root`, throwing BAD_REFERENCE rather than returning undefined. */
export function readPath(root: unknown, path: string | undefined, label: string): unknown {
  if (path === undefined || path === "") return root;
  let cursor: unknown = root;
  const walked: string[] = [];
  for (const segment of parsePath(path)) {
    if (cursor === null || cursor === undefined) {
      throw new AncpError(
        "BAD_REFERENCE",
        `${label}: path ${JSON.stringify(path)} hit ${cursor === null ? "null" : "undefined"} at ${walked.join("") || "<root>"}`,
      );
    }
    if (segment.kind === "index") {
      if (!Array.isArray(cursor)) {
        throw new AncpError(
          "BAD_REFERENCE",
          `${label}: path ${JSON.stringify(path)} indexed a non-array at ${walked.join("") || "<root>"}`,
        );
      }
      if (segment.index >= cursor.length) {
        throw new AncpError(
          "BAD_REFERENCE",
          `${label}: index ${segment.index} out of range (length ${cursor.length}) at ${walked.join("") || "<root>"}`,
        );
      }
      cursor = cursor[segment.index];
      walked.push(`[${segment.index}]`);
      continue;
    }
    if (typeof cursor !== "object" || Array.isArray(cursor)) {
      throw new AncpError(
        "BAD_REFERENCE",
        `${label}: path ${JSON.stringify(path)} read key ${JSON.stringify(segment.key)} off a non-object at ${walked.join("") || "<root>"}`,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, segment.key)) {
      throw new AncpError(
        "BAD_REFERENCE",
        `${label}: no key ${JSON.stringify(segment.key)} at ${walked.join("") || "<root>"}`,
        { available: Object.keys(cursor as object).slice(0, 25) },
      );
    }
    cursor = (cursor as Record<string, unknown>)[segment.key];
    walked.push(walked.length === 0 ? segment.key : `.${segment.key}`);
  }
  return cursor;
}
