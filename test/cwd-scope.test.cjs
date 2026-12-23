"use strict";

// A cwd task belongs to the project it was created in, wherever its command runs.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");

test("a cwd task with another cwd stays visible to its creator and runs there", async () => {
	const runs = [];
	const runtime = await harness(ROOT, async (_shell, [, command], { cwd }) => {
		runs.push({ command, cwd });
		return { code: 0, stdout: "", stderr: "" };
	});
	try {
		await runtime.start();
		const script = "# list files\nls -la\n";
		const { details } = await runtime.call("schedule_task", { action: "shell", scope: "cwd", cwd: "/elsewhere", schedule: "0.05s", command: script });
		const listed = await runtime.call("list_scheduled_tasks", {});
		assert.match(listed.content[0].text, new RegExp(details.task.id));
		await until(() => runs.length === 1, "the command to run");
		assert.deepEqual(runs, [{ command: script.trim(), cwd: "/elsewhere" }]);
		await runtime.settle();
	} finally {
		await runtime.close();
	}
});

test("moving a task to cwd scope keeps it visible to the session that moved it", async () => {
	const runtime = await harness(ROOT, async () => assert.fail("must not run"));
	try {
		await runtime.start();
		const { details } = await runtime.call("schedule_task", { action: "shell", scope: "global", cwd: "/elsewhere", schedule: "1h", command: "ls" });
		await runtime.call("manage_scheduled_task", { action: "update", id: details.task.id, scope: "cwd" });
		assert.equal((await runtime.tasks())[0].scope, "cwd");
		const listed = await runtime.call("list_scheduled_tasks", {});
		assert.match(listed.content[0].text, new RegExp(details.task.id));
	} finally {
		await runtime.close();
	}
});
