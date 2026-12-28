import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import { CloudControlRpcRefused } from "../src/cloud-control-errors.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
} from "../src/cloud-native-tool-boundary.ts";
import { CLOUD_DIRECT_TOOLS } from "../src/cloud-native-tools-on-demand.ts";
import {
	createConfigureSurfaceRuntimeTool,
	createControlPlaneSurfaceToolsPort,
	type SurfaceToolsRpcClient,
} from "../src/cloud-surface-tools.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const SURFACE_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const SITE_ID = "44444444-4444-4444-8444-444444444444";
const LEASE_TOKEN = "55555555-5555-4555-8555-555555555555";
const GRANT_ID = "66666666-6666-4666-8666-666666666666";
const SECRET_ID = "77777777-7777-4777-8777-777777777777";

function makeToolContext(): CloudToolContext {
	return {
		companyId: COMPANY_ID,
		runId: "88888888-8888-4888-8888-888888888888",
		callId: "call-1",
		argumentSha256: "a".repeat(64),
		signal: new AbortController().signal,
	};
}

function sampleRpcResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schema: "qorpera.surface-app-runtime-config/v1",
		surfaceId: SURFACE_ID,
		surfaceSlug: "server-analytics",
		profileId: COMPANY_ID,
		siteId: SITE_ID,
		slug: "stifteren-server-analytics",
		deploymentKind: "server",
		runtimeEnvConfig: { REFRESH_MS: "10000" },
		linkedDatabaseName: null,
		grants: [
			{
				grantId: GRANT_ID,
				secretId: SECRET_ID,
				siteId: SITE_ID,
				name: "OPS_GATEWAY_URL",
				scope: "runtime",
				targetEnv: "prod",
				version: 1,
				issuedByAgent: true,
				createdAt: "2026-12-03T11:00:00Z",
			},
		],
		availableSecrets: [
			{
				secretId: SECRET_ID,
				name: "OPS_GATEWAY_URL",
				purpose: "Operations gateway URL",
				version: 1,
			},
		],
		changed: true,
		grantedSecrets: ["OPS_GATEWAY_URL"],
		revokedSecrets: [],
		redeployQueued: true,
		previewsRefreshed: 1,
		...overrides,
	};
}

