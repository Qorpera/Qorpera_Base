import type {
	MemberAgentComputerRefusal,
	MemberAgentComputerStart,
	MemberAgentMachine,
	MemberAgentMachines,
} from "@qorpera/cloud-client/cloud-member-company-computer";
import { withAbortScopes } from "../../cloud/abort-scope.ts";
import type { WebCompanyComputer } from "../../cloud/computer.ts";
import type {
	MachineActAnswer,
	MachineDesktopAction,
	MachinePointerAnswer,
	MachineScreenLook,
	MachineStartAnswer,
} from "../../cloud/machine-screens.ts";
import type { MachineStreamMessage } from "../../cloud/machine-stream.ts";
import type { RealtimeResource } from "../../cloud/realtime.ts";
import type { HostedStaffAgent } from "../../cloud/types.ts";
import { agentColor, figureFor } from "../../ui/avatar.ts";
import { attachComputerPlace } from "../../ui/computer-place.ts";
import { ComputerScene, type ScenePhase } from "../../ui/computer-scene.ts";
import { type MenuEntry, openContextMenu } from "../../ui/context-menu.ts";
import { h, icon, replace } from "../../ui/dom.ts";
import { matchesKey } from "../../ui/keys.ts";
import {
	type InputSpan,
	type InputTime,
	inputTime,
	joinInputs,
	type MachineScreenInput,
	type MachineScreenPicture,
	MachineScreenView,
	TEXT_MAX,
} from "../../ui/machine-screen-view.ts";
import { leave, zoomFrom } from "../../ui/motion.ts";
import { t } from "../../ui/preferences.ts";
import { ComputerByItself } from "./computer-by-itself.ts";
import { DesktopHoldLedger, type DesktopRelease, type DesktopTake } from "./desktop-holds.ts";

export const LOOK_EVERY_MS = 450;
export const LOOK_UNCHANGED_MS: readonly (readonly [unchanged: number, every: number])[] = [
	[13, 3000],
	[6, 2000],
	[3, 1000],
];
export const KEEP_EVERY_MS = 60_000;
const BUSY_GIVE_UP_MS = 15_000;
const BUSY_RETRY_MS = 1000;
const POINTER_EVERY_MS = 34;
const POINTER_RENEW_MS = 2500;
const POINTER_BEGIN_EVERY_MS = 1000;
const POINTER_MOVING_MS = 1000;
const POINTER_PASS_MARGIN_MS = 1000;
const POINTER_PAUSE_MS = 3000;
const POINTER_PASSING: ReadonlySet<string> = new Set([
	"DESKTOP_NOT_RUNNING",
	"MACHINE_BOOT_CHANGED",
	"MACHINE_NOT_RUNNING",
]);
const STREAM_RENEW_MS = 4000;
const STREAM_CHECK_MS = 1000;
const STREAM_OPEN_EVERY_MS = 1000;
const STREAM_RETRY_MS = 2000;
const STREAM_FAILURES = 3;
const STREAM_OFF_MS = 10 * 60_000;
const STREAM_PAUSE_MS = 3000;
const STREAM_BUSY_MS = 30_000;
const FRESH_LIST_MS = 3000;
export const INPUT_MAX_AGE_MS = 20_000;

export function inputTooOld(madeAt: InputTime, now: InputTime): boolean {
	return (
		now.wall < madeAt.wall ||
		now.mono < madeAt.mono ||
		now.wall - madeAt.wall > INPUT_MAX_AGE_MS ||
		now.mono - madeAt.mono > INPUT_MAX_AGE_MS
	);
}

const CLOCK_SLACK_MS = 1000;

export function inputSpanTooOld(made: InputSpan, now: InputTime): boolean {
	return (
		inputTooOld(made.oldest, now) ||
		inputTooOld(made.newest, now) ||
		now.wall - now.mono < made.offset - CLOCK_SLACK_MS
	);
}
export const MACHINES_EVERY_MS = 15_000;
export const LIST_OLD_MS = 2 * MACHINES_EVERY_MS;
export const SCREEN_OFF_EVERY_MS = 5000;
export const WANT_ON_MS = 3 * 60_000;
export const START_AGAIN_MS = 5500;
export const OPEN_STARTS: Readonly<Record<"asleep" | "starting" | "screenOff", boolean>> = Object.freeze({
	asleep: true,
	starting: true,
	screenOff: true,
});
export const ASK_LASTS_MS = 60_000;
const SETTLE_MS = 450;
export const PAUSE_AFTER_MS = 30 * 60_000;
const CONFIRM_EVERY_MS = 5 * 60_000;
export const MEMBER_CONFIRM_EVERY_MS = 60_000;
const BACKOFF_MS = [2000, 4000, 8000, 15_000];
const FAILURES_SHOWN = 2;

export type MachineHints = (listener: (resource: RealtimeResource) => void) => () => void;

export interface ComputerPanelOptions {
	readonly hints?: MachineHints;
	readonly decode?: (png: Blob) => Promise<MachineScreenPicture>;
	readonly ledger?: DesktopHoldLedger;
	readonly timeZone?: () => string | null | undefined;
	readonly apps?: () => readonly ComputerOpenApp[] | undefined;
	readonly chooseFile?: (signal: AbortSignal) => Promise<string | null>;
	readonly byItself?: ComputerByItself;
}

interface OpenChoice {
	readonly gen: number;
	readonly machineId: string;
	readonly path: string;
	readonly until: number;
	sent: boolean;
	notBefore: number;
	freshAfter: number | undefined;
}
const CHOICE_TURN_MS = 1000;
const OPEN_SHOWS_MS = 30_000;

export interface ComputerOpenApp {
	readonly name: string;
	readonly path: string;
}

export interface ComputerOpen {
	readonly asked?: boolean;
}

export const COMPUTER_SHOWN = [
	"loading",
	"unavailable",
	"none",
	"headless",
	"asleep",
	"starting",
	"off",
	"hidden",
	"updating",
	"image",
	"error",
	"paused",
	"controlled",
	"turning",
	"small",
	"startFailed",
	"making",
	"noStart",
] as const;
type Shown = (typeof COMPUTER_SHOWN)[number];
const failedOpenWords = () => t("The computer could not open it. Try again.");
const OPEN_OFFERED: ReadonlySet<Shown> = new Set<Shown>(["asleep", "starting", "off", "turning", "startFailed"]);
export function computerOpenOffered(shown: Shown | null): boolean {
	return shown === null || OPEN_OFFERED.has(shown);
}
export const OPEN_WAITS: ReadonlySet<Shown> = new Set<Shown>(["loading", "error", "paused", "updating"]);
export const OPEN_TAKEN_AWAY: ReadonlySet<Shown> = new Set<Shown>([
	"unavailable",
	"none",
	"headless",
	"hidden",
	"image",
	"controlled",
	"small",
	"making",
	"noStart",
]);
export function computerFileDialogStays(shown: Shown | null): boolean {
	return computerOpenOffered(shown) || (shown !== null && OPEN_WAITS.has(shown));
}

interface PageHold {
	readonly machineId: string;
	readonly epoch: number;
	readonly seat: number;
	readonly queue: QueuedAction[];
	readonly stop: AbortController;
	sending: boolean;
	readonly input: MachineScreenInput;
	readonly pointer: PointerLane;
}

interface SharedInput {
	readonly machineId: string;
	readonly epoch: number;
	readonly generation: number | null;
	readonly queue: QueuedAction[];
	readonly stop: AbortController;
	sending: boolean;
	endedLost: boolean;
	told: boolean;
	readonly input: MachineScreenInput;
	readonly pointer: PointerLane;
}

interface PointerLane {
	pass: { readonly id: string; readonly until: number; readonly endsBy: number } | null;
	pending: { readonly x: number; readonly y: number } | null;
	flight: Promise<void> | null;
	moving: Promise<void> | null;
	unsure: number;
	paused: number;
	sentAt: number;
	begunAt: number;
	done: boolean;
}

function pointerLane(): PointerLane {
	return {
		pass: null,
		pending: null,
		flight: null,
		moving: null,
		unsure: Number.NEGATIVE_INFINITY,
		paused: Number.NEGATIVE_INFINITY,
		sentAt: Number.NEGATIVE_INFINITY,
		begunAt: Number.NEGATIVE_INFINITY,
		done: false,
	};
}

function beginLaneFlight(lane: PointerLane): () => void {
	let finish: () => void = () => {};
	const flight = new Promise<void>((resolve) => {
		finish = resolve;
	});
	lane.flight = flight;
	return () => {
		if (lane.flight === flight) lane.flight = null;
		finish();
	};
}

const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
const activityListeners = new Set<(now: number) => void>();
let activityListening = false;

function onPageActivity(): void {
	const now = Date.now();
	for (const listener of activityListeners) listener(now);
}

function subscribePageActivity(listener: (now: number) => void, signal: AbortSignal): void {
	if (signal.aborted) return;
	activityListeners.add(listener);
	if (!activityListening) {
		activityListening = true;
		for (const type of ACTIVITY_EVENTS) {
			document.addEventListener(type, onPageActivity, { capture: true, passive: true });
		}
	}
	signal.addEventListener(
		"abort",
		() => {
			activityListeners.delete(listener);
			if (activityListeners.size === 0 && activityListening) {
				activityListening = false;
				for (const type of ACTIVITY_EVENTS) {
					document.removeEventListener(type, onPageActivity, { capture: true });
				}
			}
		},
		{ once: true },
	);
}

interface PageStream {
	readonly sender: PageHold | SharedInput;
	readonly stop: AbortController;
	live: boolean;
	drew: boolean;
}

interface QueuedAction {
	readonly action: MachineDesktopAction;
	readonly made: InputSpan;
}

const SHARED_SEEN_KEY = "qorpera.web.computer-shared-seen";

function sharedSeen(): boolean {
	try {
		return localStorage.getItem(SHARED_SEEN_KEY) === "1";
	} catch {
		return false;
	}
}

function storeSharedSeen(): void {
	try {
		localStorage.setItem(SHARED_SEEN_KEY, "1");
	} catch {}
}

function togetherWords(names: readonly string[]): string {
	if (names.length === 0) return "";
	if (names.length === 1) return t("{member} is using it too.", { member: names[0] as string });
	return t("{members} are using it too.", {
		members: t("{names} and {last}", { names: names.slice(0, -1).join(", "), last: names.at(-1) as string }),
	});
}

interface TakeAttempt {
	readonly machineId: string | undefined;
	readonly pressedAt: number;
	answer?: Promise<DesktopTake>;
}

