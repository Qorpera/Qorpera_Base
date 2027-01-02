import type { ThreadLetterOfAnother, ThreadLetterSign } from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";
import { clockWords } from "./company-words.ts";
import { youWhoDid } from "./own-name.ts";
import { listed } from "./thread-words.ts";

// WHY: these are the sentences the platform writes to an agent. They stand in its conversation because it reads them there, and a person reads what happened instead.
const LETTER = String.raw`your letter to (.+?), "(?:[^"\\]|\\.)*"`;
const YES_LETTER = new RegExp(`^Yes to ${LETTER}\\. `, "s");
const NO_LETTER = new RegExp(
	`^No to ${LETTER}\\. It does not go ahead\\. Do not ask for the same again\\.(?:\n\n(.+))?$`,
	"s",
);
const YES_ELSE =
	/^Yes to "(?:[^"\\]|\\.)*"\. (?:Your call that waited for it goes ahead|You may make exactly that call now)/s;
const NO_ELSE = /^No to "(?:[^"\\]|\\.)*"\. It does not go ahead\. Do not ask for the same again\.(?:\n\n(.+))?$/s;
const CORRECTED =
	/^I changed your letter to (.+?) and am sending it myself\. Do not send yours\. These are my words: /s;
const AGAIN = /^I am sending my letter to (.+?) once more\. Do not send yours\.$/s;
const LEFT =
	/^(?:Nobody knows whether my letter to (.+?) reached them, and I leave it at that\.|My letter to (.+?) did not reach them, and I leave it at that\.)/s;
const UNSURE = /^My letter to (.+?) may have reached them or not: /s;
const FAILED = /^My letter to (.+?) did not go out, so they have heard nothing from us\./s;
const LAPSED = new RegExp(`^The yes to ${LETTER} has lapsed: `, "s");
const FELL = new RegExp(`^About ${LETTER}, which waited for a yes: `, "s");

const BEFORE = /^(.+?) stopped the round before it began\.$/s;
const MIDDLE =
	/^(.+?) stopped you in the middle\. That was a stop, not a no to what you were doing\.(?: You left: (.+))?$/s;
const MOVED_NOTHING = /^This round moved nothing\. (?:.*? You left: (.+))?/s;
const BROKE = /^It broke off: (.+)$/s;

export interface Did {
	readonly says: string;
	readonly saw?: string;
}

function another(
	{ by, byUserId, to, at, subject, state }: ThreadLetterOfAnother,
	me: string | null,
	now: number,
): string {
	const said = {
		name: byUserId !== null && byUserId === me ? youWhoDid() : by,
		to,
		subject,
		time: clockWords(at, now),
	};
	switch (state) {
		case "sent":
			return t("{name} wrote to {to} {time}: “{subject}”.", said);
		case "maybe_sent":
			return t("{name} may have written to {to} {time}: “{subject}”.", said);
		case "on_its_way":
			return t("{name} has a letter to {to} on its way: “{subject}”.", said);
	}
}

export function letterSays(letter: ThreadLetterSign, name: string, me: string | null, now: number): Did {
	const to = listed(letter.to);
	const about = (says: string): Did => ({
		says: letter.subject ? t("{says}: “{subject}”", { says, subject: letter.subject }) : says,
		...(letter.word ? { saw: letter.word } : {}),
	});
	switch (letter.kind) {
		case "yes":
			return about(t("{name} said yes to the letter to {to}", { name, to }));
		case "no":
			return about(t("{name} said no to the letter to {to}", { name, to }));
		case "corrected":
			return about(t("{name} changed the letter to {to} and sent it", { name, to }));
		case "again":
			return about(
				name === youWhoDid()
					? t("You are sending the letter to {to} once more", { to })
					: t("{name} sends the letter to {to} once more", { name, to }),
			);
		case "left":
			return about(t("{name} left the letter to {to} as it is", { name, to }));
		case "unsure":
			return about(t("Nobody knows whether the letter to {to} arrived", { to }));
		case "failed":
			return about(t("The letter to {to} did not go out", { to }));
		case "lapsed":
			return about(t("The yes to the letter to {to} was never used and no longer holds", { to }));
		case "fell":
			return about(t("The letter to {to} was not sent and no longer waits", { to }));
		case "others":
			return {
				says: [
					t("The letter to {to} still waits for a yes.", { to }),
					...(letter.others?.length
						? letter.others.map((one) => another(one, me, now))
						: [t("Somebody else here has written to them meanwhile.")]),
				].join(" "),
			};
	}
}

