// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { setLanguagePreference, untranslated } from "../src/ui/preferences.ts";
import { codingFailureReason, runFailureReason, runWaitingReason } from "../src/ui/run-failure.ts";

const REFUSED = "Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]";

afterEach(() => {
	setLanguagePreference("system");
});

describe("a run ChatGPT turned away for too many requests at once, in Danish", () => {
	it("says it waits, that it was turned away, and that the login is fine", () => {
		expect(setLanguagePreference("da")).toBe(true);
		expect(runFailureReason(REFUSED, "failed", false, { own: true }, true)).toBe(
			"ChatGPT afviste kørslen, fordi der kom for mange forespørgsler på én gang. Loginnet er i orden.",
		);
		expect(runWaitingReason(new Date(Date.now() + 90_000).toISOString(), {}, true)).toBe(
			"ChatGPT har travlt med for mange forespørgsler på én gang. Arbejdet venter et par minutter og prøver så igen af sig selv. Loginnet er i orden.",
		);
		expect(runFailureReason(REFUSED, "failed", false, {}, true, true)).toBe(
			"Din besked gik ikke igennem: ChatGPT fik for mange forespørgsler på én gang. Loginnet er i orden.",
		);
		expect(untranslated()).toEqual([]);
	});
});

describe("a run ChatGPT no longer accepts the login's sign-in for, in Danish", () => {
	it("asks the member whose login paid to sign in again, and says a waiting run tries again", () => {
		expect(setLanguagePreference("da")).toBe(true);
		expect(runFailureReason(REFUSED, "failed", false, { own: true }, false, true, true)).toBe(
			"ChatGPT godtager ikke længere loginnet, så arbejdet stoppede. Log ind igen under Indstillinger → AI-abonnementer.",
		);
		expect(runFailureReason(REFUSED, "failed", false, {}, false, false, true)).toBe(
			"ChatGPT godtager ikke længere det login, der betaler for kørslen, så arbejdet stoppede. Det medlem, der ejer loginnet, kan logge ind igen under Indstillinger → AI-abonnementer.",
		);
		expect(runWaitingReason(new Date(Date.now() + 90_000).toISOString(), {}, false, true)).toBe(
			"ChatGPT godtog ikke loginnet. Qorpera fornyer det, og arbejdet prøver igen af sig selv om et par minutter.",
		);
		expect(untranslated()).toEqual([]);
	});
});

