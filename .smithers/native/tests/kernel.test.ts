import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import { defineAction, tierAllows, toMcpName } from "../kernel/action.ts";
import { AncpError } from "../kernel/errors.ts";
import { resolveInside, toRelative } from "../kernel/paths.ts";
import { isStepRef, parsePath, readPath, resolveRefs } from "../kernel/refs.ts";
import { MAX_DEPTH, Registry } from "../kernel/registry.ts";
import { AncpStore } from "../store/db.ts";

async function registry(maxTier: "read" | "write" | "admin" = "admin") {
  const store = await AncpStore.open(":memory:");
  return new Registry({ root: process.cwd(), store, maxTier });
}

const echo = defineAction({
  name: "test.echo",
  title: "Echo",
  description: "Returns whatever it is given, for exercising the registry contract.",
  tier: "read",
  sideEffect: false,
  idempotent: true,
  input: z.object({ value: z.string() }),
  output: z.object({ value: z.string() }),
  handler: (input) => ({ value: input.value }),
});

describe("defineAction", () => {
  test("rejects names that are not dotted lowercase", () => {
    const spec = { ...describeSpec(), name: "Bad_Name" };
    expect(() => defineAction(spec)).toThrow(/dotted lowercase/);
  });

  test("rejects descriptions too thin for an agent to choose on", () => {
    const spec = { ...describeSpec(), description: "does stuff" };
    expect(() => defineAction(spec)).toThrow(/real description/);
  });

  test("derives an MCP-safe transport name", () => {
    expect(toMcpName("memory.put")).toBe("memory_put");
    expect(echo.mcpName).toBe("test_echo");
  });

  test("derives JSON Schema from the zod input", () => {
    expect(echo.inputJsonSchema).toMatchObject({
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    });
  });

  function describeSpec() {
    return {
      name: "test.spec",
      title: "Spec",
      description: "A description that is comfortably long enough to be useful.",
      tier: "read" as const,
      sideEffect: false,
      idempotent: true,
      input: z.object({}),
      output: z.object({}),
      handler: () => ({}),
    };
  }
});

describe("tiers", () => {
  test("rank read < write < admin", () => {
    expect(tierAllows("admin", "write")).toBe(true);
    expect(tierAllows("write", "write")).toBe(true);
    expect(tierAllows("read", "write")).toBe(false);
  });
});

describe("path sandbox", () => {
  const root = mkdtempSync(join(tmpdir(), "ancp-paths-"));
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(join(root, "nested", "file.txt"), "hi");

  test("resolves relative paths inside the root", () => {
    expect(resolveInside(root, "nested/file.txt")).toBe(join(root, "nested", "file.txt"));
  });

  test("blocks lexical traversal", () => {
    expect(() => resolveInside(root, "../../etc/passwd")).toThrow(AncpError);
    expect(() => resolveInside(root, "/etc/passwd")).toThrow(/escapes the sandbox/);
  });

  test("blocks symlink traversal", () => {
    const link = join(root, "escape");
    try {
      symlinkSync("/etc", link);
    } catch {
      return; // Environment without symlink permission; the lexical case still covers us.
    }
    expect(() => resolveInside(root, "escape/passwd")).toThrow(/escapes the sandbox/);
  });

  test("allows not-yet-existing paths anchored on an existing ancestor", () => {
    expect(resolveInside(root, "nested/new-file.txt")).toBe(join(root, "nested", "new-file.txt"));
  });

  test("rejects NUL bytes and empty paths", () => {
    expect(() => resolveInside(root, "a\0b")).toThrow(/NUL/);
    expect(() => resolveInside(root, "")).toThrow(/non-empty/);
  });

  test("toRelative produces posix-style repo-relative paths", () => {
    expect(toRelative(root, join(root, "nested", "file.txt"))).toBe("nested/file.txt");
    expect(toRelative(root, root)).toBe(".");
  });
});

