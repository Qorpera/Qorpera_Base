import type { JsonValue } from "@qorpera/contracts";
import { type ConnectorOperationContext, defineConnectorAdapters } from "./cloud-connector-adapter.ts";
import { cloudConnector } from "./cloud-connector-catalog.ts";
import {
	ConnectorRequestError,
	connectorRequest,
	fitItems,
	jsonArray,
	jsonBoolean,
	jsonInteger,
	jsonRecord,
	jsonString,
	parseJsonResponse,
	providerRefusal,
} from "./cloud-connector-http.ts";
import type { CloudSecretConnectorAdapter } from "./cloud-secret-broker.ts";

const ZONE_ID = /^[0-9a-f]{32}$/i;
const RECORD_ID = /^[0-9a-f]{32}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LIST_BYTES = 24 * 1024;
const ALLOWED_DNS_TYPES = new Set(["A", "AAAA", "CNAME", "TXT", "MX", "NS", "CAA"]);

function headers(context: ConnectorOperationContext, hasBody: boolean): Record<string, string> {
	return {
		authorization: `Bearer ${context.bearer}`,
		accept: "application/json",
		"user-agent": "qorpera-cloud-connector",
		...(hasBody ? { "content-type": "application/json" } : {}),
	};
}

function zoneIdOf(value: JsonValue | undefined): string {
	const id = typeof value === "string" ? value.trim() : "";
	if (!ZONE_ID.test(id)) throw new ConnectorRequestError("invalid_request", "The Cloudflare zone id is not valid.");
	return id;
}

function recordIdOf(value: JsonValue | undefined): string | null {
	if (value === undefined || value === null || value === "") return null;
	const id = typeof value === "string" ? value.trim() : "";
	if (!RECORD_ID.test(id)) throw new ConnectorRequestError("invalid_request", "The DNS record id is not valid.");
	return id;
}

function cloudflareErrors(parsed: Record<string, unknown>): string | null {
	const errors = jsonArray(parsed.errors);
	for (const entry of errors) {
		const message = jsonString(jsonRecord(entry).message, 200);
		if (message) return message;
	}
	return null;
}

async function cloudflareRest(
	context: ConnectorOperationContext,
	path: string,
	options: {
		query?: Record<string, string | undefined>;
		method?: "GET" | "POST" | "PUT";
		body?: JsonValue;
	} = {},
): Promise<Record<string, unknown>> {
	const response = await connectorRequest({
		fetch: context.fetch,
		origin: context.origin,
		path,
		query: options.query,
		method: options.method ?? "GET",
		headers: headers(context, options.body !== undefined),
		...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
		signal: context.signal,
	});
	if (response.status < 200 || response.status >= 300) {
		let detail: string | null = null;
		try {
			detail = cloudflareErrors(jsonRecord(parseJsonResponse(response)));
		} catch {
			detail = null;
		}
		if (
			detail &&
			response.status >= 400 &&
			response.status < 500 &&
			response.status !== 401 &&
			response.status !== 403
		) {
			throw new ConnectorRequestError("invalid_request", `Cloudflare: ${detail}`);
		}
		throw providerRefusal(response, "Cloudflare");
	}
	const parsed = jsonRecord(parseJsonResponse(response));
	if (parsed.success === false) {
		const detail = cloudflareErrors(parsed);
		throw new ConnectorRequestError(
			"invalid_request",
			detail ? `Cloudflare: ${detail}` : "Cloudflare refused the request.",
		);
	}
	return parsed;
}

function dnsRecordSummary(item: unknown): JsonValue {
	const record = jsonRecord(item);
	return {
		id: jsonString(record.id, 64),
		type: jsonString(record.type, 16),
		name: jsonString(record.name, 255),
		content: jsonString(record.content, 512),
		proxied: jsonBoolean(record.proxied),
		ttl: jsonInteger(record.ttl),
		comment: jsonString(record.comment, 200),
		modified_on: jsonString(record.modified_on, 40),
	};
}