export class ComputerPanel {
	readonly el: HTMLElement;
	readonly agentId: string;
	readonly #stop = new AbortController();
	readonly #spinner = h("span", { class: "computer-loading-spinner", "aria-hidden": "true" });
	readonly #status = h("p", { role: "status" }, t("Connecting…"));
	readonly #detail = h("p", { class: "computer-loading-detail", hidden: true });
	readonly #action = h("button", { type: "button", class: "computer-retry", hidden: true });
	readonly #loadingControlText = h("p", { class: "computer-loading-control", "aria-live": "polite", hidden: true });
	readonly #loadingHandBack = h(
		"button",
		{ type: "button", class: "computer-retry computer-loading-hand-back", hidden: true },
		t("Done"),
	);
	readonly #loading = h(
		"div",
		{ class: "computer-loading" },
		this.#spinner,
		this.#status,
		this.#detail,
		this.#loadingControlText,
		this.#action,
		this.#loadingHandBack,
	);
	readonly #scene: ComputerScene;
	readonly #body: HTMLDivElement;
	readonly #closeButton = h("button", {
		type: "button",
		class: "computer-close",
		"aria-label": t("Close computer"),
		title: t("Close"),
	});
	readonly #fitPreview: () => void;
	readonly #setExpanded: (expanded: boolean) => void;
	readonly #covered = new Map<HTMLElement, boolean>();
	#view: MachineScreenView | undefined;
	#close: () => void = () => {};
	#name: string;
	#poke: () => void = () => {};
	#parentGone: () => boolean = () => false;

	#listed: MemberAgentMachines | undefined;
	#listedAt = Number.NEGATIVE_INFINITY;
	#listStale = true;
	#listReads = 0;
	#movedAt = Number.NEGATIVE_INFINITY;
	#pointerOff = false;
	#stream: PageStream | undefined;
	// WHY: Pre-warmed pass+ticket started in parallel with initial look() on warm direct-to-large-view opens.
	#prewarm:
		| {
				readonly machineId: string;
				readonly holdKey: string;
				readonly promise: Promise<{
					readonly pass: string;
					readonly until: number;
					readonly endsBy: number;
					readonly ticket?: string;
					readonly ticketUntil?: number;
				} | null>;
		  }
		| undefined;
	#streamAfter = Number.NEGATIVE_INFINITY;
	#streamOff = false;
	#streamBusyTimer: ReturnType<typeof setTimeout> | undefined;
	#cachedMemberSleepMs: number | undefined;
	#heldSince: number | undefined;
	#listWaiters: { readonly after: number; readonly done: () => void }[] = [];
	#listedRead = 0;
	#chosen: string | undefined;
	#started: string | undefined;
	#machineId: string | undefined;
	#etag: string | null = null;
	#pictureOf: string | undefined;
	#screenSeen = false;
	#lastLook = Number.NEGATIVE_INFINITY;
	#delay = LOOK_EVERY_MS;
	#unchanged = 0;
	#failures = 0;
	#waking = false;
	#wakeFailed: string | undefined;
	#ask: { readonly before: number; readonly at: number } | undefined;
	#agent: HostedStaffAgent;
	readonly #timeZone: () => string | null | undefined;
	#machineState: MemberAgentMachine["state"] | undefined;
	#settleTimer: ReturnType<typeof setTimeout> | undefined;
	#wantOn: { readonly machineId: string; readonly until: number } | undefined;
	#choice: OpenChoice | undefined;
	#choiceGen = 0;
	readonly #choiceLog: {
		gen: number;
		path: string;
		sends: number;
		out: number;
		retries: number;
		ended?: "answered" | "replaced" | "said";
		said?: string;
	}[] = [];
	readonly #apps: () => readonly ComputerOpenApp[];
	readonly #chooseFile: ((signal: AbortSignal) => Promise<string | null>) | undefined;
	#fileDialog: { readonly machineId: string; readonly stop: AbortController } | undefined;
	readonly #opener: HTMLButtonElement;
	readonly #frameOpener: HTMLButtonElement;
	#opening = false;
	#enterOnOpen = false;
	#openedOn: { readonly machineId: string; readonly until: number } | undefined;
	#openNote: { readonly machineId: string; readonly words: string } | undefined;
	#openRetry: { readonly machineId: string; readonly path: string; readonly words: string } | undefined;
	readonly #openAgain = h(
		"button",
		{ type: "button", class: "machine-screen-control-hand-back machine-screen-open-again", hidden: true },
		t("Try again"),
	);
	#turningOn = false;
	#startedAt = Number.NEGATIVE_INFINITY;
	#startAnswered: { readonly machineId: string; readonly at: number } | undefined;
	#startEnded: { readonly machineId: string; readonly shown: "small" | "startFailed" } | undefined;
	#making = false;
	#startRefused: MemberAgentComputerRefusal | "failed" | undefined;
	#lastTouch = Date.now();
	#paused = false;
	#confirm = true;
	#confirmedAt = Number.NEGATIVE_INFINITY;
	#computer: WebCompanyComputer | undefined;
	#hold: PageHold | undefined;
	#wantTakeOver: number | undefined;
	#handBackFailed = false;
	#enterOnHold = false;
	#enterOnShow = false;
	#taking: TakeAttempt | undefined;
	readonly #ledger: DesktopHoldLedger;
	#releaseShown: DesktopRelease | undefined;
	#keepTimer: ReturnType<typeof setTimeout> | undefined;
	#shared: SharedInput | undefined;
	#introduce = !sharedSeen();
	#introShown = false;
	#lostShown = false;
	readonly #controlText = h("span", { class: "machine-screen-control-text" });
	readonly #controlWho = h("span", { class: "machine-screen-control-who" });
	readonly #controlNote = h("span", { class: "machine-screen-control-note", role: "status", "aria-live": "polite" });
	readonly #controlButton = h("button", { type: "button", class: "machine-screen-control-button" });
	readonly #controlHandBack = h(
		"button",
		{ type: "button", class: "machine-screen-control-hand-back", hidden: true },
		t("Done"),
	);
	readonly #controls = h(
		"div",
		{ class: "machine-screen-control", hidden: true },
		h("span", { class: "machine-screen-control-words" }, this.#controlText, this.#controlWho, this.#controlNote),
		this.#controlButton,
		this.#controlHandBack,
		this.#openAgain,
	);

	constructor(
		agent: HostedStaffAgent,
		computer?: WebCompanyComputer,
		parentSignal?: AbortSignal,
		options: ComputerPanelOptions = {},
		open: ComputerOpen = {},
	) {
		this.agentId = agent.id;
		this.#name = agent.displayName;
		this.#agent = agent;
		this.#timeZone = options.timeZone ?? (() => undefined);
		this.#scene = new ComputerScene(this.#sceneLook(undefined));
		this.#body = h("div", { class: "computer-panel-body" }, this.#scene.el, this.#loading);
		this.#parentGone = () => parentSignal?.aborted === true;
		this.#ledger = options.ledger ?? new DesktopHoldLedger(computer, parentSignal);
		const signal = AbortSignal.any([this.#stop.signal, ...(parentSignal ? [parentSignal] : [])]);
		this.#apps = () => options.apps?.() ?? [];
		this.#chooseFile = options.chooseFile;
		this.#opener = this.#openerButton(signal);
		this.#frameOpener = this.#openerButton(signal);
		this.#openAgain.addEventListener(
			"click",
			() => {
				const again = this.#openRetry;
				if (again && this.#openSaid(again)) this.#choose(again.path, signal);
			},
			{ signal },
		);
		this.el = h(
			"aside",
			{
				class: "computer-panel",
				"aria-label": t("Agent computer"),
				tabindex: "0",
			},
			this.#body,
			this.#opener,
			this.#closeButton,
		);
		this.#closeButton.addEventListener("click", () => this.#close(), { signal });
		this.#fitPreview = attachComputerPlace(this.el, signal);
		this.#setExpanded = (expanded: boolean) => {
			const from =
				this.el.isConnected && expanded !== this.el.classList.contains("is-entered")
					? this.el.getBoundingClientRect()
					: undefined;
			this.el.classList.toggle("is-entered", expanded);
			this.#fitPreview();
			zoomFrom(this.el, from);
			if (expanded) this.#coverThread();
			else {
				for (const [element, inert] of this.#covered) element.inert = inert;
				this.#covered.clear();
				this.#fitPreview();
			}
		};
		signal.addEventListener("abort", () => this.#setExpanded(false), { once: true });
		this.el.addEventListener(
			"keydown",
			(event) => {
				if (!matchesKey(event, "dismiss")) return;
				if (this.#view?.takesKeysFrom(event.target)) return;
				event.preventDefault();
				event.stopPropagation();
				if (this.#view?.entered) this.#view.back();
				else this.#close();
			},
			{ capture: true, signal },
		);
		signal.addEventListener("abort", () => this.dispose(), { once: true });
		if (signal.aborted) {
			this.dispose();
			return;
		}
		if (!computer) {
			this.#show("unavailable");
			return;
		}
		this.#computer = computer;
		this.#view = new MachineScreenView({
			mount: this.#body,
			title: this.#titleText(),
			onExpandedChange: (expanded) => {
				this.#setExpanded(expanded);
				if (!expanded && this.#introShown) this.#introduce = false;
				if (!expanded) this.#quicken();
				if (!expanded) this.#clearStreamBusyTimer();
				if (!expanded) this.#endShared();
				this.#syncControls();
			},
			...(options.decode ? { decode: options.decode } : {}),
		});
		this.#view.setOpener(this.#frameOpener);
		this.#view.setControls(this.#controls);
		this.#controls.addEventListener("pointerdown", (event) => event.stopPropagation(), { signal });
		const press = () => void this.handBack();
		this.#controlButton.addEventListener("click", press, { signal });
		this.#loadingHandBack.addEventListener("click", press, { signal });
		this.#controlHandBack.addEventListener("click", () => void this.handBack(), { signal });
		const unsubscribeHolds = this.#ledger.subscribe(() => this.#holdsChanged());
		signal.addEventListener("abort", unsubscribeHolds, { once: true });
		subscribePageActivity((now) => {
			if (this.attached) this.#touched(now);
		}, signal);
		document.addEventListener(
			"visibilitychange",
			() => {
				if (document.visibilityState !== "visible") return;
				this.#touched();
				this.#poke();
			},
			{ signal },
		);
		this.el.addEventListener("pointerdown", () => this.#quicken(), { signal });
		let tap: { readonly id: number; readonly x: number; readonly y: number } | undefined;
		this.el.addEventListener(
			"pointerdown",
			(event) => {
				const view = this.#view;
				tap =
					view?.shown &&
					!view.entered &&
					event.button === 0 &&
					event.target instanceof Element &&
					view.el.contains(event.target) &&
					!event.target.closest("button, a, input, textarea, select")
						? { id: event.pointerId, x: event.clientX, y: event.clientY }
						: undefined;
			},
			{ capture: true, signal },
		);
		this.el.addEventListener(
			"pointerup",
			(event) => {
				const at = tap;
				tap = undefined;
				if (!at || event.pointerId !== at.id || Math.hypot(event.clientX - at.x, event.clientY - at.y) >= 4) return;
				this.#view?.enterFrame();
			},
			{ capture: true, signal },
		);
		this.#action.addEventListener("click", () => void this.#act(computer, signal), { signal });
		const unsubscribe = options.hints?.((resource) => {
			if (resource !== "machines") return;
			this.#listStale = true;
			this.#quicken();
		});
		if (unsubscribe) signal.addEventListener("abort", unsubscribe, { once: true });
		if (open.asked) this.#ask = { before: this.#listReads, at: Date.now() };
		void this.#loop(computer, signal).catch(() => undefined);
	}

	ask(): void {
		if (this.#stop.signal.aborted || !this.#computer) return;
		this.#ask = { before: this.#listReads, at: Date.now() };
		this.#wakeFailed = undefined;
		this.#listStale = true;
		if (this.#paused) {
			this.#paused = false;
			this.#confirm = true;
		}
		this.#touched();
		this.#poke();
	}

	know(agent: HostedStaffAgent): void {
		this.#agent = agent;
	}

	get attached(): boolean {
		return this.el.parentElement !== null;
	}

	#coverThread(): void {
		const pane = this.el.closest(".thread-conversation");
		for (let node: Element = this.el; pane && node !== pane && node.parentElement; node = node.parentElement)
			for (const child of node.parentElement.children) {
				if (child === node || !(child instanceof HTMLElement)) continue;
				if (child.classList.contains("thread-header") || child.classList.contains("thread-foot")) continue;
				if (this.#covered.has(child)) continue;
				this.#covered.set(child, child.inert);
				child.inert = true;
			}
	}

	coverAgain(): void {
		if (this.el.classList.contains("is-entered")) this.#coverThread();
	}

	retitle(displayName: string): void {
		this.#name = displayName;
		this.#view?.setTitle(this.#titleText());
		this.#poke();
	}

	attach(body: HTMLElement, close: () => void): void {
		if (this.#stop.signal.aborted) return;
		this.#close = close;
		body.append(this.el);
		if (this.el.classList.contains("is-entered")) this.#setExpanded(true);
		this.#fitPreview();
		if (this.#paused) {
			this.#paused = false;
			this.#confirm = true;
		}
		this.#touched();
		if (this.#holding) this.#scheduleKeep(0);
		this.#poke();
	}

	enterWhenShown(): void {
		if (this.#stop.signal.aborted) return;
		this.#enterOnShow = true;
		this.#touched();
		this.#poke();
		this.#syncControls();
	}

	takeOver(): void {
		if (this.#stop.signal.aborted || !this.#computer) return;
		this.#endShared();
		this.#wantTakeOver = this.#ledger.stamp();
		this.#handBackFailed = false;
		this.#touched();
		this.#poke();
		this.#startTake();
		this.#syncControls();
	}

	#startTake(): void {
		const pressedAt = this.#wantTakeOver;
		if (this.#holding || pressedAt === undefined) return;
		const machine = this.#pick();
		if (this.#ledger.releasedSince(machine?.machineId, this.agentId, pressedAt)) {
			this.#wantTakeOver = undefined;
			this.#syncControls();
			return;
		}
		if (this.#takingLive(machine?.machineId)) return;
		const attempt: TakeAttempt = { machineId: machine?.machineId, pressedAt };
		this.#taking = attempt;
		void this.#take(machine, attempt).finally(() => {
			if (this.#taking === attempt) this.#taking = undefined;
			this.#syncControls();
		});
	}

	#takingLive(machineId: string | undefined): boolean {
		const attempt = this.#taking;
		if (!attempt || attempt.machineId !== machineId) return false;
		if (this.#ledger.releasedSince(machineId, this.agentId, attempt.pressedAt)) return false;
		return !attempt.answer || !this.#ledger.calledOff(attempt.answer);
	}

	handBack(): Promise<boolean> {
		this.#wantTakeOver = undefined;
		this.#released();
		const shown = this.#pick();
		if (shown?.control?.mine === true && shown.control.epoch !== null && shown.control.seat !== null)
			this.#ledger.owe(shown.machineId, this.agentId, shown.control.epoch, shown.control.seat);
		this.#handBackFailed = false;
		const done = this.#ledger.releaseAgent(this.agentId, "handed_back", true);
		void done.then((value) => {
			if (this.#stop.signal.aborted) return;
			this.#handBackFailed = !value && !(this.#machineId && this.#ledger.releasing(this.#machineId));
			this.#syncControls();
		});
		this.#syncControls();
		return done;
	}

	get #holding(): string | undefined {
		return this.#hold?.machineId;
	}

	get machineId(): string | undefined {
		return this.#machineId;
	}

	get holding(): boolean {
		return this.#holding !== undefined;
	}

	detach(): void {
		this.#close = () => {};
		this.#enterOnHold = false;
		this.#enterOnShow = false;
		this.#enterOnOpen = false;
		this.#openedOn = undefined;
		this.#prewarm = undefined;
		this.#clearStreamBusyTimer();
		this.#view?.back();
		this.el.remove();
		this.el.classList.remove("is-pointer-focus");
		this.#fitPreview();
		this.el.style.animation = "none";
		this.#syncControls();
	}

	focus(): void {
		this.el.focus({ preventScroll: true });
	}

	dispose(): void {
		if (this.#stop.signal.aborted) return;
		this.#endChoice("replaced");
		this.#wantTakeOver = undefined;
		this.#endShared();
		this.#released();
		this.#prewarm = undefined;
		if (this.#stream) this.#endStream(this.#stream);
		if (!this.#parentGone()) void this.#ledger.releaseAgent(this.agentId, "closed");
		this.#teardown();
	}

	#teardown(): void {
		this.#stop.abort();
		this.#poke();
		this.#close = () => {};
		this.#view?.dispose();
		clearTimeout(this.#settleTimer);
		this.#settleTimer = undefined;
		clearTimeout(this.#keepTimer);
		this.#keepTimer = undefined;
		this.#clearStreamBusyTimer();
		this.#scene.dispose();
		this.el.style.removeProperty("animation");
		leave(this.el, "is-closing", () => {
			replace(this.el);
			this.el.remove();
		});
	}

	#titleText(): string {
		return t("{name} · Computer", { name: this.#name });
	}

	async #loop(computer: WebCompanyComputer, signal: AbortSignal): Promise<void> {
		for (;;) {
			signal.throwIfAborted();
			this.#pumpChoice(computer, signal);
			if (this.#ask && Date.now() - this.#ask.at >= ASK_LASTS_MS) this.#ask = undefined;
			if (!this.attached || document.visibilityState === "hidden") {
				await this.#wait(Number.POSITIVE_INFINITY, signal);
				continue;
			}
			if (this.#paused || Date.now() - this.#lastTouch >= this.#pauseAfter()) {
				this.#paused = true;
				this.#unpicture("paused");
				await this.#wait(Number.POSITIVE_INFINITY, signal);
				continue;
			}
			const listDue = this.#listedAt + MACHINES_EVERY_MS;
			if (this.#listStale || Date.now() >= listDue) {
				this.#listStale = false;
				const read = ++this.#listReads;
				try {
					this.#listed = await computer.agentMachines(this.agentId, signal);
					this.#listedAt = Date.now();
					this.#listedRead = read;
					this.#failures = 0;
					if (this.#heldSince !== undefined && read > this.#heldSince) this.#heldSince = undefined;
					this.#heldPerList();
					const waiting = this.#listWaiters;
					this.#listWaiters = waiting.filter((waiter) => waiter.after >= read);
					for (const waiter of waiting) if (waiter.after < read) waiter.done();
					const ask = this.#ask;
					if (ask && read > ask.before) {
						this.#ask = undefined;
						if (Date.now() - ask.at < ASK_LASTS_MS) this.#askedOpen(computer, signal);
					}
				} catch {
					signal.throwIfAborted();
					this.#listStale = true;
					this.#failed();
					await this.#wait(this.#backoff(), signal);
					continue;
				}
			}
			const machine = this.#pick();
			if (machine) this.#startRefused = undefined;
			if (machine?.machineId !== this.#machineId) {
				if (this.#wantOn && this.#wantOn.machineId !== machine?.machineId) this.#wantOn = undefined;
				if (this.#choice && this.#choice.machineId !== machine?.machineId) this.#endChoice("replaced");
				this.#enterOnOpen = false;
				this.#openedOn = undefined;
				this.#startEnded = undefined;
				this.#wakeFailed = undefined;
				this.#ledger.releaseOthers(this.agentId, machine?.machineId);
				this.#screenSeen = false;
				this.#endShared(true);
				this.#prewarm = undefined;
				this.#clearStreamBusyTimer();
				if (!this.#lostShown) this.#controlNote.textContent = "";
				this.#machineId = machine?.machineId;
				this.#etag = null;
				this.#lastLook = Number.NEGATIVE_INFINITY;
				this.#view?.updating();
				this.#confirm = true;
				this.#confirmedAt = Number.NEGATIVE_INFINITY;
			}
			this.#syncOpeners();
			this.#settleChoice(computer, signal);
			if (!machine || machine.state !== "running") {
				this.#startEnded = undefined;
				this.#screenSeen = false;
				this.#view?.clear();
				this.#etag = null;
				this.#showMachine(machine);
				this.#syncControls();
				await this.#wait(this.#listedAt + MACHINES_EVERY_MS - Date.now(), signal);
				continue;
			}
			if (machine.control && !machine.control.mine) {
				this.#endShared();
				this.#unpicture("controlled", machine.control.name);
				const until = Date.parse(machine.control.until);
				const end = Number.isFinite(until) ? until + 500 : Number.POSITIVE_INFINITY;
				await this.#wait(Math.min(this.#listedAt + MACHINES_EVERY_MS, end) - Date.now(), signal);
				if (Date.now() >= end) this.#listStale = true;
				continue;
			}
			if (this.#wantTakeOver !== undefined && !this.#holding) this.#startTake();
			if (this.#streamShows(machine.machineId) && !(this.#confirm && machine.memberSleepSeconds !== null)) {
				await this.#wait(this.#listedAt + MACHINES_EVERY_MS - Date.now(), signal);
				continue;
			}
			const delay =
				Date.now() - this.#movedAt < POINTER_MOVING_MS ? Math.min(this.#delay, LOOK_EVERY_MS) : this.#delay;
			const due = this.#lastLook + delay;
			if (Date.now() < due) {
				await this.#wait(Math.min(due, this.#listedAt + MACHINES_EVERY_MS) - Date.now(), signal);
				continue;
			}
			const begun = Date.now();
			this.#lastLook = begun;
			const watching = this.#confirm;
			// WHY: Overlap pass+stream-ticket acquisition with initial look() when opening directly into the large view.
			this.#maybePrewarmStream(computer, machine);
			let look: MachineScreenLook;
			try {
				look = await computer.screens.look(machine.machineId, { etag: this.#etag, watching }, signal);
			} catch {
				signal.throwIfAborted();
				this.#failed();
				this.#delay = this.#backoff();
				continue;
			}
			signal.throwIfAborted();
			if (watching) {
				this.#confirm = false;
				this.#confirmedAt = Date.now();
			}
			this.#failures = 0;
			if (machine.machineId !== this.#machineId || this.#pick()?.machineId !== machine.machineId) continue;
			if (this.#streamShows(machine.machineId)) continue;
			if (look.kind === "picture") {
				if (await this.#view?.show(look.png)) {
					if (!this.#scene.el.hidden) this.#settle();
					this.#etag = look.etag;
					this.#pictureOf = machine.machineId;
					this.#screenSeen = true;
					this.#unchanged = 0;
					if (this.#wantOn?.machineId === machine.machineId) this.#wantOn = undefined;
					if (this.#startEnded?.machineId === machine.machineId) this.#startEnded = undefined;
					this.#loading.hidden = true;
					this.#syncControls();
				}
				this.#delay = LOOK_EVERY_MS;
				continue;
			}
			if (look.kind === "unchanged") {
				this.#unchanged++;
				this.#view?.live();
				if (!this.#screenSeen && this.#picturing()) {
					this.#screenSeen = true;
					this.#syncControls();
				}
				this.#delay = LOOK_UNCHANGED_MS.find(([after]) => this.#unchanged >= after)?.[1] ?? LOOK_EVERY_MS;
				continue;
			}
			if (look.code !== "SCREEN_TOO_SOON" && this.#screenSeen) {
				this.#screenSeen = false;
				this.#syncControls();
			}
			switch (look.code) {
				case "MACHINE_NOT_RUNNING":
				case "MACHINE_BOOT_CHANGED":
					this.#listStale = true;
					this.#delay = LOOK_EVERY_MS;
					break;
				case "SCREEN_TOO_SOON":
					this.#delay = LOOK_EVERY_MS;
					break;
				case "SCREEN_HELD":
					if (this.#picturing()) this.#view?.updating();
					else this.#unpicture("updating");
					this.#delay = 2000;
					break;
				case "DESKTOP_NOT_RUNNING":
					if (this.#wishFor(machine.machineId)) {
						if (this.#startAnswered?.machineId === machine.machineId) {
							if (begun >= this.#startAnswered.at) {
								this.#endStart(machine.machineId, "startFailed");
								this.#delay = SCREEN_OFF_EVERY_MS;
							} else {
								this.#unpicture("turning");
								this.#delay = BUSY_RETRY_MS;
							}
							break;
						}
						if (!this.#turningOn && Date.now() >= this.#startedAt + START_AGAIN_MS)
							void this.#turnOn(computer, machine.machineId, signal);
						else this.#unpicture("turning");
						this.#delay = BUSY_RETRY_MS;
						break;
					}
					this.#unpicture(this.#startEnded?.machineId === machine.machineId ? this.#startEnded.shown : "off");
					this.#delay = SCREEN_OFF_EVERY_MS;
					break;
				case "SCREEN_HIDDEN":
				case "MACHINE_NEEDS_COMPANY_VIEW":
					this.#unpicture("hidden");
					this.#delay = SCREEN_OFF_EVERY_MS;
					break;
				case "MACHINE_IMAGE_WITHOUT_SCREEN":
					this.#unpicture("image");
					this.#delay = MACHINES_EVERY_MS;
					break;
				case "DESKTOP_MEMBER_IN_CONTROL":
					this.#listStale = true;
					this.#endShared();
					this.#unpicture("controlled");
					this.#delay = LOOK_EVERY_MS;
					break;
			}
		}
	}

	#heldPerList(): void {
		const list = this.#listed;
		if (!list) return;
		this.#ledger.listed(list, this.agentId);
		if (
			this.#handBackFailed &&
			!list.machines.some((machine) => machine.control?.mine === true) &&
			!this.#ledger.has(this.agentId)
		)
			this.#handBackFailed = false;
		const shown = this.#pick();
		if (shown && !this.#holding && this.#ledger.holder(shown.machineId) !== undefined) {
			this.#controlNote.textContent = "";
			this.#held(shown.machineId);
		}
		this.#syncControls();
	}

	#holdsChanged(): void {
		if (this.#stop.signal.aborted) return;
		if (this.#hold && !this.#current(this.#hold)) this.#released();
		const release = this.#machineId ? this.#ledger.releasing(this.#machineId) : undefined;
		if (this.#releaseShown && !release) {
			this.#listStale = true;
			this.#poke();
		}
		this.#releaseShown = release;
		this.#syncControls();
	}

	async #take(machine: MemberAgentMachine | undefined, attempt: TakeAttempt): Promise<void> {
		const computer = this.#computer;
		if (!computer || this.#holding) return;
		if (this.#listed && !this.#listed.canTakeOver) this.#wantTakeOver = undefined;
		if (!machine || machine.state !== "running" || !this.#listed?.canTakeOver) return;
		attempt.answer = this.#ledger.take(machine.machineId, this.agentId, attempt.pressedAt);
		this.#syncControls();
		const hold = await attempt.answer;
		if (this.#stop.signal.aborted) return;
		if (this.#taking !== attempt) {
			if (
				hold.state === "ok" &&
				this.#holding !== machine.machineId &&
				this.#taking?.machineId !== machine.machineId
			)
				this.#ledger.release(machine.machineId, this.agentId);
			return;
		}
		this.#wantTakeOver = undefined;
		if (hold.state === "ok" && machine.machineId !== this.#pick()?.machineId)
			this.#ledger.release(machine.machineId, this.agentId);
		else if (hold.state === "ok") {
			this.#controlNote.textContent = "";
			this.#held(machine.machineId);
			this.#quicken();
		} else if (
			hold.state === "uncertain" ||
			hold.state === "releasing" ||
			(hold.state === "refused" && hold.reason === "TAKE_CALLED_OFF")
		)
			this.#controlNote.textContent = t("Private typing could not start. Try again.");
		if (hold.state === "refused") this.#listStale = true;
		this.#syncControls();
		this.#poke();
	}

	#held(machineId: string): void {
		const held = this.#ledger.holder(machineId);
		if (held === undefined) return;
		this.#hold?.stop.abort();
		this.#endShared();
		const hold: PageHold = {
			machineId,
			epoch: held.epoch,
			seat: held.seat,
			queue: [],
			stop: new AbortController(),
			sending: false,
			input: {
				act: (action, made) => this.#enqueue(hold, action, made),
				point: (at) => this.#point(hold, at),
			},
			pointer: pointerLane(),
		};
		this.#hold = hold;
		this.#scheduleKeep(KEEP_EVERY_MS);
		this.#enterOnHold = this.el.parentElement !== null;
		this.#syncControls();
		this.#view?.focusScreen();
	}

	#released(): void {
		const hold = this.#hold;
		if (!hold) return;
		hold.stop.abort();
		hold.queue.length = 0;
		this.#hold = undefined;
		if (this.#stream?.sender === hold) this.#endStream(this.#stream);
		this.#enterOnHold = false;
		clearTimeout(this.#keepTimer);
		this.#keepTimer = undefined;
		this.#controlNote.textContent = "";
		this.#lostShown = false;
		this.#syncControls();
	}

	#current(hold: PageHold): boolean {
		const held = this.#ledger.holder(hold.machineId);
		return held !== undefined && held.epoch === hold.epoch && held.seat === hold.seat;
	}

	#scheduleKeep(ms: number): void {
		clearTimeout(this.#keepTimer);
		this.#keepTimer = setTimeout(() => void this.#keep(), ms);
	}

	async #keep(): Promise<void> {
		const hold = this.#hold;
		const computer = this.#computer;
		if (!hold || !computer || this.#stop.signal.aborted) return;
		const { machineId, epoch, seat } = hold;
		if (!this.#current(hold)) {
			this.#released();
			return;
		}
		if (!this.attached) {
			this.#keepTimer = undefined;
			return;
		}
		let until: string | null | undefined;
		try {
			until = await computer.keepDesktop(machineId, epoch, seat, hold.stop.signal);
		} catch {
			until = undefined;
		}
		if (this.#stop.signal.aborted || this.#hold !== hold || !this.#current(hold)) return;
		if (until === null) {
			this.#released();
			this.#ledger.ended(machineId, epoch, seat);
			this.#listStale = true;
			this.#poke();
			return;
		}
		this.#scheduleKeep(until === undefined ? KEEP_EVERY_MS / 4 : KEEP_EVERY_MS);
	}

	#enqueue(hold: PageHold, action: MachineDesktopAction, made: InputSpan): void {
		if (
			this.#hold !== hold ||
			hold.stop.signal.aborted ||
			!this.#current(hold) ||
			this.#pick()?.machineId !== hold.machineId
		)
			return;
		this.#queue(hold, action, made);
		void this.#drain(hold);
	}

	#share(shared: SharedInput, action: MachineDesktopAction, made: InputSpan): void {
		if (this.#shared !== shared || shared.stop.signal.aborted || !this.#sharingOf(shared)) {
			if (this.#shared === shared) this.#endShared(true);
			this.#toldLost(shared);
			return;
		}
		this.#queue(shared, action, made);
		void this.#drain(shared);
	}

	#toldLost(shared: SharedInput): void {
		if (!shared.endedLost || shared.told) return;
		shared.told = true;
		this.#lostShown = true;
		this.#controlNote.textContent = t("Your last input did not go through. Try again.");
	}

	#sharedFor(machineId: string): SharedInput {
		if (this.#shared?.machineId === machineId && !this.#shared.stop.signal.aborted && this.#sharingOf(this.#shared))
			return this.#shared;
		this.#endShared();
		const shared: SharedInput = {
			machineId,
			epoch: this.#epochOf(machineId),
			generation: this.#generationOf(machineId),
			queue: [],
			stop: new AbortController(),
			sending: false,
			endedLost: false,
			told: false,
			input: {
				act: (action, made) => this.#share(shared, action, made),
				lost: () => this.#toldLost(shared),
				point: (at) => this.#point(shared, at),
			},
			pointer: pointerLane(),
		};
		this.#shared = shared;
		return shared;
	}

	#queue(sender: PageHold | SharedInput, action: MachineDesktopAction, made: InputSpan): void {
		const last = sender.queue.at(-1);
		if (
			last?.action.type === "type" &&
			action.type === "type" &&
			sender.queue.length > (sender.sending ? 1 : 0) &&
			[...last.action.text].length + [...action.text].length <= TEXT_MAX
		)
			sender.queue[sender.queue.length - 1] = {
				action: { type: "type", text: last.action.text + action.text },
				made: joinInputs(last.made, made),
			};
		else sender.queue.push({ action, made });
		sender.pointer.pending = null;
		if (this.#lostShown) {
			this.#lostShown = false;
			this.#controlNote.textContent = "";
		}
		this.#touched();
	}

	#endShared(lost = false): void {
		const shared = this.#shared;
		this.#shared = undefined;
		if (!shared) return;
		shared.endedLost = lost;
		if (shared.queue.length > 0) this.#toldLost(shared);
		shared.stop.abort();
		shared.queue.length = 0;
		if (this.#stream?.sender === shared) this.#endStream(this.#stream);
	}

	#sharing(): boolean {
		const shown = this.#pick();
		return (
			!this.#stop.signal.aborted &&
			this.attached &&
			this.#view?.entered === true &&
			this.#listed?.canTakeOver === true &&
			shown !== undefined &&
			shown.machineId === this.#machineId &&
			shown.state === "running" &&
			shown.desktopCapable &&
			this.#picturing() &&
			this.#screenSeen &&
			!shown.control &&
			this.#hold === undefined &&
			!this.#ledger.mayHold(shown.machineId) &&
			!this.#takingLive(shown.machineId) &&
			this.#wantTakeOver === undefined &&
			this.#heldSince === undefined &&
			!this.#handBackFailed
		);
	}

	#freshList(stop: AbortSignal): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const end = (fresh: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				stop.removeEventListener("abort", aborted);
				this.#listWaiters = this.#listWaiters.filter((waiter) => waiter !== entry);
				resolve(fresh);
			};
			const aborted = () => end(false);
			const timer = setTimeout(() => end(false), FRESH_LIST_MS);
			const entry = { after: this.#listReads, done: () => end(true) };
			if (stop.aborted) {
				end(false);
				return;
			}
			stop.addEventListener("abort", aborted, { once: true });
			this.#listWaiters.push(entry);
			this.#listStale = true;
			this.#poke();
		});
	}

	#sharingOf(shared: SharedInput): boolean {
		return (
			this.#shared === shared &&
			this.#pick()?.machineId === shared.machineId &&
			this.#epochOf(shared.machineId) <= shared.epoch &&
			this.#generationOf(shared.machineId) === shared.generation &&
			this.#sharing()
		);
	}

	#generationOf(machineId: string): number | null {
		return this.#listed?.machines.find((machine) => machine.machineId === machineId)?.generation ?? null;
	}

	#epochOf(machineId: string): number {
		const listed = this.#listed?.machines.find((machine) => machine.machineId === machineId)?.epoch ?? 0;
		return Math.max(listed, this.#ledger.epochOf(machineId) ?? 0);
	}

	async #drain(sender: PageHold | SharedInput): Promise<void> {
		const computer = this.#computer;
		if (sender.sending || !computer) return;
		sender.sending = true;
		const hold = "seat" in sender ? sender : undefined;
		const shared = hold ? undefined : (sender as SharedInput);
		const current = () =>
			(hold
				? this.#hold === hold && this.#pick()?.machineId === hold.machineId
				: this.#sharingOf(sender as SharedInput)) &&
			!sender.stop.signal.aborted &&
			!this.#stop.signal.aborted;
		const drop = (said: string | null) => {
			sender.queue.length = 0;
			if (said !== null) {
				this.#lostShown = true;
				this.#controlNote.textContent = said;
			}
			if (shared && this.#shared === shared) this.#endShared();
			this.#syncControls();
		};
		try {
			let busySince: number | undefined;
			let observed: QueuedAction | undefined;
			while (sender.queue.length) {
				if (!current()) {
					if (shared && this.#shared === shared) this.#endShared(true);
					else sender.queue.length = 0;
					return;
				}
				const item = sender.queue[0] as QueuedAction;
				const now = inputTime();
				if (inputSpanTooOld(item.made, now)) {
					drop(t("Your last input did not go through. Try again."));
					return;
				}
				const waited =
					busySince !== undefined ||
					now.wall - item.made.oldest.wall > BUSY_RETRY_MS ||
					now.mono - item.made.oldest.mono > BUSY_RETRY_MS;
				if (shared && waited && observed !== item) {
					const fresh = await this.#freshList(sender.stop.signal);
					if (!current()) continue;
					if (!fresh) {
						drop(t("Your last input did not go through. Try again."));
						return;
					}
					observed = item;
					continue;
				}
				observed = undefined;
				if (!(await this.#pointerSettled(sender))) continue;
				let answer: MachineActAnswer | undefined;
				try {
					answer = await computer.screens.act(
						sender.machineId,
						item.action,
						hold
							? { epoch: hold.epoch, seat: hold.seat }
							: shared?.generation !== null && shared?.generation !== undefined
								? { generation: shared.generation }
								: null,
						sender.stop.signal,
					);
				} catch {
					answer = undefined;
				}
				if (!current()) continue;
				if (answer?.kind === "done") {
					busySince = undefined;
					sender.queue.shift();
					if (!this.#lostShown) this.#controlNote.textContent = "";
					this.#syncControls();
					this.#quicken();
					continue;
				}
				const busy =
					answer?.kind === "refused" &&
					(answer.code === "DESKTOP_BUSY" || answer.code === "DESKTOP_ACTIONS_TOO_FAST");
				if (busy) {
					busySince ??= Date.now();
					if (Date.now() - busySince < BUSY_GIVE_UP_MS) {
						this.#controlNote.textContent = t("Waiting for {name} to finish a step…", { name: this.#name });
						this.#syncControls();
						await this.#streamPause(BUSY_RETRY_MS, sender.stop.signal);
						continue;
					}
					drop(t("The computer was busy, so your last input did not go through. Try again."));
					return;
				}
				const code = answer?.kind === "refused" ? answer.code : undefined;
				if (code === "DESKTOP_HELD_SINCE") {
					this.#heldSince = this.#listReads;
					this.#listStale = true;
					drop(t("Your last input did not go through. Try again."));
				} else if (code === "DESKTOP_CONTROL_ENDED" || code === "DESKTOP_MEMBER_IN_CONTROL") {
					this.#listStale = true;
					if (code === "DESKTOP_MEMBER_IN_CONTROL") this.#screenSeen = false;
					drop(null);
					if (hold) {
						this.#released();
						this.#ledger.ended(hold.machineId, hold.epoch, hold.seat);
					}
				} else if (
					code === "MACHINE_NOT_RUNNING" ||
					code === "MACHINE_BOOT_CHANGED" ||
					code === "DESKTOP_NOT_RUNNING" ||
					code === "MACHINE_IMAGE_WITHOUT_SCREEN" ||
					code === "MACHINE_NEEDS_COMPANY_VIEW" ||
					code === "DESKTOP_MACHINE_TOO_SMALL" ||
					code === "DESKTOP_DID_NOT_START"
				) {
					this.#screenSeen = false;
					this.#listStale = true;
					drop(null);
				} else drop(t("Your last input did not go through. Try again."));
				this.#quicken();
				return;
			}
		} finally {
			sender.sending = false;
			void this.#pumpPointer(sender);
		}
	}

	#point(sender: PageHold | SharedInput, at: { readonly x: number; readonly y: number } | null): void {
		const lane = sender.pointer;
		if (!at || lane.done || this.#pointerOff || sender.stop.signal.aborted || !this.#pointerCurrent(sender)) {
			lane.pending = null;
			return;
		}
		lane.pending = { x: at.x, y: at.y };
		void this.#pumpPointer(sender);
	}

	#pointerCurrent(sender: PageHold | SharedInput): boolean {
		return "seat" in sender
			? this.#hold === sender && this.#current(sender) && this.#pick()?.machineId === sender.machineId
			: this.#sharingOf(sender);
	}

	async #pumpPointer(sender: PageHold | SharedInput): Promise<void> {
		const lane = sender.pointer;
		const computer = this.#computer;
		if (!computer || lane.flight !== null || !lane.pending || lane.done || this.#pointerOff) return;
		if (sender.queue.length > 0 || sender.sending || !this.#pointerCurrent(sender)) return;
		if (Date.now() < lane.paused) {
			lane.pending = null;
			return;
		}
		const hold = "seat" in sender ? sender : undefined;
		const begins = !lane.pass || lane.pass.until - Date.now() < POINTER_RENEW_MS;
		const wait = begins
			? lane.begunAt + POINTER_BEGIN_EVERY_MS - Date.now()
			: lane.sentAt + POINTER_EVERY_MS - Date.now();
		if (wait > 0) {
			const endFlight = beginLaneFlight(lane);
			try {
				await this.#streamPause(wait, sender.stop.signal);
			} finally {
				endFlight();
			}
			if (!sender.stop.signal.aborted && lane.pending && !lane.done) void this.#pumpPointer(sender);
			return;
		}
		const endFlight = beginLaneFlight(lane);
		try {
			if (begins || !lane.pass) {
				const shared = hold ? undefined : (sender as SharedInput);
				const begin = hold
					? { epoch: hold.epoch, seat: hold.seat }
					: shared?.generation !== null && shared?.generation !== undefined
						? { generation: shared.generation }
						: null;
				if (!begin) {
					lane.done = true;
					return;
				}
				const began = Date.now();
				lane.begunAt = began;
				const answer = await computer.screens.pointer(sender.machineId, { begin }, sender.stop.signal);
				if (answer.kind === "pass")
					lane.pass = {
						id: answer.pass,
						until: began + answer.milliseconds,
						endsBy: Date.now() + answer.milliseconds + POINTER_PASS_MARGIN_MS,
					};
				else {
					lane.pending = null;
					this.#pointerRefused(sender, answer);
				}
				return;
			}
			const at = lane.pending;
			const pass = lane.pass;
			lane.pending = null;
			lane.sentAt = Date.now();
			let moved: () => void = () => {};
			lane.moving = new Promise<void>((resolve) => {
				moved = resolve;
			});
			this.#ledger.moveGoing(sender.machineId, lane.moving);
			try {
				const answer = await computer.screens.pointer(
					sender.machineId,
					{ pass: pass.id, x: at.x, y: at.y },
					sender.stop.signal,
				);
				if (answer.kind === "moved") {
					this.#movedAt = Date.now();
					if (this.#delay > LOOK_EVERY_MS) this.#quicken();
				} else this.#pointerRefused(sender, answer);
			} catch (error) {
				lane.unsure = Math.max(lane.unsure, pass.endsBy);
				this.#ledger.moveUnsure(sender.machineId, pass.endsBy);
				if (lane.pass === pass) lane.pass = null;
				throw error;
			} finally {
				lane.moving = null;
				moved();
			}
		} catch {
			if (begins) lane.pending = null;
		} finally {
			endFlight();
			if (!sender.stop.signal.aborted && lane.pending && !lane.done) void this.#pumpPointer(sender);
		}
	}

	async #pointerSettled(sender: PageHold | SharedInput): Promise<boolean> {
		const lane = sender.pointer;
		let settled = true;
		while (lane.moving) {
			settled = false;
			await lane.moving;
		}
		const unsure = lane.unsure - Date.now();
		if (unsure > 0 && !sender.stop.signal.aborted) {
			settled = false;
			await new Promise<void>((resolve) => {
				// WHY: Remove the abort listener when the timer settles normally so repeated pointer holds do not accumulate listeners.
				const onAbort = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					sender.stop.signal.removeEventListener("abort", onAbort);
					resolve();
				}, unsure);
				sender.stop.signal.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (!(await this.#ledger.movesSettled(sender.machineId, sender.stop.signal))) settled = false;
		return settled;
	}

	#pointerRefused(sender: PageHold | SharedInput, answer: MachinePointerAnswer): void {
		const lane = sender.pointer;
		lane.pass = null;
		if (answer.kind === "unavailable") {
			this.#pointerOff = true;
			lane.pending = null;
			return;
		}
		if (answer.kind !== "refused" || answer.code === "POINTER_PASS_ENDED") return;
		lane.pending = null;
		if (POINTER_PASSING.has(answer.code)) {
			lane.paused = Date.now() + POINTER_PAUSE_MS;
			this.#quicken();
			return;
		}
		lane.done = true;
		if (answer.code === "DESKTOP_HELD_SINCE" && !("seat" in sender)) this.#heldSince = this.#listReads;
		this.#listStale = true;
		this.#quicken();
	}

	#streamWanted(sender: PageHold | SharedInput): boolean {
		return (
			this.#computer?.screens.stream !== undefined &&
			!this.#stop.signal.aborted &&
			this.attached &&
			document.visibilityState !== "hidden" &&
			!this.#paused &&
			Date.now() - this.#lastTouch < this.#pauseAfter() &&
			this.#view?.entered === true &&
			this.#picturing() &&
			!this.#pointerOff &&
			!this.#streamOff &&
			Date.now() >= this.#streamAfter &&
			!sender.stop.signal.aborted &&
			!sender.pointer.done &&
			this.#pointerCurrent(sender)
		);
	}

	#streamShows(machineId: string): boolean {
		return this.#stream?.live === true && this.#stream.sender.machineId === machineId;
	}

	#syncStream(sender: PageHold | SharedInput | undefined): void {
		const stream = this.#stream;
		if (stream && (stream.sender !== sender || !this.#streamWanted(stream.sender))) this.#endStream(stream);
		if (!sender || this.#stream || !this.#streamWanted(sender)) return;
		const next: PageStream = { sender, stop: new AbortController(), live: false, drew: false };
		this.#stream = next;
		void this.#keepStream(next);
	}

	#endStream(stream: PageStream): void {
		stream.stop.abort();
		if (this.#stream !== stream) return;
		this.#stream = undefined;
		this.#view?.streamEnded();
		this.#streamLive(stream, false);
	}

	#streamLive(stream: PageStream, live: boolean): void {
		if (stream.live === live) return;
		stream.live = live;
		if (live) return;
		this.#etag = null;
		this.#quicken();
	}

	#streamHold(sender: PageHold | SharedInput): { generation: number } | { epoch: number; seat: number } | null {
		if ("seat" in sender) return { epoch: sender.epoch, seat: sender.seat };
		return sender.generation === null ? null : { generation: sender.generation };
	}

	#streamPause(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve) => {
			if (signal.aborted || ms <= 0) {
				resolve();
				return;
			}
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		});
	}

	#holdKey(hold: { generation: number } | { epoch: number; seat: number }): string {
		return "epoch" in hold ? `p:${hold.epoch}:${hold.seat}` : `s:${hold.generation}`;
	}

	#maybePrewarmStream(computer: WebCompanyComputer, machine: MemberAgentMachine): void {
		if (
			computer.screens.stream === undefined ||
			this.#stream ||
			this.#pointerOff ||
			this.#streamOff ||
			Date.now() < this.#streamAfter ||
			this.#listed?.canTakeOver !== true ||
			!(
				this.#view?.entered === true ||
				this.#enterOnShow ||
				(this.#enterOnHold && this.#holding === machine.machineId) ||
				this.#enterOnOpen
			)
		)
			return;
		let hold: { generation: number } | { epoch: number; seat: number } | null = null;
		if (this.#hold?.machineId === machine.machineId) {
			if (this.#hold.pointer.pass && this.#hold.pointer.pass.until - Date.now() >= STREAM_RENEW_MS) return;
			hold = { epoch: this.#hold.epoch, seat: this.#hold.seat };
		} else if (
			!machine.control &&
			this.#hold === undefined &&
			!this.#ledger.mayHold(machine.machineId) &&
			!this.#takingLive(machine.machineId) &&
			this.#wantTakeOver === undefined &&
			this.#heldSince === undefined &&
			!this.#handBackFailed &&
			typeof machine.generation === "number"
		) {
			if (
				this.#shared?.machineId === machine.machineId &&
				this.#shared.pointer.pass &&
				this.#shared.pointer.pass.until - Date.now() >= STREAM_RENEW_MS
			)
				return;
			hold = { generation: machine.generation };
		}
		if (!hold) return;
		const holdKey = this.#holdKey(hold);
		if (this.#prewarm?.machineId === machine.machineId && this.#prewarm.holdKey === holdKey) return;
		const machineId = machine.machineId;
		const began = Date.now();
		const promise = computer.screens
			.pointer(machineId, { begin: hold, withStreamTicket: true }, this.#stop.signal)
			.then((answer) => {
				if (answer.kind !== "pass") return null;
				return {
					pass: answer.pass,
					until: began + answer.milliseconds,
					endsBy: Date.now() + answer.milliseconds + POINTER_PASS_MARGIN_MS,
					...(answer.ticket !== undefined && answer.seconds !== undefined
						? { ticket: answer.ticket, ticketUntil: began + answer.seconds * 1000 }
						: {}),
				};
			})
			.catch(() => null);
		this.#prewarm = { machineId, holdKey, promise };
	}

	#clearStreamBusyTimer(): void {
		if (this.#streamBusyTimer !== undefined) {
			clearTimeout(this.#streamBusyTimer);
			this.#streamBusyTimer = undefined;
		}
	}

	#waitLaneFlight(flight: Promise<void>, timeoutMs: number, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve) => {
			if (signal.aborted || timeoutMs <= 0) {
				resolve();
				return;
			}
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			signal.addEventListener("abort", done, { once: true });
			void flight.then(done);
		});
	}

	async #renewPass(
		sender: PageHold | SharedInput,
		signal: AbortSignal,
		withStreamTicket = false,
	): Promise<{ readonly ok: boolean; readonly ticket?: string }> {
		const lane = sender.pointer;
		const computer = this.#computer;
		const deadline = Date.now() + POINTER_RENEW_MS * 2;
		while (lane.flight !== null && !signal.aborted) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await this.#waitLaneFlight(lane.flight, remaining, signal);
		}
		const lasts = () => lane.pass !== null && lane.pass.until > Date.now();
		if (!computer || signal.aborted || lane.flight !== null || lane.done || this.#pointerOff) return { ok: false };
		const begin = this.#streamHold(sender);
		if (!begin) {
			lane.done = true;
			return { ok: false };
		}
		if (!lane.pass) {
			const prewarm = this.#prewarm;
			if (prewarm && prewarm.machineId === sender.machineId && prewarm.holdKey === this.#holdKey(begin)) {
				this.#prewarm = undefined;
				const endFlight = beginLaneFlight(lane);
				try {
					const warm = await prewarm.promise;
					if (signal.aborted || lane.done || this.#pointerOff) return { ok: false };
					if (warm && warm.until > Date.now()) {
						lane.pass = { id: warm.pass, until: warm.until, endsBy: warm.endsBy };
						return {
							ok: true,
							...(withStreamTicket && warm.ticket && (warm.ticketUntil ?? 0) > Date.now()
								? { ticket: warm.ticket }
								: {}),
						};
					}
				} finally {
					endFlight();
					if (!sender.stop.signal.aborted && lane.pending && !lane.done) void this.#pumpPointer(sender);
				}
			}
		}
		if (lane.pass && lane.pass.until - Date.now() >= STREAM_RENEW_MS) return { ok: true };
		if (Date.now() < lane.paused || Date.now() < lane.begunAt + POINTER_BEGIN_EVERY_MS) return { ok: lasts() };
		const wantTicket = withStreamTicket && !this.#streamOff && computer.screens.stream !== undefined;
		const endFlight = beginLaneFlight(lane);
		try {
			const began = Date.now();
			lane.begunAt = began;
			const answer = await computer.screens.pointer(
				sender.machineId,
				wantTicket ? { begin, withStreamTicket: true } : { begin },
				sender.stop.signal,
			);
			if (answer.kind === "pass") {
				lane.pass = {
					id: answer.pass,
					until: began + answer.milliseconds,
					endsBy: Date.now() + answer.milliseconds + POINTER_PASS_MARGIN_MS,
				};
				return { ok: true, ...(answer.ticket !== undefined ? { ticket: answer.ticket } : {}) };
			}
			this.#pointerRefused(sender, answer);
			return { ok: false };
		} catch {
			return { ok: lasts() };
		} finally {
			endFlight();
			if (!sender.stop.signal.aborted && lane.pending && !lane.done) void this.#pumpPointer(sender);
		}
	}

	async #keepStream(stream: PageStream): Promise<void> {
		const { sender } = stream;
		const signal = stream.stop.signal;
		const open = this.#computer?.screens.stream;
		let tick: ReturnType<typeof setTimeout> | undefined;
		let checkingRenew = false;
		const check = () => {
			if (signal.aborted) return;
			if (!this.#streamWanted(sender)) {
				this.#endStream(stream);
				return;
			}
			if (!checkingRenew && (!sender.pointer.pass || sender.pointer.pass.until - Date.now() < STREAM_RENEW_MS)) {
				checkingRenew = true;
				void this.#renewPass(sender, signal).finally(() => {
					checkingRenew = false;
				});
			}
			tick = setTimeout(check, STREAM_CHECK_MS);
		};
		tick = setTimeout(check, STREAM_CHECK_MS);
		signal.addEventListener("abort", () => clearTimeout(tick), { once: true });
		let failures = 0;
		let openedAt = Number.NEGATIVE_INFINITY;
		try {
			while (open && !signal.aborted) {
				const renewed = await this.#renewPass(sender, signal, true);
				if (!renewed.ok || !sender.pointer.pass) {
					if (signal.aborted || sender.pointer.done || this.#pointerOff) return;
					if (++failures >= STREAM_FAILURES) {
						this.#streamAfter = Date.now() + STREAM_OFF_MS;
						return;
					}
					await this.#streamPause(STREAM_RETRY_MS * failures, signal);
					continue;
				}
				const passBeforeWait = sender.pointer.pass.id;
				const hold = this.#streamHold(sender);
				if (!hold) return;
				await this.#streamPause(openedAt + STREAM_OPEN_EVERY_MS - Date.now(), signal);
				const pass = sender.pointer.pass;
				if (signal.aborted || !pass) continue;
				const ticket = pass.id === passBeforeWait ? renewed.ticket : undefined;
				openedAt = Date.now();
				stream.drew = false;
				const end = await open(
					sender.machineId,
					{ pass: pass.id, hold, ...(ticket !== undefined ? { ticket } : {}) },
					(message) => this.#streamMessage(stream, message),
					signal,
				).catch(() => ({ kind: "failed", delivered: false }) as const);
				if (signal.aborted) return;
				const drew = stream.drew;
				this.#view?.streamEnded();
				this.#streamLive(stream, false);
				if (end.kind === "closed") return;
				if (end.kind === "unavailable") {
					this.#streamOff = true;
					return;
				}
				if (end.kind === "refused" && end.code === "POINTER_PASS_ENDED" && !end.delivered) {
					if (sender.pointer.pass?.id === pass.id) sender.pointer.pass = null;
				} else if (end.kind === "refused" && end.code === "STREAM_BUSY") {
					this.#streamAfter = Date.now() + STREAM_BUSY_MS;
					this.#clearStreamBusyTimer();
					this.#streamBusyTimer = setTimeout(() => {
						this.#streamBusyTimer = undefined;
						if (!this.#stop.signal.aborted && this.attached && this.#view?.entered) this.#syncControls();
					}, STREAM_BUSY_MS);
					return;
				} else if (end.kind === "refused" || end.kind === "desktop") {
					this.#streamRefused(sender, end.code);
					return;
				}
				if (end.kind === "renew" && drew) {
					failures = 0;
					continue;
				}
				failures = drew ? 1 : failures + 1;
				if (failures >= STREAM_FAILURES) {
					this.#streamAfter = Date.now() + STREAM_OFF_MS;
					return;
				}
				await this.#streamPause(STREAM_RETRY_MS * failures, signal);
			}
		} finally {
			clearTimeout(tick);
			this.#endStream(stream);
		}
	}

	#streamMessage(stream: PageStream, message: MachineStreamMessage): void {
		const view = this.#view;
		if (!view || this.#stream !== stream || stream.stop.signal.aborted) return;
		void view.stream(message).then((drawn) => {
			if (this.#stream !== stream) return;
			if (drawn === "drawn" && message.kind === "rects") {
				stream.drew = true;
				this.#streamLive(stream, true);
			}
			if (drawn !== "failed" && drawn !== "overflow") return;
			this.#streamAfter = Date.now() + STREAM_PAUSE_MS;
			this.#endStream(stream);
		});
	}

	#streamRefused(sender: PageHold | SharedInput, code: string): void {
		this.#streamAfter = Date.now() + STREAM_PAUSE_MS;
		if (code === "DESKTOP_HELD_SINCE" && !("seat" in sender)) this.#heldSince = this.#listReads;
		this.#screenSeen = false;
		this.#listStale = true;
		this.#syncControls();
		this.#quicken();
	}

	#syncControls(): void {
		if (this.#shared && !this.#sharingOf(this.#shared)) this.#endShared(true);
		const picture = this.#view?.shown === true && this.#picturing();
		const holding = this.#holding !== undefined && this.#holding === this.#machineId;
		const entering =
			((this.#enterOnHold && holding) || this.#enterOnShow) && picture && this.el.parentElement !== null;
		if (entering) {
			this.#enterOnHold = false;
			this.#enterOnShow = false;
			this.#view?.enterFrame();
		}
		if (picture && this.#openedOn?.machineId === this.#machineId) this.#openedOn = undefined;
		if (this.#enterOnOpen && picture && this.el.parentElement !== null) {
			this.#enterOnOpen = false;
			if (!this.#view?.entered) this.#view?.enterFrame();
		}
		this.#openAgain.hidden = !(
			this.#openRetry !== undefined &&
			this.#openRetry.machineId === this.#machineId &&
			this.#controlNote.textContent === this.#openRetry.words
		);
		const entered = this.#view?.entered === true;
		const release =
			(this.#machineId ? this.#ledger.releasing(this.#machineId) : undefined) ??
			(this.#handBackFailed ? "failed" : undefined);
		const shown = this.#pick();
		const mayAct = this.#listed?.canTakeOver === true;
		const elsewhere = !holding && !release && picture && mayAct && shown?.control?.mine === true;
		const open = !holding && !release && !elsewhere && picture && mayAct && !shown?.control;
		const sharing = open && this.#sharing();
		const who = picture && !holding && !release ? togetherWords(shown?.others ?? []) : "";
		let text = "";
		if (holding)
			text =
				picture && !entered
					? t("Typing privately. Choose Enter to click and type.")
					: t("Typing privately. {name} gets no pictures of the screen until you're done.", { name: this.#name });
		else if (release === "failed")
			text = t("Private typing could not be ended yet. It ends by itself within 5 minutes.");
		else if (release) text = t("Ending private typing…");
		else if (elsewhere) text = t("You are typing privately in another window.");
		else if (open && entered && this.#introduce) {
			text = t("You and {name} share this computer: you can both click and type.", { name: this.#name });
			if (!this.#introShown) storeSharedSeen();
			this.#introShown = true;
		} else if (picture && entered && !mayAct)
			text = t("You can watch. Someone with edit access can use the computer.");
		const button = holding || release !== undefined;
		const note = this.#controlNote.textContent !== "";
		this.#controls.hidden = !(picture && (button || text !== "" || who !== "" || note));
		const standIn = !picture && (holding || release !== undefined);
		this.#loadingControlText.hidden = !standIn;
		this.#loadingHandBack.hidden = !standIn;
		this.#controls.classList.toggle("is-holding", text !== "" || who !== "");
		this.#controls.classList.toggle("is-elsewhere", elsewhere);
		this.#controls.classList.toggle("is-private", holding);
		this.#controlHandBack.hidden = !elsewhere;
		for (const words of [this.#controlText, this.#loadingControlText])
			if (words.textContent !== text) words.textContent = text;
		if (this.#controlWho.textContent !== who) this.#controlWho.textContent = who;
		const label = release === "failed" ? t("Try again") : t("Done");
		const disabled = this.#takingLive(this.#machineId) || release === "asking";
		this.#controlButton.hidden = !button;
		for (const each of [this.#controlButton, this.#loadingHandBack]) {
			if (each.textContent !== label) each.textContent = label;
			each.disabled = disabled;
		}
		const hold = holding ? this.#hold : undefined;
		this.#view?.capture(
			picture && entered
				? hold
					? hold.input
					: sharing && this.#machineId
						? this.#sharedFor(this.#machineId).input
						: null
				: null,
		);
		if (!note && this.#controlNote.textContent !== "") this.#controls.hidden = !picture;
		const active = document.activeElement;
		if (entering && (active === null || active === document.body || this.el.contains(active)))
			this.#view?.focusScreen();
		this.#syncStream(picture && entered ? (hold ?? (sharing ? this.#shared : undefined)) : undefined);
	}

	#wait(waitMs: number, signal: AbortSignal): Promise<void> {
		const ms = this.#choice && !this.#choice.sent ? Math.min(waitMs, CHOICE_TURN_MS) : waitMs;
		return new Promise<void>((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				if (this.#poke === done) this.#poke = () => {};
				resolve();
			};
			const timer = Number.isFinite(ms) ? setTimeout(done, Math.max(0, ms)) : undefined;
			this.#poke = done;
			signal.addEventListener("abort", done, { once: true });
		});
	}

	#backoff(): number {
		return BACKOFF_MS[Math.min(Math.max(this.#failures, 1), BACKOFF_MS.length) - 1] as number;
	}

	#failed(): void {
		this.#failures++;
		if (this.#picturing()) this.#view?.updating();
		else this.#unpicture(this.#failures >= FAILURES_SHOWN ? "error" : "loading");
	}

	#picturing(): boolean {
		return this.#view?.shown === true && this.#pictureOf === this.#machineId;
	}

	#pick(): MemberAgentMachine | undefined {
		const machines = this.#listed?.machines;
		if (!machines || machines.length === 0) {
			this.#cachedMemberSleepMs = undefined;
			return undefined;
		}
		const findDesktop = (machineId: string | undefined, requireRunning = false): MemberAgentMachine | undefined => {
			if (machineId === undefined) return undefined;
			for (const machine of machines) {
				if (
					machine.desktopCapable &&
					machine.machineId === machineId &&
					(!requireRunning || machine.state === "running")
				) {
					return machine;
				}
			}
			return undefined;
		};
		let picked = findDesktop(this.#chosen);
		if (
			!picked &&
			this.#started !== undefined &&
			this.#wantOn?.machineId === this.#started &&
			Date.now() < this.#wantOn.until
		) {
			picked = findDesktop(this.#started);
		}
		if (!picked && this.#choice) {
			picked = findDesktop(this.#choice.machineId);
		}
		const opened = this.#openedOn;
		if (!picked && opened && Date.now() < opened.until) {
			picked = findDesktop(opened.machineId);
		}
		if (!picked && this.#view?.entered) {
			picked = findDesktop(this.#machineId, true);
		}
		if (!picked) {
			for (const machine of machines) {
				if (machine.desktopCapable) {
					picked = machine;
					break;
				}
			}
		}
		const seconds = picked?.memberSleepSeconds;
		this.#cachedMemberSleepMs = seconds === null || seconds === undefined ? undefined : seconds * 1000;
		return picked;
	}

	#showMachine(machine: MemberAgentMachine | undefined): void {
		if (!this.#listed) {
			this.#show("loading");
			return;
		}
		if (!machine) {
			this.#show(
				this.#making
					? "making"
					: this.#startRefused
						? "noStart"
						: this.#listed.machines.length
							? "headless"
							: "none",
			);
			return;
		}
		this.#machineState = machine.state;
		const asleep = machine.state === "stopped" || machine.state === "stopping";
		if (!asleep) this.#wakeFailed = undefined;
		if (asleep && !this.#wishFor(machine.machineId) && !this.#waking) this.#show("asleep");
		else this.#show("starting", machine.waitingFor);
	}

	#askedOpen(computer: WebCompanyComputer, signal: AbortSignal): void {
		const machine = this.#pick();
		if (!machine || !this.#listed?.canWake) return;
		const machineId = machine.machineId;
		if (machine.state === "stopped" || machine.state === "stopping") {
			if (OPEN_STARTS.asleep) void this.#wake(computer, machineId, signal);
			return;
		}
		if (machine.state === "starting" || machine.state === "waiting") {
			if (!OPEN_STARTS.starting || this.#wishFor(machineId)) return;
		} else if (!OPEN_STARTS.screenOff || this.#wishFor(machineId) || (this.#picturing() && this.#screenSeen)) return;
		this.#wantOn = { machineId, until: Date.now() + WANT_ON_MS };
		this.#startEnded = undefined;
		this.#startAnswered = undefined;
	}

	async #wake(computer: WebCompanyComputer, machineId: string, signal: AbortSignal): Promise<void> {
		if (this.#waking) return;
		this.#wantOn = { machineId, until: Date.now() + WANT_ON_MS };
		this.#startEnded = undefined;
		this.#startAnswered = undefined;
		this.#wakeFailed = undefined;
		this.#waking = true;
		this.#show("starting");
		try {
			await computer.wakeMachine(machineId, signal);
		} catch {
			if (!signal.aborted && this.#wantOn?.machineId === machineId) {
				this.#wantOn = undefined;
				this.#wakeFailed = machineId;
				if (this.#choice?.machineId === machineId && !this.#choice.sent)
					this.#endChoice("said", failedOpenWords(), true);
			}
		} finally {
			this.#waking = false;
		}
		if (signal.aborted) return;
		this.#listStale = true;
		this.#poke();
	}

	#scenePhase(shown: Shown): ScenePhase | undefined {
		if (shown === "asleep") return "asleep";
		if (shown === "starting") return this.#machineState === "starting" ? "starting" : "waking";
		if (shown === "making") return "waking";
		if (shown === "turning") return "screen";
		if (shown === "loading" && !this.#view?.shown) return this.#scene.el.hidden ? "off" : this.#scene.phase;
		return undefined;
	}

	#settle(): void {
		const view = this.#view;
		this.#scene.set("settled");
		this.#loading.classList.remove("is-scene");
		view?.el.classList.add("is-arriving");
		clearTimeout(this.#settleTimer);
		this.#settleTimer = setTimeout(() => {
			view?.el.classList.remove("is-arriving");
			if (this.#view?.shown) this.#scene.hide();
		}, SETTLE_MS);
	}

	#sceneLook(machine: MemberAgentMachine | undefined): {
		figure: ReturnType<typeof figureFor> | "neutral";
		color: string;
		timeZone: string | null | undefined;
	} {
		const figure = machine && !machine.startedByAgent ? "neutral" : figureFor(this.#agent);
		return {
			figure,
			color: figure === "neutral" ? agentColor(this.#agent) : agentColor(this.#agent, figure),
			timeZone: this.#timeZone(),
		};
	}

	#unpicture(shown: Shown, member: string | null = null): void {
		this.#etag = null;
		this.#screenSeen = false;
		this.#prewarm = undefined;
		this.#view?.clear();
		this.#show(shown, null, member);
		this.#syncControls();
	}

	#show(shown: Shown, waitingFor: "hours" | "room" | null = null, member: string | null = null): void {
		const name = { name: this.#name };
		const [status, detail, action]: [string, string | null, string | null] =
			shown === "loading"
				? [t("Connecting…"), null, null]
				: shown === "unavailable"
					? [t("Computer access is not available yet."), null, null]
					: shown === "none"
						? this.#listed?.canWake
							? [t("{name} has no computer yet.", name), null, t("Start one")]
							: [
									t("{name} is not using a computer right now.", name),
									`${t("{name} gets one when a task needs a screen.", name)} ${t("Someone with edit access can start one.")}`,
									null,
								]
						: shown === "headless"
							? this.#listed?.canWake
								? [t("{name} is working on a machine without a screen.", name), null, t("Start one")]
								: [
										t("{name} is working on a machine without a screen.", name),
										t("Someone with edit access can start one."),
										null,
									]
							: shown === "making"
								? [t("The computer is starting…"), null, null]
								: shown === "noStart"
									? this.#startRefusedWords()
									: shown === "asleep"
										? this.#listed?.canWake
											? this.#wakeFailed !== undefined && this.#wakeFailed === this.#machineId
												? [t("The computer could not be started. Try again."), null, t("Try again")]
												: [t("The computer is asleep."), null, this.#waking ? null : t("Wake it")]
											: [t("The computer is asleep."), t("Someone with edit access can wake it."), null]
										: shown === "starting"
											? [
													t("The computer is starting…"),
													waitingFor === "hours"
														? t(
																"Out of computer hours. The machine starts by itself once hours are added.",
															)
														: waitingFor === "room"
															? t("Waiting for room on our servers. It starts as soon as there is room.")
															: null,
													null,
												]
											: shown === "off"
												? this.#listed?.canWake
													? [t("The computer is on, but its screen is off."), null, t("Turn it on")]
													: [
															t("The computer is on, but its screen is off."),
															t("Someone with edit access can turn it on."),
															null,
														]
												: shown === "turning"
													? [t("The screen is turning on…"), null, null]
													: shown === "small"
														? [t("This computer is too small for a screen."), null, null]
														: shown === "startFailed"
															? [
																	t("The screen could not be turned on. Try again."),
																	null,
																	t("Try again"),
																]
															: shown === "hidden"
																? [
																		t(
																			"The screen is hidden because it may show files you can't open.",
																		),
																		null,
																		null,
																	]
																: shown === "updating"
																	? [t("Updating…"), null, null]
																	: shown === "image"
																		? [
																				t(
																					"This computer cannot show its screen yet. It can after it has slept.",
																				),
																				null,
																				null,
																			]
																		: shown === "error"
																			? [
																					t("The computer could not be reached. Try again."),
																					null,
																					t("Try again"),
																				]
																			: shown === "controlled"
																				? [
																						member
																							? t(
																									"{member} is typing privately. The screen is hidden until they're done.",
																									{ member },
																								)
																							: t(
																									"Someone is typing privately. The screen is hidden until they're done.",
																								),
																						null,
																						null,
																					]
																				: [
																						t("Paused to save power. Still watching?"),
																						null,
																						t("Keep watching"),
																					];
		this.#loading.dataset.state = shown;
		this.#loading.hidden = this.#view?.shown === true;
		const phase = this.#scenePhase(shown);
		if (phase) {
			this.#scene.look(this.#sceneLook(this.#pick()));
			this.#scene.set(phase);
			this.#scene.say(
				status,
				waitingFor === "room"
					? t("Waiting for room on our servers…")
					: waitingFor === "hours"
						? t("Out of computer hours…")
						: "",
				phase === "waking" ? (detail ?? "") : "",
			);
			this.#loading.classList.add("is-scene");
			this.#loading.dataset.scene = phase;
		} else if (!this.#view?.shown || this.#scene.phase !== "settled") {
			clearTimeout(this.#settleTimer);
			this.#scene.hide();
			this.#loading.classList.remove("is-scene");
			delete this.#loading.dataset.scene;
		}
		this.#spinner.hidden =
			phase !== undefined ||
			!(
				shown === "loading" ||
				shown === "starting" ||
				shown === "updating" ||
				shown === "turning" ||
				shown === "making" ||
				this.#waking
			);
		if (this.#status.textContent !== status) this.#status.textContent = status;
		const note = this.#openNote;
		const said = note !== undefined && this.#openSaid(note) ? note.words : detail;
		this.#detail.hidden = said === null;
		this.#detail.textContent = said ?? "";
		const again = this.#openAgainHere(shown);
		this.#syncOpeners();
		this.#action.hidden = action === null && !again;
		this.#action.textContent = again ? t("Try again") : (action ?? "");
	}

	#openSaid(said: { readonly machineId: string; readonly words: string }): boolean {
		return said.machineId === this.#machineId && this.#lostShown && this.#controlNote.textContent === said.words;
	}

	#openAgainHere(shown: Shown): { readonly path: string } | undefined {
		const retry = this.#openRetry;
		return retry !== undefined && this.#openSaid(retry) && computerOpenOffered(shown) ? retry : undefined;
	}

	async #act(computer: WebCompanyComputer, signal: AbortSignal): Promise<void> {
		const state = this.#loading.dataset.state;
		this.#touched();
		const again = state === undefined ? undefined : this.#openAgainHere(state as Shown);
		if (again) {
			this.#choose(again.path, signal);
			return;
		}
		this.#endChoice("replaced");
		this.#clearOpenWords();
		if (state === "paused") {
			this.#paused = false;
			this.#confirm = true;
			this.#lastLook = Number.NEGATIVE_INFINITY;
			this.#ask = { before: this.#listReads, at: Date.now() };
			this.#wakeFailed = undefined;
			this.#listStale = true;
			this.#show("loading");
		} else if (state === "error") {
			this.#failures = 0;
			this.#listStale = true;
			this.#show("loading");
		} else if ((state === "off" || state === "startFailed") && this.#machineId && this.#listed?.canWake) {
			this.#wantOn = { machineId: this.#machineId, until: Date.now() + WANT_ON_MS };
			this.#startEnded = undefined;
			this.#startAnswered = undefined;
			if (!this.#turningOn) void this.#turnOn(computer, this.#machineId, signal);
		} else if (
			(state === "none" || state === "headless" || state === "noStart") &&
			this.#listed?.canWake &&
			!this.#making
		) {
			await this.#startComputer(computer, signal);
			if (signal.aborted) return;
		} else if (state === "asleep" && this.#machineId && !this.#waking) {
			await this.#wake(computer, this.#machineId, signal);
			if (signal.aborted) return;
		}
		if (document.activeElement === this.#action) this.focus();
		this.#poke();
	}

	async #startComputer(computer: WebCompanyComputer, signal: AbortSignal): Promise<void> {
		this.#making = true;
		this.#startRefused = undefined;
		this.#show("making");
		let answer: MemberAgentComputerStart | undefined;
		try {
			answer = await computer.startAgentComputer(this.agentId, signal);
		} catch {
			answer = undefined;
		} finally {
			this.#making = false;
		}
		if (signal.aborted) return;
		this.#listStale = true;
		if (answer === undefined || answer.kind === "refused") {
			this.#startRefused = answer?.reason ?? "failed";
			if (!this.#pick()) this.#show("noStart");
			return;
		}
		this.#started = answer.machineId;
		this.#wantOn = { machineId: answer.machineId, until: Date.now() + WANT_ON_MS };
		this.#startEnded = undefined;
		this.#startAnswered = undefined;
		if (answer.state === "stopped" || answer.state === "stopping") {
			try {
				await computer.wakeMachine(answer.machineId, signal);
			} catch {}
			if (signal.aborted) return;
		}
		if (!this.#pick()) this.#show("starting");
	}

	#startRefusedWords(): [string, string | null, string | null] {
		const name = { name: this.#name };
		switch (this.#startRefused) {
			case "MACHINES_UNAVAILABLE":
				return [t("No server can run a computer right now. Try again later."), null, t("Try again")];
			case "MACHINE_TOO_LARGE":
				return [t("No server is large enough for a computer with a screen."), null, null];
			case "START_TOO_SOON":
				return [
					t("A computer was started for {name} a moment ago. Try again in a minute.", name),
					null,
					t("Try again"),
				];
			case "AGENT_UNAVAILABLE":
				return [t("{name} is no longer on the team, so it gets no computer.", name), null, null];
			default:
				return [t("The computer could not be started. Try again."), null, t("Try again")];
		}
	}

	#wishFor(machineId: string): boolean {
		if (this.#wantOn && Date.now() >= this.#wantOn.until) this.#wantOn = undefined;
		return this.#wantOn?.machineId === machineId;
	}

	async #turnOn(computer: WebCompanyComputer, machineId: string, signal: AbortSignal): Promise<void> {
		if (this.#turningOn) return;
		this.#turningOn = true;
		this.#startedAt = Date.now();
		this.#unpicture("turning");
		const choice = this.#choice?.machineId === machineId && !this.#choice.sent ? this.#choice : undefined;
		if (choice) this.#sent(choice);
		let answer: MachineStartAnswer | undefined;
		try {
			answer = await computer.screens.start(machineId, signal, choice?.path);
		} catch {
			answer = undefined;
		} finally {
			this.#turningOn = false;
			if (choice) this.#back(choice);
			this.#poke();
		}
		if (signal.aborted || this.#machineId !== machineId) return;
		if (choice) {
			if (this.#choice === choice) this.#openAnswered(choice, answer, "turnOn");
			else this.#replacedAnswer(machineId, answer);
			return;
		}
		if (this.#wantOn?.machineId !== machineId) return;
		if (answer?.kind === "refused") {
			if (answer.code === "DESKTOP_MACHINE_TOO_SMALL") {
				this.#endStart(machineId, "small");
				return;
			}
			if (answer.code === "MACHINE_NEEDS_COMPANY_VIEW") {
				this.#wantOn = undefined;
				this.#unpicture("hidden");
				if (this.#choice?.machineId === machineId && !this.#choice.sent)
					this.#endChoice(
						"said",
						t("The screen is hidden because it may show files you can't open."),
						false,
						false,
					);
				return;
			}
			if (answer.code === "MACHINE_NOT_RUNNING" || answer.code === "MACHINE_BOOT_CHANGED") this.#listStale = true;
			else if (answer.code !== "DESKTOP_START_TOO_SOON") {
				this.#endStart(machineId, "startFailed");
				return;
			}
		} else if (answer === undefined) {
			this.#endStart(machineId, "startFailed");
			return;
		} else {
			this.#startAnswered = { machineId, at: Date.now() };
		}
		this.#lookNow();
	}

	#endStart(machineId: string, shown: "small" | "startFailed"): void {
		this.#wantOn = undefined;
		if (this.#choice?.machineId === machineId && !this.#choice.sent) {
			if (shown === "small") this.#endChoice("said", t("This computer is too small for a screen."), false, false);
			else this.#endChoice("said", failedOpenWords(), true);
		}
		this.#startAnswered = undefined;
		this.#startEnded = { machineId, shown };
		this.#unpicture(shown);
	}

	#touched(now = Date.now()): void {
		this.#lastTouch = now;
		if (this.#confirm) return;
		const since = now - this.#confirmedAt;
		if (since >= CONFIRM_EVERY_MS || (since >= MEMBER_CONFIRM_EVERY_MS && this.#cachedMemberSleepMs !== undefined))
			this.#confirm = true;
	}

	#pauseAfter(): number {
		return Math.min(PAUSE_AFTER_MS, this.#cachedMemberSleepMs ?? PAUSE_AFTER_MS);
	}

	choose(machineId: string): void {
		const machine = this.#listed?.machines.find((one) => one.desktopCapable && one.machineId === machineId);
		if (this.#stop.signal.aborted || !machine) return;
		const before = this.#pick()?.machineId;
		this.#chosen = machine.machineId;
		if (machine.machineId !== before) {
			this.#wantTakeOver = undefined;
			this.#enterOnOpen = false;
			this.#openedOn = undefined;
			this.#endChoice("replaced");
			this.#clearOpenWords();
			if (this.#wantOn?.machineId !== machine.machineId) this.#wantOn = undefined;
			this.#screenSeen = false;
			this.#endShared();
			this.#lostShown = false;
			this.#controlNote.textContent = "";
			this.#syncControls();
		}
		this.#ledger.releaseOthers(this.agentId, machine.machineId);
		this.#quicken();
	}

	#quicken(): void {
		this.#unchanged = 0;
		if (this.#delay > LOOK_EVERY_MS && this.#failures === 0) this.#delay = LOOK_EVERY_MS;
		this.#poke();
	}

	#openerButton(signal: AbortSignal): HTMLButtonElement {
		const button = h(
			"button",
			{ type: "button", class: "computer-opener", hidden: true, "aria-haspopup": "menu" },
			h("span", null, t("Open")),
			icon("chevron-down"),
		);
		button.addEventListener(
			"click",
			(event) => {
				event.stopPropagation();
				const rect = button.getBoundingClientRect();
				openContextMenu({
					label: t("Open on this computer"),
					x: rect.left,
					y: rect.bottom + 4,
					opener: button,
					items: this.#openItems(signal),
				});
			},
			{ signal },
		);
		button.addEventListener("pointerdown", (event) => event.stopPropagation(), { signal });
		return button;
	}

	#openItems(signal: AbortSignal): MenuEntry[] {
		const apps: MenuEntry[] = this.#apps().map((app) => ({
			label: app.name,
			select: () => this.#choose(app.path, signal),
		}));
		const choose = this.#chooseFile;
		if (!choose) return apps;
		return [
			...apps,
			...(apps.length ? [{ kind: "separator" } as const] : []),
			{ label: t("A file…"), select: () => void this.#chooseAFile(choose, signal) },
		];
	}

	async #chooseAFile(choose: (signal: AbortSignal) => Promise<string | null>, signal: AbortSignal): Promise<void> {
		const machineId = this.#pick()?.machineId;
		if (this.#fileDialog || machineId === undefined || !this.#openOffered()) return;
		const dialog = { machineId, stop: new AbortController() };
		this.#fileDialog = dialog;
		let path: string | null;
		try {
			path = await withAbortScopes([signal, dialog.stop.signal], (chooseSignal) => choose(chooseSignal));
		} catch {
			path = null;
		} finally {
			if (this.#fileDialog === dialog) this.#fileDialog = undefined;
		}
		if (path === null || signal.aborted || dialog.stop.signal.aborted || !this.#fileDialogHolds(machineId)) return;
		this.#choose(path, signal);
	}

	#fileDialogHolds(machineId: string): boolean {
		const machine = this.#pick();
		const state = this.#loading.hidden ? null : ((this.#loading.dataset.state ?? "loading") as Shown);
		return (
			machine?.machineId === machineId &&
			machine.desktopCapable &&
			this.#listed?.canTakeOver === true &&
			computerFileDialogStays(state)
		);
	}

	#openOffered(): boolean {
		const machine = this.#pick();
		const state = this.#loading.hidden ? null : ((this.#loading.dataset.state ?? "loading") as Shown);
		return (
			machine?.desktopCapable === true &&
			this.#listed?.canTakeOver === true &&
			(this.#apps().length > 0 || this.#chooseFile !== undefined) &&
			computerOpenOffered(state)
		);
	}

	#syncOpeners(): void {
		const offered = this.#openOffered();
		for (const button of [this.#opener, this.#frameOpener]) {
			if (button.hidden === offered) button.hidden = !offered;
			if (button.title !== t("Open on this computer")) button.title = t("Open on this computer");
		}
		const dialog = this.#fileDialog;
		if (dialog && !this.#fileDialogHolds(dialog.machineId)) dialog.stop.abort();
	}

	#choose(path: string, signal: AbortSignal): void {
		const computer = this.#computer;
		const machine = this.#pick();
		if (!computer || !machine || this.#listed?.canTakeOver !== true || signal.aborted) return;
		if (this.#paused) {
			this.#paused = false;
			this.#confirm = true;
			this.#lastLook = Number.NEGATIVE_INFINITY;
			this.#show("loading");
		}
		const old = Date.now() - this.#listedAt > LIST_OLD_MS;
		if (old) this.#listStale = true;
		this.#touched();
		const machineId = machine.machineId;
		this.#endChoice("replaced");
		this.#clearOpenWords();
		const choice: OpenChoice = {
			gen: ++this.#choiceGen,
			machineId,
			path,
			until: Date.now() + WANT_ON_MS,
			sent: false,
			notBefore: Number.NEGATIVE_INFINITY,
			freshAfter: old ? this.#listReads : undefined,
		};
		this.#choice = choice;
		this.#choiceLog.push({ gen: choice.gen, path, sends: 0, out: 0, retries: 0 });
		if (this.#choiceLog.length > 64) this.#choiceLog.shift();
		if (!this.#view?.entered) this.#enterOnOpen = this.el.parentElement !== null;
		if (!old) this.#beginChoice(computer, machine, signal);
		this.#syncControls();
		this.#poke();
	}

	#beginChoice(computer: WebCompanyComputer, machine: MemberAgentMachine, signal: AbortSignal): void {
		const machineId = machine.machineId;
		if (machine.state === "stopped" || machine.state === "stopping") {
			void this.#wake(computer, machineId, signal);
			return;
		}
		this.#startEnded = undefined;
		if (machine.state !== "running" || !(this.#picturing() && this.#screenSeen)) {
			this.#wantOn = { machineId, until: Date.now() + WANT_ON_MS };
			this.#startAnswered = undefined;
		}
		this.#pumpChoice(computer, signal);
	}

	#settleChoice(computer: WebCompanyComputer, signal: AbortSignal): void {
		const choice = this.#choice;
		if (!choice || choice.freshAfter === undefined || this.#listedRead <= choice.freshAfter) return;
		choice.freshAfter = undefined;
		const machine = this.#pick();
		if (machine?.machineId !== choice.machineId || this.#listed?.canTakeOver !== true) {
			this.#endChoice("replaced");
			return;
		}
		this.#beginChoice(computer, machine, signal);
	}

	#pumpChoice(computer: WebCompanyComputer, signal: AbortSignal): void {
		const choice = this.#choice;
		if (!choice || choice.sent || signal.aborted || choice.machineId !== this.#machineId) return;
		if (this.#opening || this.#turningOn) return;
		if (Date.now() >= choice.until) {
			this.#endChoice("said", failedOpenWords(), true);
			return;
		}
		if (Date.now() < choice.notBefore) return;
		if (choice.freshAfter !== undefined) return;
		if ((this.#picturing() && this.#screenSeen) || this.#startAnswered?.machineId === choice.machineId) {
			void this.#openNow(computer, choice, signal);
			return;
		}
		if (this.#wantOn?.machineId !== choice.machineId)
			this.#wantOn = { machineId: choice.machineId, until: Date.now() + WANT_ON_MS };
		const machine = this.#pick();
		if (
			machine?.machineId === choice.machineId &&
			machine.state === "running" &&
			Date.now() >= this.#startedAt + START_AGAIN_MS
		)
			void this.#turnOn(computer, choice.machineId, signal);
		else this.#poke();
	}

	#sent(choice: OpenChoice): void {
		choice.sent = true;
		const entry = this.#choiceLog.find((one) => one.gen === choice.gen);
		if (entry) {
			entry.sends++;
			entry.out++;
		}
	}
	#back(choice: OpenChoice): void {
		const entry = this.#choiceLog.find((one) => one.gen === choice.gen);
		if (entry) entry.out--;
	}

	#endChoice(how: "opened" | "answered" | "replaced" | "said", words?: string, retry = false, shown = true): void {
		const choice = this.#choice;
		if (!choice) return;
		this.#choice = undefined;
		const answered = how === "opened" || how === "answered";
		const entry = this.#choiceLog.find((one) => one.gen === choice.gen);
		if (entry && !entry.ended) {
			entry.ended = answered ? "answered" : how;
			if (words !== undefined) entry.said = words;
		}
		if (how !== "opened") this.#enterOnOpen = false;
		this.#openedOn = answered
			? { machineId: choice.machineId, until: Math.max(choice.until, Date.now() + OPEN_SHOWS_MS) }
			: undefined;
		if (words !== undefined && shown) this.#sayOpen(choice, words, retry);
	}

	#sayOpen(choice: { readonly machineId: string; readonly path: string }, words: string, retry: boolean): void {
		this.#openNote = { machineId: choice.machineId, words };
		this.#openRetry = retry ? { machineId: choice.machineId, path: choice.path, words } : undefined;
		this.#lostShown = true;
		this.#controlNote.textContent = words;
		this.#syncControls();
	}

	#clearOpenWords(): void {
		const said = this.#openNote;
		this.#openNote = undefined;
		this.#openRetry = undefined;
		if (said && this.#controlNote.textContent === said.words) {
			this.#lostShown = false;
			this.#controlNote.textContent = "";
		}
	}

	get choices(): readonly {
		readonly gen: number;
		readonly path: string;
		readonly sends: number;
		readonly out: number;
		readonly retries: number;
		readonly ended?: "answered" | "replaced" | "said";
		readonly said?: string;
	}[] {
		return this.#choiceLog;
	}

	async #openNow(computer: WebCompanyComputer, choice: OpenChoice, signal: AbortSignal): Promise<void> {
		if (this.#opening || this.#turningOn || choice.sent) return;
		this.#opening = true;
		this.#sent(choice);
		let answer: MachineStartAnswer | undefined;
		try {
			answer = await computer.screens.start(choice.machineId, signal, choice.path);
		} catch {
			answer = undefined;
		} finally {
			this.#opening = false;
			this.#back(choice);
			this.#poke();
		}
		if (signal.aborted) return;
		if (this.#choice === choice && choice.machineId === this.#machineId)
			this.#openAnswered(choice, answer, "openNow");
		else if (choice.machineId === this.#machineId) this.#replacedAnswer(choice.machineId, answer);
	}

	#retried(choice: OpenChoice, wait: number): void {
		choice.sent = false;
		choice.notBefore = Date.now() + wait;
		const entry = this.#choiceLog.find((one) => one.gen === choice.gen);
		if (entry) entry.retries++;
	}

	static #ran(answer: MachineStartAnswer | undefined): boolean {
		return answer !== undefined && answer.kind !== "refused";
	}

	#replacedAnswer(machineId: string, answer: MachineStartAnswer | undefined): void {
		if (!ComputerPanel.#ran(answer)) return;
		this.#startAnswered = { machineId, at: Date.now() };
		this.#lookNow();
	}

	#lookNow(): void {
		this.#etag = null;
		this.#lastLook = Number.NEGATIVE_INFINITY;
		this.#quicken();
	}

	#openAnswered(choice: OpenChoice, answer: MachineStartAnswer | undefined, caller: "turnOn" | "openNow"): void {
		const machineId = choice.machineId;
		const code = answer?.kind === "refused" ? answer.code : undefined;
		if (answer?.kind === "opened") {
			this.#endChoice("opened");
			this.#startAnswered = { machineId, at: Date.now() };
			this.#lookNow();
			return;
		}
		if (code === "DESKTOP_MEMBER_IN_CONTROL") {
			this.#endChoice("answered");
			if (this.#wantOn?.machineId === machineId) this.#wantOn = undefined;
			this.#screenSeen = false;
			this.#listStale = true;
			this.#quicken();
			return;
		}
		if (code === "DESKTOP_START_TOO_SOON") {
			this.#retried(choice, START_AGAIN_MS);
			return;
		}
		if (caller === "turnOn") {
			if (code === "MACHINE_NOT_RUNNING" || code === "MACHINE_BOOT_CHANGED") {
				this.#retried(choice, 0);
				if (this.#wantOn?.machineId !== machineId) this.#wantOn = { machineId, until: Date.now() + WANT_ON_MS };
				this.#listStale = true;
				this.#lookNow();
				return;
			}
			if (code === "DESKTOP_MACHINE_TOO_SMALL") {
				this.#endChoice("answered");
				this.#endStart(machineId, "small");
				return;
			}
			if (code === "MACHINE_NEEDS_COMPANY_VIEW") {
				this.#endChoice("answered");
				this.#wantOn = undefined;
				this.#unpicture("hidden");
				return;
			}
		}
		let words: string;
		let retry = false;
		if (code === "DESKTOP_OPEN_NOT_FOUND" || code === "DESKTOP_OPEN_PATH_INVALID")
			words = t("That is not in the company folder any more.");
		else if (code === "DESKTOP_OPEN_NO_FOLDER")
			words = t("This computer cannot see the company folder yet. It can after it has slept and woken.");
		else {
			words = failedOpenWords();
			retry = true;
		}
		if (this.#wantOn?.machineId === machineId) this.#wantOn = undefined;
		this.#endChoice("answered");
		this.#sayOpen(choice, words, retry);
		this.#lookNow();
	}
}

export class ComputerPanels {
	readonly #panels = new Map<string, ComputerPanel>();
	readonly byItself: ComputerByItself;
	readonly #computer: WebCompanyComputer | undefined;
	readonly #signal: AbortSignal | undefined;
	readonly #options: ComputerPanelOptions;
	readonly #holds: DesktopHoldLedger;
	readonly #onAbort = () => this.dispose();

	constructor(computer?: WebCompanyComputer, signal?: AbortSignal, options: ComputerPanelOptions = {}) {
		this.#computer = computer;
		this.#signal = signal;
		this.byItself = options.byItself ?? new ComputerByItself();
		this.#holds = options.ledger ?? new DesktopHoldLedger(computer, signal);
		this.#options = { ...options, ledger: this.#holds };
		signal?.addEventListener("abort", this.#onAbort, { once: true });
	}

	releaseAgent(agentId: string): Promise<boolean> {
		return this.#panels.get(agentId)?.handBack() ?? this.#holds.releaseAgent(agentId, "handed_back", true);
	}

	busy(): boolean {
		return [...this.#panels.values()].some((panel) => panel.el.classList.contains("is-entered") || panel.holding);
	}

	get(agentId: string): ComputerPanel | undefined {
		return this.#panels.get(agentId);
	}

	open(agent: HostedStaffAgent, open: ComputerOpen = {}): ComputerPanel | undefined {
		if (this.#signal?.aborted) return undefined;
		let panel = this.#panels.get(agent.id);
		if (panel) {
			panel.retitle(agent.displayName);
			panel.know(agent);
			if (open.asked) panel.ask();
			return panel;
		}
		panel = new ComputerPanel(agent, this.#computer, this.#signal, this.#options, open);
		this.#panels.set(agent.id, panel);
		const detached: string[] = [];
		for (const [id, existing] of this.#panels) {
			if (
				id !== agent.id &&
				!existing.attached &&
				!existing.holding &&
				!existing.el.classList.contains("is-entered")
			) {
				detached.push(id);
			}
		}
		while (detached.length > 3) {
			const oldest = detached.shift();
			if (oldest) this.close(oldest);
		}
		return panel;
	}

	close(agentId: string): void {
		const panel = this.#panels.get(agentId);
		this.#panels.delete(agentId);
		panel?.dispose();
	}

	dispose(): void {
		this.#signal?.removeEventListener("abort", this.#onAbort);
		this.#holds.leave();
		this.byItself.dispose();
		for (const agentId of [...this.#panels.keys()]) this.close(agentId);
	}
}
