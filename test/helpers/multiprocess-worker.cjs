"use strict";

const fs = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire, stripTypeScriptTypes } = require("node:module");
const { randomUUID } = require("node:crypto");

const [root, stateFile, sessionFile] = process.argv.slice(2);
const source = stripTypeScriptTypes(readFileSync(path.join(root, "extensions/scheduler/index.ts"), "utf8"))
  .replace(/^import .*;$/gm, (line) => ' '.repeat(line.length))
  .replace("export default function schedulerExtension", "function schedulerExtension");
const localRequire = createRequire(path.join(root, "extensions/scheduler/index.ts"));
// Only this worker sees these places as read-only, even when tests run as root.
const readOnly = [
  process.argv.includes("--read-only-parent") && path.dirname(path.dirname(stateFile)),
  process.argv.includes("--read-only-tmp") && require("node:os").tmpdir(),
].filter(Boolean);
if (readOnly.length) {
  const lockFs = createRequire(localRequire.resolve("proper-lockfile"))("graceful-fs");
  const mkdir = lockFs.mkdir;
  lockFs.mkdir = (file, ...args) => {
    if (readOnly.includes(path.dirname(file))) return args.at(-1)(Object.assign(new Error("Read-only folder"), { code: "EROFS" }));
    return mkdir(file, ...args);
  };
}
const events = {}, tools = {}, commands = {};
const context = { cwd: root, hasUI: false, isIdle: () => true, sessionManager: { getSessionFile: () => sessionFile } };

function execShell(_program, args, options = {}) {
  const { spawn } = require("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(args[0] === "-lc" ? "bash" : _program, args[0] === "-lc" ? ["-lc", args[1]] : args, { cwd: options.cwd });
    let stdout = "", stderr = "", timer;
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const terminate = () => child.kill("SIGTERM");
    if (options.signal?.aborted) terminate();
    else options.signal?.addEventListener("abort", terminate, { once: true });
    if (options.timeout) timer = setTimeout(terminate, options.timeout);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      options.signal?.removeEventListener("abort", terminate);
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, signal, killed: signal !== null, stdout, stderr });
    });
  });
}

let wakeCount = 0;
const pi = {
  on: (name, fn) => { events[name] = fn; },
  registerTool: (tool) => { tools[tool.name] = tool; },
  registerCommand: (name, command) => { commands[name] = command; },
  registerMessageRenderer: () => {},
  sendUserMessage: () => { throw new Error("Scheduler must not send user messages"); },
  sendMessage: (message, options) => {
    if (!options?.triggerTurn) return;
    wakeCount++;
    // As in Pi, only message_start confirms that the wake started a turn.
    setImmediate(() => events.message_start({ type: "message_start", message: { role: "custom", ...message } }, context));
  },
  exec: execShell,
};
const sandbox = {
  require: localRequire,
  process: { ...process, env: { ...process.env, PI_SCHEDULER_STATE_FILE: stateFile } },
  console, performance, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
  Cron: localRequire("croner").Cron, randomUUID, homedir: () => path.dirname(stateFile), join: path.join,
  StringEnum: (values) => ({ enum: values }), Text: class {},
  truncateToWidth: (text) => text,
  Type: new Proxy({}, { get: (_, key) => (value) => key === "Object" ? { properties: value } : value }),
};
vm.runInNewContext(source + "\nschedulerExtension(pi);", { ...sandbox, pi }, { filename: path.join(root, "extensions/scheduler/index.ts") });

const reply = (id, ok, result) => process.send?.({ id, ok, ...(ok ? { result } : { error: String(result?.message ?? result) }) });
process.on("message", async (message) => {
  try {
    let result;
    if (message.op === "start") {
      context.isIdle = () => !message.args?.busy;
      result = await events.session_start({}, context);
    } else if (message.op === "wakeCount") result = wakeCount;
    else if (message.op === "schedule") result = await tools.schedule_task.execute("multiprocess", message.args, undefined, undefined, context);
    else if (message.op === "cancel") result = await tools.cancel_scheduled_task.execute("multiprocess", message.args, undefined, undefined, context);
    else if (message.op === "tasks") result = JSON.parse(await fs.readFile(stateFile, "utf8"));
    else if (message.op === "shutdown") { result = await events.session_shutdown({}, context); }
    else throw new Error(`Unknown worker operation: ${message.op}`);
    reply(message.id, true, result);
    if (message.op === "shutdown") process.exit(0);
  } catch (error) { reply(message.id, false, error); }
});
