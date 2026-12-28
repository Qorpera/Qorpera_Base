import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { type CloudCodexSubagentChannel, runCloudCodexToolSession } from "../src/cloud-codex-tool-session.ts";
import { type CloudNativeTool, CloudNativeToolBoundary } from "../src/cloud-native-tool-boundary.ts";
import { CloudSubagentManager, createCloudSubagentExecutor } from "../src/cloud-subagent-runner.ts";
import { createCloudSubagentTools } from "../src/cloud-subagent-tools.ts";

const binarySha256 = createHash("sha256")
	.update(await readFile(process.execPath))
	.digest("hex");
const fixture = fileURLToPath(new URL("./fixtures/codex-boundary-rpc-fixture.cjs", import.meta.url));

async function delegation(mode: string) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-subagent-"));
	const evidence = join(root, "events");
	const run = { companyId: randomUUID(), runId: randomUUID(), signal: new AbortController().signal };
	const codex: CloudCodexSubagentChannel = {};
	const views: string[] = [];
	const calls: string[] = [];
	const assertActive = vi.fn(async () => undefined);
	const read: CloudNativeTool = {
		name: "company_list",
		description: "List entries",
		source: "runtime",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		parseArguments: () => ({}),
		async execute(_value, context) {
			calls.push(context.callId);
			return { kind: "text", value: "Only this child read this result" };
		},
	};
	const finish = vi.fn<CloudNativeTool["execute"]>(async () => ({ kind: "text", value: "finish" }));
	const manager = new CloudSubagentManager({
		signal: run.signal,
		executor: createCloudSubagentExecutor({
			...run,
			codex,
			assertActive,
			toolsForSubagent: (input) => [
				read,
				...(input.manager ? createCloudSubagentTools(input.manager, { allowEditor: false }) : []),
			],
		}),
	});
	const boundary = new CloudNativeToolBoundary({
		...run,
		assertActive,
		tools: [
			{ ...read, name: "coding_finish", execute: finish },
			...createCloudSubagentTools(manager, { allowEditor: false }),
		],
	});
	try {
		const result = await runCloudCodexToolSession({
			command: [process.execPath, fixture, mode, evidence],
			binarySha256,
			boundary,
			model: "fixture-model",
			reasoningEffort: "medium",
			prompt: "Delegate",
			subagents: codex,
			signal: run.signal,
			timeoutMs: 12000,
			recordContextView: async (frame, outputs) => {
				for (const { callId } of outputs) {
					views.push(`${frame.threadId}/${callId}`);
					if (mode === "subagent-cancel" && callId === "child_1:coding_finish")
						manager.cancel(manager.status()[0].subagentId);
				}
			},
		});
		expect(codex.execute).toBeUndefined();
		expect(finish).not.toHaveBeenCalled();
		const data = JSON.parse(await readFile(evidence, "utf8"));
		const parent = JSON.parse(data.parent.outputs[0].output);
		expect(parent.status).toBe("ok");
		expect(parent.content.truncated).toBe(false);
		return {
			result,
			data,
			views,
			calls,
			reports: JSON.parse(parent.content.text).subagents,
			telemetry: manager.telemetry,
		};
	} finally {
		boundary.close();
		manager.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

describe.skipIf(process.platform === "win32")("Codex subagent threads", () => {
	it("executes two levels of delegated tools under the right context fence and isolates parent-only controls", async () => {
		const { data, reports, telemetry, views, calls, result } = await delegation("subagent-nested");
		expect(reports).toMatchObject([
			{ status: "succeeded", summary: "Report from child_1" },
			{ status: "succeeded", summary: "Report from child_2" },
		]);
		expect(result.providerSessionId).toBe("thread_fixture");
		expect(telemetry).toEqual({ subagentCalls: 3, maxSubagentDepth: 2 });
		expect(calls.sort()).toEqual(["child_1:company_list", "child_3:company_list"]);
		expect(views.sort()).toEqual([
			"child_1/child_1:coding_finish",
			"child_1/child_1:company_list",
			"child_2/child_2:subagent_spawn",
			"child_3/child_3:company_list",
			"thread_fixture/delegation",
		]);
		expect(data.threads).toHaveLength(3);
		for (const thread of data.threads) {
			expect(thread).toMatchObject({
				model: "fixture-model",
				runtimeWorkspaceRoots: [],
				environments: [],
				sandbox: "read-only",
				ephemeral: true,
				config: { "features.shell_tool": false, "features.unified_exec": false, web_search: "disabled" },
			});
			expect(JSON.stringify(thread.dynamicTools)).not.toContain("coding_finish");
		}
		expect(data.threads[2].dynamicTools[0].tools.map((tool: { name: string }) => tool.name)).toEqual([
			"company_list",
			"report_work",
		]);
		for (const turn of data.turns)
			expect(turn).toMatchObject({
				effort: "medium",
				environments: [],
				runtimeWorkspaceRoots: [],
				sandboxPolicy: { type: "readOnly", networkAccess: false },
			});
		expect(data.denied.status).toBe("denied");
		expect(data.stopped.sort()).toEqual(["child_1", "child_2", "child_3"]);
	}, 20000);

	it("cancels a child with a pending model request without breaking its sibling or parent", async () => {
		const { reports, data } = await delegation("subagent-cancel");
		expect(reports).toMatchObject([{ status: "cancelled" }, { status: "succeeded" }]);
		expect(data.stopped).toContain("child_1");
		expect(data.lateRefused).toBe(-32601);
		const cancelled = data.releases.find((frame: { threadId: string }) => frame.threadId === "child_1");
		expect(JSON.parse(cancelled.outputs[0].output)).toEqual({ available: false });
	}, 20000);

	it("fails a child that ends without a report", async () => {
		const { reports } = await delegation("subagent-missing");
		expect(reports).toMatchObject([{ status: "failed", error: "SUBAGENT_NO_REPORT" }]);
	}, 20000);

	it("fails closed when the provider mixes parent and child tool receipts", async () => {
		await expect(delegation("subagent-mixed")).rejects.toThrow(/Native result boundary unavailable/);
	}, 20000);
});
