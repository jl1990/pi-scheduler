import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduledTask, PendingWake } from "./types.ts";
import type { Runtime } from "./runtime.ts";
import { STATE_FILE } from "./runtime.ts";

const coordination = require("./scheduler-coordination.cjs");

export function removeWake(wakes: PendingWake[], attemptId: string): void {
	const index = wakes.findIndex(wake => wake.attemptId === attemptId);
	if (index >= 0) wakes.splice(index, 1);
}

// Confirmation can arrive synchronously, after the send was recorded, or in
// the next extension instance. Keep the retry state shared per state file.
export function createWakeConfirmation(runtime: Runtime) {
	const { store, session, recordMessage, transactTasks, runInBackground } = runtime;
	const { unsavedWakes, startedWakes, unsavedOutcomes }: {
		unsavedWakes: Map<string, boolean>;
		startedWakes: Set<string>;
		unsavedOutcomes: Map<string, { taskId: string; disposition: string; wakeError?: string }>;
	} = coordination.sentWakes(STATE_FILE);
	let sentWakesSave: Promise<void> | undefined;
	let sentWakesFailureShown = false;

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
					const started = new Set(startedWakes);
					const outcomes = [...unsavedOutcomes.keys()];
					await store.transact((current: ScheduledTask[], wakes: PendingWake[]) => {
						for (const attemptId of outcomes) saveWakeOutcome(current, wakes, attemptId);
						for (const task of current) {
							for (const run of [task.result, ...(task.history ?? [])]) {
								if (started.has(run?.attemptId) && run.wakeDisposition === "dispatching") run.wakeDisposition = "delivered";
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
		}, ctx, session.generation, "Failed to record scheduled wake delivery");
		return sentWakesSave;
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

	function retainConfirmation(attemptId: string, started: boolean): void {
		if (started || takeSentWakeDisposition(attemptId) === "delivered") startedWakes.add(attemptId);
	}

	function hasUnsavedOutcome(attemptId: string): boolean {
		return unsavedOutcomes.has(attemptId);
	}

	return {
		sendWake, takeSentWakeDisposition, confirmWakeStarted, saveSentWakes, persistWakeDisposition,
		retainConfirmation, hasUnsavedOutcome,
	};
}
