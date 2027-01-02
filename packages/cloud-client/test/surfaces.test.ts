import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { CloudRequestTimeoutError } from "../src/cloud-request.ts";
import { CloudSurfacesClient, CloudSurfacesError, shownChanges, surfaceClaude } from "../src/surfaces.ts";

describe("cloud-client surface session images", () => {
	const surfaceId = "29600000-0000-4000-8000-000000000001";
	const sessionId = "29600000-0000-4000-8000-000000000002";
	const clientInputId = "29600000-0000-4000-8000-000000000003";
	const messageId = "29600000-0000-4000-8000-000000000004";
	const image = { sha256: "a".repeat(64), bytes: 12, mediaType: "image/png" };
	const session = {
		id: sessionId,
		surfaceId,
		workerId: null,
		title: "Fix the header",
		prompt: "Fix the header",
		state: "queued",
		originKind: "member",
		originLabel: null,
		explorationId: null,
		explorationVariantLabel: null,
		hasActiveChat: true,
		question: null,
		changes: [],
		messages: [],
		createdAt: "2026-11-23T10:00:00.000Z",
		updatedAt: "2026-11-23T10:00:00.000Z",
		closedAt: null,
	};

	function fixture(data: unknown = session) {
		const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ data, error: null }));
		return { rpc, client: new CloudSurfacesClient({ rpc } as unknown as SupabaseClient) };
	}

	it("names with every yes what was shown, and only to a server that gives each change its version", () => {
		const change = (id: string, status: string, version?: string | null) => ({
			id,
			status,
			...(version === undefined ? {} : { version }),
		});
		const of = (...changes: object[]) => [{ changes }] as never;
		expect(shownChanges(of(change("a", "staged")))).toBeUndefined();
		expect(shownChanges(of(change("a", "staged", "1"), change("b", "staged")))).toBeUndefined();
		expect(shownChanges(of())).toBeUndefined();
		expect(
			shownChanges(
				of(
					change("a", "staged", "1"),
					change("b", "conflicted", null),
					change("c", "merging", "3"),
					change("d", "merged", "4"),
				),
			),
		).toEqual({ a: "1", b: null });
		expect(shownChanges(of(change("d", "merged", "4")))).toEqual({});
		expect(shownChanges(of(change("a", "staged", "1"), change("b", "staged", "2")), new Set(["b"]))).toEqual({
			b: "2",
		});
	});

	it("sends it in each of the calls that say yes, and leaves it out where nothing was named", async () => {
		const { client, rpc } = fixture();
		const changeId = "29600000-0000-4000-8000-000000000009";
		const shown = { [changeId]: "1" };
		const calls = async (given?: typeof shown) => {
			rpc.mockClear();
			await client.approveSurfaceChange(changeId, true, undefined, given);
			await client.approveSessionAll(sessionId, undefined, undefined, given);
			await client.shipSurfaceTrack(sessionId, false, undefined, given);
			await client.combineSurfaceTracks(surfaceId, [sessionId], true, undefined, given).catch(() => undefined);
			await client.combineSurfaceTracks(surfaceId, [sessionId], false, undefined, given).catch(() => undefined);
			return rpc.mock.calls.map(([, args]) => args.p_shown);
		};
		expect(await calls(shown)).toEqual([shown, shown, shown, shown, undefined]);
		expect(await calls()).toEqual([undefined, undefined, undefined, undefined, undefined]);
		expect("p_shown" in rpc.mock.calls[0]![1]).toBe(false);
	});

	it("names it in the review of an app's page too, and nothing in a choice", async () => {
		const { client, rpc } = fixture();
		const change = { id: messageId, status: "staged", parentSha: null, headSha: null, version: "v1" };
		const reviewed = async (changes: object[], act: (one: never) => Promise<unknown>) => {
			rpc.mockClear();
			await act({ ...session, changes } as never);
			return (rpc.mock.calls[0]![1] as { p_review: { shown?: object } }).p_review.shown;
		};
		const yes = (one: never) => client.approveSessionAll(sessionId, undefined, one);
		expect(await reviewed([change], yes)).toEqual({ [messageId]: "v1" });
		expect(await reviewed([{ ...change, version: undefined }], yes)).toBeUndefined();
		expect(
			await reviewed([change], (one) => client.chooseSurfaceChangeOption(messageId, undefined, one)),
		).toBeUndefined();
	});

	it("reads the answer to a yes and a no for what a thread handed in", async () => {
		const answered = (state: string) => fixture({ ...session, originKind: "thread", state }).client;
		expect(await answered("ready").approveSessionAll(sessionId)).toMatchObject({ originKind: "thread" });
		expect(await answered("discarded").discardSurfaceSession(sessionId)).toMatchObject({ state: "discarded" });
	});

	it("reads whose Claude login pays, and leaves a session without it as it was", async () => {
		const plain = await fixture().client.replySurfaceSession(sessionId, "Go on");
		expect(plain).not.toHaveProperty("claude");
		expect(surfaceClaude(plain)).toBeUndefined();
		const claude = { own: false, state: "used_up", resetsAt: "2099-01-01T00:00:00+00:00", ownerName: "Sofie" };
		const read = (value: unknown) =>
			fixture({ ...session, claude: value }).client.replySurfaceSession(sessionId, "Go on");
		expect(surfaceClaude(await read(claude))).toEqual(claude);
		expect(surfaceClaude(await read({ own: true, state: "ok" }))).toEqual({
			own: true,
			state: "ok",
			resetsAt: null,
			ownerName: null,
		});
		expect(await read(null)).not.toHaveProperty("claude");
		await expect(read({ ...claude, state: "unknown" })).rejects.toThrow("Invalid session.claude");
		await expect(read({ ...claude, own: "no" })).rejects.toThrow("Invalid session.claude");
	});

	it("reads it on each session of a workspace and on automations", async () => {
		const claude = { own: true, state: "ok", resetsAt: null, ownerName: "Me" };
		const surface = {
			id: surfaceId,
			slug: "website",
			title: "Website",
			group: "products",
			archetype: "live_build",
			status: "active",
			icon: "globe",
			sourceKind: "code_repo",
			repositoryKey: "thetaband/site",
			folderRoot: null,
			siteSlug: "thetaband",
			previewMode: "static_site",
			autoPublish: false,
			liveUrl: null,
			hasUnpublishedChanges: false,
			unpublishedChangeCount: 0,
			activeSessionCount: 1,
			runningSessionCount: 0,
			pendingChangeCount: 0,
			needsAttentionCount: 0,
			sortOrder: 0,
		};
		const frame = {
			previewId: null,
			status: "live_baseline",
			doorActionUrl: null,
			memberPass: null,
			activeRoute: "/",
			toggledChangeIds: [],
			conflictReport: null,
			errorDetail: null,
		};
		const workspace = await fixture({
			surface,
			briefSummary: null,
			activeSessions: [session, { ...session, claude }],
			recentHistory: [{ ...session, claude }],
			explorations: [],
			previewState: { surfaceId, mode: "single", primary: frame, compareFrames: [] },
		}).client.getSurfaceWorkspace(surfaceId);
		expect(workspace.activeSessions.map((item) => surfaceClaude(item))).toEqual([undefined, claude]);
		expect(workspace.recentHistory.map((item) => surfaceClaude(item))).toEqual([claude]);
		const automation = {
			id: sessionId,
			key: "tidy",
			title: "Tidy",
			scheduleSummary: "Every day · 09:00",
			targetSurfaceSlug: "website",
			outputMode: "surface_session",
			enabled: true,
			status: "idle",
			ownable: true,
			ownerUserId: null,
			offer: null,
		};
		const listed = await fixture([automation, { ...automation, claude }]).client.listAutomations(surfaceId);
		expect(listed.map((item) => surfaceClaude(item))).toEqual([undefined, claude]);
	});

	it("keeps the code of a refusal", async () => {
		const rpc = vi.fn(async () => ({ data: null, error: { message: "No", code: "QRC04" } }));
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);
		const refusal = await client.startSurfaceSession(surfaceId, "Build it").catch((error: unknown) => error);
		expect(refusal).toBeInstanceOf(CloudSurfacesError);
		expect(refusal).toMatchObject({ code: "QRC04" });
	});

	it("starts and replies through the plain RPCs without images", async () => {
		const { rpc, client } = fixture();
		await client.startSurfaceSession(surfaceId, "Fix the header", { clientInputId, images: [] });
		await client.replySurfaceSession(sessionId, "And the footer", true);
		await client.replySurfaceSession(sessionId, "And the footer", false, { clientInputId, images: [] });
		expect(rpc.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
			"qorpera_start_surface_session",
			"qorpera_reply_surface_session",
			"qorpera_reply_surface_session",
		]);
		expect((rpc.mock.calls[0] as unknown[])[1]).not.toHaveProperty("p_images");
	});

	it("starts and replies through the image RPCs with the images as their folder hashes", async () => {
		const { rpc, client } = fixture();
		await client.startSurfaceSession(surfaceId, "Fix the header", { clientInputId, images: [image] });
		await client.replySurfaceSession(sessionId, "Like this", true, { clientInputId, images: [image] });
		const row = { objectSha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType };
		expect(rpc.mock.calls[0]).toEqual([
			"qorpera_start_surface_session_with_images",
			expect.objectContaining({ p_surface_id: surfaceId, p_client_input_id: clientInputId, p_images: [row] }),
		]);
		expect(rpc.mock.calls[1]).toEqual([
			"qorpera_reply_surface_session_with_images",
			{
				p_session_id: sessionId,
				p_message: "Like this",
				p_keep_open: true,
				p_client_input_id: clientInputId,
				p_images: [row],
			},
		]);
		await expect(client.startSurfaceSession(surfaceId, "Fix", { images: [image] })).rejects.toThrow(
			"client input id",
		);
	});

	it("forwards target changeId on replySurfaceSession with and without images", async () => {
		const changeId = "29600000-0000-4000-8000-000000000099";
		const { rpc, client } = fixture();
		await client.replySurfaceSession(sessionId, "Re: [Hero]\nMake it warmer", true, undefined, changeId);
		await client.replySurfaceSession(
			sessionId,
			"Re: [Hero]\nMatch this",
			true,
			{ clientInputId, images: [image] },
			changeId,
			undefined,
			"queue",
		);
		const row = { objectSha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType };
		expect(rpc.mock.calls[0]).toEqual([
			"qorpera_reply_surface_session",
			{
				p_session_id: sessionId,
				p_message: "Re: [Hero]\nMake it warmer",
				p_keep_open: true,
				p_change_id: changeId,
			},
		]);
		expect(rpc.mock.calls[1]).toEqual([
			"qorpera_reply_surface_session_with_images",
			{
				p_session_id: sessionId,
				p_message: "Re: [Hero]\nMatch this",
				p_keep_open: true,
				p_client_input_id: clientInputId,
				p_images: [row],
				p_mode: "queue",
				p_change_id: changeId,
			},
		]);
	});

	it("reads a session's images and refuses a malformed answer", async () => {
		const answer = {
			schema: "qorpera.surface-session-images/v1",
			sessionId,
			messages: [{ messageId, clientInputId, images: [image] }],
		};
		expect(await fixture(answer).client.surfaceSessionImages(sessionId)).toEqual({
			sessionId,
			messages: [{ messageId, clientInputId, images: [image] }],
		});
		const { rpc } = fixture(answer);
		await new CloudSurfacesClient({ rpc } as unknown as SupabaseClient).surfaceSessionImages(sessionId);
		expect(rpc).toHaveBeenCalledWith("qorpera_surface_session_images", { p_session_id: sessionId });
		for (const bad of [
			{ ...answer, schema: "qorpera.surface-session-images/v2" },
			{ ...answer, messages: [{ messageId, clientInputId, images: [] }] },
			{ ...answer, messages: [{ messageId, clientInputId, images: [{ ...image, mediaType: "image/svg+xml" }] }] },
			{ ...answer, messages: [{ messageId, clientInputId, images: [{ ...image, path: "QorperaOS/x" }] }] },
		])
			await expect(fixture(bad).client.surfaceSessionImages(sessionId)).rejects.toThrow();
	});

	it("writes a note to teammates, reads its recipients and whose turn the session is on", async () => {
		const jonas = "29600000-0000-4000-8000-000000000005";
		const sofie = "29600000-0000-4000-8000-000000000006";
		const note = {
			id: messageId,
			sessionId,
			authorKind: "note",
			authorUserId: sofie,
			text: "@Jonas does it look right?",
			changeId: null,
			noteTo: [jonas],
			createdAt: "2026-11-23T10:01:00.000Z",
		};
		const { rpc, client } = fixture({ ...session, turnRequestedByUserId: sofie, messages: [note] });
		const answered = await client.noteSurfaceSession(sessionId, "@Jonas does it look right?", [jonas]);
		expect(rpc).toHaveBeenCalledWith("qorpera_surface_session_note", {
			p_session_id: sessionId,
			p_message: "@Jonas does it look right?",
			p_to: [jonas],
		});
		expect(answered.turnRequestedByUserId).toBe(sofie);
		expect(answered.messages[0]).toMatchObject({ authorKind: "note", noteTo: [jonas] });
		await expect(
			fixture({ ...session, messages: [{ ...note, noteTo: ["x"] }] }).client.noteSurfaceSession(sessionId, "Hi", [
				jonas,
			]),
		).rejects.toThrow();
	});

	it("reads whose full login a session waits on and continues it", async () => {
		const sofie = "29600000-0000-4000-8000-000000000006";
		const waitingOnUsage = {
			userId: sofie,
			until: "2026-11-23T03:33:00.000Z",
			continueWith: { account: "sofie@lund.dk" },
		};
		const { rpc, client } = fixture({ ...session, waitingOnUsage });
		const continued = await client.continueSurfaceSession(sessionId);
		expect(rpc).toHaveBeenCalledWith("qorpera_surface_session_continue", { p_session_id: sessionId });
		expect(continued.waitingOnUsage).toEqual(waitingOnUsage);
		expect(
			(await fixture({ ...session, waitingOnUsage: null }).client.continueSurfaceSession(sessionId)).waitingOnUsage,
		).toBeNull();
		expect(
			(
				await fixture({
					...session,
					waitingOnUsage: { userId: sofie, until: null, continueWith: null },
				}).client.continueSurfaceSession(sessionId)
			).waitingOnUsage,
		).toEqual({ userId: sofie, until: null, continueWith: null });
		await expect(
			fixture({ ...session, waitingOnUsage: { ...waitingOnUsage, userId: "x" } }).client.continueSurfaceSession(
				sessionId,
			),
		).rejects.toThrow();
	});

	it("lists the member's unseen notes and marks a session's seen", async () => {
		const unseen = [{ surfaceId, sessionId, count: 2 }];
		const { rpc, client } = fixture(unseen);
		expect(await client.unseenSurfaceNotes(surfaceId)).toEqual(unseen);
		expect(rpc).toHaveBeenCalledWith("qorpera_surface_unseen_notes", { p_profile_id: surfaceId });
		await client.markSurfaceNotesSeen(sessionId);
		expect(rpc).toHaveBeenLastCalledWith("qorpera_surface_notes_seen", { p_session_id: sessionId });
		await expect(
			fixture([{ surfaceId, sessionId, count: 0 }]).client.unseenSurfaceNotes(surfaceId),
		).rejects.toThrow();
		await expect(fixture({}).client.unseenSurfaceNotes(surfaceId)).rejects.toThrow();
	});
});

