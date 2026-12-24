"use strict";

const { until } = require("./runtime-harness.cjs");
const { deferred } = require("./shared-state.cjs");

const history = (state) => state.tasks[0].history?.map((run) => [run.outcome.status, run.wakeDisposition]);
const SHELL = { action: "shell", command: "slow", wakeOn: "always", followUpPrompt: "Look at the result.", due: -1000 };

// A command that runs until the test ends it, or until its signal is aborted.
function command() {
	const gate = deferred();
	const run = { started: false, stopped: false, finish: () => gate.resolve({ code: 0, stdout: "done", stderr: "", killed: false }) };
	run.exec = (_file, _args, { signal }) => {
		run.started = true;
		signal.addEventListener("abort", () => {
			run.stopped = true;
			gate.resolve({ code: 143, stdout: "", stderr: "", killed: true });
		});
		return gate.promise;
	};
	return run;
}

async function startCommand(shared, options) {
	const run = command();
	const first = await shared.open({ exec: run.exec, ...options });
	await first.start();
	await until(() => run.started, "command started");
	return { run, first };
}

const notified = (first) => {
	const notices = [];
	first.context.ui = { notify: (text) => notices.push(text), setWidget() {} };
	return notices;
};

module.exports = { history, SHELL, command, startCommand, notified };
