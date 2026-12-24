"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, readFile, readdir, rm, rmdir, stat, symlink, utimes, writeFile } = require("node:fs/promises");
const { homedir, tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const { createTaskStore } = require("../extensions/scheduler/task-store.cjs");

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function runNode(script, args) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, ["-e", script, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
		let stderr = "";
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", reject);
		child.on("exit", (code) => (code === 0 ? resolvePromise() : reject(new Error(`child exited ${code}: ${stderr}`))));
	});
}

test("concurrent transactions preserve every writer's changes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-store-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");
	const store = createTaskStore({ stateFile, sanitize: (tasks) => tasks });

	await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			store.transact(async (tasks) => {
				await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 8)));
				tasks.push({ id: `task-${index}` });
			}),
		),
	);

	const { tasks, revision } = await store.read();
	assert.equal(tasks.length, 20);
	assert.equal(revision, 20);
	assert.deepEqual(
		tasks.map((task) => task.id).sort(),
		Array.from({ length: 20 }, (_, index) => `task-${index}`).sort(),
	);
	JSON.parse(await readFile(stateFile, "utf8"));
});

test("transactions preserve changes across separate Node processes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-processes-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");
	const modulePath = resolve(__dirname, "../extensions/scheduler/task-store.cjs");
	const script = `
		const { createTaskStore } = require(process.argv[1]);
		const store = createTaskStore({ stateFile: process.argv[2], sanitize: (tasks) => tasks });
		store.transact((tasks) => tasks.push({ id: process.argv[3] })).catch((error) => { console.error(error); process.exit(1); });
	`;
	await Promise.all(Array.from({ length: 12 }, (_, index) => runNode(script, [modulePath, stateFile, `process-${index}`])));
	const snapshot = await createTaskStore({ stateFile, sanitize: (tasks) => tasks }).read();
	assert.equal(snapshot.tasks.length, 12);
	assert.equal(new Set(snapshot.tasks.map((task) => task.id)).size, 12);
});

test("a state transaction can atomically claim a task only once", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-claim-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = createTaskStore({ stateFile: join(dir, "tasks.json"), sanitize: (tasks) => tasks });
	await store.transact((tasks) => tasks.push({ id: "shared", status: "pending", enabled: true }));

	const claims = await Promise.all(
		Array.from({ length: 12 }, (_, index) =>
			store.transact((tasks) => {
				const task = tasks.find((candidate) => candidate.id === "shared");
				if (task.status !== "pending") return false;
				task.status = "running";
				task.owner = index;
				return true;
			}),
		),
	);
	assert.equal(claims.filter(({ result }) => result).length, 1);
});

for (const scenario of ["removed", "replaced", "during-read", "during-write"]) {
	test(`compromised lock (${scenario}) rejects without crashing or committing and permits recovery`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-compromised-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const stateFile = join(dir, "tasks.json");
		const modulePath = resolve(__dirname, "../extensions/scheduler/task-store.cjs");
		// Run with Node's default uncaught-exception handling: a timer throw must fail this test.
		const script = `
			const assert = require('node:assert/strict');
			const fs = require('node:fs/promises');
			const path = require('node:path');
			const stateFile = process.argv[2];
			const scenario = process.argv[3];
			const lockDir = stateFile + '.lock';
			async function compromise() {
				if (scenario === 'removed') await fs.rmdir(lockDir);
				else {
					const foreignTime = new Date(Date.now() + 60_000);
					await fs.utimes(lockDir, foreignTime, foreignTime);
				}
				// Let proper-lockfile's real heartbeat observe the loss of ownership.
				await new Promise(resolve => setTimeout(resolve, 2500));
			}
			const readFile = fs.readFile;
			let interruptRead = false;
			fs.readFile = async (...args) => {
				const result = await readFile(...args);
				if (interruptRead && args[0] === stateFile) {
					interruptRead = false;
					await compromise();
				}
				return result;
			};
			const writeFile = fs.writeFile;
			let interruptWrite = false;
			fs.writeFile = async (...args) => {
				const result = await writeFile(...args);
				if (interruptWrite && String(args[0]).endsWith('.tmp')) {
					interruptWrite = false;
					await compromise();
				}
				return result;
			};
			const { createTaskStore } = require(process.argv[1]);
			(async () => {
				const store = createTaskStore({ stateFile });
				await store.transact(tasks => tasks.push({ id: 'original' }));
				const before = await fs.readFile(stateFile, 'utf8');
				interruptRead = scenario === 'during-read';
				interruptWrite = scenario === 'during-write';
				await assert.rejects(store.transact(async tasks => {
					assert.notEqual(scenario, 'during-read', 'must not invoke mutator after ownership loss');
					tasks.push({ id: 'must-not-commit' });
					if (scenario !== 'during-write') await compromise();
				}), { code: 'ECOMPROMISED' });
				assert.equal(await fs.readFile(stateFile, 'utf8'), before);
				assert.equal((await fs.readdir(path.dirname(stateFile))).some(name => name.endsWith('.tmp')), false);
				if (scenario !== 'removed') {
					// Releasing a compromised lease must not remove a peer's lock.
					await fs.stat(lockDir);
					await fs.rmdir(lockDir);
				}
				await store.transact(tasks => tasks.push({ id: 'recovered' }));
				const { identity: _, ...state } = await store.read();
				assert.deepEqual(state, { tasks: [{ id: 'original' }, { id: 'recovered' }], pendingWakes: [], revision: 2 });
			})().catch(error => { console.error(error); process.exitCode = 1; });
		`;
		await runNode(script, [modulePath, stateFile, scenario]);
	});
}

