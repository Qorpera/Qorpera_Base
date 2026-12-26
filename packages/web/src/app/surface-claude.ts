import { type SurfaceClaude, surfaceClaude } from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary, SurfaceSession } from "@qorpera/contracts";
import { fmtTime } from "../ui/dom.ts";
import { phrase, t } from "../ui/preferences.ts";

const CANNOT_PAY = phrase(
	"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.",
);

const ownerOf = (claude: SurfaceClaude): string => claude.ownerName ?? t("A teammate");

export function claudeCannotStart(): string {
	return t(
		"Your Claude login can't pay for this right now. Sign in to Claude in Settings → AI subscriptions, then try again.",
	);
}

export function closedByClaude(session: SurfaceSession | undefined): string | undefined {
	const claude = session && surfaceClaude(session);
	return claude && !claude.own
		? t("This session runs on {name}'s Claude login. Start your own session to go on.", { name: ownerOf(claude) })
		: undefined;
}

export function waitsForClaude(session: SurfaceSession): boolean {
	const state = surfaceClaude(session)?.state;
	return state === "used_up" || state === "sign_in" || state === "slots";
}

function payerLine(claude: SurfaceClaude): string {
	const { own, state, resetsAt } = claude;
	const name = ownerOf(claude);
	const time = resetsAt && Date.parse(resetsAt) > Date.now() ? fmtTime(resetsAt) : undefined;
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
		return t("The work on {name}'s Claude login stopped before it was done. Only {name} can go on here.", {
			name: ownerOf(claude),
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

export function automationClaudeNote(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	if (!claude) return undefined;
	const name = ownerOf(claude);
	if (claude.state === "sign_in" || claude.state === "ended")
		return claude.own
			? t("Paused: sign in to Claude again")
			: t("Paused: {name} needs to sign in to Claude again", { name });
	return claude.state === "off" ? t("Paused: Claude can't run work here right now") : undefined;
}

export function automationClosedByClaude(automation: SurfaceAutomationSummary): string | undefined {
	const claude = surfaceClaude(automation);
	return claude && !claude.own
		? t("This runs on {name}'s Claude login. Only {name} can change it or turn it on.", { name: ownerOf(claude) })
		: undefined;
}

export function claudeSessionText(text: string): string {
	return text.trim() === CANNOT_PAY ? t(CANNOT_PAY) : text;
}
