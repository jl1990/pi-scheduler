"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { harness } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");

test("mutation responses only include pending tasks visible to the calling session", async () => {
	const h = await harness(ROOT, async () => assert.fail("no task should run"));
	try {
		await h.start();
		const other = {
			...h.context,
			cwd: path.join(ROOT, "other-project"),
			sessionManager: { getSessionFile: () => `${h.context.sessionManager.getSessionFile()}.other` },
		};
		const schedule = (scope, ctx) => h.tools.schedule_task.execute("visibility", {
			action: "prompt", type: "once", schedule: "1h", scope, prompt: `${scope} reminder`,
		}, undefined, undefined, ctx);
		await schedule("session", other);
		await schedule("cwd", other);
		const shared = await schedule("global", other);
		const created = await schedule("session", h.context);
		const id = created.details.task.id;
		const managed = await h.call("manage_scheduled_task", { action: "update", id, name: "renamed" });
		const cancelled = await h.call("cancel_scheduled_task", { id });
		const pendingIds = result => result.details.pending.map(task => task.id).sort();
		const globalId = shared.details.task.id;
		assert.deepEqual(pendingIds(created), [id, globalId].sort());
		assert.deepEqual(pendingIds(managed), [id, globalId].sort());
		assert.deepEqual(pendingIds(cancelled), [globalId]);
	} finally { await h.close(); }
});
