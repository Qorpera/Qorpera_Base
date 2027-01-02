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

export function liveLinksForStranger(live: readonly LiveAddress[]): string {
	if (live.length === 0) return "";
	return `- A link to what the company already has live, at one of the addresses below. ${SHUT_FROM_HERE} That says nothing about the work, so do not judge by it and do not try again. Read where the link leads, letter by letter. If it is one of these addresses or a page below one, it leads where it should: count it as seen, and begin your summary with "Not opened from here:" and the address. What is behind it is not part of what you try.
${listed(live)}
  Any other address that does not open is a fault like any other, also one that looks like these.
`;
}

export function liveLinksForMaker(live: readonly LiveAddress[]): string {
	return `## What is live and cannot be opened from here
These addresses show what the company has live. ${SHUT_FROM_HERE}
${listed(live)}
Check a link to one of them by its address, never by opening it, and never call one of them down because it does not open here. To see what is live, read its files instead. A link to any other address that does not open is a fault.`;
}

export const LIVE_LINK_IS_NO_FAULT =
	"Agents' machines cannot open the addresses at which the platform shows what the company has live: there the connection is refused also when all is well. So a link to one of the company's own live addresses that somebody here could not open is no reason to revise. Judge such a link by its address alone. A link to an address that is not the company's own and does not open is a fault.";

export function doubtAboutLiveLink(
	report: { readonly status: string; readonly summary?: string | null } | null | undefined,
	looksAt: boolean,
	live: readonly LiveAddress[],
): string | undefined {
	if (report?.status !== (looksAt ? "passed" : "failed")) return undefined;
	const said = report.summary?.toLowerCase() ?? "";
	const named = live.find(({ address }) => said.includes(new URL(address).host));
	if (!named) return undefined;
	const shut = `You name ${named.address}. Your machine cannot open it, because the platform keeps agents' machines off its own servers, so a refused connection there says nothing.`;
	return looksAt
		? `${shut} If that is all you saw, you have not seen the same: report \`failed\`. If you saw it in another way, report \`passed\` once more and say how.`
		: `${shut} If the link leads to that address and nothing else stopped you, report \`passed\` and begin your summary with "Not opened from here: ${named.address}". If something else stopped you, report \`failed\` once more and name that first.`;
}
