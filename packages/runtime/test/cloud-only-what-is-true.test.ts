import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CODING_MAKE_PICTURE_DESCRIPTION } from "../src/cloud-coding-picture-tool.ts";
import { claudeCodingBrief } from "../src/cloud-native-coding-runtime.ts";
import { cloudNativeStableInstructions, parseCloudNativeCompanyContext } from "../src/cloud-native-company-context.ts";
import { PLATFORM_SKILL_FILES, SURFACE_STARTER_SKILLS } from "../src/cloud-platform-skills.ts";
import { PLATFORM_UPDATES } from "../src/cloud-platform-updates.ts";
import { createStudioPictureTool, type StudioPictureToolOptions } from "../src/cloud-surface-picture-tool.ts";
import { buildSurfaceTurnBrief, SURFACE_ONLY_WHAT_IS_TRUE } from "../src/cloud-surface-turn-context.ts";
import { buildSurfaceCriticPrompt, type SurfaceVerificationInspection } from "../src/cloud-surface-verifier.ts";
import { nativeCompanyContextFixture } from "./fixtures/native-company-context-fixture.ts";

const website = {
	sessionId: randomUUID(),
	surfaceSlug: "website",
	surfaceTitle: "Webshop",
	sourceKind: "code_repo",
	surfaceArchetype: "live_build",
	surfaceKind: "website",
	briefMarkdown: "Forty cups a month.",
	repositoryKey: "surfaces/website",
	fullPrompt: "Build the shop. ".repeat(120),
} as const;

describe("pages customers see say only what is true", () => {
	it.each(["website", "web_app", "mobile_app", "desktop_app", "dashboard", "custom"] as const)(
		"tells a session that builds a %s, before what it is asked for",
		(surfaceKind) => {
			const brief = buildSurfaceTurnBrief({ ...website, surfaceKind });
			expect(brief.split(SURFACE_ONLY_WHAT_IS_TRUE)).toHaveLength(2);
			expect(brief.indexOf(SURFACE_ONLY_WHAT_IS_TRUE)).toBeLessThan(brief.indexOf("## Full Surface Request"));
			expect(claudeCodingBrief(brief)).toContain(SURFACE_ONLY_WHAT_IS_TRUE);
		},
	);

	it("names what is made up most, the gap and what a founder may ask for", () => {
		for (const part of ["reviews", "customers", "certifications", "prices", "delivery or return terms"])
			expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain(part);
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("never carry them over from a reference page");
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("A gap is not a fault");
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("also when the request asks for them");
	});

	it("leaves the wording to the session, and what others wrote on the page alone", () => {
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("write headlines, calls to action and descriptions with conviction");
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("Leave what already stood on the page before this session");
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("that you added or changed comes from");
	});

	it("leaves it out where sessions join earlier work, act on mail or follow a page skill of their own", () => {
		for (const other of [
			{ ...website, isInternalReconciliation: true },
			{ ...website, sourceKind: "native_ops", surfaceArchetype: "ops", repositoryKey: null } as const,
			{ ...website, sourceKind: "folder", repositoryKey: null, folderRoot: "surfaces/plan" } as const,
		])
			expect(buildSurfaceTurnBrief(other)).not.toContain("## Only What Is True");
		for (const skill of Object.values(SURFACE_STARTER_SKILLS))
			expect(PLATFORM_SKILL_FILES[skill], skill).toContain("Never invent");
	});

	it("lets the critic take an honest gap for good work and send back a claim without a source", () => {
		const inspection = {
			surfaceTitle: "Webshop",
			surfaceSlug: "website",
			surfaceSourceKind: "code_repo",
			title: "First page",
			changes: [],
			artifacts: [],
		} as unknown as SurfaceVerificationInspection;
		const claim = "neither the request nor the reply says where it comes from";
		expect(SURFACE_ONLY_WHAT_IS_TRUE).toContain("which file, source or message each price");
		expect(buildSurfaceCriticPrompt("Plan", { ...inspection, surfaceSourceKind: "folder" })).not.toContain(claim);
		for (const withTool of [false, true]) {
			const prompt = buildSurfaceCriticPrompt("Build the shop", inspection, withTool);
			expect(prompt).toContain("is honest work and not a placeholder");
			expect(prompt).toContain(claim);
			expect(prompt).toContain("Other marketing copy needs no source.");
		}
	});

	it("keeps a generated picture from passing for the company's own product", () => {
		const studio = createStudioPictureTool({} as StudioPictureToolOptions).description;
		for (const description of [CODING_MAKE_PICTURE_DESCRIPTION, studio])
			expect(description).toMatch(
				/Never pass a generated (?:image|picture) off as a photo of [^.]*the company's own product/,
			);
	});

	it("tells every agent that speaks for the company, and asks the Co-Founder to look at what is live", () => {
		const f = nativeCompanyContextFixture();
		const context = parseCloudNativeCompanyContext(f.context, f.binding);
		const instructions = cloudNativeStableInstructions(context, { head: "# Head" });
		const live = instructions.slice(instructions.indexOf("# Going live"));
		expect(live).toContain("What outsiders read is true");
		expect(live).toContain("When a member asks for reviews or customers that do not exist");
		expect(PLATFORM_UPDATES.find((update) => update.id === "only-what-is-true")?.text).toContain(
			"read every live website once as a customer would",
		);
	});
});
