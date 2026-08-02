import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ControlPlane, createControlPlane } from "../index.ts";
import type { Tier } from "../kernel/action.ts";

let plane: ControlPlane;

beforeEach(async () => {
  plane = await createControlPlane({ storePath: ":memory:" });
});

async function call(
  action: string,
  input: unknown = {},
  options: { actor?: string; tier?: Tier } = {},
): Promise<unknown> {
  const result = await plane.registry.invoke(action, input, {
    actor: options.actor ?? "tester",
    tier: options.tier ?? "admin",
  });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.output;
}

async function expectFailure(
  action: string,
  input: unknown,
  options: { actor?: string; tier?: Tier } = {},
): Promise<{ code: string; message: string }> {
  const result = await plane.registry.invoke(action, input, {
    actor: options.actor ?? "tester",
    tier: options.tier ?? "admin",
  });
  if (result.ok) throw new Error(`Expected ${action} to fail, but it succeeded`);
  return result.error;
}

describe("profiles", () => {
  test("upsert creates then updates in place, preserving createdAt", async () => {
    const first = (await call("profile.upsert", {
      id: "planner",
      display: "Planner",
      goals: ["ship the thing"],
      skills: ["plan"],
      tier: "write",
    })) as { profile: { createdAt: number; namespace: string }; created: boolean };
    expect(first.created).toBe(true);
    expect(first.profile.namespace).toBe("agent/planner");

    const second = (await call("profile.upsert", { id: "planner", goals: ["ship it better"] })) as {
      profile: { createdAt: number; goals: string[] };
      created: boolean;
    };
    expect(second.created).toBe(false);
    expect(second.profile.createdAt).toBe(first.profile.createdAt);
    expect(second.profile.goals).toEqual(["ship it better"]);
  });

  test("rejects ids that would not be safe namespace segments", async () => {
    const error = await expectFailure("profile.upsert", { id: "Not Valid" });
    expect(error.code).toBe("INVALID_INPUT");
  });

  test("list filters by advertised skill", async () => {
    await call("profile.upsert", { id: "planner", skills: ["plan"] });
    await call("profile.upsert", { id: "critic", skills: ["review", "plan"] });
    const filtered = (await call("profile.list", { skill: "review" })) as {
      profiles: Array<{ id: string }>;
      total: number;
    };
    expect(filtered.profiles.map((p) => p.id)).toEqual(["critic"]);
    expect(filtered.total).toBe(2);
  });

  test("get reports NOT_FOUND for an unknown id", async () => {
    expect((await expectFailure("profile.get", { id: "ghost" })).code).toBe("NOT_FOUND");
  });

  test("remove is idempotent", async () => {
    await call("profile.upsert", { id: "temp" });
    expect(await call("profile.remove", { id: "temp" })).toEqual({ removed: true });
    expect(await call("profile.remove", { id: "temp" })).toEqual({ removed: false });
  });
});