describe("cloud-client surface publish asks", () => {
	const surfaceId = "13490000-0000-4000-8000-000000000001";
	const userId = "13490000-0000-4000-8000-000000000002";
	const ask = {
		askedByUserId: "13490000-0000-4000-8000-000000000003",
		askedUserId: userId,
		askedAt: "2026-11-23T01:06:00Z",
		changeCount: 1,
		status: "open",
		answeredAt: null,
	};
	const summary = {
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
		hasUnpublishedChanges: true,
		unpublishedChangeCount: 1,
		publishAsk: ask,
	};

	it("pins the displayed source and previous settings in one website connection RPC", async () => {
		const rpc = vi.fn(async () => ({ data: { ...summary, defaultBranch: "main" }, error: null }));
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);
		const previous = await client.askSurfacePublish(surfaceId, userId);
		await client.connectSurfaceWebsite({
			previous,
			source: {
				repositoryKey: "qorpera/qorpera-website",
				repositorySubpath: "landing",
				githubRepository: "Qorpera/Qorpera_Website",
				defaultBranch: "master",
			},
			externalHostUrl: "https://qorpera.com",
			externalHostProvider: "cloudflare",
			publishTarget: "github_pr",
		});
		expect(rpc).toHaveBeenCalledTimes(2);
		expect(rpc).toHaveBeenLastCalledWith("qorpera_connect_surface_website", {
			p_surface_id: surfaceId,
			p_previous: {
				repositoryKey: "surfaces/website",
				repositorySubpath: null,
				defaultBranch: "main",
				liveHeadSha: null,
				publishTarget: "qorpera_edge",
				externalHostUrl: null,
				externalHostProvider: null,
				autoPublish: false,
			},
			p_repository_key: "qorpera/qorpera-website",
			p_repository_subpath: "landing",
			p_github_repository: "Qorpera/Qorpera_Website",
			p_default_branch: "master",
			p_external_host_url: "https://qorpera.com",
			p_external_host_provider: "cloudflare",
			p_publish_target: "github_pr",
		});
		await client.connectSurfaceWebsite({
			previous,
			source: null,
			externalHostUrl: null,
			externalHostProvider: null,
			publishTarget: "qorpera_edge",
		});
		expect(rpc).toHaveBeenLastCalledWith("qorpera_connect_surface_website", {
			p_surface_id: surfaceId,
			p_previous: expect.objectContaining({ repositoryKey: "surfaces/website", defaultBranch: "main" }),
			p_repository_key: null,
			p_repository_subpath: null,
			p_github_repository: null,
			p_default_branch: null,
			p_external_host_url: null,
			p_external_host_provider: null,
			p_publish_target: "qorpera_edge",
		});
	});

	it("submits exactly the reviewed commit, code source and publish destination", async () => {
		const expected = {
			liveHeadSha: "a".repeat(40),
			repositoryKey: summary.repositoryKey,
			repositorySubpath: "docs",
			defaultBranch: "main",
			publishTarget: "github_pr",
			externalHostUrl: "https://example.com",
		};
		const rpc = vi.fn(async () => ({ data: { ...summary, ...expected }, error: null }));
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);
		const reviewed = await client.askSurfacePublish(surfaceId, userId);
		await client.publishSurface(surfaceId, undefined, reviewed);
		expect(rpc).toHaveBeenLastCalledWith("qorpera_publish_reviewed_surface", {
			p_surface_id: surfaceId,
			p_review: expected,
		});
		await expect(client.publishSurface(userId, undefined, reviewed)).rejects.toThrow("Review does not match");
		expect(rpc).toHaveBeenCalledTimes(2);
	});

	it("asks, declines and takes back through their RPCs and parses the ask", async () => {
		const rpc = vi.fn(async () => ({ data: summary, error: null }));
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);
		expect((await client.askSurfacePublish(surfaceId, userId)).publishAsk).toEqual(ask);
		await client.declineSurfacePublishAsk(surfaceId);
		await client.withdrawSurfacePublishAsk(surfaceId);
		expect(rpc.mock.calls).toEqual([
			["qorpera_ask_surface_publish", { p_surface_id: surfaceId, p_user_id: userId }],
			["qorpera_decline_surface_publish_ask", { p_surface_id: surfaceId }],
			["qorpera_withdraw_surface_publish_ask", { p_surface_id: surfaceId }],
		]);
		const bad = vi.fn(async () => ({
			data: { ...summary, publishAsk: { ...ask, askedUserId: "sofie" } },
			error: null,
		}));
		await expect(
			new CloudSurfacesClient({ rpc: bad } as unknown as SupabaseClient).askSurfacePublish(surfaceId, userId),
		).rejects.toThrow("surface.publishAsk.askedUserId");
	});
});

