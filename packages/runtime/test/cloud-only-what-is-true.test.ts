import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CODING_MAKE_PICTURE_DESCRIPTION } from "../src/cloud-coding-picture-tool.ts";
import { CLAUDE_CODING_SYSTEM_NOTE, CLAUDE_SURFACE_CODING_SYSTEM_NOTE } from "../src/cloud-native-coding-runtime.ts";
import {
	COMPANY_CLAIMS,
	cloudNativeStableInstructions,
	parseCloudNativeCompanyContext,
} from "../src/cloud-native-company-context.ts";
import { createStudioPictureTool, type StudioPictureToolOptions } from "../src/cloud-surface-picture-tool.ts";
import { buildSurfaceTurnBrief, SURFACE_STAGED_CODING_INSTRUCTIONS } from "../src/cloud-surface-turn-context.ts";
import { buildSurfaceCriticPrompt, type SurfaceVerificationInspection } from "../src/cloud-surface-verifier.ts";
import { nativeCompanyContextFixture } from "./fixtures/native-company-context-fixture.ts";

describe("pages customers see make up no claims about the company", () => {
	it("tells every session that may build a page once, right after how to use a reference page", () => {
		for (const text of [
			CLAUDE_CODING_SYSTEM_NOTE,
			CLAUDE_SURFACE_CODING_SYSTEM_NOTE,
			SURFACE_STAGED_CODING_INSTRUCTIONS,
		]) {
			expect(text.split(COMPANY_CLAIMS)).toHaveLength(2);
			expect(text.slice(0, text.indexOf(COMPANY_CLAIMS))).toContain("reference website URL");
		}
		expect(
			buildSurfaceTurnBrief({
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sourceKind: "code_repo",
				briefMarkdown: null,
			}),
		).not.toContain(COMPANY_CLAIMS);
	});

	it("tells every agent that speaks for the company", () => {
		const f = nativeCompanyContextFixture();
		const instructions = cloudNativeStableInstructions(parseCloudNativeCompanyContext(f.context, f.binding), {
			head: "# Head",
		});
		expect(instructions.slice(instructions.indexOf("# Going live"))).toContain(COMPANY_CLAIMS);
	});

	it("leaves prices, sample data and what founders wrote alone", () => {
		expect(COMPANY_CLAIMS).toContain("Where no price or term is set, propose one");
		expect(COMPANY_CLAIMS).toContain("Sample data marked as sample data is fine");
		expect(COMPANY_CLAIMS).toContain("the page as it was says counts as given");
	});

	it("lets the critic take a section left out for honest work", () => {
		const inspection = { changes: [], artifacts: [] } as unknown as SurfaceVerificationInspection;
		expect(buildSurfaceCriticPrompt("Build the shop", inspection)).toContain("is honest work, not missing work");
	});

	it("keeps a generated picture from passing for the company's own product", () => {
		const studio = createStudioPictureTool({} as StudioPictureToolOptions).description;
		for (const description of [CODING_MAKE_PICTURE_DESCRIPTION, studio])
			expect(description).toMatch(
				/Never pass a generated (?:image|picture) off as a photo of [^.]*the company's own product/,
			);
	});
});
