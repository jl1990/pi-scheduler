import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaskActions } from "./task-actions.ts";
import { cancellationMessage, taskCreatedText } from "./messages.ts";

const core = require("./scheduler-core.cjs");

type RecordMessage = (content: string, details: Record<string, unknown>) => void;
type Command = (args: string, ctx: ExtensionContext) => Promise<void>;

export function registerCommands(pi: ExtensionAPI, actions: TaskActions, recordMessage: RecordMessage) {
	function register(name: string, description: string, run: Command) {
		pi.registerCommand(name, {
			description,
			async handler(args, ctx) {
				try {
					await run(args, ctx);
				} catch (error) {
					const message = (error as { message?: string })?.message ?? String(error);
					ctx.ui.notify(message, "error");
				}
			},
		});
	}

	async function schedule(args: string, ctx: ExtensionContext) {
		const { action, type, schedule, payload } = core.splitScheduleCommand(args, new Date());
		const field = action === "prompt" ? "prompt" : action === "shell" ? "command" : "message";
		const task = await actions.create({ action, type, schedule, [field]: payload }, ctx);
		const message = taskCreatedText(task);
		ctx.ui.notify(message, "info");
		recordMessage(message, { task });
	}

	register("schedule", "Schedule a notify, prompt, shell command, or message action", async (args, ctx) => {
		if (!args.trim()) {
			ctx.ui.notify("Usage: /schedule [notify|prompt|shell|message] [once|every|interval|cron] <schedule> :: <payload>", "warning");
			return;
		}
		await schedule(args, ctx);
	});

	register("remind", "Alias for /schedule notify", async (args, ctx) => {
		if (!args.trim()) {
			ctx.ui.notify("Usage: /remind <when> <message>", "warning");
			return;
		}
		await schedule(`notify ${args}`, ctx);
	});

	register("schedules", "List scheduled tasks; pass 'all' to include inactive tasks or 'history' for run history", async (args, ctx) => {
		const view = args.trim().toLowerCase();
		const { text, ...details } = await actions.list(ctx, { includeAll: view === "all", includeHistory: view === "history" });
		recordMessage(text, details);
	});

	register("schedule-cancel", "Cancel a scheduled task by id or id prefix", async (args, ctx) => {
		const id = args.trim();
		if (!id) {
			ctx.ui.notify("Usage: /schedule-cancel <id>", "warning");
			return;
		}
		const task = await actions.mutate(ctx, "cancel", id);
		const message = cancellationMessage(task);
		ctx.ui.notify(message, "info");
		recordMessage(message, { task });
	});

	for (const [action, verb] of [["enable", "Enable"], ["disable", "Disable"], ["remove", "Remove"]] as const) {
		register(`schedule-${action}`, `${verb} a scheduled task by id or id prefix`, async (args, ctx) => {
			const task = await actions.mutate(ctx, action, args.trim());
			ctx.ui.notify(`${verb}d scheduled task ${task.id}`, "info");
		});
	}

	register("schedule-cleanup", "Remove disabled/completed/cancelled/failed scheduled tasks visible to this session", async (_args, ctx) => {
		const removed = await actions.cleanup(ctx);
		ctx.ui.notify(`Cleaned up ${removed.length} scheduled task(s)`, "info");
	});
}
