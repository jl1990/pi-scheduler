"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { deferred, makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { history, SHELL } = require("./helpers/running-command.cjs");

const quiet = { console: { ...console, error() {} } };

for (const [kind, task] of [["held", { action: "prompt", prompt: "wake", due: -1000 }], ["direct", SHELL]]) {
	for (const [retry, failure] of [["refresh", "before"], ["refresh", "after"], ["reload", "before"]]) {
		test(`a ${kind} wake is sent only once when saving its delivery failed ${failure} the write and the next ${retry} saves it`, async (t) => {
			const shared = await sharedState(t, { tasks: [makeTask(task)] });
			const hooks = {};
			const first = await shared.open({ hooks, sandbox: quiet });
			let idle = kind === "direct";
			first.context.isIdle = () => idle;
			// Pi starts the turn while the scheduler still saves the delivery.
			let failing = false;
			const fail = () => { if (failing && first.turns().length > 0) throw new Error("locked"); };
			hooks.beforeTransact = failure === "before" ? fail : undefined;
			hooks.mutated = failure === "after" ? fail : undefined;
			failing = true;
			await first.start();
			await until(async () => (await shared.read()).tasks[0].history?.length === 1, "run saved");
			await first.settle();
			idle = true;
			if (kind === "held") await first.events.agent_settled({}, first.context);
			await until(() => first.turns().length === 1, "sent");
			await first.settle();
			assert.deepEqual(history(await shared.read()), [["success", "pending"]], "the failure left it pending");
			failing = false;
			if (retry === "refresh") {
				await first.refresh();
				await first.settle();
			}
			await first.stop("reload");
			assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
			assert.deepEqual((await shared.read()).pendingWakes, []);
			const second = await shared.open();
			await second.start("reload");
			await sleep(30);
			assert.deepEqual(second.turns(), []);
		});
	}
}

test("a locked state file does not hold up quitting with a held wake", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	const hooks = {};
	const h = await shared.open({ hooks, sandbox: quiet });
	h.context.isIdle = () => false;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await h.settle();
	const lock = deferred();
	hooks.beforeTransact = () => lock.promise;
	const unlock = setTimeout(lock.resolve, 3000);
	const startedAt = Date.now();
	await h.stop();
	const waited = Date.now() - startedAt;
	clearTimeout(unlock);
	lock.resolve();
	assert.ok(waited < 2000, `quitting took ${waited} ms`);
	await until(async () => history(await shared.read())[0][1] === "session-suppressed", "saved once the lock is free");
});

test("a delivery that a refresh saved while it waited for the lock is not saved again", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const hooks = {};
	const h = await shared.open({ hooks });
	const lock = deferred();
	hooks.beforeTransact = () => {
		if (h.turns().length === 0) return;
		hooks.beforeTransact = undefined;
		return lock.promise;
	};
	await h.start();
	await until(() => h.turns().length === 1, "sent");
	await h.refresh();
	await until(async () => history(await shared.read())[0][1] === "delivered", "saved by the refresh");
	lock.resolve();
	await h.settle();
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
	assert.deepEqual((await shared.read()).pendingWakes, []);
});

test("the held wake of a task that was removed meanwhile is sent once and leaves nothing pending", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	const h = await shared.open();
	let idle = false;
	h.context.isIdle = () => idle;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await h.settle();
	await h.call("manage_scheduled_task", { action: "remove", id: (await shared.read()).tasks[0].id });
	idle = true;
	await h.events.agent_settled({}, h.context);
	await until(async () => (await shared.read()).pendingWakes.length === 0, "nothing pending");
	assert.equal(h.turns().length, 1);
});

test("a failure to save the suppression at shutdown is reported, whatever was thrown", async (t) => {
	const errors = [];
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	for (const thrown of [new Error("disk full"), "disk full"]) {
		const hooks = {};
		const h = await shared.open({ hooks, sandbox: { console: { ...console, error: (text) => errors.push(text) } } });
		h.context.isIdle = () => false;
		await h.start();
		await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
		await h.settle();
		hooks.beforeTransact = () => { throw thrown; };
		await h.stop();
		hooks.beforeTransact = undefined;
	}
	assert.deepEqual(errors, Array(2).fill("Failed to mark held scheduled wakes suppressed on shutdown: disk full"));
});

for (const when of ["still waits for the lock", "failed"]) {
	test(`a wake whose delivery ${when} at /reload is not sent again by the new instance`, async (t) => {
		const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
		const hooks = {};
		const first = await shared.open({ hooks, sandbox: quiet });
		let idle = false;
		first.context.isIdle = () => idle;
		await first.start();
		await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
		await first.settle();
		const lock = deferred();
		hooks.beforeTransact = () => { if (when === "failed") throw new Error("disk full"); return lock.promise; };
		idle = true;
		await first.events.agent_settled({}, first.context);
		await until(() => first.turns().length === 1, "sent");
		await first.stop("reload");
		const second = await shared.open();
		await second.start("reload");
		await sleep(30);
		await second.refresh();
		await second.settle();
		assert.deepEqual(second.turns(), []);
		assert.deepEqual(history(await shared.read()), [["success", "delivered"]], "the new instance saves it");
		assert.deepEqual((await shared.read()).pendingWakes, []);
		lock.resolve();
		await first.settle();
		assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
	});
}
