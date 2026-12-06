export type CompanyComputerSiteStopReason = "captcha" | "human_check" | "unusual_activity" | "blocked";

export const COMPANY_COMPUTER_SITE_STOP_CODES: Readonly<Record<CompanyComputerSiteStopReason, string>> = {
	captcha: "SITE_STOP_CAPTCHA",
	human_check: "SITE_STOP_HUMAN_CHECK",
	unusual_activity: "SITE_STOP_UNUSUAL_ACTIVITY",
	blocked: "SITE_STOP_BLOCKED",
};

export const COMPANY_COMPUTER_SITE_STOP_MESSAGE =
	"This website asks for a person (a CAPTCHA, a human check, an unusual activity warning or a block). Stop here and never retry: mark the account needs_person with company_account and tell a member what a person must do.";

const CHECK_FRAMES: ReadonlyArray<{ host: string; path?: string; reason: CompanyComputerSiteStopReason }> = [
	{ host: "challenges.cloudflare.com", reason: "human_check" },
	{ host: "www.google.com", path: "/recaptcha/", reason: "captcha" },
	{ host: "recaptcha.net", path: "/recaptcha/", reason: "captcha" },
	{ host: "www.recaptcha.net", path: "/recaptcha/", reason: "captcha" },
	{ host: "hcaptcha.com", reason: "captcha" },
	{ host: "arkoselabs.com", reason: "captcha" },
	{ host: "funcaptcha.com", reason: "captcha" },
	{ host: "octocaptcha.com", reason: "captcha" },
	{ host: "captcha-delivery.com", reason: "captcha" },
	{ host: "perimeterx.net", reason: "human_check" },
	{ host: "px-cdn.net", reason: "human_check" },
	{ host: "awswaf.com", reason: "captcha" },
];

const CHECK_TITLES: ReadonlyMap<string, CompanyComputerSiteStopReason> = new Map([
	["just a moment...", "human_check"],
	["attention required! | cloudflare", "blocked"],
	["pardon our interruption", "human_check"],
	["access to this page has been denied", "human_check"],
	["robot check", "captcha"],
]);

const CHECK_WORDS: ReadonlyArray<{ words: RegExp; reason: CompanyComputerSiteStopReason }> = [
	{
		words: /\bcaptcha\b|not a robot|enter the characters you see below/,
		reason: "captcha",
	},
	{
		words: /verify (that )?you are (a )?human|verifying you are human|confirm (that )?you(?:'re| are) (a )?human|are you a robot|checking your browser|checking if the site connection is secure|complete the security check|press (&|and) hold|human verification/,
		reason: "human_check",
	},
	{
		words: /unusual (activity|traffic)|suspicious activity|automated (queries|traffic)|we('ve| have) detected (unusual|suspicious)/,
		reason: "unusual_activity",
	},
	{
		words: /you (have been|are) blocked|request (was |is )?blocked|pardon our interruption/,
		reason: "blocked",
	},
];

export const COMPANY_COMPUTER_SITE_SAMPLE = 4000;
const SHORT_PAGE = 3000;

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

const plain = (text: string) => text.replace(/[‘’ʼ]/g, "'").replace(/…/g, "...").toLowerCase();

function hostOf(address: string): string | undefined {
	try {
		const url = new URL(address);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.hostname.toLowerCase().replace(/\.+$/, "")
			: undefined;
	} catch {
		return undefined;
	}
}

export function companyComputerCheckFrame(frame: {
	url: string;
	visible?: boolean;
}): CompanyComputerSiteStopReason | undefined {
	if (frame.visible === false) return undefined;
	const host = hostOf(frame.url);
	if (!host) return undefined;
	const url = new URL(frame.url);
	// WHY: reCAPTCHA v3 and invisible v2 badges appear on ordinary pages; only visible challenges block automation.
	if (url.searchParams.get("size") === "invisible") return undefined;
	return CHECK_FRAMES.find((check) => under(host, check.host) && (!check.path || url.pathname.startsWith(check.path)))
		?.reason;
}

export function companyComputerSiteStop(page: {
	title: string;
	text: string;
	length: number;
}): CompanyComputerSiteStopReason | undefined {
	const title = plain(page.title).trim();
	const exact = CHECK_TITLES.get(title);
	if (exact) return exact;
	if (page.length > SHORT_PAGE) return undefined;
	if (title === "access denied") return "blocked";
	const text = plain(page.text.slice(0, COMPANY_COMPUTER_SITE_SAMPLE));
	return CHECK_WORDS.find((check) => check.words.test(title) || check.words.test(text))?.reason;
}

export class CompanyComputerSiteStops {
	readonly #stopped = new Map<string, CompanyComputerSiteStopReason>();

	static site(address: string): string | undefined {
		const host = hostOf(address);
		return host?.replace(/^www\./, "");
	}

	add(address: string, reason: CompanyComputerSiteStopReason): void {
		const site = CompanyComputerSiteStops.site(address);
		if (site) this.#stopped.set(site, reason);
	}

	stoppedAt(address: string): CompanyComputerSiteStopReason | undefined {
		const site = CompanyComputerSiteStops.site(address);
		if (!site) return undefined;
		for (const [stopped, reason] of this.#stopped) if (under(site, stopped) || under(stopped, site)) return reason;
		return undefined;
	}
}
