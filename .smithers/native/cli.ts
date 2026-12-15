#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { TIERS, type Tier } from "./kernel/action.ts";
import { ANCP_NAME, ANCP_VERSION, createControlPlane } from "./index.ts";

/**
 * One-shot CLI over the registry.
 *
 * Same validation, same tier checks, same audit trail as MCP and HTTP -- this
 * is a thin transport, not a back door. It exists so a human (or a shell-only
 * agent) can exercise any action without standing a server up.
 */

const USAGE = `${ANCP_NAME} ${ANCP_VERSION}

Usage:
  bun native/cli.ts <action> [json-input]     Invoke one action
  bun native/cli.ts --list [prefix]           List action names
  bun native/cli.ts --catalog [prefix]        Full catalog with JSON Schemas
  bun native/cli.ts --pipeline <file.json>    Run a pipeline from {"steps":[...]}

Options:
  --actor <id>    Identity recorded in the audit log (default: cli)
  --tier <t>      ${TIERS.join(" | ")} (default: admin)
  --root <path>   Sandbox root (default: repository containing .smithers/)
  --store <path>  Store path, or :memory: for an ephemeral plane

Examples:
  bun native/cli.ts meta.health
  bun native/cli.ts repo.search '{"pattern":"defineAction","maxResults":5}'
  bun native/cli.ts profile.upsert '{"id":"critic","skills":["review"],"tier":"read"}'
`;

type Parsed = {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

function parseArgv(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const { positionals, flags } = parseArgv(process.argv.slice(2));

if (flags.help || flags.h || (positionals.length === 0 && Object.keys(flags).length === 0)) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const tier = typeof flags.tier === "string" ? flags.tier : "admin";
if (!(TIERS as readonly string[]).includes(tier)) {
  fail(`Invalid --tier ${JSON.stringify(tier)}; expected one of ${TIERS.join(", ")}`);
}

const plane = await createControlPlane({
  root: typeof flags.root === "string" ? flags.root : undefined,
  storePath: typeof flags.store === "string" ? flags.store : undefined,
});

const callOptions = {
  actor: typeof flags.actor === "string" ? flags.actor : "cli",
  tier: tier as Tier,
};

try {
  if (flags.list !== undefined) {
    const prefix = typeof flags.list === "string" ? flags.list : positionals[0];
    for (const action of plane.registry.list({ prefix })) {
      process.stdout.write(
        `${action.name.padEnd(24)} ${action.tier.padEnd(6)} ${action.sideEffect ? "mutates" : "reads  "}  ${action.title}\n`,
      );
    }
    process.exit(0);
  }

  if (flags.catalog !== undefined) {
    const prefix = typeof flags.catalog === "string" ? flags.catalog : positionals[0];
    const result = await plane.registry.invoke(
      "meta.catalog",
      { prefix, includeOutputSchema: true },
      callOptions,
    );
    process.stdout.write(`${JSON.stringify(result.ok ? result.output : result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
  }

  if (typeof flags.pipeline === "string") {
    const raw = JSON.parse(readFileSync(flags.pipeline, "utf8")) as { steps?: unknown };
    if (!Array.isArray(raw.steps)) fail(`${flags.pipeline} must contain a "steps" array`);
    const result = await plane.registry.pipeline(raw.steps, callOptions);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
  }

  const action = positionals[0];
  if (!action) fail(USAGE);

  let input: unknown = {};
  if (positionals[1]) {
    try {
      input = JSON.parse(positionals[1]);
    } catch (cause) {
      fail(`Input must be valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  const result = await plane.registry.invoke(action, input, callOptions);
  process.stdout.write(`${JSON.stringify(result.ok ? result.output : result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 1);
} finally {
  plane.close();
}
