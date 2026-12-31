// @vitest-environment jsdom
import {
	CloudSurfacesClient,
	CloudSurfacesError,
	SURFACE_CLAUDE_STATES,
	type SurfaceClaude,
	surfaceClaude,
} from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary, SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { automationOwnerView } from "../src/app/automation-owner.ts";
import {
	automationClaudeNote,
	claudeCannotStart,
	claudeLine,
	closedByClaude,
	repairReason,
	routineClaudeNote,
} from "../src/app/surface-claude.ts";
import type { AutomationLogin, SurfacesStore } from "../src/app/surfaces-store.ts";
import { AppWorkbenchView } from "../src/app/views/app-workbench-view.ts";
import { SurfaceAgentsWindow } from "../src/app/views/surface-agents-window.ts";
import { crewLook } from "../src/app/views/surface-crew.ts";
import { openScheduleAgentSheet } from "../src/app/views/surface-migration-sheet.ts";
import { SurfaceSessionDrawer, sessionMark } from "../src/app/views/surface-session-drawer.ts";
import { SurfaceView } from "../src/app/views/surface-view.ts";
import { fmtTime } from "../src/ui/dom.ts";
import { setLanguagePreference, untranslated } from "../src/ui/preferences.ts";
import { id, settle } from "./fixtures.ts";
import {
	CHANGES,
	fakeClient,
	MESSAGE_IDS,
	SESSION,
	SURFACE,
	session,
	sessionMessage,
	storeWith,
	summary,
	workspace,
} from "./surface-fixtures.ts";

const RESET = "2099-01-01T00:00:00.000Z";
const REFUSED =
	"Your Claude login can't pay for this right now. Sign in to Claude in Settings → AI subscriptions, then try again.";
const TEAMMATE = "This session runs on Sofie's Claude account. Start your own session to go on.";
const app: SurfaceSummary = summary({
	slug: "web-app",
	kind: "web_app",
	icon: "spark",
	repositoryKey: "qorpera/app-a",
	repositorySubpath: "packages/web",
	defaultBranch: "main",
});
const cleanups: (() => void)[] = [];

beforeEach(() => {
	setLanguagePreference("en");
	localStorage.clear();
});
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	document.body.replaceChildren();
	setLanguagePreference("system");
	vi.restoreAllMocks();
});

const claude = (more: Partial<SurfaceClaude> = {}): SurfaceClaude => ({
	own: true,
	state: "ok",
	resetsAt: null,
	ownerName: "Sofie",
	...more,
});
function paid(more: Partial<SurfaceClaude> = {}, overrides: Partial<SurfaceSession> = {}): SurfaceSession {
	return { ...session([], overrides), claude: claude(more) } as SurfaceSession;
}
const refused = () => Promise.reject(new CloudSurfacesError("Words of the server", "QRC04"));

async function storeOf(
	sessions: readonly SurfaceSession[],
	client: Parameters<typeof fakeClient>[0] = {},
	surface = summary(),
): Promise<SurfacesStore> {
	const store = storeWith(
		fakeClient({
			listSurfaces: vi.fn(async () => [surface]),
			getSurfaceWorkspace: vi.fn(async () => workspace(sessions, { surface })),
			...client,
		}),
	);
	cleanups.push(() => store.dispose());
	await store.load();
	await store.openSurface(surface.slug);
	return store;
}
function lifetime(): AbortSignal {
	const abort = new AbortController();
	cleanups.push(() => abort.abort());
	return abort.signal;
}

describe("whose Claude login pays for a session", () => {
	const time = fmtTime(RESET);
	const lines: Record<SurfaceClaude["state"], readonly [string, string]> = {
		ok: ["Runs on your Claude login.", "Runs on Sofie's Claude account."],
		used_up: [
			`Your Claude login is used up until ${time}. Work here waits until then.`,
			`Sofie's Claude account can't pay until ${time}. Work here waits until then.`,
		],
		sign_in: [
			"Work here waits for you to sign in to Claude again in Settings → AI subscriptions.",
			"Work here waits until Sofie's Claude account works again.",
		],
		slots: [
			"Your Claude login is busy with other work. Work here starts when there is room.",
			"Sofie's Claude account is busy with other work. Work here starts when there is room.",
		],
		ended: [
			"Your Claude login is signed out, so work here has stopped. Sign in to Claude in Settings → AI subscriptions, then reply here to go on.",
			"Sofie's Claude account no longer pays for work here, so it has stopped.",
		],
		off: ["Claude can't run work here right now.", "Claude can't run work here right now."],
	};

	it.each(SURFACE_CLAUDE_STATES)("says it to the owner and to a teammate: %s", (state) => {
		const resetsAt = state === "used_up" ? RESET : null;
		expect(claudeLine(paid({ state, resetsAt }, { state: "running" }))).toBe(lines[state][0]);
		expect(claudeLine(paid({ own: false, state, resetsAt }, { state: "running" }))).toBe(lines[state][1]);
	});

	it("says it in Danish, for a failed session and a teammate without a name too", () => {
		setLanguagePreference("da");
		for (const own of [true, false])
			for (const state of SURFACE_CLAUDE_STATES)
				for (const at of ["running", "failed"] as const)
					for (const resetsAt of [RESET, null]) {
						const said = claudeLine(paid({ own, state, resetsAt, ownerName: null }, { state: at }))!;
						expect(said).not.toMatch(/ChatGPT|OpenAI|Codex/);
					}
		expect(closedByClaude(paid({ own: false }))).toBe(
			"Sessionen kører på Sofies Claude-konto. Start din egen session for at gå videre.",
		);
		expect(claudeCannotStart()).toBe(
			"Dit Claude-login kan ikke betale for det lige nu. Log ind på Claude under Indstillinger → AI-abonnementer, og prøv igen.",
		);
		expect(untranslated()).toEqual([]);
	});

	it("says nothing on a session Claude does not pay for, or one that is over", () => {
		expect(claudeLine(session([], { state: "running" }))).toBeUndefined();
		expect(closedByClaude(session([]))).toBeUndefined();
		expect(claudeLine(paid({}, { state: "completed" }))).toBeUndefined();
		expect(sessionMark(session([], { state: "running" }))).toEqual({ mark: "is-running", label: "" });
		expect(crewLook(session([], { state: "running" })).label).toBe("Working");
	});

	it("does not call a waiting session working", () => {
		for (const state of ["used_up", "sign_in", "slots"] as const) {
			expect(sessionMark(paid({ state }, { state: "running" }))).toEqual({ mark: "", label: "Waiting" });
			expect(crewLook(paid({ state }, { state: "queued" })).label).toBe("Waiting");
		}
		expect(crewLook(paid({}, { state: "running" })).label).toBe("Working");
	});
});

