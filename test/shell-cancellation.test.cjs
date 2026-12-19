"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTaskStore } = require("../extensions/scheduler/task-store.cjs");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = `${__dirname}/..`;
const result = { code: 0, stdout: "late output", stderr: "", killed: false };
const noCompletion = h => {
	assert.equal(h.wakes.length, 0);
	assert.ok(h.messages.every(({ message }) => !/finished with exit code|Scheduled task .* failed:/.test(message.content)));
};

async function startRun(h, input = {}) {
	await h.start();
	return (await h.call("schedule_task", {
		action: "shell", type: "once", schedule: "0.03s", command: "check",
		wakeOn: "always", stopOn: "failure", ...input,
	})).details.task.id;
}

for (const path of ["cancel tool", "cancel command", "disable tool", "disable command", "update enabled", "remove tool", "remove command", "cleanup tool", "cleanup command"]) {
	test(`${path} stops only the owned shell attempt and drops late output`, async () => {
		let calls = 0, signal, close;
		const gate = new Promise(resolve => { close = resolve; });
		const h = await harness(ROOT, (_cmd, _args, options) => {
			calls++;
			signal = options.signal;
			return gate; // Even an executor that ignores abort must not leak its output.
		});
		h.context.ui = { notify() {} };
		try {
			const id = await startRun(h);
			await until(() => calls === 1, "shell started");
			if (path.startsWith("cancel")) {
				if (path.endsWith("tool")) await h.call("cancel_scheduled_task", { id });
				else await h.commands["schedule-cancel"].handler(id, h.context);
			} else if (path === "update enabled") {
				await h.call("manage_scheduled_task", { action: "update", id, enabled: false });
			} else {
				const [action, source] = path.split(" ");
				if (action === "cleanup") await h.call("cancel_scheduled_task", { id });
				if (source === "tool") await h.call("manage_scheduled_task", { action, id });
				else await h.commands[`schedule-${action}`].handler(id, h.context);
			}
			assert.equal(signal?.aborted, true);
			close(result);
			await h.settle();
			noCompletion(h);
			const [task] = await h.tasks();
			if (/^(remove|cleanup)/.test(path)) assert.equal(task, undefined);
			else {
				assert.equal(task.status, path.startsWith("cancel") ? "cancelled" : "pending");
				assert.equal(task.enabled, false);
				assert.equal(task.runOwner, undefined);
				assert.equal(task.runCount, 0);
				assert.equal(task.history[0].outcome.status, "cancelled");
				assert.equal(task.history[0].wakeDisposition, "not-requested");
			}
		} finally { close(result); await h.close(); }
	});
}

test("shared-store disable then re-enable still aborts the old attempt and preserves the new schedule", async () => {
	let refresh, calls = 0, signal, reject, resolve;
	const gate = new Promise((ok, fail) => { resolve = ok; reject = fail; });
	const h = await harness(ROOT, (_cmd, _args, options) => {
		calls++;
		signal = options.signal;
		return gate;
	}, { setInterval(fn) { refresh = fn; return { unref() {} }; }, clearInterval() {} });
	const store = createTaskStore({ stateFile: h.stateFile, sanitize: core.sanitizeTasks });
	try {
		const id = await startRun(h, { scope: "global" });
		await until(() => calls === 1, "shell started");
		await store.transact(tasks => core.disableScheduledTask(tasks, id));
		await store.transact(tasks => core.updateScheduledTask(tasks, id, { enabled: true, schedule: "1h" }));
		const [reenabled] = (await store.read()).tasks;
		await refresh();
		assert.equal(signal?.aborted, true);
		reject(new Error("aborted"));
		await h.settle();
		const [task] = await h.tasks();
		assert.equal(task.status, "pending");
		assert.equal(task.enabled, true);
		assert.equal(task.runOwner, undefined);
		assert.equal(task.nextRun, reenabled.nextRun);
		assert.equal(task.history[0].outcome.status, "cancelled");
		assert.equal(calls, 1);
		noCompletion(h);
	} finally { resolve(result); await h.close(); }
});

test("cancelling one attempt leaves an unrelated running shell alone", async () => {
	const signals = new Map();
	let resolve;
	const gate = new Promise(ok => { resolve = ok; });
	const h = await harness(ROOT, (_cmd, args, options) => {
		signals.set(args.at(-1), options.signal);
		return gate;
	});
	try {
		const stopped = await startRun(h, { command: "first" });
		const other = (await h.call("schedule_task", {
			action: "shell", type: "once", schedule: "0.03s", command: "second", wakeOn: "never", quiet: false,
		})).details.task.id;
		await until(() => signals.size === 2, "both shells started");
		const cancellation = await h.call("cancel_scheduled_task", { id: stopped });
		assert.match(cancellation.content[0].text, /stop requested/);
		assert.equal(signals.get("first")?.aborted, true);
		assert.equal(signals.get("second")?.aborted, false);
		resolve(result);
		await h.settle();
		const [first, second] = await h.tasks();
		assert.equal(first.history[0].outcome.status, "cancelled");
		assert.equal(second.history[0].outcome.status, "success");
		const completions = h.messages.filter(({ message }) => message.content.includes("finished with exit code"));
		assert.equal(completions.length, 1);
		assert.equal(completions[0].message.details.task.id, other);
	} finally { resolve(result); await h.close(); }
});

test("completion observes an external cancellation even before the next refresh", async () => {
	let started, resolve;
	const gate = new Promise(ok => { resolve = ok; });
	const h = await harness(ROOT, () => { started = true; return gate; });
	try {
		const id = await startRun(h, { scope: "global" });
		await until(() => started, "shell started");
		const store = createTaskStore({ stateFile: h.stateFile, sanitize: core.sanitizeTasks });
		await store.transact(tasks => core.cancelScheduledTask(tasks, id));
		resolve(result);
		await h.settle();
		noCompletion(h);
		assert.equal((await h.tasks())[0].history[0].outcome.status, "cancelled");
	} finally { resolve(result); await h.close(); }
});