describe("cloud-client surface automation owners", () => {
	const automationId = "13500000-0000-4000-8000-000000000001";
	const offerId = "13500000-0000-4000-8000-000000000002";
	const jonas = "13500000-0000-4000-8000-000000000003";
	const sofie = "13500000-0000-4000-8000-000000000004";
	const automation = {
		id: automationId,
		key: "tidy-files",
		title: "Tidy Files",
		prompt: "Sort new uploads",
		scheduleSummary: "Mondays 08:00",
		targetSurfaceSlug: "files",
		outputMode: "surface_session",
		enabled: true,
		status: "idle",
		lastRunAt: null,
		lastOutcomeSummary: null,
		nextRunAt: null,
		ownable: true,
		ownerUserId: jonas,
		offer: {
			id: offerId,
			fromUserId: jonas,
			toUserId: sofie,
			offeredByUserId: jonas,
			status: "open",
			answeredAt: null,
		},
	};

	function fixture(data: unknown) {
		const rpc = vi.fn(async () => ({ data, error: null }));
		return { rpc, client: new CloudSurfacesClient({ rpc } as unknown as SupabaseClient) };
	}

	it("offers an automation and answers an offer, reading the owner and the offer back", async () => {
		const offered = fixture({ moved: false, automation });
		expect(await offered.client.offerAutomation(automationId, sofie)).toMatchObject({
			ownerUserId: jonas,
			offer: { id: offerId, toUserId: sofie, status: "open" },
		});
		expect(offered.rpc).toHaveBeenCalledWith("qorpera_offer_surface_automation", {
			p_automation_id: automationId,
			p_to_user_id: sofie,
		});
		const answered = fixture({
			status: "yes",
			moved: true,
			automation: { ...automation, ownerUserId: sofie, offer: null },
		});
		expect(await answered.client.answerAutomationOffer(offerId, true)).toMatchObject({
			ownerUserId: sofie,
			offer: null,
		});
		expect(answered.rpc).toHaveBeenCalledWith("qorpera_answer_surface_automation_offer", {
			p_offer_id: offerId,
			p_yes: true,
		});
	});

	it("moves an automation to the owner's Claude login or back, and reads who pays", async () => {
		const claude = { own: true, state: "ok", resetsAt: null, ownerName: "Jonas" };
		const { rpc, client } = fixture({ ...automation, claude });
		expect(surfaceClaude(await client.setAutomationLogin(automationId, true))).toEqual(claude);
		expect(rpc).toHaveBeenCalledWith("qorpera_set_automation_login", {
			p_automation_id: automationId,
			p_claude: true,
		});
		const back = fixture(automation);
		expect(surfaceClaude(await back.client.setAutomationLogin(automationId, false))).toBeUndefined();
		expect(back.rpc).toHaveBeenCalledWith("qorpera_set_automation_login", {
			p_automation_id: automationId,
			p_claude: false,
		});
	});

	it("drops what an automation keeps from a chat, and reads what it runs on", async () => {
		const claude = { own: true, state: "ok", resetsAt: null, ownerName: "Jonas" };
		const { rpc, client } = fixture({ ...automation, claude: { ...claude, chosen: null } });
		expect(surfaceClaude(await client.followAutomationDefaults(automationId))).toEqual({ ...claude, chosen: null });
		expect(rpc).toHaveBeenCalledWith("qorpera_follow_automation_defaults", { p_automation_id: automationId });
		const chosen = { model: "claude-opus-5-6", effort: "high" };
		const kept = fixture({ ...automation, claude: { ...claude, chosen } });
		expect(surfaceClaude(await kept.client.followAutomationDefaults(automationId))?.chosen).toEqual(chosen);
	});

	it("refuses an answer without the automation, an unknown offer status or a missing owner flag", async () => {
		await expect(fixture({ moved: true }).client.offerAutomation(automationId, sofie)).rejects.toThrow();
		await expect(
			fixture({
				automation: { ...automation, offer: { ...automation.offer, status: "void" } },
			}).client.offerAutomation(automationId, sofie),
		).rejects.toThrow();
		const { ownable: _ownable, ...unowned } = automation;
		await expect(fixture([unowned]).client.listAutomations("13500000-0000-4000-8000-000000000009")).rejects.toThrow();
	});

	it("passes deduplicated previewBaseChangeIds inside p_origin_ref on startSurfaceSession without clobbering target", async () => {
		const surfaceId = "13500000-0000-4000-8000-000000000010";
		const sessionId = "13500000-0000-4000-8000-000000000011";
		const c1 = "13500000-0000-4000-8000-000000000012";
		const c2 = "13500000-0000-4000-8000-000000000013";
		const sessionPayload = {
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Promo",
			prompt: "Write promo",
			state: "queued",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [],
			messages: [],
			createdAt: "2026-11-24T06:00:00Z",
			updatedAt: "2026-11-24T06:00:00Z",
			closedAt: null,
		};

		const rpcPlain = vi.fn().mockResolvedValue({ data: sessionPayload, error: null });
		const clientPlain = new CloudSurfacesClient({ rpc: rpcPlain } as unknown as SupabaseClient);
		await clientPlain.startSurfaceSession(surfaceId, "Write promo", { previewBaseChangeIds: [c1, c1, c2] });
		expect(rpcPlain).toHaveBeenCalledWith(
			"qorpera_start_surface_session",
			expect.objectContaining({
				p_origin_ref: { previewBaseChangeIds: [c1, c2] },
			}),
		);

		const rpcTarget = vi.fn().mockResolvedValue({ data: sessionPayload, error: null });
		const clientTarget = new CloudSurfacesClient({ rpc: rpcTarget } as unknown as SupabaseClient);
		await clientTarget.startSurfaceSession(surfaceId, "Refine hero", {
			previewBaseChangeIds: [c1],
			target: {
				route: "/",
				selector: "h1",
				tagName: "h1",
				textSnippet: "Hello",
				componentHint: null,
				boundingBox: { x: 0, y: 0, width: 100, height: 40 },
				viewport: { width: 1280, height: 800 },
			},
		});
		expect(rpcTarget).toHaveBeenCalledWith(
			"qorpera_start_surface_session",
			expect.objectContaining({
				p_origin_kind: "point_to_change",
				p_origin_ref: expect.objectContaining({
					selector: "h1",
					previewBaseChangeIds: [c1],
				}),
			}),
		);
	});
});

