"use strict";

const { createHash } = require("node:crypto");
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
	if (needsInterruptedRunRecovery(snapshot.tasks, options.isOwnerActive) || options.mustSave?.(snapshot.tasks)) {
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

// Tells a saved owner from another program that the OS gave its PID to. Only Linux
// says enough about a process for that; elsewhere an owner is judged by its PID.
function createProcessTable(fs = require("node:fs")) {
	const read = (file) => fs.readFileSync(file, "utf8").trim();

	// The PID and the start time, in ticks since boot, which no change of the clock
	// moves. The name before them can hold spaces and parentheses.
	function readStat(id) {
		const stat = read(`/proc/${id}/stat`);
		return { pid: Number.parseInt(stat, 10), start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] };
	}

	function identify() {
		try {
			const { pid, start } = readStat("self");
			// This /proc is of another PID namespace.
			if (pid !== process.pid) return { pid: process.pid };
			const machine = read("/etc/machine-id");
			// An image leaves it empty until its first start.
			if (!/^[0-9a-f]{32}$/.test(machine)) return { pid: process.pid };
			// PIDs and start times only mean the same in the same namespaces of one
			// computer. Containers and computers can share the state file.
			const place = [
				machine, read("/proc/sys/kernel/hostname"),
				fs.statSync("/proc/self/ns/pid").ino, fs.statSync("/proc/self/ns/time", { throwIfNoEntry: false })?.ino,
			];
			const host = createHash("sha256").update(JSON.stringify(place)).digest("hex");
			return { pid, host, boot: read("/proc/sys/kernel/random/boot_id"), start };
		} catch {
			return { pid: process.pid };
		}
	}

	const processIdentity = identify();

	// Whether the owner's PID is known to belong to another program now. 0.11.1 takes
	// over a wake without changing owner.process, which then tells nothing about it.
	function isPidReused({ pid, instanceId, process: saved }) {
		if (!processIdentity.host || saved?.host !== processIdentity.host || saved.pid !== pid || saved.instanceId !== instanceId) return false;
		if (!saved.boot || !saved.start) return false;
		if (saved.boot !== processIdentity.boot) return true;
		try {
			const { start } = readStat(pid);
			return Boolean(start) && start !== saved.start;
		} catch {
			// It has just exited, or is hidden from this user.
			return false;
		}
	}

	function isProcessAlive(owner) {
		const pid = Number(owner?.pid);
		if (!Number.isSafeInteger(pid) || pid <= 0) return false;
		try {
			process.kill(pid, 0);
		} catch (error) {
			if (error?.code !== "EPERM") return false;
		}
		return !isPidReused(owner);
	}

	return { processIdentity, isProcessAlive };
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

// The state of each state file that this process saw last, and until when it does
// not start the commands of a restored one. Kept here so that the next instance
// also notices a restore just before /reload.
const seenStates = globalThis[Symbol.for("pi-scheduler.seenStates")] ??= new Map();

module.exports = { ...createProcessTable(), createProcessTable, launches, liveAttempts, liveWakeOwners, promptHolds, seenStates, sentWakes, createRefreshLoop, reconcileSnapshot, refreshSchedulerState, runInBackground, wasReplaced };
