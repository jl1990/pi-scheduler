import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduledTask } from "./types.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

export function currentSessionFile(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager.getSessionFile() ?? undefined;
}

export function taskBelongsToSession(task: ScheduledTask, ctx: ExtensionContext): boolean {
	return core.taskMatchesScope(task, { cwd: ctx.cwd, sessionFile: currentSessionFile(ctx) });
}

// Print and JSON mode answer the prompts of one command line and exit. A turn
// started by the scheduler would make Pi reject the next prompt, or be cut off
// by the exit, so these modes never wake the agent.
export function isSingleShot(ctx: ExtensionContext): boolean {
	return ctx.mode === "print" || ctx.mode === "json";
}

// Shared tasks are left for a session that can deliver their follow-up.
export function taskRunsHere(task: ScheduledTask, ctx: ExtensionContext): boolean {
	return taskBelongsToSession(task, ctx) && (task.scope === "session" || !isSingleShot(ctx));
}

export function isRunOwnerActive(owner: Record<string, any> | undefined): boolean {
	// A matching PID alone does not identify a scheduler after a restart.
	if (owner?.pid === process.pid) return coordination.liveAttempts.has(owner.attemptId);
	return coordination.isProcessAlive(owner);
}