describe("a run Claude paid for", () => {
	const until = () => new Date(Date.now() + 90_000).toISOString();
	const claude = (own: boolean) => ({ own, provider: "anthropic" as const });
	const ENGINE = "Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]";
	const errors = [
		undefined,
		ENGINE,
		REFUSED,
		"Execution provider connection was revoked",
		"Not signed in",
		"Native provider bridge request failed (422) [code=NATIVE_CREDENTIAL_DOWNLOAD]",
		"Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:TIMEOUT]",
		"Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:TRANSPORT_UNAVAILABLE]",
	];

	it.each(["en", "da"] as const)("names no other provider in any text, own or another member's, in %s", (language) => {
		expect(setLanguagePreference(language)).toBe(true);
		const texts: string[] = [];
		for (const own of [true, false]) {
			for (const error of errors)
				for (const [usage, rate, signIn] of [
					[false, false, false],
					[true, false, false],
					[false, true, false],
					[false, false, true],
				])
					for (const message of [true, false])
						for (const stopped of [{}, { outage: true }, { loginEnded: true }])
							texts.push(runFailureReason(error, "failed", usage, claude(own), rate, message, signIn, stopped));
			for (const [rate, signIn] of [
				[false, false],
				[true, false],
				[false, true],
			])
				texts.push(
					runWaitingReason(until(), claude(own), rate, signIn),
					runWaitingReason(until(), claude(own), rate, signIn, true),
				);
			for (const code of [
				"provider_outage",
				"NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED",
				"CODING_CLAUDE_SIGNED_OUT",
				"CODING_CLAUDE_RATE_LIMITED",
				"CODING_CLAUDE_BUSY",
				"CODING_CLAUDE_UNAVAILABLE",
				"CODING_CLAUDE_LOGIN_UNAVAILABLE",
			])
				texts.push(codingFailureReason("Stopped", { mine: own, claude: true }, code));
			texts.push(codingFailureReason("Stopped", { mine: own, claude: true, usageLimit: true }));
		}
		for (const text of new Set(texts)) expect(text).not.toMatch(/ChatGPT|OpenAI|Codex|Gemini|Google/);
		expect(untranslated()).toEqual([]);
	});

	it("says what the member can do, and tells anyone else who can", () => {
		setLanguagePreference("en");
		expect(runFailureReason(ENGINE, "failed", false, claude(true))).toBe(
			"Claude refused or could not answer this run's request. Check the login that pays for it in Settings → AI subscriptions, or choose another model for this conversation.",
		);
		expect(runFailureReason(ENGINE, "failed", false, claude(false), false, false, true)).toBe(
			"Claude no longer accepts the account that pays for this run, so the work stopped. The member whose account it is can look at it in Settings → AI subscriptions.",
		);
		expect(
			runFailureReason(undefined, "failed", false, claude(true), false, false, false, { loginEnded: true }),
		).toBe(
			"The Claude login that paid for this work is no longer signed in, so the work stopped. Sign in to Claude in Settings → AI subscriptions, or choose another model for this conversation.",
		);
	});

	it("says that a newer message went on without one that waited for a sign-in", () => {
		const passed = "A newer message went on without it [code=CLAUDE_SIGN_IN_PASSED_BY]";
		setLanguagePreference("en");
		expect(runFailureReason(passed, "failed", false, claude(true))).toBe(
			"This waited for a new Claude sign-in. A newer message went on without it.",
		);
		setLanguagePreference("da");
		expect(runFailureReason(passed, "failed", false, claude(false))).toBe(
			"Den ventede på, at der blev logget ind på Claude igen. En nyere besked fortsatte uden den.",
		);
	});

	it("says that a routine's run ended because another login pays now", () => {
		const changed =
			"Another login pays for this work now, so this run ended where it waited [code=ROUTINE_LOGIN_CHANGED]";
		for (const provider of ["openai", "anthropic"] as const) {
			setLanguagePreference("en");
			expect(runFailureReason(changed, "failed", false, { own: true, provider })).toBe(
				"This waited for the login that paid for it. Another login pays for this work now, so this run ended and the next one starts on the new login.",
			);
			setLanguagePreference("da");
			expect(runFailureReason(changed, "failed", false, { own: false, provider })).toBe(
				"Den ventede på det login, der betalte for den. Et andet login betaler nu for arbejdet, så denne kørsel sluttede, og den næste starter på det nye login.",
			);
		}
	});

	it("leaves ChatGPT and Gemini runs in the words they had", () => {
		setLanguagePreference("en");
		for (const own of [true, false])
			for (const provider of ["openai", "google"] as const)
				for (const error of [REFUSED, "Execution provider connection was revoked", "x [code=GEMINI_API:OUTAGE]"])
					for (const [rate, signIn] of [
						[false, false],
						[true, false],
						[false, true],
					]) {
						expect(runFailureReason(error, "failed", false, { own, provider }, rate, true, signIn)).toBe(
							runFailureReason(error, "failed", false, { own }, rate, true, signIn),
						);
						expect(runWaitingReason(until(), { own, provider }, rate, signIn)).toBe(
							runWaitingReason(until(), { own }, rate, signIn),
						);
					}
		expect(runWaitingReason(until(), { own: true, provider: "openai" }, true)).toContain("ChatGPT is busy");
	});
});

