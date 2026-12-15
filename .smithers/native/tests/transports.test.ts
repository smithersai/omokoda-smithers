import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHandler } from "../http.ts";
import { type ControlPlane, createControlPlane } from "../index.ts";
import { JSON_RPC, McpServer } from "../mcp.ts";

let plane: ControlPlane;

beforeEach(async () => {
  plane = await createControlPlane({ storePath: ":memory:" });
});

afterEach(() => {
  plane.close();
});

describe("MCP stdio server", () => {
  async function send(server: McpServer, message: unknown): Promise<Record<string, unknown> | null> {
    const response = await server.handle(JSON.stringify(message));
    return response as Record<string, unknown> | null;
  }

  async function handshake(tier: "read" | "write" | "admin" = "write"): Promise<McpServer> {
    const server = new McpServer({ plane, actor: "mcp-test", tier });
    await send(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    await send(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    return server;
  }

  test("negotiates a protocol version it supports", async () => {
    const server = new McpServer({ plane });
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    }))!;
    expect((response.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");
  });

  test("falls back to its default for an unknown protocol version", async () => {
    const server = new McpServer({ plane });
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    }))!;
    expect((response.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
  });

  test("notifications produce no response", async () => {
    const server = new McpServer({ plane });
    expect(await send(server, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(server.isInitialized).toBe(true);
    expect(await send(server, { jsonrpc: "2.0", method: "notifications/unknown-future-thing" })).toBeNull();
  });

  test("lists every action as an MCP tool with correct annotations", async () => {
    const server = await handshake();
    const response = (await send(server, { jsonrpc: "2.0", id: 2, method: "tools/list" }))!;
    const tools = (response.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools).toHaveLength(plane.registry.list().length);

    const memoryPut = tools.find((tool) => tool.name === "memory_put")!;
    expect(memoryPut.inputSchema).toMatchObject({ type: "object" });
    expect(memoryPut.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });

    const repoRead = tools.find((tool) => tool.name === "repo_read")!;
    expect(repoRead.annotations).toMatchObject({ readOnlyHint: true });
  });

  test("omits outputSchema on protocol versions that predate it", async () => {
    const server = new McpServer({ plane });
    await send(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    const response = (await send(server, { jsonrpc: "2.0", id: 2, method: "tools/list" }))!;
    const tools = (response.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools[0]!.outputSchema).toBeUndefined();
  });

  test("calls a tool and returns both text and structured content", async () => {
    const server = await handshake();
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "meta_health", arguments: {} },
    }))!;
    const result = response.result as {
      isError: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: { ok: boolean };
    };
    expect(result.isError).toBe(false);
    expect(result.structuredContent.ok).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ ok: true });
  });

  test("accepts canonical dotted names as well as the transport form", async () => {
    const server = await handshake();
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "meta.health", arguments: {} },
    }))!;
    expect((response.result as { isError: boolean }).isError).toBe(false);
  });

  test("reports a failed tool through isError, not a protocol error", async () => {
    const server = await handshake("write");
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "memory_gc", arguments: {} },
    }))!;
    expect(response.error).toBeUndefined();
    const result = response.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("FORBIDDEN");
  });

  test("surfaces schema violations to the model as readable text", async () => {
    const server = await handshake();
    const response = (await send(server, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "repo_read", arguments: {} },
    }))!;
    const result = response.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("INVALID_INPUT");
  });

  test("rejects malformed JSON and unknown methods per JSON-RPC", async () => {
    const server = await handshake();
    const parseError = (await server.handle("{not json"))!;
    expect(parseError.error!.code).toBe(JSON_RPC.PARSE_ERROR);

    const unknown = (await send(server, { jsonrpc: "2.0", id: 7, method: "tools/teleport" }))!;
    expect((unknown.error as { code: number }).code).toBe(JSON_RPC.METHOD_NOT_FOUND);
  });

  test("responds to ping", async () => {
    const server = await handshake();
    const response = (await send(server, { jsonrpc: "2.0", id: 8, method: "ping" }))!;
    expect(response.result).toEqual({});
  });

  test("every response serializes to a single newline-free frame", async () => {
    const server = await handshake();
    const response = await server.handle(
      JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    );
    expect(JSON.stringify(response)).not.toContain("\n");
  });
});

