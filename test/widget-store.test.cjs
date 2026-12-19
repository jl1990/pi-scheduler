"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } = require("node:fs/promises");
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

test("a read after a failed in-flight write does not throw and reads what is on disk", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		// A directory at widget.json makes the rename fail and the read find nothing usable.
		await mkdir(store.widgetFile);
		const failed = assert.rejects(store.write({ enabled: false, collapsed: false }));
		assert.equal(await store.read(), undefined);
		await failed;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a state file named widget.json does not share its path with the widget preference", async () => {
	const dir = await makeTempDir();
	try {
		const stateFile = join(dir, "widget.json");
		const store = createWidgetStore({ stateFile });
		assert.notEqual(store.widgetFile, stateFile);
		assert.equal(store.widgetFile, join(dir, "widget-preference.json"));
		await writeFile(stateFile, "{\"tasks\":[]}\n");
		await store.write({ enabled: true, collapsed: true });
		assert.equal(await readFile(stateFile, "utf8"), "{\"tasks\":[]}\n");

		// Case-insensitive file systems would map Widget.JSON onto widget.json.
		const upper = createWidgetStore({ stateFile: join(dir, "Widget.JSON") });
		assert.equal(upper.widgetFile, join(dir, "widget-preference.json"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("flush waits for queued writes and never rejects", async () => {
	const dir = await makeTempDir();
	try {
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		const done = store.write({ enabled: true, collapsed: true });
		await store.flush();
		assert.deepEqual(JSON.parse(await readFile(store.widgetFile, "utf8")), { version: 1, enabled: true, collapsed: true });
		await done;

		await rm(store.widgetFile);
		await mkdir(store.widgetFile);
		const failed = assert.rejects(store.write({ enabled: false, collapsed: false }));
		await store.flush();
		await failed;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a widget.json that holds something else, such as another instance's tasks, is never overwritten", async () => {
	const dir = await makeTempDir();
	try {
		// Another Pi uses /dir/widget.json as its task state; this one uses /dir/tasks.json.
		const otherTasks = "{\n  \"revision\": 3,\n  \"tasks\": [{\"id\": \"task_keep\"}]\n}\n";
		await writeFile(join(dir, "widget.json"), otherTasks);
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		await assert.rejects(store.write({ enabled: true, collapsed: true }), /not a widget preference/);
		assert.equal(await readFile(join(dir, "widget.json"), "utf8"), otherTasks);
		assert.deepEqual((await readdir(dir)).sort(), ["widget.json"], "no temp file left behind");
		assert.equal(await store.read(), undefined);

		for (const other of ["[]", "{\"pendingWakes\": []}", "{\"revision\": 1}"]) {
			await writeFile(join(dir, "widget.json"), other);
			await assert.rejects(store.write({ enabled: true, collapsed: true }), /not a widget preference/);
			assert.equal(await readFile(join(dir, "widget.json"), "utf8"), other);
		}

		// Anything else is a damaged or hand-edited preference, so it can be replaced.
		for (const damaged of ["{oops", "null", "42", "{\"enabled\": true, \"collapsed\": false, \"theme\": \"x\"}"]) {
			await writeFile(join(dir, "widget.json"), damaged);
			await store.write({ enabled: true, collapsed: true });
			assert.deepEqual(await store.read(), { enabled: true, collapsed: true }, damaged);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a widget save waits for the lock of another Pi that keeps its tasks in widget.json", async () => {
	const dir = await makeTempDir();
	try {
		const { createTaskStore } = require("../extensions/scheduler/task-store.cjs");
		const otherPi = createTaskStore({ stateFile: join(dir, "widget.json") });
		const store = createWidgetStore({ stateFile: join(dir, "tasks.json") });
		let release;
		const held = new Promise((resolve) => { release = resolve; });
		let locked;
		const isLocked = new Promise((resolve) => { locked = resolve; });
		// The other Pi holds its lock while widget.json does not exist yet.
		const transaction = otherPi.transact(async (tasks) => {
			locked();
			await held;
			tasks.push({ id: "task_keep" });
		});
		await isLocked;
		let settled = false;
		const save = store.write({ enabled: true, collapsed: true }).finally(() => { settled = true; });
		save.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(settled, false, "the save waits while the other Pi holds the lock");
		release();
		await transaction;
		await assert.rejects(save, /not a widget preference/);
		assert.deepEqual((await otherPi.read()).tasks, [{ id: "task_keep" }]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
