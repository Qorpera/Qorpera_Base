import type { JsonValue } from "@qorpera/contracts";
import { createCloudflareConnectorAdapters } from "@qorpera/runtime/cloud-connector-cloudflare";
import { expect, it, vi } from "vitest";

const ZONE_ID = "023e105f4ecef8ad9ca31a8372d0c353";
const RECORD_ID = "372e67954025e0ba6aaa6d586b9e0b59";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function adapterOf(operationId: string, fetchImpl: typeof fetch) {
	const adapter = createCloudflareConnectorAdapters(fetchImpl).find((item) => item.operationId === operationId);
	if (!adapter) throw new Error(`missing adapter ${operationId}`);
	return adapter;
}

async function runOperation(
	operationId: string,
	args: Record<string, JsonValue>,
	fetchImpl: typeof fetch,
): Promise<JsonValue> {
	const outcome = await adapterOf(operationId, fetchImpl).execute({
		destinationOrigin: "https://api.cloudflare.com",
		credentialName: "access_token",
		credentials: { access_token: "cf-test-token-1234567890" },
		arguments: args,
		idempotencyKey: `cf-test-${operationId}`,
		signal: new AbortController().signal,
	});
	if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) {
		throw new Error("expected object outcome");
	}
	expect(outcome.status).toBe("completed");
	if (outcome.status !== "completed") throw new Error(String(outcome.detail ?? "failed"));
	return outcome.result ?? null;
}

it("lists zones and filters by domain name", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
		expect(String(url)).toBe("https://api.cloudflare.com/client/v4/zones?name=qorpera.com&per_page=10");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer cf-test-token-1234567890");
		return jsonResponse({
			success: true,
			result: [
				{
					id: ZONE_ID,
					name: "qorpera.com",
					status: "active",
					paused: false,
					plan: { name: "Pro Website" },
					name_servers: ["ns1.cloudflare.com", "ns2.cloudflare.com"],
				},
			],
		});
	});
	const result = await runOperation("list_zones", { name: "Qorpera.com", limit: 10 }, fetchImpl);
	expect(result).toEqual({
		zones: [
			{
				id: ZONE_ID,
				name: "qorpera.com",
				status: "active",
				paused: false,
				plan: "Pro Website",
				name_servers: ["ns1.cloudflare.com", "ns2.cloudflare.com"],
			},
		],
		truncated: false,
	});
});

it("lists and upserts DNS records with orange-cloud proxy support", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
		if ((init?.method ?? "GET") === "GET") {
			expect(String(url)).toBe(
				`https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/dns_records?type=TXT&name=_qorpera.qorpera.com&per_page=50`,
			);
			return jsonResponse({
				success: true,
				result: [
					{
						id: RECORD_ID,
						type: "TXT",
						name: "_qorpera.qorpera.com",
						content: "qorpera-verify=abc123",
						proxied: false,
						ttl: 1,
					},
				],
			});
		}
		expect(init?.method).toBe("PUT");
		expect(String(url)).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/dns_records/${RECORD_ID}`);
		expect(JSON.parse(String(init?.body))).toEqual({
			type: "A",
			name: "qorpera.com",
			content: "93.164.62.162",
			ttl: 1,
			proxied: true,
		});
		return jsonResponse({
			success: true,
			result: {
				id: RECORD_ID,
				type: "A",
				name: "qorpera.com",
				content: "93.164.62.162",
				proxied: true,
				ttl: 1,
			},
		});
	});
	const listed = await runOperation(
		"list_dns_records",
		{ zone_id: ZONE_ID, type: "TXT", name: "_qorpera.qorpera.com" },
		fetchImpl,
	);
	expect(listed).toMatchObject({ zone_id: ZONE_ID, truncated: false });
	const updated = await runOperation(
		"upsert_dns_record",
		{
			zone_id: ZONE_ID,
			record_id: RECORD_ID,
			type: "A",
			name: "qorpera.com",
			content: "93.164.62.162",
			proxied: true,
		},
		fetchImpl,
	);
	expect(updated).toMatchObject({
		zone_id: ZONE_ID,
		action: "updated",
		record: { id: RECORD_ID, type: "A", name: "qorpera.com", proxied: true },
	});
});

it("purges cache and fetches zone analytics", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
		if (String(url).endsWith("/purge_cache")) {
			expect(JSON.parse(String(init?.body))).toEqual({ files: ["https://qorpera.com/"] });
			return jsonResponse({ success: true, result: { id: ZONE_ID } });
		}
		expect(String(url)).toBe("https://api.cloudflare.com/client/v4/graphql");
		return jsonResponse({
			data: {
				viewer: {
					zones: [
						{
							httpRequests1dGroups: [
								{
									dimensions: { date: "2026-12-10" },
									sum: {
										requests: 1200,
										pageViews: 430,
										bytes: 550000,
										cachedBytes: 420000,
										cachedRequests: 980,
										threats: 2,
									},
									uniq: { uniques: 210 },
								},
							],
						},
					],
				},
			},
		});
	});
	const purged = await runOperation("purge_cache", { zone_id: ZONE_ID, files: ["https://qorpera.com/"] }, fetchImpl);
	expect(purged).toEqual({
		zone_id: ZONE_ID,
		purged: true,
		purge_everything: false,
		file_count: 1,
		id: ZONE_ID,
	});
	const analytics = await runOperation("zone_analytics", { zone_id: ZONE_ID, days: 7 }, fetchImpl);
	expect(analytics).toMatchObject({
		zone_id: ZONE_ID,
		days: [
			{
				date: "2026-12-10",
				requests: 1200,
				page_views: 430,
				unique_visitors: 210,
				cached_requests: 980,
				threats: 2,
			},
		],
		truncated: false,
	});
});
