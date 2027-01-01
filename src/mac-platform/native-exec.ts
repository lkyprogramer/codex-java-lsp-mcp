import { spawn } from "node:child_process";
import { ownerChildStdio } from "./owner-lock.js";

/** Settle only after close. The template provider can have Git children writing a private stage. */
export function executeMacNativeProcess(file: string, args: string[], { timeout = 5000, maxBuffer = 64 * 1024 } = {}): Promise<{ stdout: string; stderr: string }> {
  const group = args[0] === "template-v1";
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > (group ? 25000 : 5000) ||
      !Number.isInteger(maxBuffer) || maxBuffer <= 0 || maxBuffer > 64 * 1024) throw new Error("bounded native execution required");
  const child = spawn(file, args, { detached: group, stdio: ownerChildStdio([group ? "pipe" : "ignore", "pipe", "pipe"]) });
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let outBytes = 0, errBytes = 0;
    let failure: Error | undefined;
    const terminate = (error: Error) => {
      failure ??= error;
      if (!group || !child.pid) return child.kill("SIGKILL");
      try { process.kill(-child.pid, "SIGKILL"); } catch (cause) {
        // The standalone launcher has no application runtime. Reject with the original
        // signal error unless the group already exited between the timer and the kill.
        if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) {
          failure = cause instanceof Error ? cause : new Error("provider group cleanup failed", { cause });
          child.kill("SIGKILL");
        }
      }
    };
    const timer = setTimeout(() => terminate(new Error("native process deadline exceeded")), timeout);
    child.stdin?.on("error", terminate);
    child.stdout?.on("error", terminate).on("data", (bytes: Buffer) => {
      outBytes += bytes.length;
      if (outBytes > maxBuffer) terminate(new Error("native stdout exceeds limit"));
      else stdout.push(bytes);
    });
    child.stderr?.on("error", terminate).on("data", (bytes: Buffer) => {
      errBytes += bytes.length;
      if (errBytes > maxBuffer) terminate(new Error("native stderr exceeds limit"));
      else stderr.push(bytes);
    });
    child.once("error", error => { failure ??= error; });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      child.stdin?.destroy();
      const output = { stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
      if (failure || code !== 0) reject(Object.assign(failure ?? new Error(`native process exited ${code ?? signal}`), output));
      else resolve(output);
    });
  });
}
