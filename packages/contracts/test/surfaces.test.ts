import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	countOpenSurfaceChanges,
	isDirectApplySurface,
	isSurfaceDefaultBranch,
	isSurfaceLinkedDatabaseName,
	isSurfaceOptionGroupKey,
	isSurfaceRepositoryKey,
	isSurfaceRepositorySubpath,
	isSurfaceRuntimeEnvKey,
	isSurfaceSupersedeKey,
	nextSurfaceSessionLifecycleState,
	normalizeSurfaceRepositorySubpath,
	parseCompanyCodeRepositorySummary,
	parsePointToChangeTarget,
	parseStepSurfaceHistoryResult,
	parseStudioPatchOps,
	parseSurfaceAppRuntimeConfig,
	parseSurfaceChangeUnit,
	parseSurfaceCombineTracksResult,
	parseSurfacePreviewCompositionState,
	parseSurfacePreviewFrameState,
	parseSurfaceSession,
	parseSurfaceSessionArtifact,
	parseSurfaceSessionChecksSummary,
	parseSurfaceSessionExternalPr,
	parseSurfaceSessionImages,
	parseSurfaceSessionProgressStep,
	parseSurfaceSummary,
	parseSurfaceWorkspace,
	resolveStudioFolderPath,
	STUDIO_BINARY_MAX_BYTES,
	STUDIO_BINARY_MEDIA_TYPES,
	SURFACE_IMAGE_MAX_TOTAL_BYTES,
	SURFACE_MAX_CHANGE_PATH_CHARS,
	SURFACE_MAX_CHANGE_PATHS,
	SURFACE_MAX_OPTION_GROUP_TITLE_CHARS,
	SURFACE_SESSION_IMAGES_SCHEMA,
	surfaceChangePaths,
} from "../src/surfaces.ts";

