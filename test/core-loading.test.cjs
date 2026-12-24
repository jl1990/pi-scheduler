"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

const CORE_PATH = path.resolve(__dirname, "../extensions/scheduler/scheduler-core.cjs");

function copyCore(dir) {
	copyFileSync(CORE_PATH, path.join(dir, "scheduler-core.cjs"));
	cpSync(path.join(path.dirname(CORE_PATH), "domain"), path.join(dir, "domain"), { recursive: true });
}

// ---------------------------------------------------------------------------
// croner loading (pnpm symlink fallback)
// ---------------------------------------------------------------------------

test("croner is still found when the extension is loaded through a symlink that hides the real node_modules", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-link-"));
	try {
		const link = path.join(dir, "linked-core.cjs");
		symlinkSync(CORE_PATH, link);
		// --preserve-symlinks makes Node resolve from the link path, like Pi's extension loader.
		const out = execFileSync(process.execPath, ["--preserve-symlinks", "-e", `console.log(typeof require(${JSON.stringify(link)}).parseWhen)`], { encoding: "utf8" });
		assert.equal(out.trim(), "function");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a croner load failure other than a missing croner module is not swallowed by the fallback", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-broken-"));
	try {
		copyCore(dir);
		mkdirSync(path.join(dir, "node_modules", "croner"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "croner", "index.js"), "throw new Error('croner is broken');");
		assert.throws(
			() => execFileSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "scheduler-core.cjs"))})`], { encoding: "utf8", stdio: "pipe" }),
			(error) => /croner is broken/.test(String(error.stderr)),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing transitive dependency inside croner is reported, not mistaken for croner being absent", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-transitive-"));
	try {
		copyCore(dir);
		mkdirSync(path.join(dir, "node_modules", "croner"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "croner", "index.js"), "require('some-other-missing-dep');");
		assert.throws(
			() => execFileSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "scheduler-core.cjs"))})`], { encoding: "utf8", stdio: "pipe" }),
			(error) => /some-other-missing-dep/.test(String(error.stderr)),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
