import { CloudRpcError, describeError } from "../cloud/client.ts";
import { t } from "../ui/preferences.ts";

export interface AnswerRefused {
	readonly says: string;
	readonly look?: true;
}

export function changedWords(): string {
	return t("It has changed since you looked. Look at it again before you answer.");
}

export function answerRefused(error: unknown): AnswerRefused {
	if (!(error instanceof CloudRpcError)) return { says: describeError(error) };
	switch (error.details) {
		case "changed":
			return { says: changedWords() };
		case "more_goes_live":
			return { says: t("More has come to the page since. Look at it, and say yes again.") };
		case "not_ours_to_publish":
			return { says: t("The page can not be put live from here right now.") };
		case "built_on_waiting":
			return {
				says: t(
					"It is built on something else that still waits: {titles}. Say yes to that first, and then to this.",
					{
						titles: error.message,
					},
				),
				look: true,
			};
		case "built_on_gone":
			return {
				says: t("It is built on something that was not kept: {titles}. Ask for it to be made again without that.", {
					titles: error.message,
				}),
			};
		default:
			return { says: describeError(error) };
	}
}