describe("a refusal of Claude on an Interface", () => {
	it("shows one sentence and keeps no dead retry: start, reply, retry, hand-off, reconcile", async () => {
		const start = vi.fn(refused);
		const reply = vi.fn(refused);
		const store = await storeOf([paid({}, { state: "failed" })], {
			startSurfaceSession: start,
			replySurfaceSession: reply,
			spawnCrossSurfaceSession: vi.fn(refused),
			reconcileChanges: vi.fn(refused),
			ensureSurfaceReconciliation: vi.fn(refused),
		});
		const said = async (work: Promise<unknown>) => {
			const result = await work;
			const error = store.state.error;
			store.clearError();
			return [Boolean(result), error];
		};
		expect(await said(store.startSession(SURFACE, "Build it"))).toEqual([false, REFUSED]);
		expect(await said(store.reply(SESSION, "Go on"))).toEqual([false, REFUSED]);
		expect(await said(store.retrySession(SESSION))).toEqual([false, REFUSED]);
		expect(
			await said(
				store.spawnCrossSurfaceSession({
					sourceSurfaceId: SURFACE,
					targetSurfaceSlug: "website",
					prompt: "Carry on",
				}),
			),
		).toEqual([false, REFUSED]);
		expect(await said(store.reconcileChanges(SURFACE, [CHANGES[0]]))).toEqual([false, REFUSED]);
		expect(await said(store.ensureReconciliation(SURFACE, [CHANGES[0]], [], true))).toEqual([false, REFUSED]);
		expect(store.state.notes).toEqual([]);
		expect(store.state.busy).toEqual({});
		reply.mockResolvedValueOnce(paid({}, { state: "running" }) as never);
		expect(await store.reply(SESSION, "Go on")).toBe(true);
	});

	it("keeps other refusals in the words they had", async () => {
		const store = await storeOf([session([])], {
			startSurfaceSession: vi.fn(async () => {
				throw new CloudSurfacesError("Another refusal", "55000");
			}),
		});
		await store.startSession(SURFACE, "Build it");
		expect(store.state.error).toBe("Another refusal");
	});

	it("leaves the typed text in the workbench, for a new session and for a reply", async () => {
		const store = await storeOf(
			[paid({}, { state: "ready" })],
			{ startSurfaceSession: vi.fn(refused), replySurfaceSession: vi.fn(refused) },
			app,
		);
		const view = new AppWorkbenchView({ store, mount: () => undefined, openMigration: () => undefined }, lifetime());
		document.body.append(view.el);
		const send = async (text: string) => {
			view.update(store.state.surfaces[0]!);
			const input = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
			input.value = text;
			input.dispatchEvent(new Event("input", { bubbles: true }));
			view.el
				.querySelector<HTMLFormElement>(".workbench-composer")!
				.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
			await settle();
			return input.value;
		};
		store.selectTrack(app.id, null);
		expect(await send("Build it")).toBe("Build it");
		store.selectTrack(app.id, SESSION);
		expect(await send("Go on")).toBe("Go on");
		expect(store.state.error).toBe(REFUSED);
	});

	it("puts the first request of a new Interface back in its field", async () => {
		const store = await storeOf([], {
			createSurface: vi.fn(async () => summary()),
			startSurfaceSession: vi.fn(refused),
		});
		await store.createSurface({ title: "Website", archetype: "live_build", initialPrompt: "Build a shop" });
		await settle();
		const view = new SurfaceView({ store, mount: () => undefined, openMigration: () => undefined }, "website");
		cleanups.push(() => view.dispose());
		document.body.append(view.el);
		view.update();
		const values = [...view.el.querySelectorAll<HTMLTextAreaElement>("textarea")].map((input) => input.value);
		expect(values).toContain("Build a shop");
		expect(store.takeUnsentStart(SURFACE)).toBeUndefined();
	});
});

