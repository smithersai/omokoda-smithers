# Agent-Native Control Plane (ANCP)

A capability plane for this repository that is addressed by **agent identity**, not by
human session. Every capability is a typed, discoverable, invocable, chainable action,
reachable over MCP, HTTP, or a CLI — all three funnelling through one registry so there
is exactly one place where validation, capability checks, timeouts, and audit happen.

```
                 ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
                 │  MCP stdio   │  │  HTTP / JSON │  │     CLI      │
                 └───────┬──────┘  └───────┬──────┘  └──────┬───────┘
                         └────────────┬────┴────────────────┘
                              Registry.invoke
                    validate → tier gate → timeout → audit
                                      │
   ┌────────┬──────────┬──────────┬───┴─────┬──────────┬────────────┐
  meta.*  profile.*  memory.*    a2a.*    repo.*     git.*     smithers.*
                                      │
                              SQLite (WAL) — profiles, memory, mailbox, audit
```

## Why this exists

Smithers already owns runs: it ships an MCP server with ~96 tools for starting,
inspecting, approving, replaying, and scheduling workflow runs. **None of that is
reimplemented here** — a second source of truth for run state would just be the wrong
one. ANCP owns the three things Smithers has no concept of:

| Gap | What ANCP adds |
| --- | --- |
| Agent identity that outlives a run | `profile.*` — goals, preferences, skills, tier, owned namespace |
| Peer coordination | `a2a.*` — durable mailbox, at-least-once with explicit ack, broadcast |
| The repo as a tool surface outside a run | `repo.*`, `git.*` — sandboxed, byte-capped, read-only |

Plus the reflective layer that makes the whole thing self-describing (`meta.catalog`)
and chainable in one round trip (`meta.pipeline`).

## Quick start

```bash
cd .smithers
bun install

bun run ancp meta.health                       # is the plane live, and pointed where?
bun run ancp --list                            # every action, one line each
bun run ancp --catalog memory.                 # full JSON Schema for a namespace
bun run ancp repo.search '{"pattern":"defineAction","maxResults":5}'
bun run test:native                            # 101 tests
```

A first multi-agent exchange, in one call:

```bash
bun run ancp meta.pipeline '{"steps":[
  {"id":"planner","action":"profile.upsert","input":{"id":"planner","skills":["plan"],"tier":"write"}},
  {"id":"critic","action":"profile.upsert","input":{"id":"critic","skills":["review"],"tier":"write"}},
  {"action":"a2a.send","input":{"to":"critic","kind":"review-request","body":{"pr":12}}}
]}' --actor planner --tier write
```

## Registering as an MCP server

```jsonc
// .mcp.json
{
  "mcpServers": {
    "ancp": {
      "command": "bun",
      "args": ["./.smithers/native/mcp.ts"],
      "env": { "ANCP_ACTOR": "claude", "ANCP_TIER": "write" }
    }
  }
}
```

The server speaks newline-delimited JSON-RPC 2.0 over stdio and negotiates
`2025-06-18`, `2025-03-26`, or `2024-11-05`. `outputSchema` and `structuredContent`
are emitted only on versions that define them. Dotted action names are transported
as `memory_put`; both forms are accepted on `tools/call`.

Start with `meta_catalog` — it returns the entire typed contract, so an agent that has
never seen this plane learns what it can do at runtime rather than from training data.

## Capability tiers

`read` < `write` < `admin`. A caller carries one; an action requires one.

The plane itself has a ceiling (`maxTier`, default `admin`) and a caller is clamped to
it, so a transport header can never escalate past what the process was started with.
`meta.invoke` and `meta.pipeline` re-enter through the same gate — indirection grants
no privilege.

## Memory isolation

Each agent owns `agent/<id>` and everything nested beneath it. Reaching into a
sibling's namespace requires `admin`. An **unregistered** actor is confined to
`agent/<actor>` rather than granted global access — forgetting to register a profile
constrains you, it does not free you.

```bash
bun run ancp memory.put '{"key":"plan","value":{"steps":3}}' --actor planner --tier write
bun run ancp memory.search '{"query":"plan"}' --actor planner --tier read
```

## A2A messaging

