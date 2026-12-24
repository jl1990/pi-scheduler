"use strict";

const { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } = require("node:fs/promises");
const { homedir, tmpdir } = require("node:os");
const { basename, dirname, join, relative, resolve, sep } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { createRequire } = require("node:module");
const lockfile = require("proper-lockfile");

// The fs implementation proper-lockfile would use by default.
const lockfileFs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");

const LOCK_UPDATE_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const RETAKE_LOCK_MS = 1_000;
const NOT_WRITABLE = ["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT"];
const NOT_THERE = ["ENOENT", "ENOTDIR"];

// proper-lockfile caches its mtime precision on the fs object with a non-configurable
// property. Hosts may hand modules out through a Proxy whose reads do not reflect that
// write, which breaks a Proxy invariant inside an fs callback and kills the process.
// Give the library a plain object we own so its cache lands somewhere ordinary.
function createLockFs(base) {
	const methods = ["mkdir", "realpath", "rmdir", "rmdirSync", "stat", "utimes"];
	let acquired = false;
	let seen;
	return {
		...Object.fromEntries(methods.map((name) => [name, (...args) => base[name](...args)])),
		mkdir: (path, callback) => base.mkdir(path, (error) => {
			acquired = !error;
			callback(error);
		}),
		// After the computer slept, the lock of a live process looks as old as that of
		// a dead one. A live process refreshes it, so only take one that stays the same.
		stat: (path, callback) => base.stat(path, (error, stat) => {
			if (error || acquired) return callback(error, stat);
			const now = performance.now();
			if (seen?.mtimeMs !== stat.mtimeMs) seen = { mtimeMs: stat.mtimeMs, at: now };
			if (now - seen.at < 2 * LOCK_UPDATE_MS) return callback(null, { mtime: new Date() });
			// The clock of its owner may have been ahead, so the date alone is not enough.
			callback(null, now - seen.at < LOCK_STALE_MS ? stat : { mtime: new Date(0) });
		}),
	};
}

/* node:coverage disable */
function ignoreCleanupError() {}
/* node:coverage enable */

function validWake(wake) {
	return typeof wake?.taskId === "string" && typeof wake.attemptId === "string"
		&& typeof wake.sessionFile === "string" && wake.sessionFile.length > 0
		&& Number.isSafeInteger(wake.pid) && wake.pid > 0
		&& (wake.instanceId === undefined || (typeof wake.instanceId === "string" && wake.instanceId.trim().length > 0))
		&& ["prompt", "message", "shell"].includes(wake.action) && typeof wake.content === "string"
		// These are replayed into Pi and its renderer, so hand-edited state must keep their shape.
		&& (wake.details === undefined || (typeof wake.details === "object" && wake.details !== null && !Array.isArray(wake.details)))
		&& (wake.fallback === undefined || typeof wake.fallback === "string")
		&& (wake.createdAt === undefined || (typeof wake.createdAt === "string" && Number.isFinite(Date.parse(wake.createdAt))));
}

// Runs fn while holding the cross-process lock on file; the widget store takes
// it too, since another Pi may keep its task state in widget.json. fn receives
// assertLock, which throws once the lease is lost.
async function withFileLock(file, fn) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	let compromised;
	const release = await lockfile.lock(file, {
		fs: createLockFs(lockfileFs),
		realpath: false,
		// This callback runs on the library's heartbeat, outside our promise chain.
		// Record ownership loss instead of throwing out of the timer into Pi.
		onCompromised: (error) => { compromised = error; },
		stale: LOCK_STALE_MS,
		update: LOCK_UPDATE_MS,
		retries: { retries: 100, minTimeout: 10, maxTimeout: 100, randomize: true },
	});
	const assertLock = () => {
		if (compromised) throw compromised;
	};
	try {
		assertLock();
		return await fn(assertLock);
	} finally {
		// proper-lockfile already invalidates compromised leases. Releasing one
		// would raise ERELEASED and hide the original compromise error.
		if (!compromised) await release();
	}
}

// Tells two states with the same revision apart, which a restored file can lead to.
function identityOf(raw) {
	return createHash("sha256").update(raw).digest("hex");
}

// The transactions this process committed. Pi evaluates this module again for
// each scheduler instance, so the count is kept on the global object.
const commits = globalThis[Symbol.for("pi-scheduler.commits")] ??= { count: 0 };