describe("configure_surface_runtime", () => {
	it("inspects and configures hosted app runtime secrets in company mode", async () => {
		const call = vi.fn(async () => sampleRpcResponse());
		const rpc: SurfaceToolsRpcClient = { call };
		const port = createControlPlaneSurfaceToolsPort(rpc);
		const tool = createConfigureSurfaceRuntimeTool({
			port: { configureSurfaceRuntime: port.configureSurfaceRuntime! },
		});

		expect(tool.source).toBe("runtime");
		const parallelRead = tool.parallelRead;
		if (typeof parallelRead !== "function") throw new Error("expected parallelRead");
		expect(parallelRead({ action: "inspect", surfaceSlug: "server-analytics" })).toBe(true);
		expect(parallelRead({ action: "configure", surfaceSlug: "server-analytics" })).toBe(false);

		const parsedInspect = tool.parseArguments({ action: "inspect", surfaceSlug: "server-analytics" });
		const inspectOut = await tool.execute(parsedInspect, makeToolContext());
		expect(inspectOut.kind).toBe("text");
		expect(call).toHaveBeenLastCalledWith(
			"qorpera_native_surface_configure_runtime",
			expect.objectContaining({
				p_profile_id: COMPANY_ID,
				p_surface_id: null,
				p_surface_slug: "server-analytics",
				p_session_id: null,
				p_lease_token: null,
				p_action: "inspect",
			}),
			expect.any(AbortSignal),
		);

		const parsedConfigure = tool.parseArguments({
			action: "configure",
			surfaceId: SURFACE_ID,
			grantSecrets: ["ops_gateway_url", "OPS_GATEWAY_URL"],
			runtimeEnvConfig: { REFRESH_MS: "10000", OLD_FLAG: null },
			linkedDatabaseName: "ops_metrics",
		});
		const configureOut = await tool.execute(parsedConfigure, makeToolContext());
		if (configureOut.kind !== "text") throw new Error("expected text output");
		expect(JSON.parse(configureOut.value)).toMatchObject({
			schema: "qorpera.surface-app-runtime-config/v1",
			surfaceId: SURFACE_ID,
			redeployQueued: true,
			previewsRefreshed: 1,
		});
		expect(call).toHaveBeenLastCalledWith(
			"qorpera_native_surface_configure_runtime",
			expect.objectContaining({
				p_profile_id: COMPANY_ID,
				p_surface_id: SURFACE_ID,
				p_action: "configure",
				p_grant_secret_names: ["OPS_GATEWAY_URL"],
				p_runtime_env_config: { REFRESH_MS: "10000", OLD_FLAG: null },
				p_linked_database_name: "ops_metrics",
				p_clear_linked_database: false,
				p_redeploy: true,
			}),
			expect.any(AbortSignal),
		);
	});

	it("binds sessionId and leaseToken strictly in coding session mode", async () => {
		const call = vi.fn(async () => sampleRpcResponse());
		const port = createControlPlaneSurfaceToolsPort({ call }, { leaseToken: LEASE_TOKEN });
		const tool = createConfigureSurfaceRuntimeTool({
			port: { configureSurfaceRuntime: port.configureSurfaceRuntime! },
			boundSession: { sessionId: SESSION_ID, surfaceId: SURFACE_ID },
		});

		expect(tool.source).toBe("worker");
		expect(() => tool.parseArguments({ action: "inspect", surfaceSlug: "other-app" })).toThrow(
			CloudToolArgumentRefusal,
		);

		const parsed = tool.parseArguments({
			action: "configure",
			grantSecrets: ["OPS_GATEWAY_TOKEN"],
			clearLinkedDatabase: true,
		});
		await tool.execute(parsed, makeToolContext());
		expect(call).toHaveBeenLastCalledWith(
			"qorpera_native_surface_configure_runtime",
			expect.objectContaining({
				p_profile_id: COMPANY_ID,
				p_surface_id: SURFACE_ID,
				p_session_id: SESSION_ID,
				p_lease_token: LEASE_TOKEN,
				p_action: "configure",
				p_grant_secret_names: ["OPS_GATEWAY_TOKEN"],
				p_clear_linked_database: true,
			}),
			expect.any(AbortSignal),
		);
	});

	it("validates arguments and relays control refusals cleanly", async () => {
		const call = vi.fn(async () => {
			throw new CloudControlRpcRefused("Company environment secret not found in vault: MISSING_KEY", "P0002");
		});
		const port = createControlPlaneSurfaceToolsPort({ call });
		const tool = createConfigureSurfaceRuntimeTool({
			port: { configureSurfaceRuntime: port.configureSurfaceRuntime! },
		});

		expect(() => tool.parseArguments({ action: "inspect" })).toThrow(CloudToolArgumentRefusal);
		expect(() => tool.parseArguments({ action: "inspect", surfaceSlug: "app", grantSecrets: ["FOO"] })).toThrow(
			CloudToolArgumentRefusal,
		);
		expect(() => tool.parseArguments({ action: "configure", surfaceSlug: "app" })).toThrow(CloudToolArgumentRefusal);
		expect(() =>
			tool.parseArguments({
				action: "configure",
				surfaceSlug: "app",
				grantSecrets: ["OPS_KEY"],
				revokeSecrets: ["ops_key"],
			}),
		).toThrow(CloudToolArgumentRefusal);
		expect(() =>
			tool.parseArguments({
				action: "configure",
				surfaceSlug: "app",
				runtimeEnvConfig: { DATABASE_URL: "postgres://bad" },
			}),
		).toThrow(CloudToolArgumentRefusal);
		expect(() =>
			tool.parseArguments({
				action: "configure",
				surfaceSlug: "app",
				linkedDatabaseName: "qorpera",
			}),
		).toThrow(CloudToolArgumentRefusal);

		const parsed = tool.parseArguments({
			action: "configure",
			surfaceSlug: "app",
			grantSecrets: ["MISSING_KEY"],
		});
		await expect(tool.execute(parsed, makeToolContext())).rejects.toThrow(CloudToolRefusal);
	});

	it("classifies action review effect, direct Co-Founder offering, and coding turn brief guidance", () => {
		expect(
			cloudActionEffect(
				{ name: "configure_surface_runtime", source: "runtime" },
				{ action: "inspect", surfaceSlug: "server-analytics" },
			),
		).toBe("read");
		expect(
			cloudActionEffect(
				{ name: "configure_surface_runtime", source: "runtime" },
				{ action: "configure", surfaceSlug: "server-analytics", grantSecrets: ["OPS_GATEWAY_URL"] },
			),
		).toBe("internal");
		expect(CLOUD_DIRECT_TOOLS.cofounder.has("configure_surface_runtime")).toBe(true);

		const brief = buildSurfaceTurnBrief({
			sessionId: SESSION_ID,
			surfaceId: SURFACE_ID,
			surfaceSlug: "server-analytics",
			surfaceTitle: "Server Analytics",
			sourceKind: "code_repo",
			repositoryKey: "surfaces/server-analytics",
			briefMarkdown: null,
			configureSurfaceRuntime: vi.fn(),
		});
		expect(brief).toContain("configure_surface_runtime");
	});
});
