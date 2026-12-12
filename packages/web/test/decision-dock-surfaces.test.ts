// @vitest-environment jsdom
import type { SurfaceExplorationSet, SurfaceSession, SurfaceSummary, SurfaceWorkspace } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ConversationState } from "../src/app/company.ts";
import type { OpenQuestions } from "../src/app/open-questions.ts";
import { Store } from "../src/app/state.ts";
import { type SurfacesClient, SurfacesStore } from "../src/app/surfaces-store.ts";
import { DecisionDock } from "../src/app/views/decision-dock.ts";

const COMPANY = "00000000-0000-4000-8000-000000000010";
const SURFACE = "00000000-0000-4000-8000-000000000020";
const SESS_Q = "00000000-0000-4000-8000-000000000031";
const SESS_R = "00000000-0000-4000-8000-000000000032";
const SESS_E1 = "00000000-0000-4000-8000-000000000033";
const SESS_E2 = "00000000-0000-4000-8000-000000000034";
const EXPLORATION = "00000000-0000-4000-8000-000000000041";

function baseSession(overrides: Partial<SurfaceSession>): SurfaceSession {
	return {
		id: SESS_R,
		surfaceId: SURFACE,
		workerId: null,
		title: "Session",
		prompt: "Do work",
		state: "ready",
		originKind: "cofounder",
		originLabel: "Co-Founder",
		explorationId: null,
		explorationVariantLabel: null,
		hasActiveChat: false,
		question: null,
		changes: [],
		messages: [],
		openChangeCount: 1,
		createdAt: "2026-12-11T10:00:00.000Z",
		updatedAt: "2026-12-11T10:05:00.000Z",
		closedAt: null,
		...overrides,
	};
}