describe("surfaces contracts", () => {
	it("keeps the working commit separate from a deployment and never accepts website credentials on the wire", () => {
		const state = {
			surfaceId: randomUUID(),
			mode: "single",
			primary: { status: "live_baseline" },
			compareFrames: [],
		};
		const website = {
			repositoryKey: "acme/marketing",
			repositorySubpath: "landing",
			defaultBranch: "master",
			address: "https://example.test",
			commitSha: "b".repeat(40),
			frame: { previewId: randomUUID(), status: "building" },
			deployed: {
				commitSha: "a".repeat(40),
				deployedAt: "2026-03-15T20:42:00+00:00",
				frame: { previewId: randomUUID(), status: "ready" },
			},
		};
		const parse = (patch: Record<string, unknown>) =>
			parseSurfacePreviewCompositionState({ ...state, website: { ...website, ...patch } }).website;
		expect(parse({})).toMatchObject(website);
		expect(parse({})?.deployed?.frame).toMatchObject({ toggledChangeIds: [], memberPass: null, doorActionUrl: null });
		expect(parse({ frame: null, deployed: null, repositorySubpath: null })).toMatchObject({
			frame: null,
			deployed: null,
		});
		expect(parseSurfacePreviewCompositionState({ ...state, website: null }).website).toBeUndefined();
		for (const bad of [
			{ commitSha: "master" },
			{ address: "http://example.test" },
			{ repositorySubpath: "../other" },
			{ frame: { ...website.frame, memberPass: "secret" } },
			{ frame: { ...website.frame, status: "live_baseline" } },
			{ frame: { ...website.frame, previewId: null } },
			{ deployed: { ...website.deployed, commitSha: "0".repeat(40) } },
			{ deployed: { ...website.deployed, deployedAt: "yesterday" } },
			{ deployed: { ...website.deployed, frame: website.frame } },
		]) {
			expect(() => parse(bad)).toThrow();
		}
	});

	it("enforces the multi-change session auto-close invariant", () => {
		expect(
			nextSurfaceSessionLifecycleState({
				state: "ready",
				hasActiveChat: false,
				changes: [{ status: "merged" }, { status: "staged" }],
			}),
		).toBe("ready");

		expect(
			nextSurfaceSessionLifecycleState({
				state: "ready",
				hasActiveChat: true,
				changes: [{ status: "merged" }, { status: "merged" }],
			}),
		).toBe("ready");

		expect(
			nextSurfaceSessionLifecycleState({
				state: "running",
				hasActiveChat: false,
				changes: [{ status: "merged" }],
			}),
		).toBe("running");

		expect(
			nextSurfaceSessionLifecycleState({
				state: "ready",
				hasActiveChat: false,
				changes: [{ status: "merged" }, { status: "discarded" }],
			}),
		).toBe("completed");

		expect(
			nextSurfaceSessionLifecycleState({
				state: "ready",
				hasActiveChat: false,
				changes: [{ status: "discarded" }, { status: "discarded" }],
			}),
		).toBe("discarded");

		expect(countOpenSurfaceChanges([{ status: "staged" }, { status: "merged" }, { status: "conflicted" }])).toBe(2);
	});

	it("parses valid surface summaries, sessions, and Point-to-Change targets", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const changeId = randomUUID();
		const now = "2026-11-21T03:00:00Z";

		const summary = parseSurfaceSummary({
			id: surfaceId,
			slug: "website",
			title: "Website",
			group: "products",
			archetype: "live_build",
			status: "active",
			icon: "globe",
			sourceKind: "code_repo",
			repositoryKey: "thetaband/website",
			folderRoot: null,
			siteSlug: "thetaband",
			previewMode: "static_site",
			autoPublish: false,
			liveUrl: "https://thetaband.qorpera.com/",
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 2,
			activeSessionCount: 3,
			runningSessionCount: 1,
			pendingChangeCount: 4,
			needsAttentionCount: 0,
			sortOrder: 10,
		});
		expect(summary.slug).toBe("website");
		expect(summary.autoPublish).toBe(false);

		const session = parseSurfaceSession({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Add FAQ and tune hero",
			prompt: "Add Danish FAQ and adjust hero padding",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [
				{
					id: changeId,
					sessionId,
					surfaceId,
					seq: 1,
					title: "Add Danish FAQ",
					summary: "Adds expandable Danish FAQ below pricing.",
					kind: "git_range",
					status: "staged",
					parentSha: "a".repeat(40),
					headSha: "b".repeat(40),
					dependsOnChangeIds: [],
					affectedPaths: ["src/faq.html"],
					diffStats: { filesChanged: 1, additions: 42, deletions: 0 },
					conflictPaths: null,
					landedChangeNumber: null,
					canUndo: false,
					createdAt: now,
					resolvedAt: null,
				},
			],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		expect(session.openChangeCount).toBe(1);

		const target = parsePointToChangeTarget({
			route: "/preorder",
			selector: "section.pricing > button.cta",
			textSnippet: "Se forudbestillingen",
			tagName: "button",
			componentHint: "PreorderCta",
			boundingBox: { x: 120, y: 440, width: 220, height: 48 },
			viewport: { width: 1280, height: 800 },
		});
		expect(target.route).toBe("/preorder");
		expect(target.componentHint).toBe("PreorderCta");
		expect(session.messages).toEqual([]);
	});

	it("parses Identity global metadata, attribution, patchManifest, Notes, and publish durability fields", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const changeId = randomUUID();
		const messageId = randomUUID();
		const userId = randomUUID();
		const now = "2026-11-21T20:00:00Z";

		const summary = parseSurfaceSummary({
			id: surfaceId,
			slug: "identity",
			title: "Identity",
			group: "products",
			archetype: "studio",
			kind: "identity",
			accentHex: "#d76f45",
			isGlobal: true,
			status: "active",
			icon: "spark",
			sourceKind: "folder",
			repositoryKey: null,
			folderRoot: "identity",
			siteSlug: null,
			previewMode: "studio_overlay",
			autoPublish: false,
			publishStatus: "publishing",
			liveUrl: null,
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 1,
			activeSessionCount: 1,
			runningSessionCount: 0,
			pendingChangeCount: 1,
			needsAttentionCount: 0,
			sortOrder: 0,
		});
		expect(summary.kind).toBe("identity");
		expect(summary.accentHex).toBe("#d76f45");
		expect(summary.isGlobal).toBe(true);
		expect(summary.publishStatus).toBe("publishing");

		const session = parseSurfaceSession({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Design tokens & Danish voice",
			prompt: "Define core tokens",
			state: "ready",
			originKind: "cofounder",
			originLabel: "Co-Founder",
			createdByUserId: userId,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			notePaths: ["identity/notes/calm-tech.report.json"],
			changes: [
				{
					id: changeId,
					sessionId,
					surfaceId,
					seq: 1,
					title: "Update palette tokens",
					summary: "Refines warm linen palette.",
					kind: "folder_patch",
					status: "merged",
					parentSha: null,
					headSha: null,
					dependsOnChangeIds: [],
					affectedPaths: ["tokens.json"],
					patchManifest: [{ op: "merge_json", path: "tokens.json", patch: { accent: "#d76f45" } }],
					diffStats: { filesChanged: 1, additions: 4, deletions: 1 },
					conflictPaths: null,
					landedChangeNumber: null,
					canUndo: true,
					publishedAt: null,
					approvedByUserId: userId,
					createdAt: now,
					resolvedAt: now,
				},
			],
			messages: [
				{
					id: messageId,
					sessionId,
					authorKind: "member",
					authorUserId: userId,
					text: "Make the accent slightly warmer",
					changeId: null,
					createdAt: now,
				},
			],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		expect(session.createdByUserId).toBe(userId);
		expect(session.notePaths).toEqual(["identity/notes/calm-tech.report.json"]);
		expect(session.changes[0]?.patchManifest).toEqual([
			{ op: "merge_json", path: "tokens.json", patch: { accent: "#d76f45" } },
		]);
		expect(session.changes[0]?.approvedByUserId).toBe(userId);
		expect(session.changes[0]?.publishedAt).toBeNull();
		expect(session.messages[0]?.authorUserId).toBe(userId);
	});

	it("parses optional lastPublishError, liveHeadSha, and branchHeadSha metadata", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const now = "2026-11-21T03:00:00Z";
		const summary = parseSurfaceSummary({
			id: surfaceId,
			slug: "website",
			title: "Website",
			group: "products",
			archetype: "live_build",
			status: "active",
			icon: "globe",
			sourceKind: "code_repo",
			repositoryKey: "surfaces/website",
			folderRoot: null,
			siteSlug: "website",
			previewMode: "static_site",
			autoPublish: false,
			publishStatus: "failed",
			lastPublishError: "Build failed on index.html",
			liveHeadSha: "a".repeat(40),
			liveUrl: "https://website.qorpera.com/",
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 1,
			activeSessionCount: 1,
			runningSessionCount: 0,
			pendingChangeCount: 0,
			needsAttentionCount: 0,
			sortOrder: 0,
		});
		expect(summary.lastPublishError).toBe("Build failed on index.html");
		expect(summary.liveHeadSha).toBe("a".repeat(40));

		const session = parseSurfaceSession({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Variant A",
			prompt: "Try layout A",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: "Minimal",
			branchHeadSha: "b".repeat(40),
			hasActiveChat: false,
			question: null,
			changes: [],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		expect(session.branchHeadSha).toBe("b".repeat(40));
	});

	it("parses a surface's ask to publish", () => {
		const base = {
			id: randomUUID(),
			slug: "website",
			title: "Website",
			group: "products",
			archetype: "live_build",
			status: "active",
			icon: "globe",
			sourceKind: "code_repo",
			repositoryKey: "surfaces/website",
			folderRoot: null,
			siteSlug: "website",
			previewMode: "static_site",
			autoPublish: false,
			liveUrl: "https://website.qorpera.com/",
			hasUnpublishedChanges: true,
			unpublishedChangeCount: 1,
			sortOrder: 0,
		};
		const ask = {
			askedByUserId: randomUUID(),
			askedUserId: randomUUID(),
			askedAt: "2026-11-23T01:06:00Z",
			changeCount: 1,
			status: "declined",
			answeredAt: "2026-11-23T01:09:00Z",
		};
		expect(parseSurfaceSummary({ ...base, publishAsk: ask }).publishAsk).toEqual(ask);
		expect(parseSurfaceSummary({ ...base, publishAsk: null }).publishAsk).toBeNull();
		expect("publishAsk" in parseSurfaceSummary(base)).toBe(false);
		expect(parseSurfaceSummary({ ...base, publishBeingFixed: true }).publishBeingFixed).toBe(true);
		expect("publishBeingFixed" in parseSurfaceSummary(base)).toBe(false);
		expect(parseSurfaceSummary({ ...base, status: "archived" }).status).toBe("archived");
		expect(() => parseSurfaceSummary({ ...base, status: "proposed" })).toThrow("surface.status");
		expect(() => parseSurfaceSummary({ ...base, publishAsk: { ...ask, status: "accepted" } })).toThrow(
			"surface.publishAsk.status",
		);
	});

	it("keeps a change's version as it comes, and says nothing where the server gives none", () => {
		const change = (more: object) =>
			parseSurfaceChangeUnit({
				id: randomUUID(),
				sessionId: randomUUID(),
				surfaceId: randomUUID(),
				seq: 1,
				title: "Hours",
				summary: "",
				kind: "folder_patch",
				status: "staged",
				parentSha: null,
				headSha: null,
				dependsOnChangeIds: [],
				affectedPaths: [],
				createdAt: "2027-01-01T10:00:00Z",
				resolvedAt: null,
				canUndo: false,
				...more,
			});
		expect("version" in change({})).toBe(false);
		expect([change({ version: null }).version, change({ version: "f".repeat(64) }).version]).toEqual([
			null,
			"f".repeat(64),
		]);
	});

	it("reads what an agent found false of its own sentence, and nothing where the server says nothing", () => {
		const gaveUp = {
			at: "2027-01-01T10:00:00.000Z",
			says: "People know their wheel size.",
			part: "They know it.",
			saw: "Two of 41 wrote it.",
			same: true,
			strangerSaw: "One of 30.",
		};
		const at = "2026-12-06T10:00:01Z";
		const waiting = {
			id: randomUUID(),
			surfaceId: randomUUID(),
			workerId: null,
			title: "Old menu",
			prompt: "Change the menu",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [],
			messages: [],
			createdAt: at,
			updatedAt: at,
			closedAt: null,
		};
		const read = (more: object) => parseSurfaceSession({ ...waiting, ...more });
		expect("gaveUp" in read({})).toBe(false);
		expect(read({ gaveUp: null }).gaveUp).toBeNull();
		expect(read({ gaveUp }).gaveUp).toEqual(gaveUp);
		expect(read({ gaveUp: { ...gaveUp, same: null, strangerSaw: null } }).gaveUp).toMatchObject({
			same: null,
			strangerSaw: null,
		});
		expect(() => read({ gaveUp: { ...gaveUp, saw: 5 } })).toThrow();
	});

	it("parses what a waiting session does not go together with, and nothing when the server does not say", () => {
		const at = "2026-12-06T10:00:01Z";
		const waiting = {
			id: randomUUID(),
			surfaceId: randomUUID(),
			workerId: null,
			title: "Old menu",
			prompt: "Change the menu",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [],
			messages: [],
			createdAt: at,
			updatedAt: at,
			closedAt: null,
		};
		const other = randomUUID();
		const clashes = [
			{ sessionId: null, title: null },
			{ sessionId: other, title: "Blue header" },
		];
		expect("clashes" in parseSurfaceSession(waiting)).toBe(false);
		expect(
			parseSurfaceSession({ ...waiting, clashes: clashes.map((clash) => ({ ...clash, paths: ["src/a.ts"] })) })
				.clashes,
		).toEqual(clashes);
		expect(() => parseSurfaceSession({ ...waiting, clashes: [{ sessionId: "x" }] })).toThrow(
			"session.clashes[0].sessionId",
		);
	});

	it("parses the last preview that built beside a failed one, and whether a fix runs", () => {
		const failed = {
			previewId: randomUUID(),
			status: "failed",
			doorActionUrl: null,
			memberPass: null,
			activeRoute: "/",
			toggledChangeIds: [],
			conflictReport: null,
			errorDetail: "PREVIEW_BUILD_FAILED\nThe build exited with code 1.",
		};
		const kept = {
			previewId: randomUUID(),
			doorActionUrl: "https://shop--pab12cd34.qorpera.com/__qorpera/member",
			memberPass: null,
		};
		const frame = parseSurfacePreviewFrameState({ ...failed, kept, fixing: true });
		expect(frame.kept).toEqual(kept);
		expect(frame.fixing).toBe(true);
		expect(parseSurfacePreviewFrameState({ ...failed, kept: null, fixing: false })).toMatchObject({
			kept: null,
			fixing: false,
		});
		const before = parseSurfacePreviewFrameState(failed);
		expect("kept" in before || "fixing" in before).toBe(false);
		const leftOut = [{ sessionId: randomUUID(), title: "Old menu" }];
		expect(parseSurfacePreviewFrameState({ ...failed, kept: { ...kept, leftOut } }).kept).toEqual({
			...kept,
			leftOut,
		});
		expect(() =>
			parseSurfacePreviewFrameState({ ...failed, kept: { ...kept, leftOut: [{ title: "Old" }] } }),
		).toThrow("previewFrame.kept.leftOut[0].sessionId");
		expect(() => parseSurfacePreviewFrameState({ ...failed, kept: { previewId: "x" } })).toThrow(
			"previewFrame.kept.previewId",
		);
		expect(() => parseSurfacePreviewFrameState({ ...failed, fixing: "yes" })).toThrow("previewFrame.fixing");
	});

	it("parses write_file ops that reference a stored folder file", () => {
		const file = {
			manifestSha256: "a".repeat(64),
			fileSha256: "b".repeat(64),
			bytes: 1_048_576,
			mediaType: "model/gltf-binary",
		};
		const op = { op: "write_file", path: "product/model.glb", file };
		expect(parseStudioPatchOps([op])).toEqual([op]);
		expect(STUDIO_BINARY_MEDIA_TYPES).toEqual([
			"model/gltf-binary",
			"image/webp",
			"image/png",
			"image/jpeg",
			"audio/wav",
			"audio/mp4",
			"audio/mpeg",
			"audio/webm",
			"application/pdf",
		]);
		for (const mediaType of STUDIO_BINARY_MEDIA_TYPES) {
			expect(parseStudioPatchOps([{ ...op, file: { ...file, mediaType } }])[0]).toEqual({
				...op,
				file: { ...file, mediaType },
			});
		}
		expect(parseStudioPatchOps([{ ...op, file: { ...file, bytes: STUDIO_BINARY_MAX_BYTES } }])).toHaveLength(1);

		const refused: [unknown, string][] = [
			[{ ...op, file: { ...file, manifestSha256: "A".repeat(64) } }, "patchManifest[0].file.manifestSha256"],
			[{ ...op, file: { ...file, fileSha256: "b".repeat(63) } }, "patchManifest[0].file.fileSha256"],
			[{ ...op, file: { ...file, bytes: 0 } }, "patchManifest[0].file.bytes"],
			[{ ...op, file: { ...file, bytes: 1.5 } }, "patchManifest[0].file.bytes"],
			[{ ...op, file: { ...file, bytes: STUDIO_BINARY_MAX_BYTES + 1 } }, "patchManifest[0].file.bytes"],
			[{ ...op, file: { ...file, mediaType: "image/gif" } }, "patchManifest[0].file.mediaType"],
			[{ ...op, file: { ...file, executable: false } }, "patchManifest[0].file"],
			[{ op: "write_file", path: "product/model.glb" }, "patchManifest[0].file"],
			[{ ...op, path: "" }, "patchManifest[0].path"],
			[{ ...op, path: "x".repeat(513) }, "patchManifest[0].path"],
			[{ ...op, path: "bad\0path" }, "patchManifest[0].path"],
		];
		for (const [value, label] of refused) {
			expect(() => parseStudioPatchOps([value])).toThrow(label);
		}
	});

	it("parses workspace reconciliations with >128 conflictPaths up to the 500/512 change bounds", () => {
		const surfaceId = randomUUID();
		const recId = randomUUID();
		const c1 = randomUUID();
		const c2 = randomUUID();
		const now = "2026-11-24T05:00:00Z";
		const longPath = `src/${"nested/".repeat(45)}component.tsx`;
		expect(longPath.length).toBeGreaterThan(256);
		expect(longPath.length).toBeLessThanOrEqual(512);
		const manyPaths = [longPath, ...Array.from({ length: 149 }, (_, i) => `src/file-${i}.ts`)];

		const baseWorkspace = {
			surface: {
				id: surfaceId,
				slug: "website",
				title: "Website",
				group: "products",
				archetype: "live_build",
				status: "active",
				icon: "globe",
				sourceKind: "code_repo",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				siteSlug: "website",
				previewMode: "static_site",
				autoPublish: false,
				liveUrl: "https://website.qorpera.com/",
				hasUnpublishedChanges: false,
				unpublishedChangeCount: 0,
				sortOrder: 0,
			},
			briefSummary: null,
			activeSessions: [],
			recentHistory: [],
			explorations: [],
			previewState: {
				surfaceId,
				mode: "single",
				primary: {
					previewId: null,
					status: "reconciling",
					doorActionUrl: null,
					memberPass: null,
					activeRoute: "/",
					toggledChangeIds: [],
					conflictReport: null,
					errorDetail: null,
				},
				compareFrames: [],
			},
			reconciliations: [
				{
					id: recId,
					surfaceId,
					compositionKey: "k-many",
					baseFingerprint: "a".repeat(40),
					selectedChangeIds: [c1, c2],
					status: "queued",
					patchManifest: null,
					conflictPaths: manyPaths,
					commitSha: null,
					treeSha: null,
					errorDetail: null,
					updatedAt: now,
				},
			],
		};

		const parsed = parseSurfaceWorkspace(baseWorkspace);
		expect(parsed.reconciliations).toHaveLength(1);
		expect(parsed.reconciliations?.[0]?.conflictPaths).toHaveLength(150);
		expect(parsed.reconciliations?.[0]?.conflictPaths?.[0]).toBe(longPath);

		expect(() =>
			parseSurfaceWorkspace({
				...baseWorkspace,
				reconciliations: [
					{
						...baseWorkspace.reconciliations[0]!,
						conflictPaths: Array.from({ length: 501 }, (_, i) => `src/f-${i}.ts`),
					},
				],
			}),
		).toThrow("workspace.reconciliations[0].conflictPaths");

		expect(() =>
			parseSurfaceWorkspace({
				...baseWorkspace,
				reconciliations: [
					{
						...baseWorkspace.reconciliations[0]!,
						conflictPaths: ["x".repeat(513)],
					},
				],
			}),
		).toThrow("workspace.reconciliations[0].conflictPaths[0]");
	});

	it("parses optional previewBaseChangeIds on SurfaceChangeUnit and enforces UUID array bounds", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const changeId = randomUUID();
		const base1 = randomUUID();
		const now = "2026-11-24T06:00:00Z";
		const baseChange = {
			id: changeId,
			sessionId,
			surfaceId,
			seq: 1,
			title: "Launch promo",
			summary: "Built on accent change",
			kind: "folder_patch",
			status: "staged",
			parentSha: null,
			headSha: null,
			dependsOnChangeIds: [],
			affectedPaths: ["promo.md"],
			diffStats: null,
			conflictPaths: null,
			landedChangeNumber: null,
			canUndo: false,
			createdAt: now,
			resolvedAt: null,
		};

		const withLineage = parseSurfaceSession({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Promo",
			prompt: "Write promo",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [{ ...baseChange, previewBaseChangeIds: [base1] }],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		expect(withLineage.changes[0]?.previewBaseChangeIds).toEqual([base1]);

		expect(() =>
			parseSurfaceSession({
				id: sessionId,
				surfaceId,
				workerId: null,
				title: "Promo",
				prompt: "Write promo",
				state: "ready",
				originKind: "member",
				originLabel: null,
				explorationId: null,
				explorationVariantLabel: null,
				hasActiveChat: false,
				question: null,
				changes: [{ ...baseChange, previewBaseChangeIds: ["not-a-uuid"] }],
				messages: [],
				createdAt: now,
				updatedAt: now,
				closedAt: null,
			}),
		).toThrow("session.changes[0].previewBaseChangeIds[0]");
	});

	it("cuts a change's path list to exactly what a session's reader takes", () => {
		const now = "2026-12-02T04:00:00Z";
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const session = (affectedPaths: readonly string[]) => ({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Many files",
			prompt: "Change many files",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [
				{
					id: randomUUID(),
					sessionId,
					surfaceId,
					seq: 1,
					title: "Many files",
					summary: "",
					kind: "git_range",
					status: "staged",
					parentSha: "a".repeat(40),
					headSha: "b".repeat(40),
					dependsOnChangeIds: [],
					affectedPaths,
					diffStats: { filesChanged: 900, additions: 42, deletions: 7 },
					conflictPaths: null,
					landedChangeNumber: null,
					canUndo: false,
					createdAt: now,
					resolvedAt: null,
				},
			],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		const changed = Array.from(
			{ length: SURFACE_MAX_CHANGE_PATHS + 7 },
			(_, index) => `${index}/${"é".repeat(SURFACE_MAX_CHANGE_PATH_CHARS + 90)}`,
		);
		const cut = surfaceChangePaths(changed);
		expect(cut).toHaveLength(SURFACE_MAX_CHANGE_PATHS);
		expect(cut.every((path) => path.length === SURFACE_MAX_CHANGE_PATH_CHARS)).toBe(true);
		expect(cut[0]).toBe(changed[0]?.slice(0, SURFACE_MAX_CHANGE_PATH_CHARS));
		expect(parseSurfaceSession(session(cut)).changes[0]?.affectedPaths).toEqual(cut);
		expect(() => parseSurfaceSession(session(changed))).toThrow("session.changes[0].affectedPaths");

		const split = `${"a".repeat(SURFACE_MAX_CHANGE_PATH_CHARS - 1)}\u{1F600}`;
		expect(surfaceChangePaths([split])).toEqual(["a".repeat(SURFACE_MAX_CHANGE_PATH_CHARS - 1)]);
		expect(surfaceChangePaths([split.slice(1)])).toEqual([split.slice(1)]);
		expect(surfaceChangePaths(["src/app.ts"])).toEqual(["src/app.ts"]);
	});

	it("parses optional optionGroupKey and optionGroupTitle on surface changes and rejects invalid slugs", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const changeId = randomUUID();
		const now = "2026-11-24T08:00:00Z";
		const baseChange = {
			id: changeId,
			sessionId,
			surfaceId,
			seq: 1,
			title: "Editorial direction",
			summary: "Warm editorial homepage.",
			kind: "git_range",
			status: "staged",
			parentSha: "a".repeat(40),
			headSha: "b".repeat(40),
			dependsOnChangeIds: [],
			affectedPaths: ["index.html"],
			diffStats: { filesChanged: 1, additions: 10, deletions: 2 },
			conflictPaths: null,
			landedChangeNumber: null,
			canUndo: false,
			createdAt: now,
			resolvedAt: null,
		};
		const baseSession = {
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Homepage directions",
			prompt: "Show 3 directions",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [baseChange],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		};

		expect(isSurfaceOptionGroupKey("homepage-direction")).toBe(true);
		expect(isSurfaceOptionGroupKey("a")).toBe(true);
		expect(isSurfaceOptionGroupKey("Bad_Key")).toBe(false);
		expect(isSurfaceOptionGroupKey("-leading")).toBe(false);

		const grouped = parseSurfaceSession({
			...baseSession,
			changes: [{ ...baseChange, optionGroupKey: "homepage-direction", optionGroupTitle: "Homepage direction" }],
		});
		expect(grouped.changes[0]?.optionGroupKey).toBe("homepage-direction");
		expect(grouped.changes[0]?.optionGroupTitle).toBe("Homepage direction");

		const cleared = parseSurfaceSession({
			...baseSession,
			changes: [{ ...baseChange, optionGroupKey: null, optionGroupTitle: null }],
		});
		expect(cleared.changes[0]?.optionGroupKey).toBeNull();
		expect(cleared.changes[0]?.optionGroupTitle).toBeNull();

		for (const approvalBlock of ["mission", "verification", null]) {
			expect(parseSurfaceSession({ ...baseSession, approvalBlock }).approvalBlock).toBe(approvalBlock);
		}
		expect(() => parseSurfaceSession({ ...baseSession, approvalBlock: "pending" })).toThrow("session.approvalBlock");
		const omitted = parseSurfaceSession(baseSession);
		expect("optionGroupKey" in (omitted.changes[0] ?? {})).toBe(false);

		expect(() =>
			parseSurfaceSession({
				...baseSession,
				changes: [{ ...baseChange, optionGroupKey: "Not Valid" }],
			}),
		).toThrow("session.changes[0].optionGroupKey");
		expect(() =>
			parseSurfaceSession({
				...baseSession,
				changes: [
					{
						...baseChange,
						optionGroupKey: "homepage-direction",
						optionGroupTitle: "x".repeat(SURFACE_MAX_OPTION_GROUP_TITLE_CHARS + 1),
					},
				],
			}),
		).toThrow("session.changes[0].optionGroupTitle");

		expect(isSurfaceSupersedeKey("github-sync")).toBe(true);
		expect(isSurfaceSupersedeKey("metrics:daily_v1.2")).toBe(true);
		expect(isSurfaceSupersedeKey("Bad Key")).toBe(false);
		expect(isSurfaceSupersedeKey("-leading")).toBe(false);

		const withSupersede = parseSurfaceSession({
			...baseSession,
			supersedeKey: "github-sync",
			changes: [{ ...baseChange, supersedeKey: "github-sync" }],
		});
		expect(withSupersede.supersedeKey).toBe("github-sync");
		expect(withSupersede.changes[0]?.supersedeKey).toBe("github-sync");
		expect("supersedeKey" in omitted).toBe(false);
		expect("supersedeKey" in (omitted.changes[0] ?? {})).toBe(false);
		expect(() => parseSurfaceSession({ ...baseSession, supersedeKey: "BAD!" })).toThrow("session.supersedeKey");
		expect(() =>
			parseSurfaceSession({
				...baseSession,
				changes: [{ ...baseChange, supersedeKey: "BAD!" }],
			}),
		).toThrow("session.changes[0].supersedeKey");
	});

	it("validates repositoryKey, repositorySubpath, defaultBranch, and code repository summaries", () => {
		expect(isSurfaceRepositoryKey("Qorpera/Qorpera_Base")).toBe(true);
		expect(isSurfaceRepositoryKey("surfaces/web-app")).toBe(true);
		expect(isSurfaceRepositoryKey("bad/repo.git")).toBe(false);
		expect(isSurfaceRepositoryKey("bad/.hidden")).toBe(false);
		expect(isSurfaceRepositoryKey("acme/site.")).toBe(false);
		expect(isSurfaceRepositoryKey("acme/site.web")).toBe(true);
		expect(isSurfaceRepositoryKey("no-slash")).toBe(false);
		expect(isSurfaceRepositoryKey("a/b/c")).toBe(false);

		expect(normalizeSurfaceRepositorySubpath(" /packages/web/ ")).toBe("packages/web");
		expect(normalizeSurfaceRepositorySubpath(".")).toBeNull();
		expect(normalizeSurfaceRepositorySubpath("  ")).toBeNull();
		expect(isSurfaceRepositorySubpath("packages/web")).toBe(true);
		expect(isSurfaceRepositorySubpath("apps/site_v2")).toBe(true);
		expect(isSurfaceRepositorySubpath("../escape")).toBe(false);
		expect(isSurfaceRepositorySubpath(".qorpera")).toBe(false);
		expect(isSurfaceRepositorySubpath("/leading")).toBe(false);
		expect(isSurfaceRepositorySubpath("a//b")).toBe(false);

		expect(isSurfaceDefaultBranch("main")).toBe(true);
		expect(isSurfaceDefaultBranch("master")).toBe(true);
		expect(isSurfaceDefaultBranch("release/v2")).toBe(true);
		expect(isSurfaceDefaultBranch("qorpera")).toBe(false);
		expect(isSurfaceDefaultBranch("qorpera/coding/abc")).toBe(false);
		expect(isSurfaceDefaultBranch("Qorpera/internal")).toBe(false);
		expect(isSurfaceDefaultBranch("bad..branch")).toBe(false);
		expect(isSurfaceDefaultBranch("bad.lock")).toBe(false);
		expect(isSurfaceDefaultBranch(".hidden")).toBe(false);

		const repo = parseCompanyCodeRepositorySummary({
			repositoryKey: "Qorpera/Qorpera_Base",
			owner: "Qorpera",
			name: "Qorpera_Base",
			mainSha: "a".repeat(40),
			sourceBranch: "master",
			sourceUrl: "https://github.com/Qorpera/Qorpera_Base",
			boundSurfaceSlugs: ["web-app"],
			createdAt: "2026-11-27T10:00:00Z",
			updatedAt: "2026-11-27T11:00:00Z",
		});
		expect(repo.repositoryKey).toBe("Qorpera/Qorpera_Base");
		expect(repo.sourceBranch).toBe("master");
		expect(repo.boundSurfaceSlugs).toEqual(["web-app"]);

		const summary = parseSurfaceSummary({
			id: randomUUID(),
			slug: "web-app",
			title: "Web App",
			group: "products",
			archetype: "live_build",
			kind: "web_app",
			status: "active",
			icon: "figure:monitor",
			sourceKind: "code_repo",
			repositoryKey: "Qorpera/Qorpera_Base",
			repositorySubpath: "packages/web",
			defaultBranch: "master",
			folderRoot: null,
			siteSlug: "stifteren-web-app",
			previewMode: "static_site",
			autoPublish: false,
			liveUrl: "https://stifteren-web-app.qorpera.site/",
			hasUnpublishedChanges: false,
			unpublishedChangeCount: 0,
			activeSessionCount: 0,
			runningSessionCount: 0,
			pendingChangeCount: 0,
			needsAttentionCount: 0,
			sortOrder: 10,
		});
		expect(summary.repositorySubpath).toBe("packages/web");
		expect(summary.defaultBranch).toBe("master");
	});

	it("validates runtime env keys, linked database names, and parses SurfaceAppRuntimeConfig", () => {
		expect(isSurfaceRuntimeEnvKey("API_BASE_URL")).toBe(true);
		expect(isSurfaceRuntimeEnvKey("PUBLIC_SITE_NAME")).toBe(true);
		expect(isSurfaceRuntimeEnvKey("PORT")).toBe(false);
		expect(isSurfaceRuntimeEnvKey("NODE_ENV")).toBe(false);
		expect(isSurfaceRuntimeEnvKey("DATABASE_URL")).toBe(false);
		expect(isSurfaceRuntimeEnvKey("QORPERA_INTERNAL")).toBe(false);
		expect(isSurfaceRuntimeEnvKey("LD_PRELOAD")).toBe(false);
		expect(isSurfaceRuntimeEnvKey("lowercase_key")).toBe(false);

		expect(isSurfaceLinkedDatabaseName("shop")).toBe(true);
		expect(isSurfaceLinkedDatabaseName("orders_v2")).toBe(true);
		expect(isSurfaceLinkedDatabaseName("qorpera")).toBe(false);
		expect(isSurfaceLinkedDatabaseName("pg_catalog")).toBe(false);
		expect(isSurfaceLinkedDatabaseName("qorpera_internal")).toBe(false);
		expect(isSurfaceLinkedDatabaseName("BadName")).toBe(false);

		const surfaceId = randomUUID();
		const profileId = randomUUID();
		const siteId = randomUUID();
		const grantId = randomUUID();
		const secretId = randomUUID();
		const userId = randomUUID();
		const now = "2026-11-27T12:00:00Z";

		const parsed = parseSurfaceAppRuntimeConfig({
			schema: "qorpera.surface-app-runtime-config/v1",
			surfaceId,
			profileId,
			siteId,
			slug: "web-app",
			deploymentKind: "server",
			runtimeEnvConfig: { API_BASE_URL: "https://api.example.com" },
			linkedDatabaseName: "shop",
			canManage: true,
			grants: [
				{
					grantId,
					secretId,
					siteId,
					name: "STRIPE_SECRET_KEY",
					scope: "runtime",
					targetEnv: "prod",
					version: 2,
					issuedByUserId: userId,
					createdAt: now,
				},
			],
			availableSecrets: [
				{
					secretId,
					name: "STRIPE_SECRET_KEY",
					purpose: "Stripe API key",
					version: 2,
				},
			],
		});
		expect(parsed.deploymentKind).toBe("server");
		expect(parsed.runtimeEnvConfig).toEqual({ API_BASE_URL: "https://api.example.com" });
		expect(parsed.linkedDatabaseName).toBe("shop");
		expect(parsed.grants).toHaveLength(1);
		expect(parsed.availableSecrets).toHaveLength(1);

		expect(() =>
			parseSurfaceAppRuntimeConfig({
				surfaceId,
				profileId,
				siteId,
				slug: "web-app",
				deploymentKind: "server",
				runtimeEnvConfig: { DATABASE_URL: "postgres://forbidden" },
				linkedDatabaseName: null,
				canManage: true,
				grants: [],
				availableSecrets: [],
			}),
		).toThrow("runtimeConfig.runtimeEnvConfig.DATABASE_URL");

		expect(() =>
			parseSurfaceAppRuntimeConfig({
				surfaceId,
				profileId,
				siteId,
				slug: "web-app",
				deploymentKind: "server",
				runtimeEnvConfig: {},
				linkedDatabaseName: "qorpera",
				canManage: true,
				grants: [],
				availableSecrets: [],
			}),
		).toThrow("runtimeConfig.linkedDatabaseName");
	});

	it("parses app workbench track artifacts, progress steps, checks summary, preview scope, and combine results", () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const sessionB = randomUUID();
		const artifactId = randomUUID();
		const changeId = randomUUID();
		const jobId = randomUUID();
		const now = "2026-11-27T14:00:00Z";

		const artifact = parseSurfaceSessionArtifact({
			id: artifactId,
			sessionId,
			surfaceId,
			kind: "mockup",
			artifactKey: "billing-v1",
			title: "Billing mockup",
			summary: "First visual pass",
			contentFormat: "html",
			contentText: "<main>Hello</main>",
			imageRef: null,
			changeId,
			revision: 2,
			createdByKind: "agent",
			createdByUserId: null,
			createdAt: now,
			updatedAt: now,
		});
		expect(artifact.artifactKey).toBe("billing-v1");
		expect(artifact.revision).toBe(2);

		expect(() =>
			parseSurfaceSessionArtifact({
				...artifact,
				artifactKey: "BAD KEY!",
			}),
		).toThrow("artifact.artifactKey");

		const step = parseSurfaceSessionProgressStep({
			id: "step-1",
			label: "Build mockup",
			status: "done",
			detail: "Verified desktop layout",
		});
		expect(step.status).toBe("done");

		const checks = parseSurfaceSessionChecksSummary({
			status: "passed",
			summary: "All 12 tests passed",
			commands: [{ name: "vitest", status: "passed", durationMs: 950 }],
			updatedAt: now,
		});
		expect(checks.commands?.[0]?.durationMs).toBe(950);

		const session = parseSurfaceSession({
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Billing overhaul",
			prompt: "Redesign billing",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			trackBranch: "qorpera/coding/billing-overhaul",
			checksSummary: checks,
			progressSteps: [step],
			currentActivity: "Checking responsive states",
			externalPr: {
				provider: "github",
				repository: "qorpera/qorpera_base",
				number: 42,
				url: "https://github.com/qorpera/qorpera_base/pull/42",
				state: "open",
				headBranch: "qorpera/coding/billing-overhaul",
				baseBranch: "master",
				title: "Billing overhaul",
				updatedAt: now,
			},
			artifacts: [artifact],
			hasActiveChat: true,
			question: null,
			changes: [],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		});
		expect(session.trackBranch).toBe("qorpera/coding/billing-overhaul");
		expect(session.artifacts).toHaveLength(1);
		expect(session.progressSteps).toHaveLength(1);
		expect(session.checksSummary?.status).toBe("passed");
		expect(session.externalPr?.number).toBe(42);

		const previewState = parseSurfacePreviewCompositionState({
			surfaceId,
			mode: "single",
			selectedSessionId: sessionId,
			previewScope: "track",
			primary: {
				previewId: null,
				status: "live_baseline",
				doorActionUrl: null,
				memberPass: null,
				activeRoute: "/billing",
				toggledChangeIds: [changeId],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		});
		expect(previewState.selectedSessionId).toBe(sessionId);
		expect(previewState.previewScope).toBe("track");

		const combinePreview = parseSurfaceCombineTracksResult({
			mode: "preview",
			sessionIds: [sessionId, sessionB],
			previewState: {
				...previewState,
				selectedSessionId: null,
				previewScope: "explicit",
			},
		});
		expect(combinePreview.mode).toBe("preview");
		if (combinePreview.mode === "preview") {
			expect(combinePreview.previewState.previewScope).toBe("explicit");
		}

		const combineLand = parseSurfaceCombineTracksResult({
			mode: "land",
			sessionIds: [sessionId, sessionB],
			changeIds: [changeId],
			jobId,
		});
		expect(combineLand).toEqual({
			mode: "land",
			sessionIds: [sessionId, sessionB],
			changeIds: [changeId],
			jobId,
		});
	});

	it("enforces hardened env denylist, config limits, cumulative image bytes, timestamps, baseFiles keys, and folderRoot normalization", () => {
		for (const forbidden of [
			"NODE_OPTIONS",
			"NODE_PATH",
			"NODE_TLS_REJECT_UNAUTHORIZED",
			"PYTHONPATH",
			"RUBYOPT",
			"PERL5OPT",
			"CLASSPATH",
			"BASH_FUNC_x",
			"SUDO_USER",
			"SYSTEMD_EXEC_PID",
			"DBUS_SESSION_BUS_ADDRESS",
			"CLAUDE_CODE",
			"CODEX_HOME",
			"GIT_SSH_COMMAND",
		]) {
			expect(isSurfaceRuntimeEnvKey(forbidden)).toBe(false);
		}

		const baseRuntimeConfig = {
			surfaceId: randomUUID(),
			profileId: randomUUID(),
			siteId: randomUUID(),
			slug: "web-app",
			deploymentKind: "server",
			runtimeEnvConfig: {} as Record<string, string>,
			linkedDatabaseName: null,
			canManage: true,
			grants: [],
			availableSecrets: [],
		};
		expect(() =>
			parseSurfaceAppRuntimeConfig({ ...baseRuntimeConfig, runtimeEnvConfig: { API_URL: "bad\nline" } }),
		).toThrow("runtimeConfig.runtimeEnvConfig.API_URL");
		expect(() =>
			parseSurfaceAppRuntimeConfig({ ...baseRuntimeConfig, runtimeEnvConfig: { API_URL: "bad\0nul" } }),
		).toThrow("runtimeConfig.runtimeEnvConfig.API_URL");
		const tooManyEnv: Record<string, string> = {};
		for (let i = 0; i < 65; i += 1) tooManyEnv[`APP_KEY_${i}`] = "ok";
		expect(() => parseSurfaceAppRuntimeConfig({ ...baseRuntimeConfig, runtimeEnvConfig: tooManyEnv })).toThrow(
			"runtimeConfig.runtimeEnvConfig",
		);
		const tooLargeEnv: Record<string, string> = {};
		for (let i = 0; i < 9; i += 1) tooLargeEnv[`BIG_KEY_${i}`] = "a".repeat(4000);
		expect(() => parseSurfaceAppRuntimeConfig({ ...baseRuntimeConfig, runtimeEnvConfig: tooLargeEnv })).toThrow(
			"runtimeConfig.runtimeEnvConfig",
		);

		const halfOverCap = Math.floor(SURFACE_IMAGE_MAX_TOTAL_BYTES / 2) + 1024;
		const makeImage = (bytes: number) => ({
			sha256: "a".repeat(64),
			bytes,
			mediaType: "image/png" as const,
		});
		const wrapImages = (images: readonly ReturnType<typeof makeImage>[]) => ({
			schema: SURFACE_SESSION_IMAGES_SCHEMA,
			sessionId: randomUUID(),
			messages: [{ messageId: randomUUID(), clientInputId: randomUUID(), images }],
		});
		expect(parseSurfaceSessionImages(wrapImages([makeImage(halfOverCap)])).messages[0]?.images).toHaveLength(1);
		expect(() => parseSurfaceSessionImages(wrapImages([makeImage(halfOverCap), makeImage(halfOverCap)]))).toThrow(
			"sessionImages.messages[0].images",
		);

		expect(() =>
			parseSurfaceSessionChecksSummary({
				status: "passed",
				summary: "ok",
				updatedAt: "not-a-timestamp",
			}),
		).toThrow("checksSummary.updatedAt");
		expect(() =>
			parseSurfaceSessionExternalPr({
				provider: "github",
				repository: "qorpera/app",
				number: 1,
				url: "https://github.com/qorpera/app/pull/1",
				state: "open",
				headBranch: "feat",
				baseBranch: "main",
				updatedAt: "not-a-timestamp",
			}),
		).toThrow("externalPr.updatedAt");

		const now = "2026-11-27T14:00:00Z";
		const changeBase = {
			id: randomUUID(),
			sessionId: randomUUID(),
			surfaceId: randomUUID(),
			seq: 1,
			title: "Update",
			summary: "Summary",
			kind: "folder_patch",
			status: "staged",
			parentSha: null,
			headSha: null,
			dependsOnChangeIds: [],
			affectedPaths: ["a.json"],
			diffStats: null,
			conflictPaths: null,
			landedChangeNumber: null,
			canUndo: false,
			createdAt: now,
			resolvedAt: null,
		};
		expect(() => parseSurfaceChangeUnit({ ...changeBase, baseFiles: JSON.parse('{"__proto__":"x"}') })).toThrow(
			"change.baseFiles.__proto__",
		);
		expect(() => parseSurfaceChangeUnit({ ...changeBase, baseFiles: { constructor: "x" } })).toThrow(
			"change.baseFiles.constructor",
		);
		expect(() => parseSurfaceChangeUnit({ ...changeBase, baseFiles: { "a\0b": "x" } })).toThrow(
			"change.baseFiles.a\0b",
		);

		expect(resolveStudioFolderPath("/identity/", "tokens.json")).toBe("identity/tokens.json");
		expect(resolveStudioFolderPath("/identity/", "identity/tokens.json")).toBe("identity/tokens.json");
	});

	it("classifies Direct-Apply surfaces consistently with surfaceLookKind and parses version history metadata", () => {
		expect(
			isDirectApplySurface({
				archetype: "studio",
				sourceKind: "folder",
				kind: "identity",
				slug: "identity",
				icon: "spark",
			}),
		).toBe(true);
		expect(
			isDirectApplySurface({
				archetype: "studio",
				sourceKind: "folder",
				kind: "custom",
				slug: "notes",
				icon: "page",
			}),
		).toBe(true);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "dashboard",
				slug: "server-analytics",
				icon: "figure:bars",
			}),
		).toBe(true);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "custom",
				slug: "status-board",
				icon: "star",
			}),
		).toBe(true);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "custom",
				slug: "marketing",
				icon: "page",
			}),
		).toBe(false);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "custom",
				slug: "marketing",
				icon: "globe",
			}),
		).toBe(false);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "web_app",
				slug: "shop",
				icon: "figure:monitor",
			}),
		).toBe(false);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "website",
				slug: "website",
				icon: "globe",
			}),
		).toBe(false);
		expect(
			isDirectApplySurface({
				archetype: "ops",
				sourceKind: "native_ops",
				kind: "inbox",
				slug: "inbox",
				icon: "mail",
			}),
		).toBe(false);
		expect(
			isDirectApplySurface({
				archetype: "live_build",
				sourceKind: "code_repo",
				kind: "web_app",
				slug: "shop",
				icon: "figure:monitor",
				directApply: true,
			}),
		).toBe(true);

		const surfaceId = randomUUID();
		const jobId = randomUUID();
		const summary = parseSurfaceSummary({
			id: surfaceId,
			slug: "server-analytics",
			title: "Server Analytics",
			group: "products",
			archetype: "live_build",
			kind: "dashboard",
			status: "active",
			icon: "figure:bars",
			sourceKind: "code_repo",
			repositoryKey: "surfaces/server-analytics",
			folderRoot: null,
			siteSlug: "stifteren-server-analytics",
			previewMode: "static_site",
			autoPublish: true,
			autoPublishFixed: true,
			directApply: true,
			history: {
				totalCount: 3,
				cursorSeq: 2,
				canBack: true,
				canForward: true,
				busy: false,
				backTitle: "Add temperature cards",
				forwardTitle: "Tune spread chart",
				lastError: "Conflict on server.js",
				lastErrorDirection: "back",
			},
			liveUrl: "https://stifteren-server-analytics.qorpera.site/",
			hasUnpublishedChanges: false,
			unpublishedChangeCount: 0,
			sortOrder: 4,
		});
		expect(summary.directApply).toBe(true);
		expect(summary.autoPublishFixed).toBe(true);
		expect(summary.history).toEqual({
			totalCount: 3,
			cursorSeq: 2,
			canBack: true,
			canForward: true,
			busy: false,
			backTitle: "Add temperature cards",
			forwardTitle: "Tune spread chart",
			lastError: "Conflict on server.js",
			lastErrorDirection: "back",
		});

		const stepped = parseStepSurfaceHistoryResult({
			jobId,
			surfaceId,
			direction: "back",
			fromSeq: 2,
			toSeq: 1,
			history: {
				totalCount: 3,
				cursorSeq: 2,
				canBack: true,
				canForward: true,
				busy: true,
				backTitle: "Add temperature cards",
				forwardTitle: "Tune spread chart",
			},
		});
		expect(stepped.direction).toBe("back");
		expect(stepped.toSeq).toBe(1);
		expect(stepped.history?.busy).toBe(true);
		expect(() => parseStepSurfaceHistoryResult({ ...stepped, direction: "sideways" })).toThrow(
			"stepHistory.direction",
		);
	});
});
