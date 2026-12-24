// Persisted tasks also carry action-specific and legacy fields read by the core.
export type ScheduledTask = {
	id: string;
	action: "notify" | "shell" | "message" | "prompt";
	type: "once" | "interval" | "cron";
	scope: "session" | "global" | "cwd";
	status: "pending" | "running" | "fired" | "cancelled" | "expired" | "failed";
	schedule: string;
	enabled: boolean;
	history?: Array<{ attemptId: string; wakeDisposition?: string; wakeError?: string; [field: string]: any }>;
	[field: string]: any;
};

export type PendingWake = {
	taskId: string;
	attemptId: string;
	sessionFile?: string;
	pid: number;
	instanceId?: string;
	process?: Record<string, any>;
	action: "shell" | "prompt" | "message";
	content: string;
	details?: Record<string, any>;
	fallback?: string;
	createdAt: string;
};
