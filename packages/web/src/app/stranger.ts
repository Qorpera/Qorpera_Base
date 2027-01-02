import { t } from "../ui/preferences.ts";

const MOST = 40;
const ADDRESS = /^[^\s@"“”„«»<>()]{1,64}@[^\s@"“”„«»<>()]{1,255}$/;

// WHY: anybody outside names themselves, and "Your account is locked, call …" must never read like a sentence of ours.
export function strangerName(name: string | null | undefined): string {
	const plain = (name ?? "").replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
	if (!plain) return t("Unknown sender");
	if (ADDRESS.test(plain)) return plain;
	const signs = [...plain.replace(/["“”„«»]/g, "'")];
	return t("“{words}”", {
		words:
			signs.length > MOST
				? `${signs
						.slice(0, MOST - 1)
						.join("")
						.trimEnd()}…`
				: signs.join(""),
	});
}
