import { describe, expect, it } from "vitest";
import { cloudActionReviewMandate } from "../src/cloud-action-review.ts";
import { CLAUDE_RUN_WORDS, claudeRunTools, claudeRunToolsOnDemand } from "../src/cloud-claude-run-offer.ts";
import {
	CLOUD_COMPANY_RUNTIME_INSTRUCTIONS,
	compileCloudNativeCompanyInstructions,
	parseCloudNativeCompanyContext,
} from "../src/cloud-native-company-context.ts";
import { cloudToolsOnDemand } from "../src/cloud-native-tools-on-demand.ts";
import { catalogs } from "./fixtures/cloud-tool-catalogs-fixture.ts";
import { nativeCompanyContextFixture } from "./fixtures/native-company-context-fixture.ts";

describe("what a run on a Claude login is offered and told", () => {
	it("replaces only words the shared texts still hold", async () => {
		const f = nativeCompanyContextFixture();
		const { staff } = await catalogs();
		const every = new Set(staff.map((tool) => tool.name));
		const sessionless = new Set(claudeRunTools(staff).map((tool) => tool.name));
		const shared = [
			CLOUD_COMPANY_RUNTIME_INSTRUCTIONS,
			...cloudToolsOnDemand(staff, "cofounder").tools.map((tool) => tool.description),
		];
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

	it("lists and removes routines, and says that none can be saved, changed or moved", async () => {
		const { staff } = await catalogs();
		const { tools } = claudeRunToolsOnDemand(staff, "cofounder");
		const routine = tools.find((tool) => tool.name === "manage_routine");
		expect(routine?.description).toContain(
			"A routine cannot be saved, changed or moved from a conversation on Claude yet",
		);
		expect(routine?.description).not.toMatch(/upsert|pause and resume|conclude|trigger/);
		expect(Object.keys(routine?.inputSchema.properties ?? {})).toEqual([
			"action",
			"operationKey",
			"routineKey",
			"cursor",
		]);
		expect(routine?.parseArguments({ action: "list" })).toEqual({ action: "list" });
		expect(routine?.parseArguments({ action: "remove", operationKey: "r-1", routineKey: "weekly" })).toMatchObject({
			action: "remove",
			routineKey: "weekly",
		});
		for (const action of ["upsert", "pause", "resume", "conclude"])
			expect(() => routine?.parseArguments({ action, operationKey: "r-2", routineKey: "weekly" })).toThrow(
				"cannot be saved, changed or moved",
			);
		expect(tools.find((tool) => tool.name === "more_tools")?.description).toContain(
			"- manage_routine: list or remove your routines (action,operationKey?,routineKey?,cursor?)",
		);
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
