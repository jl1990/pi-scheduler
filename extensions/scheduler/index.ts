import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Cron } from "croner";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

// Keep the scheduler logic testable from plain node --test.
const core = require("./scheduler-core.cjs");
const lifecycle = require("./scheduler-lifecycle.cjs");
const coordination = require("./scheduler-coordination.cjs");
const { createTaskStore } = require("./task-store.cjs");
const { createWidgetStore } = require("./widget-store.cjs");

const ACTIONS = ["notify", "prompt", "shell", "message"] as const;
const TYPES = ["once", "interval", "cron"] as const;
const SCOPES = ["session", "cwd", "global"] as const;
const WAKE_ON = ["always", "failure", "success", "never", "change"] as const;
const STOP_ON = ["success", "failure", "never"] as const;
const MANAGE_ACTIONS = ["enable", "disable", "remove", "update", "cleanup"] as const;

const STATE_FILE = process.env.PI_SCHEDULER_STATE_FILE || join(homedir(), ".pi", "agent", "state", "scheduler", "tasks.json");
const MAX_TIMER_DELAY_MS = 2_147_483_647; // setTimeout's practical max (~24.8 days)
const STATE_REFRESH_INTERVAL_MS = 5_000;
// The widget shows second-level countdowns, so re-render it as time passes.
const WIDGET_TICK_INTERVAL_MS = 1_000;
const SHUTDOWN_SAVE_TIMEOUT_MS = 1_000;
// Longest time Pi may take to turn the user's prompt into a turn before wakes go first.
const PROMPT_HOLD_MS = 30_000;
// Pi sends the prompt of its command line some time after all extensions started.
const STARTUP_PROMPT_HOLD_MS = 3_000;
// Longest time that a launch goes on after /reload, in case Pi never ends it.
const RELOADED_LAUNCH_MS = 5 * 60_000;
// A competing command owns the task. Skip the store write and retry on refresh.
const COMMAND_BUSY = Symbol("command busy");
// More than the time between two refreshes, which check the waiting tasks.
const CLAIM_BEFORE_DEADLINE_MS = 3 * STATE_REFRESH_INTERVAL_MS;
// The process that runs a command of a restored state claims it again on a refresh.
const RESTORED_HOLD_MS = 2 * STATE_REFRESH_INTERVAL_MS;
const DEFAULT_SHELL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_STORED_OUTPUT_CHARS = 12_000;
const MAX_PROMPT_OUTPUT_CHARS = 18_000;

type ScheduledTask = Record<string, any>;
type TimerHandle =
	| { kind: "timeout"; handle: NodeJS.Timeout }
	| { kind: "cron"; handle: Cron };

type SeenState = { tasks: ScheduledTask[]; revision: number; identity: string; savedAt?: number; restoredAt?: number };

type PendingWake = {
	taskId: string;
	attemptId: string;
	sessionFile?: string;
	pid: number;
	instanceId?: string;
	process?: Record<string, any>;
	action: "shell" | "prompt" | "message";
	content: string;
	details?: Record<string, any>;
	fallback?: string;
	createdAt: string;
};

// Wakes that no scheduler recovers must not stay in the state file forever.
const PENDING_WAKE_TTL_MS = 7 * 24 * 60 * 60_000;

function removeWake(wakes: PendingWake[], attemptId: string): void {
	const index = wakes.findIndex(wake => wake.attemptId === attemptId);
	if (index >= 0) wakes.splice(index, 1);
}

function truncateMiddle(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const head = Math.floor(maxChars * 0.35);
	const tail = maxChars - head - 80;
	return `${value.slice(0, head)}\n\n[... truncated ${value.length - maxChars} characters ...]\n\n${value.slice(-tail)}`;
}

