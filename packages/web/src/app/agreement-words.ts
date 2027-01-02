import type { Agreement, AgreementDetails } from "@qorpera/contracts";
import { presentationLocale, t } from "../ui/preferences.ts";
import { plainClock } from "./company-words.ts";

function whenWordsOf({ day, time }: Pick<AgreementDetails, "day" | "time">): string {
	if (!day) return t("No day has been agreed yet");
	const date = new Date(`${day}T12:00:00Z`).toLocaleDateString(presentationLocale(), {
		weekday: "long",
		day: "numeric",
		month: "long",
		timeZone: "UTC",
	});
	return time ? t("{day}, {time}", { day: date, time: plainClock(time) }) : date;
}

export function placeWords(details: AgreementDetails): string {
	return [whenWordsOf(details), details.where, details.with.name].filter(Boolean).join(" · ");
}

export function standsWords(agreement: Agreement): string {
	const { state, takenBy, waitsFor, before } = agreement;
	switch (state) {
		case "taken":
			return takenBy?.you ? t("You do it.") : t("{name} does it.", { name: takenBy?.name ?? "" });
		case "moved":
			return before
				? t("It was moved. Before it was: {before}. Nobody has said yes to this yet.", {
						before: placeWords(before),
					})
				: t("It was moved. Nobody has said yes to this yet.");
		case "cancelled":
			return agreement.cancelledWhy
				? t("It was called off: {why}", { why: agreement.cancelledWhy })
				: t("It was called off.");
		case "cannot":
			return t("Somebody can not, and nobody else has taken it.");
		case "done":
			return t("It is done.");
		case "fell_through":
			return t("It came to nothing.");
		case "waits":
			return waitsFor
				? t("Nobody here has said yes to this yet. It waits for {name}.", { name: waitsFor })
				: t("Nobody here has said yes to this yet.");
	}
}

export function agreementLine(agreement: Agreement | undefined): string {
	if (!agreement) return t("Somebody outside waits for us");
	const when = whenWordsOf(agreement);
	return `${when.charAt(0).toLocaleUpperCase(presentationLocale())}${when.slice(1)} · ${agreement.with.name}`;
}