describe("memory isolation", () => {
  beforeEach(async () => {
    await call("profile.upsert", { id: "planner", tier: "write" });
    await call("profile.upsert", { id: "critic", tier: "write" });
  });

  test("writes land in the caller's own namespace by default", async () => {
    const put = (await call(
      "memory.put",
      { key: "plan", value: { steps: 3 } },
      { actor: "planner", tier: "write" },
    )) as { record: { namespace: string } };
    expect(put.record.namespace).toBe("agent/planner");
  });

  test("a peer cannot read another agent's namespace", async () => {
    await call("memory.put", { key: "plan", value: 1 }, { actor: "planner", tier: "write" });
    const error = await expectFailure(
      "memory.get",
      { key: "plan", namespace: "agent/planner" },
      { actor: "critic", tier: "write" },
    );
    expect(error.code).toBe("FORBIDDEN");
    expect(error.message).toContain("agent/critic");
  });

  test("admin may cross namespaces", async () => {
    await call("memory.put", { key: "plan", value: 7 }, { actor: "planner", tier: "write" });
    const got = (await call(
      "memory.get",
      { key: "plan", namespace: "agent/planner" },
      { actor: "critic", tier: "admin" },
    )) as { record: { value: number } };
    expect(got.record.value).toBe(7);
  });

  test("an agent owns namespaces nested under its own", async () => {
    const put = (await call(
      "memory.put",
      { key: "scratch", value: 1, namespace: "agent/planner/scratch" },
      { actor: "planner", tier: "write" },
    )) as { record: { namespace: string } };
    expect(put.record.namespace).toBe("agent/planner/scratch");

    const search = (await call("memory.search", {}, { actor: "planner", tier: "read" })) as {
      records: Array<{ namespace: string }>;
    };
    expect(search.records.map((r) => r.namespace).sort()).toEqual(["agent/planner/scratch"]);
  });

  test("an unregistered actor is confined, not unconstrained", async () => {
    const put = (await call(
      "memory.put",
      { key: "k", value: 1 },
      { actor: "stranger", tier: "write" },
    )) as { record: { namespace: string } };
    expect(put.record.namespace).toBe("agent/stranger");

    const error = await expectFailure(
      "memory.get",
      { key: "plan", namespace: "agent/planner" },
      { actor: "stranger", tier: "write" },
    );
    expect(error.code).toBe("FORBIDDEN");
  });
});

describe("memory lifecycle", () => {
  test("expired entries read as NOT_FOUND and are reclaimed by gc", async () => {
    await call("memory.put", { key: "vanishing", value: 1, ttlMs: 1 }, { actor: "planner", tier: "write" });
    await Bun.sleep(15);
    expect((await expectFailure("memory.get", { key: "vanishing" }, { actor: "planner" })).code).toBe(
      "NOT_FOUND",
    );
    expect(await call("memory.gc", {})).toEqual({ reclaimed: 1 });
  });

  test("search matches keys, values, and tags", async () => {
    await call("memory.put", { key: "alpha", value: "needle here", tags: ["x"] }, { actor: "a", tier: "write" });
    await call("memory.put", { key: "beta", value: "nothing", tags: ["y"] }, { actor: "a", tier: "write" });

    const byValue = (await call("memory.search", { query: "needle" }, { actor: "a" })) as {
      records: Array<{ key: string }>;
    };
    expect(byValue.records.map((r) => r.key)).toEqual(["alpha"]);

    const byTag = (await call("memory.search", { tag: "y" }, { actor: "a" })) as {
      records: Array<{ key: string }>;
    };
    expect(byTag.records.map((r) => r.key)).toEqual(["beta"]);
  });

  test("a LIKE wildcard in a query is matched literally", async () => {
    await call("memory.put", { key: "literal", value: "100%" }, { actor: "a", tier: "write" });
    await call("memory.put", { key: "other", value: "no percent" }, { actor: "a", tier: "write" });
    const found = (await call("memory.search", { query: "100%" }, { actor: "a" })) as {
      records: Array<{ key: string }>;
    };
    expect(found.records.map((r) => r.key)).toEqual(["literal"]);
  });

  test("forget is idempotent", async () => {
    await call("memory.put", { key: "k", value: 1 }, { actor: "a", tier: "write" });
    expect(await call("memory.forget", { key: "k" }, { actor: "a", tier: "write" })).toEqual({
      forgotten: true,
    });
    expect(await call("memory.forget", { key: "k" }, { actor: "a", tier: "write" })).toEqual({
      forgotten: false,
    });
  });
});