Delivery is at-least-once with an explicit ack, so a message survives the crash of the
agent that was supposed to handle it. One agent cannot ack another's mail, and a
non-admin reading a thread sees only the messages it sent or received.

`to: "*"` fans out at send time into one row per recipient. The alternative — a single
row each reader marks separately — makes "has everyone processed this?" unanswerable.

`a2a.inbox` supports long-polling via `waitMs`, which returns the instant mail lands
instead of burning tokens on a poll loop.

## HTTP surface

```bash
ANCP_TOKEN=... bun run ancp:http     # default 127.0.0.1:7332
```

| Route | Purpose |
| --- | --- |
| `GET /health` | liveness + counts |
| `GET /actions` | catalog (`?tag=`, `?prefix=`, `?outputSchema=true`) |
| `POST /actions/:name` | invoke, JSON body is the input |
| `POST /pipeline` | `{"steps":[...]}` |

Trust model, stated plainly:

- Default bind is loopback. Binding anything else **requires** `ANCP_TOKEN`; the server
  refuses to start otherwise rather than quietly exposing itself.
- `x-ancp-actor` / `x-ancp-tier` are honoured but clamped by the registry, and a
  malformed actor header is ignored rather than trusted.
- Loopback with no token means "any local process may act as any agent". That is fine
  on a developer machine and nowhere else.

## Safety properties, and where they are tested

| Property | Enforced in | Test |
| --- | --- | --- |
| No path escapes the repo root, including via symlink | `kernel/paths.ts` | `kernel.test.ts` → *path sandbox* |
| No shell is ever spawned; caller values cannot become flags | `kernel/exec.ts`, `actions/git.ts` | `actions.test.ts` → *git surface* |
| Cross-agent memory reads are refused below `admin` | `actions/memory.ts` | `actions.test.ts` → *memory isolation* |
| A caller cannot exceed the plane's tier ceiling | `kernel/registry.ts` | `kernel.test.ts`, `transports.test.ts` |
| Audit records call shape, never payloads | `kernel/registry.ts` | `kernel.test.ts` → *audits by digest* |
| Handlers cannot hang the plane | `kernel/registry.ts` | `kernel.test.ts` → *times out* |
| Re-entrant invocation cannot run away | `kernel/registry.ts` | `kernel.test.ts` → *depth guard* |

Every action is read-only with respect to the repository. There is no `repo.write`,
no `git.commit`, no `git.checkout` — mutating a working tree from a stateless tool
call, outside a durable run, is how agents lose work. Writes belong in a Smithers run,
where they are durable, reviewable, and revertible.

## Layout

```
native/
  index.ts              assembly — the only place actions get registered
  kernel/
    action.ts           defineAction, tiers, MCP name mapping, JSON Schema derivation
    registry.ts         invoke + pipeline: validation, tier gate, timeout, audit
    refs.ts             {"$from":n,"path":"a.b[0]"} cross-step references
    paths.ts            repo-root discovery + symlink-safe sandbox
    exec.ts             argv-only subprocess execution
    errors.ts           the closed set of error codes agents plan against
  store/db.ts           SQLite: profiles, memory, mailbox, audit (+ migrations)
  actions/              meta, profile, memory, a2a, repo, git, smithers
  mcp.ts  http.ts  cli.ts    transports
  tests/                101 tests
  docs/ADR-001-language-choice.md
```

State lives at `.smithers/native/state/ancp.sqlite`, already covered by
`.smithers/.gitignore`. Pass `--store :memory:` for an ephemeral plane.

## Extending it

```ts
import { defineAction } from "./kernel/action.ts";
import { z } from "zod/v4";

export const myAction = defineAction({
  name: "domain.verb",              // dotted lowercase; becomes domain_verb over MCP
  title: "Short human label",
  description: "What it does, when to reach for it, and what it refuses. >= 20 chars.",
  tier: "read", sideEffect: false, idempotent: true,
  input: z.object({ /* ... */ }),
  output: z.object({ /* ... */ }),
  handler: (input, ctx) => ({ /* ... */ }),
});
```

Register it in `index.ts`, or `registry.replace(action)` to hot-swap one at runtime
without restarting the plane. The description is not documentation — it is the entire
basis on which an agent decides whether to call your action, which is why
`defineAction` rejects thin ones.
