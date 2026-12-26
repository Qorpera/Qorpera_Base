import type { ClaudeHoldReason } from "@qorpera/cloud-client/surfaces";
import { fmtDate, fmtTime } from "./dom.ts";
import { t } from "./preferences.ts";

export interface ClaudeHoldWords {
	readonly title: string;
	readonly detail: string;
}

export function claudeKeyName(hint?: string | null): string {
	return hint ? t("Claude API key {hint}", { hint }) : t("Claude API key");
}

export function claudeName(login: { readonly kind?: string; readonly keyHint?: string }): string | undefined {
	return login.kind === "api_key" ? claudeKeyName(login.keyHint) : undefined;
}

export function claudeHold(
	reason: ClaudeHoldReason | undefined,
	until: string | null | undefined,
	inSettings = false,
): ClaudeHoldWords {
	const ahead = until && Date.parse(until) > Date.now() ? until : undefined;
	const goesOn = ahead ? t("Work goes on {time}.", { time: fmtTime(ahead) }) : t("Work tries again by itself.");
	switch (reason) {
		case "cap":
			return {
				title: t("You reached your monthly limit for Claude."),
				detail: ahead
					? t("Work goes on {date}, or when you raise the limit.", { date: fmtDate(ahead) })
					: t("Work goes on when you raise the limit."),
			};
		case "credit":
			return {
				title: t("Your Anthropic account is out of credit."),
				detail: inSettings
					? t("Add credit there, then press Try again.")
					: t("Add credit there, then press Try again in Settings → AI subscriptions."),
			};
		case "own_limit":
			return { title: t("You reached the limit you set at Anthropic."), detail: goesOn };
		case "anthropic_cap":
			return { title: t("Your Anthropic account reached its spending limit."), detail: goesOn };
		case "busy":
			return { title: t("Anthropic gets too many requests on your API key right now."), detail: goesOn };
		default:
			return { title: t("Your Claude API key can't pay right now."), detail: goesOn };
	}
}

export function claudeHoldText(
	reason: ClaudeHoldReason | undefined,
	until: string | null | undefined,
	inSettings = false,
): string {
	const { title, detail } = claudeHold(reason, until, inSettings);
	return `${title} ${detail}`;
}

export function deadClaudeKey(): string {
	return t("Your Claude API key no longer works. Add a new one in Settings → AI subscriptions.");
}

export function claudeKeyInText(): string {
	return t(
		"This has an Anthropic API key in it, so it was not sent. Take the key out. A key belongs only in Settings → AI subscriptions.",
	);
}

export function claudeCosts(): string {
	return t("Anthropic bills you for what Claude uses.");
}
