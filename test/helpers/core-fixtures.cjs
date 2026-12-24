"use strict";

const { createScheduledTask } = require("../../extensions/scheduler/scheduler-core.cjs");

const NOW = new Date(2026, 6, 5, 12, 0, 0, 0);

function make(input, id = "task_a") {
	return createScheduledTask({ action: "notify", whenText: "10m", message: "hello", ...input }, NOW, () => id);
}

function makeShell(input = {}, id = "task_s") {
	return createScheduledTask({ action: "shell", whenText: "10m", command: "echo hi", ...input }, NOW, () => id);
}

module.exports = { NOW, make, makeShell };
