import { CloudRpcError, describeError } from "../cloud/client.ts";
import type { TakeBack } from "../cloud/take-back.ts";
import { t } from "../ui/preferences.ts";

const ALONE_NEVER: ReadonlySet<string> = new Set(["own_host", "not_by_itself", "went_together"]);

export function takeBackState(takeBack: TakeBack | null): string | undefined {
	switch (takeBack?.state) {
		case "asked":
		case "publishing":
			return t("Is being taken back");
		case "not_published":
			return t("Taken out, but the page outside still has it");
		default:
			return undefined;
	}
}

export function takeBackWhyNot(takeBack: TakeBack | null): string | undefined {
	switch (takeBack?.state) {
		case "built_on":
			return t("Something newer is built on this, so it can not be taken back alone. Nothing was changed.");
		case "failed":
			return t("It could not be taken back just now. Nothing was changed.");
		default:
			return undefined;
	}
}

export function takeBackPress(
	takeBack: TakeBack | null,
): { readonly label: string; readonly sure?: string } | undefined {
	switch (takeBack?.state) {
		case "asked":
		case "publishing":
		case "done":
		case "built_on":
			return undefined;
		case "not_published":
			return { label: t("Take it off the page") };
		default:
			return { label: t("Take it back"), sure: t("Take it back for everybody?") };
	}
}

export function takeBackRefused(error: unknown): { readonly says: string; readonly neverAlone: boolean } {
	const why = error instanceof CloudRpcError ? error.details : undefined;
	const neverAlone = why !== undefined && ALONE_NEVER.has(why);
	switch (why) {
		case "own_host":
			return {
				says: t("It stands on a host of the company's own, where everything is looked through before it is sent."),
				neverAlone,
			};
		case "not_by_itself":
			return { says: t("Qorpera can not take this out by itself."), neverAlone };
		case "went_together":
			return {
				says: t("It went live in one piece with other work, so it can not be taken back alone."),
				neverAlone,
			};
		case "others_wait":
			return {
				says: t("Something else is approved and not live yet, and it would go live with this. Settle that first."),
				neverAlone,
			};
		case "not_live":
			return { says: t("It is no longer live."), neverAlone };
		default:
			return { says: describeError(error), neverAlone };
	}
}
