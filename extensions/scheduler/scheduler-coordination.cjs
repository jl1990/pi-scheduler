"use strict";

const { hasUnfinishedAttempt } = require("./scheduler-core.cjs");

// Revisions only grow, so a read that started after a revision was installed and
// returns an older one means that tasks.json was deleted or restored. That is the
// state now, unless something else was installed while the read was under way.
function wasReplaced(readRevision, revisionBeforeRead, currentRevision) {
	return readRevision < revisionBeforeRead && currentRevision === revisionBeforeRead;
}

function reconcileSnapshot(snapshot, currentRevision, install, reconcile, replaced = false) {
	if (snapshot.revision <= currentRevision && !replaced) return false;
	install(snapshot.tasks, snapshot.revision);
	reconcile();
	return true;
}

function needsInterruptedRunRecovery(tasks, isOwnerActive) {
	return tasks.some((task) => hasUnfinishedAttempt(task) && !isOwnerActive(task.runOwner));
}

async function refreshSchedulerState(options) {
	const revisionBeforeRead = options.currentRevision();
	let snapshot = await options.store.read();
	const readRevision = snapshot.revision;
	if (needsInterruptedRunRecovery(snapshot.tasks, options.isOwnerActive)) {
		const transaction = await options.store.transact((tasks) =>
			options.recoverInterrupted(tasks, options.now(), { isOwnerActive: options.isOwnerActive }),
		);
		snapshot = transaction;
	}
	const replaced = wasReplaced(readRevision, revisionBeforeRead, options.currentRevision());
	const changed = reconcileSnapshot(snapshot, options.currentRevision(), options.install, options.reconcile, replaced);
	// A process may have exited without changing the state revision.
	await options.recoverWakes?.(snapshot.pendingWakes);
	return changed;
}

// Timers have no caller to consume a rejected promise. Keep both the work and
// its error reporter inside the boundary (a stale UI can fail while reporting).
async function runInBackground(run, onError) {
	try {
		await run();
	} catch (error) {
		try {
			await onError?.(error);
		} catch {
			// Never turn an error-reporting failure into an unhandled rejection.
		}
	}
}

function createRefreshLoop(options) {
	let handle;
	let inFlight = false;

	async function tick(generation) {
		if (inFlight) return;
		inFlight = true;
		try {
			await runInBackground(() => options.run(generation), options.onError);
		} finally {
			inFlight = false;
		}
	}

	function stop() {
		if (handle !== undefined) options.clearInterval(handle);
		handle = undefined;
	}

	function start(generation) {
		stop();
		handle = options.setInterval(() => tick(generation), options.intervalMs);
		handle?.unref?.();
	}

	return { start, stop, tick };
}

// Pi can host multiple scheduler instances in one process, and it evaluates
// this module again for each of them. Keep their live IDs on the global object.
const liveWakeOwners = globalThis[Symbol.for("pi-scheduler.liveWakeOwners")] ??= new Set();

// Every attempt this process is executing, by attempt ID. An attempt outlives
// the instance that started it when Pi replaces that instance on /reload or a
// session switch, so the next one must still see it, and be able to stop it.
// An attempt with this process's PID that is not listed here is dead: its owner
// had the same PID before a restart, or could not save how the attempt ended.
const liveAttempts = globalThis[Symbol.for("pi-scheduler.liveAttempts")] ??= new Map();

// What became of the wakes sent to Pi, by state file, until it is saved there.
// Kept here so that after /reload the next instance does not send them again.
//   unsavedWakes: sent before their run was saved, and whether their turn started.
//   startedWakes: saved, but not that their turn started.
//   unsavedOutcomes: the file still lists them as pending.
const sentWakesByFile = globalThis[Symbol.for("pi-scheduler.sentWakes")] ??= new Map();

function sentWakes(stateFile) {
	if (!sentWakesByFile.has(stateFile)) {
		sentWakesByFile.set(stateFile, { unsavedWakes: new Map(), startedWakes: new Set(), unsavedOutcomes: new Map() });
	}
	return sentWakesByFile.get(stateFile);
}

module.exports = { liveAttempts, liveWakeOwners, sentWakes, createRefreshLoop, reconcileSnapshot, refreshSchedulerState, runInBackground, wasReplaced };