describe("a teammate in a session on someone else's Claude login", () => {
	const theirs = paid(
		{ own: false },
		{ state: "needs_input", question: { text: "Blue or red?", options: ["Blue", "Red"] } },
	);

	it("may send a note in the drawer, but nothing that starts a turn, and keeps what it refused", async () => {
		const reply = vi.fn(refused);
		const note = vi.fn(async () => theirs);
		const store = await storeOf([theirs], { replySurfaceSession: reply, noteSurfaceSession: note });
		vi.spyOn(store, "teammates").mockReturnValue([{ userId: id(1), name: "Sofie Lund" }]);
		const drawer = new SurfaceSessionDrawer(store, lifetime());
		document.body.append(drawer.el);
		store.openDrawer(SURFACE, SESSION);
		drawer.update(store.state.surfaces[0]!);
		const input = drawer.el.querySelector<HTMLInputElement>(".surface-drawer-input")!;
		expect([input.disabled, input.placeholder]).toEqual([false, TEAMMATE]);
		expect(drawer.el.querySelector(".surface-drawer-working")!.textContent).toBe("Runs on Sofie's Claude account.");
		for (const answer of drawer.el.querySelectorAll<HTMLButtonElement>(".surface-answer"))
			expect(answer.disabled).toBe(true);
		await settle();
		const send = async (text: string) => {
			store.clearError();
			input.value = text;
			drawer.el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await settle();
			return [input.value, store.state.error];
		};
		expect(await send("Make it blue")).toEqual(["Make it blue", TEAMMATE]);
		expect(await send("Ask @Sofie Lund about it")).toEqual(["Ask @Sofie Lund about it", TEAMMATE]);
		expect(note).not.toHaveBeenCalled();
		expect(await send("@Sofie Lund is this right?")).toEqual(["", undefined]);
		expect(note).toHaveBeenCalledExactlyOnceWith(SESSION, "@Sofie Lund is this right?", [id(1)]);
		expect(await store.reply(SESSION, "Blue")).toBe(false);
		expect(store.state.error).toBe(TEAMMATE);
		expect(reply).not.toHaveBeenCalled();
	});

	it("finds them closed in the workbench and the agents window", async () => {
		const store = await storeOf([theirs], {}, app);
		const view = new AppWorkbenchView({ store, mount: () => undefined, openMigration: () => undefined }, lifetime());
		document.body.append(view.el);
		store.selectTrack(app.id, SESSION);
		view.update(store.state.surfaces[0]!);
		const input = view.el.querySelector<HTMLTextAreaElement>(".workbench-composer-input")!;
		expect([input.disabled, input.placeholder]).toEqual([true, TEAMMATE]);
		expect(view.el.querySelector(".workbench-composer-length")!.textContent).toBe("Runs on Sofie's Claude account.");
		for (const answer of view.el.querySelectorAll<HTMLButtonElement>(".workbench-answer"))
			expect(answer.disabled).toBe(true);

		const agents = new SurfaceAgentsWindow(store, lifetime());
		agents.update(store.state.surfaces[0]!);
		const reply = agents.el.querySelector<HTMLInputElement>(".surface-agent-reply-input")!;
		expect([reply.disabled, reply.placeholder]).toEqual([true, TEAMMATE]);
		expect(agents.el.textContent).toContain("Runs on Sofie's Claude account.");
	});

	it("leaves the owner's field and answers open, and an ordinary session as it was", async () => {
		for (const [listed, line] of [
			[{ ...theirs, claude: claude() } as SurfaceSession, "Runs on your Claude login."],
			[session([], { state: "needs_input", question: theirs.question }), undefined],
		] as const) {
			const store = await storeOf([listed]);
			const drawer = new SurfaceSessionDrawer(store, lifetime());
			store.openDrawer(SURFACE, SESSION);
			drawer.update(store.state.surfaces[0]!);
			const input = drawer.el.querySelector<HTMLInputElement>(".surface-drawer-input")!;
			expect([input.disabled, input.placeholder]).toEqual([false, "Steer this session…"]);
			expect(drawer.el.querySelector<HTMLButtonElement>(".surface-answer")!.disabled).toBe(false);
			expect(drawer.el.querySelector(".surface-drawer-working")?.textContent).toBe(line);
		}
	});
});

describe("a session that failed on Claude", () => {
	const STORED =
		"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.";
	async function failed(more: Partial<SurfaceClaude>) {
		const messages = [sessionMessage(MESSAGE_IDS[0], "system", STORED)];
		const store = await storeOf([paid(more, { state: "failed", messages })]);
		const drawer = new SurfaceSessionDrawer(store, lifetime());
		document.body.append(drawer.el);
		store.openDrawer(SURFACE, SESSION);
		drawer.update(store.state.surfaces[0]!);
		return {
			text: drawer.el.querySelector(".surface-failed p")!.textContent,
			retry: drawer.el.querySelector<HTMLButtonElement>('[data-act="retry-session"]')!,
			said: drawer.el.querySelector(".surface-system-text")!.textContent,
		};
	}

	it("names Claude and asks its owner to reply", async () => {
		const plain = await failed({});
		expect(plain.text).toBe("The work on Claude stopped before it was done. Reply here to go on.");
		expect(plain.retry.disabled).toBe(false);
		expect((await failed({ state: "ended" })).text).toBe(
			"The work stopped because Claude needs you to sign in. Sign in to Claude in Settings → AI subscriptions, then reply here to go on.",
		);
	});

	it("tells a teammate who can go on, with no Retry to press", async () => {
		const theirs = await failed({ own: false, state: "ended" });
		expect(theirs.text).toBe(
			"The work on Sofie's Claude account stopped before it was done. Only Sofie can go on here.",
		);
		expect(theirs.retry.disabled).toBe(true);
	});

	it("shows the stored sentence in Danish", async () => {
		setLanguagePreference("da");
		expect((await failed({})).said).toBe(
			"Den Claude-konto, der betaler for sessionen, kan ikke betale lige nu. Ejeren kan se på den under Indstillinger og så svare her for at gå videre.",
		);
	});
});