describe("Claude Code coding session failures, in Danish", () => {
	it("translates runtime-emitted Claude coding failure messages cleanly", () => {
		expect(setLanguagePreference("da")).toBe(true);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_SIGNED_OUT")).toBe(
			"Claude godtager ikke længere det login, der betaler for sessionen. Log ind igen under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: false }, "CODING_CLAUDE_SIGNED_OUT")).toBe(
			"Claude godtager ikke længere den konto, der betaler for sessionen. Det medlem, der ejer kontoen, kan se på den under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter det.",
		);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_RATE_LIMITED")).toBe(
			"Claude-kontoen, der betaler for sessionen, har nået sin forbrugsgrænse. Arbejdsområdet er gemt; prøv en opfølgning, når grænsen er nulstillet.",
		);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_LOGIN_UNAVAILABLE")).toBe(
			"Sessionen kunne ikke hente det login, der betaler for den. Tjek loginnet under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: false }, "CODING_CLAUDE_LOGIN_UNAVAILABLE")).toBe(
			"Sessionen kunne ikke hente det login, der betaler for den. Det medlem, der ejer loginnet, kan tjekke det under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_NOT_OPEN")).toBe(
			"Claude er ikke slået til for din konto i denne virksomhed. Bed en ejer eller administrator om at slå det til, eller vælg en anden standardmodel under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: false }, "CODING_CLAUDE_NOT_OPEN")).toBe(
			"Claude er ikke slået til for sessionens ejer i denne virksomhed. En ejer eller administrator kan slå det til, eller de kan vælge en anden standardmodel under Indstillinger → AI-abonnementer. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_OUTPUT_LIMIT")).toBe(
			"Sessionens output blev for stort til én tur. Arbejdsområdet er gemt; en opfølgning fortsætter den.",
		);
		expect(codingFailureReason("Stopped", { mine: true }, "CODING_CLAUDE_DECLINED")).toBe(
			"Claudes sikkerhedsregler stoppede denne opgave. Filerne er gemt. Formulér opgaven anderledes, eller vælg en anden model.",
		);
		expect(
			runFailureReason(
				"Coding session ended before calling coding_finish. [code=CODING_TURN_ENDED_WITHOUT_SUBMISSION]",
				"failed",
			),
		).toBe("Kodningssessionen sluttede uden at gøre sit arbejde færdigt. Fejlen ligger hos Qorpera.");
		expect(untranslated()).toEqual([]);
	});
});

describe("a Claude run an organisation's settings or a key's reach stopped, in Danish", () => {
	it("translates every sentence, for the one who pays and for others", () => {
		expect(setLanguagePreference("da")).toBe(true);
		const said = ["CLAUDE_ORGANISATION_SETTINGS", "CLAUDE_KEY_NO_ACCESS", "CLAUDE_MODEL_NOT_ALLOWED"].flatMap(
			(code) =>
				[true, false].map((mine) => {
					const run = runFailureReason(
						`Native provider bridge request failed (422) [code=${code}]`,
						"failed",
						false,
						{
							own: mine,
							provider: "anthropic",
						},
					);
					expect(codingFailureReason("Stopped", { mine }, `CODING_${code}`)).toBe(run);
					return run;
				}),
		);
		expect(said[0]).toContain("Anthropic-organisation tillader ikke, at Claude arbejder her");
		expect(said[2]).toBe("Nøglen kan ikke bruge denne model. Vælg en anden model eller en nøgle, der kan.");
		expect(said[4]).toContain("Din Claude-organisation tillader ikke denne model.");
		expect(new Set(said).size).toBe(6);
		expect(untranslated()).toEqual([]);
	});

	it("says where the work of a company in threads goes on", () => {
		setLanguagePreference("en");
		expect(codingFailureReason("company-works-in-threads")).toBe(
			"This company works in threads now, so this session does not go on. Tell the thread the work belongs to. What was made here is kept.",
		);
		setLanguagePreference("da");
		expect(codingFailureReason("company-works-in-threads")).toMatch(/^Virksomheden arbejder i tråde nu/);
	});
});
