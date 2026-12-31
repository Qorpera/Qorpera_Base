import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { readTraceHeader, runWithIncomingTrace } from "@qorpera/cloud-client/node/trace-context";
import {
	formatServerTiming,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	SHA256_HEX_PATTERN as SHA256_PATTERN,
	TraceRecorder,
	UUID_PATTERN,
} from "@qorpera/contracts";
import { boundedObjectOperation, ObjectDependencyError, type ObjectDependencyHealth } from "./dependency.ts";
import type { ObjectGatewayFolderGc } from "./folder-gc.ts";
import { serveFolderObject } from "./folder-objects.ts";
import { type FolderServiceObjectOptions, serveFolderServiceObject } from "./folder-service-objects.ts";
import type { MemberCompanyAuthority } from "./member-company-authority.ts";
import { serveMemberCompanyPresence } from "./member-company-presence.ts";
import { createMemberCors } from "./member-cors.ts";
import { serveMemberFolderCommit } from "./member-folder-commits.ts";
import { type MemberFolderObjectAuthority, serveMemberFolderObject } from "./member-folder-objects.ts";
import { serveMemberMessageErase } from "./member-message-erases.ts";
import {
	MEMBER_OBSERVATIONS_PATH,
	type MemberCompanyObservations,
	type MemberRequestObservationSpan,
	parseMemberObservationQuery,
} from "./member-observability.ts";
import { serveMemberProgramUpload } from "./member-program-uploads.ts";
import { serveMemberSessionAttachment } from "./member-session-attachments.ts";
import type { NativeCompanyObjectOptions } from "./native-objects.ts";
import type { FileSystemObjectStore } from "./object-store.ts";
import type { ObjectGatewayReplication } from "./replication.ts";
import type { ObjectGatewayAuthority } from "./supabase-authority.ts";

const OBJECT_PATH_PATTERN = /^\/v1\/profile-objects\/([^/]+)\/([^/]+)$/;
const MAIL_OBJECT_PATH_PATTERN = /^\/v1\/mail-objects\/([^/]+)\/([^/]+)$/;
const FOLDER_GC_PATH_PATTERN = /^\/v1\/folder-gc\/([^/]+)\/([^/]+)$/;
const MAX_OBJECT_BYTES = 8 * 1024 * 1024;
const PROGRAM_FINISH_PATH_PATTERN = /^\/v1\/member-program-uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

export interface ObjectGatewayServiceOptions {
	store: FileSystemObjectStore;
	authority: ObjectGatewayAuthority;
	controlToken: string;
	replication?: ObjectGatewayReplication;
	/** Folder GC's unlink lane (C1D §9.8), on the control token. */
	folderGc?: ObjectGatewayFolderGc;
	nativeObjects?: NativeCompanyObjectOptions;
	/** The folder service's puts for its views (F3 step 3), on the folder service's own token. */
	folderServiceObjects?: FolderServiceObjectOptions;
	/** A member's bytes of a folder-v2 company (folder core C4, P27b). */
	memberFolderObjects?: MemberFolderObjectAuthority;
	/** A member's change sets to a folder-v2 company (folder core C4, P34a): the writer check with the member's token,
	 * then staging and the commit as that member with the service key. */
	memberFolderCommits?: MemberCompanyAuthority;
	/** The member commit route's follow-up after a saved commit (F2's P15), on its own database client. */
	memberFolderFollowUps?: MemberCompanyAuthority;
	memberFiles?: MemberCompanyAuthority;
	memberPresence?: MemberCompanyAuthority;
	memberObservations?: MemberCompanyObservations;
	traces?: TraceRecorder;
	memberClientOrigins?: readonly string[];
	mailObjects?: MailObjectOptions;
}

export interface MailObjectOptions {
	token: string;
	authority: { mailDeliversObject(companyId: string, sha256: string): Promise<boolean> };
}

const OBJECT_GATEWAY_TRACES_PATH = "/v1/traces";

