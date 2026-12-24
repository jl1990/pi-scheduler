import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import type { ScheduledTask, PendingWake } from "./types.ts";
import type { Runtime } from "./runtime.ts";
import type { Turns } from "./turns.ts";
import type { WakeDelivery } from "./wake-delivery.ts";
import { STATE_FILE } from "./runtime.ts";
import { currentSessionFile, taskRunsHere } from "./scope.ts";
import { truncateMiddle, plainText, scheduledPromptHeader, shellResultPrompt, shellWakeDetails, shellFinishedText } from "./messages.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

// A competing command owns the task. Skip the store write and retry on refresh.
const COMMAND_BUSY = Symbol("command busy");
const DEFAULT_SHELL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_STORED_OUTPUT_CHARS = 12_000;

type CommandAttempt = {
	stateFile: string;
	taskId: string;
	controller: AbortController;
	listedAt?: number;
	claim?: ScheduledTask;
	releaseCommand?: () => Promise<void>;
	finished: boolean;
};

function wasSuperseded(persisted: ScheduledTask, task: ScheduledTask | undefined, fallbackCwd?: string): boolean {
	return persisted.executionRevision !== task?.executionRevision
		|| persisted.action !== task?.action || persisted.command !== task?.command
		|| (persisted.cwd ?? fallbackCwd) !== (task?.cwd ?? fallbackCwd);
}