describe("agent-to-agent messaging", () => {
  beforeEach(async () => {
    await call("profile.upsert", { id: "planner", tier: "write" });
    await call("profile.upsert", { id: "critic", tier: "write" });
    await call("profile.upsert", { id: "builder", tier: "write" });
  });

  test("delivers, surfaces in the recipient's inbox, and acks once", async () => {
    const sent = (await call(
      "a2a.send",
      { to: "critic", kind: "review-request", body: { pr: 12 } },
      { actor: "planner", tier: "write" },
    )) as { threadId: string; delivered: Array<{ recipient: string; messageId: string }> };
    expect(sent.delivered).toHaveLength(1);

    const inbox = (await call("a2a.inbox", {}, { actor: "critic" })) as {
      messages: Array<{ id: string; sender: string; kind: string }>;
      pending: number;
    };
    expect(inbox.pending).toBe(1);
    expect(inbox.messages[0]).toMatchObject({ sender: "planner", kind: "review-request" });

    const acked = (await call(
      "a2a.ack",
      { ids: [inbox.messages[0]!.id] },
      { actor: "critic", tier: "write" },
    )) as { acked: string[]; skipped: string[] };
    expect(acked.acked).toHaveLength(1);
    expect(((await call("a2a.inbox", {}, { actor: "critic" })) as { pending: number }).pending).toBe(0);
  });

  test("one agent cannot ack another's mail", async () => {
    await call("a2a.send", { to: "critic", body: {} }, { actor: "planner", tier: "write" });
    const inbox = (await call("a2a.inbox", {}, { actor: "critic" })) as {
      messages: Array<{ id: string }>;
    };
    const result = (await call(
      "a2a.ack",
      { ids: [inbox.messages[0]!.id] },
      { actor: "builder", tier: "write" },
    )) as { acked: string[]; skipped: string[] };
    expect(result.acked).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(((await call("a2a.inbox", {}, { actor: "critic" })) as { pending: number }).pending).toBe(1);
  });

  test("broadcast fans out to every peer except the sender", async () => {
    const sent = (await call(
      "a2a.send",
      { to: "*", kind: "announce", body: "hello" },
      { actor: "planner", tier: "write" },
    )) as { delivered: Array<{ recipient: string }> };
    expect(sent.delivered.map((d) => d.recipient).sort()).toEqual(["builder", "critic"]);
  });

  test("sending to an unregistered agent fails instead of vanishing", async () => {
    const error = await expectFailure(
      "a2a.send",
      { to: "ghost", body: {} },
      { actor: "planner", tier: "write" },
    );
    expect(error.code).toBe("NOT_FOUND");
  });

  test("threads are visible only to their participants", async () => {
    const sent = (await call(
      "a2a.send",
      { to: "critic", body: "private" },
      { actor: "planner", tier: "write" },
    )) as { threadId: string };

    const outsider = (await call(
      "a2a.thread",
      { threadId: sent.threadId },
      { actor: "builder", tier: "read" },
    )) as { messages: unknown[]; redacted: number };
    expect(outsider.messages).toHaveLength(0);
    expect(outsider.redacted).toBe(1);

    const participant = (await call(
      "a2a.thread",
      { threadId: sent.threadId },
      { actor: "critic", tier: "read" },
    )) as { messages: unknown[] };
    expect(participant.messages).toHaveLength(1);

    // admin is the documented exception -- it sees the whole thread.
    const auditor = (await call(
      "a2a.thread",
      { threadId: sent.threadId },
      { actor: "builder", tier: "admin" },
    )) as { messages: unknown[]; redacted: number };
    expect(auditor.messages).toHaveLength(1);
    expect(auditor.redacted).toBe(0);
  });

  test("long-poll returns as soon as mail lands", async () => {
    const pending = call("a2a.inbox", { waitMs: 3_000 }, { actor: "critic" }) as Promise<{
      messages: unknown[];
      waited: boolean;
    }>;
    await Bun.sleep(60);
    await call("a2a.send", { to: "critic", body: "late" }, { actor: "planner", tier: "write" });
    const result = await pending;
    expect(result.waited).toBe(true);
    expect(result.messages).toHaveLength(1);
  });

  test("long-poll returns empty on timeout rather than hanging", async () => {
    const started = Date.now();
    const result = (await call("a2a.inbox", { waitMs: 150 }, { actor: "critic" })) as {
      messages: unknown[];
    };
    expect(result.messages).toHaveLength(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  test("peers reports skills and saturation for routing", async () => {
    await call("profile.upsert", { id: "critic", skills: ["review"], tier: "write" });
    await call("a2a.send", { to: "critic", body: {} }, { actor: "planner", tier: "write" });
    const peers = (await call("a2a.peers", {}, { actor: "planner" })) as {
      peers: Array<{ id: string; pending: number; isSelf: boolean; skills: string[] }>;
    };
    const critic = peers.peers.find((p) => p.id === "critic")!;
    expect(critic).toMatchObject({ pending: 1, isSelf: false, skills: ["review"] });
    expect(peers.peers.find((p) => p.id === "planner")!.isSelf).toBe(true);
  });
});

describe("repo surface", () => {
  test("reads a file and reports its size", async () => {
    const read = (await call("repo.read", { path: ".smithers/native/index.ts" })) as {
      content: string;
      binary: boolean;
      lines: number;
    };
    expect(read.binary).toBe(false);
    expect(read.content).toContain("createControlPlane");
    expect(read.lines).toBeGreaterThan(10);
  });

  test("reads a line range", async () => {
    const read = (await call("repo.read", {
      path: ".smithers/native/index.ts",
      startLine: 1,
      endLine: 3,
    })) as { content: string };
    expect(read.content.split("\n")).toHaveLength(3);
  });

  test("truncates on a character boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ancp-repo-"));
    mkdirSync(join(dir, ".smithers"), { recursive: true });
    // "é" is two UTF-8 bytes, so an odd byte cap lands mid-codepoint.
    writeFileSync(join(dir, "wide.txt"), "é".repeat(1000));
    const scoped = await createControlPlane({ root: dir, storePath: ":memory:" });
    try {
      const result = await scoped.registry.invoke(
        "repo.read",
        { path: "wide.txt", maxBytes: 1025 },
        { tier: "read" },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const { content, truncated } = result.output as { content: string; truncated: boolean };
      expect(truncated).toBe(true);
      expect(content).not.toContain("�");
      expect(content).toBe("é".repeat(512));
    } finally {
      scoped.close();
    }
  });

  test("refuses to read outside the sandbox", async () => {
    expect((await expectFailure("repo.read", { path: "../../etc/passwd" })).code).toBe("PATH_ESCAPE");
  });

  test("stat reports absence without throwing", async () => {
    expect(await call("repo.stat", { path: "definitely/not/here.txt" })).toMatchObject({
      exists: false,
      type: null,
    });
  });

  test("tree lists entries and honours the limit", async () => {
    const tree = (await call("repo.tree", { path: ".smithers/native", depth: 1, limit: 3 })) as {
      entries: unknown[];
      truncated: boolean;
    };
    expect(tree.entries.length).toBeLessThanOrEqual(3);
  });

  test("search finds a known symbol and rejects a bad regex", async () => {
    const found = (await call("repo.search", {
      pattern: "createControlPlane",
      pathPrefix: ".smithers/native",
      maxResults: 5,
    })) as { matches: Array<{ path: string }> };
    expect(found.matches.length).toBeGreaterThan(0);

    expect((await expectFailure("repo.search", { pattern: "([" })).code).toBe("INVALID_INPUT");
  });
});

describe("git surface", () => {
  test("status names the current branch", async () => {
    const status = (await call("git.status", {})) as { branch: string | null };
    expect(typeof status.branch).toBe("string");
  });

  test("log returns structured commits", async () => {
    const log = (await call("git.log", { limit: 2 })) as {
      commits: Array<{ sha: string; subject: string; date: string }>;
    };
    expect(log.commits.length).toBeGreaterThan(0);
    expect(log.commits[0]!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(log.commits[0]!.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("rejects a revision that would be read as a flag", async () => {
    expect((await expectFailure("git.show", { rev: "--upload-pack=touch /tmp/pwn" })).code).toBe(
      "INVALID_INPUT",
    );
  });

  test("rejects a shell metacharacter in a revision", async () => {
    expect((await expectFailure("git.log", { rev: "HEAD; touch /tmp/pwn" })).code).toBe(
      "INVALID_INPUT",
    );
  });

  test("diff requires from when to is given", async () => {
    expect((await expectFailure("git.diff", { to: "HEAD" })).code).toBe("INVALID_INPUT");
  });
});

describe("smithers delegation", () => {
  test("catalogs pack workflows from disk with their declared metadata", async () => {
    const result = (await call("smithers.workflows", { includeSystem: true })) as {
      workflows: Array<{ id: string; displayName: string | null; system: boolean; hasUi: boolean }>;
    };
    const forge = result.workflows.find((w) => w.id === "skillforge-forge");
    expect(forge?.displayName).toBe("SkillForge Forge");

    const addPack = result.workflows.find((w) => w.id === "add");
    expect(addPack?.system).toBe(true);
  });

  test("hides system workflows by default", async () => {
    const result = (await call("smithers.workflows", {})) as { workflows: Array<{ id: string }> };
    expect(result.workflows.find((w) => w.id === "add")).toBeUndefined();
  });

  test("pack census counts the pack without needing a running gateway", async () => {
    const pack = (await call("smithers.pack", {})) as {
      workflows: number;
      uiModules: number;
      configuredProviders: string[];
    };
    expect(pack.workflows).toBeGreaterThan(5);
    expect(pack.uiModules).toBeGreaterThan(0);
    expect(Array.isArray(pack.configuredProviders)).toBe(true);
  });
});

describe("meta surface", () => {
  test("catalog is filterable and reports the caller's tier", async () => {
    const all = (await call("meta.catalog", {})) as { actions: unknown[]; total: number };
    const memoryOnly = (await call("meta.catalog", { tag: "memory" })) as {
      actions: Array<{ name: string }>;
      callerTier: string;
    };
    expect(memoryOnly.actions.length).toBeLessThan(all.total);
    expect(memoryOnly.actions.every((a) => a.name.startsWith("memory."))).toBe(true);
    expect(memoryOnly.callerTier).toBe("admin");
  });

  test("catalog hides actions above the requested tier", async () => {
    const readable = (await call("meta.catalog", { tier: "read" })) as {
      actions: Array<{ tier: string }>;
    };
    expect(readable.actions.every((a) => a.tier === "read")).toBe(true);
  });

  test("meta.invoke grants no privilege the direct call would not have", async () => {
    const error = await expectFailure(
      "meta.invoke",
      { action: "memory.gc", input: {} },
      { actor: "planner", tier: "write" },
    );
    expect(error.code).toBe("FORBIDDEN");
  });

  test("meta.invoke refuses to invoke itself", async () => {
    expect((await expectFailure("meta.invoke", { action: "meta.invoke" })).code).toBe("INVALID_INPUT");
  });

  test("meta.pipeline chains a real multi-action workflow", async () => {
    const result = (await call(
      "meta.pipeline",
      {
        steps: [
          { id: "me", action: "profile.upsert", input: { id: "planner", tier: "write" } },
          {
            id: "remember",
            action: "memory.put",
            input: { key: "identity", value: { $from: "me", path: "profile.id" } },
          },
          { id: "recall", action: "memory.get", input: { key: "identity" } },
        ],
      },
      { actor: "planner", tier: "write" },
    )) as { ok: boolean; steps: Array<{ id: string; ok: boolean; output?: unknown }> };

    expect(result.ok).toBe(true);
    const recalled = result.steps.find((s) => s.id === "recall")!.output as {
      record: { value: string; namespace: string };
    };
    expect(recalled.record.value).toBe("planner");
    expect(recalled.record.namespace).toBe("agent/planner");
  });

  test("audit records failures with their error code", async () => {
    await expectFailure("memory.get", { key: "missing" }, { actor: "planner", tier: "write" });
    const audit = (await call("meta.audit", { failuresOnly: true, limit: 5 })) as {
      invocations: Array<{ action: string; errorCode: string | null }>;
    };
    expect(audit.invocations[0]).toMatchObject({ action: "memory.get", errorCode: "NOT_FOUND" });
  });

  test("health reflects live counts", async () => {
    await call("profile.upsert", { id: "planner" });
    await call("memory.put", { key: "k", value: 1 }, { actor: "planner", tier: "write" });
    const health = (await call("meta.health", {})) as { profiles: number; memoryEntries: number };
    expect(health).toMatchObject({ profiles: 1, memoryEntries: 1 });
  });
});
