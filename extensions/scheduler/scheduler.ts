import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import type { ScheduledTask, PendingWake } from "./types.ts";
import type { Runtime } from "./runtime.ts";
import type { Turns } from "./turns.ts";
import type { WakeDelivery } from "./wake-delivery.ts";
import type { TaskExecutor } from "./task-executor.ts";
import { STATE_FILE, STATE_REFRESH_INTERVAL_MS } from "./runtime.ts";
import { isSingleShot, taskBelongsToSession, taskRunsHere, isRunOwnerActive } from "./scope.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

const MAX_TIMER_DELAY_MS = 2_147_483_647; // setTimeout's practical max (~24.8 days)

type TimerHandle =
	| { kind: "timeout"; handle: NodeJS.Timeout }
	| { kind: "cron"; handle: Cron };

export function createScheduler(
	runtime: Runtime, turns: Turns, delivery: WakeDelivery, executor: TaskExecutor,
	updateStatus: (ctx: ExtensionContext) => void,
) {
	const { session, store, isSessionActive, installSnapshot, lostClaims, transactTasks, runInBackground } = runtime;
	const { recheckWaitingTasks, mustWait } = turns;
	const { fireTask, isFiring } = executor;
	const { recoverWakes, refreshWakes } = delivery;
	const handles = new Map<string, TimerHandle>();
	const expiryHandles = new Map<string, NodeJS.Timeout>();
	let announcedCatchUp = "";

	function clearHandle(id: string): void {
		const handle = handles.get(id);
		if (handle?.kind === "cron") handle.handle.stop();
		else if (handle) clearTimeout(handle.handle);
		handles.delete(id);
		const expiry = expiryHandles.get(id);
		if (expiry) clearTimeout(expiry);
		expiryHandles.delete(id);
	}

	function clearTimers(): void {
		for (const id of new Set([...handles.keys(), ...expiryHandles.keys()])) clearHandle(id);
	}

	function scheduleExpiry(task: ScheduledTask, ctx: ExtensionContext, generation = session.generation): void {
		if (!task.expiresAt || task.status !== "pending" || !taskBelongsToSession(task, ctx)) return;
		const deadline = Date.parse(task.expiresAt);
		// normalizeTask fails tasks whose expiresAt is not a valid date.
		/* node:coverage ignore next */
		if (!Number.isFinite(deadline)) return;
		const timer = setTimeout(() => {
			runInBackground(async () => {
				if (!isSessionActive(ctx, generation)) return;
				expiryHandles.delete(task.id);
				await transactTasks((current) => {
					if (!isSessionActive(ctx, generation)) return;
					core.expireOverdueTasks(current.filter((item) => taskBelongsToSession(item, ctx)), new Date());
				});
				if (isSessionActive(ctx, generation)) rescheduleAll(generation);
			}, ctx, generation, "Scheduler expiry failed");
		}, Math.max(0, Math.min(deadline - Date.now(), MAX_TIMER_DELAY_MS)));
		expiryHandles.set(task.id, timer);
	}

	// Callers check that the session is still active.
	function scheduleTaskHandle(task: ScheduledTask, ctx: ExtensionContext, generation = session.generation): void {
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
				if (!isSessionActive(ctx, generation)) return;
				handles.delete(task.id);
				if (Date.now() < dueAt) {
					scheduleTaskHandle(task, ctx, generation);
					scheduleExpiry(task, ctx, generation);
					return;
				}
				await fireTask(task.id, ctx, generation);
			}, ctx, generation, `Scheduled task ${task.id} failed`);
		}, timerDelay);
		handles.set(task.id, { kind: "timeout", handle: timer });
	}

	function rescheduleAll(generation = session.generation): void {
		const ctx = session.active;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		session.rescheduleAfterRefresh = false;
		clearTimers();
		for (const task of core.pendingTasks(runtime.tasks)) scheduleTaskHandle(task, ctx, generation);
		for (const task of runtime.tasks) scheduleExpiry(task, ctx, generation);
		updateStatus(ctx);
	}

	async function refreshFromStore(generation = session.generation): Promise<void> {
		const ctx = session.active;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		// The limit of a launch has no timer.
		recheckWaitingTasks();
		await coordination.refreshSchedulerState({
			store,
			installed: () => runtime.installed,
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
		await refreshWakes(ctx, generation);
		// Retry detached work only after a successful refresh, even when the
		// revision is unchanged. Never spin on a past-due task and a broken store.
		if (!isSessionActive(ctx, generation)) return;
		if (session.rescheduleAfterRefresh) rescheduleAll(generation);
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
			if (session.active?.hasUI) session.active.ui.notify(`Scheduler state refresh failed: ${error?.message ?? String(error)}`, "error");
		},
		setInterval,
		clearInterval,
	});

	function startStateRefresh(generation: number): void {
		refreshLoop.start(generation);
	}

	// Timers do not count the time a machine sleeps or a change of its clock, so
	// the refresh also looks for tasks that are overdue or past their deadline.
	function rearmOverdueTasks(ctx: ExtensionContext, generation: number): void {
		// The timer of one ends all of them.
		const expired = runtime.tasks.find((task) => task.status === "pending" && !core.canClaimTask(task, new Date()) && taskBelongsToSession(task, ctx));
		if (expired) {
			clearHandle(expired.id);
			scheduleExpiry(expired, ctx, generation);
		}
		for (const task of core.dueTasks(runtime.tasks, new Date())) {
			if (task.type === "cron" || task.runOwner || isFiring(task.id) || !taskRunsHere(task, ctx)) continue;
			scheduleTaskHandle(task, ctx, generation);
			scheduleExpiry(task, ctx, generation);
		}
	}

	// At session start, and on each refresh: rearming a cron only looks ahead, so an
	// occurrence can get lost while Pi runs. The claim keeps one from running twice.
	async function catchUpOverdueCronTasks(ctx: ExtensionContext, generation: number, minOverdueMs = 0): Promise<void> {
		const limits = session.catchUp;
		if (limits.running || !limits.remaining) return;
		const now = new Date();
		const candidates = runtime.tasks.filter((task) => task.type === "cron" && taskRunsHere(task, ctx) && !isFiring(task.id)
			// The turn of a single-shot session never comes.
			&& !(isSingleShot(ctx) && mustWait(task, ctx))
			// Cron tasks always have nextRun; dueAt covers state from older releases.
			/* node:coverage ignore next */
			&& Date.parse(task.nextRun ?? task.dueAt) <= now.getTime() - minOverdueMs);
		// Select once against the original window and budget. A slow command
		// can outlast the window while the prompt ahead of it waits for Pi.
		const eligible: { task: ScheduledTask; missedAt: Date }[] = core.selectCatchUpCronTasks(candidates, now, { windowHours: limits.windowHours, maxFire: candidates.length });
		// A prompt that already waits keeps its slot when a busy command is free again.
		eligible.sort((a, b) => Number(limits.waiting.has(b.task.id)) - Number(limits.waiting.has(a.task.id)));
		const selected = eligible.slice(0, limits.remaining);
		// Reservations decide which tasks fit. Run those tasks newest first.
		selected.sort((a, b) => b.missedAt.getTime() - a.missedAt.getTime());
		let next = selected.length;
		const waiting = [];
		const overdue = [];
		for (const entry of selected) {
			if (mustWait(entry.task, ctx)) waiting.push(entry);
			else overdue.push(entry);
		}
		limits.waiting = new Set(waiting.map(({ task }) => task.id));
		if (overdue.length === 0 || !isSessionActive(ctx, generation)) return;

		// One that finds its command still running is selected again on each refresh.
		const announced = overdue.map(({ task, missedAt }) => `${task.id} ${missedAt.toISOString()}`).join();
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
					if (mustWait(task, ctx)) {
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
					// A lock or a competing claim leaves this slot free. Try each
					// remaining candidate at most once, preserving reserved prompts.
					if (claimed === true) limits.remaining--;
					else if (next < eligible.length) batch.push(eligible[next++]);
				}
			}
		} finally {
			limits.running = false;
		}
	}

	// A command that this process still runs can belong to an earlier state of the task.
	function forgetTask(id: string): void {
		clearHandle(id);
		for (const { stateFile, claim, controller } of coordination.liveAttempts.values()) {
			if (stateFile === STATE_FILE && claim?.id === id) controller.abort();
		}
	}

	return { rescheduleAll, clearTimers, startStateRefresh, refreshLoop, catchUpOverdueCronTasks, forgetTask };
}

export type Scheduler = ReturnType<typeof createScheduler>;
