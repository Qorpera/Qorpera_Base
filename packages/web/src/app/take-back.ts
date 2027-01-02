import { CloudRpcError, describeError } from "../cloud/client.ts";
import type { TakeBack, TakesBack } from "../cloud/take-back.ts";
import { t } from "../ui/preferences.ts";
import { clockWords } from "./company-words.ts";

export interface TakesBackNow {
	readonly press?: { readonly label: string; readonly sure?: string };
	readonly note?: string;
	readonly alone: boolean;
}

export function takeBackState(takeBack: TakeBack | null | undefined): string | undefined {
	switch (takeBack?.state) {
		case "asked":
		case "publishing":
			return t("Is being taken back, since {time}", { time: clockWords(takeBack.at, Date.now()) });
		case "not_published":
		case "not_built":
			return t("Taken out, but the page outside still has it");
		default:
			return undefined;
	}
}

export function takesBackNow(
	takeBack: TakeBack | null,
	takesBack: TakesBack | null,
	agentMends: boolean,
): TakesBackNow {
	if (!takesBack) return { alone: false };
	const { answer, why, seconds, saved } = takesBack;
	if (answer === "no")
		switch (why) {
			case "under_way":
			case "not_live":
				return { alone: true };
			case "others_wait":
				return { note: whyNot(why), alone: true };
			default:
				return { ...(why === "built_on" ? { note: whyNot(why) } : {}), alone: false };
		}
	if (why === "not_built")
		return {
			press: { label: t("Try again") },
			note: agentMends
				? t("The website can not be built without it. Mending that is the agent's next piece of work.")
				: t("The website can not be built without it. It goes off the page once somebody has mended that."),
			alone: true,
		};
	if (why === "not_published") return { press: { label: t("Take it off the page") }, alone: true };
	const sure: Readonly<Record<string, string>> = {
		later_work: t("Newer work may be built on it. Try to take it back?"),
		paused: t("The company is paused. Take it back once it goes on?"),
		slow: t("It takes about {count} minutes, because the website is built first. Take it back for everybody?", {
			count: Math.max(2, Math.round((seconds ?? 0) / 60)),
		}),
		no_hours: t("The company has no computer hours left, so the page outside keeps it for now. Take it back?"),
	};
	const asks = sure[why ?? ""] ?? t("Take it back for everybody?");
	return {
		press: {
			label: t("Take it back"),
			sure: saved ? t("What has been saved meanwhile does not come back. {asks}", { asks }) : asks,
		},
		...(takeBack?.state === "failed" ? { note: t("It could not be taken back just now. Press again.") } : {}),
		alone: true,
	};
}

function whyNot(why: string | undefined | null): string | undefined {
	switch (why) {
		case "own_host":
			return t("It stands on a host of the company's own, where everything is looked through before it is sent.");
		case "not_by_itself":
			return t("Qorpera can not take this out by itself.");
		case "went_together":
			return t("It went live in one piece with other work, so it can not be taken back alone.");
		case "others_wait":
			return t("Something else is approved and not live yet, and it would go live with this. Settle that first.");
		case "built_on":
			return t("Something newer is built on this, so it can not be taken back alone. Nothing was changed.");
		case "not_live":
			return t("It is no longer live.");
		default:
			return undefined;
	}
}

export function takeBackRefused(error: unknown): string {
	return (error instanceof CloudRpcError ? whyNot(error.details) : undefined) ?? describeError(error);
}
