const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("CI accepts pull requests targeting feature branches in the PR stack", () => {
	const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/test.yml"), "utf8");
	const event = workflow.match(/^  pull_request:[^\n]*(?:\n(?: {4}[^\n]*|[ \t]*))*/m);
	assert.ok(event, "the test workflow must run on pull requests");
	assert.doesNotMatch(event[0], /branches(?:-ignore)?\s*:/, "PR tests must not filter out stacked feature-branch bases");
});

test("the coverage gate keeps Node's coverage files on tmpfs", () => {
	// Node merges the per-process coverage files in directory order, and the
	// merged result depends on that order. On ext4 the order changes each run.
	const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/test.yml"), "utf8");
	const step = workflow.match(/- name: Run tests with coverage thresholds\n(?: {8}[^\n]*\n)+/);
	assert.ok(step, "the coverage step must exist");
	assert.match(step[0], /TMPDIR: \/dev\/shm/);
	assert.match(step[0], /run: pnpm test:coverage/);
});