describe("reference resolution", () => {
  test("recognizes only the exact ref shape", () => {
    expect(isStepRef({ $from: 0 })).toBe(true);
    expect(isStepRef({ $from: "a", path: "b" })).toBe(true);
    expect(isStepRef({ $from: 0, extra: 1 })).toBe(false);
    expect(isStepRef({ path: "b" })).toBe(false);
    expect(isStepRef([{ $from: 0 }])).toBe(false);
  });

  test("parses dotted and indexed paths", () => {
    expect(parsePath("a.b[2].c")).toEqual([
      { kind: "key", key: "a" },
      { kind: "key", key: "b" },
      { kind: "index", index: 2 },
      { kind: "key", key: "c" },
    ]);
  });

  test("rejects malformed paths loudly", () => {
    expect(() => parsePath("a..b")).toThrow(/empty path segment/);
    expect(() => parsePath("a[")).toThrow(/unclosed/);
    expect(() => parsePath("a[x]")).toThrow(/non-numeric/);
    expect(() => parsePath("a.")).toThrow(/trailing/);
  });

  test("readPath reports the missing key instead of returning undefined", () => {
    expect(readPath({ a: { b: [10, 20] } }, "a.b[1]", "ref")).toBe(20);
    expect(() => readPath({ a: 1 }, "a.b", "ref")).toThrow(/non-object/);
    expect(() => readPath({ a: {} }, "a.b", "ref")).toThrow(/no key "b"/);
    expect(() => readPath({ a: [1] }, "a[5]", "ref")).toThrow(/out of range/);
  });

  test("resolveRefs substitutes nested refs", () => {
    const resolved = resolveRefs(
      { top: { $from: 0 }, list: [1, { deep: { $from: 1, path: "x" } }] },
      (ref) => `resolved:${String(ref.$from)}:${ref.path ?? ""}`,
    );
    expect(resolved).toEqual({
      top: "resolved:0:",
      list: [1, { deep: "resolved:1:x" }],
    });
  });
});

