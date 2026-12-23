"use strict";

// Races around claiming an interrupted shell's wake: the session can become
// busy or end while the claim waits for, or returns from, the shared store.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createRequire } = require("node:module");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const OWNER = path.join(ROOT, "owner.jsonl");
const DEAD_PID = 2147483647;

function interruptedTask() {
	const now = new Date();
	const task = core.createScheduledTask({
		action: "shell", type: "once", schedule: "1h", command: "check CI", cwd: ROOT,
		scope: "session", sessionFile: OWNER, wakeOn: "failure", failurePrompt: "Handle the lost CI watch.",
	}, now);
	core.markScheduledTaskRunning([task], task.id, now, { runOwner: { pid: DEAD_PID, sessionFile: OWNER, attemptId: task.id } });
	return task;
}

const hasNotice = (current, disposition) => current.some((task) => task.history?.some((entry) =>
	entry.outcome?.status === "interrupted" && entry.wakeDisposition === disposition));

async function raceRuntime({ insideClaim, afterClaim }) {
	let armed = true;
	const realRequire = createRequire(path.join(ROOT, "extensions/scheduler/index.ts"));
	const h = await harness(ROOT, async () => { throw new Error("must not rerun"); }, {
		require: (id) => {
			const module = realRequire(id);
			if (id !== "./task-store.cjs") return module;
			return {
				createTaskStore: (options) => {
					const store = module.createTaskStore(options);
					return {
						...store,
						transact: async (mutator) => {
							let claimed = false;
							const transaction = await store.transact(async (current, wakes) => {
								if (armed && insideClaim && hasNotice(current, "pending")) {
									armed = false;
									insideClaim();
								}
								const result = await mutator(current, wakes);
								claimed = armed && hasNotice(current, "dispatching");
								return result;
							});
							if (claimed) {
								armed = false;
								afterClaim?.();
							}
							return transaction;
						},
					};
				},
			};
		},
	});
	h.context.sessionManager = { getSessionFile: () => OWNER };
	await fs.writeFile(h.stateFile, JSON.stringify({ version: 1, tasks: [interruptedTask()] }));
	return h;
}

const disposition = async (h) => (await h.tasks())[0].history[0].wakeDisposition;

test("a session that turns busy right after claiming an interrupted wake keeps it pending and sends it once when idle", async () => {
	let idle = true;
	const h = await raceRuntime({ afterClaim: () => { idle = false; } });
	h.context.isIdle = () => idle;
	try {
		await h.start();
		await until(() => !idle, "claimed once the session has started");
		await h.settle();
		assert.equal(h.wakes.length, 0, "nothing is sent while the user's turn is running");
		assert.equal(await disposition(h), "pending", "the claim is released, not left dispatching");

		idle = true;
		await h.events.agent_settled({ aborted: false }, h.context);
		await until(async () => (await disposition(h)) === "delivered", "deferred wake delivered once idle");
		assert.equal(h.wakes.length, 1);
		assert.match(h.wakes[0].text, /interrupted[\s\S]*Handle the lost CI watch\./);

		await h.events.agent_settled({ aborted: false }, h.context);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await h.settle();
		assert.equal(h.wakes.length, 1, "never sent twice");
		assert.deepEqual(h.userMessages, []);
	} finally {
		await h.close();
	}
});

test("a session that ends while the claim waits for the store claims nothing", async () => {
	let h;
	h = await raceRuntime({ insideClaim: () => { h.events.session_shutdown({}, h.context); } });
	try {
		await h.start();
		await h.settle();
		assert.equal(h.wakes.length, 0);
		assert.equal(await disposition(h), "pending", "left for the owner's next session");
	} finally {
		await h.close();
	}
});