describe("cloud-client surface change option groups", () => {
	const surfaceId = "13740000-0000-4000-8000-000000000001";
	const sessionId = "13740000-0000-4000-8000-000000000002";
	const changeA = "13740000-0000-4000-8000-000000000003";
	const changeB = "13740000-0000-4000-8000-000000000004";
	const now = "2026-11-24T08:00:00Z";

	function makeChange(id: string, seq: number, status: "staged" | "discarded", groupKey: string | null) {
		return {
			id,
			sessionId,
			surfaceId,
			seq,
			title: `Option ${seq}`,
			summary: `Summary ${seq}`,
			kind: "git_range",
			status,
			parentSha: "a".repeat(40),
			headSha: `${seq}`.repeat(40),
			dependsOnChangeIds: [],
			affectedPaths: ["index.html"],
			diffStats: { filesChanged: 1, additions: 4, deletions: 1 },
			conflictPaths: null,
			landedChangeNumber: null,
			canUndo: false,
			optionGroupKey: groupKey,
			optionGroupTitle: groupKey ? "Homepage direction" : null,
			createdAt: now,
			resolvedAt: status === "discarded" ? now : null,
		};
	}

	it("calls qorpera_choose_surface_change_option and qorpera_discard_surface_option_group", async () => {
		const chosenSession = {
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Homepage directions",
			prompt: "Try two directions",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			hasActiveChat: false,
			question: null,
			changes: [makeChange(changeA, 1, "discarded", "homepage-direction"), makeChange(changeB, 2, "staged", null)],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		};
		const discardedSession = {
			...chosenSession,
			state: "discarded",
			changes: [
				makeChange(changeA, 1, "discarded", "homepage-direction"),
				makeChange(changeB, 2, "discarded", "homepage-direction"),
			],
			closedAt: now,
		};
		const rpc = vi
			.fn()
			.mockResolvedValueOnce({ data: chosenSession, error: null })
			.mockResolvedValueOnce({ data: discardedSession, error: null });
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);

		const chosen = await client.chooseSurfaceChangeOption(changeB);
		expect(rpc).toHaveBeenNthCalledWith(1, "qorpera_choose_surface_change_option", { p_change_id: changeB });
		expect(chosen.openChangeCount).toBe(1);
		expect(chosen.changes[1]?.optionGroupKey).toBeNull();
		expect(chosen.changes[0]?.status).toBe("discarded");

		const discarded = await client.discardSurfaceOptionGroup(sessionId, "homepage-direction");
		expect(rpc).toHaveBeenNthCalledWith(2, "qorpera_discard_surface_option_group", {
			p_session_id: sessionId,
			p_option_group_key: "homepage-direction",
		});
		expect(discarded.state).toBe("discarded");
		expect(discarded.openChangeCount).toBe(0);

		rpc.mockResolvedValue({ data: chosenSession, error: null });
		const review = {
			branchHeadSha: null,
			changes: { [changeB]: ["a".repeat(40), "2".repeat(40), "staged", null] },
		};
		await client.approveSessionAll(sessionId, undefined, chosen);
		await client.chooseExploration(surfaceId, sessionId, undefined, chosen);
		await client.chooseSurfaceChangeOption(changeB, undefined, chosen);
		for (const [index, action, id] of [
			[3, "approve_all", null],
			[4, "choose_exploration", surfaceId],
			[5, "choose_option", changeB],
		] as const) {
			expect(rpc).toHaveBeenNthCalledWith(index, "qorpera_review_surface_session", {
				p_action: action,
				p_session_id: sessionId,
				p_choice_id: id,
				p_review: review,
			});
		}
		const websiteBaseSha = "b".repeat(40);
		const websiteFollowing = ["13740000-0000-4000-8000-000000000009"];
		await client.approveSessionAll(sessionId, undefined, { ...chosen, websiteBaseSha, websiteFollowing });
		expect(rpc).toHaveBeenLastCalledWith("qorpera_review_surface_session", {
			p_action: "approve_all",
			p_session_id: sessionId,
			p_choice_id: null,
			p_review: { ...review, websiteBaseSha, websiteFollowing },
		});
	});

	it("calls isolated track preview, ship, combine, and non-destructive turn cancel RPCs", async () => {
		const sessionB = "13740000-0000-4000-8000-000000000009";
		const jobId = "13740000-0000-4000-8000-000000000010";
		const previewPayload = {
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
				toggledChangeIds: [changeA],
				conflictReport: null,
				errorDetail: null,
			},
			compareFrames: [],
		};
		const sessionPayload = {
			id: sessionId,
			surfaceId,
			workerId: null,
			title: "Billing track",
			prompt: "Update billing",
			state: "ready",
			originKind: "member",
			originLabel: null,
			explorationId: null,
			explorationVariantLabel: null,
			trackBranch: "qorpera/coding/billing",
			checksSummary: { status: "passed", summary: "ok" },
			progressSteps: [{ id: "s1", label: "Build", status: "done" }],
			currentActivity: null,
			externalPr: null,
			artifacts: [],
			hasActiveChat: true,
			question: null,
			changes: [],
			messages: [],
			createdAt: now,
			updatedAt: now,
			closedAt: null,
		};
		const artifactId = "13740000-0000-4000-8000-000000000011";
		const artifactPayload = {
			id: artifactId,
			sessionId,
			surfaceId,
			kind: "mockup",
			artifactKey: "billing-mockup",
			title: "Billing mockup",
			summary: "Layout preview",
			contentFormat: "html",
			contentText: "<main>Billing</main>",
			imageRef: null,
			changeId: null,
			revision: 2,
			createdByKind: "agent",
			createdByUserId: null,
			createdAt: now,
			updatedAt: now,
		};
		const rpc = vi
			.fn()
			.mockResolvedValueOnce({ data: previewPayload, error: null })
			.mockResolvedValueOnce({ data: sessionPayload, error: null })
			.mockResolvedValueOnce({
				data: { mode: "land", sessionIds: [sessionId, sessionB], changeIds: [changeA], jobId },
				error: null,
			})
			.mockResolvedValueOnce({ data: sessionPayload, error: null })
			.mockResolvedValueOnce({ data: artifactPayload, error: null });
		const client = new CloudSurfacesClient({ rpc } as unknown as SupabaseClient);

		const preview = await client.selectSurfaceTrackPreview(surfaceId, {
			sessionId,
			activeRoute: "/billing",
		});
		expect(rpc).toHaveBeenNthCalledWith(1, "qorpera_select_surface_track_preview", {
			p_surface_id: surfaceId,
			p_session_id: sessionId,
			p_combine_session_ids: null,
			p_active_route: "/billing",
		});
		expect(preview.previewScope).toBe("track");
		expect(preview.selectedSessionId).toBe(sessionId);

		const shipped = await client.shipSurfaceTrack(sessionId, true);
		expect(rpc).toHaveBeenNthCalledWith(2, "qorpera_ship_surface_track", {
			p_session_id: sessionId,
			p_publish: true,
		});
		expect(shipped.trackBranch).toBe("qorpera/coding/billing");

		const combined = await client.combineSurfaceTracks(surfaceId, [sessionId, sessionB], true);
		expect(rpc).toHaveBeenNthCalledWith(3, "qorpera_combine_surface_tracks", {
			p_surface_id: surfaceId,
			p_session_ids: [sessionId, sessionB],
			p_land: true,
		});
		expect(combined.mode).toBe("land");

		const stopped = await client.cancelSurfaceSessionTurn(sessionId);
		expect(rpc).toHaveBeenNthCalledWith(4, "qorpera_cancel_surface_session_turn", {
			p_session_id: sessionId,
		});
		expect(stopped.state).toBe("ready");
		expect(stopped.hasActiveChat).toBe(true);

		const artifact = await client.getSurfaceSessionArtifact(artifactId);
		expect(rpc).toHaveBeenNthCalledWith(5, "qorpera_get_surface_session_artifact", {
			p_artifact_id: artifactId,
		});
		expect(artifact.contentText).toBe("<main>Billing</main>");
		expect(artifact.revision).toBe(2);
	});

	it("bounds hung surface RPCs with a deadline and threads caller AbortSignal to mutations", async () => {
		let receivedSignal: AbortSignal | undefined;
		const hungRpc = vi.fn(() => ({
			abortSignal(signal: AbortSignal) {
				receivedSignal = signal;
				return new Promise(() => undefined);
			},
		}));
		const fastTimeoutClient = new CloudSurfacesClient({ rpc: hungRpc } as unknown as SupabaseClient, {
			timeoutMs: 20,
		});
		await expect(fastTimeoutClient.deleteAutomation(surfaceId)).rejects.toBeInstanceOf(CloudRequestTimeoutError);
		expect(receivedSignal?.aborted).toBe(true);

		const caller = new AbortController();
		const reason = new Error("SURFACE_MUTATION_ABORTED");
		const abortClient = new CloudSurfacesClient({ rpc: hungRpc } as unknown as SupabaseClient, { timeoutMs: 5_000 });
		const pending = abortClient.archiveSurface(surfaceId, caller.signal);
		await Promise.resolve();
		caller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(receivedSignal?.aborted).toBe(true);
	});
});
