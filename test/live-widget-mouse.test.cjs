"use strict";

// Checks the scheduled-actions widget against the real pi-tui: clicks routed
// through Pi's containers toggle it, and its lines fit the terminal width.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const { harness } = require("./helpers/runtime-harness.cjs");
const { installedPiPackage } = require("./helpers/live-pi-session.cjs");

const ROOT = path.resolve(__dirname, "..");
const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi smoke tests" };

async function loadPiTui() {
	const codingAgent = process.env.PI_SCHEDULER_PI_PACKAGE || installedPiPackage();
	const requireFromPi = createRequire(path.join(codingAgent, "package.json"));
	return import(pathToFileURL(requireFromPi.resolve("@earendil-works/pi-tui")));
}

const click = (y) => ({
	type: "click", button: "left", x: 2, y, screenX: 2, screenY: y, width: 80, height: 10, shift: false, alt: false, ctrl: false,
});

test("a click routed through pi-tui containers toggles the widget, and lines fit the width", opts, async () => {
	const tui = await loadPiTui();
	const h = await harness(ROOT, async () => ({ code: 0 }), { truncateToWidth: tui.truncateToWidth });
	let widget;
	h.context.hasUI = true;
	h.context.ui = {
		notify() {},
		setStatus() {},
		setWidget: (_key, content) => { widget = content && content({ requestRender() {} }, {}); },
	};
	try {
		await h.start();
		await h.call("schedule_task", { action: "notify", type: "once", schedule: "1h", message: "x", name: "A task with a long name", scope: "session" });

		// Pi mounts extension widgets inside its widget container, below other content.
		const below = new tui.Container();
		below.addChild(widget);
		const root = new tui.Container();
		root.addChild({ render: () => ["editor"], invalidate() {} });
		root.addChild(below);

		const width = 30;
		const before = root.render(width);
		for (const line of before) assert.ok(tui.visibleWidth(line) <= width, `${JSON.stringify(line)} fits ${width} columns`);
		assert.equal(before.length, 3, "editor + header + one task");

		const result = root.handleMouse(click(1));
		assert.equal(result?.handled, true, "the click reached the widget");
		assert.deepEqual([...root.render(width)].length, 2, "collapsed to one line below the editor");

		root.handleMouse(click(1));
		assert.equal(root.render(width).length, 3, "expanded again");
		assert.equal(root.handleMouse(click(0)), undefined, "a click on the editor line does not toggle the widget");
	} finally {
		await h.close();
	}
});
