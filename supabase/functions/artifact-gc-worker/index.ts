import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import { configuredSecretKeys, jsonResponse, readBoundedJson, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { formatTraceparent, TRACEPARENT_HEADER, tracedEdgeHandler } from "../_shared/trace.ts";
import {
	createRoutedArtifactGcStorageProvider,
	parseAuthorizedArtifactGcWorkerObjects,
	parseCompanyObjectGcWorkerJob,
	parseCompanyStorageDeletions,
	reconcileAuthorizedArtifactGcWorkerObjects,
	resolveArtifactGcWorkerAuthorization,
	runCompanyObjectGcWorkerJob,
	runCompanyStorageDeletions,
	runFolderObjectGc,
	runMemberChatImageGc,
	type ArtifactGcStorageProvider,
	type CompanyObjectGcWorkerStore,
	type FolderObjectGcResult,
	type MemberChatImageGcResult,
} from "./artifact-gc-worker.ts";

const OBJECT_BUCKET = "qorpera-profile-objects";
const WORKER_BUDGET_MS = 110_000;
const GATEWAY_RESPONSE_MAX_BYTES = 64 * 1024;

function configuredServiceKeys(): string[] {
	const explicitServiceKey = Deno.env.get("QORPERA_ARTIFACT_GC_SERVICE_KEY")?.trim();
	const keys = configuredSecretKeys((name) => Deno.env.get(name));
	if (explicitServiceKey) return [...new Set([explicitServiceKey, ...keys])];
	return keys;
}

function configuration(request: Request): { supabaseUrl: string; secretKey: string } | Response {
	const apiKey = request.headers.get("apikey")?.trim();
	const authorization = request.headers.get("authorization")?.trim();
	const presentedKey =
		apiKey || (authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "");
	const resolved = resolveArtifactGcWorkerAuthorization({
		presentedKey: presentedKey || undefined,
		workerKey: Deno.env.get("QORPERA_ARTIFACT_GC_WORKER_KEY")?.trim(),
		serviceKeys: configuredServiceKeys(),
	});
	if (resolved.status === "unauthorized") return jsonResponse({ error: "Unauthorized" }, 401);
	if (resolved.status === "unconfigured") {
		return jsonResponse({ error: "Artifact cleanup is not configured" }, 503);
	}
	const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
	if (!supabaseUrl) return jsonResponse({ error: "Artifact cleanup is not configured" }, 503);
	return { supabaseUrl, secretKey: resolved.serviceKey };
}

Deno.serve(tracedEdgeHandler("artifact_gc", async (request, trace) => {
	const traceparent = formatTraceparent(trace);
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const config = configuration(request);
	if (config instanceof Response) return config;
	const client = getCachedPostgrestClient(config.supabaseUrl, config.secretKey, { timeoutMs: 15_000 });
	// WHY: Share a 110 s total wall-clock budget across all GC phases so slow upstream storage never blows past the Edge Function timeout.
	const workerDeadline = Date.now() + WORKER_BUDGET_MS;
	const remainingMs = () => Math.max(0, workerDeadline - Date.now());
	return withTimeoutScope(
		WORKER_BUDGET_MS,
		async (workerSignal) => {
			const { data: storageClaim, error: storageClaimError } = await withAbortSignal(
				client.rpc("qorpera_claim_company_storage_deletions", { p_limit: 100 }),
				workerSignal,
			);
			let companyStorage: {
				claimed: number;
				completed: number;
				failed: number;
				deferred?: number;
				invalid?: true;
				claimError?: true;
			} = {
				claimed: 0,
				completed: 0,
				failed: 0,
			};
			if (storageClaimError) {
				companyStorage = { ...companyStorage, claimError: true };
			} else {
				let entries;
				try {
					entries = parseCompanyStorageDeletions(storageClaim);
				} catch {
					entries = undefined;
					companyStorage = { ...companyStorage, invalid: true };
				}
				if (entries)
					companyStorage = await runCompanyStorageDeletions(
						entries,
						{
							list: async (bucket, prefix) => {
								const { data, error } = await client.storage
									.from(bucket)
									.list(prefix.slice(0, -1), { limit: 100 }, workerSignal);
								if (error || !Array.isArray(data)) throw new Error("Storage listing failed");
								return data.map((item) => (item.id === null ? `${item.name}/` : item.name));
							},
							remove: async (bucket, paths) => {
								const { error } = await client.storage.from(bucket).remove(paths, workerSignal);
								if (error) throw new Error("Storage object removal failed");
							},
							complete: async (entry, message) => {
								const { error } = await withAbortSignal(
									client.rpc("qorpera_complete_company_storage_deletion", {
										p_bucket: entry.bucket,
										p_path: entry.path,
										p_error: message ?? null,
									}),
									workerSignal,
								);
								if (error) throw new Error("Company storage cleanup completion failed");
							},
						},
						{ budgetMs: Math.min(35_000, remainingMs()), concurrency: 12 },
					);
			}

			const gatewayUrl = Deno.env.get("QORPERA_OBJECT_GATEWAY_URL")?.replace(/\/$/, "");
			const gatewayControlToken = Deno.env.get("QORPERA_OBJECT_GATEWAY_CONTROL_TOKEN")?.trim();
			// WHY: Keep folder-v2 GC inside 45 s of the shared 110 s run budget and mark budget skips as deferred rather than disabled.
			let folderObjects: FolderObjectGcResult | { error: true } | { deferred: true };
			const folderBudgetMs = Math.min(45_000, remainingMs());
			if (folderBudgetMs <= 2_000) {
				folderObjects = { deferred: true };
			} else {
				const folderPhaseDeadline = Date.now() + folderBudgetMs;
				try {
					folderObjects = await runFolderObjectGc(
						{
							enabled: async () => {
								if (!gatewayUrl || !gatewayControlToken) return false;
								const { data, error } = await withAbortSignal(
									client.rpc("qorpera_folder_gc_enabled"),
									workerSignal,
								);
								if (error || typeof data !== "boolean") throw new Error("Folder object cleanup switch is unreadable");
								return data;
							},
							sweep: async (limit) => {
								const { data, error } = await withAbortSignal(
									client.rpc("qorpera_folder_sweep_upload_intents", { p_limit: limit }),
									workerSignal,
								);
								if (error || !Number.isSafeInteger(data)) throw new Error("Folder upload intent sweep failed");
								return data as number;
							},
							claim: async (limit, leaseId) => {
								const { data, error } = await withAbortSignal(
									client.rpc("qorpera_folder_claim_object_gc", {
										p_limit: limit,
										p_lease: leaseId,
									}),
									workerSignal,
								);
								if (error) throw new Error("Folder object cleanup claim failed");
								return data;
							},
							collect: async (object, phaseSignal) => {
								const callBudgetMs = Math.min(20_000, Math.max(0, folderPhaseDeadline - Date.now()));
								if (callBudgetMs < 500 || workerSignal.aborted || phaseSignal?.aborted) return "busy";
								const parentSignal = phaseSignal ? AbortSignal.any([workerSignal, phaseSignal]) : workerSignal;
								return withTimeoutScope(
									callBudgetMs,
									async (signal) => {
										let response: Response;
										try {
											response = await fetch(`${gatewayUrl}/v1/folder-gc/${object.profileId}/${object.sha256}`, {
												method: "DELETE",
												headers: {
													authorization: `Bearer ${gatewayControlToken}`,
													"x-qorpera-gc-lease-id": object.leaseId,
													[TRACEPARENT_HEADER]: traceparent,
												},
												redirect: "error",
												signal,
											});
										} catch {
											return "busy";
										}
										if (response.status === 503) {
											void response.body?.cancel().catch(() => undefined);
											return "busy";
										}
										if (!response.ok) {
											void response.body?.cancel().catch(() => undefined);
											throw new Error("Folder object cleanup failed");
										}
										let payload: unknown;
										try {
											payload = await readBoundedJson(response, GATEWAY_RESPONSE_MAX_BYTES, {
												signal,
												ignoreContentLength: response.headers.has("content-encoding"),
											});
										} catch {
											if (signal.aborted) return "busy";
											throw new Error("Folder object cleanup answer is invalid");
										}
										const outcome =
											payload && typeof payload === "object" && !Array.isArray(payload)
												? (payload as { outcome?: unknown }).outcome
												: undefined;
										if (outcome !== "removed" && outcome !== "restored" && outcome !== "stale")
											throw new Error("Folder object cleanup answer is invalid");
										return outcome;
									},
									parentSignal,
								);
							},
						},
						crypto.randomUUID(),
						{ sweep: 100, claim: 100, budgetMs: folderBudgetMs, concurrency: 3 },
					);
				} catch {
					folderObjects = { error: true };
				}
			}

			const finalizeDeletion = async (input: {
				authorizationId: string;
				profileId: string;
				sha256: string;
				bytes: number;
				backend: "nas-object-gateway" | "supabase-storage";
			}): Promise<void> => {
				const { error } = await withAbortSignal(
					client.rpc("qorpera_finalize_profile_object_deletion", {
						p_authorization_id: input.authorizationId,
						p_profile_id: input.profileId,
						p_sha256: input.sha256,
						p_bytes: input.bytes,
						p_backend: input.backend,
					}),
					workerSignal,
				);
				if (error) throw new Error("Object deletion finalization failed");
			};
			const removeAuthorizedSupabaseObject = async (input: {
				authorizationId: string;
				profileId: string;
				sha256: string;
				bytes: number;
				path: string;
			}): Promise<void> => {
				const { error } = await client.storage.from(OBJECT_BUCKET).remove([input.path], workerSignal);
				if (error) throw new Error("Storage object removal failed");
				await finalizeDeletion({ ...input, backend: "supabase-storage" });
			};
			const removeAuthorizedNasObject = async (input: {
				authorizationId: string;
				profileId: string;
				sha256: string;
				bytes: number;
				path: string;
			}): Promise<void> => {
				if (!gatewayUrl || !gatewayControlToken) throw new Error("NAS object cleanup is not configured");
				await withTimeoutScope(
					Math.min(15_000, Math.max(1_000, remainingMs())),
					async (signal) => {
						const response = await fetch(`${gatewayUrl}/v1/profile-objects/${input.path}`, {
							method: "DELETE",
							headers: {
								authorization: `Bearer ${gatewayControlToken}`,
								"x-qorpera-deletion-authorization-id": input.authorizationId,
								"x-qorpera-object-bytes": String(input.bytes),
								[TRACEPARENT_HEADER]: traceparent,
							},
							redirect: "error",
							signal,
						});
						void response.body?.cancel().catch(() => undefined);
						if (!response.ok) throw new Error("NAS object removal failed");
					},
					workerSignal,
				);
			};

			let reconciliationFailed = 0;
			if (remainingMs() > 2_000) {
				const { data: pendingDeletions, error: pendingDeletionError } = await withAbortSignal(
					client.rpc("qorpera_list_authorized_profile_object_deletions", { p_limit: 100 }),
					workerSignal,
				);
				if (pendingDeletionError) {
					reconciliationFailed = 1;
				} else {
					try {
						await reconcileAuthorizedArtifactGcWorkerObjects(
							parseAuthorizedArtifactGcWorkerObjects(pendingDeletions),
							async (object) => {
								try {
									if (object.backend === "supabase-storage") await removeAuthorizedSupabaseObject(object);
									else if (object.backend === "nas-object-gateway") await removeAuthorizedNasObject(object);
								} catch {
									reconciliationFailed += 1;
								}
							},
							{ budgetMs: Math.min(30_000, remainingMs()), concurrency: 12 },
						);
					} catch {
						reconciliationFailed += 1;
					}
				}
			}

			const storage: ArtifactGcStorageProvider = createRoutedArtifactGcStorageProvider({
				concurrency: 12,
				hasBudget: () => remainingMs() > 2_000 && !workerSignal.aborted,
				removeSupabase: async (object, gcLeaseId) => {
					const { data, error } = await withAbortSignal(
						client.rpc("qorpera_authorize_profile_object_deletion", {
							p_profile_id: object.path.slice(0, 36),
							p_sha256: object.sha256,
							p_bytes: object.bytes,
							p_backend: "supabase-storage",
							p_lease_id: gcLeaseId,
						}),
						workerSignal,
					);
					if (error || !data || typeof data !== "object" || Array.isArray(data)) {
						throw new Error("Storage object deletion authorization failed");
					}
					const authorization = data as Record<string, unknown>;
					if (authorization.state === "completed") return;
					if (typeof authorization.authorization_id !== "string") {
						throw new Error("Storage object deletion authorization was invalid");
					}
					await removeAuthorizedSupabaseObject({
						authorizationId: authorization.authorization_id,
						profileId: object.path.slice(0, 36),
						sha256: object.sha256,
						bytes: object.bytes,
						path: object.path,
					});
				},
				removeNas: async (object, gcLeaseId) => {
					if (!gatewayUrl || !gatewayControlToken) throw new Error("NAS object cleanup is not configured");
					await withTimeoutScope(
						Math.min(15_000, Math.max(1_000, remainingMs())),
						async (signal) => {
							const response = await fetch(`${gatewayUrl}/v1/profile-objects/${object.path}`, {
								method: "DELETE",
								headers: {
									authorization: `Bearer ${gatewayControlToken}`,
									"x-qorpera-gc-lease-id": gcLeaseId,
									"x-qorpera-object-bytes": String(object.bytes),
									[TRACEPARENT_HEADER]: traceparent,
								},
								redirect: "error",
								signal,
							});
							void response.body?.cancel().catch(() => undefined);
							if (!response.ok) throw new Error("NAS object removal failed");
						},
						workerSignal,
					);
				},
			});

			let deletedProfileObjects: {
				claimed: number;
				completed: number;
				failed: number;
				claimError?: true;
				invalid?: true;
				deferred?: true;
			} = { claimed: 0, completed: 0, failed: 0 };
			if (remainingMs() <= 5_000) {
				deletedProfileObjects = { ...deletedProfileObjects, deferred: true };
			} else {
				const deletedProfileLeaseId = crypto.randomUUID();
				const deletedProfileLimit = Math.min(100, Math.max(1, Math.floor(remainingMs() / 500)));
				const { data: deletedProfileClaim, error: deletedProfileClaimError } = await withAbortSignal(
					client.rpc("qorpera_claim_deleted_profile_object_gc", {
						p_limit: deletedProfileLimit,
						p_lease_id: deletedProfileLeaseId,
					}),
					workerSignal,
				);
				if (deletedProfileClaimError) {
					deletedProfileObjects = { ...deletedProfileObjects, claimError: true };
				} else {
					let deletedProfileJob;
					let claimInvalid = false;
					try {
						deletedProfileJob = parseCompanyObjectGcWorkerJob(deletedProfileClaim);
					} catch {
						claimInvalid = true;
						deletedProfileObjects = { ...deletedProfileObjects, invalid: true };
					}
					if (!claimInvalid) {
						const deletedProfileStore: CompanyObjectGcWorkerStore = {
							renewLease: async (job) => {
								const { error } = await withAbortSignal(
									client.rpc("qorpera_renew_deleted_profile_object_gc", {
										p_profile_id: job.profileId,
										p_lease_id: job.leaseId,
										p_object_sha256s: job.objects.map((object) => object.sha256),
									}),
									workerSignal,
								);
								if (error) throw new Error("Deleted profile object cleanup lease renewal failed");
							},
							complete: async (job) => {
								const { error } = await withAbortSignal(
									client.rpc("qorpera_complete_deleted_profile_object_gc", {
										p_profile_id: job.profileId,
										p_lease_id: job.leaseId,
										p_object_sha256s: job.objects.map((object) => object.sha256),
									}),
									workerSignal,
								);
								if (error) throw new Error("Deleted profile object cleanup completion failed");
							},
							release: async (job) => {
								const { error } = await withAbortSignal(
									client.rpc("qorpera_release_deleted_profile_object_gc_v2", {
										p_profile_id: job.profileId,
										p_lease_id: job.leaseId,
									}),
									workerSignal,
								);
								if (error) throw new Error("Deleted profile object cleanup release failed");
							},
						};
						deletedProfileObjects = await runCompanyObjectGcWorkerJob(
							deletedProfileJob,
							storage,
							deletedProfileStore,
						);
					}
				}
			}

			let memberChatImages: MemberChatImageGcResult | { error: true } | { deferred: true };
			const memberChatImageBudgetMs = Math.min(25_000, remainingMs());
			if (memberChatImageBudgetMs <= 2_000 || workerSignal.aborted) {
				memberChatImages = { deferred: true };
			} else {
				try {
					memberChatImages = await runMemberChatImageGc(
						{
							claim: async (limit) => {
								const { data, error } = await withAbortSignal(
									client.rpc("qorpera_claim_member_chat_image_gc", { p_limit: limit }),
									workerSignal,
								);
								if (error) throw new Error("Member chat image cleanup claim failed");
								return data;
							},
							remove: async (paths) => {
								const { error } = await client.storage.from("qorpera-member-chat-images").remove(paths, workerSignal);
								if (error) throw new Error("Member chat image removal failed");
							},
							complete: async (paths) => {
								const { data, error } = await withAbortSignal(
									client.rpc("qorpera_complete_member_chat_image_gc", {
										p_object_names: paths,
									}),
									workerSignal,
								);
								if (error || !Number.isSafeInteger(data)) throw new Error("Member chat image cleanup completion failed");
								return data as number;
							},
						},
						{ limit: 100, batchSize: 25, budgetMs: memberChatImageBudgetMs },
					);
				} catch {
					memberChatImages = { error: true };
				}
			}

			return jsonResponse({
				deletedProfileObjects,
				companyStorage,
				folderObjects,
				memberChatImages,
				...(reconciliationFailed > 0 ? { reconciliationFailed } : {}),
			});
		},
		request.signal,
	);
}));
