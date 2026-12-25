import { spawn } from "node:child_process";
import { RevoxError } from "./safety.js";

export interface RunCommandOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStderrLine?: (line: string) => void;
}

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function runBinary(command: string, args: string[], options: RunCommandOptions = {}): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrRemainder = "";
    let settled = false;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const terminate = (): void => {
      if (!child.killed) {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) {
            child.kill("SIGKILL");
          }
        }, 1500).unref();
      }
    };

    const onAbort = (): void => {
      terminate();
      fail(new RevoxError("JOB_CANCELLED", `Command cancelled: ${command}`, "Retry the job when ready."));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = options.timeoutMs
      ? setTimeout(() => {
          terminate();
          fail(new RevoxError("COMMAND_TIMEOUT", `Command timed out after ${options.timeoutMs} ms: ${command}`, "Retry with a smaller range or higher timeout."));
        }, options.timeoutMs)
      : undefined;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (options.onStderrLine) {
        stderrRemainder += chunk.toString("utf8");
        const lines = stderrRemainder.split(/\r?\n|\r/);
        stderrRemainder = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            options.onStderrLine(line);
          }
        }
      }
    });

    child.on("error", (err) => {
      fail(
        new RevoxError(
          "BINARY_EXEC_FAILED",
          `Failed to start ${command}: ${err.message}`,
          `Ensure ${command} is installed and available on PATH or configured in RevoxConfig.`
        )
      );
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (options.onStderrLine && stderrRemainder.trim()) {
        options.onStderrLine(stderrRemainder);
      }
      const exitCode = code ?? 1;
      if (exitCode !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-8).join("\n");
        reject(
          new RevoxError(
            "COMMAND_FAILED",
            `${command} exited with code ${exitCode}${tail ? `: ${tail}` : ""}`,
            "Inspect the media streams or settings and retry."
          )
        );
        return;
      }
      resolve({ stdout, stderr, exitCode });
    });
  });
}
