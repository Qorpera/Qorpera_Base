import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HttpCloudCompanyPathControl } from "../src/cloud-company-path-control.ts";
import type { CloudCompanyPathControl } from "../src/cloud-company-path-gateway.ts";
import { CloudNativeCompanyRuntime } from "../src/cloud-native-company-runtime.ts";
import { NATIVE_HOST_CALLS, NativeHostDispatch } from "../src/cloud-native-host-dispatch.ts";
import type { NativeCompanyExecutionRequest, NativeProviderControlPlane } from "../src/cloud-native-provider-host.ts";
import type { CloudNativeToolOperationControlPlane } from "../src/cloud-native-tool-operations.ts";
import { CLOUD_RUNTIME_NATIVE_BINARY_SHA256 } from "../src/cloud-runtime-bundle.generated.ts";
import * as runtimeBundle from "../src/cloud-runtime-bundle.ts";
import { prepareSurfaceCodingWorkspace } from "../src/cloud-surface-coding-tools.ts";
import {
	completeSurfaceSessionOpenChanges,
	createSurfaceSessionOwnOverlay,
	parseSurfaceSessionOpenChanges,
	SURFACE_SESSION_CHANGE_PAGE_CHARS,
	SURFACE_SESSION_CHANGES_LISTED,
	type SurfaceSessionChangePageReader,
} from "../src/cloud-surface-preview-overlay.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";
import { nativeCompanyContextFixture } from "./fixtures/native-company-context-fixture.ts";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const WAITING_CHANGES = 13;
const INLINE_CHANGES = 2;
const PAGE_CHARS = 48_000;

function storedChange(path: string, content: string, base: string | null = null): string {
	return JSON.stringify({ patchManifest: [{ op: "write_text", path, content }], baseFiles: { [path]: base } });
}

function pagesOf(stored: ReadonlyMap<string, string>): {
	readonly reader: SurfaceSessionChangePageReader;
	readonly asked: { changeId: string; offset: number; limit: number }[];
} {
	const asked: { changeId: string; offset: number; limit: number }[] = [];
	const order = [...stored.keys()];
	return {
		asked,
		reader: async (request) => {
			asked.push({ ...request });
			const text = stored.get(request.changeId);
			if (text === undefined) {
				return { schema: "qorpera.native-surface-session-change/v1", changeId: request.changeId, found: false };
			}
			const chars = Array.from(text);
			const at = order.indexOf(request.changeId);
			return {
				schema: "qorpera.native-surface-session-change/v1",
				changeId: request.changeId,
				found: true,
				seq: at + 1,
				title: `Waiting change ${at + 1}`,
				summary: `Summary ${at + 1}`,
				status: "staged",
				optionGroupKey: null,
				optionGroupTitle: null,
				previewBaseChangeIds: [],
				nextChangeId: order[at + 1] ?? null,
				totalChars: chars.length,
				sha256: createHash("sha256").update(text).digest("hex"),
				offset: request.offset,
				text: chars.slice(request.offset, request.offset + request.limit).join(""),
			};
		},
	};
}

function cutChange(changeId: string, seq: number, paths: readonly string[], pathsTruncated = false) {
	return {
		changeId,
		seq,
		title: `Waiting change ${seq}`,
		summary: "",
		kind: "folder_patch",
		status: "staged",
		affectedPaths: [...paths],
		previewBaseChangeIds: [],
		truncated: true,
		pathsTruncated,
	};
}

function pagePath(index: number): string {
	return `pages/page-${String(index).padStart(2, "0")}.md`;
}

function pageText(index: number): string {
	const label = `PAGE-${String(index).padStart(2, "0")}`;
	const head = `${label} START\n`;
	const tail = `${label} END\n`;
	const size = index === 7 ? 60_000 : 400;
	const line = "one made-up line of a waiting page\n";
	const filler = line.repeat(Math.ceil(size / line.length)).slice(0, size - head.length - tail.length - 1);
	return `${head}${filler}\n${tail}`;
}

