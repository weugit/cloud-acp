import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export interface RunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  shell?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface RunCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * Cross-platform async subprocess runner (Windows + Linux/macOS).
 * Never blocks the Node.js event loop and supports line streaming + AbortSignal.
 */
export function runCommand(
  command: string,
  args: string[],
  options: RunCommandOptions = {}
): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: options.shell ?? false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let outBuf = "";
    let errBuf = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const killChild = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, 3000).unref();
      } catch {
        // ignore
      }
    };

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, options.timeoutMs)
        : null;

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      stdout += text;
      if (options.onStdoutLine) {
        outBuf += text;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? "";
        for (const line of lines) options.onStdoutLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      stderr += text;
      if (options.onStderrLine) {
        errBuf += text;
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() ?? "";
        for (const line of lines) options.onStderrLine(line);
      }
    });

    // Some CLIs exit before consuming input. Their exit result carries the error.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin);

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const outTail = stdoutDecoder.end();
      const errTail = stderrDecoder.end();
      stdout += outTail;
      stderr += errTail;
      outBuf += outTail;
      errBuf += errTail;
      if (outBuf && options.onStdoutLine) options.onStdoutLine(outBuf);
      if (errBuf && options.onStderrLine) options.onStderrLine(errBuf);
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
  });
}

export async function isBinaryAvailable(binary: string): Promise<boolean> {
  try {
    const windows = process.platform === "win32";
    if (windows && /\.(cmd|bat)$/i.test(binary)) return false;
    if (windows ? /[\\/]/.test(binary) : binary.includes("/")) {
      await access(binary, constants.X_OK);
      return (await stat(binary)).isFile();
    }
    const checkCmd = windows ? "where.exe" : "which";
    const name = windows && !/\.(exe|com)$/i.test(binary) ? `${binary}.exe` : binary;
    const res = await runCommand(checkCmd, [name], { timeoutMs: 3000 });
    return res.code === 0;
  } catch {
    return false;
  }
}