describe("a session on the Claude login of someone who has left", () => {
	const gone = { own: false, ownerName: null } as const;
	const LEFT = "This session ran on the Claude account of someone who has left.";

	it("uses whole sentences, and never says that they can go on", () => {
		expect(closedByClaude(paid(gone))).toBe(`${LEFT} Start your own session to go on.`);
		for (const state of SURFACE_CLAUDE_STATES) {
			expect(claudeLine(paid({ ...gone, state }, { state: "running" }))).toBe(LEFT);
			expect(claudeLine(paid({ ...gone, state }, { state: "failed" }))).toBe(
				"The work stopped before it was done. It ran on the Claude account of someone who has left. Start your own session to go on.",
			);
		}
	});

	it("reads as whole sentences in Danish too", () => {
		setLanguagePreference("da");
		expect(closedByClaude(paid(gone))).toBe(
			"Sessionen kørte på en Claude-konto fra en, der ikke er her længere. Start din egen session for at gå videre.",
		);
		expect(claudeLine(paid(gone, { state: "failed" }))).toBe(
			"Arbejdet stoppede, før det var færdigt. Det kørte på en Claude-konto fra en, der ikke er her længere. Start din egen session for at gå videre.",
		);
		expect(untranslated()).toEqual([]);
	});
});

describe("the lines the cloud writes into a session on Claude", () => {
	const REPAIR =
		"These changes overlap and are paid for by different accounts, so nothing combines them by itself. Combine them yourself to go on.";
	const NOT_TOLD =
		"The agent was not told about this, because the Claude login that pays for this session cannot pay right now: ";
	async function shown(text: string) {
		const store = await storeOf([
			paid({}, { state: "ready", messages: [sessionMessage(MESSAGE_IDS[0], "system", text)] }),
		]);
		const drawer = new SurfaceSessionDrawer(store, lifetime());
		store.openDrawer(SURFACE, SESSION);
		drawer.update(store.state.surfaces[0]!);
		return drawer.el.querySelector(".surface-system-text")!.textContent;
	}

	it("shows them in Danish, and keeps the rest of the line as it was written", async () => {
		setLanguagePreference("da");
		expect(await shown(REPAIR)).toBe(
			"Ændringerne overlapper og betales af forskellige konti, så de bliver ikke lagt sammen af sig selv. Læg dem selv sammen for at gå videre.",
		);
		const start =
			"Agenten har ikke fået det at vide, fordi den Claude-konto, der betaler for sessionen, ikke kan betale lige nu: ";
		expect(await shown(`${NOT_TOLD}The build failed in {page}.\nSee line 4.`)).toBe(
			`${start}The build failed in {page}.\nSee line 4.`,
		);
		expect(await shown(`${NOT_TOLD}${REPAIR}`)).toContain("Læg dem selv sammen");
		expect(
			await shown(
				"The Claude plan that pays for this session reached its limit. The work goes on by itself when the limit resets.",
			),
		).toContain("når der er plads igen");
		expect(
			await shown(
				"The Claude login that pays for this session needs a new sign-in. The work goes on by itself after that.",
			),
		).toContain("skal se på den under Indstillinger");
		expect(
			await shown(
				"Claude did not accept the login that pays for this session. The work tries again by itself in a few minutes.",
			),
		).toContain("prøver selv igen");
		expect(
			await shown(
				"These changes overlap and were made on a member's own Claude account, so nothing combines them by itself. Combine them yourself to go on.",
			),
		).toBe(
			"Ændringerne overlapper og er lavet på et medlems egen Claude-konto, så de bliver ikke lagt sammen af sig selv. Læg dem selv sammen for at gå videre.",
		);
		expect(
			repairReason("These changes were made on a member's own Claude account. Combine them yourself to go on."),
		).toBe("Ændringerne er lavet på et medlems egen Claude-konto. Læg dem selv sammen for at gå videre.");
		expect(repairReason("Some machine text")).toBeUndefined();
		expect(await shown("Another line")).toBe("Another line");
	});

	it("translates a line that the cloud stored as the session's own answer", async () => {
		setLanguagePreference("da");
		const line =
			"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.";
		const store = await storeOf([
			paid({}, { state: "failed", messages: [sessionMessage(MESSAGE_IDS[0], "session", line)] }),
		]);
		const drawer = new SurfaceSessionDrawer(store, lifetime());
		store.openDrawer(SURFACE, SESSION);
		drawer.update(store.state.surfaces[0]!);
		const answer = drawer.el.querySelector(".surface-message.is-session")!.textContent;
		expect(answer).not.toContain("cannot pay right now");
		expect(answer).toContain("Indstillinger");
		expect(
			await shown(
				"These changes overlap, and the Claude login of the member who approved cannot pay for combining them right now. They can sign in to Claude in Settings, then approve again.",
			),
		).toContain("godkende igen");
	});

	it("shows its own words in English, true for a plan and a key", async () => {
		const lines = [
			[
				"The Claude login that pays for this session cannot pay right now. Its owner can sign in to Claude in Settings, then reply here to go on.",
				"The Claude account that pays for this session can't pay right now. Its owner can look at it in Settings, then reply here to go on.",
			],
			[
				"The Claude plan that pays for this session reached its limit. The work goes on by itself when the limit resets.",
				"The Claude account that pays for this session reached its limit. The work goes on by itself when there is room again.",
			],
			[
				"The Claude login that pays for this session needs a new sign-in. The work goes on by itself after that.",
				"The Claude account that pays for this session needs its owner in Settings. The work goes on by itself after that.",
			],
			[
				"Claude did not accept the login that pays for this session. The work tries again by itself in a few minutes.",
				"Claude did not accept the account that pays for this session. The work tries again by itself in a few minutes.",
			],
			[
				"These changes overlap, and the Claude login of the member who approved cannot pay for combining them right now. They can sign in to Claude in Settings, then approve again.",
				"These changes overlap, and the Claude account of the member who approved can't pay for combining them right now. They can look at it in Settings, then approve again.",
			],
		] as const;
		const told =
			"The agent was not told about this, because the Claude account that pays for this session can't pay right now: ";
		for (const [stored, words] of lines) {
			expect(await shown(stored)).toBe(words);
			expect(await shown(`${NOT_TOLD}${stored}`)).toBe(`${told}${words}`);
		}
		expect(await shown(REPAIR)).toBe(REPAIR);
		expect(await shown(`${NOT_TOLD}The build failed.`)).toBe(`${told}The build failed.`);
	});
});

