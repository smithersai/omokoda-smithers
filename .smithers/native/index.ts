import { join } from "node:path";
import { a2aActions } from "./actions/a2a.ts";
import { gitActions } from "./actions/git.ts";
import { createMetaActions } from "./actions/meta.ts";
import { memoryActions } from "./actions/memory.ts";
import { profileActions } from "./actions/profile.ts";
import { repoActions } from "./actions/repo.ts";
import { smithersActions } from "./actions/smithers.ts";
import type { Tier } from "./kernel/action.ts";
import { findRepoRoot, stateDir } from "./kernel/paths.ts";
import { Registry } from "./kernel/registry.ts";
import { AncpStore } from "./store/db.ts";

export { AncpError, type AncpErrorCode } from "./kernel/errors.ts";
export { type Action, type ActionContext, type Tier, defineAction } from "./kernel/action.ts";
export { Registry, type ActionResult, type PipelineStep } from "./kernel/registry.ts";
export { AncpStore } from "./store/db.ts";
export { findRepoRoot, resolveInside } from "./kernel/paths.ts";

export const ANCP_VERSION = "0.1.0";
export const ANCP_NAME = "omokoda-agent-native-control-plane";

export type CreateControlPlaneOptions = {
  /** Sandbox root. Defaults to the repository that owns this .smithers pack. */
  root?: string;
  /** Store location. `:memory:` for ephemeral planes (tests, probes). */
  storePath?: string;
  /** Ceiling on any caller's tier, regardless of what they request. */
  maxTier?: Tier;
  now?: () => number;
};

export type ControlPlane = {
  registry: Registry;
  store: AncpStore;
  root: string;
  close: () => void;
};

/**
 * Assemble the control plane.
 *
 * Every transport -- MCP stdio, HTTP, CLI, in-process -- builds the same object
 * and calls the same `Registry.invoke`. There is intentionally no second path
 * to an action: validation, tier checks, timeouts, and audit live in one place
 * so no surface can be the lax one.
 */
export async function createControlPlane(
  options: CreateControlPlaneOptions = {},
): Promise<ControlPlane> {
  const root = options.root ?? findRepoRoot();
  const storePath = options.storePath ?? join(stateDir(root), "ancp.sqlite");
  const store = await AncpStore.open(storePath);

  const registry = new Registry({
    root,
    store,
    maxTier: options.maxTier ?? "admin",
    now: options.now,
  });

  registry.register(
    ...createMetaActions(() => registry),
    ...profileActions,
    ...memoryActions,
    ...a2aActions,
    ...repoActions,
    ...gitActions,
    ...smithersActions,
  );

  return {
    registry,
    store,
    root,
    close: () => store.close(),
  };
}
