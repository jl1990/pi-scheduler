import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduledTask } from "./types.ts";
import type { Runtime } from "./runtime.ts";
import { STATE_REFRESH_INTERVAL_MS } from "./runtime.ts";
import { isSingleShot } from "./scope.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

// More than the time between two refreshes, which check the waiting tasks.
const CLAIM_BEFORE_DEADLINE_MS = 3 * STATE_REFRESH_INTERVAL_MS;

export function createTurns({ session: state }: Runtime, scheduleWakeDrain: (ctx: ExtensionContext, generation: number) => void) {
	// Runs from the user's input until its turn starts.
	let promptHoldTimer: ReturnType<typeof setTimeout> | undefined;
	const waitingTasks: (() => void)[] = [];
	let sessionManager: ExtensionContext["sessionManager"] | undefined;

	// The context of an instance that Pi has replaced throws.
	function isReplaced(ctx: ExtensionContext): boolean {
		try {
			return !ctx.sessionManager;
		} catch {
			return true;
		}
	}

	// Pi can call the handlers of an instance that it has replaced, or not started
	// yet, so this keeps the session. One replaced before that belongs to none.
	function sessionOf(ctx: ExtensionContext): ExtensionContext["sessionManager"] {
		return sessionManager ??= isReplaced(ctx) ? {} as ExtensionContext["sessionManager"] : ctx.sessionManager;
	}

	function isHeldForPrompt(session: ExtensionContext["sessionManager"]): boolean {
		return (coordination.promptHolds.get(session) ?? 0) > performance.now();
	}

	// Pi is starting its extensions, for as long as they take, and may have a
	// prompt from its command line to send afterwards.
	function isLaunching(session: ExtensionContext["sessionManager"]): boolean {
		return (coordination.launches.get(session) ?? 0) > performance.now();
	}

	function holdWakesForPrompt(ctx: ExtensionContext, limitMs: number): void {
		const session = sessionOf(ctx);
		const generation = state.generation;
		coordination.promptHolds.set(session, performance.now() + limitMs);
		clearTimeout(promptHoldTimer);
		// Otherwise the instance that starts next sets the timer.
		if (!state.active) return;
		promptHoldTimer = setTimeout(() => {
			releasePromptHold(ctx);
			scheduleWakeDrain(ctx, generation);
		}, limitMs);
		promptHoldTimer?.unref?.();
	}

	function releasePromptHold(ctx: ExtensionContext): void {
		clearTimeout(promptHoldTimer);
		coordination.promptHolds.delete(sessionOf(ctx));
		recheckWaitingTasks();
	}

	function isTurnBlocked(ctx: ExtensionContext): boolean {
		return isSingleShot(ctx) || isLaunching(ctx.sessionManager) || isHeldForPrompt(ctx.sessionManager);
	}

	function recheckWaitingTasks(): void {
		for (const recheck of waitingTasks.splice(0)) recheck();
	}

	// A task that only starts a turn is not claimed until the turn can start. If
	// the session ends first, the task is still pending for the next one. Without
	// a later chance to run, it is claimed when due and its wake waits instead.
	function mustWait(task: ScheduledTask | undefined, ctx: ExtensionContext): boolean {
		if (!task || !isTurnBlocked(ctx)) return false;
		if (task.action !== "prompt" && !(task.action === "message" && task.triggerTurn !== false)) return false;
		if (task.expiresAt && Date.parse(task.expiresAt) - Date.now() < CLAIM_BEFORE_DEADLINE_MS) return false;
		if (task.type !== "cron") return true;
		// NaN once another Pi has run it.
		const missedAt = Number(core.latestMissedCronRun(task, new Date()));
		return state.catchUp.maxFire > 0 && missedAt + state.catchUp.windowHours * 3_600_000 - Date.now() >= CLAIM_BEFORE_DEADLINE_MS;
	}

	function nextRecheck(): Promise<void> {
		return new Promise((resolve) => { waitingTasks.push(resolve); });
	}

	function attach(ctx: ExtensionContext): void {
		sessionManager = ctx.sessionManager;
	}

	function detach(ctx: ExtensionContext, reload: boolean): void {
		if (reload) clearTimeout(promptHoldTimer);
		else releasePromptHold(ctx);
		recheckWaitingTasks();
	}

	return {
		attach, detach, isReplaced, sessionOf, isHeldForPrompt, isLaunching, holdWakesForPrompt,
		releasePromptHold, isTurnBlocked, recheckWaitingTasks, mustWait, nextRecheck,
	};
}

export type Turns = ReturnType<typeof createTurns>;
