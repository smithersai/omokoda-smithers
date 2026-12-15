# ADR-001: The control plane is TypeScript on Bun, and stays that way for now

**Status:** accepted · **Date:** 2026-08-02

## Context

The guiding brief for this repository calls for polyglot architecture by default:
pick the best language per component from a broad list — Rust and Zig for
performance-critical sandboxes, Go and Elixir for concurrent swarms, Julia and Mojo
for numerics, Haskell and Prolog for symbolic reasoning, Wasm for portable isolation.

That instruction is right in general and needs to be applied, not recited. Applying it
means asking what each candidate language would actually buy *this* component, in
*this* repository, today.

## Decision

The control plane is written in TypeScript targeting Bun, with zero runtime
dependencies beyond `zod` (already a dependency) and `bun:sqlite` (built in).

## Why

**The host runtime is fixed.** This is a Smithers pack. Workflows are `.tsx` rendered by
a React reconciler; `bunfig.toml` preloads an MDX plugin; `package.json` pins
`engines.bun >= 1.3`. A control plane in another language could not be imported by a
workflow — it could only be shelled out to. In-process composability is the single most
valuable property this layer has, and it is only available in TypeScript here.

**Startup latency dominates.** An MCP stdio server is spawned per client session and
must be listing tools in milliseconds. The plane has no runtime dependencies and starts
in ~50ms. A Rust core would be faster in steady state and slower to *build*, on a
workload with no steady state — the process handles a handful of calls and exits.

**There is no hot loop.** Profile through the actual work: SQLite point lookups, file
reads, `git` subprocesses, JSON serialisation. Every one of those is I/O-bound or
already native. A `memory.get` is a single indexed SQLite read; rewriting its ~20 lines
of surrounding logic in Zig moves a number that was never the bottleneck.

**Schema-derived contracts are the core feature.** `defineAction` derives JSON Schema
from Zod, which is what makes the plane self-describing over MCP. Reproducing that in a
language without a mature runtime-schema story means either hand-writing every JSON
Schema — which drifts from the validator on the first change — or building a derivation
layer that already exists here for free.

## What was actually considered, and what would change the decision

| Candidate | Genuine strength | Why not here | What would flip it |
| --- | --- | --- | --- |
| **Rust / Zig** | Memory-safe sandboxing, predictable latency | No hot loop; the sandbox boundary is the OS process and the path resolver, not the language | An in-plane execution sandbox running untrusted agent code — then a Rust supervisor with seccomp is the right answer, and TS is not |
| **Go / Elixir** | Supervision trees, cheap concurrency, distribution | The mailbox is durable in SQLite and survives process death, which is stronger than an in-memory supervision tree; there is one process | A2A across machines with partition tolerance — an Elixir/OTP broker earns its keep the moment "which node owns this agent" is a real question |
| **Wasm** | Portable, capability-secure isolation | Nothing here executes third-party code | Third-party actions installed at runtime; Wasm becomes the isolation boundary and the plane becomes its host |
| **Python** | LLM/agent framework ecosystem | This plane calls no models — it exposes capability. Model orchestration is Smithers' job and Smithers is TypeScript | — |
| **Haskell / Prolog** | Symbolic verification of policy | The policy is a three-value total order and a namespace prefix check; the proof obligation is 40 lines of tests | A real policy language (conditional, delegated, time-boxed grants) — then a solver-backed evaluator beats hand-rolled comparisons |
| **SQL** | *Chosen.* | Schema, indexes, and WAL concurrency are SQL, deliberately, not an ORM | — |

## Consequences

- The plane runs only under Bun. `store/db.ts` detects a non-Bun runtime and fails with
  an actionable message rather than a `MODULE_NOT_FOUND`.
- Adding a component in another language stays cheap: the registry is a transport-neutral
  contract, so a Rust or Go action can be introduced behind an action that speaks to it
  over stdio or HTTP without touching a single caller.
- This decision is scoped to the control plane. It says nothing about the agents that
  use it, which can be written in anything that speaks MCP or HTTP — which is the point
  of having a contract surface at all.

## The general principle

Polyglot is a tool for exploiting real differences between languages, not a quota to
fill. Every language added to a repository costs a toolchain, a CI lane, a test runner,
and a context switch for every future reader. That price is worth paying when a language
brings something the incumbent genuinely cannot do — and the table above records exactly
which future requirements would make it worth paying, so the next person can revisit
this with evidence instead of taste.
