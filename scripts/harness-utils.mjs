// input: Child process commands, arguments, options, or JSON-serializable values.
// output: Inherited/captured child process execution and canonical sorted-key JSON strings.
// pos: Shared subprocess and canonical JSON helpers for verification and benchmark scripts.
import { spawn } from "node:child_process";

export function run(command, args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: env ?? process.env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)));
  });
}

export function capture(command, args, { allowedExitCodes, timeoutMs } = {}) {
  const allowed = allowedExitCodes ? (allowedExitCodes instanceof Set ? allowedExitCodes : new Set(allowedExitCodes)) : null;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    let settled = false;
    let timer = null;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };
    const fail = error => finish(reject, error);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(new Error(`${command} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    }
    child.stdout.once("error", fail);
    child.stderr.once("error", fail);
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.once("error", fail);
    child.once("close", code => (allowed ? allowed.has(code) : code === 0)
      ? finish(resolve, Buffer.concat(stdout).toString("utf8"))
      : fail(new Error(`${command} exited with ${code}: ${Buffer.concat(stderr).toString("utf8")}`)));
  });
}

export function stableJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]));
}