describe("DecisionDock Surface decisions strip", () => {
	it("renders Surface questions, ready tracks, and open explorations and dispatches actions", async () => {
		const surface: SurfaceSummary = {
			id: SURFACE,
			slug: "portal",
			title: "Customer Portal",
			group: "products",
			archetype: "live_build",
			kind: "web_app",
			status: "active",
			icon: "pointer",
			sourceKind: "code_repo",
			repositoryKey: "qorpera/portal",
			folderRoot: null,
			siteSlug: null,
			previewMode: "app_proxy",
			autoPublish: false,
			liveUrl: null,
			hasUnpublishedChanges: false,
			unpublishedChangeCount: 0,
			activeSessionCount: 4,
			runningSessionCount: 0,
			pendingChangeCount: 2,
			needsAttentionCount: 1,
			sortOrder: 0,
		};
		const questionSession = baseSession({
			id: SESS_Q,
			title: "Billing Auth",
			state: "needs_input",
			openChangeCount: 0,
			question: { text: "Use Stripe Tax or manual VAT?", options: ["Stripe Tax", "Manual VAT"] },
		});
		const readySession = baseSession({
			id: SESS_R,
			title: "Checkout Flow",
			state: "ready",
			openChangeCount: 1,
		});
		const expS1 = baseSession({
			id: SESS_E1,
			title: "Hero A",
			explorationId: EXPLORATION,
			explorationVariantLabel: "Editorial",
		});
		const expS2 = baseSession({
			id: SESS_E2,
			title: "Hero B",
			explorationId: EXPLORATION,
			explorationVariantLabel: "Minimal",
		});
		const exploration: SurfaceExplorationSet = {
			id: EXPLORATION,
			surfaceId: SURFACE,
			title: "Homepage Hero",
			status: "open",
			chosenSessionId: null,
			variantSessionIds: [SESS_E1, SESS_E2],
			createdAt: "2026-12-11T10:00:00.000Z",
			resolvedAt: null,
		};
		const ws: SurfaceWorkspace = {
			surface,
			briefSummary: null,
			activeSessions: [
				questionSession,
				readySession,
				expS1,
				expS2,
				baseSession({
					id: "00000000-0000-4000-8000-000000000035",
					title: "Mission only",
					approvalBlock: "mission",
				}),
				baseSession({
					id: "00000000-0000-4000-8000-000000000036",
					title: "Waiting for review",
					approvalBlock: "verification",
				}),
			],
			recentHistory: [],
			explorations: [exploration],
			previewState: {
				surfaceId: SURFACE,
				mode: "single",
				primary: {
					previewId: null,
					status: "live_baseline",
					doorActionUrl: null,
					memberPass: null,
					activeRoute: "/",
					toggledChangeIds: [],
					conflictReport: null,
					errorDetail: null,
				},
				compareFrames: [],
			},
		};

		const replySurfaceSession = vi.fn(async () => ({ ...questionSession, state: "queued" as const, question: null }));
		const approveSessionAll = vi.fn(async () => ({
			...readySession,
			state: "completed" as const,
			openChangeCount: 0,
		}));
		const client = {
			isSurfacesEnabled: vi.fn(async () => true),
			listSurfaces: vi.fn(async () => [surface]),
			listSurfaceAutomations: vi.fn(async () => []),
			getSurfaceWorkspace: vi.fn(async () => ws),
			setPreviewSelection: vi.fn(async () => ws.previewState),
			replySurfaceSession,
			approveSessionAll,
		} as unknown as SurfacesClient;

		const ac = new AbortController();
		const surfaces = new SurfacesStore({
			companyId: COMPANY,
			client,
			synthesize: () => ({ companyId: COMPANY, sites: [], pages: [] }),
			migration: () => ({ companyId: COMPANY, agents: [], boards: [] }),
			signal: ac.signal,
			unavailableMessage: "Surfaces unavailable",
		});
		await surfaces.load();
		await surfaces.refreshWorkspace(SURFACE);

		const openQuestionsStore = new Store({
			questions: [],
			decisions: [],
			read: true,
			unavailable: false,
		});
		const fakeQuestions = {
			store: openQuestionsStore,
			watch: () => () => undefined,
			unsettledDrafts: () => [],
			mayVote: () => false,
			canChooseMailAddress: () => false,
			conversationState: () => undefined,
			release: () => undefined,
		} as unknown as OpenQuestions;

		const openSurface = vi.fn();
		const dock = new DecisionDock({
			questions: fakeQuestions,
			agent: () => undefined,
			memberName: () => "Founder",
			conversation: () => new Store({} as ConversationState),
			surfaces,
			openSurface,
		});

		expect(dock.el.hidden).toBe(false);
		expect(dock.el.textContent).toContain("Surface updates ready (3)");
		expect(dock.el.textContent).toContain("Use Stripe Tax or manual VAT?");
		expect(dock.el.textContent).toContain("Homepage Hero");
		expect(dock.el.textContent).toContain("Checkout Flow");
		expect(dock.el.textContent).not.toContain("Mission only");
		expect(dock.el.textContent).not.toContain("Waiting for review");

		const answerButtons = [...dock.el.querySelectorAll<HTMLButtonElement>('[data-act="surface-answer"]')];
		expect(answerButtons.map((b) => b.textContent)).toEqual(["Stripe Tax", "Manual VAT"]);
		answerButtons[0]!.click();
		await new Promise((r) => setTimeout(r, 0));
		expect(replySurfaceSession).toHaveBeenCalledWith(SESS_Q, "Stripe Tax");

		dock.el.querySelector<HTMLButtonElement>('[data-act="surface-approve"]')!.click();
		await new Promise((r) => setTimeout(r, 0));
		expect(approveSessionAll).toHaveBeenCalledWith(SESS_R, undefined, readySession);

		dock.el.querySelector<HTMLButtonElement>('[data-act="surface-compare"]')!.click();
		expect(openSurface).toHaveBeenCalledWith("portal");
		expect(surfaces.state.mode).toBe("compare");

		dock.dispose();
		surfaces.dispose();
	});
});