describe("an interface session reads its own waiting changes back", () => {
	it("serves every waiting file through company_read when the turn read could only carry two of thirteen changes", async () => {
		const tempRoot = await mkdtemp(join(tmpdir(), "qorpera-surface-waiting-read-test-"));
		const rpcFixture = fileURLToPath(new URL("./fixtures/codex-boundary-rpc-fixture.cjs", import.meta.url));
		const binarySha256 = createHash("sha256")
			.update(await readFile(process.execPath))
			.digest("hex");
		const assertBundle = runtimeBundle.assertCloudRuntimeBundle;
		const bundleSpy = vi
			.spyOn(runtimeBundle, "assertCloudRuntimeBundle")
			.mockImplementation((identity) => assertBundle(identity, CLOUD_RUNTIME_NATIVE_BINARY_SHA256));

		try {
			const f = nativeCompanyContextFixture();
			f.context = {
				...f.context,
				agentKind: "cofounder",
				identity: { ...f.context.identity, sessionId: null },
			};
			f.authority = {
				...f.authority,
				identity: { ...f.authority.identity, sessionId: null },
			};
			const surfaceId = randomUUID();
			const sessionId = randomUUID();
			const leaseToken = randomUUID();
			const wake = {
				schema: "qorpera.wake-envelope/v1",
				id: randomUUID(),
				runId: f.context.identity.runId,
				kind: "agent",
				companyId: f.context.identity.companyId,
				environmentId: f.context.identity.environmentId,
				staffAgentId: f.context.identity.staffAgentId,
				requesterUserId: f.context.identity.requesterUserId,
				actorStaffId: null,
				actorUserId: null,
				audience: {
					kind: f.context.identity.audienceKind,
					userId: f.context.identity.audienceUserId,
					sessionId: null,
				},
				source: {
					kind: "surface-session",
					id: sessionId,
					occurrenceKey: `surface-session:${sessionId}:${leaseToken}`,
				},
				policy: {
					schema: "qorpera.wake-policy/v1",
					kind: "agent",
					initial: "forbidden",
					final: "forbidden",
					silenceAllowed: true,
					maxPublicSends: 0,
				},
				time: {
					utc: "2026-09-02T08:00:00.000000Z",
					local: "2026-09-02T10:00:00.000000",
					timeZone: "Europe/Copenhagen",
				},
				pins: {
					companySnapshotId: null,
					companySeq: 1,
					staffVersion: f.context.identity.staffVersion,
					wakeSchema: "qorpera.wake-envelope/v1",
					runtimeBundleVersion: null,
				},
				routine: null,
				payload: {
					schema: "qorpera.surface-session-wake/v1",
					surfaceSessionId: sessionId,
					surfaceId,
					profileId: f.context.identity.companyId,
					surfaceSlug: "identity",
					sourceKind: "folder",
					originKind: "member",
					memberInitiated: true,
					leaseToken,
				},
				parentRunId: null,
				causal: { rootId: randomUUID(), agentIds: [f.context.identity.staffAgentId] },
			};

			const waiting = Array.from({ length: WAITING_CHANGES }, (_, at) => {
				const index = at + 1;
				const path = pagePath(index);
				return {
					changeId: randomUUID(),
					seq: index,
					title: `Page ${index}`,
					path,
					stored: JSON.stringify({
						patchManifest: [{ op: "write_text", path, content: pageText(index) }],
						baseFiles: { [path]: null },
					}),
				};
			});
			const sessionOpenChanges = waiting.map((change) => {
				const meta = {
					changeId: change.changeId,
					seq: change.seq,
					title: change.title,
					summary: "",
					kind: "folder_patch",
					status: "staged",
					parentSha: null,
					headSha: null,
					affectedPaths: [change.path],
					previewBaseChangeIds: [],
					optionGroupKey: null,
					optionGroupTitle: null,
					actionKind: null,
				};
				return change.seq <= INLINE_CHANGES
					? { ...meta, ...(JSON.parse(change.stored) as Record<string, unknown>) }
					: { ...meta, truncated: true, pathsTruncated: false };
			});

			let nativeAdmission: Record<string, unknown> | undefined;
			const changeReads: Record<string, unknown>[] = [];
			const completions: Record<string, unknown>[] = [];
			const control = {
				describeToolAuthority: vi.fn(async () => structuredClone(f.authority)),
				beginToolOperation: vi.fn<CloudNativeToolOperationControlPlane["beginToolOperation"]>(async () => {
					throw new Error("No generic effects expected");
				}),
				completeToolOperation: vi.fn<CloudNativeToolOperationControlPlane["completeToolOperation"]>(async () => {
					throw new Error("No generic effects expected");
				}),
				completeFolderToolOperation: vi.fn<
					NonNullable<CloudNativeToolOperationControlPlane["completeFolderToolOperation"]>
				>(async () => {
					throw new Error("No folder writes expected");
				}),
				sendMessage: vi.fn<NativeProviderControlPlane["sendMessage"]>(async () => {
					throw new Error("No public chat messages expected");
				}),
				appendInteractionRequest: vi.fn<NonNullable<NativeProviderControlPlane["appendInteractionRequest"]>>(
					async () => {
						throw new Error("No cards expected");
					},
				),
			};

			const pathCall: CloudCompanyPathControl["call"] = async (method, args, signal) => {
				if (method === "qorpera_company_machines_available") return false;
				if (method === "qorpera_company_home_available")
					return { schema: "qorpera.company-home/v1", available: false };
				if (method === "qorpera_record_runtime_observation_batch") {
					const batch = args.p_observations as { attemptId: string; phase: string }[];
					return {
						schema: "qorpera.runtime-observation-batch-receipt/v1",
						runId: f.binding.runId,
						receipts: batch.map((observation) => ({
							schema: "qorpera.runtime-observation-receipt/v1",
							runId: f.binding.runId,
							attemptId: observation.attemptId,
							phase: observation.phase,
							ingestedAt: new Date().toISOString(),
							replayed: false,
						})),
					};
				}
				if (method === "qorpera_folder_read") {
					return { schema: "qorpera.folder-read/v1", asOfSeq: 1, found: false, entry: null };
				}
				if (method === "qorpera_folder_list") {
					return { schema: "qorpera.folder-list/v1", asOfSeq: 1, entries: [], next: null };
				}
				if (method === "qorpera_folder_record_release") {
					return {
						schema: "qorpera.folder-release/v1",
						releaseId: args.p_release_id,
						reads: (args.p_reads as unknown[]).length,
						replay: false,
					};
				}
				if (method === "qorpera_begin_native_company_execution_v3") {
					nativeAdmission = {
						runId: f.binding.runId,
						jobId: f.binding.jobId,
						leaseId: f.binding.leaseId,
						binarySha256: args.p_binary_sha256,
						runtimeBundleSha256: args.p_runtime_bundle_sha256,
						reasoningPolicySha256: args.p_reasoning_policy_sha256,
						reasoningEffort: "low",
						toolCatalogSha256: createHash("sha256")
							.update(args.p_tool_catalog_text as string)
							.digest("hex"),
					};
					return { schema: "qorpera.native-company-execution-admission/v1", ...nativeAdmission };
				}
				if (method === "qorpera_bind_native_company_context") {
					return {
						schema: "qorpera.native-company-execution-start/v1",
						...nativeAdmission,
						contextSha256: args.p_context_sha256,
						contextBytes: args.p_context_bytes,
					};
				}
				if (method === "qorpera_describe_company_run_context") return structuredClone(f.context);
				if (method === "qorpera_read_native_wake") return structuredClone(wake);
				if (method === "qorpera_assert_company_path_reads") return null;
				if (method === "qorpera_check_native_run") return await control.describeToolAuthority();
				if (method === "qorpera_fence_native_context") {
					const authority = await control.describeToolAuthority();
					const receipt = await pathCall(
						"qorpera_record_native_context_view",
						{ p_environment_id: args.p_environment_id, p_binding: args.p_binding, p_view: args.p_view },
						signal,
					);
					return { schema: "qorpera.native-context-fence/v1", authority, receipt, kept: args.p_paths };
				}
				if (method === "qorpera_record_native_context_view") {
					return {
						schema: "qorpera.native-context-view-receipt/v1",
						viewId: randomUUID(),
						requestId: (args.p_view as Record<string, unknown>).requestId,
						sha256: "b".repeat(64),
						ordinal: 1,
					};
				}
				if (method === "qorpera_native_surface_read_session_turn") {
					return {
						sessionId,
						surfaceId,
						surfaceSlug: "identity",
						surfaceTitle: "Identity",
						sourceKind: "folder",
						prompt: "Correct page seven, keep the rest as it is.",
						state: "queued",
						repositoryKey: null,
						folderRoot: "identity",
						briefSummary: "Global visual identity",
						explorationVariantLabel: null,
						originKind: "member",
						originRef: null,
						baseSha: null,
						branchHeadSha: null,
						conflictPaths: [],
						sessionOpenChanges,
					};
				}
				if (method === "qorpera_native_surface_read_session_change") {
					changeReads.push(args);
					const change = waiting.find((item) => item.changeId === args.p_change_id);
					if (!change) {
						return {
							schema: "qorpera.native-surface-session-change/v1",
							changeId: args.p_change_id,
							found: false,
						};
					}
					const offset = args.p_offset as number;
					const chars = Array.from(change.stored);
					return {
						schema: "qorpera.native-surface-session-change/v1",
						changeId: change.changeId,
						found: true,
						totalChars: chars.length,
						sha256: createHash("sha256").update(change.stored).digest("hex"),
						offset,
						text: chars.slice(offset, offset + (args.p_limit as number)).join(""),
					};
				}
				if (method === "qorpera_native_surface_session_images") {
					return {
						schema: "qorpera.native-surface-session-images/v1",
						sessionId,
						latestMemberMessageId: null,
						messages: [],
					};
				}
				if (method === "qorpera_native_surface_complete_turn") {
					completions.push(args);
					return { id: sessionId, state: args.p_state };
				}
				if (method === "qorpera_native_surface_renew_lease") return { renewed: true };
				throw new Error(`Unexpected RPC: ${method}`);
			};

			const evidencePath = join(tempRoot, "evidence.json");
			const identityRoot = join(tempRoot, "identity");
			await mkdir(join(identityRoot, "codex"), { recursive: true, mode: 0o700 });
			await writeFile(join(identityRoot, "codex", "auth.json"), '{"tokens":{"access_token":"SYNTHETIC_SECRET"}}', {
				mode: 0o600,
			});

			const runtime = new CloudNativeCompanyRuntime({
				controlPlane: control,
				pathControl: { call: pathCall },
				command: [process.execPath, rpcFixture, "company-surface-waiting-read", evidencePath],
				binarySha256,
				timeoutMs: 10_000,
				surfaceFirst: true,
				folderBytes: () => ({
					put: async () => {
						throw new Error("No folder writes expected");
					},
					get: async () => {
						throw new Error("No saved file bytes expected");
					},
					range: async () => {
						throw new Error("No saved file bytes expected");
					},
				}),
			});

			const request: NativeCompanyExecutionRequest = {
				runtime: "company-path-v1",
				authority: {
					...f.binding,
					encryptedCapsuleReference: `native-capsule/${f.binding.credentialCapsuleId}`,
					attestationPolicySha256: "a".repeat(64),
					expiresAt: "2099-08-28T12:00:00Z",
				},
				job: {
					jobId: f.binding.jobId,
					jobType: "agent_turn",
					requiredCapability: "agent_turn",
					attemptCount: 1,
					payload: {},
				},
			};

			await runtime.execute(request, identityRoot, new AbortController().signal);

			const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as { outputs: { output: string }[] };
			const [first, last, inline] = evidence.outputs.map((output) => {
				const result = JSON.parse(output.output) as { content: { text: string } };
				return JSON.parse(result.content.text) as Record<string, unknown>;
			});
			expect(first).toMatchObject({
				path: "identity/pages/page-07.md",
				kind: "file",
				offset: 0,
				totalBytes: 60_000,
			});
			expect(first?.text).toMatch(/^PAGE-07 START\n/);
			expect(first?.nextOffset).toBe(first?.bytesRead);
			expect(last).toMatchObject({ kind: "file", totalBytes: 60_000, nextOffset: null });
			expect(last?.text).toMatch(/PAGE-07 END\n$/);
			expect(inline).toMatchObject({ path: "identity/pages/page-01.md", kind: "file", totalBytes: 400 });

			const cutChanges = waiting.slice(INLINE_CHANGES);
			expect(changeReads).toEqual(
				cutChanges.flatMap((change) =>
					Array.from({ length: Math.ceil(Array.from(change.stored).length / PAGE_CHARS) }, (_, page) => ({
						p_profile_id: f.context.identity.companyId,
						p_session_id: sessionId,
						p_lease_token: leaseToken,
						p_change_id: change.changeId,
						p_offset: page * PAGE_CHARS,
						p_limit: PAGE_CHARS,
					})),
				),
			);
			expect(changeReads).toHaveLength(cutChanges.length + 1);

			const brief = JSON.stringify(evidence);
			expect(brief).toContain("already reflect this session's staged files");
			expect(brief).not.toContain("could not be loaded");
			expect(completions).toEqual([expect.objectContaining({ p_state: "ready" })]);
		} finally {
			bundleSpy.mockRestore();
			await rm(tempRoot, { recursive: true, force: true });
		}
	});
});