// A lock that looks as old as it does after the computer slept for an hour.
async function oldLock(t) {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-stale-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");
	const lockDir = `${stateFile}.lock`;
	const age = (ms) => utimes(lockDir, new Date(Date.now() - ms), new Date(Date.now() - ms));
	await mkdir(lockDir);
	await age(3_600_000);
	let awake = 0;
	const now = performance.now.bind(performance);
	t.mock.method(performance, "now", () => now() + awake);
	const store = createTaskStore({ stateFile, sanitize: (tasks) => tasks });
	let done = false;
	const saved = store.transact((tasks) => tasks.push({ id: "saved" })).then(() => { done = true; });
	return {
		age, lockDir, saved, store,
		after: async (ms) => {
			awake += ms;
			await sleep(300);
			return done;
		},
	};
}

test("the lock of a dead process is taken once it has not changed for two heartbeats", async (t) => {
	const { after, saved, store } = await oldLock(t);
	assert.equal(await after(0), false);
	assert.equal(await after(3_000), false);
	assert.equal(await after(1_000), true);
	await saved;
	assert.deepEqual((await store.read()).tasks, [{ id: "saved" }]);
});

test("a transaction longer than a heartbeat keeps its lock", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-long-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const store = createTaskStore({ stateFile: join(dir, "tasks.json"), sanitize: (tasks) => tasks });
	await store.transact(async (tasks) => {
		tasks.push({ id: "saved" });
		await sleep(2_500);
	});
	assert.deepEqual((await store.read()).tasks, [{ id: "saved" }]);
});

test("a lock is not taken from a live process because the computer slept", async (t) => {
	const { after, age, lockDir, saved, store } = await oldLock(t);
	assert.equal(await after(0), false);
	// A heartbeat, and another sleep.
	await age(1_800_000);
	assert.equal(await after(3_900), false);
	await age(0);
	assert.equal(await after(3_900), false);
	assert.deepEqual((await store.read()).tasks, []);
	await rmdir(lockDir);
	await saved;
	assert.deepEqual((await store.read()).tasks, [{ id: "saved" }]);
});

test("locking survives a host that exposes fs modules through a lazy Proxy", async (t) => {
	// Reproduces issue #13: proper-lockfile caches mtime precision on the fs object with a
	// non-configurable property. When the host hands out fs through a Proxy whose `get`
	// reads from a different object, reading that cache back breaks a Proxy invariant
	// inside an fs callback and terminates the process.
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-proxied-fs-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const modulePath = resolve(__dirname, "../extensions/scheduler/task-store.cjs");
	const script = `
		const Module = require('node:module');
		const load = Module._load;
		const proxies = new Map();
		Module._load = function (request, ...rest) {
			const loaded = load.call(this, request, ...rest);
			if (request !== 'graceful-fs') return loaded;
			if (!proxies.has(loaded)) proxies.set(loaded, new Proxy({}, { get: (_, key) => loaded[key] }));
			return proxies.get(loaded);
		};
		const { createTaskStore } = require(process.argv[1]);
		const store = createTaskStore({ stateFile: process.argv[2] });
		(async () => {
			await store.transact((tasks) => tasks.push({ id: 'first' }));
			await store.transact((tasks) => tasks.push({ id: 'second' }));
			const { tasks } = await store.read();
			if (tasks.length !== 2) throw new Error('expected two tasks, got ' + tasks.length);
		})().catch((error) => { console.error(error); process.exit(1); });
	`;
	await runNode(script, [modulePath, join(dir, "tasks.json")]);
});

