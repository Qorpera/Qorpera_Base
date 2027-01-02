import type { Decided, TakenBack } from "../cloud/decided.ts";
import { t } from "../ui/preferences.ts";
import { type CompanyNames, clockWords } from "./company-words.ts";

export function decidedWords(decided: Decided | null, names: CompanyNames, now: number): string {
	if (!decided) return t("Who decided, we do not know.");
	const { how, byUserId, at } = decided;
	const time = at ? clockWords(at, now) : "";
	if (how === "nobody") return t("Nobody said yes: it went live by itself.");
	const you = byUserId !== null && byUserId === names.me;
	if (how === "dropped") {
		if (!byUserId || !decided.with)
			return t("It was dropped {time}. Whether somebody said no, we do not know.", { time });
		if (you)
			return decided.with === "agent"
				? t("Dropped {time}, when you ended the agent.", { time })
				: t("Dropped {time}, when you put the whole thing away.", { time });
		const name = names.member(byUserId);
		return decided.with === "agent"
			? t("Dropped {time}, when {name} ended the agent.", { time, name })
			: t("Dropped {time}, when {name} put the whole thing away.", { time, name });
	}
	if (how === "yes") {
		if (!byUserId)
			return time
				? t("Somebody said yes {time}. Who, we do not know.", { time })
				: t("Who decided, we do not know.");
		if (!time) return you ? t("You said yes.") : t("{name} said yes.", { name: names.member(byUserId) });
		if (you) return t("You said yes {time}.", { time });
		return t("{name} said yes {time}.", { name: names.member(byUserId), time });
	}
	if (!byUserId) return t("Somebody said no {time}. Who, we do not know.", { time });
	return you
		? t("You said no {time}.", { time })
		: t("{name} said no {time}.", { name: names.member(byUserId), time });
}

export function tookBackWords({ byUserId, at }: TakenBack, names: CompanyNames, now: number, title?: string): string {
	const when = at ? ` ${clockWords(at, now)}` : "";
	if (title) {
		if (!byUserId) return t("“{title}” was taken back{when}. By whom, we do not know.", { title, when });
		return byUserId === names.me
			? t("You took “{title}” back{when}.", { title, when })
			: t("{name} took “{title}” back{when}.", { name: names.member(byUserId), title, when });
	}
	if (!byUserId) return t("It was taken back{when}. By whom, we do not know.", { when });
	return byUserId === names.me
		? t("You took it back{when}.", { when })
		: t("{name} took it back{when}.", { name: names.member(byUserId), when });
}

export function decidedAndTakenBack(decided: Decided | null, names: CompanyNames, now: number): string {
	return [decidedWords(decided, names, now), decided?.takenBack ? tookBackWords(decided.takenBack, names, now) : ""]
		.filter(Boolean)
		.join(" ");
}
