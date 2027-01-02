import { parseBoundedText, parseRecord } from "@qorpera/contracts";

export interface LiveAddress {
	readonly address: string;
	readonly open: boolean;
}

export function parseLiveAddresses(raw: unknown): readonly LiveAddress[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw) || raw.length > 20) throw new Error("liveAddresses is invalid");
	return raw.map((item, at) => {
		const { address, open } = parseRecord(item, `liveAddresses[${at}]`);
		const text = parseBoundedText(address, `liveAddresses[${at}].address`, 300);
		if (!/^https:\/\/[a-z0-9.-]+\/$/.test(text)) throw new Error(`liveAddresses[${at}].address is invalid`);
		return { address: text, open: open === true };
	});
}

const SHUT_FROM_HERE =
	"Your machine cannot open them: the platform keeps agents' machines off its own servers. Here the browser says that the connection was refused, or waits in vain, also when all is well there.";

const listed = (live: readonly LiveAddress[]): string =>
	live
		.map(({ address, open }) =>
			open
				? `  ${address} is live, and anyone can open it.`
				: `  ${address} is live, and opens only for the company and for who has its password.`,
		)
		.join("\n");

const UNSEEN_BEHIND = {
	failed: "and then it is `failed`",
	skipped:
		"so never call it `passed`. If that alone kept you from seeing the sentence come true, and everything you could try works, then `status` is `skipped`, and a person decides. Anything you could try that does not work makes it `failed`",
	untried:
		"so never call it `passed`. If that alone kept a part from you, and everything else you could try works, then `status` is `skipped`, and a person decides. `untried` in `checksSummary` names each such part: `part` in a few words and in the language of the sentence above, and `needs`, the address as it stands below. Anything you could try that does not work makes it `failed`",
} as const;
export type BehindLive = keyof typeof UNSEEN_BEHIND;

export const behindLive = (shut: readonly string[] | undefined, mayStayUntried: boolean): BehindLive =>
	shut?.length ? "untried" : mayStayUntried ? "skipped" : "failed";

export function parseShutAddresses(raw: unknown): readonly string[] {
	return parseLiveAddresses(Array.isArray(raw) ? raw.map((address) => ({ address })) : raw).map(
		({ address }) => address,
	);
}

export function liveLinksForStranger(live: readonly LiveAddress[], behind: BehindLive): string {
	if (live.length === 0) return "";
	return `- A link to what the company already has live, at one of the addresses below. ${SHUT_FROM_HERE} That says nothing about the work, so do not try again. Read where the link leads, letter by letter: if it is one of these addresses or a page below one, it leads where it should. What is behind it you cannot see, and then you begin your summary with "Not opened from here:" and the address. But whatever "You would see it like this" describes behind such a link you have not seen, ${UNSEEN_BEHIND[behind]}.
${listed(live)}
  Any other address that does not open is a fault like any other, also one that looks like these.
`;
}

export function liveLinksForMaker(live: readonly LiveAddress[]): string {
	return `## What is live and cannot be opened from here
These addresses show what the company has live. ${SHUT_FROM_HERE} The same holds for the stranger who tries your work.
${listed(live)}
Check a link to one of them by its address, never by opening it, and never call one of them down because it does not open here. To see what is live, read its files instead. A sentence about such a link stops at where the link leads: what is behind it nobody can see from here. A link to any other address that does not open is a fault.`;
}

export function liveLinksForReviewer(live: readonly LiveAddress[]): string[] {
	if (live.length === 0) return [];
	return [
		`The company has these addresses live, and agents' machines cannot open them: there the connection is refused also when all is well.\n${listed(live)}\nA link to one of them, or to a page below one, is right when it leads there. That somebody here could not open it is no reason to revise. A link to any other address that does not open is a fault.`,
	];
}

function standsIn(text: string, host: string): boolean {
	const whole = new RegExp(`(?<![a-z0-9.-])${host.replaceAll(".", "\\.")}(?!\\.?[a-z0-9-])`);
	return whole.test(text.toLowerCase());
}

export const SKIPPED_NEEDS_AN_ADDRESS =
	'`skipped` is only for what one of the company\'s live addresses kept from you. Begin your summary with "Not opened from here:" and that address, as it stands in the list, and then say what you saw. Otherwise it is `failed`.';

export function staysUntried(
	report: { readonly status: string; readonly summary?: string | null } | null | undefined,
	live: readonly LiveAddress[],
): boolean {
	return (
		report?.status === "skipped" && live.some(({ address }) => standsIn(report.summary ?? "", new URL(address).host))
	);
}

export function doubtAboutLiveLink(
	report: { readonly status: string; readonly summary?: string | null } | null | undefined,
	looksAt: boolean,
	live: readonly LiveAddress[],
	behind: BehindLive = "failed",
): string | undefined {
	if (report?.status !== (looksAt ? "passed" : "failed")) return undefined;
	const named = live.find(({ address }) => standsIn(report.summary ?? "", new URL(address).host));
	if (!named) return undefined;
	const shut = `You name ${named.address}. Your machine cannot open it, because the platform keeps agents' machines off its own servers, so a refused connection there says nothing.`;
	const begin = `Begin your summary with "Not opened from here: ${named.address}" in any case`;
	const unseen = {
		failed: "If it describes what is behind the link, or something else stopped you, report `failed` once more.",
		skipped:
			"If it describes what is behind the link, and everything you could try works, report `skipped`. If something else stopped you, report `failed` once more.",
		untried:
			"If it describes what is behind the link, and everything else you could try works, report `skipped`, and name that part in `untried` with this address as `needs`. If something else stopped you, report `failed` once more.",
	}[behind];
	return looksAt
		? `${shut} If that is all you saw, you have not seen the same: report \`failed\`. If you saw it in another way, report \`passed\` once more. ${begin}, and then say what you saw.`
		: `${shut} If "You would see it like this" asks only where the link leads, and you saw the rest, report \`passed\`. ${unseen} ${begin}, and then name the one thing that stopped you.`;
}
