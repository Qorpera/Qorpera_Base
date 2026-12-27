const KEYS = /sk-ant-[A-Za-z0-9_-]{8,}/gi;

export function holdsClaudeKey(value: unknown): boolean {
	if (typeof value === "string") return value.search(KEYS) >= 0;
	return typeof value === "object" && value !== null && Object.values(value).some(holdsClaudeKey);
}

export function addsClaudeKey(text: string, before: string): boolean {
	return (text.match(KEYS) ?? []).some((key) => !before.includes(key));
}

export function startsAsClaudeKey(text: string): boolean {
	return /^\s*sk-ant-/i.test(text);
}