export function createCloudflareConnectorAdapters(
	fetchImplementation: typeof fetch = fetch,
): readonly CloudSecretConnectorAdapter[] {
	return defineConnectorAdapters(cloudConnector("cloudflare"), {
		fetch: fetchImplementation,
		exchange: async (token) => token,
		handlers: {
			async list_zones(args, context) {
				const name = typeof args.name === "string" && args.name.trim() ? args.name.trim().toLowerCase() : undefined;
				const perPage = String(jsonInteger(args.limit) ?? 20);
				const data = await cloudflareRest(context, "/client/v4/zones", {
					query: { name, per_page: perPage },
				});
				const items = jsonArray(data.result).map((entry): JsonValue => {
					const zone = jsonRecord(entry);
					const plan = jsonRecord(zone.plan);
					return {
						id: jsonString(zone.id, 64),
						name: jsonString(zone.name, 255),
						status: jsonString(zone.status, 32),
						paused: jsonBoolean(zone.paused),
						plan: jsonString(plan.name, 64),
						name_servers: jsonArray(zone.name_servers)
							.map((ns) => jsonString(ns, 255))
							.filter((ns): ns is string => ns !== null)
							.slice(0, 6),
					};
				});
				const fitted = fitItems(items, LIST_BYTES);
				return { zones: fitted.items, truncated: fitted.omitted > 0 };
			},

			async list_dns_records(args, context) {
				const zoneId = zoneIdOf(args.zone_id);
				const type = typeof args.type === "string" && args.type.trim() ? args.type.trim().toUpperCase() : undefined;
				if (type && !ALLOWED_DNS_TYPES.has(type)) {
					throw new ConnectorRequestError("invalid_request", "The DNS record type is not supported.");
				}
				const name = typeof args.name === "string" && args.name.trim() ? args.name.trim().toLowerCase() : undefined;
				const perPage = String(jsonInteger(args.limit) ?? 50);
				const data = await cloudflareRest(context, `/client/v4/zones/${zoneId}/dns_records`, {
					query: { type, name, per_page: perPage },
				});
				const items = jsonArray(data.result).map(dnsRecordSummary);
				const fitted = fitItems(items, LIST_BYTES);
				return { zone_id: zoneId, records: fitted.items, truncated: fitted.omitted > 0 };
			},

			async upsert_dns_record(args, context) {
				const zoneId = zoneIdOf(args.zone_id);
				const recordId = recordIdOf(args.record_id);
				const type = typeof args.type === "string" ? args.type.trim().toUpperCase() : "";
				if (!ALLOWED_DNS_TYPES.has(type)) {
					throw new ConnectorRequestError("invalid_request", "The DNS record type is not supported.");
				}
				const name = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
				const content = typeof args.content === "string" ? args.content.trim() : "";
				if (!name || !content) {
					throw new ConnectorRequestError("invalid_request", "Record name and content are required.");
				}
				const ttl = jsonInteger(args.ttl) ?? 1;
				const proxied = typeof args.proxied === "boolean" ? args.proxied : false;
				const comment =
					typeof args.comment === "string" && args.comment.trim() ? args.comment.trim().slice(0, 100) : undefined;
				const body: Record<string, JsonValue> = {
					type,
					name,
					content,
					ttl,
					...(type === "A" || type === "AAAA" || type === "CNAME" ? { proxied } : {}),
					...(comment ? { comment } : {}),
				};
				const path = recordId
					? `/client/v4/zones/${zoneId}/dns_records/${recordId}`
					: `/client/v4/zones/${zoneId}/dns_records`;
				const data = await cloudflareRest(context, path, {
					method: recordId ? "PUT" : "POST",
					body,
				});
				return { zone_id: zoneId, action: recordId ? "updated" : "created", record: dnsRecordSummary(data.result) };
			},

			async purge_cache(args, context) {
				const zoneId = zoneIdOf(args.zone_id);
				const purgeEverything = args.purge_everything === true;
				const files = Array.isArray(args.files)
					? args.files
							.filter((item): item is string => typeof item === "string")
							.map((item) => item.trim())
							.filter((item) => /^https:\/\/[^\s\0]{4,512}$/.test(item))
							.slice(0, 30)
					: [];
				if (!purgeEverything && files.length === 0) {
					throw new ConnectorRequestError(
						"invalid_request",
						"Specify purge_everything or at least one HTTPS URL.",
					);
				}
				const body: JsonValue = purgeEverything ? { purge_everything: true } : { files };
				const data = await cloudflareRest(context, `/client/v4/zones/${zoneId}/purge_cache`, {
					method: "POST",
					body,
				});
				return {
					zone_id: zoneId,
					purged: true,
					purge_everything: purgeEverything,
					file_count: purgeEverything ? null : files.length,
					id: jsonString(jsonRecord(data.result).id, 64),
				};
			},

			async zone_analytics(args, context) {
				const zoneId = zoneIdOf(args.zone_id);
				const days = jsonInteger(args.days) ?? 7;
				const until = new Date();
				const since = new Date(until.getTime() - days * 86_400_000);
				const sinceDate = since.toISOString().slice(0, 10);
				const untilDate = until.toISOString().slice(0, 10);
				if (!ISO_DATE.test(sinceDate) || !ISO_DATE.test(untilDate)) {
					throw new ConnectorRequestError("invalid_request", "Date range is invalid.");
				}
				const query = `query ZoneTraffic($zoneTag: String!, $since: Date!, $until: Date!) {
					viewer {
						zones(filter: { zoneTag: $zoneTag }) {
							httpRequests1dGroups(limit: 31, orderBy: [date_ASC], filter: { date_geq: $since, date_leq: $until }) {
								dimensions { date }
								sum { requests pageViews bytes cachedBytes cachedRequests threats }
								uniq { uniques }
							}
						}
					}
				}`;
				const response = await connectorRequest({
					fetch: context.fetch,
					origin: context.origin,
					path: "/client/v4/graphql",
					method: "POST",
					headers: headers(context, true),
					body: JSON.stringify({ query, variables: { zoneTag: zoneId, since: sinceDate, until: untilDate } }),
					signal: context.signal,
				});
				if (response.status < 200 || response.status >= 300) throw providerRefusal(response, "Cloudflare");
				const parsed = jsonRecord(parseJsonResponse(response));
				const gqlError = cloudflareErrors(parsed);
				if (gqlError) throw new ConnectorRequestError("invalid_request", `Cloudflare: ${gqlError}`);
				const viewer = jsonRecord(jsonRecord(parsed.data).viewer);
				const firstZone = jsonRecord(jsonArray(viewer.zones)[0]);
				const groups = jsonArray(firstZone.httpRequests1dGroups).map((group): JsonValue => {
					const row = jsonRecord(group);
					const sum = jsonRecord(row.sum);
					const uniq = jsonRecord(row.uniq);
					return {
						date: jsonString(jsonRecord(row.dimensions).date, 16),
						requests: jsonInteger(sum.requests) ?? 0,
						page_views: jsonInteger(sum.pageViews) ?? 0,
						unique_visitors: jsonInteger(uniq.uniques) ?? 0,
						bytes: jsonInteger(sum.bytes) ?? 0,
						cached_bytes: jsonInteger(sum.cachedBytes) ?? 0,
						cached_requests: jsonInteger(sum.cachedRequests) ?? 0,
						threats: jsonInteger(sum.threats) ?? 0,
					};
				});
				const fitted = fitItems(groups, LIST_BYTES);
				return {
					zone_id: zoneId,
					since: sinceDate,
					until: untilDate,
					days: fitted.items,
					truncated: fitted.omitted > 0,
				};
			},
		},
	});
}
