import { SURFACE_MAX_PROMPT_CHARS } from "@qorpera/contracts";
import { presentationLocale, t } from "../ui/preferences.ts";

const SHOWN_FROM = SURFACE_MAX_PROMPT_CHARS * 0.8;

export interface SurfaceMessageLength {
	readonly tooLong: boolean;
	readonly note: string;
}

export function surfaceMessageLength(text: string): SurfaceMessageLength {
	const length = text.trim().length;
	if (length < SHOWN_FROM) return { tooLong: false, note: "" };
	const format = new Intl.NumberFormat(presentationLocale());
	const values = { count: format.format(length), limit: format.format(SURFACE_MAX_PROMPT_CHARS) };
	return length > SURFACE_MAX_PROMPT_CHARS
		? {
				tooLong: true,
				note: t(
					"This message is {count} characters. A message can be up to {limit}. Shorten it to send it.",
					values,
				),
			}
		: { tooLong: false, note: t("{count} of {limit} characters", values) };
}
