import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduledTask } from "./types.ts";
import { currentSessionFile, taskBelongsToSession } from "./scope.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

type TaskRuntime = {
	transactTasks<T>(mutator: (current: ScheduledTask[]) => T): Promise<T>;
	rescheduleAll(): void;
	unlistedTasks(current: ScheduledTask[], ctx: ExtensionContext): ScheduledTask[];
	forgetTask(id: string): void;
	loadTasks(): Promise<boolean>;
	visibleTasks(ctx: ExtensionContext): ScheduledTask[];
	updateStatus(ctx: ExtensionContext): void;
};

type ListOptions = { id?: string; includeAll?: boolean; includeHistory?: boolean };
type Mutation = "enable" | "disable" | "cancel" | "remove" | "update";

export type TaskActions = ReturnType<typeof createTaskActions>;

export function createTaskActions(runtime: TaskRuntime) {
	async function create(input: Record<string, unknown>, ctx: ExtensionContext): Promise<ScheduledTask> {
		const scope = input.scope ?? "session";
		const sessionFile = scope === "session" ? currentSessionFile(ctx) : undefined;
		if (scope === "session" && !sessionFile) {
			throw new Error("Session-scoped tasks require a persisted Pi session; use scope 'cwd' or 'global' instead");
		}
		const task = await runtime.transactTasks((current) => {
			const created = core.createScheduledTask({
				...input,
				schedule: input.schedule ?? input.when ?? input.whenText,
				cwd: input.cwd ?? ctx.cwd,
				scope,
				...(scope === "cwd" && { scopeCwd: ctx.cwd }),
				sessionFile,
			}, new Date());
			current.push(created);
			return created;
		});
		runtime.rescheduleAll();
		return task;
	}

	async function list(ctx: ExtensionContext, options: ListOptions) {
		await runtime.loadTasks();
		let tasks = runtime.visibleTasks(ctx);
		if (options.id) {
			const match = core.findTask(tasks, options.id);
			if (!match) throw new Error(`Scheduled task not found: ${options.id}`);
			tasks = [match];
		}
		const includeHistory = Boolean(options.includeHistory);
		const includeAll = Boolean(options.includeAll || options.id || includeHistory);
		const text = core.formatTaskList(tasks, new Date(), { includeAll, includeHistory });
		runtime.updateStatus(ctx);
		return { text, tasks, includeAll, includeHistory };
	}

	async function cleanup(ctx: ExtensionContext): Promise<ScheduledTask[]> {
		const removed = await runtime.transactTasks((current) => {
			const removable = current.filter(task =>
				taskBelongsToSession(task, ctx) && (task.enabled === false || ["fired", "cancelled", "failed"].includes(task.status)));
			const ids = new Set(removable.map((task) => task.id));
			current.splice(0, current.length, ...current.filter((task) => !ids.has(task.id)));
			return removable;
		});
		// Clear timers only once the store has accepted the change.
		runtime.rescheduleAll();
		return removed;
	}

	async function mutate(ctx: ExtensionContext, action: Mutation, id: string, updates?: Record<string, unknown>): Promise<ScheduledTask> {
		const task = await runtime.transactTasks((current) => {
			const visible = current.filter((candidate) => taskBelongsToSession(candidate, ctx));
			// A restored snapshot can omit a running command. Only stop operations
			// may also target these commands, and prefixes must still be unique.
			if (action === "cancel" || action === "remove") {
				const unlisted = runtime.unlistedTasks(current, ctx);
				const candidates = [...visible, ...unlisted];
				if (action === "cancel") return core.cancelScheduledTask(candidates, id, new Date());
				const removed = core.removeScheduledTask(candidates, id);
				return unlisted.includes(removed) ? core.cancelScheduledTask(unlisted, removed.id) : core.removeScheduledTask(current, removed.id);
			}
			if (action === "enable") return core.enableScheduledTask(visible, id, new Date());
			if (action === "disable") return core.disableScheduledTask(visible, id, new Date());

			const changes = { ...updates };
			if (changes.scope === "session") {
				changes.sessionFile = currentSessionFile(ctx);
				if (!changes.sessionFile) throw new Error("Session-scoped tasks require a persisted Pi session");
			} else if (changes.scope !== undefined) {
				changes.sessionFile = null;
			}
			if (changes.scope === "cwd") changes.scopeCwd = ctx.cwd;
			return core.updateScheduledTask(visible, id, changes, new Date());
		});
		// An unlisted command will not see a stop request through the store.
		if (task.runOwner?.stopRequested) coordination.liveAttempts.get(task.runOwner.attemptId)?.controller.abort();
		runtime.rescheduleAll();
		if (action === "remove") runtime.forgetTask(task.id);
		return task;
	}

	return { create, list, cleanup, mutate, visibleTasks: runtime.visibleTasks };
}
