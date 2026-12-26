import { CloudRpcError } from "./client.ts";
import { UUID_PATTERN } from "./parse.ts";

export const CLAUDE_PAYER = "claude";

export interface SponsorChoice {
	readonly sponsorBindingId: string;
	readonly sponsorVersion: number;
}

export type PayerChoice = SponsorChoice | typeof CLAUDE_PAYER;

export const CLAUDE_PAYER_STATES = ["ready", "used_up", "sign_in", "none"] as const;

export interface SessionClaude {
	readonly runs: boolean;
	readonly state: (typeof CLAUDE_PAYER_STATES)[number];
	readonly email?: string;
	readonly resetsAt?: string;
}

export function parseSessionClaude(value: unknown): SessionClaude | undefined {
	if (value === undefined || value === null) return undefined;
	const input = value as Record<string, unknown>;
	const state = CLAUDE_PAYER_STATES.find((item) => item === input.state);
	const { runs, email, resetsAt } = input;
	if (
		typeof value !== "object" ||
		typeof runs !== "boolean" ||
		!state ||
		(email !== undefined && email !== null && (typeof email !== "string" || !email || email.length > 254)) ||
		(resetsAt !== undefined &&
			resetsAt !== null &&
			(typeof resetsAt !== "string" || !Number.isFinite(Date.parse(resetsAt))))
	)
		throw new Error("Invalid conversation model response.");
	return Object.freeze({
		runs,
		state,
		...(typeof email === "string" ? { email } : {}),
		...(typeof resetsAt === "string" ? { resetsAt } : {}),
	});
}

export function sameSessionClaude(a: SessionClaude | undefined, b: SessionClaude | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.runs === b.runs &&
			a.state === b.state &&
			a.email === b.email &&
			a.resetsAt === b.resetsAt)
	);
}

export function claudeCanPay(claude: SessionClaude): boolean {
	return claude.state === "ready" || claude.state === "used_up";
}

export function claudeMayPayCard(claude: SessionClaude | undefined): boolean {
	return claude !== undefined && (claude.runs ? claudeCanPay(claude) : claude.state === "ready");
}

export function claudeRefused(error: unknown): boolean {
	return error instanceof CloudRpcError && error.code === "QRC04";
}

export function payerArgs(payer: PayerChoice | undefined): {
	p_sponsor_binding_id?: string | null;
	p_sponsor_version?: number | null;
} {
	if (payer === undefined) return {};
	if (payer === CLAUDE_PAYER) return { p_sponsor_binding_id: null, p_sponsor_version: null };
	if (!UUID_PATTERN.test(payer.sponsorBindingId)) throw new Error("Sponsor binding id must be a UUID");
	return { p_sponsor_binding_id: payer.sponsorBindingId, p_sponsor_version: payer.sponsorVersion };
}