describe("filling in the waiting changes a turn read had to cut", () => {
	const signal = new AbortController().signal;

	it("joins pieces counted in characters, so letters outside ASCII and emoji at a piece's edge arrive whole", async () => {
		const changeId = randomUUID();
		const content = `${"æ".repeat(SURFACE_SESSION_CHANGE_PAGE_CHARS - 60)}🧘 fokus og ro 🧘${"ø".repeat(70_000)}\nslut`;
		const pages = pagesOf(new Map([[changeId, storedChange("pages/fokus.md", content, "gammel tekst")]]));
		const [whole] = await completeSurfaceSessionOpenChanges(
			parseSurfaceSessionOpenChanges([cutChange(changeId, 1, [], true)]),
			pages.reader,
			signal,
		);
		expect(whole?.patchManifest).toEqual([{ op: "write_text", path: "pages/fokus.md", content }]);
		expect(whole?.baseFiles).toEqual({ "pages/fokus.md": "gammel tekst" });
		expect(whole?.affectedPaths).toEqual(["pages/fokus.md"]);
		expect(whole).not.toHaveProperty("truncated");
		expect(whole).not.toHaveProperty("pathsTruncated");
		expect(pages.asked.map((page) => page.offset)).toEqual([
			0,
			SURFACE_SESSION_CHANGE_PAGE_CHARS,
			2 * SURFACE_SESSION_CHANGE_PAGE_CHARS,
		]);

		const overlay = createSurfaceSessionOwnOverlay({
			folderRoot: "strategy",
			sessionOpenChanges: whole ? [whole] : [],
			baseReader: { readText: async () => ({ text: "gammel tekst" }) },
		});
		expect(await overlay?.prepare(signal)).toEqual({ status: "ready", skippedPaths: [] });
		const read = await overlay?.lookup("strategy/pages/fokus.md", signal);
		expect(read?.kind === "file" ? read.content : null).toBe(content);
	});

	it("asks for nothing when every waiting change arrived whole, and never for a change that is not a folder change", async () => {
		const pages = pagesOf(new Map());
		const changes = parseSurfaceSessionOpenChanges([
			{
				changeId: randomUUID(),
				seq: 1,
				title: "Whole",
				kind: "folder_patch",
				status: "staged",
				affectedPaths: ["a.md"],
				patchManifest: [{ op: "write_text", path: "a.md", content: "A" }],
			},
			{ changeId: randomUUID(), seq: 2, title: "Code", kind: "git_range", status: "staged", truncated: true },
		]);
		expect(await completeSurfaceSessionOpenChanges(changes, pages.reader, signal)).toEqual(changes);
		expect(pages.asked).toEqual([]);
	});

	it("leaves a change cut, and says so to the session, when its pieces cannot be read or do not belong together", async () => {
		const gone = randomUUID();
		const moved = randomUUID();
		const failing = randomUUID();
		const huge = randomUUID();
		const fine = randomUUID();
		const stored = new Map([
			[moved, storedChange("pages/moved.md", "m".repeat(60_000))],
			[fine, storedChange("pages/fine.md", "Readable")],
		]);
		const pages = pagesOf(stored);
		const reader: SurfaceSessionChangePageReader = async (request, pageSignal) => {
			if (request.changeId === failing) throw new Error("transport");
			if (request.changeId === huge) {
				return {
					schema: "qorpera.native-surface-session-change/v1",
					changeId: huge,
					found: true,
					totalChars: 4_000_001,
					sha256: "0".repeat(64),
					offset: 0,
					text: "{",
				};
			}
			const page = (await pages.reader(request, pageSignal)) as Record<string, unknown>;
			return request.changeId === moved && request.offset > 0 ? { ...page, sha256: "f".repeat(64) } : page;
		};
		const before = parseSurfaceSessionOpenChanges([
			cutChange(gone, 1, ["pages/gone.md"]),
			cutChange(moved, 2, ["pages/moved.md"]),
			cutChange(failing, 3, ["pages/failing.md"]),
			cutChange(huge, 4, ["pages/huge.md"]),
			cutChange(fine, 5, ["pages/fine.md"]),
		]);
		const after = await completeSurfaceSessionOpenChanges(before, reader, signal);
		expect(after.slice(0, 4)).toEqual(before.slice(0, 4));
		expect(after[4]?.patchManifest).toEqual([{ op: "write_text", path: "pages/fine.md", content: "Readable" }]);

		const overlay = createSurfaceSessionOwnOverlay({
			folderRoot: "strategy",
			sessionOpenChanges: after,
			baseReader: { readText: async () => null },
		});
		const status = await overlay?.prepare(signal);
		expect(status).toEqual({
			status: "ready",
			skippedPaths: [
				"strategy/pages/failing.md",
				"strategy/pages/gone.md",
				"strategy/pages/huge.md",
				"strategy/pages/moved.md",
			],
		});
		const brief = buildSurfaceTurnBrief({
			sessionId: randomUUID(),
			surfaceSlug: "strategy",
			surfaceTitle: "Strategy",
			sourceKind: "folder",
			briefMarkdown: null,
			folderRoot: "strategy",
			sessionOpenChanges: after,
			sessionOverlayStatus: status?.status ?? null,
			sessionOverlaySkippedPaths: status?.skippedPaths ?? null,
		});
		expect(brief).toContain(
			"Except 4 paths that could not be loaded this turn and show the saved file instead: strategy/pages/failing.md, strategy/pages/gone.md, strategy/pages/huge.md, strategy/pages/moved.md. Never rewrite such a file from memory",
		);
		expect(brief.match(/waiting version not loaded this turn/g)).toHaveLength(4);
		expect(brief).toMatch(/Waiting change 5 · paths: pages\/fine\.md\n/);
	});

	function fortyWaiting(lastListedWhole: boolean) {
		const stored = new Map<string, string>();
		const ids = Array.from({ length: 40 }, (_, at) => {
			const changeId = randomUUID();
			stored.set(changeId, storedChange(`pages/p${at + 1}.md`, `Waiting page ${at + 1}`));
			return changeId;
		});
		const listed = parseSurfaceSessionOpenChanges(
			ids.slice(0, SURFACE_SESSION_CHANGES_LISTED).map((changeId, at) =>
				(at === SURFACE_SESSION_CHANGES_LISTED - 1 ? !lastListedWhole : at % 3 === 0)
					? cutChange(changeId, at + 1, [`pages/p${at + 1}.md`])
					: {
							...cutChange(changeId, at + 1, [`pages/p${at + 1}.md`]),
							truncated: false,
							...(JSON.parse(stored.get(changeId) ?? "{}") as Record<string, unknown>),
						},
			),
		);
		return { stored, ids, listed };
	}

	it("follows on from the last change the turn listed, so the thirty-third waiting change and later ones are read too", async () => {
		for (const lastListedWhole of [true, false]) {
			const { stored, ids, listed } = fortyWaiting(lastListedWhole);
			expect(listed).toHaveLength(SURFACE_SESSION_CHANGES_LISTED);
			expect(Boolean(listed.at(-1)?.patchManifest)).toBe(lastListedWhole);
			const pages = pagesOf(stored);
			const all = await completeSurfaceSessionOpenChanges(listed, pages.reader, signal);
			expect(all.map((change) => change.changeId)).toEqual(ids);
			expect(all.map((change) => change.seq)).toEqual(ids.map((_, at) => at + 1));
			expect(all.every((change) => change.patchManifest?.length === 1 && !change.truncated)).toBe(true);
			expect(all[39]).toMatchObject({
				title: "Waiting change 40",
				summary: "Summary 40",
				kind: "folder_patch",
				status: "staged",
				affectedPaths: ["pages/p40.md"],
				patchManifest: [{ op: "write_text", path: "pages/p40.md", content: "Waiting page 40" }],
			});
			expect(pages.asked.filter((page) => page.limit === 1)).toEqual(
				lastListedWhole ? [{ changeId: ids[31], offset: 0, limit: 1 }] : [],
			);

			const overlay = createSurfaceSessionOwnOverlay({
				folderRoot: "strategy",
				sessionOpenChanges: all,
				baseReader: { readText: async () => null },
			});
			expect(await overlay?.prepare(signal)).toEqual({ status: "ready", skippedPaths: [] });
			const read = await overlay?.lookup("strategy/pages/p40.md", signal);
			expect(read?.kind === "file" ? read.content : null).toBe("Waiting page 40");
		}
	});

	it("tells the session its waiting files are not all known when the changes past the listed ones cannot be read", async () => {
		const { stored, ids, listed } = fortyWaiting(true);
		const pages = pagesOf(stored);
		const failingAt = async (failing: string) =>
			completeSurfaceSessionOpenChanges(
				listed,
				async (request, pageSignal) => {
					if (request.changeId === failing && (failing !== ids[31] || request.limit === 1))
						throw new Error("transport");
					return pages.reader(request, pageSignal);
				},
				signal,
			);
		const briefOf = async (changes: Awaited<ReturnType<typeof failingAt>>) => {
			const overlay = createSurfaceSessionOwnOverlay({
				folderRoot: "strategy",
				sessionOpenChanges: changes,
				baseReader: { readText: async () => null },
			});
			const status = await overlay?.prepare(signal);
			expect(status).toEqual({ status: "truncated", skippedPaths: [] });
			return buildSurfaceTurnBrief({
				sessionId: randomUUID(),
				surfaceSlug: "strategy",
				surfaceTitle: "Strategy",
				sourceKind: "folder",
				briefMarkdown: null,
				folderRoot: "strategy",
				sessionOpenChanges: changes,
				sessionOverlayStatus: status?.status ?? null,
				sessionOverlaySkippedPaths: status?.skippedPaths ?? null,
			});
		};
		const warning =
			"Some of them could not be loaded this turn, so `company_read` under `strategy/` shows the saved files, not your waiting versions. Never rewrite such a file from memory";

		const noPointer = await failingAt(ids[31] ?? "");
		expect(noPointer).toHaveLength(SURFACE_SESSION_CHANGES_LISTED);
		expect(noPointer.at(-1)).toMatchObject({
			changeId: ids[31],
			seq: 32,
			title: "Waiting change 32",
			truncated: true,
			pathsTruncated: true,
			patchManifest: null,
		});
		expect(await briefOf(noPointer)).toContain(warning);

		const brokenAt36 = await failingAt(ids[35] ?? "");
		expect(brokenAt36.map((change) => change.changeId)).toEqual(ids.slice(0, 36));
		expect(brokenAt36.slice(0, 35).every((change) => change.patchManifest?.length === 1)).toBe(true);
		expect(brokenAt36[35]).toMatchObject({ changeId: ids[35], seq: 36, truncated: true, pathsTruncated: true });
		const brief = await briefOf(brokenAt36);
		expect(brief).toContain(warning);
		expect(brief.match(/waiting version not loaded this turn/g)).toHaveLength(1);
	});

	it("stops with the turn when the turn is stopped while pieces are being read", async () => {
		const stopped = new AbortController();
		const reader: SurfaceSessionChangePageReader = async () => {
			stopped.abort();
			throw stopped.signal.reason;
		};
		await expect(
			completeSurfaceSessionOpenChanges(
				parseSurfaceSessionOpenChanges([cutChange(randomUUID(), 1, ["a.md"])]),
				reader,
				stopped.signal,
			),
		).rejects.toBe(stopped.signal.reason);
	});
});