function traceRouteLabel(method: string | undefined, url: string | undefined): string {
	const verb = method ?? "GET";
	const raw = (url ?? "/").split("?")[0] ?? "/";
	if (raw.startsWith("/v1/member-folder-objects/")) return `${verb} /v1/member-folder-objects`;
	if (raw.startsWith("/v1/member-folder-commits/")) return `${verb} /v1/member-folder-commits`;
	if (raw.startsWith("/v1/member-company-presence/")) return `${verb} /v1/member-company-presence`;
	if (raw.startsWith("/v1/member-session-attachments/")) return `${verb} /v1/member-session-attachments`;
	if (raw.startsWith("/v1/member-message-erases/")) return `${verb} /v1/member-message-erases`;
	if (raw.startsWith("/v1/member-program-uploads/")) return `${verb} /v1/member-program-uploads`;
	if (raw.startsWith("/v1/folder-service-objects/")) return `${verb} /v1/folder-service-objects`;
	if (raw.startsWith("/v1/folder-objects/")) return `${verb} /v1/folder-objects`;
	if (raw.startsWith("/v1/mail-objects/")) return `${verb} /v1/mail-objects`;
	if (raw.startsWith("/v1/folder-gc/")) return `${verb} /v1/folder-gc`;
	if (raw.startsWith("/v1/profile-objects/")) return `${verb} /v1/profile-objects`;
	return `${verb} ${raw}`;
}

class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function json(
	response: ServerResponse,
	status: number,
	value: unknown,
	observation?: MemberRequestObservationSpan,
	startedAtMs?: number,
): void {
	const encoded = JSON.stringify(value);
	observation?.update({ responseBodyBytes: Buffer.byteLength(encoded) });
	const headers: Record<string, string> = {
		"cache-control": "no-store",
		"content-type": "application/json; charset=utf-8",
	};
	if (startedAtMs !== undefined) {
		headers[SERVER_TIMING_HEADER] = formatServerTiming([
			{ name: "object_gw", durationMs: Math.max(0, performance.now() - startedAtMs) },
		]);
	}
	response.writeHead(status, headers);
	response.end(encoded);
}

function bearer(request: IncomingMessage): string {
	const value = request.headers.authorization;
	if (!value?.startsWith("Bearer ") || value.length <= 7) throw new HttpError(401, "Unauthorized");
	return value.slice(7).trim();
}

function secureEqual(left: string, right: string): boolean {
	const leftHash = createHash("sha256").update(left).digest();
	const rightHash = createHash("sha256").update(right).digest();
	return timingSafeEqual(leftHash, rightHash);
}

function boundedInteger(value: string | undefined, label: string, maximum: number): number {
	if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) throw new HttpError(400, `${label} is invalid`);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) {
		throw new HttpError(413, `${label} exceeds the supported limit`);
	}
	return parsed;
}

function objectIdentity(request: IncomingMessage): { profileId: string; sha256: string } {
	const path = new URL(request.url ?? "/", "http://object-gateway.invalid").pathname;
	const match = OBJECT_PATH_PATTERN.exec(path);
	if (!match || !UUID_PATTERN.test(match[1] ?? "") || !SHA256_PATTERN.test(match[2] ?? "")) {
		throw new HttpError(404, "Not found");
	}
	return { profileId: match[1]!, sha256: match[2]! };
}

