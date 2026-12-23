"use strict";

const { hasUnfinishedAttempt } = require("./scheduler-core.cjs");

// Revisions only grow, so a read that started after a state was installed and
// returns an older revision, or the same one with other contents, means that
// tasks.json was deleted or restored. That is the state now, unless something
// else was installed while the read was under way.
function wasReplaced(read, installedBeforeRead, installed) {
	return installed === installedBeforeRead && read.revision <= installed.revision && read.identity !== installed.identity;
}

function reconcileSnapshot(snapshot, currentRevision, install, reconcile, replaced = false) {
	if (snapshot.revision <= currentRevision && !replaced) return false;
	install(snapshot);
	reconcile();
	return true;
}

function needsInterruptedRunRecovery(tasks, isOwnerActive) {
	return tasks.some((task) => hasUnfinishedAttempt(task) && !isOwnerActive(task.runOwner));
}

async function refreshSchedulerState(options) {
	const installedBeforeRead = options.installed();
	const read = await options.store.read();
	let snapshot = read;
	if (needsInterruptedRunRecovery(snapshot.tasks, options.isOwnerActive)) {
		const transaction = await options.store.transact((tasks) =>
			options.recoverInterrupted(tasks, options.now(), { isOwnerActive: options.isOwnerActive }),
		);
		snapshot = transaction;
	}
	const installed = options.installed();
	const replaced = wasReplaced(read, installedBeforeRead, installed);
	const changed = reconcileSnapshot(snapshot, installed.revision, options.install, options.reconcile, replaced);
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

// Until when wakes wait for a prompt that Pi is preparing, by session manager.
// These are times of performance.now(), which a change of the clock does not move.
// Pi goes on preparing it during /reload, and the next instance has to wait too.
const promptHolds = globalThis[Symbol.for("pi-scheduler.promptHolds")] ??= new WeakMap();

// Until when Pi can still be starting its extensions, by session manager, and 0
// after that. A /reload in the meantime ends before the launch does.
const launches = globalThis[Symbol.for("pi-scheduler.launches")] ??= new WeakMap();

module.exports = { launches, liveAttempts, liveWakeOwners, promptHolds, sentWakes, createRefreshLoop, reconcileSnapshot, refreshSchedulerState, runInBackground, wasReplaced };
