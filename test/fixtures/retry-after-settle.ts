// Test-only Pi extension: models another extension that, after a turn settles,
// awaits something (a backoff, a network check) and then retries the turn.
// It stays inert unless a test arms it through globalThis.
export default function retryAfterSettle(pi: any) {
	pi.on("agent_settled", async () => {
		const armed = (globalThis as any).__schedulerTestRetry;
		if (!armed) return;
		(globalThis as any).__schedulerTestRetry = undefined;
		await new Promise((resolve) => setTimeout(resolve, armed.delayMs));
		pi.sendMessage({ customType: "test-retry", content: armed.content, display: true }, { triggerTurn: true });
	});
}
