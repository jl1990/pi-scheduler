import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduledTask, PendingWake } from "./types.ts";
import type { Runtime } from "./runtime.ts";
import type { Turns } from "./turns.ts";
import { STATE_REFRESH_INTERVAL_MS } from "./runtime.ts";
import { plainText, taskLabel } from "./messages.ts";
import { currentSessionFile, isSingleShot } from "./scope.ts";

import { createWakeConfirmation, removeWake } from "./wake-confirmation.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

// Wakes that no scheduler recovers must not stay in the state file forever.
const PENDING_WAKE_TTL_MS = 7 * 24 * 60 * 60_000;

type InterruptedNotice = { task: ScheduledTask; attemptId: string; instruction?: string };

export function createWakeDelivery(runtime: Runtime, turns: Turns) {
	const { store, session, recordMessage, transactTasks, runInBackground, isSessionActive, wakeOwner } = runtime;
	const { isTurnBlocked } = turns;
	const heldWakes: PendingWake[] = [];
	const {
		sendWake, takeSentWakeDisposition, confirmWakeStarted, saveSentWakes, persistWakeDisposition,
		retainConfirmation, hasUnsavedOutcome,
	} = createWakeConfirmation(runtime);
	let wakeDrainTimer: ReturnType<typeof setTimeout> | undefined;
	let drainingHeldWakes = false;
	let drainRequestedWhileDraining = false;
	let deferredInterruptedWake = false;
	let lastHeldWakeDispatchedAt: number | undefined;

	function clearWakeDrainTimer(): void {
		if (!wakeDrainTimer) return;
		clearTimeout(wakeDrainTimer);
		wakeDrainTimer = undefined;
	}

	// Pi looks idle while it prepares the user's prompt, but a turn started then
	// makes it reject the user's text.
	function canStartTurn(ctx: ExtensionContext): boolean {
		return ctx.isIdle() && !isTurnBlocked(ctx);
	}

	function canDeliverWakeNow(ctx: ExtensionContext, duringDrain = false): boolean {
		return canStartTurn(ctx) && heldWakes.length === 0 && (duringDrain || (!drainingHeldWakes && !wakeDrainTimer));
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
			&& !hasUnsavedOutcome(wake.attemptId);
		// The periodic refresh also expires old wakes nobody here can recover,
		// such as one of a session that is not opened again.
		if (!snapshot.some(wake => available(wake) || expirable(wake))) return;
		// A restore can put a wake we already hold back under an old owner.
		// Reclaim it on disk, but do not queue it again, even if it drains during the write.
		const queued = new Set(heldWakes.map(wake => wake.attemptId));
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
			if (!session.keepUnsentWakes) await transactTasks((current, wakes) => discardWakes(current, wakes, claimed));
			return;
		}
		for (const wake of claimed) {
			if (queued.has(wake.attemptId)) continue;
			// 0.11.1 saved command output with its control codes.
			enqueueHeldWake(wake.action === "shell" ? { ...wake, content: plainText(wake.content) } : wake, ctx, generation);
		}
	}

	function enqueueHeldWake(wake: PendingWake, ctx: ExtensionContext, generation: number): void {
		heldWakes.push(wake);
		if (canStartTurn(ctx) && !drainingHeldWakes) scheduleWakeDrain(ctx, generation);
	}

	function scheduleWakeDrain(ctx: ExtensionContext, generation = session.generation): void {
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
		if (!runtime.tasks.some((task) => task.history?.some(forOwner))) {
			deferredInterruptedWake = false;
			return;
		}

		// Claim under the shared lock before sending. Once dispatch starts, never
		// replay an ambiguous delivery after a crash (the agent may already be awake).
		// Leave snapshot reconciliation to refreshFromStore; these bookkeeping
		// writes must not hide an unrelated task change from the timer refresh.
		const { result: { notices: claimed, hasDeferredWake } } = await store.transact((current: ScheduledTask[]) => {
			const notices: InterruptedNotice[] = [];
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

		const outcomes = claimed.map(({ task, attemptId, instruction }: InterruptedNotice) => {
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
				const result = task?.result;
				if (result?.attemptId === attemptId) {
					result.wakeDisposition = outcome;
					if (error) result.wakeError = error;
				}
			}
		});
		try {
			await saved;
		} catch (error) {
			// The claim already saved these as dispatching, so their start can be
			// confirmed without this transaction.
			for (const { attemptId } of outcomes) {
				retainConfirmation(attemptId, started.includes(attemptId));
			}
			throw error;
		}
	}

	function resetQueue(): PendingWake[] {
		clearWakeDrainTimer();
		drainRequestedWhileDraining = false;
		deferredInterruptedWake = false;
		lastHeldWakeDispatchedAt = undefined;
		return heldWakes.splice(0);
	}

	function turnChanged(): void {
		lastHeldWakeDispatchedAt = undefined;
	}

	async function refreshWakes(ctx: ExtensionContext, generation: number): Promise<void> {
		await deliverInterruptedNotices(ctx, generation);
		void saveSentWakes(ctx);
		if ((heldWakes.length > 0 || deferredInterruptedWake) && isSessionActive(ctx, generation) && canStartTurn(ctx)
			&& (lastHeldWakeDispatchedAt === undefined || Date.now() - lastHeldWakeDispatchedAt >= STATE_REFRESH_INTERVAL_MS)) {
			lastHeldWakeDispatchedAt = undefined;
			scheduleWakeDrain(ctx, generation);
		}
	}

	return {
		resetQueue, turnChanged, refreshWakes, confirmWakeStarted, saveSentWakes, discardWakes, expireOldWakes,
		recoverWakes, deliverInterruptedNotices, scheduleWakeDrain, enqueueHeldWake, canDeliverWakeNow,
		sendWake, takeSentWakeDisposition, persistWakeDisposition,
	};
}

export type WakeDelivery = ReturnType<typeof createWakeDelivery>;
