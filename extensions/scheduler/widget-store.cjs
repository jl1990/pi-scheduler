"use strict";

const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { basename, dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { withFileLock } = require("./task-store.cjs");

function ignoreError() {}

function parseStoredPreference(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (typeof value.enabled !== "boolean" || typeof value.collapsed !== "boolean") return undefined;
	return { enabled: value.enabled, collapsed: value.collapsed };
}

// Pi builds a new extension instance on every session switch in the same
// process, so the live mode lives on the global object, per preference file.
const liveModes = globalThis[Symbol.for("pi-scheduler.widgetModes")] ??= new Map();

// Keys of the task state file (task-store.cjs).
const TASK_STATE_KEYS = ["tasks", "pendingWakes", "revision"];

// Another Pi may use a file named widget.json as its task state. Refuse to
// replace anything shaped like one; a damaged or hand-edited preference is fair game.
async function assertReplaceable(file) {
	let raw;
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		return;
	}
	const looksLikeTaskState = Array.isArray(value)
		|| (value !== null && typeof value === "object" && TASK_STATE_KEYS.some((key) => key in value));
	if (looksLikeTaskState) throw new Error(`Refusing to overwrite ${file}: it is not a widget preference`);
}

function createWidgetStore(options) {
	// A state file that is itself named widget.json must not be overwritten.
	// Compared case-insensitively for file systems that ignore case.
	const dir = dirname(options.stateFile);
	const clashes = basename(options.stateFile).toLowerCase() === "widget.json";
	const widgetFile = join(dir, clashes ? "widget-preference.json" : "widget.json");
	let pendingWrite = Promise.resolve();

	// Settles once queued writes finish. A failed write is already reported by
	// its caller and leaves the last good file in place.
	function flush() {
		return pendingWrite.catch(ignoreError);
	}

	async function read() {
		// A click persists in the background; wait for it so a quick session
		// switch does not restore the previous mode.
		await flush();
		try {
			const raw = await readFile(widgetFile, "utf8");
			return parseStoredPreference(JSON.parse(raw));
		} catch {
			return undefined;
		}
	}

	async function writeAtomic(preference) {
		await mkdir(dirname(widgetFile), { recursive: true, mode: 0o700 });
		const payload = JSON.stringify({
			version: 1,
			enabled: preference.enabled,
			collapsed: preference.collapsed,
		}, null, 2) + "\n";
		const tmp = `${widgetFile}.${process.pid}.${randomUUID()}.tmp`;
		try {
			// Hold the task store's lock on widget.json, so another Pi keeping its
			// tasks there cannot write between this check and the rename.
			await withFileLock(widgetFile, async (assertLock) => {
				await assertReplaceable(widgetFile);
				await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
				assertLock();
				await rename(tmp, widgetFile);
			});
		} catch (error) {
			await rm(tmp, { force: true }).catch(ignoreError);
			throw error;
		}
	}

	function write(preference) {
		// Serialize writes so rapid toggles (for example a double-click) cannot
		// reorder their atomic renames and leave an older mode on disk.
		const run = () => writeAtomic(preference);
		const next = pendingWrite.then(run, run);
		pendingWrite = next;
		return next;
	}

	function remember(preference) {
		liveModes.set(widgetFile, { enabled: preference.enabled, collapsed: preference.collapsed });
	}

	function live() {
		const mode = liveModes.get(widgetFile);
		return mode && { ...mode };
	}

	return { widgetFile, read, write, flush, remember, live };
}

module.exports = { createWidgetStore };
