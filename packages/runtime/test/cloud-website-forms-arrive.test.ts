import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CLOUD_LIST_HOOKS_TOOL_DESCRIPTION, CLOUD_MANAGE_HOOK_TOOL_DESCRIPTION } from "../src/cloud-event-tools.ts";
import { claudeCodingBrief } from "../src/cloud-native-coding-runtime.ts";
import { PLATFORM_UPDATES } from "../src/cloud-platform-updates.ts";
import { buildSurfaceTurnBrief, parseCompanyMailboxes } from "../src/cloud-surface-turn-context.ts";

const hook = (name: string, email: string | undefined, more = {}) => ({
	schema: "qorpera.event-hook/v1",
	id: randomUUID(),
	name,
	proof: "mail",
	status: "active",
	...(email ? { email } : {}),
	...more,
});
const list = (...hooks: unknown[]) => ({ schema: "qorpera.agent-event-hooks/v1", runId: randomUUID(), hooks });
const OWN = hook("mail-hej-holm", "hej.holm@mail.example.test");
const GOOGLE = hook("mail-google-0123456789ab", "mette@holms.example");

const website = {
	sessionId: randomUUID(),
	surfaceSlug: "website",
	surfaceTitle: "Webshop",
	sourceKind: "code_repo",
	surfaceArchetype: "live_build",
	surfaceKind: "website",
	briefMarkdown: null,
	repositoryKey: "surfaces/website",
	fullPrompt: "Build the shop with a contact form.",
} as const;
const brief = (raw: unknown, more = {}) =>
	buildSurfaceTurnBrief({
		...website,
		companyInterfaces: { interfaces: [], mailboxes: parseCompanyMailboxes(raw) },
		...more,
	});

describe("what a visitor writes on a company's website reaches the company", () => {
	it("tells mailboxes that take forms from those that only get email", () => {
		expect(
			parseCompanyMailboxes(
				list(
					OWN,
					GOOGLE,
					hook("mail-old", "old.holm@mail.example.test", { status: "paused" }),
					hook("alerts", undefined, { proof: "address" }),
					hook("mail-odd", "a`b@mail.example.test"),
				),
			),
		).toEqual({ takesForms: ["hej.holm@mail.example.test"], emailOnly: ["mette@holms.example"] });
		for (const unread of [null, {}, { schema: "qorpera.agent-event-hooks/v1" }, list().hooks])
			expect(parseCompanyMailboxes(unread)).toBeNull();
	});

	it("gives a website or app session the address, before what it is asked for", () => {
		for (const surfaceKind of ["website", "web_app", "mobile_app"]) {
			const text = brief(list(OWN, GOOGLE), { surfaceKind });
			expect(text.split("## When A Visitor Writes")).toHaveLength(2);
			expect(text).toContain("/functions/v1/event-intake/letter/hej.holm%40mail.example.test`");
			expect(text).toContain("show `hej.holm@mail.example.test` as a mailto link");
			expect(text).not.toContain("mette@holms.example");
			expect(claudeCodingBrief(text)).toContain("event-intake/letter/hej.holm%40");
		}
	});

	it("asks for no form where nothing would arrive", () => {
		const none = brief(list());
		expect(none).toContain("leave the form out");
		expect(none).toContain("can add a mailbox in Inbox");
		const google = brief(list(GOOGLE));
		expect(google).toContain("show it as a mailto link instead of a form");
		expect(google).toContain("mette@holms.example");
		expect(brief(null)).toContain("could not be read now");
		for (const text of [none, google, brief(null)]) {
			expect(text).toContain("sends nothing loses a customer");
			expect(text).not.toContain("event-intake");
		}
	});

	it("leaves it out where no visitor writes", () => {
		for (const more of [
			{ surfaceKind: "dashboard" },
			{ isInternalReconciliation: true },
			{ sourceKind: "folder", repositoryKey: null, folderRoot: "surfaces/plan" },
		])
			expect(brief(list(OWN), more)).not.toContain("## When A Visitor Writes");
	});

	it("no longer sends agents to a hook for the company's own form", () => {
		expect(CLOUD_LIST_HOOKS_TOOL_DESCRIPTION).not.toContain("website form");
		expect(CLOUD_MANAGE_HOOK_TOOL_DESCRIPTION).toContain("Never open one for a form on the company's own website");
		expect(PLATFORM_UPDATES.find((update) => update.id === "website-forms-arrive")?.text).toContain(
			"Look once at every website that is live",
		);
	});
});
