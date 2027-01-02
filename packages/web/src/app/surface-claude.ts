import { type SurfaceClaude, surfaceClaude } from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary, SurfaceSession } from "@qorpera/contracts";
import { paysWithClaudeKey } from "../cloud/payer.ts";
import { claudeHoldText, deadClaudeKey } from "../ui/claude-words.ts";
import { fmtTime } from "../ui/dom.ts";
import { phrase, t } from "../ui/preferences.ts";

const SESSION_LINES = new Map<string, string>([
	[
		"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.",
		phrase(
			"The Claude account that pays for this session can't pay right now. Its owner can look at it in Settings, then reply here to go on.",
		),
	],
	[
		"These changes overlap and are paid for by different accounts, so nothing combines them by itself. Combine them yourself to go on.",
		phrase(
			"These changes overlap and are paid for by different accounts, so nothing combines them by itself. Combine them yourself to go on.",
		),
	],
	[
		"These changes overlap and were made on a member's own Claude account, so nothing combines them by itself. Combine them yourself to go on.",
		phrase(
			"These changes overlap and were made on a member's own Claude account, so nothing combines them by itself. Combine them yourself to go on.",
		),
	],
	[
		"The Claude plan that pays for this session reached its limit. The work goes on by itself when the limit resets.",
		phrase(
			"The Claude account that pays for this session reached its limit. The work goes on by itself when there is room again.",
		),
	],
	[
		"The Claude login that pays for this session needs a new sign-in. The work goes on by itself after that.",
		phrase(
			"The Claude account that pays for this session needs its owner in Settings. The work goes on by itself after that.",
		),
	],
	[
		"Claude did not accept the login that pays for this session. The work tries again by itself in a few minutes.",
		phrase(
			"Claude did not accept the account that pays for this session. The work tries again by itself in a few minutes.",
		),
	],
	[
		"These changes overlap, and the Claude login of the member who approved cannot pay for combining them right now. They can sign in to Claude in Settings, then approve again.",
		phrase(
			"These changes overlap, and the Claude account of the member who approved can't pay for combining them right now. They can look at it in Settings, then approve again.",
		),
	],
]);

const CHANGES_OVERLAP = phrase("These changes overlap. Combine them to go on.");

export function changesOverlap(detail: string | null | undefined): boolean {
	return detail?.trim().endsWith(CHANGES_OVERLAP) ?? false;
}

const REPAIR_LINES = new Map<string, string>(
	[
		phrase("These changes were made on a member's own Claude account. Combine them yourself to go on."),
		phrase("These changes are paid for by different accounts. Combine them yourself to go on."),
		CHANGES_OVERLAP,
	].map((line) => [line, line]),
);

export function repairReason(detail: string | null | undefined): string | undefined {
	const shown = REPAIR_LINES.get(detail?.trim() ?? "");
	return shown && t(shown);
}

const AGENT_NOT_TOLD_START =
	"The agent was not told about this, because the Claude login that pays for this session cannot pay right now: ";

export const resetTime = (claude: Pick<SurfaceClaude, "resetsAt">): string | undefined =>
	claude.resetsAt && Date.parse(claude.resetsAt) > Date.now() ? fmtTime(claude.resetsAt) : undefined;

export function claudeCannotStart(key = paysWithClaudeKey()): string {
	if (key)
		return t(
			"Your Claude API key can't pay for this right now. Look at it in Settings → AI subscriptions, then try again.",
		);
	return t(
		"Your Claude login can't pay for this right now. Sign in to Claude in Settings → AI subscriptions, then try again.",
	);
}

export function chatGptCannotStart(): string {
	return t(
		"Your ChatGPT login can't pay for this right now. Look at it in Settings → AI subscriptions, then try again.",
	);
}

export function closedByClaude(session: SurfaceSession | undefined): string | undefined {
	const claude = session && surfaceClaude(session);
	if (!claude || claude.own) return undefined;
	return claude.ownerName === null
		? t("This session ran on the Claude account of someone who has left. Start your own session to go on.")
		: t("This session runs on {name}'s Claude account. Start your own session to go on.", { name: claude.ownerName });
}