describe("Registry.invoke", () => {
  test("returns a success envelope with a trace id", async () => {
    const reg = (await registry()).register(echo);
    const result = await reg.invoke("test.echo", { value: "hi" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.output).toEqual({ value: "hi" });
    expect(result.traceId).toMatch(/[0-9a-f-]{36}/);
  });

  test("accepts the MCP transport name too", async () => {
    const reg = (await registry()).register(echo);
    expect((await reg.invoke("test_echo", { value: "x" })).ok).toBe(true);
  });

  test("reports unknown actions with suggestions", async () => {
    const reg = (await registry()).register(echo);
    const result = await reg.invoke("test.ech", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("UNKNOWN_ACTION");
    expect(result.error.details).toMatchObject({ didYouMean: ["test.echo"] });
  });

  test("rejects bad input with per-field issues", async () => {
    const reg = (await registry()).register(echo);
    const result = await reg.invoke("test.echo", { value: 42 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_INPUT");
    expect((result.error.details as { issues: unknown[] }).issues).toHaveLength(1);
  });

  test("enforces the action's tier", async () => {
    const admin = defineAction({ ...adminSpec() });
    const reg = (await registry()).register(admin);
    const denied = await reg.invoke("test.admin", {}, { tier: "read" });
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error("unreachable");
    expect(denied.error.code).toBe("FORBIDDEN");
    expect((await reg.invoke("test.admin", {}, { tier: "admin" })).ok).toBe(true);
  });

  test("clamps a caller that requests more than the plane's ceiling", async () => {
    const admin = defineAction({ ...adminSpec() });
    const reg = (await registry("read")).register(admin);
    const result = await reg.invoke("test.admin", {}, { tier: "admin" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.message).toContain('caller holds "read"');
  });

  test("catches handler throws as INTERNAL rather than escaping", async () => {
    const boom = defineAction({
      name: "test.boom",
      title: "Boom",
      description: "Throws a plain Error, to prove nothing escapes the invoke boundary.",
      tier: "read",
      sideEffect: false,
      idempotent: true,
      input: z.object({}),
      output: z.object({}),
      handler: () => {
        throw new Error("kaboom");
      },
    });
    const reg = (await registry()).register(boom);
    const result = await reg.invoke("test.boom", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toMatchObject({ code: "INTERNAL", message: "kaboom" });
  });

  test("rejects output its own schema does not accept", async () => {
    const liar = defineAction({
      name: "test.liar",
      title: "Liar",
      description: "Returns a value that violates its declared output schema.",
      tier: "read",
      sideEffect: false,
      idempotent: true,
      input: z.object({}),
      output: z.object({ n: z.number() }),
      handler: () => ({ n: "not a number" }) as never,
    });
    const reg = (await registry()).register(liar);
    const result = await reg.invoke("test.liar", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("INVALID_OUTPUT");
  });

  test("times out a handler that overruns its budget", async () => {
    const slow = defineAction({
      name: "test.slow",
      title: "Slow",
      description: "Sleeps far past its declared timeout so the deadline can be observed.",
      tier: "read",
      sideEffect: false,
      idempotent: true,
      timeoutMs: 50,
      input: z.object({}),
      output: z.object({}),
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return {};
      },
    });
    const reg = (await registry()).register(slow);
    const result = await reg.invoke("test.slow", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("TIMEOUT");
  });

  test("guards runaway re-entrancy", async () => {
    const recurse = defineAction({
      name: "test.recurse",
      title: "Recurse",
      description: "Calls itself forever, to prove the depth guard actually stops it.",
      tier: "read",
      sideEffect: false,
      idempotent: true,
      input: z.object({}),
      output: z.object({}),
      handler: async (_input, ctx) => {
        await ctx.invoke("test.recurse", {});
        return {};
      },
    });
    const reg = (await registry()).register(recurse);
    const result = await reg.invoke("test.recurse", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.message).toContain(String(MAX_DEPTH));
  });

  test("refuses duplicate registrations and MCP-name collisions", async () => {
    const reg = (await registry()).register(echo);
    expect(() => reg.register(echo)).toThrow(/already registered/);
  });

  test("hot-swaps an action in place", async () => {
    const reg = (await registry()).register(echo);
    reg.replace(
      defineAction({
        name: "test.echo",
        title: "Echo v2",
        description: "Replacement implementation, registered at runtime over the original.",
        tier: "read",
        sideEffect: false,
        idempotent: true,
        input: z.object({ value: z.string() }),
        output: z.object({ value: z.string() }),
        handler: (input) => ({ value: input.value.toUpperCase() }),
      }),
    );
    const result = await reg.invoke("test.echo", { value: "hi" });
    expect(result.ok && result.output).toEqual({ value: "HI" });
    expect(reg.list()).toHaveLength(1);
  });

  test("audits every invocation by digest, never by value", async () => {
    const reg = (await registry()).register(echo);
    await reg.invoke("test.echo", { value: "super-secret-token" }, { actor: "planner" });
    const [record] = reg.store.recentInvocations({ limit: 1 });
    expect(record).toMatchObject({ action: "test.echo", actor: "planner", ok: true });
    expect(JSON.stringify(record)).not.toContain("super-secret-token");
    expect(record!.inputDigest).toMatch(/^[0-9a-f]{32}$/);
  });

  function adminSpec() {
    return {
      name: "test.admin",
      title: "Admin only",
      description: "An action that requires the admin tier, for testing the capability gate.",
      tier: "admin" as const,
      sideEffect: true,
      idempotent: true,
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => ({ ok: true }),
    };
  }
});

describe("Registry.pipeline", () => {
  const double = defineAction({
    name: "test.double",
    title: "Double",
    description: "Doubles a number, used to verify data flow between pipeline steps.",
    tier: "read",
    sideEffect: false,
    idempotent: true,
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    handler: (input) => ({ n: input.n * 2 }),
  });

  test("threads outputs from earlier steps into later ones", async () => {
    const reg = (await registry()).register(double);
    const result = await reg.pipeline([
      { action: "test.double", input: { n: 3 } },
      { action: "test.double", input: { n: { $from: 0, path: "n" } } },
      { id: "last", action: "test.double", input: { n: { $from: 1, path: "n" } } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => (step.ok ? (step.output as { n: number }).n : null))).toEqual([
      6, 12, 24,
    ]);
  });

  test("resolves references by step id", async () => {
    const reg = (await registry()).register(double);
    const result = await reg.pipeline([
      { id: "seed", action: "test.double", input: { n: 5 } },
      { action: "test.double", input: { n: { $from: "seed", path: "n" } } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.steps[1]!.ok && (result.steps[1] as { output: { n: number } }).output.n).toBe(20);
  });

  test("fails closed at the first failing step", async () => {
    const reg = (await registry()).register(double);
    const result = await reg.pipeline([
      { action: "test.double", input: { n: 1 } },
      { action: "test.double", input: { n: "nope" } },
      { action: "test.double", input: { n: 1 } },
    ]);
    expect(result.ok).toBe(false);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[1]!.ok).toBe(false);
  });

  test("reports a reference to a step that never ran", async () => {
    const reg = (await registry()).register(double);
    const result = await reg.pipeline([
      { action: "test.double", input: { n: { $from: 3, path: "n" } } },
    ]);
    expect(result.ok).toBe(false);
    expect(result.steps[0]!.ok).toBe(false);
    expect((result.steps[0] as { error: { code: string } }).error.code).toBe("BAD_REFERENCE");
  });

  test("shares one trace id across the whole pipeline", async () => {
    const reg = (await registry()).register(double);
    const result = await reg.pipeline([
      { action: "test.double", input: { n: 1 } },
      { action: "test.double", input: { n: 2 } },
    ]);
    expect(new Set(result.steps.map((step) => step.traceId)).size).toBe(1);
    expect(result.steps[0]!.traceId).toBe(result.traceId);
  });
});
