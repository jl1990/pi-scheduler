import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ScheduledTask, PendingWake } from "./types.ts";
import { taskBelongsToSession } from "./scope.ts";

const core = require("./scheduler-core.cjs");
const lifecycle = require("./scheduler-lifecycle.cjs");
const coordination = require("./scheduler-coordination.cjs");
const { createTaskStore } = require("./task-store.cjs");

export const STATE_FILE = process.env.PI_SCHEDULER_STATE_FILE || join(homedir(), ".pi", "agent", "state", "scheduler", "tasks.json");
export const STATE_REFRESH_INTERVAL_MS = 5_000;

export function createRuntime(pi: ExtensionAPI, rescheduleAll: () => void) {
	const instanceId = randomUUID();
	const wakeOwner = { pid: process.pid, instanceId, process: { ...coordination.processIdentity, instanceId } };
	let tasks: ScheduledTask[] = [];
	// The state in memory: which revision and contents of tasks.json it comes from.
	let installed: { revision: number; identity?: string } = { revision: -1 };
	const session = {
		active: undefined as ExtensionContext | undefined,
		generation: 0,
		rescheduleAfterRefresh: false,
		keepUnsentWakes: false,
		catchUp: { windowHours: 0, maxFire: 0, remaining: 0, running: false, waiting: new Set<string>() },
	};
	const store = createTaskStore({ stateFile: STATE_FILE, sanitize: core.sanitizeTasks, prepare: restoreClaims, observe: followAttempts });

	function isSessionActive(ctx: ExtensionContext, generation = session.generation): boolean {
		return lifecycle.isSessionContextActive(session.active, ctx, session.generation, generation);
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
	function followAttempts({ tasks: current, revision }: { tasks: ScheduledTask[]; revision: number }): void {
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

	// The commands of this process that a restored state lists as pending again,
	// with their tasks. Not if it wants another command, or not to run it, and not
	// if the command was stopped.
	function lostClaims(current: ScheduledTask[]): { task: ScheduledTask; claim: ScheduledTask }[] {
		return [...coordination.liveAttempts.values()].flatMap(({ stateFile, claim, controller }) => {
			const task = stateFile === STATE_FILE && claim && !controller.signal.aborted && current.find((candidate) => candidate.id === claim.id);
			// A peer may have expired the pending backup while this command
			// was running. Its original deadline only prevents new starts.
			const expiredDuringRun = task?.status === "expired" && task.expiresAt === claim.expiresAt
				&& Date.parse(task.expiredAt) >= Date.parse(claim.startedAt);
			return task && ((task.status === "pending" && task.enabled) || expiredDuringRun) && !task.runOwner
				&& ["action", "command", "cwd"].every((key) => task[key] === claim[key])
				&& !task.history?.some((run: { attemptId: string }) => run.attemptId === claim.runAttemptId) ? [{ task, claim }] : [];
		});
	}

	// So that no other process runs them too, and their results are recorded. The
	// store calls it at the start of every transaction.
	function restoreClaims(current: ScheduledTask[]): void {
		for (const { task, claim } of lostClaims(current)) {
			if (task.status === "expired") {
				task.enabled = true;
				delete task.expiredAt;
			}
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

	async function transactTasks<T>(mutator: (current: ScheduledTask[], wakes: PendingWake[]) => T | Promise<T>): Promise<T> {
		const transaction = await store.transact(mutator);
		if (transaction.revision >= installed.revision) {
			// Callers rearm for their own change. This is for what others wrote before
			// it, which no refresh would notice any more.
			const includesOtherWrites = installed.revision >= 0 && transaction.previousIdentity !== installed.identity;
			installSnapshot(transaction);
			if (includesOtherWrites) rescheduleAll();
		} else {
			// This is a late result, or tasks.json was deleted or restored. A new read
			// tells which. The write itself succeeded. If the read fails, the refresh
			// loop repeats and reports it.
			await coordination.runInBackground(loadTasks);
		}
		return transaction.result;
	}

	function runInBackground(run: () => unknown, ctx: ExtensionContext, generation: number, label: string): Promise<void> {
		return coordination.runInBackground(run, (error: any) => {
			session.rescheduleAfterRefresh = true;
			const message = `${label}: ${error?.message ?? String(error)}`;
			if (isSessionActive(ctx, generation) && ctx.hasUI) ctx.ui.notify(message, "error");
			else console.error(message);
		});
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

	return {
		session, instanceId, wakeOwner, store, get tasks() { return tasks; }, get installed() { return installed; },
		isSessionActive, shellAttemptStopped, installSnapshot, lostClaims, loadTasks, transactTasks,
		runInBackground, unlistedTasks, visibleTasks, recordMessage,
	};
}

export type Runtime = ReturnType<typeof createRuntime>;