// Command output is shown in the terminal and sent to the agent, so drop what a
// terminal would act on and keep the text. pi-tui's stripTerminalSequences does
// not fit: it knows few CSI endings and skips text until it finds one. A string
// sequence (OSC, DCS, ...) that does not end on its line only loses its introducer.
// Its body stops at the next introducer, or a long run of them takes quadratic time.
function plainText(value: unknown): string {
	return String(value ?? "")
		.replace(/(?:\x1b[\]P_^X]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x90\x98\x9c-\x9f\n]*(?:\x07|\x1b\\|\x9c)/g, "")
		.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[ -/]*[0-~]/g, "")
		// A progress bar rewrites its line with a carriage return; do not join the steps.
		.replace(/\r+\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function currentSessionFile(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager.getSessionFile() ?? undefined;
}

function taskBelongsToSession(task: ScheduledTask, ctx: ExtensionContext): boolean {
	return core.taskMatchesScope(task, { cwd: ctx.cwd, sessionFile: currentSessionFile(ctx) });
}

// Print and JSON mode answer the prompts of one command line and exit. A turn
// started by the scheduler would make Pi reject the next prompt, or be cut off
// by the exit, so these modes never wake the agent.
function isSingleShot(ctx: ExtensionContext): boolean {
	return ctx.mode === "print" || ctx.mode === "json";
}

// Shared tasks are left for a session that can deliver their follow-up.
function taskRunsHere(task: ScheduledTask, ctx: ExtensionContext): boolean {
	return taskBelongsToSession(task, ctx) && (task.scope === "session" || !isSingleShot(ctx));
}

function isRunOwnerActive(owner: Record<string, any> | undefined): boolean {
	// A matching PID alone does not identify a scheduler after a restart.
	if (owner?.pid === process.pid) return coordination.liveAttempts.has(owner.attemptId);
	return coordination.isProcessAlive(owner);
}

function scheduledPromptHeader(task: ScheduledTask): string {
	return [
		`[Scheduled task ${task.id} fired]`,
		`Name: ${task.name ?? task.title ?? "(unnamed)"}`,
		`Action: ${task.action}`,
		`Type: ${task.type}`,
		`Schedule: ${task.schedule}`,
		// Tasks claimed for a run always have nextRun; the fallbacks cover hand-edited state.
		/* node:coverage ignore next */
		`Scheduled for: ${task.nextRun ?? task.dueAt ?? "unknown"}`,
		"",
	].join("\n");
}

function taskCreatedText(task: ScheduledTask): string {
	const label = task.name ? ` "${task.name}"` : "";
	const next = task.nextRun ? ` next run ${new Date(task.nextRun).toLocaleString()}` : "";
	return `Scheduled ${task.action}/${task.type} task${label} ${task.id}${next}: ${core.taskSummary(task)}`;
}

function shellResultStatus(result: Record<string, any>): string {
	if (result.killed) {
		return result.code !== undefined && result.code !== null && result.code !== 0
			? `timed out/killed (exit ${result.code})`
			: "timed out/killed";
	}
	return `exit ${result.code ?? "unknown"}`;
}

function compactStderrPreview(stderr: string): string | undefined {
	const trimmed = stderr.trim();
	if (!trimmed) return undefined;
	const lines = trimmed.split(/\r?\n/);
	const previewLines = lines.slice(0, 3).map((line) => (line.length > 200 ? `${line.slice(0, 197)}...` : line));
	if (lines.length > 3) previewLines.push(`... (${lines.length - 3} more line${lines.length - 3 === 1 ? "" : "s"})`);
	return previewLines.join("\n");
}

function shellResultPrompt(
	task: ScheduledTask,
	result: Record<string, any>,
	instruction: string,
	sessionCwd?: string,
): string {
	const name = task.name || task.title;
	// The stored shell result always holds string output.
	const stdout = truncateMiddle(result.stdout, MAX_PROMPT_OUTPUT_CHARS);
	const stderr = truncateMiddle(result.stderr, MAX_PROMPT_OUTPUT_CHARS);
	const header = name ? `[Scheduled task ${task.id}] ${name}` : `[Scheduled task ${task.id}]`;
	const lines = [header, `Command: ${task.command}`];

	if (result.cwd && sessionCwd && result.cwd !== sessionCwd) {
		lines.push(`CWD: ${result.cwd}`);
	}
	if (result.code !== 0 && result.code !== undefined && result.code !== null) {
		lines.push(`Exit code: ${result.code}`);
	} else if (result.code !== 0 && !result.killed) {
		lines.push("Exit code: unknown");
	}
	if (result.killed) {
		lines.push("Timed out/killed: true");
	}

	if (stdout.trim().length > 0) {
		lines.push("", "STDOUT:", "```", stdout, "```");
	}
	if (stderr.trim().length > 0) {
		lines.push("", "STDERR:", "```", stderr, "```");
	}

	lines.push("", "Follow-up instruction:", instruction);
	return lines.join("\n");
}

function shellWakeDetails(task: ScheduledTask, result: Record<string, any>, instruction: string): Record<string, any> {
	const details: Record<string, any> = {
		kind: "shell-wake",
		taskId: task.id,
		label: taskLabel(task),
		code: result.code,
		killed: Boolean(result.killed),
		instruction,
	};
	const stderrPreview = compactStderrPreview(result.stderr);
	if (stderrPreview) details.stderrPreview = stderrPreview;
	return details;
}

function renderShellWakeMessage(
	message: { content: unknown; details?: Record<string, any> },
	options: { expanded?: boolean; keyHint?: (keybinding: any, description: string) => string },
	theme: any,
): Text {
	// Only called for messages whose details mark them as shell wakes.
	const details = message.details as Record<string, any>;
	const badge = theme.fg("accent", theme.bold("scheduled"));
	const content = plainText(message.content);

	if (options?.expanded) {
		return new Text(`${badge} ${content}`, 0, 0);
	}

	const label = plainText(details.label || details.taskId || "shell");
	const failed = Boolean(details.killed) || details.code !== 0;
	const statusText = shellResultStatus(details);
	const status = failed ? theme.fg("error", statusText) : theme.fg("muted", statusText);
	const hint = typeof options?.keyHint === "function"
		? ` ${theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`)}`
		: "";
	const lines = [`${badge} ${label} ${theme.fg("dim", "·")} ${status}${hint}`];

	if (details.stderrPreview) {
		const stderrLabel = theme.fg(failed ? "error" : "warning", "stderr:");
		const indented = plainText(details.stderrPreview).split("\n").map((line) => `  ${line}`).join("\n");
		lines.push(`${stderrLabel}\n${indented}`);
	}

	if (details.instruction) {
		lines.push(plainText(details.instruction));
	}

	return new Text(lines.join("\n"), 0, 0);
}

function shellFinishedText(taskId: string, result: Record<string, any>, task: ScheduledTask): string {
	return `🖥️ Scheduled command ${taskId} finished with exit code ${result.code}: ${core.taskSummary(task)}`;
}

function taskLabel(task: ScheduledTask): string {
	return task.name || task.title || task.id;
}

function cancellationMessage(task: ScheduledTask): string {
	const stopping = task.runOwner?.stopRequested === true ? " (stop requested for the running shell command)" : "";
	return `Cancelled scheduled task ${task.id}${stopping}`;
}

export default function schedulerExtension(pi: ExtensionAPI) {
	const instanceId = randomUUID();
	const wakeOwner = { pid: process.pid, instanceId, process: { ...coordination.processIdentity, instanceId } };
	let tasks: ScheduledTask[] = [];
	let handles = new Map<string, TimerHandle>();
	let expiryHandles = new Map<string, NodeJS.Timeout>();
	let activeCtx: ExtensionContext | undefined;
	let sessionGeneration = 0;
	// The state in memory: which revision and contents of tasks.json it comes from.
	let installed: { revision: number; identity?: string } = { revision: -1 };
	let widgetEnabled = true;
	let widgetCollapsed = false;
	let renderedWidget: string | undefined;
	let widgetTick: ReturnType<typeof setInterval> | undefined;
	let rescheduleAfterRefresh = false;
	// Tasks whose command lock failed, so that each refresh does not report it again.
	const lockFailures = new Map<string, string>();
	let announcedCatchUp = "";
	const firing = new Set<string>();
	const heldWakes: PendingWake[] = [];
	const { unsavedWakes, startedWakes, unsavedOutcomes }: {
		unsavedWakes: Map<string, boolean>;
		startedWakes: Set<string>;
		unsavedOutcomes: Map<string, { taskId: string; disposition: string; wakeError?: string }>;
	} = coordination.sentWakes(STATE_FILE);
	let sentWakesSave: Promise<void> | undefined;
	let sentWakesFailureShown = false;
	let wakeDrainTimer: ReturnType<typeof setTimeout> | undefined;
	let drainingHeldWakes = false;
	let drainRequestedWhileDraining = false;
	let deferredInterruptedWake = false;
	let lastHeldWakeDispatchedAt: number | undefined;
	// Limits for missed cron runs, and how many of them this session may still start.
	let catchUp = { windowHours: 0, maxFire: 0, remaining: 0, running: false, waiting: new Set<string>() };
	// Runs from the user's input until its turn starts.
	let promptHoldTimer: ReturnType<typeof setTimeout> | undefined;
	const waitingTasks: (() => void)[] = [];
	let sessionManager: ExtensionContext["sessionManager"] | undefined;
	// Set when a shutdown leaves unsent wakes for the next instance to recover.
	let keepUnsentWakes = false;
	// A /reload ended this instance before Pi started it.
	let endedUnstarted = false;
	const store = createTaskStore({ stateFile: STATE_FILE, sanitize: core.sanitizeTasks, prepare: restoreClaims, observe: followAttempts });
	const widgetStore = createWidgetStore({ stateFile: STATE_FILE });

	function isSessionActive(ctx: ExtensionContext, generation = sessionGeneration): boolean {
		return lifecycle.isSessionContextActive(activeCtx, ctx, sessionGeneration, generation);
	}

	function shellAttemptStopped(task: ScheduledTask | undefined, attemptId: string): boolean {
		return task?.runOwner?.attemptId !== attemptId || task.runOwner.stopRequested === true
			|| task.enabled === false || task.status === "cancelled";
	}

	function installSnapshot({ tasks: nextTasks, revision, identity }: { tasks: ScheduledTask[]; revision: number; identity: string }): void {
		tasks = nextTasks;
		installed = { revision, identity };
	}

	// Stops the commands of this process that the state no longer lets run. The
	// store calls it with every state it sees, in order.
	function followAttempts(state: SeenState): void {
		noticeRestore(state);
		const { tasks: current, revision } = state;
		for (const [attemptId, attempt] of coordination.liveAttempts) {
			if (attempt.stateFile !== STATE_FILE || attempt.finished) continue;
			const task = current.find((candidate) => candidate.id === attempt.taskId);
			if (task?.runOwner?.attemptId === attemptId) {
				attempt.listedAt = revision;
				if (shellAttemptStopped(task, attemptId)) attempt.controller.abort();
				continue;
			}
			// Not listed since an earlier revision: the task was removed, or another
			// process ended the attempt, which leaves it in the history, or turned off a
			// restored task. Otherwise the state is from before the claim, or was
			// restored from a backup, and the command is left to finish.
			// One that still waits to claim its task checks that itself.
			const ended = task
				? task.history?.some((run) => run.attemptId === attemptId)
					|| (attempt.claim && (task.status === "cancelled" || (task.status === "pending" && !task.enabled)))
				: revision > (attempt.listedAt ?? Infinity);
			if (ended) attempt.controller.abort();
			else attempt.listedAt = undefined;
		}
	}

	// Revisions only grow, so a state with an older one was restored. After that, or
	// if the file was deleted, they go on from a lower one. Up to the highest one from
	// before, a further backup is told by its date. Later the date does not count,
	// because another computer that saves here can have another clock. After a missing
	// file, or in a process that starts, the store can tell by the file.
	function noticeRestore({ revision, identity, savedAt, restoredAt }: SeenState): void {
		const seen = coordination.seenStates.get(STATE_FILE);
		// Several newer backups can all predate the original. If the date
		// keeps moving backwards as the revision grows, allow for clock skew.
		const backdated = revision <= seen?.highest && savedAt! < seen.latest
			&& !(seen.savedAt < seen.latest && savedAt! <= seen.savedAt);
		const rollback = seen?.identity && revision <= seen.revision;
		const recent = restoredAt !== undefined && restoredAt !== seen?.restoredAt
			&& Date.now() - restoredAt < RESTORED_HOLD_MS
			&& (!seen?.identity || savedAt! >= restoredAt);
		const now = performance.now();
		// A clock behind the disk can make each successive save look restored.
		// Give the owner one grace period per burst, regardless of write count.
		// A rollback is unambiguous and always starts a new grace period.
		const changed = identity && identity !== seen?.identity;
		const suspect = changed && (backdated || recent);
		const restored = changed && (rollback || (suspect && now >= (seen?.quietAfter ?? 0)));
		const holdUntil = restored ? now + RESTORED_HOLD_MS : seen?.holdUntil ?? 0;
		const quietAfter = suspect ? now + RESTORED_HOLD_MS : seen?.quietAfter;
		const highest = Math.max(revision, seen?.highest ?? 0);
		const latest = Math.max(savedAt || 0, seen?.latest ?? 0);
		coordination.seenStates.set(STATE_FILE, { revision, highest, latest, identity, savedAt, restoredAt, holdUntil, quietAfter });
	}

	// Another process may be running a command that a restored state lists as pending.
	function isHeldAfterRestore(deadline = Infinity): boolean {
		return performance.now() < Math.min(deadline, coordination.seenStates.get(STATE_FILE).holdUntil);
	}

	// The commands of this process that a restored state lists as pending again,
	// with their tasks. Not if it wants another command, or not to run it, and not
	// if the command was stopped.
	function lostClaims(current: ScheduledTask[]): { task: ScheduledTask; claim: ScheduledTask }[] {
		return [...coordination.liveAttempts.values()].flatMap(({ stateFile, claim, controller }) => {
			const task = stateFile === STATE_FILE && claim && !controller.signal.aborted && current.find((candidate) => candidate.id === claim.id);
			return task && task.status === "pending" && task.enabled && !task.runOwner
				&& ["action", "command", "cwd"].every((key) => task[key] === claim[key])
				&& !task.history?.some((run) => run.attemptId === claim.runAttemptId) ? [{ task, claim }] : [];
		});
	}

	// So that no other process runs them too, and their results are recorded. The
	// store calls it at the start of every transaction.
	function restoreClaims(current: ScheduledTask[]): void {
		for (const { task, claim } of lostClaims(current)) {
			for (const key of ["status", "lastStatus", "startedAt", "runAttemptId", "executionRevision"]) task[key] = claim[key];
			// A copy, so that a change that cannot be saved does not reach the claim.
			task.runOwner = { ...claim.runOwner };
		}
	}

	async function loadTasks(): Promise<boolean> {
		const installedBeforeRead = installed;
		const snapshot = await store.read();
		return coordination.reconcileSnapshot(
			snapshot,
			installed.revision,
			installSnapshot,
			() => rescheduleAll(),
			coordination.wasReplaced(snapshot, installedBeforeRead, installed),
		);
	}

	// A write that returns an older revision than the installed one is a late
	// result, or tasks.json was deleted or restored. A new read tells which.
	async function adoptReplacedState(): Promise<void> {
		const installedBeforeRead = installed;
		const snapshot = await store.read();
		if (!coordination.wasReplaced(snapshot, installedBeforeRead, installed)) return;
		installSnapshot(snapshot);
		rescheduleAll();
	}

	async function transactTasks<T>(mutator: (current: ScheduledTask[], wakes: PendingWake[]) => T | Promise<T>): Promise<T> {
		const transaction = await store.transact(mutator);
		if (transaction.revision >= installed.revision) {
			// Callers rearm for their own change. This is for what others wrote before
			// it, which no refresh would notice any more.
			const includesOtherWrites = installed.revision >= 0 && transaction.previousIdentity !== installed.identity;
			installSnapshot(transaction);
			if (includesOtherWrites) rescheduleAll();
		} else {
			// The write itself succeeded. If this fails, the refresh loop repeats and reports it.
			await coordination.runInBackground(adoptReplacedState);
		}
		return transaction.result;
	}

	function runInBackground(run: () => unknown, ctx: ExtensionContext, generation: number, label: string): Promise<void> {
		return coordination.runInBackground(run, (error: any) => {
			rescheduleAfterRefresh = true;
			const message = `${label}: ${error?.message ?? String(error)}`;
			if (isSessionActive(ctx, generation) && ctx.hasUI) ctx.ui.notify(message, "error");
			else console.error(message);
		});
	}

	function clearHandle(id: string): void {
		const handle = handles.get(id);
		if (handle?.kind === "cron") handle.handle.stop();
		else if (handle) clearTimeout(handle.handle);
		handles.delete(id);
		const expiry = expiryHandles.get(id);
		if (expiry) clearTimeout(expiry);
		expiryHandles.delete(id);
	}

	function clearWakeDrainTimer(): void {
		if (!wakeDrainTimer) return;
		clearTimeout(wakeDrainTimer);
		wakeDrainTimer = undefined;
	}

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
		const generation = sessionGeneration;
		coordination.promptHolds.set(session, performance.now() + limitMs);
		clearTimeout(promptHoldTimer);
		// Otherwise the instance that starts next sets the timer.
		if (!activeCtx) return;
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
		return isLaunching(ctx.sessionManager) || isHeldForPrompt(ctx.sessionManager);
	}

	function recheckWaitingTasks(): void {
		for (const recheck of waitingTasks.splice(0)) recheck();
	}

	// A task that only starts a turn is not claimed until the turn can start. If
	// the session ends first, the task is still pending for the next one. Without
	// a later chance to run, it is claimed when due and its wake waits instead.
	// A command does not start a turn, but it waits after a restore.
	function mustWait(task: ScheduledTask | undefined, ctx: ExtensionContext, deadline = Infinity): boolean {
		if (task?.action === "shell") return isHeldAfterRestore(deadline);
		if (!task || !isTurnBlocked(ctx)) return false;
		if (task.action !== "prompt" && !(task.action === "message" && task.triggerTurn !== false)) return false;
		if (task.expiresAt && Date.parse(task.expiresAt) - Date.now() < CLAIM_BEFORE_DEADLINE_MS) return false;
		if (task.type !== "cron") return true;
		// NaN once another Pi has run it.
		const missedAt = Number(core.latestMissedCronRun(task, new Date()));
		return catchUp.maxFire > 0 && missedAt + catchUp.windowHours * 3_600_000 - Date.now() >= CLAIM_BEFORE_DEADLINE_MS;
	}

	function nextRecheck(): Promise<void> {
		return new Promise((resolve) => { waitingTasks.push(resolve); });
	}

	function clearTimers(): void {
		for (const id of new Set([...handles.keys(), ...expiryHandles.keys()])) clearHandle(id);
	}

	function scheduleExpiry(task: ScheduledTask, ctx: ExtensionContext, generation = sessionGeneration): void {
		if (!task.expiresAt || task.status !== "pending" || !taskBelongsToSession(task, ctx)) return;
		const deadline = Date.parse(task.expiresAt);
		// normalizeTask fails tasks whose expiresAt is not a valid date.
		/* node:coverage ignore next */
		if (!Number.isFinite(deadline)) return;
		const timer = setTimeout(() => {
			runInBackground(async () => {
				expiryHandles.delete(task.id);
				if (!isSessionActive(ctx, generation)) return;
				await transactTasks((current) => {
					if (!isSessionActive(ctx, generation)) return;
					core.expireOverdueTasks(current.filter((item) => taskBelongsToSession(item, ctx)), new Date());
				});
				if (isSessionActive(ctx, generation)) rescheduleAll(generation);
			}, ctx, generation, "Scheduler expiry failed");
		}, Math.max(0, Math.min(deadline - Date.now(), MAX_TIMER_DELAY_MS)));
		expiryHandles.set(task.id, timer);
	}

	// The tasks of commands that this process runs and the state does not list,
	// such as after a restore. One can see and stop them, but not change them.
	// Copies, so that a stop that cannot be saved does not reach the claim.
	function unlistedTasks(current: ScheduledTask[], ctx: ExtensionContext): ScheduledTask[] {
		return [...coordination.liveAttempts.values()]
			.filter(({ stateFile, claim, controller }) => stateFile === STATE_FILE && claim && !controller.signal.aborted
				&& taskBelongsToSession(claim, ctx) && !current.some((task) => task.id === claim.id))
			.map(({ claim }) => ({ ...claim, runOwner: { ...claim.runOwner } }));
	}

	function visibleTasks(ctx: ExtensionContext): ScheduledTask[] {
		return tasks.filter((task) => taskBelongsToSession(task, ctx)).concat(unlistedTasks(tasks, ctx));
	}

	type WidgetView = { expanded: string[]; collapsed: string };

	function persistWidgetPreference(ctx: ExtensionContext, generation: number): Promise<void> {
		const preference = { enabled: widgetEnabled, collapsed: widgetCollapsed };
		widgetStore.remember(preference);
		return runInBackground(
			() => widgetStore.write(preference),
			ctx,
			generation,
			"Failed to persist schedule widget preference",
		);
	}

	function setWidgetView(ctx: ExtensionContext, view: WidgetView | undefined, onlyIfChanged: boolean): void {
		const rendered = view && JSON.stringify(view);
		if (onlyIfChanged && rendered === renderedWidget) return;
		renderedWidget = rendered;
		if (!view) {
			ctx.ui.setWidget("scheduler", undefined);
			return;
		}
		// RPC and older Pi builds only accept plain lines (RPC drops component factories).
		if (ctx.mode !== "tui") {
			ctx.ui.setWidget("scheduler", widgetCollapsed ? [view.collapsed] : view.expanded, { placement: "belowEditor" });
			return;
		}
		// The component reads widgetCollapsed on every render, so a click (Pi's
		// fullscreen mode routes mouse events to components) toggles it in place.
		ctx.ui.setWidget("scheduler", () => ({
			render: (width: number) => (widgetCollapsed ? [view.collapsed] : view.expanded)
				.map((line) => truncateToWidth(line, width)),
			invalidate() {},
			handleMouse(event: { type: string; button: string }) {
				if (event.type !== "click" || event.button !== "left") return undefined;
				widgetCollapsed = !widgetCollapsed;
				void persistWidgetPreference(ctx, sessionGeneration);
				return { handled: true };
			},
		}), { placement: "belowEditor" });
	}

	// Callers check ctx.hasUI first (the widget tick is only started with a UI).
	function updateWidget(ctx: ExtensionContext, onlyIfChanged = false): void {
		const pending = widgetEnabled ? core.withDisplayedNextRun(core.pendingTasks(visibleTasks(ctx))) : [];
		if (pending.length === 0) {
			setWidgetView(ctx, undefined, onlyIfChanged);
			return;
		}

		const count = `⏰ ${pending.length} scheduled`;
		const expanded = [`${count} ▾`];
		let collapsed = "";
		for (const task of pending.slice(0, 3)) {
			// Enabled pending tasks always have nextRun and runCount; fallbacks cover hand-edited state.
			/* node:coverage disable */
			const relative = task.nextRun ? core.formatRelativeTime(task.nextRun) : "no next run";
			const absolute = task.nextRun ? core.formatAbsoluteTime(task.nextRun) : "";
			const when = absolute ? `${relative} (${absolute})` : relative;
			/* node:coverage enable */
			const last = task.lastStatus ? ` last=${task.lastStatus}` : "";
			/* node:coverage disable */
			expanded.push(`  ✓ ${taskLabel(task)} ${task.action}/${task.type} ${when} runs=${task.runCount ?? 0}${last}`);
			/* node:coverage enable */
			collapsed ||= `${count} ▸ next: ${taskLabel(task)} ${relative}`;
		}
		if (pending.length > 3) expanded.push(`  … ${pending.length - 3} more (/schedules)`);
		setWidgetView(ctx, { expanded, collapsed }, onlyIfChanged);
	}

	function stopWidgetTick(): void {
		if (widgetTick !== undefined) clearInterval(widgetTick);
		widgetTick = undefined;
		renderedWidget = undefined;
	}

	function startWidgetTick(ctx: ExtensionContext, generation: number): void {
		stopWidgetTick();
		if (!ctx.hasUI) return;
		widgetTick = setInterval(() => {
			try {
				if (isSessionActive(ctx, generation)) updateWidget(ctx, true);
			} catch {
				// A closed UI must not turn a cosmetic refresh into an uncaught exception.
			}
		}, WIDGET_TICK_INTERVAL_MS);
		widgetTick?.unref?.();
	}

	function updateStatus(ctx = activeCtx): void {
		if (!ctx?.hasUI) return;
		updateWidget(ctx);
	}

	// Callers check that the session is still active.
	function scheduleTaskHandle(task: ScheduledTask, ctx: ExtensionContext, generation = sessionGeneration): void {
		if (task.enabled === false || task.status !== "pending" || task.runOwner?.stopRequested === true) return;
		if (!taskRunsHere(task, ctx)) return;
		clearHandle(task.id);

		if (task.type === "cron") {
			try {
				const cron = new Cron(task.schedule, () => {
					runInBackground(() => fireTask(task.id, ctx, generation), ctx, generation, `Scheduled task ${task.id} failed`);
				});
				handles.set(task.id, { kind: "cron", handle: cron });
			} catch (error: any) {
				const message = error?.message ?? String(error);
				runInBackground(() => transactTasks((current) => {
					const persisted = current.find((candidate) => candidate.id === task.id);
					if (!persisted) return;
					persisted.enabled = false;
					persisted.status = "failed";
					persisted.lastStatus = "error";
					persisted.lastError = message;
				}), ctx, generation, `Failed to persist cron initialization error for ${task.id}`);
			}
			return;
		}

		// Pending tasks always have nextRun; dueAt covers state from older releases.
		/* node:coverage ignore next */
		const dueAt = Date.parse(task.nextRun ?? task.dueAt);
		if (!Number.isFinite(dueAt)) return;
		const delay = Math.max(0, dueAt - Date.now());
		const timerDelay = Math.min(delay, MAX_TIMER_DELAY_MS);

		const timer = setTimeout(() => {
			runInBackground(async () => {
				handles.delete(task.id);
				if (!isSessionActive(ctx, generation)) return;
				if (Date.now() < dueAt) {
					scheduleTaskHandle(task, ctx, generation);
					return;
				}
				await fireTask(task.id, ctx, generation);
			}, ctx, generation, `Scheduled task ${task.id} failed`);
		}, timerDelay);
		handles.set(task.id, { kind: "timeout", handle: timer });
	}

	function rescheduleAll(generation = sessionGeneration): void {
		const ctx = activeCtx;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		rescheduleAfterRefresh = false;
		clearTimers();
		for (const task of core.pendingTasks(tasks)) scheduleTaskHandle(task, ctx, generation);
		for (const task of tasks) scheduleExpiry(task, ctx, generation);
		updateStatus(ctx);
	}

	async function refreshFromStore(generation = sessionGeneration): Promise<void> {
		const ctx = activeCtx;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		// The limit of a launch has no timer.
		recheckWaitingTasks();
		await coordination.refreshSchedulerState({
			store,
			installed: () => installed,
			isOwnerActive: isRunOwnerActive,
			mustSave: (current: ScheduledTask[]) => lostClaims(current).length > 0,
			recoverWakes: (wakes: PendingWake[]) => recoverWakes(wakes, ctx, generation),
			recoverInterrupted: (current: ScheduledTask[], now: Date, options: any) => {
				core.expireOverdueTasks(current, now);
				return core.recoverInterruptedTasks(current, now, options);
			},
			now: () => new Date(),
			install: installSnapshot,
			reconcile: () => rescheduleAll(generation),
		});
		await deliverInterruptedNotices(ctx, generation);
		void saveSentWakes(ctx);
		if ((heldWakes.length > 0 || deferredInterruptedWake) && isSessionActive(ctx, generation) && canStartTurn(ctx)
			&& (lastHeldWakeDispatchedAt === undefined || Date.now() - lastHeldWakeDispatchedAt >= STATE_REFRESH_INTERVAL_MS)) {
			lastHeldWakeDispatchedAt = undefined;
			scheduleWakeDrain(ctx, generation);
		}
		// Retry detached work only after a successful refresh, even when the
		// revision is unchanged. Never spin on a past-due task and a broken store.
		if (!isSessionActive(ctx, generation)) return;
		if (rescheduleAfterRefresh) rescheduleAll(generation);
		else rearmOverdueTasks(ctx, generation);
		// Not awaited: a refresh must not wait for the commands it starts. A tick
		// that is only just due is left to its own timer.
		void runInBackground(() => catchUpOverdueCronTasks(ctx, generation, STATE_REFRESH_INTERVAL_MS),
			ctx, generation, "Failed to catch up missed cron tasks");
	}

	const refreshLoop = coordination.createRefreshLoop({
		intervalMs: STATE_REFRESH_INTERVAL_MS,
		run: refreshFromStore,
		onError: (error: any) => {
			if (activeCtx?.hasUI) activeCtx.ui.notify(`Scheduler state refresh failed: ${error?.message ?? String(error)}`, "error");
		},
		setInterval,
		clearInterval,
	});

	function startStateRefresh(generation: number): void {
		refreshLoop.start(generation);
	}

	// A restored state file can list a task as pending while this scheduler, or an
	// earlier one in this process, still runs it.
	function isFiring(taskId: string): boolean {
		return firing.has(taskId) || [...coordination.liveAttempts.values()]
			.some((attempt) => attempt.stateFile === STATE_FILE && attempt.taskId === taskId && attempt.claim);
	}

	// Timers do not count the time a machine sleeps or a change of its clock, so
	// the refresh also looks for tasks that are overdue or past their deadline.
	function rearmOverdueTasks(ctx: ExtensionContext, generation: number): void {
		// The timer of one ends all of them.
		const expired = tasks.find((task) => task.status === "pending" && !core.canClaimTask(task, new Date()) && taskBelongsToSession(task, ctx));
		if (expired) {
			clearHandle(expired.id);
			scheduleExpiry(expired, ctx, generation);
		}
		for (const task of core.dueTasks(tasks, new Date())) {
			if (task.type === "cron" || task.runOwner || isFiring(task.id) || !taskRunsHere(task, ctx)) continue;
			scheduleTaskHandle(task, ctx, generation);
			scheduleExpiry(task, ctx, generation);
		}
	}

	// At session start, and on each refresh: rearming a cron only looks ahead, so an
	// occurrence can get lost while Pi runs. The claim keeps one from running twice.
	async function catchUpOverdueCronTasks(ctx: ExtensionContext, generation: number, minOverdueMs = 0): Promise<void> {
		const limits = catchUp;
		if (limits.running || !limits.remaining) return;
		const now = new Date();
		const candidates = tasks.filter((task) => taskRunsHere(task, ctx) && !isFiring(task.id)
			// Cron tasks always have nextRun; dueAt covers state from older releases.
			/* node:coverage ignore next */
			&& Date.parse(task.nextRun ?? task.dueAt) <= now.getTime() - minOverdueMs);
		// Select once against the original window and budget. A slow command
		// can outlast the window while the prompt ahead of it waits for Pi.
		const eligible = core.selectCatchUpCronTasks(candidates, now, { windowHours: limits.windowHours, maxFire: candidates.length });
		// A prompt that already waits keeps its slot when a busy command is free again.
		eligible.sort((a: any, b: any) => Number(limits.waiting.has(b.task.id)) - Number(limits.waiting.has(a.task.id)));
		const selected = eligible.slice(0, limits.remaining);
		// Reservations decide which tasks fit. Run those tasks newest first.
		selected.sort((a: any, b: any) => b.missedAt.getTime() - a.missedAt.getTime());
		let next = selected.length;
		const waiting = [];
		const overdue = [];
		for (const entry of selected) {
			if (entry.task.action !== "shell" && mustWait(entry.task, ctx)) waiting.push(entry);
			else overdue.push(entry);
		}
		limits.waiting = new Set(waiting.map(({ task }: any) => task.id));
		if (isHeldAfterRestore()) overdue.sort((a: any, b: any) => Number(a.task.action === "shell") - Number(b.task.action === "shell"));
		if (overdue.length === 0 || !isSessionActive(ctx, generation)) return;

		// One that finds its command still running is selected again on each refresh.
		const announced = overdue.map(({ task, missedAt }: any) => `${task.id} ${missedAt.toISOString()}`).join();
		if (ctx.hasUI && announced !== announcedCatchUp) {
			ctx.ui.notify(
				`Catching up ${overdue.length} missed cron task(s) (window ${limits.windowHours}h, limit ${limits.maxFire})`,
				"info",
			);
		}
		announcedCatchUp = announced;

		limits.running = true;
		try {
			// Recheck deferred prompts after the commands, even when the hold
			// began partway through this batch. Never block the next refresh.
			for (const batch of [overdue, waiting]) {
				for (const entry of batch) {
					if (!isSessionActive(ctx, generation)) return;
					const { task, missedAt } = entry;
					if (task.action !== "shell" && mustWait(task, ctx)) {
						limits.waiting.add(task.id);
						if (batch === overdue) waiting.push(entry);
						continue;
					}
					const claimed = await fireTask(task.id, ctx, generation, {
						// Cron tasks always have nextRun; dueAt covers state from older releases.
						/* node:coverage ignore next */
						expectedNextRun: task.nextRun ?? task.dueAt,
						occurrence: missedAt.toISOString(),
					});
					// An unavailable command lock costs no slot. Try the next task in
					// this batch before its window closes, keeping waiting prompts' slots.
					if (claimed === COMMAND_BUSY) {
						if (next < eligible.length) overdue.push(eligible[next++]);
					} else if (claimed) limits.remaining--;
				}
			}
		} finally {
			limits.running = false;
		}
	}

	function recordMessage(
		content: string,
		details?: Record<string, any>,
		options: Parameters<ExtensionAPI["sendMessage"]>[1] = { triggerTurn: false },
	): void {
		pi.sendMessage(
			{
				customType: "scheduled-task",
				content,
				display: true,
				details,
			},
			options,
		);
	}

	// Wakes are only sent to an idle session (busy-turn wakes are held), so this
	// starts a new turn. Never send them as user text: Pi moves queued user
	// messages into the editor on abort and Alt+Up.
	//
	// pi.sendMessage returns nothing, and when Pi fails to prepare the run it
	// reports the error without telling the extension. Only the message_start
	// that carries this attempt ID proves the turn started. Until then the wake
	// is "dispatching"; it is not sent again, since it may still start.
	function sendWake(
		attemptId: string,
		content: string,
		details?: Record<string, any>,
		options: Parameters<ExtensionAPI["sendMessage"]>[1] = { triggerTurn: true, deliverAs: "followUp" },
	): void {
		unsavedWakes.set(attemptId, false);
		try {
			recordMessage(content, { ...details, attemptId }, options);
		} catch (error) {
			unsavedWakes.delete(attemptId);
			throw error;
		}
	}

	// Call inside the transaction that saves a sent wake: a turn that starts
	// later finds the saved entry and confirms it in a transaction of its own.
	function takeSentWakeDisposition(attemptId: string): "delivered" | "dispatching" {
		const started = unsavedWakes.get(attemptId);
		unsavedWakes.delete(attemptId);
		return started ? "delivered" : "dispatching";
	}

	function confirmWakeStarted(attemptId: string, ctx: ExtensionContext): void {
		if (unsavedWakes.has(attemptId)) {
			unsavedWakes.set(attemptId, true);
			return;
		}
		// Not awaited, so the turn does not wait for the store lock.
		startedWakes.add(attemptId);
		void saveSentWakes(ctx);
	}

	function saveWakeOutcome(current: ScheduledTask[], wakes: PendingWake[], attemptId: string): void {
		const outcome = unsavedOutcomes.get(attemptId);
		// Another transaction saved it while this one waited for the lock.
		if (!outcome) return;
		if (outcome.disposition === "dispatching") outcome.disposition = takeSentWakeDisposition(attemptId);
		removeWake(wakes, attemptId);
		const task = current.find((candidate) => candidate.id === outcome.taskId);
		for (const run of [task?.result, ...(task?.history ?? [])]) {
			if (run?.attemptId !== attemptId) continue;
			run.wakeDisposition = outcome.disposition;
			if (outcome.wakeError) run.wakeError = outcome.wakeError;
		}
	}

	// What cannot be saved stays in startedWakes and unsavedOutcomes, and the
	// refresh loop and shutdown try again. Callers share one attempt, because each
	// can wait for the store lock until it gives up. As with interrupted notices,
	// leave snapshot reconciliation to refreshFromStore.
	function saveSentWakes(ctx: ExtensionContext): Promise<void> {
		if (startedWakes.size === 0 && unsavedOutcomes.size === 0) return Promise.resolve();
		sentWakesSave ??= runInBackground(async () => {
			try {
				while (startedWakes.size > 0 || unsavedOutcomes.size > 0) {
					const started = [...startedWakes];
					const outcomes = [...unsavedOutcomes.keys()];
					await store.transact((current: ScheduledTask[], wakes: PendingWake[]) => {
						for (const attemptId of outcomes) saveWakeOutcome(current, wakes, attemptId);
						for (const task of current) {
							for (const run of [task.result, ...(task.history ?? [])]) {
								if (started.includes(run?.attemptId) && run.wakeDisposition === "dispatching") run.wakeDisposition = "delivered";
							}
						}
					});
					for (const attemptId of started) startedWakes.delete(attemptId);
					for (const attemptId of outcomes) unsavedOutcomes.delete(attemptId);
				}
				sentWakesFailureShown = false;
			} catch (error) {
				if (sentWakesFailureShown) return;
				sentWakesFailureShown = true;
				throw error;
			} finally {
				sentWakesSave = undefined;
			}
		}, ctx, sessionGeneration, "Failed to record scheduled wake delivery");
		return sentWakesSave;
	}

	// Pi waits for shutdown handlers, so a locked store must not hold up quitting.
	async function waitBeforeShutdown(...saves: Promise<void>[]): Promise<void> {
		let deadline: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(saves),
			new Promise((resolve) => { deadline = setTimeout(resolve, SHUTDOWN_SAVE_TIMEOUT_MS); }),
		]);
		clearTimeout(deadline);
	}

	// Pi looks idle while it prepares the user's prompt, but a turn started then
	// makes it reject the user's text.
	function canStartTurn(ctx: ExtensionContext): boolean {
		return ctx.isIdle() && !isTurnBlocked(ctx) && !isSingleShot(ctx);
	}

	function canDeliverWakeNow(ctx: ExtensionContext, duringDrain = false): boolean {
		return canStartTurn(ctx) && heldWakes.length === 0 && (duringDrain || (!drainingHeldWakes && !wakeDrainTimer));
	}

	async function persistWakeDisposition(
		taskId: string,
		attemptId: string,
		wakeDisposition: string,
		wakeError?: string,
	): Promise<void> {
		unsavedOutcomes.set(attemptId, { taskId, disposition: wakeDisposition, wakeError });
		await transactTasks((current, wakes) => saveWakeOutcome(current, wakes, attemptId));
		unsavedOutcomes.delete(attemptId);
	}

	function discardWakes(current: ScheduledTask[], wakes: PendingWake[], dropped: PendingWake[], disposition: "session-suppressed" | "expired" = "session-suppressed"): void {
		for (const wake of dropped) {
			removeWake(wakes, wake.attemptId);
			const persisted = current.find((candidate) => candidate.id === wake.taskId);
			const historyEntry = persisted?.history?.find((entry: any) => entry.attemptId === wake.attemptId);
			if (historyEntry?.wakeDisposition === "pending") historyEntry.wakeDisposition = disposition;
			if (persisted?.result?.attemptId === wake.attemptId && persisted.result.wakeDisposition === "pending") {
				persisted.result.wakeDisposition = disposition;
			}
		}
	}

	function orphaned(wake: PendingWake): boolean {
		// A matching PID alone does not identify a scheduler after a restart.
		if (wake.pid === process.pid) return !coordination.liveWakeOwners.has(wake.instanceId);
		return !coordination.isProcessAlive(wake);
	}

	function expirable(wake: PendingWake, now = Date.now()): boolean {
		// A live PID in another process proves nothing: isProcessAlive cannot always
		// tell that the OS gave a dead owner's PID to an unrelated program. Only
		// schedulers in this process are known to be alive. A scheduler elsewhere
		// that still holds the wake in memory delivers it anyway and records the
		// real outcome.
		const heldHere = wake.pid === process.pid && coordination.liveWakeOwners.has(wake.instanceId);
		return Date.parse(wake.createdAt) < now - PENDING_WAKE_TTL_MS && !heldHere;
	}

	function expireOldWakes(current: ScheduledTask[], wakes: PendingWake[]): void {
		const now = Date.now();
		discardWakes(current, wakes, wakes.filter(wake => expirable(wake, now)), "expired");
	}

	async function recoverWakes(snapshot: PendingWake[], ctx: ExtensionContext, generation: number): Promise<void> {
		const sessionFile = currentSessionFile(ctx);
		const available = (wake: PendingWake) => !isSingleShot(ctx) && wake.sessionFile === sessionFile && orphaned(wake)
			&& !unsavedOutcomes.has(wake.attemptId);
		// The periodic refresh also expires old wakes nobody here can recover,
		// such as one of a session that is not opened again.
		if (!snapshot.some(wake => available(wake) || expirable(wake))) return;
		// Recheck under the shared lock. Only the winning process queues these
		// records, and another process may take over if it exits before ack.
		const { result: claimed } = await store.transact((current: ScheduledTask[], wakes: PendingWake[]) => {
			if (!isSessionActive(ctx, generation) || currentSessionFile(ctx) !== sessionFile) return [];
			expireOldWakes(current, wakes);
			const owned = wakes.filter(available);
			for (const wake of owned) {
				Object.assign(wake, wakeOwner);
			}
			return owned;
		});
		if (!claimed.length) return;
		if (!isSessionActive(ctx, generation)) {
			// Otherwise the next instance recovers them, as this one is gone.
			if (!keepUnsentWakes) await transactTasks((current, wakes) => discardWakes(current, wakes, claimed));
			return;
		}
		for (const wake of claimed) {
			// 0.11.1 saved command output with its control codes.
			enqueueHeldWake(wake.action === "shell" ? { ...wake, content: plainText(wake.content) } : wake, ctx, generation);
		}
	}

	function enqueueHeldWake(wake: PendingWake, ctx: ExtensionContext, generation: number): void {
		heldWakes.push(wake);
		if (canStartTurn(ctx) && !drainingHeldWakes) scheduleWakeDrain(ctx, generation);
	}

	function scheduleWakeDrain(ctx: ExtensionContext, generation = sessionGeneration): void {
		if (!isSessionActive(ctx, generation)) return;
		if (heldWakes.length === 0 && !deferredInterruptedWake) return;
		if (drainingHeldWakes) {
			drainRequestedWhileDraining = true;
			return;
		}
		if (wakeDrainTimer) return;
		// Defer one macrotask so Pi finishes unwinding agent_end / agent_settled
		// (including deferred settled actions and immediate abort retries)
		// before checking ctx.isIdle().
		wakeDrainTimer = setTimeout(() => {
			wakeDrainTimer = undefined;
			void runInBackground(
				() => drainHeldWakes(ctx, generation),
				ctx,
				generation,
				"Failed to deliver held scheduled wake",
			);
		}, 0);
	}

	async function drainHeldWakes(ctx: ExtensionContext, generation: number): Promise<void> {
		if (drainingHeldWakes || !isSessionActive(ctx, generation) || !canStartTurn(ctx)) return;
		drainingHeldWakes = true;
		drainRequestedWhileDraining = false;
		let delivered = false;
		try {
			while (heldWakes.length > 0 && isSessionActive(ctx, generation) && canStartTurn(ctx)) {
				// Session changes empty the queue, so every held wake is from this generation.
				const next = heldWakes.shift()!;
				let disposition = "dispatching";
				let wakeError: string | undefined;
				try {
					sendWake(next.attemptId, next.content, next.details, next.action === "message" ? { triggerTurn: true } : undefined);
					delivered = true;
					lastHeldWakeDispatchedAt = Date.now();
				} catch (error: any) {
					disposition = "failed";
					wakeError = String(error?.message ?? error).slice(0, 1000);
					try {
						if (next.fallback) recordMessage(next.fallback);
					} catch {
						// The failure is already recorded in history; keep draining.
					}
				}
				await persistWakeDisposition(next.taskId, next.attemptId, disposition, wakeError);
				// Deliver at most one wake per idle transition so remaining held wakes
				// wait for the new turn to settle instead of entering Pi's queue.
				if (delivered) break;
			}
			if (!delivered && deferredInterruptedWake && isSessionActive(ctx, generation) && canStartTurn(ctx)) {
				await deliverInterruptedNotices(ctx, generation, () => canDeliverWakeNow(ctx, true));
			}
		} finally {
			drainingHeldWakes = false;
			// A wake held in the meantime kept an interrupted notice from being sent.
			if (drainRequestedWhileDraining || (!delivered && heldWakes.length > 0)) {
				drainRequestedWhileDraining = false;
				scheduleWakeDrain(ctx, generation);
			}
		}
	}

	async function deliverInterruptedNotices(
		ctx: ExtensionContext,
		generation: number,
		mayWake = () => canDeliverWakeNow(ctx),
	): Promise<void> {
		// Callers check the session first; the store await is where it can end (covered below).
		/* node:coverage ignore next */
		if (!isSessionActive(ctx, generation)) return;
		const sessionFile = currentSessionFile(ctx);
		if (!sessionFile) return;
		const forOwner = (entry: any) => entry.outcome?.status === "interrupted"
			&& entry.ownerSessionFile === sessionFile && entry.wakeDisposition === "pending";
		if (!tasks.some((task) => task.history?.some(forOwner))) {
			deferredInterruptedWake = false;
			return;
		}

		// Claim under the shared lock before sending. Once dispatch starts, never
		// replay an ambiguous delivery after a crash (the agent may already be awake).
		// Leave snapshot reconciliation to refreshFromStore; these bookkeeping
		// writes must not hide an unrelated task change from the timer refresh.
		const { result: { notices: claimed, hasDeferredWake } } = await store.transact((current: ScheduledTask[]) => {
			const notices: { task: ScheduledTask; attemptId: string; instruction?: string }[] = [];
			let claimedWake = false;
			let hasDeferredWake = false;
			// The session can end while this waits for the store lock.
			if (!isSessionActive(ctx, generation)) return { notices, hasDeferredWake };
			for (const task of current) {
				for (const entry of task.history?.filter(forOwner) ?? []) {
					const stillRelevant = task.action === "shell" && task.type === "once"
						&& (task.status === "failed" || task.status === "expired")
						&& task.result?.interrupted === true && task.result.attemptId === entry.attemptId
						&& task.result.executionRevision === task.executionRevision;
					if (!stillRelevant) {
						entry.wakeDisposition = "suppressed";
						if (task.result?.attemptId === entry.attemptId) task.result.wakeDisposition = entry.wakeDisposition;
						continue;
					}
					const instruction = core.shouldWakeForInterruptedShell(task)
						? core.selectShellFollowUpPrompt(task, { ok: false })
						: undefined;
					if (instruction && (claimedWake || !mayWake())) {
						// Leave waking notices pending on disk while busy so abort cannot
						// drop them into the editor and they still survive a restart.
						hasDeferredWake = true;
						continue;
					}
					entry.wakeDisposition = "dispatching";
					if (task.result?.attemptId === entry.attemptId) task.result.wakeDisposition = entry.wakeDisposition;
					if (instruction) claimedWake = true;
					notices.push({ task, attemptId: entry.attemptId, instruction });
				}
			}
			return { notices, hasDeferredWake };
		});
		deferredInterruptedWake = hasDeferredWake;
		if (claimed.length === 0) return;

		const outcomes = claimed.map(({ task, attemptId, instruction }) => {
			// Nothing is sent if the session ended or became busy between the claim
			// and here; leave it available for when its owner is idle.
			if (!isSessionActive(ctx, generation) || currentSessionFile(ctx) !== sessionFile || (instruction && !canStartTurn(ctx))) {
				if (instruction) deferredInterruptedWake = true;
				return { id: task.id, attemptId, disposition: "pending" };
			}
			try {
				const message = [
					`[Scheduled task ${task.id} interrupted]`,
					`Name: ${taskLabel(task)}`,
					`Command: ${task.command}`,
					"The scheduler did not receive a result before the execution was interrupted. The command was not retried and may already have had effects.",
				].join("\n");
				if (instruction) {
					sendWake(attemptId, `${message}\n\nFollow-up instruction:\n${instruction}`);
					lastHeldWakeDispatchedAt = Date.now();
				} else {
					recordMessage(message, undefined, { triggerTurn: false });
				}
				return { id: task.id, attemptId, disposition: instruction ? "dispatching" : "notified" };
			} catch (error: any) {
				return { id: task.id, attemptId, disposition: "failed", error: String(error?.message ?? error).slice(0, 1000) };
			}
		});
		const started: string[] = [];
		const saved = store.transact((current: ScheduledTask[]) => {
			for (const { id, attemptId, disposition, error } of outcomes) {
				const task = current.find((candidate) => candidate.id === id);
				const entry = task?.history?.find((run: any) => run.attemptId === attemptId);
				// Only reachable if another process finished this notice while we were sending.
				/* node:coverage ignore next */
				if (entry?.wakeDisposition !== "dispatching") continue;
				const outcome = disposition === "dispatching" ? takeSentWakeDisposition(attemptId) : disposition;
				if (outcome === "delivered") started.push(attemptId);
				entry.wakeDisposition = outcome;
				if (error) entry.wakeError = error;
				if (task?.result?.attemptId === attemptId) {
					task.result.wakeDisposition = outcome;
					if (error) task.result.wakeError = error;
				}
			}
		});
		try {
			await saved;
		} catch (error) {
			// The claim already saved these as dispatching, so their start can be
			// confirmed without this transaction.
			for (const { attemptId } of outcomes) {
				if (started.includes(attemptId) || takeSentWakeDisposition(attemptId) === "delivered") startedWakes.add(attemptId);
			}
			throw error;
		}
	}

	async function executeTask(
		task: ScheduledTask,
		ctx: ExtensionContext,
		attemptId: string,
		signal: AbortSignal,
	): Promise<Record<string, any>> {
		if (task.action === "notify") {
			const message = task.message ?? "Scheduled reminder";
			if (ctx.hasUI) ctx.ui.notify(message, "info");
			recordMessage(`🔔 ${message}`, { task });
			return { ok: true, delivered: "notify", wakeReason: "notify", wakeDisposition: "not-requested" };
		}

		if (task.action === "prompt") {
			if (!canDeliverWakeNow(ctx)) {
				return { ok: true, delivered: "prompt", wakeReason: "prompt", wakeDisposition: "pending" };
			}
			const prompt = `${scheduledPromptHeader(task)}${task.prompt}`;
			sendWake(attemptId, prompt);
			return { ok: true, delivered: "prompt", wakeReason: "prompt", wakeDisposition: "dispatching" };
		}

		if (task.action === "message") {
			const message = task.message ?? "Scheduled message";
			const triggerTurn = task.triggerTurn !== false;
			if (triggerTurn && !canDeliverWakeNow(ctx)) {
				return { ok: true, delivered: "message", triggerTurn: true, wakeReason: "message", wakeDisposition: "pending" };
			}
			if (triggerTurn) sendWake(attemptId, `⏰ ${message}`, { task }, { triggerTurn });
			else recordMessage(`⏰ ${message}`, { task });
			return { ok: true, delivered: "message", triggerTurn, wakeReason: "message", wakeDisposition: triggerTurn ? "dispatching" : "not-requested" };
		}

		// Actions are validated on create and load, so only shell is left here.
		/* node:coverage ignore next */
		if (task.action !== "shell") throw new Error(`Unsupported scheduled action: ${task.action}`);
		const cwd = task.cwd || ctx.cwd;
		const timeout = task.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
		if (ctx.hasUI && !core.isShellTaskQuiet(task)) ctx.ui.notify(`Running scheduled command: ${core.taskSummary(task)}`, "info");

		// fireTask checks the signal right before calling this, with no await in between.
		const result = await pi.exec("bash", ["-lc", task.command], { cwd, timeout, signal });
		const wakeOnChangeFingerprint = core.shellResultFingerprint({
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			code: result.code,
			killed: result.killed,
		});
		const shellResult: Record<string, any> = {
			ok: result.code === 0 && result.killed !== true,
			command: task.command,
			cwd,
			timeoutMs: timeout,
			code: result.code,
			killed: result.killed,
			wakeOnChangeFingerprint,
			stdout: truncateMiddle(plainText(result.stdout), MAX_STORED_OUTPUT_CHARS),
			stderr: truncateMiddle(plainText(result.stderr), MAX_STORED_OUTPUT_CHARS),
			// New and normalized shell tasks always have wakeOn; covers hand-edited state.
			/* node:coverage ignore next */
			wakeReason: task.wakeOn ?? "never",
			wakeDisposition: "suppressed",
		};

		return shellResult;
	}

	// Tells whether this scheduler ran the task.
	async function fireTask(
		taskId: string,
		ctx: ExtensionContext,
		generation = sessionGeneration,
		claimOptions?: { expectedNextRun?: string; occurrence?: string },
	): Promise<boolean | typeof COMMAND_BUSY> {
		if (!isSessionActive(ctx, generation) || isFiring(taskId)) return false;

		firing.add(taskId);
		const attemptId = randomUUID();
		// Listed before the claim is visible to others. listedAt is the last revision
		// that was seen to list the attempt, and claim the claimed task until its
		// outcome is saved.
		const attempt = { stateFile: STATE_FILE, taskId, controller: new AbortController(), listedAt: undefined, claim: undefined, finished: false };
		coordination.liveAttempts.set(attemptId, attempt);
		let task: ScheduledTask | undefined;
		let fallbackCwd: string | undefined;
		let rescheduleImmediately = true;
		let releaseCommand: (() => Promise<void>) | undefined;
		try {
			// Completion can outlive this context. Capture values before any await.
			fallbackCwd = ctx.cwd;
			// Even repeated restores cannot postpone this attempt forever.
			// The command lease still prevents overlap after the grace period.
			let deadline = performance.now() + RESTORED_HOLD_MS;
			const shouldWait = () => isSessionActive(ctx, generation)
				&& mustWait(tasks.find((item) => item.id === taskId), ctx, deadline);
			// Claim under the shared state lock. Other Pi processes may have armed the
			// same cwd/global task, but only one can transition it to running.
			const claim = () => transactTasks(async (current) => {
				const candidate = current.find((item) => item.id === taskId);
				if (!candidate || candidate.enabled === false || candidate.status !== "pending" || candidate.runOwner?.stopRequested === true) return undefined;
				if (!taskRunsHere(candidate, ctx)) return undefined;
				// This transaction can be the first to see a restored state.
				if (candidate.action === "shell" && isHeldAfterRestore(deadline)) return undefined;
				// Pending tasks always have nextRun; dueAt and the empty string cover older state.
				/* node:coverage ignore next */
				const persistedNextRun = candidate.nextRun ?? candidate.dueAt;
				if (claimOptions?.expectedNextRun && persistedNextRun !== claimOptions.expectedNextRun) return undefined;
				/* node:coverage ignore next */
				const dueAt = Date.parse(claimOptions?.occurrence ?? persistedNextRun ?? "");
				if (!Number.isFinite(dueAt) || dueAt > Date.now()) return undefined;
				// Lock acquisition can outlast the deadline. Check again at the
				// actual claim and release before any retry against restored state.
				let claimedAt = new Date();
				if (candidate.action === "shell" && core.canClaimTask(candidate, claimedAt)) {
					releaseCommand = await store.tryLockCommand(taskId);
					lockFailures.delete(taskId);
					if (!releaseCommand) throw COMMAND_BUSY;
					claimedAt = new Date();
				}
				if (!core.canClaimTask(candidate, claimedAt)) {
					await releaseCommand?.();
					releaseCommand = undefined;
					core.expireOverdueTasks([candidate], claimedAt);
					return undefined;
				}
				if (claimOptions?.occurrence) {
					candidate.nextRun = claimOptions.occurrence;
					candidate.dueAt = claimOptions.occurrence;
				}
				core.markScheduledTaskRunning(current, candidate.id, claimedAt, {
					runOwner: { pid: process.pid, process: coordination.processIdentity, attemptId, sessionFile: currentSessionFile(ctx) },
				});
				return { ...candidate, runOwner: { ...candidate.runOwner } };
			});
			let busy: boolean;
			do {
				while (shouldWait()) await nextRecheck();
				if (!isSessionActive(ctx, generation)) return false;
				busy = false;
				try {
					task = await claim();
				} catch (error: any) {
					if (error?.commandLock) {
						// Leave the command pending. Cron can use the slot for another task.
						rescheduleImmediately = false;
						rescheduleAfterRefresh = true;
						if (lockFailures.get(taskId) !== error.message) {
							lockFailures.set(taskId, error.message);
							await runInBackground(() => { throw error; }, ctx, generation, `Scheduled task ${taskId} has not started`);
						}
						return claimOptions ? COMMAND_BUSY : false;
					}
					if (error !== COMMAND_BUSY) throw error;
					busy = true;
					// The next refresh catches up a missed cron run again. Any other
					// task waits here, because a cron timer only looks ahead.
					if (claimOptions) return COMMAND_BUSY;
					if (!isSessionActive(ctx, generation)) return false;
					await nextRecheck();
					// The lock can disappear in a restore, so its owner needs the time again.
					deadline = performance.now() + RESTORED_HOLD_MS;
				}
			} while (busy || (!task && shouldWait()));
			if (!task) return false;
			attempt.claim = task;

			if (!isSessionActive(ctx, generation)) {
				await transactTasks((current) => {
					const persisted = current.find((candidate) => candidate.id === taskId);
					if (persisted?.runOwner?.attemptId !== attemptId) return;
					attempt.claim = undefined;
					if (task?.action === "shell" && shellAttemptStopped(persisted, attemptId)) {
						core.markScheduledTaskCompleted(current, persisted.id, new Date(), { wakeDisposition: "not-requested" });
						return;
					}
					persisted.status = "pending";
					persisted.lastStatus = "error";
					persisted.lastError = "Scheduled task start was cancelled because the Pi session changed";
					delete persisted.runOwner;
					delete persisted.startedAt;
				});
				return false;
			}

			const { signal } = attempt.controller;
			// Do not even start it when the latest state does not list the attempt.
			// The installed tasks can be from before the claim.
			if (attempt.listedAt === undefined) attempt.controller.abort();
			let result: Record<string, any>;
			try {
				updateStatus(ctx);
				result = task.action === "shell" && signal.aborted ? { ok: false } : await executeTask(task, ctx, attemptId, signal);
			} finally {
				attempt.finished = true;
			}
			result.attemptId = attemptId;
			let publishShellResult = false;
			let quietShellResult = false;
			let outcomeNotice: { level: "info" | "warning"; message: string } | undefined;
			let wakeRequested = false;
			let wake: PendingWake | undefined;
			await transactTasks((current, wakes) => {
				if (result.wakeDisposition === "dispatching") result.wakeDisposition = takeSentWakeDisposition(attemptId);
				const persisted = current.find((candidate) => candidate.id === taskId);
				if (persisted?.runOwner?.attemptId !== attemptId) return;
				const owner = {
					taskId, attemptId, sessionFile: persisted.runOwner.sessionFile, ...wakeOwner,
					createdAt: new Date().toISOString(),
				};
				// The current configuration wins over the snapshot that launched the
				// command, including A -> B -> A edits while it was running.
				result.superseded = persisted.executionRevision !== task?.executionRevision
					|| persisted.action !== task?.action || persisted.command !== task?.command
					|| (persisted.cwd ?? fallbackCwd) !== (task?.cwd ?? fallbackCwd);
				if (task?.action === "shell" && !result.superseded
					&& !shellAttemptStopped(persisted, attemptId) && persisted.status === "running") {
					publishShellResult = isSessionActive(ctx, generation);
					const wakeAllowed = publishShellResult || (keepUnsentWakes && Boolean(owner.sessionFile));
					quietShellResult = core.isShellTaskQuiet(persisted);
					// Read before markScheduledTaskCompleted appends this run to the history.
					if (quietShellResult) outcomeNotice = core.quietShellOutcomeNotice(persisted, result);
					result.wakeReason = persisted.wakeOn ?? "never";
					result.wakeDisposition = wakeAllowed ? "suppressed" : "session-suppressed";
					if (!publishShellResult) result.outputSuppressed = true;
					if (persisted.wakeOn !== "change") {
						wakeRequested = core.shouldWakeForShellResult(persisted, result);
					} else if (task.wakeOn === "change" && result.wakeOnChangeFingerprint
						&& persisted.wakeOnChangeRevision === task.wakeOnChangeRevision) {
						wakeRequested = core.shouldWakeForShellResult(persisted, result);
						persisted.lastResultFingerprint = result.wakeOnChangeFingerprint;
						persisted.wakeOnChangeKey = `${task.command ?? ""}\0${task.cwd ?? fallbackCwd}`;
					}
					if (wakeRequested && wakeAllowed) {
						const instruction = core.selectShellFollowUpPrompt(persisted, result);
						result.wakeDisposition = "no-followup";
						if (instruction) {
							result.wakeDisposition = "pending";
							wake = {
								...owner, action: "shell",
								content: shellResultPrompt(persisted, result, instruction, fallbackCwd),
								details: shellWakeDetails(persisted, result, instruction),
								fallback: shellFinishedText(taskId, result, task),
							};
						}
					}
				} else if ((task?.action === "prompt" || task?.action === "message") && result.wakeDisposition === "pending") {
					if (result.superseded || persisted.status !== "running") {
						result.wakeDisposition = "suppressed";
					} else if (!isSessionActive(ctx, generation) && !(keepUnsentWakes && owner.sessionFile)) {
						result.wakeDisposition = "session-suppressed";
					} else {
						const snapshot = { ...persisted };
						if (task.action === "prompt") {
							const prompt = `${scheduledPromptHeader(snapshot)}${snapshot.prompt}`;
							wake = { ...owner, action: "prompt", content: prompt };
						} else {
							const message = snapshot.message ?? "Scheduled message";
							wake = { ...owner, action: "message", content: `⏰ ${message}`, details: { task: snapshot } };
						}
					}
				}
				if (wake?.sessionFile) wakes.push(wake);
				core.markScheduledTaskCompleted(current, persisted.id, new Date(), result, { ok: result.ok !== false });
			});
			attempt.claim = undefined;
			// Publish only after completion and the replayable payload commit together.
			let wakeSent = false;
			if (wake) {
				if (!isSessionActive(ctx, generation)) {
					if (!(keepUnsentWakes && wake.sessionFile)) await persistWakeDisposition(taskId, attemptId, "session-suppressed");
					return true;
				}
				if (wake.action !== "shell" || !canDeliverWakeNow(ctx)) {
					enqueueHeldWake(wake, ctx, generation);
					return true;
				}
				try {
					sendWake(attemptId, wake.content, wake.details);
					result.wakeDisposition = "dispatching";
					wakeSent = true;
				} catch (error: any) {
					result.wakeDisposition = "failed";
					result.wakeError = String(error?.message ?? error).slice(0, 1000);
				}
				await persistWakeDisposition(taskId, attemptId, result.wakeDisposition, result.wakeError);
			}
			if (publishShellResult && !wakeSent && (!quietShellResult || Boolean(wake)) && isSessionActive(ctx, generation)) {
				void runInBackground(() => recordMessage(shellFinishedText(taskId, result, task!), { task, result }),
					ctx, generation, `Failed to display scheduled command ${taskId} result`);
			} else if (publishShellResult && !wake && outcomeNotice && ctx.hasUI && isSessionActive(ctx, generation)) {
				const notice = outcomeNotice;
				void runInBackground(() => ctx.ui.notify(notice.message, notice.level),
					ctx, generation, `Failed to show scheduled command ${taskId} outcome`);
			}
		} catch (error: any) {
			// If even failure persistence fails, the background boundary will
			// request a retry on the next refresh rather than rearm at delay zero.
			rescheduleImmediately = false;
			let failedTask: ScheduledTask | undefined;
			await transactTasks((current) => {
				const persisted = current.find((candidate) => candidate.id === taskId);
				if (persisted?.runOwner?.attemptId !== attemptId) return;
				const superseded = persisted.executionRevision !== task?.executionRevision
					|| persisted.action !== task?.action || persisted.command !== task?.command
					|| (persisted.cwd ?? fallbackCwd) !== (task?.cwd ?? fallbackCwd);
				const publishFailure = !superseded && (task?.action !== "shell" || !shellAttemptStopped(persisted, attemptId));
				core.markScheduledTaskFailed(current, persisted.id, new Date(), error, { superseded });
				if (publishFailure) failedTask = { ...persisted };
			});
			if (!task) {
				// The claim would only fail again at once, so report it and wait for a refresh.
				await runInBackground(() => { throw error; }, ctx, generation, `Scheduled task ${taskId} failed`);
				return false;
			}
			rescheduleImmediately = true;
			if (failedTask && isSessionActive(ctx, generation)) {
				const message = `Scheduled task ${taskId} failed: ${error?.message ?? String(error)}`;
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				recordMessage(`⚠️ ${message}`, { task: failedTask, error: error?.message ?? String(error) });
			}
		} finally {
			await releaseCommand?.();
			firing.delete(taskId);
			// If the outcome could not be saved, normal interrupted-run recovery
			// clears the attempt once storage becomes available.
			coordination.liveAttempts.delete(attemptId);
			if (activeCtx && rescheduleImmediately) rescheduleAll(sessionGeneration);
		}
		return Boolean(task);
	}

	async function createAndSchedule(input: Record<string, any>, ctx: ExtensionContext): Promise<ScheduledTask> {
		const scope = input.scope ?? "session";
		const sessionFile = scope === "session" ? currentSessionFile(ctx) : undefined;
		if (scope === "session" && !sessionFile) {
			throw new Error("Session-scoped tasks require a persisted Pi session; use scope 'cwd' or 'global' instead");
		}
		const task = await transactTasks((current) => {
			const created = core.createScheduledTask(
				{
					...input,
					schedule: input.schedule ?? input.when ?? input.whenText,
					cwd: input.cwd ?? ctx.cwd,
					scope,
					...(scope === "cwd" && { scopeCwd: ctx.cwd }),
					sessionFile,
				},
				new Date(),
			);
			current.push(created);
			return created;
		});
		rescheduleAll();
		return task;
	}

	function parseCommandTask(args: string, ctx: ExtensionContext): Record<string, any> {
		const parsed = core.splitScheduleCommand(args, new Date());
		const base: Record<string, any> = {
			action: parsed.action,
			type: parsed.type,
			schedule: parsed.schedule,
			cwd: ctx.cwd,
		};
		if (parsed.action === "prompt") return { ...base, prompt: parsed.payload };
		if (parsed.action === "shell") return { ...base, command: parsed.payload };
		return { ...base, message: parsed.payload };
	}

	function cleanupVisibleTasks(current: ScheduledTask[], ctx: ExtensionContext): ScheduledTask[] {
		const removable = current
			.filter((task) => taskBelongsToSession(task, ctx))
			.filter((task) => task.enabled === false || ["fired", "cancelled", "failed"].includes(task.status));
		const removableIds = new Set(removable.map((task) => task.id));
		current.splice(0, current.length, ...current.filter((task) => !removableIds.has(task.id)));
		for (const task of removable) clearHandle(task.id);
		return removable;
	}

	async function mutateVisibleTask(
		ctx: ExtensionContext,
		id: string,
		mutator: (visible: ScheduledTask[], unlisted: ScheduledTask[], current: ScheduledTask[]) => ScheduledTask,
	): Promise<ScheduledTask> {
		const task = await transactTasks((current) => {
			const visible = current.filter((candidate) => taskBelongsToSession(candidate, ctx));
			return mutator(visible, unlistedTasks(current, ctx), current);
		});
		// The state does not tell this process to stop a command that it does not list.
		if (task.runOwner?.stopRequested) coordination.liveAttempts.get(task.runOwner.attemptId)?.controller.abort();
		rescheduleAll();
		return task;
	}

	function removeVisibleTask(visible: ScheduledTask[], unlisted: ScheduledTask[], current: ScheduledTask[], id: string): ScheduledTask {
		const removed = core.removeScheduledTask([...visible, ...unlisted], id);
		return unlisted.includes(removed) ? core.cancelScheduledTask(unlisted, removed.id) : core.removeScheduledTask(current, removed.id);
	}

	// A command that this process still runs can belong to an earlier state of the task.
	function forgetTask(id: string): void {
		clearHandle(id);
		for (const { stateFile, claim, controller } of coordination.liveAttempts.values()) {
			if (stateFile === STATE_FILE && claim?.id === id) controller.abort();
		}
	}

	pi.registerMessageRenderer("scheduled-task", (message, options, theme) => {
		if (message.details?.kind === "shell-wake") {
			return renderShellWakeMessage(message, options, theme);
		}
		let text = `${theme.fg("accent", theme.bold("scheduled"))} ${plainText(message.content)}`;
		// These only link the message to its run.
		const details = JSON.stringify(message.details ?? {}, (key, value) =>
			["attemptId", "runAttemptId", "runOwner"].includes(key) ? undefined
				: typeof value === "string" ? plainText(value) : value, 2);
		if (options.expanded && details !== "{}") text += `\n${theme.fg("dim", details)}`;
		return new Text(text, 0, 0);
	});

	// Pi emits this after the session_start handlers of all extensions.
	pi.on("resources_discover", (event, ctx) => {
		if (event.reason === "reload") return;
		const session = sessionOf(ctx);
		if (isLaunching(session) && !isHeldForPrompt(session)) holdWakesForPrompt(ctx, STARTUP_PROMPT_HOLD_MS);
		coordination.launches.set(session, 0);
	});

	pi.on("input", (event, ctx) => {
		// Input for a running turn is queued into it and starts no turn of its own.
		if (!isReplaced(ctx) && !ctx.isIdle()) return;
		// Another extension can send a message before Pi sends its first prompt.
		if (event.source !== "extension") coordination.launches.set(sessionOf(ctx), 0);
		// Another extension can handle the input without a turn, so do not wait forever.
		holdWakesForPrompt(ctx, PROMPT_HOLD_MS);
	});

	pi.on("agent_start", (_event, ctx) => {
		releasePromptHold(ctx);
		lastHeldWakeDispatchedAt = undefined;
	});

	pi.on("message_start", (event, ctx) => {
		const message: any = event.message;
		if (message.role !== "custom" || message.customType !== "scheduled-task" || !message.details?.attemptId) return;
		confirmWakeStarted(message.details.attemptId, ctx);
	});

	for (const eventName of ["agent_settled", "agent_end", "session_compact", "session_compact_failed"] as const) {
		pi.on(eventName as any, (_event: any, ctx: ExtensionContext) => {
			lastHeldWakeDispatchedAt = undefined;
			scheduleWakeDrain(ctx, sessionGeneration);
		});
	}

	pi.on("session_start", async (event, ctx) => {
		// Pi goes on with its launch, and the context may not throw yet.
		if (endedUnstarted || isReplaced(ctx)) return;
		coordination.liveWakeOwners.add(instanceId);
		activeCtx = ctx;
		sessionManager = ctx.sessionManager;
		const generation = ++sessionGeneration;
		clearWakeDrainTimer();
		if (event?.reason === "startup") coordination.launches.set(ctx.sessionManager, Infinity);
		const holdMs = (coordination.promptHolds.get(ctx.sessionManager) ?? 0) - performance.now();
		if (holdMs > 0 && ctx.isIdle()) holdWakesForPrompt(ctx, holdMs);
		else releasePromptHold(ctx);
		const droppedHeldWakes = heldWakes.splice(0);
		drainRequestedWhileDraining = false;
		deferredInterruptedWake = false;
		lastHeldWakeDispatchedAt = undefined;
		const catchUpOptions = core.parseCatchUpOptions(process.env);
		catchUp = { ...catchUpOptions, remaining: catchUpOptions.maxFire, running: false, waiting: new Set() };
		// Pi launch and /reload resolve the mode from the environment, then
		// widget.json; a session switch in the same process keeps the live mode.
		const switching = event?.reason === "new" || event?.reason === "resume" || event?.reason === "fork";
		const widgetPreference = (switching ? widgetStore.live() : undefined)
			?? core.parseWidgetPreference(process.env)
			?? await widgetStore.read()
			?? { enabled: true, collapsed: false };
		// Apply it before anything else can fail or supersede this start.
		widgetEnabled = widgetPreference.enabled;
		widgetCollapsed = widgetPreference.collapsed;
		widgetStore.remember(widgetPreference);
		const recovery = transactTasks((current, wakes) => {
			// Only this instance can have left an unacknowledged wake on a session switch.
			const leaked = wakes.filter(wake => wake.pid === process.pid && wake.instanceId === instanceId);
			discardWakes(current, wakes, [...droppedHeldWakes, ...leaked]);
			expireOldWakes(current, wakes);
			core.expireOverdueTasks(current, new Date());
			core.failMissedLastCrons(current.filter((task) => taskRunsHere(task, ctx)), new Date(), catchUpOptions);
			return { interrupted: core.recoverInterruptedTasks(current, new Date(), { isOwnerActive: isRunOwnerActive }), pending: wakes };
		});
		try {
			await recovery;
		} catch (error) {
			// The refresh loop recovers and arms the tasks once the store works again.
			if (isSessionActive(ctx, generation)) {
				rescheduleAfterRefresh = true;
				startWidgetTick(ctx, generation);
				startStateRefresh(generation);
			}
			throw error;
		}
		const { interrupted, pending } = await recovery;
		if (!isSessionActive(ctx, generation)) return;

		// The refresh loop retries recovery, so a store failure must not stop startup.
		await runInBackground(() => recoverWakes(pending, ctx, generation), ctx, generation, "Failed to recover pending scheduled wakes");
		if (!isSessionActive(ctx, generation)) return;
		if (interrupted.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`Recovered ${interrupted.length} task(s) interrupted before completion; recurring tasks were rescheduled`,
				"warning",
			);
		}

		rescheduleAll(generation);
		startWidgetTick(ctx, generation);
		startStateRefresh(generation);
		// A turn cannot start inside this handler. Follow-ups wait for the drain,
		// like recovered wakes.
		await runInBackground(() => deliverInterruptedNotices(ctx, generation, () => false), ctx, generation, "Failed to deliver interrupted task notice");
		scheduleWakeDrain(ctx, generation);
		runInBackground(() => catchUpOverdueCronTasks(ctx, generation), ctx, generation, "Failed to catch up missed cron tasks");
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (sessionGeneration === 0) endedUnstarted = true;
		const generation = ++sessionGeneration;
		// /reload keeps the session, so its next instance delivers what this one
		// could not. A single-shot session leaves that to the next one to open it.
		// Only the wakes of a session file are saved to be recovered.
		keepUnsentWakes = event?.reason === "reload" || isSingleShot(ctx);
		const droppedHeldWakes = heldWakes.splice(0).filter((wake) => !(keepUnsentWakes && wake.sessionFile));
		drainRequestedWhileDraining = false;
		deferredInterruptedWake = false;
		lastHeldWakeDispatchedAt = undefined;
		clearTimers();
		clearWakeDrainTimer();
		if (event?.reason === "reload") clearTimeout(promptHoldTimer);
		else releasePromptHold(ctx);
		const session = sessionOf(ctx);
		if (isLaunching(session) || (endedUnstarted && !coordination.launches.has(session))) coordination.launches.set(session, performance.now() + RELOADED_LAUNCH_MS);
		recheckWaitingTasks();
		stopWidgetTick();
		refreshLoop.stop();
		if (ctx.hasUI) {
			ctx.ui.setWidget("scheduler", undefined);
		}
		activeCtx = undefined;
		const suppressed = droppedHeldWakes.length === 0 ? Promise.resolve() : coordination.runInBackground(
			() => transactTasks((current, wakes) => discardWakes(current, wakes, droppedHeldWakes)),
			(error: any) => console.error(`Failed to mark held scheduled wakes suppressed on shutdown: ${error?.message ?? String(error)}`),
		);
		await waitBeforeShutdown(suppressed, saveSentWakes(ctx));
		// Last, so the teardown above stays synchronous: a reload starts a new
		// store with its own queue, and it must read the last click.
		await widgetStore.flush();
		if (generation === sessionGeneration) coordination.liveWakeOwners.delete(instanceId);
	});

	pi.registerCommand("schedule", {
		description: "Schedule a notify, prompt, shell command, or message action",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /schedule [notify|prompt|shell|message] [once|every|interval|cron] <schedule> :: <payload>", "warning");
				return;
			}
			try {
				const task = await createAndSchedule(parseCommandTask(args, ctx), ctx);
				ctx.ui.notify(taskCreatedText(task), "info");
				recordMessage(taskCreatedText(task), { task });
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("remind", {
		description: "Alias for /schedule notify",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /remind <when> <message>", "warning");
				return;
			}
			try {
				const parsed = core.splitScheduleCommand(`notify ${args}`, new Date());
				const task = await createAndSchedule(
					{ action: "notify", type: parsed.type, schedule: parsed.schedule, message: parsed.payload, cwd: ctx.cwd },
					ctx,
				);
				ctx.ui.notify(taskCreatedText(task), "info");
				recordMessage(taskCreatedText(task), { task });
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedules", {
		description: "List scheduled tasks; pass 'all' to include inactive tasks or 'history' for run history",
		handler: async (args, ctx) => {
			await loadTasks();
			const view = args.trim().toLowerCase();
			const includeAll = view === "all" || view === "history";
			const includeHistory = view === "history";
			const visible = visibleTasks(ctx);
			recordMessage(core.formatTaskList(visible, new Date(), { includeAll, includeHistory }), { includeAll, includeHistory, tasks: visible });
			updateStatus(ctx);
		},
	});

	pi.registerCommand("schedule-cancel", {
		description: "Cancel a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!id) {
				ctx.ui.notify("Usage: /schedule-cancel <id>", "warning");
				return;
			}
			try {
				const task = await mutateVisibleTask(ctx, id, (visible, unlisted) => core.cancelScheduledTask([...visible, ...unlisted], id, new Date()));
				const message = cancellationMessage(task);
				ctx.ui.notify(message, "info");
				recordMessage(message, { task });
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-enable", {
		description: "Enable a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			try {
				const task = await mutateVisibleTask(ctx, args.trim(), (visible) => core.enableScheduledTask(visible, args.trim(), new Date()));
				ctx.ui.notify(`Enabled scheduled task ${task.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-disable", {
		description: "Disable a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			try {
				const task = await mutateVisibleTask(ctx, args.trim(), (visible) => core.disableScheduledTask(visible, args.trim(), new Date()));
				ctx.ui.notify(`Disabled scheduled task ${task.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-remove", {
		description: "Remove a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			const id = args.trim();
			try {
				const removed = await mutateVisibleTask(ctx, id, (...lists) => removeVisibleTask(...lists, id));
				forgetTask(removed.id);
				ctx.ui.notify(`Removed scheduled task ${removed.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-cleanup", {
		description: "Remove disabled/completed/cancelled/failed scheduled tasks visible to this session",
		handler: async (_args, ctx) => {
			const removed = await transactTasks((current) => cleanupVisibleTasks(current, ctx));
			rescheduleAll();
			ctx.ui.notify(`Cleaned up ${removed.length} scheduled task(s)`, "info");
		},
	});

	pi.registerCommand("schedule-widget", {
		description: "Turn the scheduled-actions widget on or off, or collapse/expand it (also by clicking it)",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			let message: string;
			if (value === "off" || value === "false" || value === "0") widgetEnabled = false;
			else if (value === "on" || value === "true" || value === "1" || value === "") widgetEnabled = true;
			else if (value === "collapse" || value === "expand" || value === "toggle") {
				widgetCollapsed = value === "toggle" ? !widgetCollapsed : value === "collapse";
			} else {
				ctx.ui.notify("Usage: /schedule-widget [on|off|collapse|expand|toggle]", "warning");
				return;
			}
			if (value === "collapse" || value === "expand" || value === "toggle") {
				message = `Schedule widget ${widgetCollapsed ? "collapsed" : "expanded"}`;
			} else {
				message = `Schedule widget ${widgetEnabled ? "enabled" : "disabled"}`;
			}
			updateStatus(ctx);
			ctx.ui.notify(message, "info");
			await persistWidgetPreference(ctx, sessionGeneration);
		},
	});

	pi.registerTool({
		name: "schedule_task",
		label: "Schedule Task",
		description:
			"Schedule a future or recurring action in this Pi session: notify the user, wake the agent with a prompt, run a shell command, or send a custom message.",
		promptSnippet: "Schedule future/recurring notify, prompt, shell, or message actions in the current Pi session",
		promptGuidelines: [
			"Use schedule_task when the user asks to do something later, when waiting on external systems such as CI/CD pipelines, or when the agent needs to wake itself up to continue work.",
			"Use schedule_task type='once' for one-shot work, type='interval' for repeated polling, and type='cron' for calendar-style schedules.",
			"Prefer schedule_task action='shell' with followUpPrompt/failurePrompt when a fixed command should run later and its output should be reviewed by the agent.",
			"For bounded polling workflows, set maxRuns so interval tasks do not run forever.",
		],
		parameters: Type.Object({
			action: StringEnum(ACTIONS, {
				description: "What to do at the scheduled time. Use prompt to wake the agent.",
				default: "prompt",
			}),
			type: Type.Optional(
				StringEnum(TYPES, { description: "Schedule type: once (default), interval, or cron.", default: "once" }),
			),
			when: Type.Optional(
				Type.String({
					description: "Backward-compatible alias for schedule, e.g. '5m', 'in 10 minutes', 'tomorrow at 9am'.",
				}),
			),
			schedule: Type.Optional(
				Type.String({ description: "Schedule string. once: '5m'/'tomorrow at 9am'; interval: '5m'; cron: '0 */5 * * * *'." }),
			),
			name: Type.Optional(Type.String({ description: "Optional human-readable task name." })),
			description: Type.Optional(Type.String({ description: "Optional task description." })),
			scope: Type.Optional(StringEnum(SCOPES, { description: "Task scope. Default session.", default: "session" })),
			enabled: Type.Optional(Type.Boolean({ description: "Whether the task starts enabled. Default true." })),
			maxRuns: Type.Optional(Type.Number({ description: "Disable after this many runs. Useful for bounded polling.", minimum: 1 })),
			backoff: Type.Optional(Type.Object({ factor: Type.Number({ description: "Multiplicative interval factor greater than 1." }), maxInterval: Type.String({ description: "Maximum interval, e.g. '15m'." }) })),
			expiresIn: Type.Optional(Type.String({ description: "Optional positive duration after which this task expires (for example, '2h')." })),
			message: Type.Optional(Type.String({ description: "Message for notify/message actions." })),
			prompt: Type.Optional(Type.String({ description: "User prompt to inject for prompt actions." })),
			command: Type.Optional(Type.String({ description: "Shell command to run for shell actions." })),
			payload: Type.Optional(Type.String({ description: "Generic payload fallback for any action." })),
			cwd: Type.Optional(Type.String({ description: "Working directory for shell actions; defaults to current cwd." })),
			timeoutMs: Type.Optional(Type.Number({ description: "Shell timeout in milliseconds.", minimum: 1000 })),
			wakeOn: Type.Optional(StringEnum(WAKE_ON, { description: "For shell actions: when to wake the agent. 'change' wakes after the first run only when stdout, stderr, exit status, or killed state changes. Default always if a prompt is configured, otherwise never." })),
			stopOn: Type.Optional(StringEnum(STOP_ON, { description: "For shell actions: disable a recurring task after a matching result. Default never." })),
			quiet: Type.Optional(Type.Boolean({ description: "For shell actions: suppress the start notification and non-waking completion notices. Defaults to true for interval and cron tasks whose wakeOn is not 'always' (false for once); set false to restore them." })),
			followUpPrompt: Type.Optional(
				Type.String({ description: "For shell actions: generic follow-up instruction sent with stdout/stderr." }),
			),
			successPrompt: Type.Optional(Type.String({ description: "For shell actions: follow-up instruction used on exit code 0." })),
			failurePrompt: Type.Optional(Type.String({ description: "For shell actions: follow-up instruction used on non-zero/timeout." })),
			title: Type.Optional(Type.String({ description: "Backward-compatible human-readable title alias." })),
			triggerTurn: Type.Optional(
				Type.Boolean({ description: "For message actions: whether the message should trigger an agent turn. Default true." }),
			),
		}),
		prepareArguments(args) {
			if (!args || typeof args !== "object") return args;
			const input = args as Record<string, any>;
			if (input.schedule === undefined && input.when === undefined && typeof input.whenText === "string") {
				return { ...input, when: input.whenText };
			}
			return args;
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await createAndSchedule(params, ctx);
			return {
				content: [{ type: "text", text: taskCreatedText(task) }],
				details: { task, pending: core.pendingTasks(visibleTasks(ctx)) },
			};
		},
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("schedule_task"))} ${theme.fg("muted", args.action ?? "prompt")}/${theme.fg("muted", args.type ?? "once")} ${theme.fg("accent", args.schedule ?? args.when ?? "")}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme, context) {
			const text = result.content?.[0];
			return new Text((context?.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ")) + (text?.type === "text" ? text.text : "Scheduled"), 0, 0);
		},
	});

	pi.registerTool({
		name: "list_scheduled_tasks",
		label: "List Scheduled Tasks",
		description: "List pending or all scheduled tasks visible to the current Pi session.",
		promptSnippet: "List pending/all scheduled future or recurring actions visible to the current Pi session",
		parameters: Type.Object({
			includeAll: Type.Optional(Type.Boolean({ description: "Include disabled, fired, cancelled, and failed tasks. Default false." })),
			includeHistory: Type.Optional(Type.Boolean({ description: "Include compact per-run history. Default false." })),
			id: Type.Optional(Type.String({ description: "List only the task with this id or unique id prefix, even if it is inactive. Its run history needs includeHistory." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			await loadTasks();
			let visible = visibleTasks(ctx);
			if (params.id) {
				const match = core.findTask(visible, params.id);
				if (!match) throw new Error(`Scheduled task not found: ${params.id}`);
				visible = [match];
			}
			const text = core.formatTaskList(visible, new Date(), { includeAll: Boolean(params.includeAll || params.id || params.includeHistory), includeHistory: Boolean(params.includeHistory) });
			updateStatus(ctx);
			return { content: [{ type: "text", text }], details: { tasks: visible } };
		},
	});

	pi.registerTool({
		name: "cancel_scheduled_task",
		label: "Cancel Scheduled Task",
		description: "Cancel a scheduled task by id or id prefix. Requests a stop if its shell command is running.",
		promptSnippet: "Cancel a scheduled task by id or prefix",
		parameters: Type.Object({
			id: Type.String({ description: "Task id or unique id prefix." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await mutateVisibleTask(ctx, params.id, (visible, unlisted) => core.cancelScheduledTask([...visible, ...unlisted], params.id, new Date()));
			return {
				content: [{ type: "text", text: cancellationMessage(task) }],
				details: { task, pending: core.pendingTasks(visibleTasks(ctx)) },
			};
		},
	});

	pi.registerTool({
		name: "manage_scheduled_task",
		label: "Manage Scheduled Task",
		description: "Enable, disable, remove, update, or cleanup scheduled tasks visible to this Pi session.",
		promptSnippet: "Manage scheduled tasks: enable, disable, remove, update, or cleanup",
		parameters: Type.Object({
			action: StringEnum(MANAGE_ACTIONS, { description: "Management action to perform." }),
			id: Type.Optional(Type.String({ description: "Task id or unique id prefix. Required except for cleanup." })),
			name: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
			type: Type.Optional(StringEnum(TYPES)),
			schedule: Type.Optional(Type.String()),
			scope: Type.Optional(StringEnum(SCOPES)),
			enabled: Type.Optional(Type.Boolean()),
			maxRuns: Type.Optional(Type.Number({ minimum: 1 })),
			backoff: Type.Optional(Type.Union([Type.Object({ factor: Type.Number(), maxInterval: Type.String() }), Type.Null()])),
			expiresIn: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			prompt: Type.Optional(Type.String()),
			message: Type.Optional(Type.String()),
			command: Type.Optional(Type.String()),
			timeoutMs: Type.Optional(Type.Number({ minimum: 1000 })),
			wakeOn: Type.Optional(StringEnum(WAKE_ON)),
			stopOn: Type.Optional(StringEnum(STOP_ON)),
			quiet: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], { description: "null removes the override so the wakeOn-based default applies." })),
			followUpPrompt: Type.Optional(Type.String()),
			successPrompt: Type.Optional(Type.String()),
			failurePrompt: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (params.action === "cleanup") {
				const removed = await transactTasks((current) => cleanupVisibleTasks(current, ctx));
				rescheduleAll();
				return { content: [{ type: "text", text: `Cleaned up ${removed.length} scheduled task(s).` }], details: { removed } };
			}

			if (!params.id) throw new Error("id is required for this management action");
			const task = await mutateVisibleTask(ctx, params.id, (visible, unlisted, current) => {
				if (params.action === "enable") {
					return core.enableScheduledTask(visible, params.id, new Date());
				}
				if (params.action === "disable") {
					return core.disableScheduledTask(visible, params.id, new Date());
				}
				if (params.action === "remove") return removeVisibleTask(visible, unlisted, current, params.id);

				const updates: Record<string, any> = { ...params };
				delete updates.action;
				delete updates.id;
				if (updates.scope === "session") {
					updates.sessionFile = currentSessionFile(ctx);
					if (!updates.sessionFile) throw new Error("Session-scoped tasks require a persisted Pi session");
				} else if (updates.scope !== undefined) {
					updates.sessionFile = null;
				}
				if (updates.scope === "cwd") updates.scopeCwd = ctx.cwd;
				return core.updateScheduledTask(visible, params.id, updates, new Date());
			});
			if (params.action === "remove") forgetTask(task.id);
			const finished = params.action === "update" && ["fired", "failed", "cancelled"].includes(task.status)
				? `. The task is finished (${task.status}) and will not run; ${core.stepsToEnable(task)} to run it again.`
				: "";
			const silentPrompt = params.action === "update" && task.wakeOn === "never"
				&& (params.followUpPrompt || params.successPrompt || params.failurePrompt)
				? ". wakeOn is never, so this prompt will not wake the agent; set wakeOn too."
				: "";
			return {
				content: [{ type: "text", text: `${params.action} scheduled task ${task.id}${finished}${silentPrompt}` }],
				details: { task, pending: core.pendingTasks(visibleTasks(ctx)) },
			};
		},
	});
}
