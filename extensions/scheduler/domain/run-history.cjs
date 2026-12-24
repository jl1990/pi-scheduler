const DEFAULT_HISTORY_LIMIT = 10;

function normalizeRunHistory(value) {
	if (!Array.isArray(value)) return undefined;
	const valid = new Map();
	for (const entry of value) {
		if (!entry || typeof entry.attemptId !== "string" || !entry.attemptId || entry.attemptId.length > 128
			|| !Number.isFinite(Date.parse(entry.startedAt)) || !Number.isFinite(Date.parse(entry.completedAt))
			|| !Number.isSafeInteger(entry.durationMs) || entry.durationMs < 0
			|| !["success", "error", "cancelled", "interrupted"].includes(entry.outcome?.status)) continue;
		const outcome = { status: entry.outcome.status, killed: entry.outcome.killed === true };
		if (Number.isSafeInteger(entry.outcome.exitCode)) outcome.exitCode = entry.outcome.exitCode;
		if (typeof entry.outcome.error === "string") outcome.error = entry.outcome.error.slice(0, 1000);
		const clean = { attemptId: entry.attemptId, startedAt: new Date(entry.startedAt).toISOString(), completedAt: new Date(entry.completedAt).toISOString(), durationMs: entry.durationMs, outcome };
		if (typeof entry.wakeReason === "string") clean.wakeReason = entry.wakeReason.slice(0, 120);
		if (outcome.status === "interrupted" && typeof entry.ownerSessionFile === "string" && entry.ownerSessionFile) clean.ownerSessionFile = entry.ownerSessionFile;
		if (["delivered", "notified", "pending", "dispatching", "suppressed", "failed", "no-followup", "session-suppressed", "expired", "not-requested"].includes(entry.wakeDisposition)) clean.wakeDisposition = entry.wakeDisposition;
		if (typeof entry.wakeError === "string") clean.wakeError = entry.wakeError.slice(0, 1000);
		valid.set(clean.attemptId, clean);
	}
	return [...valid.values()].slice(-DEFAULT_HISTORY_LIMIT);
}

function runAttemptId(task) {
	return task.runAttemptId ?? task.runOwner?.attemptId ?? (task.startedAt ? `legacy-${task.startedAt}` : undefined);
}

function appendRunHistory(task, now, result = {}, status) {
	const attemptId = runAttemptId(task);
	if (!attemptId || !task.startedAt) return;
	const history = normalizeRunHistory(task.history) ?? [];
	if (history.some((entry) => entry.attemptId === attemptId)) return;
	const entry = {
		attemptId, startedAt: task.startedAt, completedAt: now.toISOString(),
		durationMs: Math.max(0, now.getTime() - Date.parse(task.startedAt)),
		outcome: { status, exitCode: result?.code, killed: result?.killed, error: result?.error },
		ownerSessionFile: status === "interrupted" ? task.runOwner?.sessionFile : undefined,
		wakeReason: result?.wakeReason, wakeDisposition: result?.wakeDisposition, wakeError: result?.wakeError,
	};
	task.history = normalizeRunHistory([...history, entry]);
}

module.exports = { normalizeRunHistory, runAttemptId, appendRunHistory };