describe("a session on a coding machine reads its own waiting changes back", () => {
	const signal = new AbortController().signal;

	async function sessionOn(sessionOpenChanges: ReturnType<typeof parseSurfaceSessionOpenChanges>) {
		const folder = {
			list: vi.fn(async () => ({ entries: [], asOfSeq: 1, next: null })),
			readRange: vi.fn(),
			readText: vi.fn(async () => null),
			read: vi.fn(async () => ({ asOfSeq: 1, entry: null })),
			release: vi.fn(async () => undefined),
		} as unknown as Parameters<typeof prepareSurfaceCodingWorkspace>[0]["folder"];
		const prepared = await prepareSurfaceCodingWorkspace({
			workspaceKind: "surface_folder",
			folder,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "strategy",
				surfaceTitle: "Strategy",
				surfaceKind: "strategy",
				surfaceIcon: "figure:lighthouse",
				surfaceIsGlobal: false,
				surfaceArchetype: "studio",
				folderRoot: "surfaces/strategy",
				briefMarkdown: null,
				fullPrompt: "Correct page seven, keep the rest as it is.",
				sessionOpenChanges,
				stageSurfacePatch: vi.fn(async () => ({ changeId: randomUUID(), seq: 1, openChangeCount: 1 })),
			} as unknown as Parameters<typeof prepareSurfaceCodingWorkspace>[0]["surfaceSession"],
			isClaudeTurn: false,
			newDisk: false,
			signal,
		});
		const tools = prepared.buildTools(
			{
				companyId: randomUUID(),
				environmentId: randomUUID(),
				runId: randomUUID(),
				staffAgentId: "cofounder",
			} as never,
			{ completesFolderCommits: false, execute: vi.fn() } as never,
		);
		const companyRead = tools.find((tool) => tool.name === "company_read");
		if (!companyRead) throw new Error("company_read is not offered");
		const read = async (path: string, offset: number): Promise<Record<string, unknown>> => {
			const result = await companyRead.execute(companyRead.parseArguments({ path, offset, limit: 256 }), {
				callId: "call-1",
				signal,
			} as never);
			if (result.kind !== "text") throw new Error("expected text");
			return JSON.parse(result.value) as Record<string, unknown>;
		};
		return { brief: prepared.turnBrief, read };
	}

	it("gets every waiting page in windows once the cut ones are filled in, and only titles before", async () => {
		const stored = new Map<string, string>();
		const handedOver = Array.from({ length: WAITING_CHANGES }, (_, at) => {
			const index = at + 1;
			const changeId = randomUUID();
			stored.set(changeId, storedChange(pagePath(index), pageText(index)));
			return index <= INLINE_CHANGES
				? {
						...cutChange(changeId, index, [pagePath(index)]),
						truncated: false,
						...(JSON.parse(stored.get(changeId) ?? "{}") as Record<string, unknown>),
					}
				: cutChange(changeId, index, [pagePath(index)]);
		});
		const cut = parseSurfaceSessionOpenChanges(handedOver);

		const before = await sessionOn(cut);
		expect(await before.read("surfaces/strategy/pages/page-07.md", 0)).toMatchObject({ kind: "absent" });
		expect(await before.read("surfaces/strategy/pages/page-01.md", 0)).toMatchObject({ kind: "file" });
		expect(before.brief).toContain("Except 11 paths that could not be loaded this turn");
		expect(before.brief.match(/waiting version not loaded this turn/g)).toHaveLength(11);

		const after = await sessionOn(await completeSurfaceSessionOpenChanges(cut, pagesOf(stored).reader, signal));
		const first = await after.read("surfaces/strategy/pages/page-07.md", 0);
		expect(first).toMatchObject({ kind: "file", offset: 0, totalBytes: 60_000 });
		expect(first.text).toMatch(/^PAGE-07 START\n/);
		const last = await after.read("surfaces/strategy/pages/page-07.md", 59_904);
		expect(last).toMatchObject({ kind: "file", totalBytes: 60_000, nextOffset: null });
		expect(last.text).toMatch(/PAGE-07 END\n$/);
		for (let index = 1; index <= WAITING_CHANGES; index += 1) {
			const page = await after.read(`surfaces/strategy/${pagePath(index)}`, 0);
			expect(page.text, pagePath(index)).toMatch(new RegExp(`^PAGE-${String(index).padStart(2, "0")} START\n`));
		}
		expect(after.brief).toContain("already reflect this session's staged files above.\n");
		expect(after.brief).not.toContain("not loaded this turn");
	});
});