describe("HTTP surface", () => {
  function handler(token: string | null = null) {
    return createHandler({ plane, token, defaultActor: "http-test", defaultTier: "write" });
  }

  test("GET /health reports the plane", async () => {
    const response = await handler()(new Request("http://x/health"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; output: { root: string } };
    expect(body.ok).toBe(true);
    expect(body.output.root).toBe(plane.root);
  });

  test("GET /actions returns the catalog and honours filters", async () => {
    const response = await handler()(new Request("http://x/actions?tag=memory"));
    const body = (await response.json()) as { output: { actions: Array<{ name: string }> } };
    expect(body.output.actions.every((a) => a.name.startsWith("memory."))).toBe(true);
  });

  test("POST /actions/:name invokes with a JSON body", async () => {
    const response = await handler()(
      new Request("http://x/actions/profile.upsert", {
        method: "POST",
        body: JSON.stringify({ id: "planner", skills: ["plan"] }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { output: { profile: { id: string } } };
    expect(body.output.profile.id).toBe("planner");
  });

  test("maps error codes onto HTTP statuses", async () => {
    const notFound = await handler()(
      new Request("http://x/actions/profile.get", {
        method: "POST",
        body: JSON.stringify({ id: "ghost" }),
      }),
    );
    expect(notFound.status).toBe(404);

    const forbidden = await handler()(
      new Request("http://x/actions/memory.gc", { method: "POST", body: "{}" }),
    );
    expect(forbidden.status).toBe(403);

    const escape = await handler()(
      new Request("http://x/actions/repo.read", {
        method: "POST",
        body: JSON.stringify({ path: "../../etc/passwd" }),
      }),
    );
    expect(escape.status).toBe(403);

    const unknown = await handler()(
      new Request("http://x/actions/nope.nope", { method: "POST", body: "{}" }),
    );
    expect(unknown.status).toBe(404);
  });

  test("rejects a body that is not JSON", async () => {
    const response = await handler()(
      new Request("http://x/actions/meta.health", { method: "POST", body: "{oops" }),
    );
    expect(response.status).toBe(400);
  });

  test("treats an empty body as an empty input", async () => {
    const response = await handler()(
      new Request("http://x/actions/meta.health", { method: "POST" }),
    );
    expect(response.status).toBe(200);
  });

  test("POST /pipeline chains steps", async () => {
    const response = await handler()(
      new Request("http://x/pipeline", {
        method: "POST",
        body: JSON.stringify({
          steps: [
            { id: "me", action: "profile.upsert", input: { id: "planner" } },
            {
              action: "memory.put",
              input: { key: "id", value: { $from: "me", path: "profile.id" } },
            },
          ],
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()) as { ok: boolean }).toMatchObject({ ok: true });
  });

  test("enforces the bearer token when one is configured", async () => {
    const guarded = handler("s3cret");
    expect((await guarded(new Request("http://x/health"))).status).toBe(401);
    expect(
      (
        await guarded(
          new Request("http://x/health", { headers: { authorization: "Bearer s3cret" } }),
        )
      ).status,
    ).toBe(200);
  });

  test("an actor header cannot escalate past the plane's ceiling", async () => {
    const capped = await createControlPlane({ storePath: ":memory:", maxTier: "read" });
    try {
      const response = await createHandler({ plane: capped, defaultTier: "read" })(
        new Request("http://x/actions/memory.gc", {
          method: "POST",
          body: "{}",
          headers: { "x-ancp-tier": "admin" },
        }),
      );
      expect(response.status).toBe(403);
    } finally {
      capped.close();
    }
  });

  test("ignores a malformed actor header rather than trusting it", async () => {
    await handler()(
      new Request("http://x/actions/meta.health", {
        method: "POST",
        body: "{}",
        headers: { "x-ancp-actor": "../../root" },
      }),
    );
    const [record] = plane.store.recentInvocations({ limit: 1 });
    expect(record!.actor).toBe("http-test");
  });

  test("unknown routes list what is available", async () => {
    const response = await handler()(new Request("http://x/nope"));
    expect(response.status).toBe(404);
    expect((await response.json()) as { routes: string[] }).toMatchObject({
      routes: expect.arrayContaining(["GET /health"]),
    });
  });
});
