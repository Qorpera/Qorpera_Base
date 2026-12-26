import { type SurfaceClaude, surfaceClaude } from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary, SurfaceSession } from "@qorpera/contracts";
import { fmtTime } from "../ui/dom.ts";
import { phrase, t } from "../ui/preferences.ts";

const CANNOT_PAY = phrase(
	"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.",
);

const MIXED_PAYERS = phrase(
	"These changes overlap and are paid for by different accounts, so nothing combines them by itself. Combine them yourself to go on.",
);

const PLAN_LIMIT = phrase(
	"The Claude plan that pays for this session reached its limit. The work goes on by itself when the limit resets.",
);

const NEW_SIGN_IN = phrase(
	"The Claude login that pays for this session needs a new sign-in. The work goes on by itself after that.",
);

const TRIES_AGAIN = phrase(
	"Claude did not accept the login that pays for this session. The work tries again by itself in a few minutes.",
);

const APPROVER_CANNOT_PAY = phrase(
	"These changes overlap, and the Claude login of the member who approved cannot pay for combining them right now. They can sign in to Claude in Settings, then approve again.",
);

const SESSION_LINES = new Set<string>([
	CANNOT_PAY,
	MIXED_PAYERS,
	PLAN_LIMIT,
	NEW_SIGN_IN,
	TRIES_AGAIN,
	APPROVER_CANNOT_PAY,
]);

const AGENT_NOT_TOLD = phrase(
	"The agent was not told about this, because the Claude login that pays for this session cannot pay right now: {text}",
);
const AGENT_NOT_TOLD_START = AGENT_NOT_TOLD.slice(0, -"{text}".length);

export const resetTime = (claude: Pick<SurfaceClaude, "resetsAt">): string | undefined =>
	claude.resetsAt && Date.parse(claude.resetsAt) > Date.now() ? fmtTime(claude.resetsAt) : undefined;

export function claudeCannotStart(): string {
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
		? t("This session ran on the Claude login of someone who has left. Start your own session to go on.")
		: t("This session runs on {name}'s Claude login. Start your own session to go on.", { name: claude.ownerName });
}

export function waitsForClaude(session: SurfaceSession): boolean {
	const state = surfaceClaude(session)?.state;
	return state === "used_up" || state === "sign_in" || state === "slots";
}

function payerLine(claude: SurfaceClaude): string {
	const { own, state } = claude;
	const name = claude.ownerName ?? "";
	const time = resetTime(claude);
	if (!own && claude.ownerName === null) return t("This session ran on the Claude login of someone who has left.");
	switch (state) {
		case "ok":
			return own ? t("Runs on your Claude login.") : t("Runs on {name}'s Claude login.", { name });
		case "used_up":
			if (time)
				return own
					? t("Your Claude login is used up until {time}. Work here waits until then.", { time })
					: t("{name}'s Claude login is used up until {time}. Work here waits until then.", { name, time });
			return own
				? t("Your Claude login is used up. Work here waits until it resets.")
				: t("{name}'s Claude login is used up. Work here waits until it resets.", { name });
		case "sign_in":
			return own
				? t("Work here waits for you to sign in to Claude again in Settings → AI subscriptions.")
				: t("Work here waits for {name} to sign in to Claude again.", { name });
		case "slots":
			return own
				? t("Your Claude login is busy with other work. Work here starts when there is room.")
				: t("{name}'s Claude login is busy with other work. Work here starts when there is room.", { name });
		case "ended":
			return own
				? t(
						"Your Claude login is signed out, so work here has stopped. Sign in to Claude in Settings → AI subscriptions, then reply here to go on.",
					)
				: t("{name}'s Claude login is signed out, so work here has stopped.", { name });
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
					"The work stopped before it was done. It ran on the Claude login of someone who has left. Start your own session to go on.",
				)
			: t("The work on {name}'s Claude login stopped before it was done. Only {name} can go on here.", {
					name: claude.ownerName,
				});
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
	switch (state) {
		case "sign_in":
			return own
				? t("The next run waits until you sign in to Claude again")
				: t("The next run waits until {name} signs in to Claude again", { name });
		case "used_up":
			if (time)
				return own
					? t("Your Claude login is used up. The next run waits until {time}", { time })
					: t("{name}'s Claude login is used up. The next run waits until {time}", { name, time });
			return own
				? t("The next run waits until your Claude login resets")
				: t("The next run waits until {name}'s Claude login resets", { name });
		default:
			return undefined;
	}
}

export function automationClaudeNote(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	if (!claude || !automation.enabled) return undefined;
	const { own, ownerName } = claude;
	if (!own && ownerName === null) return t("Paused: it ran on the Claude login of someone who has left");
	switch (claude.state) {
		case "ended":
			return own
				? t(
						"Its Claude login no longer pays for it. Once you are signed in to Claude in Settings, it starts by itself at its next time",
					)
				: t(
						"Its Claude login no longer pays for it. Once {name} is signed in to Claude in Settings, it starts by itself at its next time",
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
	if (!own && ownerName === null) return t("Paused: it ran on the Claude login of someone who has left");
	switch (claude.state) {
		case "ended":
			if (!own) return t("Paused: {name}'s Claude login no longer pays for it here", { name: ownerName ?? "" });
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
		? t("This ran on the Claude login of someone who has left. Open it to use your own login.")
		: t("This runs on {name}'s Claude login. Only {name} can change it or turn it on.", { name: claude.ownerName });
}

export function automationClosedByClaude(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	if (!claude || claude.own) return undefined;
	return claude.ownerName === null
		? t("This ran on the Claude login of someone who has left. Make a new one to go on.")
		: t("This runs on {name}'s Claude login. Only {name} can change it or turn it on.", { name: claude.ownerName });
}

export function claudeSessionText(text: string): string {
	const line = text.trim();
	if (SESSION_LINES.has(line)) return t(line);
	return line.startsWith(AGENT_NOT_TOLD_START)
		? t(AGENT_NOT_TOLD, { text: claudeSessionText(line.slice(AGENT_NOT_TOLD_START.length)) })
		: text;
}
