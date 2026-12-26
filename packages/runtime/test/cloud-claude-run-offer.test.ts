import { describe, expect, it } from "vitest";
import { cloudActionReviewMandate } from "../src/cloud-action-review.ts";
import { CLAUDE_RUN_WORDS, claudeRunTools } from "../src/cloud-claude-run-offer.ts";
import {
	CLOUD_COMPANY_RUNTIME_INSTRUCTIONS,
	compileCloudNativeCompanyInstructions,
	parseCloudNativeCompanyContext,
} from "../src/cloud-native-company-context.ts";
import { catalogs } from "./fixtures/cloud-tool-catalogs-fixture.ts";
import { nativeCompanyContextFixture } from "./fixtures/native-company-context-fixture.ts";

describe("what a run on a Claude login is offered and told", () => {
	it("replaces only words the shared texts still hold", async () => {
		const f = nativeCompanyContextFixture();
		const { staff } = await catalogs();
		const every = new Set(staff.map((tool) => tool.name));
		const sessionless = new Set(claudeRunTools(staff).map((tool) => tool.name));
		const shared = [CLOUD_COMPANY_RUNTIME_INSTRUCTIONS, ...staff.map((tool) => tool.description)];
		for (const agentKind of ["cofounder", "employee"] as const) {
			const context = parseCloudNativeCompanyContext({ ...f.context, agentKind }, f.binding);
			for (const surfaceFirst of [true, false]) {
				shared.push(cloudActionReviewMandate(context, null, null, { surfaceFirst }));
				for (const tools of [every, sessionless, new Set(["manage_worker"])])
					shared.push(compileCloudNativeCompanyInstructions(context, null, { head: "", tools, surfaceFirst }));
			}
		}
		const text = shared.join("\n");
		for (const [words] of CLAUDE_RUN_WORDS) expect(text.includes(words), words).toBe(true);
	});

	it("leaves out every tool that starts, steers or schedules an Interface session", async () => {
		const { staff } = await catalogs();
		const offered = new Set(claudeRunTools(staff).map((tool) => tool.name));
		expect(staff.map((tool) => tool.name).filter((name) => !offered.has(name))).toEqual([
			"start_surface_session",
			"steer_surface_session",
			"manage_surface_automation",
			"manage_mission",
			"spawn_cross_surface_session",
		]);
	});
});