function createTaskStore(options) {
	const stateFile = options.stateFile;
	const contenders = new Map();
	const sanitize = options.sanitize ?? ((tasks) => tasks);
	// Can repair the state that a transaction starts from.
	const prepare = options.prepare ?? (() => {});
	// Sees each state that is read, and the state before and after each transaction.
	function observe(snapshot) {
		// A peer may finish or remove a task before we retry its command lock.
		if (contenders.size) {
			const pending = new Set(snapshot.tasks.filter(task => task.status === "pending").map(task => task.id));
			for (const id of contenders.keys()) {
				if (!pending.has(id)) contenders.delete(id);
			}
		}
		options.observe?.(snapshot);
	}

	async function readUnlocked() {
		try {
			const raw = await readFile(stateFile, "utf8");
			const parsed = JSON.parse(raw);
			const pendingWakes = Array.isArray(parsed.pendingWakes) ? parsed.pendingWakes.filter(validWake) : [];
			// Give undated legacy wakes a full retention period. The next transaction saves the date.
			for (const wake of pendingWakes) wake.createdAt ??= new Date().toISOString();
			return {
				tasks: sanitize(parsed.tasks ?? parsed),
				pendingWakes,
				revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
				identity: identityOf(raw),
			};
		} catch (error) {
			if (error?.code === "ENOENT") return { tasks: [], pendingWakes: [], revision: 0, identity: "" };
			throw error;
		}
	}

	async function writeUnlocked({ tasks, pendingWakes, revision }, assertLock) {
		await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
		const payload = JSON.stringify({ version: 2, revision, updatedAt: new Date().toISOString(), tasks, pendingWakes }, null, 2) + "\n";
		const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
		try {
			assertLock();
			// Prompts and command output are private to the user. The rename also
			// tightens a file that an earlier version left readable by others.
			await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
			assertLock();
			await rename(tmp, stateFile);
			assertLock();
		} catch (error) {
			// Best-effort cleanup must not hide the transaction's original failure.
			// rm with force only rejects on unexpected I/O errors.
			await rm(tmp, { force: true }).catch(ignoreCleanupError);
			throw error;
		}
		return identityOf(payload);
	}

	async function read() {
		const before = commits.count;
		const snapshot = await readUnlocked();
		// It may be older than what a transaction reported in the meantime.
		if (commits.count === before) observe(snapshot);
		return snapshot;
	}

	function transact(mutator) {
		return withFileLock(stateFile, async (assertLock) => {
			const snapshot = await readUnlocked();
			assertLock();
			prepare(snapshot.tasks);
			observe(snapshot);
			const result = await mutator(snapshot.tasks, snapshot.pendingWakes);
			assertLock();
			const next = { ...snapshot, revision: snapshot.revision + 1 };
			const identity = await writeUnlocked(next, assertLock);
			const committed = { ...next, identity, previousIdentity: snapshot.identity, result };
			commits.count++;
			observe(committed);
			return committed;
		});
	}

	// A command holds its own lock across the shell and the final state write.
	// Never wait for it under the state lock. Keep the heartbeat observation
	// across refreshes so a dead owner's lock eventually becomes reclaimable.
	async function tryLockCommand(id) {
		// A fresh peer can start before the first heartbeat notices a folder
		// swap. Take guards outside that folder first, in every place that can
		// hold one: a restore can also replace the parent, and a peer can have
		// another temporary or home directory. Keep the original lock for peers
		// using older versions or a different mount path.
		const path = resolve(stateFile);
		const folder = dirname(path);
		const nameFor = (place) => ".pi-scheduler-run-" + identityOf(JSON.stringify([place, basename(path), id]));
		// The "real" names follow links, for a peer that reaches the folder by another
		// path. The others do not, because a restore can switch a link. Two of the
		// places can be the same folder, so all names differ. A guard in the state
		// folder itself would be restored with it.
		const target = await realpath(folder).catch(() => folder);
		const real = nameFor(target) + "-real";
		// The parent may be the only shared location. If the folder itself is a link,
		// its target has another parent. If only a link above it leads there, the two
		// are one lock: keep the path as written, which follows a switched link.
		const parent = target === folder ? dirname(folder) : await realpath(dirname(folder));
		const elsewhere = join(parent, basename(folder)) !== target;
		// A link above the state folder can switch both the inner and parent
		// locks at once. Lock beside the link before starting the command so
		// a peer with private temp and home directories need not wait for a heartbeat.
		const linkGuards = [];
		if (parent !== dirname(folder)) {
			for (let dir = dirname(folder); dir !== dirname(dir); dir = dirname(dir)) {
				if ((await lstat(dir)).isSymbolicLink()) {
					// Peers may reach the same link through different prefixes.
					linkGuards.push(join(dirname(dir), nameFor(relative(dirname(dir), folder)) + "-link"));
				}
			}
		}
		const guards = [
			...linkGuards,
			resolve(tmpdir(), nameFor(folder)),
			resolve(tmpdir(), real),
			join(dirname(folder), nameFor(basename(folder))),
			...(elsewhere ? [join(dirname(target), nameFor(basename(target)))] : []),
			resolve(homedir(), nameFor(folder) + "-home"),
			resolve(homedir(), real + "-home"),
		].filter((file) => !file.startsWith(join(folder, sep)) && !file.startsWith(join(target, sep)));
		const inner = stateFile + ".run-" + identityOf(id);
		const releases = [];
		const unlock = async () => {
			for (const release of releases.reverse()) await release();
		};
		let claimed = false;
		try {
			let busy = false;
			for (const file of guards) {
				try {
					const release = await tryLock(id, file);
					if (release) releases.push(release);
					else busy = true;
				} catch (error) {
					// A lock that cannot be removed is one that a crash left behind.
					const unusable = NOT_WRITABLE.includes(error.code) || NOT_THERE.includes(error.code);
					if (unusable && (error.syscall === "rmdir" || !await guardExists(file).catch(() => true))) continue;
					if (error.syscall === "rmdir") {
						throw commandLockError(`Pi cannot delete the old lock ${file}.lock (${error.code}). Delete it yourself if no Pi is running this command.`, error);
					}
					const place = dirname(file);
					throw commandLockError(`Pi cannot check ${place} for a copy that is still running (${error.code}). Restore access to it`
						+ (place === resolve(tmpdir()) ? ", or start every Pi with TMPDIR set to a folder it can open." : "."), error);
				}
			}
			if (!guards.length) throw commandLockError(`Pi cannot protect commands while ${path} is not in a folder of its own. Move it to one.`);
			if (!busy && !releases.length) {
				throw commandLockError("Pi must be able to create a folder in one of these: " + [...new Set(guards.map(dirname))].join(", ") + ".");
			}
			// Observe both heartbeats together after a crash.
			const release = await tryLock(id, inner);
			if (!release) return undefined;
			releases.push(release);
			if (busy) return undefined;
			contenders.delete(id);
			claimed = true;
			return unlock;
		} finally {
			if (!claimed) await unlock();
		}
	}

	// The scheduler shows this message to the user.
	function commandLockError(message, cause) {
		return Object.assign(new Error(message, { cause }), { code: cause?.code, commandLock: true });
	}

	async function guardExists(file) {
		try {
			await stat(file + ".lock");
			return true;
		} catch (error) {
			// A denied lookup can hide a live guard from before a folder restore.
			if (NOT_THERE.includes(error.code)) return false;
			throw error;
		}
	}

	async function tryLock(id, file) {
		let release, retaking;
		let ended = false;
		const lock = (fs) => lockfile.lock(file, {
			fs, realpath: false, retries: 0, stale: LOCK_STALE_MS, update: LOCK_UPDATE_MS,
			onCompromised: () => {
				release = undefined;
				retaking = retake(createLockFs(lockfileFs));
			},
		});
		// The state folder can be replaced, or out of reach for a while. That is
		// no reason to stop the command, so take the lock again as soon as possible.
		const retake = async (fs) => {
			if (ended) return;
			try {
				release = await lock(fs);
			} catch {
				setTimeout(() => { retaking = retake(fs); }, RETAKE_LOCK_MS).unref();
			}
		};
		const watched = contenders.get(id) ?? new Map();
		contenders.set(id, watched);
		const fs = watched.get(file) ?? createLockFs(lockfileFs);
		watched.set(file, fs);
		try {
			release = await lock(fs);
		} catch (error) {
			if (error.code !== "ELOCKED") throw error;
			return undefined;
		}
		watched.delete(file);
		return async () => {
			ended = true;
			await retaking;
			// Nobody refreshes a lock that could not be removed, so it can be taken over.
			await release?.().catch(ignoreCleanupError);
		};
	}

	return { read, transact, tryLockCommand };
}

module.exports = { createTaskStore, withFileLock };
