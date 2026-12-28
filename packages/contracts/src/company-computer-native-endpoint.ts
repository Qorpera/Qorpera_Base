import { isUuid } from "./wire-values.ts";

export function parseCompanyComputerNativeUrl(value: string): { url: string; companyComputerId: string } {
	const url = new URL(value);
	const match = /^\/office\/([^/]+)\/native$/.exec(url.pathname);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.href !== value ||
		!match ||
		!isUuid(match[1])
	)
		throw new Error("INVALID_OFFICE_NATIVE_URL");
	return { url: url.href, companyComputerId: match[1] };
}

export const COMPANY_COMPUTER_NATIVE_ROUTE_PLACEHOLDER = "{companyComputerId}";
const PLACEHOLDER_PROBE = "00000000-0000-4000-8000-000000000000";

export function parseCompanyComputerNativeRoute(value: string): {
	url: string;
	companyComputerId: string | null;
	urlFor(companyComputerId: string): string;
} {
	if (typeof value === "string" && value.includes(COMPANY_COMPUTER_NATIVE_ROUTE_PLACEHOLDER)) {
		const probe = value.split(COMPANY_COMPUTER_NATIVE_ROUTE_PLACEHOLDER);
		if (probe.length !== 2 || !probe[1].startsWith("/native") || !probe[0].endsWith("/office/"))
			throw new Error("INVALID_OFFICE_NATIVE_URL");
		parseCompanyComputerNativeUrl(probe.join(PLACEHOLDER_PROBE));
		return {
			url: value,
			companyComputerId: null,
			urlFor: (companyComputerId) => parseCompanyComputerNativeUrl(probe.join(companyComputerId)).url,
		};
	}
	const exact = parseCompanyComputerNativeUrl(value);
	return {
		...exact,
		urlFor: (companyComputerId) => {
			if (companyComputerId !== exact.companyComputerId) throw new Error("OFFICE_NATIVE_CONFIGURATION_DIFFERS");
			return exact.url;
		},
	};
}
