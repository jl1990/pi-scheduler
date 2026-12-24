"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createMultiprocessHarness } = require("./helpers/multiprocess-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const waitFor = async (predicate, label, timeout = 8_000) => {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out: ${label}`);
};
const shQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const shellCommand = (file, body = "run") => `echo ${shQuote(body)} >> ${shQuote(file)}`;

test("two OS processes atomically claim one due occurrence and retain stop-on-success history", async () => {
	const h = await createMultiprocessHarness(ROOT);
	try {
		const first = h.worker("first");
		const second = h.worker("second");
		await first.call("start");
		await first.call("schedule", { action: "shell", type: "interval", schedule: "1s", scope: "cwd", command: shellCommand(h.markerFile, "claimed"), stopOn: "success", wakeOn: "never" });
		await Promise.all([second.call("start")]);
		assert.ok(Date.parse((await h.tasks()).tasks[0].nextRun) > Date.now());
		await waitFor(async () => (await h.tasks()).tasks[0]?.status === "fired", "stop-on-success completion");
		const state = await h.tasks();
		assert.equal((await fs.readFile(h.markerFile, "utf8")).trim().split("\n").length, 1);
		assert.equal(state.tasks[0].runCount, 1);
		assert.equal(state.tasks[0].history.length, 1);
		assert.equal(state.tasks[0].history[0].outcome.status, "success");
	} finally { await h.close(); }
});

test("a peer cancels the real shell process owned by another Pi instance", async () => {
	const h = await createMultiprocessHarness(ROOT);
	const owner = h.worker("owner");
	let pid;
	try {
		await owner.call("start");
		const pidFile = path.join(h.dir, "shell.pid");
		const created = await owner.call("schedule", {
			action: "shell", type: "once", schedule: "0.03s", scope: "cwd", timeoutMs: 20000,
			command: `printf '%s\\n' "$$" > ${shQuote(pidFile)}; exec sleep 15`, wakeOn: "always",
		});
		await waitFor(async () => {
			pid = Number(await fs.readFile(pidFile, "utf8").catch(() => ""));
			return pid > 0;
		}, "owned shell process started");
		process.kill(pid, 0);
		const peer = h.worker("peer");
		await peer.call("start");
		await peer.call("cancel", { id: created.details.task.id });
		await waitFor(async () => !!(await h.tasks()).tasks[0]?.history?.length, "owner refresh aborted shell");
		const [task] = (await h.tasks()).tasks;
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.equal(task.status, "cancelled");
		assert.equal(task.runOwner, undefined);
		assert.equal(task.history[0].outcome.status, "cancelled");
		assert.equal(task.history[0].outcome.killed, true);
	} finally {
		h.crash(owner); // Also cleans up any surviving shell in the failure path.
		await h.close();
	}
});

test("backoff interval is persisted and honored after another process reloads the state", async () => {
	const h = await createMultiprocessHarness(ROOT);
	try {
		const first = h.worker("first");
		const second = h.worker("second");
		await first.call("start");
		await first.call("schedule", { action: "shell", type: "interval", schedule: "0.3s", scope: "cwd", command: shellCommand(h.markerFile, "backoff"), backoff: { factor: 2, maxInterval: "1s" }, maxRuns: 2 });
		await waitFor(async () => (await h.tasks()).tasks[0]?.runCount === 1, "first run");
		let state = await h.tasks();
		assert.equal(state.tasks[0].backoff.currentIntervalMs, 600);
		assert.ok(Date.parse(state.tasks[0].nextRun) - Date.parse(state.tasks[0].lastRun) >= 550);
		await first.call("shutdown");
		await second.call("start");
		await waitFor(async () => (await h.tasks()).tasks[0]?.runCount === 2, "reloaded second run");
		state = await h.tasks();
		assert.equal(state.tasks[0].backoff.currentIntervalMs, 600);
		assert.equal(state.tasks[0].history.length, 2);
		assert.ok(Date.parse(state.tasks[0].history[1].startedAt) - Date.parse(state.tasks[0].history[0].completedAt) >= 550,
			"reloaded worker must wait for the backed-off delay, not the 300ms base interval");
	} finally { await h.close(); }
});

test("surviving process refresh recovers a crashed owner and an expired deadline prevents restart", async () => {
		{
			const h = await createMultiprocessHarness(ROOT);
			try {
				const owner = h.worker("owner");
				const survivor = h.worker("survivor");
				await owner.call("start");
				await owner.call("schedule", { action: "shell", type: "once", schedule: "0.1s", scope: "cwd", command: `sleep 2; ${shellCommand(h.markerFile, "execution")}`, expiresIn: "0.3s" });
				await waitFor(async () => (await h.tasks()).tasks[0]?.runOwner?.pid === owner.child.pid, "owner claim");
				await survivor.call("start");
				h.crash(owner);
				await owner.exitPromise;
				await waitFor(async () => {
					const task = (await h.tasks()).tasks[0];
					return task.status === "expired";
				}, "deadline expiry", 12_000);
				const state = await h.tasks();
				assert.equal(state.tasks[0].status, "expired");
				assert.equal(state.tasks[0].runCount, 1);
				assert.equal(state.tasks[0].history?.[0]?.outcome.status, "interrupted");
				await assert.rejects(fs.access(h.markerFile));
			} finally { await h.close(); }
		}
});

test("two processes racing after a crash deliver one saved wake without repeating the command", async () => {
	const h = await createMultiprocessHarness(ROOT);
	try {
		const owner = h.worker("busy");
		await owner.call("start", { busy: true });
		await owner.call("schedule", {
			action: "shell", schedule: "0.03s", command: shellCommand(h.markerFile), wakeOn: "always",
		});
		await waitFor(async () => (await h.tasks()).pendingWakes.length === 1
			&& !(await fs.readdir(path.dirname(h.stateFile))).includes("tasks.json.lock"), "completion committed and unlocked");
		h.crash(owner);
		await owner.exitPromise;
		const peers = [h.worker("first"), h.worker("second")];
		await Promise.all(peers.map(peer => peer.call("start")));
		await waitFor(async () => (await h.tasks()).tasks[0].result.wakeDisposition === "delivered", "wake acknowledged");
		const counts = await Promise.all(peers.map(peer => peer.call("wakeCount")));
		assert.equal(counts[0] + counts[1], 1);
		assert.deepEqual((await h.tasks()).pendingWakes, []);
		assert.equal(await fs.readFile(h.markerFile, "utf8"), "run\n");
	} finally { await h.close(); }
});

test("replacing tasks.json cannot start a second copy of a live command or block other tasks", async () => {
	const h = await createMultiprocessHarness(ROOT);
	const owner = h.worker("owner");
	const peer = h.worker("peer");
	const finish = path.join(h.dir, "finish");
	try {
		await owner.call("start");
		await owner.call("schedule", {
			action: "shell", schedule: "0.5s", scope: "global", wakeOn: "never",
			command: shellCommand(h.markerFile) + `; until test -f ${shQuote(finish)}; do sleep 0.05; done`,
		});
		const backup = await h.tasks();
		assert.equal(backup.tasks[0].status, "pending");
		const runs = () => fs.readFile(h.markerFile, "utf8").catch(() => "");
		await waitFor(async () => (await runs()).includes("run"), "first command started");
		// A fresh copy cannot be identified as restored by its timestamps.
		await fs.writeFile(h.stateFile, JSON.stringify({ ...backup, updatedAt: new Date().toISOString() }));
		await peer.call("start");
		await peer.call("schedule", {
			action: "shell", schedule: "0.1s", scope: "global", wakeOn: "never",
			command: shellCommand(h.markerFile, "other"),
		});
		await waitFor(async () => (await runs()).includes("other"), "unrelated command ran", 3000);
		assert.equal(await runs(), "run\nother\n");
		await fs.writeFile(finish, "");
		await waitFor(async () => (await h.tasks()).tasks.every(task => task.status === "fired"), "both tasks finished");
		assert.equal(await runs(), "run\nother\n");
	} finally {
		await fs.writeFile(finish, "");
		await h.close();
	}
});

test("switching a symlink to the parent keeps one command running across separate homes and temporary directories", async () => {
	const h = await createMultiprocessHarness(ROOT);
	const link = path.join(h.dir, "current");
	const statePath = path.join(link, "scheduler", "tasks.json");
	const finish = path.join(h.dir, "finish");
	const owner = h.worker("owner", { statePath });
	const peer = h.worker("peer", {
		statePath,
		tmp: await fs.mkdtemp(path.join(h.dir, "peer-tmp-")),
		home: await fs.mkdtemp(path.join(h.dir, "peer-home-")),
	});
	try {
		await fs.symlink(path.dirname(h.stateFile), link, "dir");
		await owner.call("start");
		await owner.call("schedule", {
			action: "shell", schedule: "0.5s", scope: "global", wakeOn: "never",
			command: `${shellCommand(h.markerFile)}; until test -f ${shQuote(finish)}; do sleep 0.05; done`,
		});
		const backup = await owner.call("tasks");
		assert.equal(backup.tasks[0].status, "pending");
		await waitFor(() => fs.readFile(h.markerFile, "utf8").catch(() => ""), "the command started");
		const replacement = path.join(h.dir, "restored");
		await fs.mkdir(path.join(replacement, "scheduler"), { recursive: true });
		await fs.writeFile(path.join(replacement, "scheduler", "tasks.json"), JSON.stringify(backup));
		await fs.symlink(replacement, link + ".new", "dir");
		await fs.rename(link + ".new", link);
		await peer.call("start");
		await waitFor(async () => (await peer.call("tasks")).tasks[0].status === "running", "restored task claimed");
		assert.equal((await peer.call("tasks")).tasks[0].runOwner.pid, owner.child.pid);
		await fs.writeFile(finish, "");
		await waitFor(async () => (await owner.call("tasks")).tasks[0].status === "fired", "command finished");
		assert.equal(await fs.readFile(h.markerFile, "utf8"), "run\n");
	} catch (error) {
		h.crash(owner);
		h.crash(peer);
		await Promise.all([owner.exitPromise, peer.exitPromise]);
		throw error;
	} finally { await h.close(); }
});

for (const { name, fresh, ownerReadOnly, peerReadOnly, peerTmp, peerHome, missingTmp, alias, link } of [
	{ name: "a running peer", fresh: false },
	{ name: "a fresh peer", fresh: true },
	{ name: "a fresh peer using a symlink to the state folder", fresh: true, alias: true },
	{ name: "a fresh peer after a link to another folder took its place", fresh: true, link: true },
	{ name: "a fresh peer with another temporary directory", fresh: true, peerTmp: true },
	{ name: "a fresh peer using a symlink with separate home and temporary directories", fresh: true, alias: true, peerTmp: true, peerHome: true },
	{ name: "a fresh peer that can write to the temporary directory when the owner cannot", fresh: true, ownerReadOnly: ["tmp"] },
	{ name: "a fresh peer with a read-only parent and no temporary directory", fresh: true, ownerReadOnly: ["parent"], peerReadOnly: ["parent"], missingTmp: true },
]) test(`replacing the whole state folder keeps a single command running with ${name}`, async () => {
	const h = await createMultiprocessHarness(ROOT, { missingTmp });
	const tmp = peerTmp ? await fs.mkdtemp(path.join(h.dir, "peer-tmp-")) : undefined;
	const home = peerHome ? await fs.mkdtemp(path.join(h.dir, "peer-home-")) : undefined;
	const owner = h.worker("owner", { readOnly: ownerReadOnly });
	const aliasDir = path.join(h.dir, "alias");
	const peer = h.worker("peer", { readOnly: peerReadOnly, tmp, home, statePath: alias ? path.join(aliasDir, "tasks.json") : h.stateFile });
	const finish = path.join(h.dir, "finish");
	try {
		await owner.call("start");
		if (alias) await fs.symlink(path.dirname(h.stateFile), aliasDir, "dir");
		if (!fresh) await peer.call("start");
		await owner.call("schedule", {
			action: "shell", schedule: "0.5s", scope: "global", wakeOn: "never",
			command: `${shellCommand(h.markerFile)}; until test -f ${shQuote(finish)}; do sleep 0.05; done; ${shellCommand(h.markerFile, "end")}`,
		});
		const backup = await h.tasks();
		assert.equal(backup.tasks[0].status, "pending");
		const runs = () => fs.readFile(h.markerFile, "utf8").catch(() => "");
		await waitFor(async () => (await runs()) === "run\n", "the command started");

		// Restore the pending task without its lock. A new peer has no earlier
		// revision to compare and a fresh copy does not look like a restore.
		const replacement = path.join(h.dir, "replacement");
		await fs.mkdir(replacement);
		await fs.writeFile(path.join(replacement, "tasks.json"), JSON.stringify({ ...backup, updatedAt: new Date().toISOString() }));
		const folder = path.dirname(h.stateFile);
		await fs.rename(folder, path.join(h.dir, "previous"));
		if (link) await fs.symlink(replacement, folder, "dir");
		else await fs.rename(replacement, folder);
		if (fresh) await peer.call("start");
		await waitFor(async () => (await h.tasks()).tasks[0].status === "running", "the restored task was claimed");
		assert.equal((await h.tasks()).tasks[0].runOwner.pid, owner.child.pid, "only the original owner may reclaim the task");
		await waitFor(async () => (await fs.readdir(folder)).filter(name => name.includes(".run-")).length === 1, "the owner took its lock again");
		await fs.writeFile(finish, "");
		await waitFor(async () => (await h.tasks()).tasks[0].status === "fired", "the command finished");
		assert.equal(await runs(), "run\nend\n");
	} catch (error) {
		// A failed assertion may leave two shells waiting for the finish file.
		h.crash(owner);
		h.crash(peer);
		await Promise.all([owner.exitPromise, peer.exitPromise]);
		throw error;
	} finally { await h.close(); }
});
