"use strict";

const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");

/* node:coverage disable */
function ignoreCleanupError() {}
/* node:coverage enable */

function parseStoredPreference(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (typeof value.enabled !== "boolean" || typeof value.collapsed !== "boolean") return undefined;
	return { enabled: value.enabled, collapsed: value.collapsed };
}

function createWidgetStore(options) {
	const widgetFile = join(dirname(options.stateFile), "widget.json");
	let pendingWrite = Promise.resolve();

	async function read() {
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
			await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
			await rename(tmp, widgetFile);
		} catch (error) {
			await rm(tmp, { force: true }).catch(ignoreCleanupError);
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

	return { widgetFile, read, write };
}

module.exports = { createWidgetStore };
