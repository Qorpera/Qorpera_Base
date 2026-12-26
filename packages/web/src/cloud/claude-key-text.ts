export function holdsClaudeKey(text: string): boolean {
	return /sk-ant-[A-Za-z0-9_-]{8,}/i.test(text);
}

export function startsAsClaudeKey(text: string): boolean {
	return /^\s*sk-ant-/i.test(text);
}