describe("a scheduled agent on a Claude login", () => {
	const base: SurfaceAutomationSummary = {
		id: id(10),
		key: "tidy",
		title: "Tidy",
		prompt: "Tidy the shop",
		scheduleSummary: "Every day · 09:00",
		targetSurfaceSlug: "website",
		outputMode: "surface_session",
		enabled: false,
		status: "needs_attention",
		lastRunAt: null,
		lastOutcomeSummary: null,
		nextRunAt: null,
		ownable: true,
		ownerUserId: id(1),
		offer: null,
	};
	const on = (more: Partial<SurfaceClaude>) => ({ ...base, claude: claude(more) }) as SurfaceAutomationSummary;
	const members = [
		{
			userId: id(1),
			email: "sofie@example.test",
			displayName: "Sofie",
			role: "owner" as const,
			joinedAt: "2026-11-23T08:00:00.000Z",
		},
	];
	const running = (more: Partial<SurfaceClaude>) => ({ ...on(more), enabled: true });
	const note = (automation: SurfaceAutomationSummary) =>
		automationOwnerView(automation, id(2), "contributor", members).note;

	it("says that the next run waits, never that it is paused, while the login only waits", () => {
		const time = fmtTime(RESET);
		expect(note(running({ state: "sign_in" }))).toBe("The next run waits until you sign in to Claude again");
		expect(note(running({ own: false, state: "sign_in" }))).toBe(
			"The next run waits until Sofie's Claude account works again",
		);
		expect(note(running({ state: "used_up", resetsAt: RESET }))).toBe(
			`Your Claude login is used up. The next run waits until ${time}`,
		);
		expect(note(running({ own: false, state: "used_up", resetsAt: RESET }))).toBe(
			`Sofie's Claude account can't pay right now. The next run waits until ${time}`,
		);
		expect(note(running({ state: "used_up" }))).toBe("The next run waits until your Claude login resets");
		expect(note(running({ own: false, state: "used_up" }))).toBe(
			"The next run waits until Sofie's Claude account can pay again",
		);
	});

	it("says how it starts again after a sign-out, and who has to sign in", () => {
		expect(note(running({ state: "ended" }))).toBe(
			"Its Claude login no longer pays for it. Once you are signed in to Claude in Settings, it starts by itself at its next time",
		);
		expect(note(running({ own: false, state: "ended" }))).toBe(
			"Sofie's Claude account no longer pays for it. It starts by itself at its next time once Sofie has fixed that",
		);
		expect(note(running({ state: "off" }))).toBe("Paused: Claude can't run work here right now");
	});

	it("has Danish for every state, for the owner, a teammate and someone who has left", () => {
		setLanguagePreference("da");
		for (const own of [true, false])
			for (const ownerName of ["Sofie", null])
				for (const state of SURFACE_CLAUDE_STATES)
					for (const resetsAt of [RESET, null]) {
						const said = note(running({ own, ownerName, state, resetsAt })) ?? "";
						expect(said).not.toMatch(/ChatGPT|undefined|null|\{/);
						if (state === "sign_in" || state === "used_up")
							expect(said.startsWith("På pause")).toBe(!own && ownerName === null);
					}
		expect(untranslated()).toEqual([]);
	});

	it("blames no login for one that is fine or switched off, and keeps today's words without Claude", () => {
		expect(note(running({ state: "ok" }))).toBeUndefined();
		expect(note(on({ state: "ended" }))).toBeUndefined();
		expect(note(base)).toBe("Paused: no model account pays for it");
	});

	it("shows the cloud's own words when it refuses for another reason", async () => {
		const words = "An earlier run still waits. This one was not started.";
		const store = await storeOf([], {
			toggleAutomation: vi.fn(async () => {
				throw new CloudSurfacesError(words, "55000");
			}),
		});
		store.store.set({ automations: [on({})] });
		expect(await store.toggleAutomation(base.id, true)).toBe(false);
		expect(store.state.error).toBe(words);
	});

	function sheet(store: SurfacesStore, existing?: SurfaceAutomationSummary) {
		const dialog = HTMLDialogElement.prototype;
		dialog.showModal ??= function (this: HTMLDialogElement) {
			this.open = true;
		};
		dialog.close ??= function (this: HTMLDialogElement) {
			this.open = false;
		};
		openScheduleAgentSheet(store, existing);
		const el = document.querySelector<HTMLElement>(".surface-schedule-sheet")!;
		return {
			el,
			name: el.querySelector<HTMLInputElement>("input.surface-create-input")!,
			prompt: el.querySelector<HTMLTextAreaElement>("textarea.surface-create-prompt")!,
			save: el.querySelector<HTMLButtonElement>('button[type="submit"]')!,
			status: () => el.querySelector(".surface-sheet-status")!.textContent,
		};
	}

	it("keeps what was typed when Claude cannot pay for it", async () => {
		const store = await storeOf([], { createAutomation: vi.fn(refused), toggleAutomation: vi.fn(refused) });
		const open = sheet(store);
		open.name.value = "Tidy";
		open.prompt.value = "Tidy the shop";
		open.el.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		await settle();
		expect([open.name.value, open.prompt.value, open.status(), open.save.disabled]).toEqual([
			"Tidy",
			"Tidy the shop",
			REFUSED,
			false,
		]);
		store.clearError();
		store.store.set({ automations: [on({})] });
		expect(await store.toggleAutomation(base.id, true)).toBe(false);
		expect(store.state.error).toBe(REFUSED);
	});

	describe("the login of an automation without an Interface", () => {
		const free = { ...base, targetSurfaceSlug: null, outputMode: "decision_card" } as SurfaceAutomationSummary;
		const freeOn = (more: Partial<SurfaceClaude>) => ({ ...free, claude: claude(more) }) as SurfaceAutomationSummary;
		const choice = (el: HTMLElement) => el.querySelector<HTMLElement>(".surface-schedule-login")!;
		async function open(
			automation: SurfaceAutomationSummary,
			able: boolean | readonly AutomationLogin[] = true,
			userId = id(1),
			set = vi.fn(),
			followAutomationDefaults = vi.fn(),
		) {
			const logins = typeof able === "boolean" ? (able ? (["claude", "chatgpt"] as const) : []) : able;
			const automationLogins = vi.fn(async () => logins);
			const store = storeWith(
				fakeClient({
					listAutomations: vi.fn(async () => [automation]),
					setAutomationLogin: set,
					followAutomationDefaults,
				}),
				{ automationLogins, userId },
			);
			cleanups.push(() => store.dispose());
			await store.load();
			await settle();
			const opened = sheet(store, automation);
			await settle();
			return { ...opened, store, set };
		}

		it("lets its owner move it to Claude with one press, and says so", async () => {
			const set = vi.fn(async () => freeOn({}));
			const f = await open(free, true, id(1), set);
			const button = choice(f.el).querySelector("button")!;
			expect([choice(f.el).hidden, button.textContent]).toEqual([false, "Run on my Claude login"]);
			button.click();
			await settle();
			expect(set).toHaveBeenCalledWith(free.id, true);
			expect(choice(f.el).textContent).toBe("Runs on your Claude login.");
			expect(surfaceClaude(f.store.state.automations[0]!)?.own).toBe(true);
		});

		it("says what it runs on, and drops a choice made in a chat with one press", async () => {
			const runs = (el: HTMLElement) => el.querySelector<HTMLElement>(".surface-schedule-runs")!;
			const follow = vi.fn(async () => freeOn({ chosen: null }));
			const f = await open(
				freeOn({ chosen: { model: "claude-opus-5-6", effort: "high" } }),
				[],
				id(1),
				vi.fn(),
				follow,
			);
			expect(runs(f.el).hidden).toBe(false);
			expect(runs(f.el).querySelector("p")!.textContent).toBe("Opus 5.6, High, chosen in a chat");
			const button = runs(f.el).querySelector("button")!;
			expect(button.textContent).toBe("Follow my settings");
			button.click();
			await settle();
			expect(follow).toHaveBeenCalledWith(free.id);
			expect(f.set).not.toHaveBeenCalled();
			expect(runs(f.el).textContent).toBe("Follows your Default models");
			expect(runs(f.el).querySelector("button")).toBeNull();
			for (const more of [{}, { own: false, chosen: null }] satisfies Partial<SurfaceClaude>[]) {
				document.body.replaceChildren();
				expect(runs((await open(freeOn(more))).el).hidden).toBe(true);
			}
			document.body.replaceChildren();
			setLanguagePreference("da");
			const da = await open(freeOn({ chosen: { model: "claude-fable-5-2", effort: null } }));
			expect(runs(da.el).textContent).toBe("Fable 5.2, valgt i en chatFølg mine indstillinger");
		});

		it("shows the choice to a member who just took over an automation nobody owned", async () => {
			const nobody = { ...free, ownerUserId: null };
			const offerAutomation = vi.fn(async () => ({ ...free, ownerUserId: id(2) }));
			const store = storeWith(
				fakeClient({
					listAutomations: vi.fn(async () => [nobody]),
					offerAutomation,
					setAutomationLogin: vi.fn(async () => ({ ...freeOn({}), ownerUserId: id(2) })),
				}),
				{ automationLogins: vi.fn(async () => ["claude", "chatgpt"] as const), userId: id(2) },
			);
			cleanups.push(() => store.dispose());
			await store.load();
			await settle();
			const before = sheet(store, nobody);
			await settle();
			expect(choice(before.el).hidden).toBe(true);
			document.body.replaceChildren();
			expect(await store.offerAutomation(free.id, id(2))).toBe(true);
			const taken = sheet(store, nobody);
			await settle();
			expect(choice(taken.el).textContent).toBe("Run on my Claude login");
			choice(taken.el).querySelector("button")!.click();
			await settle();
			document.body.replaceChildren();
			const again = sheet(store, nobody);
			await settle();
			expect(choice(again.el).textContent).toBe("Run on my ChatGPT login");
		});

		it("keeps the way back to ChatGPT, also when Claude is signed out", async () => {
			const set = vi.fn(async () => free);
			const f = await open(freeOn({ state: "ended" }), true, id(1), set);
			const button = choice(f.el).querySelector("button")!;
			expect(button.textContent).toBe("Run on my ChatGPT login");
			button.click();
			await settle();
			expect(set).toHaveBeenCalledWith(free.id, false);
			expect(choice(f.el).textContent).toBe("Runs on your ChatGPT login.");
		});

		it("asks whether coding runs on the key only when an automation it owns is off", async () => {
			const off = { ...base, status: "paused" } as SurfaceAutomationSummary;
			for (const [automation, asked] of [
				[off, 1],
				[{ ...off, ownerUserId: id(2) }, 0],
				[{ ...off, enabled: true, status: "idle" }, 0],
			] as const) {
				const codesOnKey = vi.fn(async () => true);
				const store = storeWith(fakeClient({ listAutomations: vi.fn(async () => [automation]) }), {
					codesOnKey,
					userId: id(1),
				});
				cleanups.push(() => store.dispose());
				await store.load();
				await settle();
				expect(codesOnKey).toHaveBeenCalledTimes(asked);
				expect(store.state.codesOnKey).toBe(asked === 1);
			}
		});

		it("says why one an agent made on the key is off, to its owner only", () => {
			const made = freeOn({ kind: "api_key", keyHint: "…cdef" });
			const note = (item: SurfaceAutomationSummary, viewer = id(1)) =>
				automationOwnerView(item, viewer, "owner", members).note;
			expect(note(made)).toBe("Switched off. It runs on your API key if you turn it on");
			expect(note(made, id(2))).toBeUndefined();
			expect(note(freeOn({ own: false }), id(2))).toBeUndefined();
			expect(note(freeOn({}))).toBeUndefined();
			expect(note({ ...made, enabled: true })).toBeUndefined();
			expect(note(freeOn({ kind: "api_key", state: "sign_in" }))).toContain("no longer works");
			expect(note(freeOn({ kind: "api_key", state: "off" }))).toBeUndefined();
		});

		it("knows why one just taken over or accepted arrives switched off", async () => {
			const nobody = {
				...base,
				ownerUserId: null,
				enabled: true,
				status: "needs_attention",
			} as SurfaceAutomationSummary;
			const arrived = {
				...nobody,
				ownerUserId: id(1),
				enabled: false,
				status: "paused",
			} as SurfaceAutomationSummary;
			const codesOnKey = vi.fn(async () => true);
			const store = storeWith(
				fakeClient({
					listAutomations: vi.fn(async () => [nobody]),
					offerAutomation: vi.fn(async () => arrived),
				}),
				{ codesOnKey, userId: id(1) },
			);
			cleanups.push(() => store.dispose());
			await store.load();
			expect(codesOnKey).not.toHaveBeenCalled();
			await store.offerAutomation(base.id, id(1));
			await settle();
			const view = automationOwnerView(store.state.automations[0]!, id(1), "owner", members, store.state.codesOnKey);
			expect(view.note).toBe("Switched off. It runs on your API key if you turn it on");
			const theirs = automationOwnerView(arrived, id(2), "contributor", members, true);
			expect(theirs.note).toBeUndefined();
		});

		it("says in the sheet when an Interface puts it on the owner's API key", async () => {
			const COST = "Anthropic bills you for what Claude uses.";
			const off = { ...base, status: "paused" } as SurfaceAutomationSummary;
			const cases: readonly (readonly [SurfaceAutomationSummary | undefined, boolean, string, string])[] = [
				[undefined, true, "", ""],
				[undefined, true, "website", `Runs on your Claude API key. ${COST}`],
				[undefined, false, "website", ""],
				[free, true, "website", ""],
				[off, true, "website", `Switched off. It runs on your API key if you turn it on. ${COST}`],
				[{ ...off, enabled: true, status: "idle" }, true, "website", ""],
				[{ ...off, ownerUserId: id(2) }, true, "website", ""],
				[{ ...on({ kind: "api_key" }), enabled: true }, true, "website", ""],
				[
					freeOn({ kind: "api_key" }),
					false,
					"",
					`Switched off. It runs on your API key if you turn it on. ${COST}`,
				],
				[{ ...freeOn({ kind: "api_key" }), enabled: true }, false, "", ""],
				[freeOn({}), false, "", ""],
			];
			for (const [automation, codes, target, said] of cases) {
				const store = storeWith(
					fakeClient({
						listSurfaces: vi.fn(async () => [summary({ slug: "website" })]),
						listAutomations: vi.fn(async () => (automation ? [automation] : [])),
					}),
					{ codesOnKey: async () => codes, userId: id(1) },
				);
				cleanups.push(() => store.dispose());
				await store.load();
				const f = sheet(store, automation);
				const select = f.el.querySelector<HTMLSelectElement>(".surface-schedule-select")!;
				select.value = target;
				select.dispatchEvent(new Event("change"));
				await settle();
				expect(f.el.querySelector(".surface-schedule-key")!.textContent).toBe(said);
				document.body.replaceChildren();
			}
		});

		it("names the API key and its cost, and never moves a plan's automation to it by itself", async () => {
			const cost = "Anthropic bills you for what Claude uses.";
			const set = vi.fn(async () => freeOn({ kind: "api_key" }));
			const f = await open(free, ["claude_key", "chatgpt"], id(1), set);
			expect(choice(f.el).textContent).toBe(`Run on my Claude API key${cost}`);
			choice(f.el).querySelector("button")!.click();
			await settle();
			expect(set).toHaveBeenCalledWith(free.id, true);
			expect(choice(f.el).textContent).toBe("Runs on your Claude API key.");
			document.body.replaceChildren();

			const ended = await open(freeOn({ state: "ended" }), ["claude_key", "chatgpt"]);
			expect([...choice(ended.el).querySelectorAll("button")].map((item) => item.textContent)).toEqual([
				"Run on my Claude API key",
				"Run on my ChatGPT login",
			]);
			expect(choice(ended.el).textContent).toContain(cost);
			expect(ended.set).not.toHaveBeenCalled();
			document.body.replaceChildren();
			const works = await open(freeOn({}), ["claude_key", "chatgpt"]);
			expect(choice(works.el).textContent).toBe("Run on my ChatGPT login");
		});

		it("offers nothing without such a login, with an Interface, or to anyone but its owner", async () => {
			for (const [automation, able, userId] of [
				[free, false, id(1)],
				[freeOn({}), false, id(1)],
				[base, true, id(1)],
				[on({}), true, id(1)],
				[free, true, id(2)],
				[freeOn({ own: false }), true, id(2)],
			] as const) {
				const f = await open(automation, able, userId);
				expect(choice(f.el).hidden).toBe(true);
				expect(f.el.textContent).not.toContain("Run on my");
				document.body.replaceChildren();
			}
		});

		it("says in plain words when the login cannot pay, and keeps the choice", async () => {
			for (const [automation, code, said] of [
				[free, "QRC04", REFUSED],
				[
					freeOn({}),
					"22023",
					"Your ChatGPT login can't pay for this right now. Look at it in Settings → AI subscriptions, then try again.",
				],
			] as const) {
				const set = vi.fn(() => Promise.reject(new CloudSurfacesError("Words of the server", code)));
				const f = await open(automation, true, id(1), set);
				const button = choice(f.el).querySelector("button")!;
				button.click();
				await settle();
				expect([f.status(), button.disabled]).toEqual([said, false]);
				document.body.replaceChildren();
			}
		});
	});

	it("lets a teammate turn it off but not on, and change nothing in it", async () => {
		const said = "This runs on Sofie's Claude account. Only Sofie can change it or turn it on.";
		const toggle = vi.fn(async () => on({ own: false }));
		const store = await storeOf([], { toggleAutomation: toggle });
		store.store.set({ automations: [on({ own: false })] });
		expect(await store.toggleAutomation(base.id, true)).toBe(false);
		expect(store.state.error).toBe(said);
		expect(toggle).not.toHaveBeenCalled();
		expect(await store.toggleAutomation(base.id, false)).toBe(true);
		const open = sheet(store, on({ own: false }));
		expect([open.name.disabled, open.prompt.disabled, open.save.disabled, open.status()]).toEqual([
			true,
			true,
			true,
			said,
		]);
	});
});

describe("a session on the member's own API key", () => {
	const time = fmtTime(RESET);
	const mine = { kind: "api_key", keyHint: "…cdef" } as const;

	it("says it to the owner in words that fit a key", () => {
		const lines: Record<SurfaceClaude["state"], string> = {
			ok: "Runs on your Claude API key.",
			used_up: `You reached the limit you set at Anthropic. Work goes on ${time}.`,
			sign_in: "Your Claude API key no longer works. Add a new one in Settings → AI subscriptions.",
			slots: "Your Claude API key is busy with other work. Work here starts when there is room.",
			ended: "Your Claude API key no longer pays for work here, so it has stopped. Add a key in Settings → AI subscriptions and press Use this, then reply here to go on.",
			off: "Claude can't run work here right now.",
		};
		for (const state of SURFACE_CLAUDE_STATES)
			expect(claudeLine(paid({ ...mine, state, resetsAt: RESET, holdReason: "own_limit" }))).toBe(lines[state]);
	});

	it("says that a new key must be put in use, for a session, an automation and a routine", () => {
		const ended = claude({ ...mine, state: "ended" });
		const automation = { enabled: true, claude: ended } as unknown as SurfaceAutomationSummary;
		for (const said of [
			claudeLine(paid({ ...mine, state: "ended" }, { state: "failed" })),
			routineClaudeNote(ended, false, true),
		])
			expect(said).toContain("and press Use this");
		expect(automationClaudeNote(automation)).toContain("Once a key is in use in Settings");
	});

	it("reads a teammate's payer without its kind, even if the cloud sent it", async () => {
		const raw = { ...session([]), claude: { ...claude({ own: false }), ...mine, holdReason: "credit" } };
		const client = new CloudSurfacesClient({ rpc: async () => ({ data: raw, error: null }) } as never);
		const read = await client.replySurfaceSession(SESSION, "Go on");
		expect(surfaceClaude(read)).toEqual(claude({ own: false }));
		expect(claudeLine(read)).toBe("Runs on Sofie's Claude account.");
	});

	it("does not start or continue a session with a key in the message", async () => {
		const start = vi.fn(refused);
		const reply = vi.fn(refused);
		const store = await storeOf([session([])], { startSurfaceSession: start, replySurfaceSession: reply });
		const text = "Use sk-ant-api03-FixtureKeyNotReal0123456789";
		expect(await store.startSession(SURFACE, text)).toBeUndefined();
		expect(await store.reply(SESSION, text)).toBe(false);
		expect(store.state.error).toContain("so it was not sent");
		expect([start, reply].map((call) => call.mock.calls.length)).toEqual([0, 0]);
	});

	it("has Danish for every state", () => {
		setLanguagePreference("da");
		for (const state of SURFACE_CLAUDE_STATES)
			for (const failed of [true, false])
				expect(claudeLine(paid({ ...mine, state }, failed ? { state: "failed" } : {}))).not.toMatch(/undefined|\{/);
		expect(untranslated()).toEqual([]);
	});
});

it("reads the payer off an item and nothing off one without it", () => {
	expect(surfaceClaude(paid({ state: "slots" }))?.state).toBe("slots");
	expect(surfaceClaude(session([]))).toBeUndefined();
});
