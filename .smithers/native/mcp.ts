import type { Tier } from "./kernel/action.ts";
import type { ControlPlane } from "./index.ts";
import { ANCP_NAME, ANCP_VERSION, createControlPlane } from "./index.ts";

/**
 * MCP server over stdio -- the hot-swap surface.
 *
 * Written against the wire protocol directly rather than an SDK: the whole
 * server is one file with no dependencies, so it starts in milliseconds and
 * cannot break because a transitive dependency moved. An MCP server that is
 * slow or fragile to start is one agents stop using.
 *
 * Transport framing is newline-delimited JSON, per the stdio spec. Nothing but
 * protocol frames may reach stdout -- diagnostics go to stderr, always.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL = "2025-06-18";
/** Structured tool results and outputSchema arrived in 2025-06-18. */
const STRUCTURED_FROM = "2025-06-18";

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export const JSON_RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type McpServerOptions = {
  plane: ControlPlane;
  /** Identity every call from this MCP client is attributed to in the audit log. */
  actor?: string;
  /** Ceiling for calls arriving over this transport. Still capped by the plane's own maxTier. */
  tier?: Tier;
};

export class McpServer {
  private readonly plane: ControlPlane;
  private readonly actor: string;
  private readonly tier: Tier;
  private protocolVersion: string = DEFAULT_PROTOCOL;
  private initialized = false;

  constructor(options: McpServerOptions) {
    this.plane = options.plane;
    this.actor = options.actor ?? "mcp";
    this.tier = options.tier ?? "write";
  }

  /** Handle one frame. Returns null for notifications, which take no response. */
  async handle(raw: string): Promise<JsonRpcResponse | null> {
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      return this.error(null, JSON_RPC.PARSE_ERROR, "Invalid JSON");
    }
    if (message === null || typeof message !== "object" || typeof message.method !== "string") {
      return this.error(null, JSON_RPC.INVALID_REQUEST, "Not a JSON-RPC request");
    }

    const id = message.id ?? null;
    const isNotification = message.id === undefined;

    try {
      switch (message.method) {
        case "initialize":
          return this.ok(id, this.initialize(message.params ?? {}));
        case "notifications/initialized":
          this.initialized = true;
          return null;
        case "ping":
          return isNotification ? null : this.ok(id, {});
        case "tools/list":
          return this.ok(id, this.listTools());
        case "tools/call":
          return this.ok(id, await this.callTool(message.params ?? {}));
        default:
          if (isNotification) return null; // Unknown notifications are ignorable by spec.
          return this.error(id, JSON_RPC.METHOD_NOT_FOUND, `Unknown method: ${message.method}`);
      }
    } catch (cause) {
      return this.error(
        id,
        JSON_RPC.INTERNAL_ERROR,
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  }

  private initialize(params: Record<string, unknown>): unknown {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : null;
    this.protocolVersion =
      requested && (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested)
        ? requested
        : DEFAULT_PROTOCOL;
    return {
      protocolVersion: this.protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: ANCP_NAME, version: ANCP_VERSION },
      instructions:
        "Agent-native control plane for this repository. Call meta_catalog first for the full typed action list, " +
        "meta_pipeline to chain several actions in one round trip, and profile_upsert to establish an agent identity " +
        "before using memory_* or a2a_*. Run and workflow control lives in the Smithers MCP server, not here.",
    };
  }

  private supportsStructured(): boolean {
    return this.protocolVersion >= STRUCTURED_FROM;
  }

  private listTools(): unknown {
    const structured = this.supportsStructured();
    return {
      tools: this.plane.registry.list().map((action) => ({
        name: action.mcpName,
        title: action.title,
        description: action.description,
        inputSchema: action.inputJsonSchema,
        ...(structured ? { outputSchema: action.outputJsonSchema } : {}),
        annotations: {
          title: action.title,
          readOnlyHint: !action.sideEffect,
          idempotentHint: action.idempotent,
          // Nothing here deletes repository content; the destructive actions
          // are confined to control-plane state the plane itself owns.
          destructiveHint: false,
          openWorldHint: action.tags.includes("delegation"),
        },
      })),
    };
  }

  private async callTool(params: Record<string, unknown>): Promise<unknown> {
    const name = typeof params.name === "string" ? params.name : "";
    if (name.length === 0) {
      return this.toolError("tools/call requires a string `name`");
    }
    const args = (params.arguments ?? {}) as unknown;

    const result = await this.plane.registry.invoke(name, args, {
      actor: this.actor,
      tier: this.tier,
    });

    if (!result.ok) {
      // Protocol-level errors are for malformed requests; a tool that ran and
      // failed reports through the result so the model can read and react to it.
      return this.toolError(
        `${result.error.code}: ${result.error.message}`,
        result.error,
      );
    }

    const text = JSON.stringify(result.output, null, 2);
    return {
      content: [{ type: "text", text }],
      ...(this.supportsStructured() ? { structuredContent: asStructured(result.output) } : {}),
      isError: false,
    };
  }

  private toolError(message: string, details?: unknown): unknown {
    return {
      content: [{ type: "text", text: message }],
      ...(details !== undefined && this.supportsStructured()
        ? { structuredContent: { error: details } }
        : {}),
      isError: true,
    };
  }

  private ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
    return { jsonrpc: "2.0", id, result };
  }

  private error(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
    return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
  }

  get isInitialized(): boolean {
    return this.initialized;
  }
}

/**
 * `structuredContent` must be a JSON object. Actions that return arrays or
 * scalars get wrapped rather than dropped, so nothing is silently lost.
 */
function asStructured(output: unknown): Record<string, unknown> {
  if (output !== null && typeof output === "object" && !Array.isArray(output)) {
    return output as Record<string, unknown>;
  }
  return { value: output };
}

export async function serveStdio(server: McpServer): Promise<void> {
  let buffer = "";
  const write = (response: JsonRpcResponse) => {
    process.stdout.write(`${JSON.stringify(response)}\n`);
  };

  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.length === 0) continue;
      const response = await server.handle(line);
      if (response) write(response);
    }
  }
}

if (import.meta.main) {
  const plane = await createControlPlane();
  const server = new McpServer({
    plane,
    actor: process.env.ANCP_ACTOR ?? "mcp",
    tier: (process.env.ANCP_TIER as Tier | undefined) ?? "write",
  });
  process.stderr.write(
    `[ancp] mcp stdio ready — root=${plane.root} actions=${plane.registry.list().length}\n`,
  );
  await serveStdio(server);
  plane.close();
}