test("the outbox commits with tasks, survives unrelated writes and rejects malformed records", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-outbox-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");
	const store = createTaskStore({ stateFile });
	const wake = { taskId: "a", attemptId: "run", pid: 123, sessionFile: "/owner", action: "prompt", content: "inspect", createdAt: "2026-01-01T00:00:00.000Z" };
	await store.transact((tasks, wakes) => {
		tasks.push({ id: "a" });
		wakes.push(wake, null, {}, { ...wake, sessionFile: "" }, { ...wake, action: "notify" }, { ...wake, content: 3 },
			{ ...wake, details: "text" }, { ...wake, details: [1] }, { ...wake, details: null }, { ...wake, fallback: 7 },
			{ ...wake, createdAt: null }, { ...wake, createdAt: "soon" },
			{ ...wake, instanceId: null }, { ...wake, instanceId: " " }, { ...wake, instanceId: 7 });
	});
	await assert.rejects(store.transact((tasks, wakes) => {
		tasks.pop();
		wakes.pop();
		throw new Error("rollback");
	}), /rollback/);
	await store.transact(tasks => tasks.push({ id: "b" }));
	const { identity: _, ...state } = await store.read();
	assert.deepEqual(state, { tasks: [{ id: "a" }, { id: "b" }], pendingWakes: [wake], revision: 2 });
});

test("state is private to the user because it holds prompts and command output", { skip: process.platform === "win32" }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-mode-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "state", "tasks.json");
	const store = createTaskStore({ stateFile });
	const { stat, chmod } = require("node:fs/promises");
	await store.transact(tasks => tasks.push({ id: "a" }));
	assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
	assert.equal((await stat(join(dir, "state"))).mode & 0o777, 0o700);
	// A file left readable by an earlier version is tightened by the next write.
	await chmod(stateFile, 0o664);
	await store.transact(tasks => tasks.push({ id: "b" }));
	assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
});

test("an undated legacy wake starts its retention period on migration and keeps that date", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scheduler-legacy-wake-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const stateFile = join(dir, "tasks.json");
	const store = createTaskStore({ stateFile });
	const legacy = { taskId: "a", attemptId: "run", pid: 123, sessionFile: "/owner", action: "prompt", content: "inspect" };
	await store.transact((tasks, wakes) => wakes.push(legacy));
	const before = Date.now();
	const { pendingWakes: [migrated] } = await store.transact((tasks, wakes) => {
		assert.equal(wakes.length, 1);
		assert.ok(Date.parse(wakes[0].createdAt) >= before && Date.parse(wakes[0].createdAt) <= Date.now());
		wakes[0].instanceId = "new-owner";
	});
	const expected = { ...legacy, instanceId: "new-owner", createdAt: migrated.createdAt };
	assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).pendingWakes, [expected]);
	assert.deepEqual((await store.read()).pendingWakes, [expected]);
});

test("a state is identified by its contents, also at the same revision", async (t) => {
	const file = join(await mkdtemp(join(tmpdir(), "pi-scheduler-identity-")), "tasks.json");
	t.after(() => rm(dirname(file), { recursive: true, force: true }));
	const store = createTaskStore({ stateFile: file });
	const empty = await store.read();
	const first = await store.transact((tasks) => { tasks.push({ id: "a" }); });
	assert.equal(first.previousIdentity, empty.identity);
	assert.equal((await store.read()).identity, first.identity);
	await writeFile(file, JSON.stringify({ version: 2, revision: 1, tasks: [], pendingWakes: [] }));
	const restored = await store.read();
	assert.equal(restored.revision, first.revision);
	assert.notEqual(restored.identity, first.identity);
});

