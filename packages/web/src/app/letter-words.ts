import type { Letter } from "../cloud/letters.ts";
import { t } from "../ui/preferences.ts";
import { clockWords } from "./company-words.ts";
import { listed } from "./thread-words.ts";

export function letterWhyWords(letter: Letter, mine: (name: string) => boolean, now: number): string {
	const { why, to, answersTo } = letter;
	if (!why) return "";
	const who = answersTo?.from || to[0] || "";
	const time = why.at ? clockWords(why.at, now) : "";
	const you = why.by !== null && mine(why.by);
	const unasked = (because: string) => t("Sent without asking you, because {because}", { because });
	switch (why.kind) {
		case "yes":
			return you
				? t("You said yes {time}.", { time })
				: t("{name} said yes {time}.", { name: why.by ?? t("A member"), time });
		case "member":
			return you ? t("You wrote it yourself.") : t("{name} wrote it.", { name: why.by ?? t("A member") });
		case "corrected":
			if (letter.state !== "sent")
				return you
					? t("You changed the agent's letter.")
					: t("{name} changed the agent's letter.", { name: why.by ?? t("A member") });
			return you
				? t("You changed the agent's letter and sent it yourself.")
				: t("{name} changed the agent's letter and sent it.", { name: why.by ?? t("A member") });
		case "rule":
			return unasked(t("one of your rules says: “{rule}”.", { rule: why.says ?? "" }));
		case "answers":
			return unasked(t("{name} wrote first.", { name: who }));
		case "wrote":
			return unasked(t("{name} has written to you before.", { name: who }));
		case "known":
			return unasked(t("you have written to {name} before.", { name: who }));
		case "checked":
			return unasked(t("the check of it found nothing to ask about."));
		case "every_letter":
			return t("It asks, because you want to be asked before every letter.");
		case "asks_rule":
			return t("It asks, because one of your rules says: “{rule}”.", { rule: why.says ?? "" });
		case "first_letter":
		case "first_answer": {
			const name = why.who ? listed(why.who.split(", ")) : who;
			if (letter.state !== "waits")
				return [
					t("It asked, because nobody here had written to {name} before.", { name }),
					letter.state === "sent"
						? t("It has gone out, so nobody is asked again just because they are new here.")
						: "",
				]
					.filter(Boolean)
					.join(" ");
			return [
				why.kind === "first_letter"
					? t("It asks, because nobody here has written with {name} before.", { name })
					: t("It asks, because nobody here has written to {name} before.", { name }),
				t("Once it has gone out, nobody is asked again just because they are new here."),
			].join(" ");
		}
		case "doubt":
			return why.says
				? t("It asks, because its check was in doubt: “{reason}”", { reason: why.says })
				: t("It asks, because its check was in doubt.");
		case "unknown":
			return t("Who said yes to it, we do not know.");
	}
}
