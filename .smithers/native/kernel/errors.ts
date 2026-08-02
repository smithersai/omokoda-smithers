/**
 * Structured errors for the Agent-Native Control Plane.
 *
 * Every failure an agent can hit carries a stable machine-readable `code`, a
 * human-readable `message`, and optional `details`. Agents plan against codes;
 * humans read messages. Never throw bare `Error` across an action boundary --
 * `Registry.invoke` normalizes anything that escapes into `INTERNAL`, which is
 * the code that means "we did not model this failure yet".
 */

export const ANCP_ERROR_CODES = [
  /** No action is registered under the requested name. */
  "UNKNOWN_ACTION",
  /** Input failed the action's declared schema. `details.issues` has the paths. */
  "INVALID_INPUT",
  /** Handler returned something its own output schema rejects -- an action bug. */
  "INVALID_OUTPUT",
  /** Caller's tier is below the action's required tier. */
  "FORBIDDEN",
  /** A path argument resolved outside the sandbox root. */
  "PATH_ESCAPE",
  /** Referenced entity (profile, message, file, ...) does not exist. */
  "NOT_FOUND",
  /** Entity already exists and the action refuses to clobber it. */
  "CONFLICT",
  /** Result would exceed a declared byte/row budget. */
  "LIMIT_EXCEEDED",
  /** Handler exceeded its wall-clock budget. */
  "TIMEOUT",
  /** A delegated subprocess (git, smithers CLI) failed or is unavailable. */
  "DELEGATE_FAILED",
  /** A pipeline step referenced a prior step that did not produce that value. */
  "BAD_REFERENCE",
  /** Unmodeled failure. */
  "INTERNAL",
] as const;

export type AncpErrorCode = (typeof ANCP_ERROR_CODES)[number];

export type AncpErrorJson = {
  code: AncpErrorCode;
  message: string;
  details?: unknown;
};

export class AncpError extends Error {
  readonly code: AncpErrorCode;
  readonly details?: unknown;

  constructor(code: AncpErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AncpError";
    this.code = code;
    this.details = details;
  }

  toJSON(): AncpErrorJson {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export function isAncpError(value: unknown): value is AncpError {
  return value instanceof AncpError;
}

/**
 * Normalize anything thrown into an AncpError. Unknown throws become
 * INTERNAL so the envelope shape is identical whether a failure was modeled
 * or not -- agents never have to branch on "did this even fail properly".
 */
export function toAncpError(value: unknown): AncpError {
  if (isAncpError(value)) return value;
  if (value instanceof Error) {
    const err = new AncpError("INTERNAL", value.message, { name: value.name });
    err.stack = value.stack;
    return err;
  }
  return new AncpError("INTERNAL", String(value));
}