test("the store reports every state it sees, except a read that a commit of this process overtook", async (t) => {
	const file = join(await mkdtemp(join(tmpdir(), "pi-scheduler-observe-")), "tasks.json");
	t.after(() => rm(dirname(file), { recursive: true, force: true }));
	const seen = [];
	const store = createTaskStore({ stateFile: file, observe: ({ revision, tasks }) => seen.push([revision, tasks.length]) });
	await store.transact((tasks) => { tasks.push({ id: "a" }); });
	await store.read();
	assert.deepEqual(seen.splice(0), [[0, 0], [1, 1], [1, 1]]);
	await assert.rejects(store.transact(() => { throw new Error("refused"); }), /refused/);
	assert.deepEqual(seen.splice(0), [[1, 1]]);
	const overtaken = store.read();
	const commits = globalThis[Symbol.for("pi-scheduler.commits")];
	commits.count++;
	assert.equal((await overtaken).revision, 1);
	assert.deepEqual(seen, []);
	const { count } = commits;
	await store.transact(() => {});
	assert.equal(commits.count, count + 1);
});

// Heartbeats and retries run when the test says so; file operations are real.
async function commandLock(t) {
	const parent = await mkdtemp(join(tmpdir(), "pi-scheduler-command-"));
	const dir = join(parent, "state");
	await mkdir(dir);
	const outside = await mkdtemp(join(tmpdir(), "pi-scheduler-outside-"));
	const home = await mkdtemp(join(tmpdir(), "pi-scheduler-home-"));
	const previous = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME };
	Object.assign(process.env, { TMPDIR: outside, HOME: home });
	t.after(async () => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		for (const path of [parent, outside, home]) await rm(path, { recursive: true, force: true });
	});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const now = performance.now.bind(performance);
	const time = { ahead: 0 };
	t.mock.method(performance, "now", () => now() + time.ahead);
	const stateFile = join(dir, "tasks.json");
	const store = createTaskStore({ stateFile });
	const locked = async () => (await readdir(dir)).length > 0;
	const settle = async (condition, message) => {
		const deadline = now() + 5000;
		while (!(await condition())) {
			assert.ok(now() < deadline, message);
			await new Promise(setImmediate);
		}
	};
	const pause = async () => {
		for (const end = now() + 50; now() < end;) await new Promise(setImmediate);
	};
	return { dir, outside, home, stateFile, store, time, locked, settle, pause, lock: async () => join(dir, (await readdir(dir))[0]) };
}

