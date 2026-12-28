export const IDLE_RULE_BUSY_CORE_SHARE = 0.05;
export const IDLE_RULE_BUSY_BYTES_PER_SAMPLE = 512 * 1024;
export const IDLE_RULE_SAMPLE_SECONDS = 30;

export interface IdleRuleSample {
	readonly cpuSeconds: number;
	readonly ioBytes: number;
	readonly at: number;
}

export function idleRuleBusy(before: IdleRuleSample, after: IdleRuleSample): boolean {
	const seconds = (after.at - before.at) / 1000;
	if (!(seconds > 0)) return false;
	return (
		after.cpuSeconds - before.cpuSeconds >= IDLE_RULE_BUSY_CORE_SHARE * seconds ||
		(after.ioBytes - before.ioBytes) * IDLE_RULE_SAMPLE_SECONDS >= IDLE_RULE_BUSY_BYTES_PER_SAMPLE * seconds
	);
}

export function idleRuleProcessIoBytes(io: string): number {
	const read = Number(/^rchar: ([0-9]+)$/m.exec(io)?.[1] ?? 0);
	const written = Number(/^wchar: ([0-9]+)$/m.exec(io)?.[1] ?? 0);
	return Number.isSafeInteger(read) && Number.isSafeInteger(written) ? read + written : 0;
}
