import { TIERS, type Tier } from "./kernel/action.ts";
import type { PipelineStep } from "./kernel/registry.ts";
import { type ControlPlane, ANCP_NAME, ANCP_VERSION, createControlPlane } from "./index.ts";

/**
 * HTTP/JSON surface over the same registry, for agents that speak HTTP rather
 * than MCP -- browser agents, other language runtimes, curl in a debug session.
 *
 * Trust model, stated plainly because getting this wrong is how control planes
 * become remote-code-execution surfaces:
 *
 *  - Default bind is 127.0.0.1. Binding anything else REQUIRES a token; the
 *    server refuses to start otherwise rather than quietly exposing itself.
 *  - `x-ancp-actor` / `x-ancp-tier` are honored, but only ever *downward*:
 *    the registry independently clamps to the plane's `maxTier`, so a header
 *    cannot escalate past the ceiling the process was started with.
 *  - Loopback with no token means "any local process may act as any agent".
 *    That is appropriate for a developer machine and nothing else. Set
 *    ANCP_TOKEN whenever that assumption does not hold.
 */

export type HttpOptions = {
  plane: ControlPlane;
  host?: string;
  port?: number;
  token?: string | null;
  defaultActor?: string;
  defaultTier?: Tier;
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function createHandler(options: HttpOptions): (request: Request) => Promise<Response> {
  const { plane } = options;
  const token = options.token ?? null;
  const defaultActor = options.defaultActor ?? "http";
  const defaultTier = options.defaultTier ?? "write";

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (token) {
      const provided = request.headers.get("authorization") ?? "";
      if (provided !== `Bearer ${token}`) {
        return json({ ok: false, error: { code: "FORBIDDEN", message: "Invalid bearer token" } }, 401);
      }
    }

    const actor = sanitizeActor(request.headers.get("x-ancp-actor")) ?? defaultActor;
    const tier = parseTier(request.headers.get("x-ancp-tier")) ?? defaultTier;

    if (request.method === "GET" && url.pathname === "/health") {
      const result = await plane.registry.invoke("meta.health", {}, { actor, tier });
      return json(result, result.ok ? 200 : 500);
    }

    if (request.method === "GET" && url.pathname === "/actions") {
      const result = await plane.registry.invoke(
        "meta.catalog",
        {
          tag: url.searchParams.get("tag") ?? undefined,
          prefix: url.searchParams.get("prefix") ?? undefined,
          includeOutputSchema: url.searchParams.get("outputSchema") === "true",
        },
        { actor, tier },
      );
      return json(result, result.ok ? 200 : 400);
    }

    if (request.method === "POST" && url.pathname === "/pipeline") {
      const body = await readJson(request);
      if ("error" in body) return json(body.error, 400);
      const steps = (body.value as { steps?: PipelineStep[] }).steps;
      if (!Array.isArray(steps)) {
        return json({ ok: false, error: { code: "INVALID_INPUT", message: "Body needs a `steps` array" } }, 400);
      }
      const result = await plane.registry.pipeline(steps, { actor, tier });
      return json(result, result.ok ? 200 : 400);
    }

    if (request.method === "POST" && url.pathname.startsWith("/actions/")) {
      const name = decodeURIComponent(url.pathname.slice("/actions/".length));
      const body = await readJson(request);
      if ("error" in body) return json(body.error, 400);
      const result = await plane.registry.invoke(name, body.value, { actor, tier });
      return json(result, result.ok ? 200 : statusFor(result.error.code));
    }

    return json(
      {
        ok: false,
        error: { code: "NOT_FOUND", message: `No route for ${request.method} ${url.pathname}` },
        routes: ["GET /health", "GET /actions", "POST /actions/:name", "POST /pipeline"],
      },
      404,
    );
  };
}

export async function serveHttp(options: HttpOptions): Promise<{ url: string; stop: () => void }> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7332;

  if (!LOOPBACK.has(host) && !options.token) {
    throw new Error(
      `Refusing to bind ${host} without a token. Set ANCP_TOKEN, or bind 127.0.0.1 for local-only access.`,
    );
  }

  const handler = createHandler(options);
  const server = Bun.serve({ hostname: host, port, fetch: handler });
  return {
    url: `http://${host}:${server.port}`,
    stop: () => void server.stop(true),
  };
}

function statusFor(code: string): number {
  switch (code) {
    case "UNKNOWN_ACTION":
    case "NOT_FOUND":
      return 404;
    case "INVALID_INPUT":
    case "BAD_REFERENCE":
      return 400;
    case "FORBIDDEN":
    case "PATH_ESCAPE":
      return 403;
    case "CONFLICT":
      return 409;
    case "LIMIT_EXCEEDED":
      return 413;
    case "TIMEOUT":
      return 504;
    default:
      return 500;
  }
}

async function readJson(
  request: Request,
): Promise<{ value: unknown } | { error: { ok: false; error: { code: string; message: string } } }> {
  const text = await request.text();
  if (text.trim().length === 0) return { value: {} };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: { ok: false, error: { code: "INVALID_INPUT", message: "Body is not valid JSON" } } };
  }
}

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function sanitizeActor(value: string | null): string | null {
  if (!value) return null;
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) ? value : null;
}

function parseTier(value: string | null): Tier | null {
  return value && (TIERS as readonly string[]).includes(value) ? (value as Tier) : null;
}

if (import.meta.main) {
  const plane = await createControlPlane();
  const { url } = await serveHttp({
    plane,
    host: process.env.ANCP_HOST ?? "127.0.0.1",
    port: Number(process.env.ANCP_PORT ?? "7332"),
    token: process.env.ANCP_TOKEN ?? null,
    defaultActor: process.env.ANCP_ACTOR ?? "http",
    defaultTier: (process.env.ANCP_TIER as Tier | undefined) ?? "write",
  });
  console.log(`${ANCP_NAME} ${ANCP_VERSION} listening on ${url} (root ${plane.root})`);
}
