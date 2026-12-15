import { spawn } from "node:child_process";
import { AncpError } from "./errors.ts";

export type ExecResult = {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export type ExecOptions = {
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
};

/**
 * Run a subprocess with an explicit argv -- never a shell string.
 *
 * Every delegated capability (git, the smithers CLI) goes through here, so
 * there is exactly one place where argument injection could happen, and it
 * cannot: no shell is involved, so quoting, `;`, backticks and `$()` are inert
 * bytes in an argv slot. Callers are still responsible for making sure a
 * caller-supplied value cannot land in a *flag* position -- see `assertNotFlag`.
 */
export async function exec(
  command: string,
  args: readonly string[],
  options: ExecOptions,
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? 1_000_000;

  return new Promise<ExecResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...options.env },
      });
    } catch (cause) {
      reject(
        new AncpError("DELEGATE_FAILED", `Could not spawn ${command}`, {
          cause: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() =>
        reject(new AncpError("TIMEOUT", `${command} exceeded ${timeoutMs}ms`, { args })),
      );
    }, timeoutMs);

    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(new AncpError("TIMEOUT", `${command} was aborted`, { args })));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes >= maxBytes) {
        truncated = true;
        return;
      }
      outBytes += chunk.length;
      out.push(chunk);
      if (outBytes > maxBytes) truncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes >= 64_000) return;
      errBytes += chunk.length;
      err.push(chunk);
    });

    child.on("error", (cause) => {
      finish(() =>
        reject(
          new AncpError("DELEGATE_FAILED", `${command} is unavailable: ${cause.message}`, {
            command,
          }),
        ),
      );
    });

    child.on("close", (code) => {
      finish(() =>
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(out).subarray(0, maxBytes).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8").slice(0, 8_000),
          truncated,
        }),
      );
    });
  });
}

/**
 * Reject values that would be read as an option by the delegated tool.
 * A caller-supplied `--upload-pack=...` in a rev position is a real
 * command-execution primitive in git; argv safety alone does not stop it.
 */
export function assertNotFlag(value: string, label: string): string {
  if (value.startsWith("-")) {
    throw new AncpError("INVALID_INPUT", `${label} must not start with "-": ${JSON.stringify(value)}`);
  }
  return value;
}