export function waitsForClaude(session: SurfaceSession): boolean {
	const state = surfaceClaude(session)?.state;
	return state === "used_up" || state === "sign_in" || state === "slots";
}

function keyLine(claude: SurfaceClaude): string {
	switch (claude.state) {
		case "ok":
			return t("Runs on your Claude API key.");
		case "used_up":
			return claudeHoldText(claude.holdReason, claude.resetsAt);
		case "sign_in":
			return deadClaudeKey();
		case "slots":
			return t("Your Claude API key is busy with other work. Work here starts when there is room.");
		case "ended":
			return t(
				"Your Claude API key no longer pays for work here, so it has stopped. Add a key in Settings → AI subscriptions and press Use this, then reply here to go on.",
			);
		case "off":
			return t("Claude can't run work here right now.");
	}
}

function payerLine(claude: SurfaceClaude): string {
	const { own, state } = claude;
	const name = claude.ownerName ?? "";
	const time = resetTime(claude);
	if (!own && claude.ownerName === null) return t("This session ran on the Claude account of someone who has left.");
	if (claude.kind === "api_key") return keyLine(claude);
	switch (state) {
		case "ok":
			return own ? t("Runs on your Claude login.") : t("Runs on {name}'s Claude account.", { name });
		case "used_up":
			if (time)
				return own
					? t("Your Claude login is used up until {time}. Work here waits until then.", { time })
					: t("{name}'s Claude account can't pay until {time}. Work here waits until then.", { name, time });
			return own
				? t("Your Claude login is used up. Work here waits until it resets.")
				: t("{name}'s Claude account can't pay right now. Work here waits.", { name });
		case "sign_in":
			return own
				? t("Work here waits for you to sign in to Claude again in Settings → AI subscriptions.")
				: t("Work here waits until {name}'s Claude account works again.", { name });
		case "slots":
			return own
				? t("Your Claude login is busy with other work. Work here starts when there is room.")
				: t("{name}'s Claude account is busy with other work. Work here starts when there is room.", { name });
		case "ended":
			return own
				? t(
						"Your Claude login is signed out, so work here has stopped. Sign in to Claude in Settings → AI subscriptions, then reply here to go on.",
					)
				: t("{name}'s Claude account no longer pays for work here, so it has stopped.", { name });
		case "off":
			return t("Claude can't run work here right now.");
	}
}

export function claudeFailure(session: SurfaceSession): string | undefined {
	const claude = surfaceClaude(session);
	if (!claude || session.state !== "failed") return undefined;
	if (!claude.own)
		return claude.ownerName === null
			? t(
					"The work stopped before it was done. It ran on the Claude account of someone who has left. Start your own session to go on.",
				)
			: t("The work on {name}'s Claude account stopped before it was done. Only {name} can go on here.", {
					name: claude.ownerName,
				});
	if (claude.kind === "api_key" && (claude.state === "ended" || claude.state === "sign_in"))
		return t(
			"The work stopped because your Claude API key no longer works. Add a key in Settings → AI subscriptions and press Use this, then reply here to go on.",
		);
	if (claude.state === "ended" || claude.state === "sign_in")
		return t(
			"The work stopped because Claude needs you to sign in. Sign in to Claude in Settings → AI subscriptions, then reply here to go on.",
		);
	return t("The work on Claude stopped before it was done. Reply here to go on.");
}

export function claudeLine(session: SurfaceSession): string | undefined {
	const claude = surfaceClaude(session);
	if (!claude || session.state === "completed" || session.state === "discarded") return undefined;
	return claudeFailure(session) ?? payerLine(claude);
}

function nextRunWaits(claude: SurfaceClaude): string | undefined {
	const { own, state } = claude;
	const name = claude.ownerName ?? "";
	const time = resetTime(claude);
	if (claude.kind === "api_key" && state === "used_up") return claudeHoldText(claude.holdReason, claude.resetsAt);
	if (claude.kind === "api_key" && state === "sign_in") return deadClaudeKey();
	switch (state) {
		case "sign_in":
			return own
				? t("The next run waits until you sign in to Claude again")
				: t("The next run waits until {name}'s Claude account works again", { name });
		case "used_up":
			if (time)
				return own
					? t("Your Claude login is used up. The next run waits until {time}", { time })
					: t("{name}'s Claude account can't pay right now. The next run waits until {time}", { name, time });
			return own
				? t("The next run waits until your Claude login resets")
				: t("The next run waits until {name}'s Claude account can pay again", { name });
		default:
			return undefined;
	}
}

