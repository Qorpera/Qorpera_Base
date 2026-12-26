import { describe, expect, it } from "vitest";
import { cloudActionReviewMandate } from "../src/cloud-action-review.ts";
import {
	CLAUDE_RUN_WORDS,
	claudeRunInstructions,
	claudeRunTools,
	claudeRunToolsOnDemand,
} from "../src/cloud-claude-run-offer.ts";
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
		const shared = [
			CLOUD_COMPANY_RUNTIME_INSTRUCTIONS,
			...cloudToolsOnDemand(staff, "cofounder").tools.map((tool) => tool.description),
		];
		for (const agentKind of ["cofounder", "employee"] as const) {
			const context = parseCloudNativeCompanyContext({ ...f.context, agentKind }, f.binding);
			for (const surfaceFirst of [true, false]) {
				shared.push(cloudActionReviewMandate(context, null, null, { surfaceFirst }));
				for (const tools of [every, new Set(["manage_worker"])])
					shared.push(compileCloudNativeCompanyInstructions(context, null, { head: "", tools, surfaceFirst }));
			}
		}
		const text = shared.join("\n");
		for (const [words] of CLAUDE_RUN_WORDS) expect(text.includes(words), words).toBe(true);
	});

	it("offers all of manage_routine but the triggers a Claude login never pays for", async () => {
		const { staff } = await catalogs();
		const { tools } = claudeRunToolsOnDemand(staff, "cofounder");
		const shared = staff.find((tool) => tool.name === "manage_routine");
		const routine = tools.find((tool) => tool.name === "manage_routine");
		expect(routine?.inputSchema).toEqual(shared?.inputSchema);
		for (const kept of ["- upsert:", "- pause and resume:", "- conclude:", "- when_done:", "- every (minutes)"])
			expect(routine?.description).toContain(kept);
		expect(routine?.description).not.toMatch(/hookId|wakes you once with what changed|checks_failed|crash-loops/);
		expect(routine?.description).toContain("never on a Claude login, so not from this run");
		const upsert = {
			action: "upsert",
			operationKey: "r-1",
			routineKey: "weekly",
			title: "Weekly report",
			intent: "Write the report.",
		};
		expect(routine?.parseArguments({ ...upsert, trigger: { kind: "every", minutes: 60 } })).toMatchObject({
			action: "upsert",
		});
		const listening = { ...upsert, trigger: { kind: "file_change", path: "sales", timeZone: "UTC" } };
		expect(shared?.parseArguments(listening)).toMatchObject({ trigger: { kind: "listener" } });
		expect(() => routine?.parseArguments(listening)).toThrow("needs another AI login");
		expect(tools.find((tool) => tool.name === "list_hooks")?.description).not.toContain("trigger kind event");
	});

	it("says no more that routines or Scheduled Agents are closed", () => {
		const told = claudeRunInstructions(() => true).concat(
			claudeRunInstructions((tool) => tool !== "verify_surface_session"),
		);
		const text = told.join("\n");
		expect(text).toContain("# This run is on Claude");
		expect(text).toContain("A routine you save here is paid by that login too");
		expect(text).toContain("once a todo or human task is done (when_done)");
		expect(text).not.toMatch(/conversation is on Claude|cannot be saved|company-wide/);
	});

	it("offers every tool the Co-Founder has, the Interface session tools too", async () => {
		const { staff } = await catalogs();
		expect(claudeRunTools(staff).map((tool) => tool.name)).toEqual(staff.map((tool) => tool.name));
	});
});