export function createObjectGatewayHandler(options: ObjectGatewayServiceOptions): RequestListener {
	const memberCors = createMemberCors(options.memberClientOrigins);
	const traces = options.traces ?? new TraceRecorder(200);
	if (options.memberFiles && !options.replication) {
		throw new Error("Member Company File publication requires durable replication");
	}
	if (
		options.nativeObjects &&
		(!options.replication ||
			!/^[A-Za-z0-9_-]{43}$/.test(options.nativeObjects.token) ||
			secureEqual(options.controlToken, options.nativeObjects.token))
	) {
		throw new Error("Native object staging requires replication and a distinct private credential");
	}
	if (
		options.folderServiceObjects &&
		(!options.replication ||
			!/^[A-Za-z0-9_-]{43}$/.test(options.folderServiceObjects.token) ||
			[options.controlToken, options.nativeObjects?.token].some(
				(token) => token !== undefined && secureEqual(token, options.folderServiceObjects!.token),
			))
	) {
		throw new Error("The folder service's staging requires replication and a distinct private credential");
	}
	if (
		options.mailObjects !== undefined &&
		(!/^[A-Za-z0-9_-]{43}$/.test(options.mailObjects.token) ||
			[options.controlToken, options.nativeObjects?.token, options.folderServiceObjects?.token].some(
				(token) => token !== undefined && secureEqual(token, options.mailObjects!.token),
			))
	) {
		throw new Error("The mail sender's reads require a distinct private credential");
	}
	return (request, response) => {
		if (memberCors(request, response)) return;
		const startedAtMs = performance.now();
		runWithIncomingTrace(readTraceHeader(request.headers), (trace) => {
			response.setHeader(QORPERA_TRACE_ID_HEADER, trace.traceId);
			const rawWriteHead = response.writeHead.bind(response);
			response.writeHead = ((
				statusCode: number,
				statusMessageOrHeaders?: unknown,
				maybeHeaders?: unknown,
			): ServerResponse => {
				if (!response.headersSent && !response.hasHeader(SERVER_TIMING_HEADER)) {
					const headerBag =
						typeof statusMessageOrHeaders === "object" && statusMessageOrHeaders !== null
							? statusMessageOrHeaders
							: typeof maybeHeaders === "object" && maybeHeaders !== null
								? maybeHeaders
								: undefined;
					const alreadySet =
						headerBag !== undefined &&
						!Array.isArray(headerBag) &&
						Object.keys(headerBag as Record<string, unknown>).some(
							(k) => k.toLowerCase() === SERVER_TIMING_HEADER,
						);
					if (!alreadySet) {
						response.setHeader(
							SERVER_TIMING_HEADER,
							formatServerTiming([
								{ name: "object_gw", durationMs: Math.max(0, performance.now() - startedAtMs) },
							]),
						);
					}
				}
				return (rawWriteHead as (...args: unknown[]) => ServerResponse)(
					statusCode,
					...(statusMessageOrHeaders !== undefined ? [statusMessageOrHeaders] : []),
					...(maybeHeaders !== undefined ? [maybeHeaders] : []),
				);
			}) as typeof response.writeHead;
			const isTraceRead = request.url?.split("?")[0] === OBJECT_GATEWAY_TRACES_PATH;
			const traceSpan = isTraceRead
				? undefined
				: traces.startSpan({
						trace,
						service: "object-gateway",
						name: traceRouteLabel(request.method, request.url),
					});
			if (traceSpan) {
				response.once("finish", () => {
					traceSpan.end({
						status: response.statusCode >= 500 ? "error" : "ok",
						statusCode: response.statusCode,
					});
				});
				response.once("close", () => {
					if (!response.writableFinished) {
						traceSpan.end({
							status: "error",
							statusCode: response.headersSent ? response.statusCode : undefined,
							error: "response_aborted",
						});
					}
				});
			}
			let observation: MemberRequestObservationSpan | undefined;
			try {
				if (request.url?.startsWith("/v1/member-folder-objects/"))
					observation = options.memberObservations?.start("object_read");
				else if (
					request.url?.startsWith("/v1/member-folder-commits/") ||
					PROGRAM_FINISH_PATH_PATTERN.test(request.url ?? "")
				)
					observation = options.memberObservations?.start("command_submit");
			} catch {
				/* Optional diagnostics cannot prevent a human request. */
			}
			if (observation) {
				response.once("finish", () => observation?.finish(response.statusCode));
				response.once("close", () => {
					if (!response.writableFinished)
						observation?.finish(response.headersSent ? response.statusCode : null, true);
				});
			}
			void (async () => {
				try {
					if (isTraceRead) {
						if (!secureEqual(bearer(request), options.controlToken)) throw new HttpError(401, "Unauthorized");
						if (request.method !== "GET") throw new HttpError(405, "Method not allowed");
						json(
							response,
							200,
							{
								schema: "qorpera.service-traces/v1",
								service: "object-gateway",
								stats: traces.stats(),
								operations: traces.operations(),
								spans: traces.snapshot(),
							},
							undefined,
							startedAtMs,
						);
						return;
					}
					if (request.url?.startsWith(MEMBER_OBSERVATIONS_PATH)) {
						if (!secureEqual(bearer(request), options.controlToken)) throw new HttpError(401, "Unauthorized");
						if (request.method !== "GET") throw new HttpError(404, "Not found");
						const query = parseMemberObservationQuery(request.url);
						if (!options.memberObservations) {
							json(response, 503, { status: "unknown", reason: "observations_unconfigured" });
							return;
						}
						json(response, 200, options.memberObservations.snapshot(query));
						return;
					}
					if (request.method === "GET" && request.url === "/livez") {
						json(response, 200, { status: "alive" });
						return;
					}
					if (request.method === "GET" && (request.url === "/healthz" || request.url === "/readyz")) {
						const dependencies = {
							nas: options.store.dependencyHealth(),
							...(options.authority.health?.() ?? {
								api: { status: "unknown" },
								storage: { status: "unknown" },
								auth: { status: "unknown" },
							}),
						};
						const replication = options.replication
							? await boundedObjectOperation(() => options.replication!.status()).catch(() => ({
									pending: null,
									blocked: null,
									degraded: true,
									journal: "unavailable",
								}))
							: { pending: 0, blocked: 0, degraded: true, journal: "unconfigured" };
						const recentHealthy = (dependency: ObjectDependencyHealth): boolean => {
							const age = Date.now() - Date.parse(dependency.checkedAt ?? "");
							return dependency.status === "healthy" && age >= 0 && age < 60_000;
						};
						// Folder GC's last scan met an error: something in quarantine, or a blocked entry, waits for a later one.
						const folderGcDegraded = options.folderGc?.degraded() ?? false;
						const healthy =
							Object.values(dependencies).every(recentHealthy) && !replication.degraded && !folderGcDegraded;
						const ready =
							replication.pending !== null &&
							recentHealthy(dependencies.api) &&
							(recentHealthy(dependencies.nas) || recentHealthy(dependencies.storage));
						// A dependency incident must not drain the fallback's own ingress.
						// Readiness means a bounded serving lane, never full cloud health.
						json(response, (request.url === "/readyz" ? ready : healthy) ? 200 : 503, {
							status: healthy ? "healthy" : "degraded",
							ready,
							dependencies,
							replication,
							...(options.folderGc ? { folderGc: { degraded: folderGcDegraded } } : {}),
							controlContinuity: "requires-live-authority",
						});
						return;
					}
					if (request.url?.startsWith("/v1/member-company-presence/")) {
						const authority = options.memberPresence ?? options.memberFiles;
						if (!authority) throw new HttpError(404, "Not found");
						await serveMemberCompanyPresence(request, response, authority);
						return;
					}
					if (request.url?.startsWith("/v1/member-session-attachments/")) {
						if (!options.memberFiles || !options.replication) throw new HttpError(404, "Not found");
						await serveMemberSessionAttachment(request, response, {
							authority: options.memberFiles,
							store: options.store,
							replication: options.replication,
							readFallback: (profileId, sha256) => options.authority.readLegacyObject(profileId, sha256),
						});
						return;
					}
					if (request.url?.startsWith("/v1/member-message-erases/")) {
						if (!options.memberFiles) throw new HttpError(404, "Not found");
						await serveMemberMessageErase(request, response, { authority: options.memberFiles });
						return;
					}
					if (request.url?.startsWith("/v1/member-folder-objects/")) {
						if (!options.memberFolderObjects) throw new HttpError(404, "Not found");
						await serveMemberFolderObject(
							request,
							response,
							options.memberFolderObjects,
							options.store,
							observation,
						);
						return;
					}
					if (request.url?.startsWith("/v1/member-folder-commits/")) {
						if (!options.memberFolderCommits || !options.replication) throw new HttpError(404, "Not found");
						await serveMemberFolderCommit(request, response, {
							authority: options.memberFolderCommits,
							...(options.memberFolderFollowUps ? { followUps: options.memberFolderFollowUps } : {}),
							store: options.store,
							replication: options.replication,
							readFallback: (profileId, sha256) => options.authority.readLegacyObject(profileId, sha256),
							...(observation ? { observation } : {}),
						});
						return;
					}
					if (request.url?.startsWith("/v1/member-program-uploads/")) {
						if (!options.memberFolderCommits || !options.replication) throw new HttpError(404, "Not found");
						await serveMemberProgramUpload(request, response, {
							authority: options.memberFolderCommits,
							replication: options.replication,
							...(observation ? { observation } : {}),
						});
						return;
					}
					if (request.url?.startsWith("/v1/folder-service-objects/")) {
						if (!options.folderServiceObjects || !options.replication) throw new HttpError(404, "Not found");
						await serveFolderServiceObject(request, response, options.folderServiceObjects, options.replication);
						return;
					}
					if (request.url?.startsWith("/v1/folder-objects/")) {
						if (!options.nativeObjects || !options.replication) throw new HttpError(404, "Not found");
						await serveFolderObject(
							request,
							response,
							{ token: options.nativeObjects.token, authority: options.nativeObjects.folder },
							options.store,
							options.replication,
						);
						return;
					}
					if (request.url?.startsWith("/v1/mail-objects/")) {
						if (!options.mailObjects) throw new HttpError(404, "Not found");
						if (!secureEqual(bearer(request), options.mailObjects.token))
							throw new HttpError(401, "Unauthorized");
						if (request.method !== "GET") throw new HttpError(405, "Method not allowed");
						const match = MAIL_OBJECT_PATH_PATTERN.exec(request.url);
						if (!match || !UUID_PATTERN.test(match[1] ?? "") || !SHA256_PATTERN.test(match[2] ?? ""))
							throw new HttpError(404, "Not found");
						if (!(await options.mailObjects.authority.mailDeliversObject(match[1]!, match[2]!)))
							throw new HttpError(404, "Object not found");
						let bytes: Uint8Array;
						try {
							bytes = await options.store.getVerified(match[1]!, match[2]!, MAX_OBJECT_BYTES);
						} catch (error) {
							if (error instanceof Error && error.message === "Object not found")
								throw new HttpError(404, "Object not found");
							throw error;
						}
						response.writeHead(200, {
							"cache-control": "no-store",
							"content-type": "application/octet-stream",
							"content-length": String(bytes.byteLength),
							"x-content-type-options": "nosniff",
							etag: `"sha256-${match[2]!}"`,
						});
						response.end(bytes);
						return;
					}
					if (request.url?.startsWith("/v1/folder-gc/")) {
						if (!options.folderGc) throw new HttpError(404, "Not found");
						if (!secureEqual(bearer(request), options.controlToken)) throw new HttpError(401, "Unauthorized");
						if (request.method !== "DELETE") throw new HttpError(405, "Method not allowed");
						const match = FOLDER_GC_PATH_PATTERN.exec(
							new URL(request.url, "http://object-gateway.invalid").pathname,
						);
						if (!match || !UUID_PATTERN.test(match[1] ?? "") || !SHA256_PATTERN.test(match[2] ?? ""))
							throw new HttpError(404, "Not found");
						const leaseId = request.headers["x-qorpera-gc-lease-id"];
						if (typeof leaseId !== "string" || !UUID_PATTERN.test(leaseId))
							throw new HttpError(400, "Cleanup authority is invalid");
						// 200 with the outcome. 503: the NAS lanes are busy or a dependency is down, and the worker stops for
						// this run. 409: a lock conflict on this object (the mark is given up, or expires if the begin met it).
						json(response, 200, { outcome: await options.folderGc.collect(match[1]!, match[2]!, leaseId) });
						return;
					}
					const { profileId, sha256 } = objectIdentity(request);
					if (request.method === "DELETE") {
						if (!secureEqual(bearer(request), options.controlToken)) throw new HttpError(401, "Unauthorized");
						const bytes = boundedInteger(
							request.headers["x-qorpera-object-bytes"] as string | undefined,
							"Object size",
							MAX_OBJECT_BYTES,
						);
						const leaseId = request.headers["x-qorpera-gc-lease-id"];
						const authorizationId = request.headers["x-qorpera-deletion-authorization-id"];
						if (
							(typeof leaseId === "string") === (typeof authorizationId === "string") ||
							(typeof leaseId === "string" && !UUID_PATTERN.test(leaseId)) ||
							(typeof authorizationId === "string" && !UUID_PATTERN.test(authorizationId))
						) {
							throw new HttpError(400, "Cleanup authority is invalid");
						}
						const authorization =
							typeof authorizationId === "string"
								? await options.authority.resumeDelete(authorizationId, profileId, sha256, bytes)
								: await options.authority.authorizeDelete(profileId, sha256, bytes, leaseId as string);
						if (authorization.state === "completed") {
							response.writeHead(204, { "cache-control": "no-store" });
							response.end();
							return;
						}
						if (options.replication)
							await options.replication.remove(profileId, sha256, bytes, authorization.authorizationId);
						else {
							await options.store.remove(profileId, sha256);
							await options.authority.finalizeDelete(authorization.authorizationId, profileId, sha256, bytes);
						}
						response.writeHead(204, { "cache-control": "no-store" });
						response.end();
						return;
					}
					throw new HttpError(405, "Method not allowed");
				} catch (error) {
					observation?.fail(
						error instanceof HttpError || error instanceof ObjectDependencyError ? error.status : undefined,
					);
					if (response.headersSent) {
						response.destroy();
						return;
					}
					if (error instanceof HttpError) {
						json(response, error.status, { error: error.message }, observation, startedAtMs);
						return;
					}
					if (error instanceof ObjectDependencyError) {
						json(
							response,
							error.unavailable ? 503 : error.status,
							{ error: error.message },
							observation,
							startedAtMs,
						);
						return;
					}
					json(response, 503, { error: "Object gateway operation failed" }, observation, startedAtMs);
				}
			})();
		});
	};
}
