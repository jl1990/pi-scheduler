const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { until } = require("./helpers/runtime-harness.cjs");
const { startLivePi } = require("./helpers/live-pi-session.cjs");

// Pi prepares a run (compaction, before_agent_start, tool loadout) before it
// starts, and pi.sendMessage does not tell the extension when that fails. Only
// _prepareRun is wrapped here: Pi's own agent loop must emit the events.
// startLivePi blocks the model request, so no provider is contacted.
const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi wake confirmation tests" };

const PAYLOADS = {
	shell: { command: "printf checked", wakeOn: "always", followUpPrompt: "Review the output." },
	prompt: { prompt: "Review the PR." },
	message: { message: "Review the PR.", triggerTurn: true },
};

for (const action of Object.keys(PAYLOADS)) {
	for (const rejected of [false, true]) {
		test(`real Pi: ${action} wake is ${rejected ? "never delivered when Pi rejects the run" : "delivered once Pi starts the run"}`, opts, async () => {
			const pi = await startLivePi();
			let release;
			const gate = new Promise((resolve) => { release = resolve; });
			try {
				const { session } = pi;
				const errors = [];
				session.extensionRunner.onError((error) => errors.push(error));
				const prepareRun = session._prepareRun.bind(session);
				let preparing = false;
				session._prepareRun = async (trigger) => {
					const messages = await prepareRun(trigger);
					preparing = true;
					await gate;
					if (rejected) throw new Error("preparation failed");
					return messages;
				};
				const scheduled = await pi.tool("schedule_task").execute(`confirm-${action}`, {
					action, scope: "cwd", schedule: "0.05s", ...PAYLOADS[action],
				}, undefined, undefined);
				const id = scheduled.details.task.id;
				const run = () => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks.find((task) => task.id === id)?.history?.[0];

				await until(() => preparing, "Pi is preparing the run");
				await until(() => run()?.wakeDisposition === "dispatching", "the wake is recorded as unconfirmed");

				release();
				if (rejected) {
					await until(() => errors.some((error) => error.event === "send_message"), "Pi reported the rejected send");
					await new Promise((resolve) => setTimeout(resolve, 200));
					assert.equal(run().wakeDisposition, "dispatching");
				} else {
					await until(() => run().wakeDisposition === "delivered", "the start confirms the wake");
					await until(() => session.isIdle, "the turn ended");
					assert.deepEqual(errors, []);
				}
			} finally {
				release();
				await pi.close();
			}
		});
	}
}