export function automationOffForKey(automation: SurfaceAutomationSummary, viewer: string | undefined): boolean {
	return (
		automation.ownable &&
		viewer !== undefined &&
		automation.ownerUserId === viewer &&
		automation.targetSurfaceSlug !== null &&
		!automation.enabled &&
		surfaceClaude(automation) === undefined
	);
}

export function automationOffOnKey(automation: SurfaceAutomationSummary, viewer: string | undefined): boolean {
	const claude = surfaceClaude(automation);
	return (
		automation.ownable &&
		viewer !== undefined &&
		automation.ownerUserId === viewer &&
		!automation.enabled &&
		claude?.own === true &&
		claude.kind === "api_key"
	);
}

export function offKeyNote(automation: SurfaceAutomationSummary): string | undefined {
	const state = surfaceClaude(automation)?.state;
	if (state === "ended" || state === "off") return undefined;
	if (state === "sign_in") return deadClaudeKey();
	return t("Switched off. It runs on your API key if you turn it on");
}

export function automationClaudeNote(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	if (!claude || !automation.enabled) return undefined;
	const { own, ownerName } = claude;
	if (!own && ownerName === null) return t("Paused: it ran on the Claude account of someone who has left");
	switch (claude.state) {
		case "ended":
			if (claude.kind === "api_key")
				return t(
					"Your Claude API key no longer pays for it. Once a key is in use in Settings, it starts by itself at its next time",
				);
			return own
				? t(
						"Its Claude login no longer pays for it. Once you are signed in to Claude in Settings, it starts by itself at its next time",
					)
				: t(
						"{name}'s Claude account no longer pays for it. It starts by itself at its next time once {name} has fixed that",
						{ name: ownerName ?? "" },
					);
		case "off":
			return t("Paused: Claude can't run work here right now");
		default:
			return nextRunWaits(claude);
	}
}

export function routineClaudeNote(claude: SurfaceClaude, running: boolean, canWrite: boolean): string | undefined {
	const { own, ownerName } = claude;
	if (!own && ownerName === null) return t("Paused: it ran on the Claude account of someone who has left");
	switch (claude.state) {
		case "ended":
			if (!own) return t("Paused: {name}'s Claude account no longer pays for it here", { name: ownerName ?? "" });
			if (claude.kind === "api_key")
				return canWrite
					? t(
							"Paused: your Claude API key no longer pays for it here. Add a key in Settings and press Use this, then turn it on again",
						)
					: t("Paused: your Claude API key no longer pays for it here");
			return canWrite
				? t(
						"Paused: your Claude login no longer pays for it here. Once you are signed in to Claude in Settings, turn it on again",
					)
				: t("Paused: your Claude login no longer pays for it here");
		case "off":
			return t("Paused: Claude can't run work here right now");
		default:
			return running ? nextRunWaits(claude) : undefined;
	}
}

export function routineClosedByClaude(claude: SurfaceClaude): string | undefined {
	if (claude.own) return undefined;
	return claude.ownerName === null
		? t("This ran on the Claude account of someone who has left. Open it to use your own login.")
		: t("This runs on {name}'s Claude account. Only {name} can change it or turn it on.", { name: claude.ownerName });
}

export function automationClosedByClaude(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	if (!claude || claude.own) return undefined;
	return claude.ownerName === null
		? t("This ran on the Claude account of someone who has left. Make a new one to go on.")
		: t("This runs on {name}'s Claude account. Only {name} can change it or turn it on.", { name: claude.ownerName });
}

export function claudeSessionText(text: string): string {
	const line = text.trim();
	const shown = SESSION_LINES.get(line);
	if (shown) return t(shown);
	return line.startsWith(AGENT_NOT_TOLD_START)
		? t(
				"The agent was not told about this, because the Claude account that pays for this session can't pay right now: {text}",
				{ text: claudeSessionText(line.slice(AGENT_NOT_TOLD_START.length)) },
			)
		: text;
}