export function createTaskExecutor(
	pi: ExtensionAPI, runtime: Runtime, turns: Turns, delivery: WakeDelivery,
	updateStatus: (ctx: ExtensionContext) => void, rescheduleAll: (generation: number) => void,
) {
	const { session, store, isSessionActive, transactTasks, shellAttemptStopped, wakeOwner, recordMessage, runInBackground } = runtime;
	const { mustWait, nextRecheck } = turns;
	const { canDeliverWakeNow, sendWake, takeSentWakeDisposition, persistWakeDisposition, enqueueHeldWake } = delivery;
	// Tasks whose command lock failed, so that each refresh does not report it again.
	const lockFailures = new Map<string, string>();
	const firing = new Set<string>();

	// A restored state file can list a task as pending while this scheduler, or an
	// earlier one in this process, still runs it.
	function isFiring(taskId: string): boolean {
		return firing.has(taskId) || [...coordination.liveAttempts.values()]
			.some((attempt) => attempt.stateFile === STATE_FILE && attempt.taskId === taskId && attempt.claim);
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

	type ClaimOptions = { expectedNextRun?: string; occurrence?: string };

	// Only one process can claim a shared task. Hold the command lock beyond
	// the transaction until completion, including when saving the claim fails.
	function claimTask(attempt: CommandAttempt, attemptId: string, ctx: ExtensionContext, claimOptions?: ClaimOptions) {
		const { taskId } = attempt;
		return transactTasks(async (current) => {
			const candidate = current.find((item) => item.id === taskId);
			if (!candidate || candidate.enabled === false || candidate.status !== "pending" || candidate.runOwner?.stopRequested === true) return undefined;
			if (!taskRunsHere(candidate, ctx)) return undefined;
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
				attempt.releaseCommand = await store.tryLockCommand(taskId);
				lockFailures.delete(taskId);
				if (!attempt.releaseCommand) throw COMMAND_BUSY;
				claimedAt = new Date();
			}
			if (!core.canClaimTask(candidate, claimedAt)) {
				await attempt.releaseCommand?.();
				attempt.releaseCommand = undefined;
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
	}

	async function completeTask(
		task: ScheduledTask, attempt: CommandAttempt, attemptId: string, result: Record<string, any>,
		ctx: ExtensionContext, generation: number, fallbackCwd: string,
	): Promise<void> {
		const taskId = task.id;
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
			result.superseded = wasSuperseded(persisted, task, fallbackCwd);
			if (task.action === "shell" && !result.superseded
				&& !shellAttemptStopped(persisted, attemptId) && persisted.status === "running") {
				publishShellResult = isSessionActive(ctx, generation);
				const wakeAllowed = publishShellResult || (session.keepUnsentWakes && Boolean(owner.sessionFile));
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
			} else if ((task.action === "prompt" || task.action === "message") && result.wakeDisposition === "pending") {
				if (result.superseded || persisted.status !== "running") {
					result.wakeDisposition = "suppressed";
				} else if (!isSessionActive(ctx, generation) && !(session.keepUnsentWakes && owner.sessionFile)) {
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
				if (!(session.keepUnsentWakes && wake.sessionFile)) await persistWakeDisposition(taskId, attemptId, "session-suppressed");
				return;
			}
			if (wake.action !== "shell" || !canDeliverWakeNow(ctx)) {
				enqueueHeldWake(wake, ctx, generation);
				return;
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
			void runInBackground(() => recordMessage(shellFinishedText(taskId, result, task), { task, result }),
				ctx, generation, `Failed to display scheduled command ${taskId} result`);
		} else if (publishShellResult && !wake && outcomeNotice && ctx.hasUI && isSessionActive(ctx, generation)) {
			const notice = outcomeNotice;
			void runInBackground(() => ctx.ui.notify(notice.message, notice.level),
				ctx, generation, `Failed to show scheduled command ${taskId} outcome`);
		}
	}

	// Tells whether this scheduler ran the task.
	async function fireTask(
		taskId: string,
		ctx: ExtensionContext,
		generation = session.generation,
		claimOptions?: ClaimOptions,
	): Promise<boolean | typeof COMMAND_BUSY> {
		if (!isSessionActive(ctx, generation) || isFiring(taskId)) return false;

		firing.add(taskId);
		const attemptId = randomUUID();
		// Listed before the claim is visible to others. listedAt is the last revision
		// that was seen to list the attempt, and claim the claimed task until its
		// outcome is saved.
		const attempt: CommandAttempt = { stateFile: STATE_FILE, taskId, controller: new AbortController(), listedAt: undefined, claim: undefined, finished: false };
		coordination.liveAttempts.set(attemptId, attempt);
		let task: ScheduledTask | undefined;
		let fallbackCwd: string | undefined;
		let rescheduleImmediately = true;
		try {
			// Completion can outlive this context. Capture values before any await.
			fallbackCwd = ctx.cwd;
			let busy: boolean;
			do {
				while (isSessionActive(ctx, generation) && mustWait(runtime.tasks.find((item) => item.id === taskId), ctx)) await nextRecheck();
				if (!isSessionActive(ctx, generation)) return false;
				busy = false;
				try {
					task = await claimTask(attempt, attemptId, ctx, claimOptions);
				} catch (error: any) {
					if (error?.commandLock) {
						// Leave the command pending. Cron can use the slot for another task.
						rescheduleImmediately = false;
						session.rescheduleAfterRefresh = true;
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
				}
			} while (busy);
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
			await completeTask(task, attempt, attemptId, result, ctx, generation, fallbackCwd);
		} catch (error: any) {
			// If even failure persistence fails, the background boundary will
			// request a retry on the next refresh rather than rearm at delay zero.
			rescheduleImmediately = false;
			let failedTask: ScheduledTask | undefined;
			await transactTasks((current) => {
				const persisted = current.find((candidate) => candidate.id === taskId);
				if (persisted?.runOwner?.attemptId !== attemptId) return;
				const superseded = wasSuperseded(persisted, task, fallbackCwd);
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
			await attempt.releaseCommand?.();
			firing.delete(taskId);
			// If the outcome could not be saved, normal interrupted-run recovery
			// clears the attempt once storage becomes available.
			coordination.liveAttempts.delete(attemptId);
			if (session.active && rescheduleImmediately) rescheduleAll(session.generation);
		}
		return Boolean(task);
	}

	return { isFiring, fireTask };
}

export type TaskExecutor = ReturnType<typeof createTaskExecutor>;