test("a command lock can be reclaimed after two unchanged heartbeats", async (t) => {
	const { dir, store, time, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const path = await lock();
	await release();
	await mkdir(path);
	await utimes(path, new Date(0), new Date(0));
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 4100;
	await (await store.tryLockCommand("id"))();
	await rm(dir, { recursive: true });
	await assert.rejects(store.tryLockCommand("id"), { code: "ENOENT", syscall: "mkdir" }, "a folder whose links cannot be read is no error of its own");
});

test("a peer removing a pending task clears its old lock observation", async (t) => {
	const { stateFile, store, time, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const path = await lock();
	await release();
	await mkdir(path);
	await utimes(path, new Date(0), new Date(0));
	const peer = createTaskStore({ stateFile });
	const add = (tasks) => tasks.push({ id: "id", status: "pending" });
	await peer.transact(add);
	assert.equal(await store.tryLockCommand("id"), undefined);
	await peer.transact((tasks) => tasks.pop());
	await store.read();
	time.ahead += 4100;
	await peer.transact(add);
	assert.equal(await store.tryLockCommand("id"), undefined, "a restored task needs a fresh observation");
	await store.read();
	time.ahead += 4100;
	await (await store.tryLockCommand("id"))();
});

test("a command takes its lock again after the folder was replaced or out of reach", async (t) => {
	const { dir, stateFile, store, locked, settle, pause, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	await rmdir(await lock());
	t.mock.timers.tick(2000);
	await settle(locked, "it takes a lock that disappeared again");
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined);

	await rm(dir, { recursive: true });
	t.mock.timers.tick(2000);
	await pause();
	t.mock.timers.tick(1000);
	await pause();
	await mkdir(dir);
	t.mock.timers.tick(1000);
	await settle(locked, "it keeps trying until the folder is back");
	await release();
	assert.equal(await locked(), false);

	const last = await store.tryLockCommand("id");
	await rm(dir, { recursive: true });
	t.mock.timers.tick(2000);
	await pause();
	await last();
	await mkdir(dir);
	t.mock.timers.tick(5000);
	await pause();
	assert.equal(await locked(), false, "a command that ended does not take its lock again");
});

test("a command waits for a lock that someone else changed, and takes it once nobody refreshes it", async (t) => {
	const { store, time, settle, pause, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const path = await lock();
	const changedAt = async () => (await stat(path)).mtimeMs;
	await utimes(path, new Date(1000), new Date(1000));
	t.mock.timers.tick(2000);
	await pause();
	t.mock.timers.tick(1000);
	await pause();
	assert.equal(await changedAt(), 1000);
	time.ahead += 4100;
	t.mock.timers.tick(1000);
	await settle(async () => (await changedAt().catch(() => 0)) > 1000, "it took the lock that nobody refreshed");
	await release();
});

test("a command that ends while its lock is checked or taken again leaves no lock", async (t) => {
	const { store, dir, locked, settle, pause, lock } = await commandLock(t);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	// Lets the test act before the file operation goes on.
	const interrupt = (name) => {
		const original = fs[name];
		let proceed;
		const mock = t.mock.method(fs, name, (...args) => {
			if (dirname(args[0]) !== dir) return original(...args);
			proceed = () => original(...args);
		});
		return { reached: () => proceed !== undefined, proceed: () => { mock.mock.restore(); proceed(); } };
	};
	for (const operation of ["stat", "mkdir"]) {
		const release = await store.tryLockCommand("id");
		if (operation === "mkdir") await rmdir(await lock());
		const step = interrupt(operation);
		t.mock.timers.tick(2000);
		await settle(step.reached, `${operation} was reached`);
		const released = release();
		await pause();
		step.proceed();
		await released;
		assert.equal(await locked(), false, operation);
		await pause();
		assert.equal(await locked(), false, operation);
	}
});

test("a dead command lock from a clock that was ahead can be reclaimed too", async (t) => {
	const { store, time, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const path = await lock();
	await release();
	await mkdir(path);
	const later = new Date(Date.now() + 3_600_000);
	await utimes(path, later, later);
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 9000;
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 1100;
	await (await store.tryLockCommand("id"))();
});

test("a command lock that cannot be removed does not turn the end of the command into an error", async (t) => {
	const { store, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	await writeFile(join(await lock(), "file"), "");
	await release();
});

test("a command stays locked if the folder above the state folder is restored too", async (t) => {
	const { dir, outside, stateFile, store } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	await rm(dirname(dir), { recursive: true });
	await mkdir(dir, { recursive: true });
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined);
	process.env.TMPDIR = join(outside, "another");
	await mkdir(process.env.TMPDIR);
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined, "a peer with another temporary directory");
	await rm(dirname(dir), { recursive: true });
	await mkdir(join(outside, "backup", "state"), { recursive: true });
	await symlink(join(outside, "backup"), dirname(dir));
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined, "restored as a link");
	Object.assign(process.env, { TMPDIR: outside, HOME: join(outside, "other-home") });
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined, "restored as a link, with another home directory");
	await release();
	await (await store.tryLockCommand("id"))();
});

test("a command stays locked for a peer with another path to the state folder and another temporary directory", async (t) => {
	const { dir, outside, stateFile, store } = await commandLock(t);
	const alias = join(outside, "alias");
	await symlink(dir, alias);
	const release = await store.tryLockCommand("id");
	await rm(dir, { recursive: true });
	await mkdir(dir);
	process.env.TMPDIR = join(outside, "another");
	await mkdir(process.env.TMPDIR);
	assert.equal(await createTaskStore({ stateFile: join(alias, basename(stateFile)) }).tryLockCommand("id"), undefined);
	await release();
});

test("a command moves its lock in the parent when a link to the parent is switched", async (t) => {
	const { dir, outside, stateFile, settle } = await commandLock(t);
	const alias = join(outside, "parent");
	const other = join(outside, "backup");
	const folder = join(alias, basename(dir));
	await symlink(dirname(dir), alias, "dir");
	const release = await createTaskStore({ stateFile: join(folder, basename(stateFile)) }).tryLockCommand("id");
	await mkdir(join(other, basename(dir)), { recursive: true });
	await rm(alias);
	await symlink(other, alias, "dir");
	for (const name of ["TMPDIR", "HOME"]) await mkdir(process.env[name] = join(outside, "another-" + name));
	// The peer can arrive before the first heartbeat notices the switch.
	const peer = createTaskStore({ stateFile: join(folder, basename(stateFile)) });
	assert.equal(await peer.tryLockCommand("id"), undefined);
	t.mock.timers.tick(2000);
	await settle(async () => (await readdir(folder)).length === 1 && (await readdir(other)).length === 2, "it takes both locks in the new place");
	await rm(folder, { recursive: true });
	await mkdir(folder);
	assert.equal(await peer.tryLockCommand("id"), undefined);
	await release();
	await (await peer.tryLockCommand("id"))();
	assert.deepEqual(await readdir(other), [basename(dir)]);
});

test("switching a link above the parent still protects a peer with a different path prefix", async (t) => {
	const { dir, outside } = await commandLock(t);
	const alias = join(outside, "current");
	const stateFile = join(alias, "nested", "state", "tasks.json");
	const backup = join(outside, "backup");
	const prefix = join(dir, "shared");
	await symlink(outside, prefix, "dir");
	const peerPath = join(prefix, "current", "nested", "state", "tasks.json");
	for (const root of [dir, backup]) await mkdir(join(root, "nested", "state"), { recursive: true });
	await symlink(dir, alias, "dir");
	const release = await createTaskStore({ stateFile }).tryLockCommand("id");
	try {
		await rm(alias);
		await symlink(backup, alias, "dir");
		for (const name of ["TMPDIR", "HOME"]) await mkdir(process.env[name] = join(outside, "another-" + name));
		assert.equal(await createTaskStore({ stateFile: peerPath }).tryLockCommand("id"), undefined);
	} finally {
		await release();
	}
});

test("an alias to the parent does not make a command compete with its own lock", async (t) => {
	const { dir, outside, stateFile } = await commandLock(t);
	const alias = join(outside, "parent");
	await symlink(dirname(dir), alias, "dir");
	const store = createTaskStore({ stateFile: join(alias, basename(dir), basename(stateFile)) });
	const release = await store.tryLockCommand("id");
	assert.ok(release);
	await release();
	assert.deepEqual(await readdir(dirname(dir)), [basename(dir)]);
});

test("a command runs if the home directory is the temporary directory, also through a link", async (t) => {
	const { outside, home, store } = await commandLock(t);
	process.env.HOME = join(home, "link");
	await symlink(outside, process.env.HOME);
	await (await store.tryLockCommand("id"))();
	process.env.HOME = outside;
	await (await store.tryLockCommand("id"))();
	assert.deepEqual(await readdir(outside), []);
});

test("a read-only temporary directory still protects a restored folder through the parent", async (t) => {
	const { outside, stateFile, store, lock } = await commandLock(t);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const mkdir = fs.mkdir;
	let code = "EIO";
	t.mock.method(fs, "mkdir", (file, callback) => {
		if (dirname(file) === outside) {
			return callback(Object.assign(new Error(code), { code }));
		}
		return mkdir(file, callback);
	});
	await assert.rejects(store.tryLockCommand("id"), { code: "EIO" });
	code = "EROFS";
	const release = await store.tryLockCommand("id");
	await rmdir(await lock());
	assert.equal(await createTaskStore({ stateFile }).tryLockCommand("id"), undefined);
	await release();
	await (await store.tryLockCommand("id"))();
});

test("both locks that a crash left behind are watched at the same time", async (t) => {
	const { dir, outside, store, time, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const guard = join(outside, (await readdir(outside))[0]);
	const own = await lock();
	await release();
	for (const path of [guard, own]) {
		await mkdir(path);
		await utimes(path, new Date(0), new Date(0));
	}
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 4100;
	await (await store.tryLockCommand("id"))();
	assert.deepEqual(await readdir(outside), []);

	// The inner lock is free here, and watching it must not keep it.
	await mkdir(guard);
	assert.equal(await store.tryLockCommand("id"), undefined);
	assert.deepEqual(await readdir(dir), []);
});

test("a command cannot start unprotected when every external lock location fails", async (t) => {
	const { dir, store, locked } = await commandLock(t);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const mkdir = fs.mkdir;
	let temporary = "EIO";
	t.mock.method(fs, "mkdir", (file, callback) => {
		if (dirname(file) === dir) return mkdir(file, callback);
		const code = dirname(file) === dirname(dir) ? "EROFS" : temporary;
		callback(Object.assign(new Error(code), { code }));
	});
	await assert.rejects(store.tryLockCommand("id"), { code: "EIO" }, "another error can hide a lock that is held");
	assert.equal(await locked(), false);
	temporary = "ENOENT";
	await assert.rejects(store.tryLockCommand("id"), (error) => {
		assert.equal(error.commandLock, true);
		const [, places] = error.message.match(/must be able to create a folder in one of these: (.*)\.$/);
		assert.equal(new Set(places.split(", ")).size, places.split(", ").length, "names each folder once");
		for (const place of [dirname(dir), resolve(tmpdir()), resolve(homedir())]) assert.ok(error.message.includes(place), place);
		return true;
	});
	assert.equal(await locked(), false);
});

test("a peer checks a guard in the parent after the temporary directory becomes writable and reclaims it after a crash", async (t) => {
	const { dir, outside, stateFile, store, lock, time } = await commandLock(t);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const original = fs.mkdir;
	let inParent;
	const mock = t.mock.method(fs, "mkdir", (file, callback) => {
		if (dirname(file) === outside) return callback(Object.assign(new Error("read-only"), { code: "EROFS" }));
		if (dirname(file) === dirname(dir)) inParent = file;
		return original(file, callback);
	});
	const release = await store.tryLockCommand("id");
	mock.mock.restore();
	await rmdir(await lock());
	const peer = createTaskStore({ stateFile });
	try {
		// A fresh peer can write to the temporary directory but can no longer
		// search the parent. Simulate the denied lookup even when running as root.
		await runNode(`
			const assert = require("node:assert/strict");
			const fs = require("node:fs/promises");
			const [modulePath, stateFile, guard] = process.argv.slice(1);
			const stat = fs.stat;
			fs.stat = async (file, ...args) => {
				if (file === guard) throw Object.assign(new Error("access denied"), { code: "EACCES" });
				return stat(file, ...args);
			};
			const lockFs = require("node:module").createRequire(require.resolve("proper-lockfile", { paths: [modulePath] }))("graceful-fs");
			const mkdir = lockFs.mkdir;
			lockFs.mkdir = (file, callback) => file === guard
				? callback(Object.assign(new Error("access denied"), { code: "EACCES" })) : mkdir(file, callback);
			const peer = require(modulePath).createTaskStore({ stateFile });
			assert.rejects(peer.tryLockCommand("id"), { code: "EACCES" });
		`, [require.resolve("../extensions/scheduler/task-store.cjs"), stateFile, inParent]);
		assert.equal(await peer.tryLockCommand("id"), undefined);
	} finally {
		await release();
	}
	await mkdir(inParent);
	t.after(() => rm(inParent, { recursive: true, force: true }));
	await utimes(inParent, new Date(0), new Date(0));
	assert.equal(await peer.tryLockCommand("id"), undefined);
	time.ahead += 4100;
	await (await peer.tryLockCommand("id"))();
	await assert.rejects(stat(inParent), { code: "ENOENT" });
});

test("a guard in a newly read-only temporary directory cannot be bypassed", async (t) => {
	const { outside, stateFile, store, lock } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	try {
		await rmdir(await lock());
		const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
		const original = fs.mkdir;
		t.mock.method(fs, "mkdir", (file, callback) => {
			if (dirname(file) === outside) return callback(Object.assign(new Error("read-only"), { code: "EROFS" }));
			return original(file, callback);
		});
		await assert.rejects(createTaskStore({ stateFile }).tryLockCommand("id"), { code: "EROFS" });
	} finally {
		await release();
	}
});

test("a temporary directory that cannot hold a lock does not stop commands", async (t) => {
	const { dir, store, lock } = await commandLock(t);
	const parent = dirname(dir);
	process.env.TMPDIR = join(parent, "unusable");
	await writeFile(process.env.TMPDIR, "");
	await (await store.tryLockCommand("id"))();
	await rm(process.env.TMPDIR);
	await mkdir(process.env.TMPDIR, { mode: 0o500 });
	await (await store.tryLockCommand("id"))();

	// Neither the parent nor the temporary directory: the home directory is next.
	const home = process.env.HOME;
	t.after(() => { process.env.HOME = home; });
	process.env.HOME = join(parent, "home");
	await mkdir(process.env.HOME);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const original = fs.mkdir;
	let code = "EROFS";
	const mock = t.mock.method(fs, "mkdir", (file, callback) => [parent, process.env.TMPDIR].includes(dirname(file))
		? callback(Object.assign(new Error(code), { code })) : original(file, callback));
	for (code of ["EROFS", "ENOSPC"]) {
		const release = await store.tryLockCommand("id");
		assert.equal((await readdir(process.env.HOME)).length, 2);
		assert.ok(await lock());
		await release();
	}
	mock.mock.restore();
	await rmdir(process.env.HOME);
	await rmdir(process.env.TMPDIR);

	// Any other error can hide a lock that is held.
	await symlink("unusable", process.env.TMPDIR);
	await assert.rejects(store.tryLockCommand("id"), {
		code: "ELOOP",
		commandLock: true,
		message: `Pi cannot check ${process.env.TMPDIR} for a copy that is still running (ELOOP). Restore access to it, or start every Pi with TMPDIR set to a folder it can open.`,
	});
	await rm(process.env.TMPDIR);
	const usable = process.env.HOME = join(parent, "loop");
	await symlink("loop", usable);
	await assert.rejects(store.tryLockCommand("id"), {
		code: "ELOOP",
		message: `Pi cannot check ${usable} for a copy that is still running (ELOOP). Restore access to it.`,
	});
	await rm(usable);

	await writeFile(join(dir, "nested"), "");
	for (const tmp of [dir, join(dir, "nested")]) {
		// Even a broken temporary path in the subtree being restored must be ignored.
		process.env.TMPDIR = tmp;
		await (await store.tryLockCommand("id"))();
	}
	assert.deepEqual(await readdir(parent), ["state"]);
});

test("a lock left by a crash in a place that became read-only does not stop the command for ever", async (t) => {
	const { dir, outside, store, time } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const guard = join(outside, (await readdir(outside))[0]);
	await release();
	await mkdir(guard);
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const original = fs.rmdir;
	t.mock.method(fs, "rmdir", (file, callback) => file === guard
		? callback(Object.assign(new Error("read-only"), { code: "EROFS", syscall: "rmdir" })) : original(file, callback));
	assert.equal(await store.tryLockCommand("id"), undefined, "it may still be alive");
	time.ahead += 10_100;
	const taken = await store.tryLockCommand("id");
	assert.ok(taken, "the command uses the next place");
	assert.equal(await createTaskStore({ stateFile: join(dir, "tasks.json") }).tryLockCommand("id"), undefined);
	await taken();
	assert.deepEqual(await readdir(dir), []);
});

test("old locks that cannot be removed and were noticed one after the other do not stop the command for ever", async (t) => {
	const { dir, outside, store, time } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const guards = [];
	for (const place of [outside, dirname(dir)]) guards.push(join(place, (await readdir(place)).find((name) => name.endsWith(".lock"))));
	await release();
	const fs = createRequire(require.resolve("proper-lockfile"))("graceful-fs");
	const original = fs.rmdir;
	const stuck = [];
	t.mock.method(fs, "rmdir", (file, callback) => stuck.includes(file)
		? callback(Object.assign(new Error("read-only"), { code: "EROFS", syscall: "rmdir" })) : original(file, callback));
	for (const guard of guards) {
		await mkdir(guard);
		stuck.push(guard);
		assert.equal(await store.tryLockCommand("id"), undefined, "it may still be alive");
		time.ahead += 5_100;
	}
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 5_100;
	await (await store.tryLockCommand("id"))();
});

test("a command lock error names an old lock that cannot be deleted, and a state file without a folder", async (t) => {
	const { dir, outside, store, time } = await commandLock(t);
	const release = await store.tryLockCommand("id");
	const guard = join(outside, (await readdir(outside))[0]);
	await release();
	await mkdir(guard);
	await writeFile(join(guard, "file"), "");
	assert.equal(await store.tryLockCommand("id"), undefined);
	time.ahead += 10_100;
	await assert.rejects(store.tryLockCommand("id"), {
		code: "ENOTEMPTY",
		commandLock: true,
		message: `Pi cannot delete the old lock ${guard} (ENOTEMPTY). Delete it yourself if no Pi is running this command.`,
	});
	const file = resolve("/tasks.json");
	await assert.rejects(createTaskStore({ stateFile: file }).tryLockCommand("id"), {
		commandLock: true,
		message: `Pi cannot protect commands while ${file} is not in a folder of its own. Move it to one.`,
	});
});
