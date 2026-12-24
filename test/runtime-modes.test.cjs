"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { disposition, interrupted, cron, savedWake } = require("./helpers/prompt-holds.cjs");

test("the follow-up of an interrupted command is not sent while Pi is still starting the session", async (t) => {
	const shared = await sharedState(t, { tasks: [interrupted()] });
	const h = await shared.open();
	await h.start();
	assert.deepEqual(h.turns(), [], "Pi may still have the user's first prompt to send");
	assert.equal(disposition((await shared.read()).tasks[0]), "pending");
	await until(async () => disposition((await shared.read()).tasks[0]) === "delivered", "sent once Pi is done");
	assert.equal(h.turns().length, 1);
	assert.match(h.turns()[0], /interrupted[\s\S]*Check the deploy\./);
});

for (const mode of ["print", "json"]) {
	test(`${mode} mode leaves follow-ups for the next session`, async (t) => {
		const saved = makeTask({ action: "prompt", prompt: "saved wake", type: "interval" });
		const own = makeTask({ action: "shell", command: "check", wakeOn: "always", followUpPrompt: "Look.", due: -1000 });
		const shared = await sharedState(t, { tasks: [interrupted(), saved, own], pendingWakes: [savedWake(saved)] });
		const h = await shared.open({ mode });
		await h.start();
		await until(async () => (await shared.read()).tasks[2].history?.length === 1, "the session's own task still runs");
		await h.settle();
		for (const event of ["agent_end", "agent_settled"]) await h.events[event]({}, h.context);
		await h.refresh();
		await sleep(20);
		await h.stop();
		assert.deepEqual(h.turns(), []);
		assert.deepEqual((await shared.read()).tasks.map(disposition), ["pending", "pending", "pending"]);

		const next = await shared.open();
		await next.start();
		await until(async () => {
			// One wake per idle session, so let each turn settle.
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).tasks.every((task) => disposition(task) === "delivered");
		}, "delivered by the next session");
		assert.equal(next.turns().length, 3);
	});

	test(`${mode} mode does not use up the prompts of its session`, async (t) => {
		const input = { type: "interval", schedule: "1h", due: -1000 };
		const shared = await sharedState(t, { tasks: [
			makeTask({ ...input, action: "prompt", prompt: "poll" }),
			makeTask({ ...input, action: "message", message: "turn", triggerTurn: true }),
			makeTask({ ...input, action: "message", message: "text", triggerTurn: false }),
			makeTask({ ...input, action: "prompt", prompt: "ends soon", expiresIn: "10s" }),
		] });
		for (let run = 1; run <= 2; run++) {
			const h = await shared.open({ mode });
			await h.start();
			await until(async () => {
				const { tasks, pendingWakes } = await shared.read();
				return pendingWakes.length === 1 && tasks[2].runCount === 1;
			}, "the last chance of a task is used and the text is sent");
			await h.refresh();
			await sleep(20);
			await h.stop();
			const { tasks, pendingWakes } = await shared.read();
			assert.deepEqual(tasks.map(({ runCount }) => runCount), [0, 0, 1, 1]);
			assert.equal(pendingWakes.length, 1);
		}
		const next = await shared.open();
		await next.start();
		await until(async () => {
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).tasks.every(({ runCount, runOwner }) => runCount === 1 && !runOwner);
		}, "run once by the next session");
		await until(async () => {
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).pendingWakes.length === 0;
		}, "all sent");
		assert.equal(next.turns().length, 3);
	});

	test(`${mode} mode catches up a command behind prompts that it cannot run`, async (t) => {
		const missed = (minutes, input) => makeTask({ type: "cron", schedule: "0 0 0 1 1 *", due: -minutes * 60_000, ...input });
		const prompts = [1, 2].map((minutes) => missed(minutes, { action: "prompt", prompt: "wait" }));
		const shared = await sharedState(t, { tasks: [...prompts, missed(3, { message: "behind" })].map((task) => {
			const at = new Date(task.nextRun);
			return { ...task, schedule: `${at.getSeconds()} ${at.getMinutes()} ${at.getHours()} * * *` };
		}) });
		const h = await shared.open({ mode, env: { PI_SCHEDULER_CATCHUP_MAX: "2" } });
		await h.start();
		await until(async () => (await shared.read()).tasks[2].runCount === 1, "caught up");
		await h.stop();
		assert.deepEqual((await shared.read()).tasks.map(({ runCount }) => runCount), [0, 0, 1]);
	});

	test(`${mode} mode does not run or move shared tasks`, async (t) => {
		const tasks = ["cwd", "global"].flatMap((scope) => [
			makeTask({ scope, message: `${scope} once`, due: -1000 }),
			makeTask({ scope, message: `${scope} interval`, type: "interval", schedule: "1s", due: -1000 }),
			cron({ scope, message: `${scope} cron` }),
		]);
		const shared = await sharedState(t, { tasks: [...tasks, makeTask({ message: "own once", due: -1000 }), cron({ message: "own cron" })] });
		const env = { PI_SCHEDULER_CATCHUP_MAX: "1" };
		const h = await shared.open({ mode, env });
		await h.start();
		await until(() => h.shown().length === 2, "the session's own tasks run");
		await h.refresh();
		await h.settle();
		const after = (await shared.read()).tasks;
		for (const [index, task] of tasks.entries()) {
			assert.equal(after[index].nextRun, task.nextRun);
			assert.equal(after[index].status, "pending");
			assert.equal(after[index].runCount, 0);
		}
		assert.deepEqual([...h.shown()].sort(), ["🔔 own cron", "🔔 own once"], "shared tasks do not use up the catch-up limit");
		assert.equal((await h.call("list_scheduled_tasks", {})).details.tasks.length, 8, "they are still listed");
	});
}

test("rpc mode runs shared tasks and delivers wakes", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "go", scope: "global", due: -1000 })] });
	const h = await shared.open({ mode: "rpc" });
	await h.start();
	await until(() => h.turns().length === 1, "wake sent");
});