export function memberDid(name: string, says: string): Did | undefined {
	const to = (found: RegExpExecArray | null) => found?.[1] ?? found?.[2];
	const yes = to(YES_LETTER.exec(says));
	if (yes) return { says: t("{name} said yes to the letter to {to}", { name, to: yes }) };
	const no = NO_LETTER.exec(says);
	if (no)
		return {
			says: t("{name} said no to the letter to {to}", { name, to: no[1]! }),
			...(no[2] ? { saw: no[2] } : {}),
		};
	if (YES_ELSE.test(says)) return { says: t("{name} said yes to what it asked for", { name }) };
	const other = NO_ELSE.exec(says);
	if (other)
		return { says: t("{name} said no to what it asked for", { name }), ...(other[1] ? { saw: other[1] } : {}) };
	const corrected = to(CORRECTED.exec(says));
	if (corrected) return { says: t("{name} changed the letter to {to} and sent it", { name, to: corrected }) };
	const again = to(AGAIN.exec(says));
	if (again)
		return {
			says:
				name === youWhoDid()
					? t("You are sending the letter to {to} once more", { to: again })
					: t("{name} sends the letter to {to} once more", { name, to: again }),
		};
	const left = to(LEFT.exec(says));
	if (left) return { says: t("{name} left the letter to {to} as it is", { name, to: left }) };
	const unsure = to(UNSURE.exec(says));
	if (unsure) return { says: t("Nobody knows whether the letter to {to} arrived", { to: unsure }) };
	const failed = to(FAILED.exec(says));
	return failed ? { says: t("The letter to {to} did not go out", { to: failed }) } : undefined;
}

export function platformSays(says: string): string | undefined {
	const lapsed = LAPSED.exec(says)?.[1];
	if (lapsed) return t("The yes to the letter to {to} was never used and no longer holds", { to: lapsed });
	const fell = FELL.exec(says)?.[1];
	return fell ? t("The letter to {to} was not sent and no longer waits", { to: fell }) : undefined;
}

function stands(words: string | undefined): string | undefined {
	return words?.trim() ? t("Where it stands: {words}", { words: words.trim() }) : undefined;
}

export function roundSays(says: string): string | undefined {
	const who = (name: string) => (name === "Somebody" ? t("Somebody") : name);
	const before = BEFORE.exec(says)?.[1];
	if (before) return t("{name} stopped it before it began", { name: who(before) });
	const middle = MIDDLE.exec(says);
	if (middle)
		return [t("{name} stopped it in the middle.", { name: who(middle[1]!) }), stands(middle[2])]
			.filter(Boolean)
			.join(" ");
	const nothing = MOVED_NOTHING.exec(says);
	if (nothing) return stands(nothing[1]);
	const broke = BROKE.exec(says)?.[1];
	if (broke)
		return broke.startsWith("The Claude plan that pays reached its limit")
			? t("The Claude plan that pays was used up in the middle of it. It goes on when there is room again.")
			: t("Its work broke off in the middle.");
	switch (says) {
		case "Qorpera was restarted in the middle of it. It goes on from there.":
			return t("Qorpera was restarted in the middle of it. It goes on from there.");
		case "The round ended before it began.":
		case "The round is over.":
			return undefined;
		default:
			return stands(says);
	}
}

export function goalSays(says: string): string {
	return says.startsWith("Ended: ") ? t("It has ended") : t("It gave its goal back");
}