describe("the waiting change's read from the run's host", () => {
	it("reaches SQL through the real path control and the native host's entry point, and its largest piece fits one answer", async () => {
		const origin = "https://project.supabase.example";
		const publishableKey = "sb_publishable_waitingRead0123456789";
		const leaseToken = "L".repeat(43);
		const sent: { url: string; body: Record<string, unknown> }[] = [];
		const changeId = randomUUID();
		const largest = "🧘".repeat(SURFACE_SESSION_CHANGE_PAGE_CHARS);
		const dispatch = new NativeHostDispatch({
			supabaseUrl: origin,
			identity: { computeIdentityId: randomUUID(), credential: "I".repeat(43), publishableKey },
			fetch: async (input, init) => {
				sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
				return Response.json({
					schema: "qorpera.native-surface-session-change/v1",
					changeId,
					found: true,
					totalChars: 3 * SURFACE_SESSION_CHANGE_PAGE_CHARS,
					sha256: "a".repeat(64),
					offset: 0,
					text: largest,
				});
			},
		});
		const { binding } = nativeToolAuthorityFixture();
		dispatch.begin(binding.jobId, { leaseToken, publishableKey });
		const paths = new HttpCloudCompanyPathControl({
			supabaseUrl: origin,
			serviceRoleKey: publishableKey,
			fetch: dispatch.fetch,
		});
		const args = {
			p_profile_id: randomUUID(),
			p_session_id: randomUUID(),
			p_lease_token: randomUUID(),
			p_change_id: changeId,
			p_offset: 0,
			p_limit: SURFACE_SESSION_CHANGE_PAGE_CHARS,
		};
		const answer = (await paths.call(
			"qorpera_native_surface_read_session_change",
			args,
			AbortSignal.timeout(5_000),
		)) as Record<string, unknown>;
		expect(answer.text).toBe(largest);
		expect(NATIVE_HOST_CALLS.get("qorpera_native_surface_read_session_change")).toBe("standard");
		expect(sent).toEqual([
			{
				url: `${origin}/rest/v1/rpc/qorpera_native_host_call`,
				body: {
					p_job_id: binding.jobId,
					p_job_lease_token: leaseToken,
					p_name: "qorpera_native_surface_read_session_change",
					p_args: args,
				},
			},
		]);
	});
});
