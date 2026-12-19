"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createWidgetStore } = require("../extensions/scheduler/widget-store.cjs");

async function makeTempDir() {
	return mkdtemp(join(tmpdir(), "pi-scheduler-widget-store-"));
}

test("missing widget preference file reads as undefined without creating files", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		assert.equal(store.widgetFile, join(dir, "widget.json"));
		assert.equal(await store.read(), undefined);
		assert.deepEqual(await readdir(dir), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("widget preference writes atomically beside tasks.json with user-only permissions", async () => {
	const dir = await makeTempDir();
	try {
		const nested = join(dir, "state");
		const store = createWidgetStore({ stateFile: join(nested, "tasks.json") });
		await store.write({ enabled: true, collapsed: true });

		assert.deepEqual(await store.read(), { enabled: true, collapsed: true });
		const raw = JSON.parse(await readFile(join(nested, "widget.json"), "utf8"));
		assert.deepEqual(raw, { version: 1, enabled: true, collapsed: true });
		if (process.platform !== "win32") {
			assert.equal((await stat(nested)).mode & 0o077, 0);
			assert.equal((await stat(join(nested, "widget.json"))).mode & 0o077, 0);
		}
		assert.deepEqual(await readdir(nested), ["widget.json"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("malformed or invalid widget preference files fall back to undefined", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		for (const raw of [
			"{not json",
			"null",
			"42",
			"[]",
			JSON.stringify({ enabled: "yes", collapsed: false }),
			JSON.stringify({ enabled: true, collapsed: "no" }),
			JSON.stringify({ enabled: true }),
		]) {
			await writeFile(store.widgetFile, raw, "utf8");
			assert.equal(await store.read(), undefined, `expected undefined for ${raw}`);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("concurrent widget preference writes serialize so the last update wins", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		await Promise.all([
			store.write({ enabled: true, collapsed: true }),
			store.write({ enabled: true, collapsed: false }),
			store.write({ enabled: false, collapsed: true }),
		]);
		assert.deepEqual(await store.read(), { enabled: false, collapsed: true });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a failed write cleans up its temp file and does not block later writes", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		// A directory at widget.json causes rename() to fail.
		await mkdir(store.widgetFile);
		await assert.rejects(() => store.write({ enabled: true, collapsed: true }));
		assert.deepEqual(await readdir(dir), ["widget.json"], "no leftover temp files");

		await rm(store.widgetFile, { recursive: true });
		await store.write({ enabled: true, collapsed: true });
		assert.deepEqual(await store.read(), { enabled: true, collapsed: true });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a read waits for writes still in flight so a quick session switch sees the latest mode", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		await store.write({ enabled: true, collapsed: false });
		const pending = store.write({ enabled: true, collapsed: true });
		assert.deepEqual(await store.read(), { enabled: true, collapsed: true });
		await pending;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a read after a failed in-flight write falls back to what is on disk", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		await store.write({ enabled: true, collapsed: false });
		// A read-only directory makes the temp-file write fail but keeps widget.json readable.
		await chmod(dir, 0o500);
		const failed = assert.rejects(store.write({ enabled: false, collapsed: false }));
		assert.deepEqual(await store.read(), { enabled: true, collapsed: false });
		await failed;
	} finally {
		await chmod(dir, 0o700);
		await rm(dir, { recursive: true, force: true });
	}
});
