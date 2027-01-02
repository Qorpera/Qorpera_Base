import type {
	SurfaceChangeUnit,
	SurfaceExplorationSet,
	SurfaceSession,
	SurfaceSessionMessage,
	SurfaceSummary,
	SurfaceWorkspace,
} from "@qorpera/contracts";
import { menuPoint, openContextMenu, pressToOpenMenu } from "../../ui/context-menu.ts";
import { confirmDialog, fmtTime, h, icon, personAvatar, replace } from "../../ui/dom.ts";
import { leadingMentions, type MentionTarget, matchTargets, mentionQuery } from "../../ui/mentions.ts";
import { t } from "../../ui/preferences.ts";
import { uiScale } from "../../ui/scale.ts";
import { claudeFailure, claudeSessionText, closedByClaude } from "../surface-claude.ts";
import type { SurfaceLook } from "../surface-kinds.ts";
import { waitLine, waitsOnUsage, waitsToRun } from "../surface-usage.ts";
import {
	approvalBlockOf,
	approvalBlockWords,
	changeDeliverables,
	formatConflictPaths,
	groupSessionChanges,
	hasConflictedChange,
	isLayerUpdating,
	isOpenChange,
	isOpenVariant,
	isRunningSession,
	isVerifyingSession,
	layerProposals,
	openExplorations,
	optionGroupId,
	reportsOwnedBy,
	type SurfaceChangeDeliverable,
	type SurfaceDeliverableKind,
	type SurfaceNote,
	type SurfaceReportSummary,
	type SurfacesStore,
	type SurfaceTeammate,
	sessionHeld,
} from "../surfaces-store.ts";
import { SurfaceComposerImages } from "./surface-composer-images.ts";
import { CrewFigures } from "./surface-crew.ts";
import { decorateSurfaceFigures } from "./surface-figure-row.ts";
import { openPublishSheet } from "./surface-publish-sheet.ts";
import { isActionChange } from "./surface-rail.ts";
import {
	cachedSurfaceMarkdown,
	KeyedNodeReconciler,
	type KeyedNodeSpec,
	PendingImageStore,
} from "./surface-thread-shared.ts";
import { usageWaitCard } from "./surface-usage-card.ts";

const DRAWER_WIDTH_KEY = "qorpera.web.surface-drawer-width.v1";
const DRAWER_DEFAULT = 296;
const DRAWER_MIN = 260;
const DRAWER_MAX = 560;
const DRAWER_MAX_SHARE = 0.56;
const DRAWER_MIN_CANVAS = 320;
const DRAWER_OVERLAY_MIN_CANVAS = 200;
const STAGED_NOTE = "Staged change: ";
const STAGED_OPTION_NOTE = "Staged option: ";
const DISCARDED_CHANGE_NOTE = "Discarded change: ";
const DISCARDED_OPTION_NOTE = "Discarded option: ";
const DISCARDED_OPTIONS_NOTE = "Discarded options: ";
const SELECTED_OPTION_NOTE = "Selected option: ";
const RESTORED_CHANGE_NOTE = "Restored change: ";
export const APPROVE_ARM_MS = 4_500;

interface QuotedChangeRef {
	readonly sessionId: string;
	readonly changeId: string | undefined;
	readonly title: string;
}

function splitChangeReply(text: string): { readonly title: string; readonly body: string } | undefined {
	const match = text.match(/^Re:\s*\[([^\]]+)\]\s*\n([\s\S]*)$/);
	if (!match) return undefined;
	return { title: match[1]!.trim(), body: match[2]!.trim() };
}

function recipientOf(change: SurfaceChangeUnit): string | null {
	const address = change.affectedPaths.find((path) => path.startsWith("mailto:"))?.slice("mailto:".length);
	if (!address) return null;
	const name = address.split("@")[0] ?? address;
	return name ? name.charAt(0).toLocaleUpperCase() + name.slice(1) : address;
}

function approveFace(text: string, shown: boolean, confirm: boolean, glyph?: string): HTMLElement {
	return h(
		"span",
		{
			class: ["surface-approve-face", confirm && "is-confirm", !shown && "is-ghost"].filter(Boolean).join(" "),
			...(shown ? {} : { "aria-hidden": "true", "data-text": text }),
		},
		glyph ? icon(glyph) : null,
		shown ? text : null,
	);
}

function approveName(rest: string, armed: boolean): string {
	return armed ? t("Confirm") : rest;
}

export function approveLabel(rest: string, armed: boolean, glyph?: string): HTMLElement {
	return h(
		"span",
		{ class: "surface-approve-label" },
		approveFace(rest, !armed, false, glyph),
		approveFace(t("Confirm"), armed, true),
	);
}

function actionCard(
	change: SurfaceChangeUnit,
	look: SurfaceLook,
	single: boolean,
	busy: boolean,
	running: boolean,
	armed: boolean,
): HTMLElement {
	const inbox = look.kind === "inbox";
	const open = isOpenChange(change);
	const recipient = inbox ? recipientOf(change) : null;
	const done = change.status === "merged";
	return h(
		"article",
		{
			class: ["surface-action-card", inbox && "is-email", done && "is-done"].filter(Boolean).join(" "),
			"data-change": change.id,
		},
		h(
			"div",
			{ class: "surface-action-head" },
			h("span", { class: "surface-action-kind" }, inbox ? t("Email draft") : t("Ready for your approval")),
			done
				? h("span", { class: "surface-tag is-merged" }, icon("check"), inbox ? t("Sent") : t("Done"))
				: change.status === "discarded"
					? h("span", { class: "surface-tag" }, t("Discarded"))
					: null,
		),
		inbox
			? h(
					"dl",
					{ class: "surface-email-meta" },
					recipient ? [h("dt", null, t("To")), h("dd", null, recipient)] : null,
					h("dt", null, t("Subject")),
					h("dd", null, change.title),
				)
			: h("strong", { class: "surface-action-title" }, change.title),
		change.summary ? h("p", { class: "surface-action-body" }, change.summary) : null,
		open && !running
			? h(
					"div",
					{ class: "surface-action-buttons" },
					h(
						"button",
						{
							type: "button",
							class: `btn btn-small surface-approve-btn${armed ? " is-confirming" : ""}`,
							"data-act": "approve",
							"data-change": change.id,
							...(armed ? { "data-armed": "true" } : {}),
							disabled: busy,
						},
						approveLabel(inbox ? t("Send") : t("Approve"), armed, inbox ? "send" : undefined),
					),
					single
						? h("button", { type: "button", class: "btn btn-small", "data-act": "discard" }, t("Discard"))
						: null,
				)
			: null,
	);
}

function firstName(name: string): string {
	return name.split(/\s+/)[0] || name;
}

function memberBubble(
	text: string,
	extraClass = "",
	title?: string,
	author?: SurfaceTeammate,
	images?: HTMLElement | null,
	to?: readonly SurfaceTeammate[],
): HTMLElement {
	const reply = splitChangeReply(text);
	const noteLabel = to ? t("Note to {names}", { names: to.map((who) => firstName(who.name)).join(", ") }) : "";
	const className = ["surface-message", "is-member", to && "is-note", extraClass].filter(Boolean).join(" ");
	const hint = [noteLabel, title].filter(Boolean).join(" · ");
	const bubble = reply
		? h(
				"div",
				{ class: className, ...(hint ? { title: hint } : {}) },
				h("span", { class: "surface-message-ref" }, icon("link"), h("span", null, reply.title)),
				h("span", { class: "surface-message-text" }, reply.body),
			)
		: to
			? h(
					"p",
					{ class: className, title: hint },
					h("span", { class: "surface-message-text" }, text),
					h(
						"span",
						{ class: "surface-note-to" },
						...to.map((who) => personAvatar(who.name, who.userId)),
						h("span", { class: "visually-hidden" }, noteLabel),
					),
				)
			: h("p", { class: className, ...(hint ? { title: hint } : {}) }, text);
	if (!author && !images) return bubble;
	const face = author ? personAvatar(author.name, author.userId) : null;
	face?.classList.add("surface-message-face");
	return h(
		"div",
		{ class: `surface-message-group is-member${face ? " has-face" : ""}` },
		author ? h("span", { class: "surface-message-author" }, author.name) : null,
		images ?? null,
		bubble,
		face,
	);
}

function formatSystemMessage(stored: string): { readonly text: string; readonly positive: boolean } {
	const text = claudeSessionText(stored);
	if (text.startsWith(DISCARDED_CHANGE_NOTE)) {
		return { text: t("Discarded “{title}”", { title: text.slice(DISCARDED_CHANGE_NOTE.length) }), positive: false };
	}
	if (text.startsWith(DISCARDED_OPTION_NOTE)) {
		return {
			text: t("Discarded option “{title}”", { title: text.slice(DISCARDED_OPTION_NOTE.length) }),
			positive: false,
		};
	}
	if (text.startsWith(DISCARDED_OPTIONS_NOTE)) {
		return {
			text: t("Discarded options: {titles}", { titles: text.slice(DISCARDED_OPTIONS_NOTE.length) }),
			positive: false,
		};
	}
	if (text.startsWith(SELECTED_OPTION_NOTE)) {
		return {
			text: t("Selected option: {title}", { title: text.slice(SELECTED_OPTION_NOTE.length) }),
			positive: true,
		};
	}
	if (text.startsWith(RESTORED_CHANGE_NOTE)) {
		return { text: t("Restored “{title}”", { title: text.slice(RESTORED_CHANGE_NOTE.length) }), positive: true };
	}
	const negative = /^(?:Discarded\b|Kasserede\b|Merge conflicted\b|Merge failed\b|Undo failed\b)/i.test(text);
	return { text, positive: !negative };
}

function messageRow(
	message: SurfaceSessionMessage,
	author?: SurfaceTeammate,
	images?: HTMLElement | null,
	to?: readonly SurfaceTeammate[],
): HTMLElement {
	if (message.authorKind === "system") {
		const formatted = formatSystemMessage(message.text);
		return h(
			"div",
			{ class: "surface-message-group is-system" },
			h("time", { class: "surface-message-time", datetime: message.createdAt }, fmtTime(message.createdAt)),
			h(
				"div",
				{
					class: "surface-message is-system",
					...(message.changeId ? { "data-change-id": message.changeId } : {}),
				},
				message.changeId && formatted.positive
					? h("span", { class: "surface-system-mark", "aria-hidden": "true" }, icon("check"))
					: h("span", { class: "surface-system-dot", "aria-hidden": "true" }),
				h("span", { class: "surface-system-text" }, formatted.text),
			),
		);
	}
	if (message.authorKind === "session")
		return h(
			"div",
			{ class: "surface-message is-session", title: fmtTime(message.createdAt) },
			cachedSurfaceMarkdown(claudeSessionText(message.text)),
		);
	if (message.authorKind === "agent") {
		const label = message.authorLabel?.trim() || "Co-Founder";
		return h(
			"div",
			{ class: "surface-message-group is-agent" },
			h("span", { class: "surface-message-author" }, label),
			h("p", { class: "surface-message is-member is-agent", title: fmtTime(message.createdAt) }, message.text),
		);
	}
	return memberBubble(message.text, "", fmtTime(message.createdAt), author, images, to);
}

interface SessionDeliverable {
	readonly change: SurfaceChangeUnit;
	readonly item: SurfaceChangeDeliverable;
}

interface SessionDeliverables {
	readonly open: readonly SessionDeliverable[];
	readonly claimedPaths: ReadonlySet<string>;
}

function isStagedNote(message: SurfaceSessionMessage): boolean {
	return (
		message.authorKind === "system" &&
		Boolean(message.changeId) &&
		(message.text.startsWith(STAGED_NOTE) || message.text.startsWith(STAGED_OPTION_NOTE))
	);
}

function lastStagedNotes(session: SurfaceSession): ReadonlyMap<string, string> {
	const notes = new Map<string, string>();
	for (const message of session.messages)
		if (isStagedNote(message) && message.changeId) notes.set(message.changeId, message.id);
	return notes;
}

export function sessionMark(session: SurfaceSession): { readonly mark: string; readonly label: string } {
	if (session.state === "failed") return { mark: "is-failed", label: t("Failed") };
	if (isVerifyingSession(session)) return { mark: "is-running", label: t("Verifying") };
	if (session.state === "needs_input" || session.question) return { mark: "is-asking", label: t("Needs you") };
	if (isRunningSession(session))
		return waitsToRun(session) ? { mark: "", label: t("Waiting") } : { mark: "is-running", label: "" };
	if (hasConflictedChange(session)) return { mark: "is-failed", label: t("Needs a fix") };
	const open = session.changes.filter(isOpenChange);
	if (groupSessionChanges(open).some((entry) => entry.kind === "option_group"))
		return { mark: "is-asking", label: t("Needs you") };
	if (open.length > 0) return { mark: "is-ready", label: t("Ready") };
	return { mark: "", label: "" };
}

function failedSessionDetail(session: SurfaceSession): string {
	const claude = claudeFailure(session);
	if (claude) return claude;
	const detail = [...session.messages]
		.reverse()
		.find((message) => (message.authorKind === "system" || message.authorKind === "session") && message.text.trim())
		?.text.trim();
	return detail || t("This session failed. Retry to try again.");
}

function rankSessions(sessions: readonly SurfaceSession[]): SurfaceSession[] {
	const score = (session: SurfaceSession): number =>
		session.state === "needs_input" && !isVerifyingSession(session)
			? 0
			: session.state === "failed"
				? 1
				: isRunningSession(session)
					? 2
					: session.changes.some(isOpenChange)
						? 3
						: 4;
	return [...sessions].sort((a, b) => score(a) - score(b));
}

function drawerHostWidth(stagePx: number): number {
	return stagePx > 0 ? stagePx : window.innerWidth;
}

function drawerCapFromHost(hostPx: number, scale: number): number {
	const hostDesign = Math.floor(drawerHostWidth(hostPx) / scale);
	const byShare = Math.floor(hostDesign * DRAWER_MAX_SHARE);
	const byCanvas = hostDesign - DRAWER_MIN_CANVAS;
	return Math.max(DRAWER_MIN, Math.min(DRAWER_MAX, byShare, byCanvas));
}

function deliverableKindLabel(kind: SurfaceDeliverableKind): string {
	if (kind === "html") return t("HTML");
	if (kind === "pdf") return t("PDF");
	return t("Article");
}

function sameDeps(prev: readonly unknown[] | undefined, next: readonly unknown[]): boolean {
	if (!prev || prev.length !== next.length) return false;
	for (let i = 0; i < next.length; i++) {
		if (!Object.is(prev[i], next[i])) return false;
	}
	return true;
}

export interface DrawerPage {
	readonly cards: HTMLElement;
	words(): { readonly ask: string; readonly working: string; readonly stopped?: string | null };
}

export class SurfaceSessionDrawer {
	readonly el = h("aside", { class: "surface-drawer", "aria-hidden": "true" });
	readonly #resizer = h("div", {
		class: "surface-drawer-resizer",
		role: "separator",
		tabindex: "0",
		"aria-label": t("Resize preview panel"),
		"aria-orientation": "vertical",
		"aria-valuemin": String(DRAWER_MIN),
	});
	readonly #head = h("div", { class: "surface-drawer-head" });
	readonly #body = h("div", { class: "surface-drawer-body" });
	readonly #tail = h("div", { class: "surface-drawer-tail", hidden: true });
	readonly #detailItems = h("div", { class: "surface-site-detail-items" });
	readonly #details = h(
		"details",
		{ class: "surface-site-details" },
		h("summary", null, t("Change details"), icon("chevron-down")),
		this.#detailItems,
	);
	readonly #scroll = h("div", { class: "surface-drawer-scroll" }, this.#body, this.#tail);
	readonly #replyTitle = h("span", { class: "surface-drawer-reply-title" });
	readonly #replyStrip = h(
		"div",
		{ class: "surface-drawer-reply", hidden: true },
		h(
			"div",
			{ class: "surface-drawer-reply-copy" },
			h("span", { class: "surface-drawer-reply-label" }, icon("link"), h("span", null, t("Change"))),
			this.#replyTitle,
		),
		h(
			"button",
			{
				type: "button",
				class: "icon-button surface-drawer-reply-clear",
				"aria-label": t("Remove change reference"),
				"data-act": "clear-change-quote",
			},
			icon("close"),
		),
	);
	readonly #input = h("input", { class: "surface-drawer-input", autocomplete: "off" });
	readonly #send = h("button", { type: "submit", class: "surface-send is-ready" }, icon("send"));
	readonly #compose = h("div", { class: "surface-drawer-compose" }, this.#input, this.#send);
	readonly #picker = h("div", {
		class: "mention-picker",
		role: "listbox",
		id: "surface-mention-picker",
		hidden: true,
		"aria-label": t("Teammates to write to"),
	});
	readonly #usage = h("div", { class: "surface-drawer-usage", hidden: true });
	readonly #recipient = h("span", { class: "surface-note-recipient", role: "status", hidden: true });
	readonly #form = h(
		"form",
		{ class: "surface-drawer-foot" },
		this.#picker,
		this.#usage,
		this.#replyStrip,
		this.#recipient,
		this.#compose,
	);
	readonly #images: SurfaceComposerImages;
	readonly #media = new PendingImageStore();
	readonly #store: SurfacesStore;
	readonly #canWrite: () => boolean;
	readonly #ownPage: DrawerPage | undefined;
	readonly #drafts = new Map<string, { text: string; files: readonly File[]; quote?: QuotedChangeRef }>();
	#draftKey?: string;
	readonly #crew = new CrewFigures();
	#preferredWidth: number | undefined;
	#width = DRAWER_DEFAULT;
	#dragging = false;
	#dragged = false;
	#surfaceId = "";
	#shown: readonly unknown[] | undefined;
	#focusedHeadDeps: readonly unknown[] | undefined;
	#focusedTailDeps: readonly unknown[] | undefined;
	#deliverables: { readonly deps: readonly unknown[]; readonly value: SessionDeliverables } | undefined;
	#bodyMode: "none" | "overview" | "thread" = "none";
	readonly #threadNodes = new KeyedNodeReconciler();
	#sessionId = "";
	#messages = 0;
	#quotedChange: QuotedChangeRef | undefined;
	#armedApprove: string | undefined;
	#armTimer: ReturnType<typeof setTimeout> | undefined;
	#openedByPress = false;
	#outputsShutBy: Event | undefined;
	#outputsShut = false;
	#mention: { options: MentionTarget[]; active: number } | undefined;
	readonly #signal: AbortSignal;
	#stageObserver: ResizeObserver | undefined;
	#observedStage: HTMLElement | undefined;
	#cachedStageWidth = 0;
	#cachedUiScale = 1;
	#stageWidthMeasured = false;
	#lastWidthKey = "";

	constructor(store: SurfacesStore, signal: AbortSignal, canWrite: () => boolean = () => true, ownPage?: DrawerPage) {
		this.#store = store;
		this.#ownPage = ownPage;
		if (ownPage) this.#scroll.append(ownPage.cards);
		this.#canWrite = canWrite;
		this.#signal = signal;
		try {
			const stored = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
			if (Number.isFinite(stored) && stored >= DRAWER_MIN) this.#preferredWidth = stored;
		} catch {
			/* WHY: Local browser storage is optional in private/sandboxed contexts. */
		}
		this.#images = new SurfaceComposerImages(this.#form, signal, () => {
			this.#send.classList.toggle("is-ready", !this.#images.problem);
			this.#syncNoteMode();
		});
		this.#compose.insertBefore(this.#images.button, this.#input);
		this.#form.insertBefore(this.#images.tray.el, this.#compose);
		this.#form.append(this.#images.tray.status);
		this.#images.setAvailable(store.canAttachImages);
		this.#details.addEventListener(
			"toggle",
			() => {
				if (this.#details.open && this.#details.isConnected) this.#details.scrollIntoView?.({ block: "nearest" });
			},
			{ signal },
		);
		signal.addEventListener(
			"abort",
			() => {
				this.#media.clear();
			},
			{ once: true },
		);
		this.el.append(this.#resizer, h("div", { class: "surface-drawer-inner" }, this.#head, this.#scroll, this.#form));
		this.#wireResizer(signal);
		this.#applyWidth();
		signal.addEventListener("abort", () => this.#disarm(false), { once: true });
		document.addEventListener(
			"pointerdown",
			(event) => {
				if (!this.#armedApprove) return;
				const target = event.target instanceof Element ? event.target.closest("[data-armed='true']") : null;
				if (!target) this.#disarm(true);
			},
			{ signal },
		);
		window.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
				if (this.#armedApprove) {
					event.preventDefault();
					this.#disarm(true);
				} else if (
					store.state.drawer?.surfaceId === this.#surfaceId &&
					store.state.layered[this.#surfaceId] &&
					this.el.isConnected &&
					!this.el.hidden &&
					!this.el.closest(".surface-site-panel:not(.is-tall), [hidden]") &&
					!document.querySelector("dialog[open], .settings-overlay")
				) {
					event.preventDefault();
					if (this.#details.open) this.#details.open = false;
					else store.closeDrawer();
				}
			},
			{ signal },
		);
		this.#form.addEventListener(
			"submit",
			(event) => {
				event.preventDefault();
				const drawerState = store.state.drawer;
				const sessionId = drawerState?.sessionId;
				const surfaceId = drawerState?.surfaceId ?? this.#surfaceId;
				const text = this.#input.value.trim();
				if (!sessionId || !text || this.#form.hidden) return;
				const layered = store.state.layered[surfaceId];
				const session = store.session(sessionId);
				if (
					layered &&
					(!this.#canWrite() || !session || isLayerUpdating(session) || store.state.busy[`reply:${sessionId}`])
				)
					return;
				const draftKey = this.#draftKey;
				const stillMatches = () =>
					!this.#signal.aborted &&
					this.#draftKey === draftKey &&
					store.state.drawer?.sessionId === sessionId &&
					(store.state.drawer?.surfaceId ?? this.#surfaceId) === surfaceId;
				const quoted = this.#quotedChange?.sessionId === sessionId ? this.#quotedChange : undefined;
				const files = this.#images.files;
				const restoreOnFailure = (ok: boolean) => {
					if (ok || this.#signal.aborted) return;
					if (!stillMatches()) {
						if (draftKey && !this.#drafts.has(draftKey))
							this.#drafts.set(draftKey, { text, files, quote: quoted });
						return;
					}
					if (!this.#input.value) {
						this.#input.value = text;
						this.#setQuotedChange(quoted);
					}
					if (files.length && !this.#images.files.length) this.#images.set(files);
				};
				const to = this.#noteTo(quoted);
				if (to.length) {
					this.#input.value = "";
					this.#syncNoteMode();
					void store
						.noteTo(
							sessionId,
							quoted ? `Re: [${quoted.title}]\n${text}` : text,
							to.map((target) => target.id),
						)
						.then(restoreOnFailure);
					return;
				}
				const closed = closedByClaude(session);
				if (closed) {
					store.store.set({ error: closed });
					return;
				}
				if (this.#images.problem) return;
				const payload = quoted ? `Re: [${quoted.title}]\n${text}` : text;
				const open = layered ? session?.changes.filter(isOpenChange) : undefined;
				const targetChangeId =
					quoted?.changeId ??
					(layered ? drawerState.changeId : undefined) ??
					(open?.length === 1 ? open[0]?.id : undefined);
				if (open && targetChangeId && !open.some((item) => item.id === targetChangeId)) return;
				this.#input.value = "";
				this.#images.set([]);
				this.#setQuotedChange(undefined);
				void store.reply(sessionId, payload, files, targetChangeId).then(restoreOnFailure);
			},
			{ signal },
		);
		this.#input.addEventListener(
			"input",
			() => {
				this.#syncNoteMode();
				this.#updateMention();
			},
			{ signal },
		);
		this.#input.addEventListener("click", () => this.#updateMention(), { signal });
		this.#input.addEventListener("blur", () => this.#closeMention(), { signal });
		this.#input.addEventListener(
			"keydown",
			(event) => {
				if (this.#mentionKey(event)) return;
				if (event.key === "Escape" && this.#quotedChange) {
					event.preventDefault();
					this.#setQuotedChange(undefined);
				}
			},
			{ signal },
		);
		this.el.addEventListener(
			"pointerdown",
			(event) => {
				const onButton = event.target instanceof Element && event.target.closest('[data-act="outputs"]');
				this.#outputsShut = Boolean(onButton) && event === this.#outputsShutBy;
			},
			{ signal },
		);
		this.el.addEventListener("click", (event) => this.#click(event), { signal });
		this.el.addEventListener("contextmenu", (event) => this.#rowMenu(event), { signal });
		pressToOpenMenu(this.el, signal, (event) => this.#rowMenu(event));
	}

	#rowMenu(event: MouseEvent): void {
		if (event.shiftKey && (event.clientX || event.clientY)) return;
		const row = (event.target as Element | null)?.closest<HTMLElement>(".surface-session-row");
		const sessionId = row?.dataset.session;
		const session = sessionId ? this.#store.session(sessionId) : undefined;
		if (!row || !session) return;
		event.preventDefault();
		openContextMenu({
			label: session.title,
			...menuPoint(event, row),
			opener: row,
			findOpener: () =>
				[...this.el.querySelectorAll<HTMLElement>(".surface-session-row")].find(
					(item) => item.dataset.session === session.id,
				) ?? null,
			items: [
				{ label: t("Copy ID"), icon: "copy", select: () => void this.#copyId(session.id) },
				{ kind: "separator" },
				{ label: t("Remove"), icon: "trash", danger: true, select: () => void this.#remove(session.id) },
			],
		});
	}

	async #copyId(id: string): Promise<void> {
		try {
			if (!navigator.clipboard) throw new Error("No clipboard");
			await navigator.clipboard.writeText(id);
		} catch {
			if (!this.#signal.aborted) this.#store.store.set({ error: t("The ID could not be copied.") });
		}
	}

	async #remove(sessionId: string): Promise<void> {
		const session = this.#store.session(sessionId);
		if (!session) return;
		const running = isRunningSession(session);
		const open = session.changes.some(isOpenChange);
		if (running || open) {
			const question = running
				? t("Remove {title}? The agent stops and its unapproved changes are dropped.", { title: session.title })
				: t("Remove {title}? Its unapproved changes are dropped.", { title: session.title });
			if (!(await confirmDialog(question, t("Remove"), true, undefined, this.#signal))) return;
		}
		await this.#store.discardSession(sessionId);
	}

	#teammates(): MentionTarget[] {
		return this.#store.teammates().map((member) => ({ kind: "member", id: member.userId, name: member.name }));
	}

	#noteTo(quoted: QuotedChangeRef | undefined): MentionTarget[] {
		const layered = this.#store.state.layered[this.#surfaceId];
		return (quoted && !layered) || this.#images.files.length
			? []
			: leadingMentions(this.#input.value, this.#teammates());
	}

	#syncNoteMode(): void {
		const sessionId = this.#store.state.drawer?.sessionId;
		const recipients = this.#noteTo(this.#quotedChange?.sessionId === sessionId ? this.#quotedChange : undefined);
		const note = recipients.length > 0;
		this.#recipient.hidden = !note || !this.#store.state.layered[this.#surfaceId];
		this.#recipient.textContent = this.#recipient.hidden
			? ""
			: t("Note to {names}", { names: recipients.map((person) => person.name).join(", ") });
		this.#form.classList.toggle("is-note", note);
		this.#images.button.hidden = note || !this.#store.canAttachImages;
	}

	#updateMention(): void {
		const input = this.#input;
		const caret = input.selectionStart ?? input.value.length;
		const targets = input.selectionStart === input.selectionEnd ? this.#teammates() : [];
		const query = targets.length ? mentionQuery(input.value, caret) : undefined;
		const options = query ? matchTargets(query.query, targets) : [];
		if (!query || !options.length) {
			this.#closeMention();
			return;
		}
		const chosen = this.#mention?.options[this.#mention.active]?.id;
		this.#mention = {
			options,
			active: Math.max(
				0,
				options.findIndex((option) => option.id === chosen),
			),
		};
		this.#renderMention();
	}

	#renderMention(): void {
		const mention = this.#mention;
		if (!mention) return;
		const optionId = (index: number) => `${this.#picker.id}-${index}`;
		replace(
			this.#picker,
			...mention.options.map((option, index) =>
				h(
					"div",
					{
						class: "mention-option",
						role: "option",
						id: optionId(index),
						"aria-selected": String(index === mention.active),
						onmousedown: (event: MouseEvent) => {
							event.preventDefault();
							this.#chooseMention(index);
						},
						onmousemove: () => {
							if (this.#mention && this.#mention.active !== index) {
								this.#mention.active = index;
								this.#renderMention();
							}
						},
					},
					personAvatar(option.name, option.id),
					h("span", { class: "mention-name" }, option.name),
					h("small", null, t("Member")),
				),
			),
		);
		this.#picker.hidden = false;
		this.#input.setAttribute("aria-autocomplete", "list");
		this.#input.setAttribute("aria-controls", this.#picker.id);
		this.#input.setAttribute("aria-activedescendant", optionId(mention.active));
	}

	#closeMention(): void {
		if (!this.#mention && this.#picker.hidden) return;
		this.#mention = undefined;
		this.#picker.hidden = true;
		replace(this.#picker);
		for (const name of ["aria-activedescendant", "aria-controls", "aria-autocomplete"])
			this.#input.removeAttribute(name);
	}

	#mentionKey(event: KeyboardEvent): boolean {
		const mention = this.#mention;
		if (!mention || event.isComposing) return false;
		const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (step) {
			event.preventDefault();
			mention.active = (mention.active + step + mention.options.length) % mention.options.length;
			this.#renderMention();
			return true;
		}
		if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
			event.preventDefault();
			this.#chooseMention(mention.active);
			return true;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.#closeMention();
			return true;
		}
		return false;
	}

	#chooseMention(index: number): void {
		const option = this.#mention?.options[index];
		const input = this.#input;
		const end = input.selectionStart ?? input.value.length;
		const query = option && input.selectionEnd === end ? mentionQuery(input.value, end) : undefined;
		if (!option || !query) {
			this.#closeMention();
			return;
		}
		const name = `@${option.name} `;
		input.value = input.value.slice(0, query.start) + name + input.value.slice(end);
		const caret = query.start + name.length;
		input.focus();
		input.setSelectionRange(caret, caret);
		this.#closeMention();
		this.#syncNoteMode();
	}

	#wireResizer(signal: AbortSignal): void {
		this.#resizer.addEventListener(
			"pointerdown",
			(event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				this.#dragging = true;
				this.#dragged = false;
				this.#resizer.setPointerCapture?.(event.pointerId);
				this.el.classList.add("is-resizing");
				this.el.parentElement?.classList.add("is-resizing");
			},
			{ signal },
		);
		this.#resizer.addEventListener(
			"pointermove",
			(event) => {
				if (!this.#dragging) return;
				const right = this.el.getBoundingClientRect().right;
				const next = (right - event.clientX) / uiScale();
				this.#dragged = true;
				this.#setWidth(next, false);
			},
			{ signal },
		);
		const finish = () => {
			if (!this.#dragging) return;
			this.#dragging = false;
			this.el.classList.remove("is-resizing");
			this.el.parentElement?.classList.remove("is-resizing");
			if (this.#dragged) this.#persistWidth();
		};
		this.#resizer.addEventListener("pointerup", finish, { signal });
		this.#resizer.addEventListener("pointercancel", finish, { signal });
		this.#resizer.addEventListener("lostpointercapture", finish, { signal });
		this.#resizer.addEventListener(
			"keydown",
			(event) => {
				if (event.key === "ArrowLeft") {
					event.preventDefault();
					this.#setWidth(this.#width + 16, true);
				} else if (event.key === "ArrowRight") {
					event.preventDefault();
					this.#setWidth(this.#width - 16, true);
				}
			},
			{ signal },
		);
		window.addEventListener(
			"resize",
			() => {
				if (this.el.isConnected) this.#applyWidth(true);
			},
			{ signal },
		);
		window.addEventListener(
			"qorpera-rail-resize",
			() => {
				if (this.el.isConnected) this.#applyWidth(true);
			},
			{ signal },
		);
		signal.addEventListener(
			"abort",
			() => {
				this.#stageObserver?.disconnect();
				this.#stageObserver = undefined;
				this.#observedStage = undefined;
				this.#stageWidthMeasured = false;
			},
			{ once: true },
		);
	}

	#ensureStageObserver(): void {
		const stage = this.el.parentElement;
		if (!stage || this.#signal.aborted || typeof ResizeObserver !== "function") return;
		if (this.#observedStage === stage) return;
		this.#stageObserver?.disconnect();
		this.#observedStage = stage;
		this.#cachedStageWidth = stage.clientWidth;
		this.#cachedUiScale = uiScale();
		this.#stageWidthMeasured = true;
		this.#stageObserver = new ResizeObserver((entries) => {
			this.#cachedUiScale = uiScale();
			const width = entries[0]?.contentRect?.width;
			if (typeof width === "number" && width > 0) {
				this.#cachedStageWidth = width;
				this.#stageWidthMeasured = true;
			} else if (stage.isConnected) {
				this.#cachedStageWidth = stage.clientWidth;
				this.#stageWidthMeasured = true;
			}
			if (this.el.isConnected) this.#applyWidth(false);
		});
		this.#stageObserver.observe(stage);
	}

	#stageWidth(measure: boolean): number {
		const stage = this.el.parentElement;
		if (!stage) {
			if (measure) this.#cachedUiScale = uiScale();
			return 0;
		}
		if (measure || !this.#stageObserver || this.#observedStage !== stage || !this.#stageWidthMeasured) {
			this.#cachedStageWidth = stage.clientWidth;
			this.#cachedUiScale = uiScale();
			this.#stageWidthMeasured = true;
		}
		return this.#cachedStageWidth;
	}

	#setWidth(width: number, persist: boolean): void {
		const stagePx = this.#stageWidth(true);
		const clamped = Math.round(
			Math.max(DRAWER_MIN, Math.min(drawerCapFromHost(stagePx, this.#cachedUiScale), width)),
		);
		if (clamped === this.#width && this.#preferredWidth === clamped) return;
		this.#preferredWidth = clamped;
		this.#applyWidth(false);
		if (persist) this.#persistWidth();
	}

	#persistWidth(): void {
		try {
			if (this.#preferredWidth === undefined) localStorage.removeItem(DRAWER_WIDTH_KEY);
			else localStorage.setItem(DRAWER_WIDTH_KEY, String(this.#preferredWidth));
		} catch {
			/* WHY: Local browser storage is optional in private/sandboxed contexts. */
		}
	}

	#applyWidth(measure = true): void {
		if (this.el.closest(".surface-site-conversation")) return;
		const stage = this.el.parentElement;
		const stagePx = this.#stageWidth(measure);
		const scale = this.#cachedUiScale;
		const max = drawerCapFromHost(stagePx, scale);
		const width = Math.max(DRAWER_MIN, Math.min(this.#preferredWidth ?? DRAWER_DEFAULT, max));
		this.#width = width;
		const hostPx = drawerHostWidth(stagePx);
		const hostDesign = Math.floor(hostPx / scale);
		const overlay = stage !== null && hostPx > 0 && hostDesign < DRAWER_MIN + DRAWER_OVERLAY_MIN_CANVAS;
		const nextKey = `${width}:${max}:${overlay}:${scale}`;
		if (nextKey === this.#lastWidthKey) return;
		this.#lastWidthKey = nextKey;
		this.el.classList.toggle("is-overlay", overlay);
		this.el.style.setProperty("--drawer-width", `${Math.round(width * scale)}px`);
		this.#resizer.setAttribute("aria-valuemax", String(max));
		this.#resizer.setAttribute("aria-valuenow", String(width));
	}

	#setQuotedChange(ref: QuotedChangeRef | undefined): void {
		this.#quotedChange = ref;
		this.#syncNoteMode();
		if (!ref) {
			this.#replyStrip.hidden = true;
			this.#replyTitle.textContent = "";
			return;
		}
		this.#replyTitle.textContent = ref.title;
		this.#replyStrip.hidden = false;
	}

	#redraw(): void {
		this.#shown = undefined;
		this.#focusedHeadDeps = undefined;
		this.#focusedTailDeps = undefined;
		const current = this.#store.state.surfaces.find(
			(item) => item.id === (this.#store.state.drawer?.surfaceId ?? this.#surfaceId),
		);
		this.update(current);
	}

	#arm(key: string): void {
		if (this.#armTimer) clearTimeout(this.#armTimer);
		this.#armedApprove = key;
		this.#armTimer = setTimeout(() => this.#disarm(true), APPROVE_ARM_MS);
		this.#redraw();
	}

	#disarm(redraw: boolean): void {
		if (this.#armTimer) {
			clearTimeout(this.#armTimer);
			this.#armTimer = undefined;
		}
		if (!this.#armedApprove) return;
		this.#armedApprove = undefined;
		if (redraw) this.#redraw();
	}

	#confirmOrArm(key: string): boolean {
		if (this.#armedApprove === key) {
			this.#disarm(false);
			return true;
		}
		this.#arm(key);
		return false;
	}

	#isDeliverableOpen(look: SurfaceLook | undefined, changeId: string, slug: string): boolean {
		const state = this.#store.state;
		if (!this.#store.isChangeShown(changeId)) return false;
		if (look?.kind === "report") return state.mode !== "live" && state.activeReportSlug === slug;
		return (state.mode === "report" || state.mode === "preview") && state.activeReportSlug === slug;
	}

	#deliverableButtons(look: SurfaceLook | undefined, deliverables: readonly SessionDeliverable[]): HTMLElement {
		return h(
			"div",
			{ class: "surface-drawer-deliverables" },
			...deliverables.map(({ change, item }) => {
				const open = this.#isDeliverableOpen(look, change.id, item.slug);
				const meta = [deliverableKindLabel(item.kind), item.readingTime].filter(Boolean).join(" · ");
				return h(
					"button",
					{
						type: "button",
						class: `surface-drawer-deliverable${open ? " is-open" : ""}`,
						"aria-pressed": String(open),
						"data-act": "open-deliverable",
						"data-change": change.id,
						"data-report": item.slug,
						"data-path": item.path,
					},
					h("span", { class: "surface-agent-note-icon", "aria-hidden": "true" }, icon("file")),
					h("span", { class: "surface-agent-note-copy" }, h("small", null, meta), h("strong", null, item.title)),
					open
						? h("span", { class: "surface-agent-note-active" }, t("Open"))
						: h("span", { class: "surface-agent-note-go", "aria-hidden": "true" }, icon("chevron")),
				);
			}),
		);
	}

	#sessionDeliverables(session: SurfaceSession, surface: SurfaceSummary | undefined): SessionDeliverables {
		const state = this.#store.state;
		const deps: readonly unknown[] = [
			session.changes,
			surface?.id,
			state.studioPatches,
			state.pendingStudioPatches,
			surface ? state.workspaces[surface.id]?.surface.folderRoot : undefined,
			surface ? state.localStudioBase[surface.id] : undefined,
			surface ? state.cloudSurfaceFiles[surface.id] : undefined,
			surface ? state.localStudioBinaries[surface.id] : undefined,
			surface ? state.cloudSurfaceBinaries[surface.id] : undefined,
		];
		if (this.#deliverables && sameDeps(this.#deliverables.deps, deps)) return this.#deliverables.value;
		const open = new Map<string, SessionDeliverable>();
		const claimedPaths = new Set<string>();
		if (surface) {
			for (const change of session.changes) {
				if (change.status === "discarded") continue;
				for (const item of changeDeliverables(state, surface.id, change)) {
					claimedPaths.add(item.path);
					if (isOpenChange(change)) open.set(item.path, { change, item });
				}
			}
		}
		if (this.#ownPage)
			for (const [path, { change, item }] of open)
				if (change.kind === "git_range" && item.kind === "html") open.delete(path);
		const value = { open: [...open.values()], claimedPaths };
		this.#deliverables = { deps, value };
		return value;
	}

	#sessionOutputs(
		session: SurfaceSession,
		surface: SurfaceSummary | undefined,
		ownedNotes: readonly SurfaceReportSummary[],
	): { readonly title: string; readonly open: () => void }[] {
		if (!surface) return [];
		const store = this.#store;
		const { open, claimedPaths } = this.#sessionDeliverables(session, surface);
		return [
			...ownedNotes
				.filter((note) => !claimedPaths.has(note.path))
				.map((note) => ({ title: note.title, open: () => store.openReport(surface.id, note.slug) })),
			...open.map(({ change, item }) => ({
				title: item.title,
				open: () => void store.openChangeDeliverable(surface.id, change.id, item.slug, item.path),
			})),
		];
	}

	#outputsMenu(opener: HTMLElement, click: MouseEvent): void {
		const shut = this.#outputsShut && click.detail > 0;
		this.#outputsShut = false;
		if (shut) return;
		const state = this.#store.state;
		const session = state.drawer ? this.#store.session(state.drawer.sessionId) : undefined;
		const surface = session ? state.surfaces.find((item) => item.id === session.surfaceId) : undefined;
		if (!session || !surface) return;
		const outputs = this.#sessionOutputs(
			session,
			surface,
			reportsOwnedBy(state, surface.id, { kind: "session", id: session.id }),
		);
		if (!outputs.length) return;
		const rect = opener.getBoundingClientRect();
		const current = () => this.el.querySelector<HTMLElement>(".surface-drawer-outputs");
		opener.setAttribute("aria-expanded", "true");
		openContextMenu({
			label: t("Outputs"),
			x: rect.left,
			y: rect.bottom + 4 * uiScale(),
			opener,
			findOpener: current,
			items: outputs.map((output) => ({ label: output.title, icon: "file", select: output.open })),
			onClose: (press) => {
				this.#outputsShutBy = press;
				current()?.setAttribute("aria-expanded", "false");
			},
		});
	}

	#noteButtons(reports: readonly SurfaceReportSummary[]): HTMLElement[] {
		if (!reports.length) return [];
		const state = this.#store.state;
		return reports.map((report) => {
			const open =
				state.mode === "report" &&
				(!state.activeReportSlug || state.activeReportSlug === report.slug || reports.length === 1);
			const meta = [t("Notes"), report.readingTime].filter(Boolean).join(" · ");
			return h(
				"button",
				{
					type: "button",
					class: `surface-agent-note${open ? " is-open" : ""}`,
					"aria-pressed": String(open),
					"data-act": "open-report",
					"data-report": report.slug,
				},
				h("span", { class: "surface-agent-note-icon", "aria-hidden": "true" }, icon("file")),
				h("span", { class: "surface-agent-note-copy" }, h("small", null, meta), h("strong", null, report.title)),
				open
					? h("span", { class: "surface-agent-note-active" }, t("Open"))
					: h("span", { class: "surface-agent-note-go", "aria-hidden": "true" }, icon("chevron")),
			);
		});
	}

	update(surface?: SurfaceSummary): void {
		this.#draw(surface);
		decorateSurfaceFigures(this.el, this.#store);
	}

	#draw(surface?: SurfaceSummary): void {
		const store = this.#store;
		const state = store.state;
		const targetSurface =
			surface ?? (state.drawer ? state.surfaces.find((item) => item.id === state.drawer?.surfaceId) : undefined);
		this.#surfaceId = targetSurface?.id ?? "";
		const focusedExploration =
			state.drawer?.explorationId && (!targetSurface || state.drawer.surfaceId === targetSurface.id)
				? store
						.workspace(state.drawer.surfaceId)
						?.explorations.find((item) => item.id === state.drawer?.explorationId && item.status === "open")
				: undefined;
		const focusedSession =
			!focusedExploration && state.drawer && (!targetSurface || state.drawer.surfaceId === targetSurface.id)
				? store.session(state.drawer.sessionId)
				: undefined;
		const layered = targetSurface && state.layered[targetSurface.id];
		const draftKey =
			state.drawer && (focusedExploration || focusedSession)
				? JSON.stringify([state.drawer.sessionId, state.drawer.changeId])
				: undefined;
		if (draftKey !== this.#draftKey) {
			this.#details.open = Boolean(
				layered && focusedSession?.changes.some((change) => change.status === "conflicted"),
			);
			this.#disarm(false);
			if (this.#draftKey && (this.#input.value || this.#images.files.length))
				this.#drafts.set(this.#draftKey, {
					text: this.#input.value,
					files: this.#images.files,
					quote: this.#quotedChange,
				});
			this.#draftKey = draftKey;
			const draft = draftKey ? this.#drafts.get(draftKey) : undefined;
			if (draftKey) this.#drafts.delete(draftKey);
			this.#closeMention();
			this.#input.value = draft?.text ?? "";
			this.#images.set(draft?.files ?? []);
			const selected = focusedSession?.changes.find(
				(change) => change.id === state.drawer?.changeId && isOpenChange(change),
			);
			this.#setQuotedChange(
				draft?.quote ??
					(selected ? { sessionId: selected.sessionId, changeId: selected.id, title: selected.title } : undefined),
			);
		}
		const overviewOpen = Boolean(
			!focusedExploration && !focusedSession && targetSurface && store.isPreviewPanelOpen(targetSurface.id),
		);
		if (!layered || !focusedSession) this.#details.remove();
		const open = Boolean(focusedExploration || focusedSession) || overviewOpen;
		this.el.classList.toggle("is-open", open);
		this.el.classList.toggle("is-overview", overviewOpen);
		this.el.setAttribute("aria-hidden", String(!open));
		this.el.inert = !open;
		if (open && !layered) {
			this.#ensureStageObserver();
			this.#applyWidth(false);
		}
		if (!open) {
			this.#shown = undefined;
			this.#focusedHeadDeps = undefined;
			this.#focusedTailDeps = undefined;
			this.#bodyMode = "none";
			this.#threadNodes.clear();
			this.#media.clear();
			this.#sessionId = "";
			this.#messages = 0;
			this.#disarm(false);
			this.#setQuotedChange(undefined);
			return;
		}
		if (focusedExploration) {
			if (this.#quotedChange && this.#quotedChange.sessionId !== state.drawer?.sessionId)
				this.#setQuotedChange(undefined);
			this.#form.hidden = false;
			this.#renderFocusedExploration(focusedExploration, targetSurface);
			return;
		}
		if (focusedSession) {
			if (this.#quotedChange && this.#quotedChange.sessionId !== focusedSession.id) this.#setQuotedChange(undefined);
			this.#form.hidden = !this.#canWrite() || Boolean(layered && focusedSession.state === "discarded");
			this.#input.disabled = Boolean(layered && isLayerUpdating(focusedSession));
			this.#send.disabled = this.#input.disabled || Boolean(layered && state.busy[`reply:${focusedSession.id}`]);
			this.#renderFocused(focusedSession, targetSurface);
			return;
		}
		if (targetSurface) {
			this.#setQuotedChange(undefined);
			this.#form.hidden = true;
			this.#renderOverview(targetSurface);
		}
	}

	#renderOverview(surface: SurfaceSummary): void {
		const store = this.#store;
		const state = store.state;
		const workspace = state.workspaces[surface.id];
		const look = store.lookOf(surface);
		const deps: readonly unknown[] = [
			"overview",
			surface,
			look.kind,
			look.accent,
			state.mode,
			state.activeReportSlug,
			state.variantPick,
			state.busy,
			this.#armedApprove,
			workspace,
		];
		if (sameDeps(this.#shown, deps)) return;
		this.#shown = deps;
		this.#syncUsage(undefined);
		this.#focusedHeadDeps = undefined;
		this.#focusedTailDeps = undefined;
		this.#bodyMode = "overview";
		this.#threadNodes.clear();
		this.#media.clear();
		const explorations = openExplorations(workspace);
		const plainSessions = rankSessions(
			(workspace?.activeSessions ?? []).filter((session) => !isOpenVariant(session, workspace)),
		);
		this.#sessionId = "";
		this.#messages = 0;

		this.#head.className = "surface-drawer-head is-overview";
		this.#head.replaceChildren(h("div", { class: "surface-drawer-title" }, h("h2", null, t("Sessions"))));

		const parts: HTMLElement[] = [];
		if (workspace) {
			for (const exploration of explorations) {
				parts.push(this.#explorationCard(exploration, workspace, surface));
			}
		}
		const rows = plainSessions.flatMap((session) => this.#sessionRow(session) ?? []);
		if (rows.length > 0) parts.push(h("div", { class: "surface-session-rail" }, ...rows));
		if (parts.length === 0) {
			parts.push(
				h("p", { class: "surface-overview-empty" }, t("No sessions yet. Describe a change below to start one.")),
			);
		}
		this.#crew.settle();
		this.#setTail([]);
		this.#body.replaceChildren(...parts);
	}

	#explorationCard(
		exploration: SurfaceExplorationSet,
		workspace: SurfaceWorkspace,
		surface: SurfaceSummary,
	): HTMLElement {
		const store = this.#store;
		const state = store.state;
		const variants = exploration.variantSessionIds
			.map((id) => workspace.activeSessions.find((session) => session.id === id))
			.filter((session): session is SurfaceSession => Boolean(session));
		const pickedId = store.pickedVariant(exploration);
		const picked = variants.find((item) => item.id === pickedId) ?? variants[0];
		const busy = Boolean(state.busy[`exploration:${exploration.id}`]);
		const running = variants.some(isRunningSession);
		const comparing = state.mode === "compare" && state.compareTargetId === exploration.id;
		const ownedNotes = reportsOwnedBy(state, surface.id, { kind: "exploration", id: exploration.id });
		const noteNodes = this.#noteButtons(ownedNotes);
		return h(
			"section",
			{
				class: "surface-overview-card is-agent is-exploration",
				"data-act": "focus-exploration",
				"data-exploration": exploration.id,
			},
			h(
				"button",
				{
					type: "button",
					class: "surface-overview-agent-head",
					"data-act": "focus-exploration",
					"data-exploration": exploration.id,
					title: t("View responses"),
				},
				this.#crew.takeExploration(exploration, variants, 36),
				h(
					"span",
					{ class: "surface-overview-agent-copy" },
					h("strong", null, exploration.title),
					running ? h("span", null, t("Working")) : null,
				),
				h("span", { class: "surface-overview-agent-go", "aria-hidden": "true" }, icon("chevron")),
			),
			...noteNodes,
			h(
				"div",
				{ class: "surface-overview-options", role: "radiogroup", "aria-label": exploration.title },
				...variants.map((variant) => {
					const label = variant.explorationVariantLabel ?? variant.title;
					const checked = variant.id === picked?.id;
					const line = variant.changes.find(isOpenChange)?.summary.trim() ?? "";
					return h(
						"button",
						{
							type: "button",
							class: `surface-overview-option${checked ? " is-picked" : ""}`,
							role: "radio",
							"aria-checked": String(checked),
							"data-act": "pick-variant",
							"data-exploration": exploration.id,
							"data-session": variant.id,
						},
						h("span", { class: "surface-radio", "aria-hidden": "true" }),
						h(
							"span",
							{ class: "surface-overview-option-copy" },
							h("span", { class: "surface-overview-option-label" }, label),
							line ? h("span", { class: "surface-overview-option-line" }, line) : null,
						),
					);
				}),
			),
			picked
				? h(
						"div",
						{ class: "surface-overview-card-foot is-options" },
						h(
							"button",
							{
								type: "button",
								class: "surface-overview-act is-primary",
								disabled: busy,
								"data-act": "choose-variant",
								"data-exploration": exploration.id,
								"data-session": picked.id,
							},
							t("Use this one"),
						),
						variants.length >= 2
							? h(
									"button",
									{
										type: "button",
										class: `surface-overview-act${comparing ? " is-primary" : " is-quiet"}`,
										disabled: busy,
										"aria-pressed": String(comparing),
										"data-act": "compare-exploration",
										"data-exploration": exploration.id,
									},
									comparing ? t("Exit compare") : t("Compare"),
								)
							: null,
						h(
							"button",
							{
								type: "button",
								class: "surface-overview-act is-quiet",
								disabled: busy,
								"data-act": "instead-of",
								"data-exploration": exploration.id,
							},
							t("None of these"),
						),
					)
				: null,
		);
	}

	#isApplying(change: SurfaceChangeUnit): boolean {
		return change.status === "merging" || Boolean(this.#store.state.busy[`change:${change.id}`]);
	}

	#sessionRow(session: SurfaceSession): HTMLElement | null {
		const open = session.changes.filter(isOpenChange);
		if (
			open.length > 0 &&
			open.every((change) => this.#isApplying(change)) &&
			!isRunningSession(session) &&
			session.state !== "failed" &&
			!session.question
		)
			return null;
		const { mark, label } = sessionMark(session);
		return h(
			"button",
			{
				type: "button",
				class: "surface-session-row",
				title: session.title,
				"data-act": "focus-session",
				"data-session": session.id,
			},
			mark === "is-running"
				? h("span", { class: "surface-state is-running", role: "img", "aria-label": t("Working") })
				: h("span", { class: `surface-state${mark ? ` ${mark}` : ""}`, "aria-hidden": "true" }),
			h("span", { class: "surface-session-row-title" }, session.title),
			label ? h("span", { class: `surface-session-row-meta${mark ? ` ${mark}` : ""}` }, label) : null,
		);
	}

	#renderFocusedExploration(exploration: SurfaceExplorationSet, surface: SurfaceSummary | undefined): void {
		const store = this.#store;
		const state = store.state;
		const workspace = store.workspace(exploration.surfaceId);
		const variants = exploration.variantSessionIds
			.map((id) => workspace?.activeSessions.find((session) => session.id === id))
			.filter((session): session is SurfaceSession => Boolean(session));
		const pickedId = store.pickedVariant(exploration);
		const picked = variants.find((item) => item.id === pickedId) ?? variants[0];
		const notes = picked ? state.notes.filter((note) => note.sessionId === picked.id) : [];
		const resolvedSurface = surface ?? state.surfaces.find((item) => item.id === exploration.surfaceId);
		const ownedNotes = resolvedSurface
			? reportsOwnedBy(state, resolvedSurface.id, { kind: "exploration", id: exploration.id })
			: [];
		const dropArmed = this.#armedApprove === `discard-exploration:${exploration.id}`;
		const busy = Boolean(state.busy[`exploration:${exploration.id}`]);
		const deps: readonly unknown[] = [
			"focused-exploration",
			exploration,
			workspace,
			picked?.id,
			state.notes,
			picked ? state.sessionImages[picked.id] : undefined,
			state.mode,
			state.activeReportSlug,
			state.busy,
			this.#armedApprove,
			ownedNotes,
		];
		if (picked && state.unseenNotes[picked.id]) store.seeNotes(picked.id);
		if (sameDeps(this.#shown, deps)) return;
		this.#shown = deps;
		this.#syncUsage(picked);
		this.#focusedHeadDeps = undefined;
		this.#focusedTailDeps = undefined;
		this.#input.placeholder = closedByClaude(picked) ?? this.#ownPage?.words().ask ?? t("Steer this session…");
		this.#input.setAttribute("aria-label", this.#input.placeholder);
		this.#send.setAttribute("aria-label", t("Send"));

		this.#head.className = "surface-drawer-head";
		this.#head.replaceChildren(
			h(
				"button",
				{
					type: "button",
					class: "icon-button surface-drawer-back",
					"aria-label": t("All sessions"),
					title: t("All sessions"),
					"data-act": "back-overview",
				},
				icon("back"),
			),
			this.#crew.takeExploration(exploration, variants, 43, "is-large"),
			h("div", { class: "surface-drawer-title" }, h("h2", null, exploration.title)),
		);
		this.#crew.settle();

		const tail: HTMLElement[] = [];
		if (resolvedSurface) tail.push(...this.#noteButtons(ownedNotes));
		if (variants.length > 0)
			tail.push(
				h(
					"div",
					{ class: "surface-drawer-changes is-options", role: "radiogroup", "aria-label": exploration.title },
					...variants.map((variant) => {
						const label = variant.explorationVariantLabel ?? variant.title;
						const checked = variant.id === picked?.id;
						const primaryChange = variant.changes.find(isOpenChange);
						return h(
							"div",
							{ class: `surface-drawer-change is-option${checked ? " is-picked" : ""}` },
							h(
								"button",
								{
									type: "button",
									class: "surface-drawer-option-row",
									role: "radio",
									"aria-checked": String(checked),
									"data-act": "pick-variant",
									"data-exploration": exploration.id,
									"data-session": variant.id,
								},
								h("span", { class: "surface-radio", "aria-hidden": "true" }),
								h("span", { class: "surface-drawer-change-title" }, label),
							),
							checked
								? h(
										"div",
										{ class: "surface-drawer-change-acts" },
										h(
											"button",
											{
												type: "button",
												class: "surface-change-btn is-approve surface-approve-btn",
												disabled: busy,
												"data-act": "choose-variant",
												"data-exploration": exploration.id,
												"data-session": variant.id,
											},
											t("Use this one"),
										),
										h(
											"button",
											{
												type: "button",
												class: "surface-change-btn",
												"data-act": "quote-change",
												"data-session": variant.id,
												...(primaryChange ? { "data-change": primaryChange.id } : {}),
												"data-change-title": label,
											},
											t("Change"),
										),
										h(
											"button",
											{
												type: "button",
												class: "surface-change-btn is-muted",
												disabled: busy,
												"data-act": "discard-exploration",
												...(dropArmed ? { "data-armed": "true" } : {}),
												"data-exploration": exploration.id,
											},
											this.#ownPage
												? approveLabel(t("Discard all {count}", { count: variants.length }), dropArmed)
												: t("Discard"),
										),
									)
								: null,
						);
					}),
				),
			);
		this.#setTail(tail);
		if (picked) {
			this.#reconcileThread(picked, notes);
		} else {
			this.#bodyMode = "thread";
			this.#threadNodes.clear();
			this.#media.clear();
			this.#body.replaceChildren();
		}
		const activeId = picked?.id ?? exploration.id;
		const count = (picked ? picked.messages.length || (picked.prompt ? 1 : 0) : 0) + notes.length;
		if (activeId !== this.#sessionId || count !== this.#messages) {
			this.#sessionId = activeId;
			this.#messages = count;
			this.#scroll.scrollTop = this.#scroll.scrollHeight;
		}
	}

	#renderFocused(session: SurfaceSession, surface: SurfaceSummary | undefined): void {
		const store = this.#store;
		const state = store.state;
		const notes = state.notes.filter((note) => note.sessionId === session.id);
		const resolvedSurface = surface ?? state.surfaces.find((item) => item.id === session.surfaceId);
		const look = resolvedSurface ? store.lookOf(resolvedSurface) : undefined;
		const ownedNotes = resolvedSurface
			? reportsOwnedBy(state, resolvedSurface.id, { kind: "session", id: session.id })
			: [];
		const deps: readonly unknown[] = [
			"focused",
			state.layered[session.surfaceId],
			this.#canWrite(),
			session,
			resolvedSurface,
			state.notes,
			state.sessionImages[session.id],
			state.mode,
			state.activeReportSlug,
			state.optionPick,
			state.busy,
			state.studioPatches,
			resolvedSurface ? state.localStudioBase[resolvedSurface.id] : undefined,
			resolvedSurface ? state.cloudSurfaceFiles[resolvedSurface.id] : undefined,
			resolvedSurface ? state.localStudioBinaries[resolvedSurface.id] : undefined,
			resolvedSurface ? state.cloudSurfaceBinaries[resolvedSurface.id] : undefined,
			look?.kind,
			look?.accent,
			this.#armedApprove,
			ownedNotes,
		];
		if (!state.layered[session.surfaceId] && state.unseenNotes[session.id]) store.seeNotes(session.id);
		if (sameDeps(this.#shown, deps)) return;
		this.#shown = deps;
		this.#syncUsage(session);
		this.#input.placeholder =
			closedByClaude(session) ??
			(state.layered[session.surfaceId]
				? store.teammates().length
					? t("Ask for a revision or @ a teammate…")
					: t("Ask for a revision…")
				: (this.#ownPage?.words().ask ?? t("Steer this session…")));
		this.#input.setAttribute("aria-label", this.#input.placeholder);
		this.#send.setAttribute("aria-label", t("Send"));
		const hasOutputs = this.#sessionOutputs(session, resolvedSurface, ownedNotes).length > 0;
		const layered = state.layered[session.surfaceId];
		const headDeps: readonly unknown[] = [session.id, session.title, hasOutputs, layered];
		if (!sameDeps(this.#focusedHeadDeps, headDeps)) {
			this.#focusedHeadDeps = headDeps;
			this.#head.className = "surface-drawer-head";
			this.#head.replaceChildren(
				h(
					"button",
					{
						type: "button",
						class: "icon-button surface-drawer-back",
						"aria-label": layered ? t("Close conversation") : t("All sessions"),
						title: layered ? t("Close conversation") : t("All sessions"),
						"data-act": layered ? "close" : "back-overview",
					},
					icon("back"),
				),
				h("div", { class: "surface-drawer-title" }, h("h2", null, session.title)),
				...(hasOutputs && !layered
					? [
							h(
								"button",
								{
									type: "button",
									class: "icon-button surface-drawer-outputs",
									"aria-label": t("Outputs"),
									"aria-haspopup": "menu",
									"aria-expanded": "false",
									title: t("Outputs"),
									"data-act": "outputs",
								},
								icon("file"),
							),
						]
					: []),
			);
		}
		const tailDeps: readonly unknown[] = [
			layered,
			waitLine(session),
			store.myUsageWait(session),
			closedByClaude(session),
			this.#canWrite(),
			session.id,
			session.state,
			session.approvalBlock,
			session.openChangeCount,
			session.changes,
			[...lastStagedNotes(session).keys()].join(" "),
			session.state === "failed" ? session.messages[session.messages.length - 1]?.text : undefined,
			session.question,
			resolvedSurface,
			state.mode,
			state.activeReportSlug,
			state.optionPick,
			state.busy,
			state.studioPatches,
			resolvedSurface ? state.localStudioBase[resolvedSurface.id] : undefined,
			resolvedSurface ? state.cloudSurfaceFiles[resolvedSurface.id] : undefined,
			resolvedSurface ? state.localStudioBinaries[resolvedSurface.id] : undefined,
			resolvedSurface ? state.cloudSurfaceBinaries[resolvedSurface.id] : undefined,
			look?.kind,
			look?.accent,
			this.#armedApprove,
			ownedNotes,
		];
		if (!sameDeps(this.#focusedTailDeps, tailDeps)) {
			this.#focusedTailDeps = tailDeps;
			this.#setTail(this.#content(session, resolvedSurface, look, ownedNotes));
		}
		if (layered && this.#detailItems.childElementCount) {
			if (!this.#details.parentNode) this.#scroll.append(this.#details);
		} else this.#details.remove();
		this.#reconcileThread(session, notes, resolvedSurface, look);
		const count = (session.messages.length || (session.prompt ? 1 : 0)) + notes.length;
		if (session.id !== this.#sessionId || count !== this.#messages) {
			this.#sessionId = session.id;
			this.#messages = count;
			this.#scroll.scrollTop = this.#scroll.scrollHeight;
		}
	}

	#content(
		session: SurfaceSession,
		surface: SurfaceSummary | undefined,
		look: SurfaceLook | undefined,
		ownedNotes: readonly SurfaceReportSummary[],
	): HTMLElement[] {
		const store = this.#store;
		const parts: HTMLElement[] = [];
		const listed = session.changes.filter((change) => change.status !== "discarded");
		const { open: deliverables, claimedPaths } = this.#sessionDeliverables(session, surface);
		const inThread = lastStagedNotes(session);
		const unplaced = deliverables.filter(({ change }) => !inThread.has(change.id));
		const standaloneNotes = ownedNotes.filter((note) => !claimedPaths.has(note.path));
		const layered = store.state.layered[session.surfaceId];
		const actionSession = Boolean(
			surface &&
				(surface.archetype === "ops" ||
					(listed.length > 0 && listed.every((change) => isActionChange(change, surface)))),
		);
		if (layered) {
			this.#detailItems.replaceChildren(...this.#noteButtons(standaloneNotes));
			const viewable = deliverables.filter(({ change }) => change.kind !== "git_range");
			if (viewable.length) this.#detailItems.append(this.#deliverableButtons(look, viewable));
		} else {
			if (surface && standaloneNotes.length > 0) parts.push(...this.#noteButtons(standaloneNotes));
			if (unplaced.length > 0) parts.push(this.#deliverableButtons(look, unplaced));
		}
		const payer = session.state === "failed" || store.myUsageWait(session) ? undefined : waitLine(session);
		if (payer) parts.push(h("p", { class: "surface-drawer-working", role: "status" }, payer));
		if (isRunningSession(session) && session.state !== "needs_input" && !waitsToRun(session))
			parts.push(
				h(
					"p",
					{ class: "surface-drawer-working" },
					h("span", { class: "surface-state is-running", "aria-hidden": "true" }),
					h(
						"span",
						null,
						actionSession
							? t("On it — you'll review everything here before anything goes out.")
							: (this.#ownPage?.words().working ??
									t("Working — changes appear in Preview when they are ready.")),
					),
				),
			);
		if (sessionHeld(session))
			parts.push(
				h(
					"div",
					{ class: "surface-done" },
					h("span", { class: "surface-done-mark" }, icon("check")),
					h("strong", null, actionSession ? t("All done") : t("All changes merged")),
					h(
						"p",
						null,
						actionSession
							? t("Nothing else waits on you here.")
							: t("They are in Base. Publish when you're ready."),
					),
					h(
						"div",
						{ class: "surface-done-acts" },
						!actionSession &&
							!layered &&
							surface &&
							surface.archetype !== "ops" &&
							(surface.unpublishedChangeCount > 0 || surface.hasUnpublishedChanges)
							? h(
									"button",
									{ type: "button", class: "btn btn-primary btn-small", "data-act": "open-publish" },
									t("Review & publish"),
								)
							: null,
						h(
							"button",
							{
								type: "button",
								class: `btn btn-small${actionSession || !surface || (surface.unpublishedChangeCount === 0 && !surface.hasUnpublishedChanges) ? " btn-primary" : ""}`,
								"data-act": "close",
							},
							t("Close"),
						),
					),
				),
			);
		const stopped = this.#ownPage?.words().stopped;
		if (session.state === "failed" && stopped !== null) {
			const detail = stopped ?? failedSessionDetail(session);
			const said = session.messages[session.messages.length - 1]?.text.trim() === detail;
			parts.push(
				h(
					"div",
					{
						class: `surface-failed${said ? " is-said" : ""}`,
						role: "alert",
						...(said ? { "aria-label": detail } : {}),
					},
					said ? null : h("p", null, detail),
					h(
						"button",
						{
							type: "button",
							class: "btn btn-small",
							disabled:
								Boolean(store.state.busy[`reply:${session.id}`]) ||
								!this.#canWrite() ||
								closedByClaude(session) !== undefined,
							"data-act": "retry-session",
							"data-session": session.id,
						},
						t("Retry"),
					),
				),
			);
		}
		if (session.question)
			parts.push(
				h(
					"div",
					{ class: "surface-question" },
					h("div", { class: "surface-question-text" }, cachedSurfaceMarkdown(session.question.text)),
					h(
						"div",
						{ class: "surface-question-options" },
						session.question.options.map((option, index) =>
							h(
								"button",
								{
									type: "button",
									class: `surface-answer${index === 0 ? " is-first" : ""}`,
									"data-act": "answer",
									disabled: !this.#canWrite() || closedByClaude(session) !== undefined,
									"data-answer": option,
								},
								option,
							),
						),
					),
				),
			);
		if (
			this.#canWrite() &&
			session.approvalBlock === "mission" &&
			session.state === "ready" &&
			!sessionHeld(session) &&
			session.openChangeCount > 0
		)
			parts.push(h("a", { href: `#/c/${store.companyId}`, class: "btn btn-small" }, t("Open Co-Founder chat")));
		const block = approvalBlockOf(session);
		if (
			(block === "own_page" || block === "cannot_open") &&
			session.openChangeCount > 0 &&
			!isRunningSession(session)
		)
			parts.push(h("p", { class: "surface-drawer-working", role: "status" }, approvalBlockWords(block)));
		if (isVerifyingSession(session))
			parts.push(h("p", { class: "surface-drawer-working", role: "status" }, t("Verifying")));
		if (layered && !actionSession && !sessionHeld(session)) {
			parts.push(...this.#layerReview(session));
			return parts;
		}
		if (actionSession && look && listed.length && !sessionHeld(session)) {
			const openActions = listed.filter(isOpenChange);
			const armedAll = this.#armedApprove === `approve-all:${session.id}`;
			for (const change of listed)
				parts.push(
					actionCard(
						change,
						look,
						openActions.length <= 1,
						Boolean(store.state.busy[`change:${change.id}`]),
						isRunningSession(session) || Boolean(approvalBlockOf(session)) || !this.#canWrite(),
						this.#armedApprove === `approve:${session.id}:${change.id}`,
					),
				);
			if (openActions.length > 1 && !isRunningSession(session) && !approvalBlockOf(session) && this.#canWrite())
				parts.push(
					h(
						"div",
						{ class: "surface-drawer-actions" },
						h(
							"button",
							{
								type: "button",
								class: `btn btn-small surface-approve-btn${armedAll ? " is-confirming" : ""}`,
								"aria-label": approveName(
									look.kind === "inbox"
										? t("Send all {count}", { count: openActions.length })
										: t("Approve all {count}", { count: openActions.length }),
									armedAll,
								),
								"data-act": "approve-all",
								...(armedAll ? { "data-armed": "true" } : {}),
							},
							approveLabel(
								look.kind === "inbox"
									? t("Send all {count}", { count: openActions.length })
									: t("Approve all {count}", { count: openActions.length }),
								armedAll,
							),
						),
						h("button", { type: "button", class: "btn btn-small", "data-act": "discard" }, t("Discard")),
					),
				);
		} else if (listed.length && !sessionHeld(session)) {
			const running = isRunningSession(session);
			const entries = groupSessionChanges(listed);
			const optionGroups = entries.flatMap((entry) => (entry.kind === "option_group" ? [entry.group] : []));
			const regularChanges = entries.flatMap((entry) => (entry.kind === "change" ? [entry.change] : []));
			const hasOpenOptionGroup = optionGroups.length > 0;
			for (const group of optionGroups) {
				const pickedId = store.pickedOption(session, group.key);
				const busyGroup = Boolean(store.state.busy[`option-group:${optionGroupId(session.id, group.key)}`]);
				const discardArmed = this.#armedApprove === `discard-group:${session.id}:${group.key}`;
				parts.push(
					h(
						"div",
						{
							class: "surface-drawer-changes is-options",
							role: "group",
							"aria-label": group.title ?? session.title,
							"data-option-group": group.key,
						},
						group.title ? h("div", { class: "surface-drawer-option-group-title" }, group.title) : null,
						...group.options.map((option) => {
							const checked = option.id === pickedId;
							const line = option.summary.trim();
							return h(
								"div",
								{
									class: `surface-drawer-change is-option${checked ? " is-picked" : ""}`,
									"data-change": option.id,
								},
								h(
									"button",
									{
										type: "button",
										class: "surface-drawer-option-row",
										"aria-pressed": String(checked),
										title: checked ? t("Click again to unselect") : t("Preview this option"),
										"data-act": "pick-option",
										"data-session": session.id,
										"data-option-group": group.key,
										"data-change": option.id,
									},
									h("span", { class: "surface-radio", "aria-hidden": "true" }),
									h(
										"span",
										{ class: "surface-overview-option-copy" },
										h("span", { class: "surface-drawer-change-title" }, option.title),
										line ? h("span", { class: "surface-overview-option-line" }, line) : null,
									),
								),
								checked && !running
									? h(
											"div",
											{ class: "surface-drawer-change-acts" },
											h(
												"button",
												{
													type: "button",
													class: "surface-change-btn is-approve surface-approve-btn",
													disabled: busyGroup,
													"data-act": "choose-option",
													"data-session": session.id,
													"data-change": option.id,
												},
												t("Use this one"),
											),
											h(
												"button",
												{
													type: "button",
													class: "surface-change-btn",
													"data-act": "quote-change",
													"data-session": session.id,
													"data-change": option.id,
													"data-change-title": option.title,
												},
												t("Change"),
											),
											h(
												"button",
												{
													type: "button",
													class: `surface-change-btn is-muted${discardArmed ? " is-danger" : ""}`,
													disabled: busyGroup,
													"data-act": "discard-option-group-armed",
													"data-session": session.id,
													"data-option-group": group.key,
													...(discardArmed ? { "data-armed": "true" } : {}),
												},
												discardArmed ? t("Confirm") : t("Discard"),
											),
										)
									: null,
							);
						}),
						!pickedId && !running
							? h(
									"div",
									{ class: "surface-drawer-change-acts surface-drawer-option-foot" },
									h(
										"button",
										{
											type: "button",
											class: `surface-change-btn is-muted${discardArmed ? " is-danger" : ""}`,
											disabled: busyGroup,
											"data-act": "discard-option-group-armed",
											"data-session": session.id,
											"data-option-group": group.key,
											...(discardArmed ? { "data-armed": "true" } : {}),
										},
										discardArmed ? t("Confirm") : t("Discard"),
									),
								)
							: null,
					),
				);
			}
			const waiting = regularChanges.some((change) => isOpenChange(change) && !this.#isApplying(change));
			if (
				!this.#ownPage &&
				waiting &&
				!running &&
				!hasOpenOptionGroup &&
				!approvalBlockOf(session) &&
				this.#canWrite()
			) {
				const busy = Boolean(
					store.state.busy[`session:${session.id}`] || store.state.busy[`discard-session:${session.id}`],
				);
				const armedApprove = this.#armedApprove === `approve-all:${session.id}`;
				const armedDiscard = this.#armedApprove === `discard-session:${session.id}`;
				parts.push(
					h(
						"div",
						{ class: "surface-session-acts" },
						h(
							"button",
							{
								type: "button",
								class: `surface-session-approve surface-approve-btn${armedApprove ? " is-confirming" : ""}`,
								"aria-label": approveName(t("Approve"), armedApprove),
								disabled: busy,
								"data-act": "approve-all",
								...(armedApprove ? { "data-armed": "true" } : {}),
							},
							approveLabel(t("Approve"), armedApprove),
						),
						h(
							"button",
							{
								type: "button",
								class: `surface-session-discard surface-discard-btn${armedDiscard ? " is-confirming" : ""}`,
								"aria-label": approveName(t("Discard"), armedDiscard),
								disabled: busy,
								"data-act": "discard-session-armed",
								...(armedDiscard ? { "data-armed": "true" } : {}),
							},
							approveLabel(t("Discard"), armedDiscard),
						),
					),
				);
			}
		}
		return parts;
	}

	#layerReview(session: SurfaceSession): HTMLElement[] {
		const store = this.#store;
		const proposals = layerProposals(store.workspace(session.surfaceId)).filter((proposal) =>
			proposal.versions.some((version) => version.session.id === session.id),
		);
		const focus = proposals.length ? store.state.drawer?.changeId : undefined;
		const active = session.changes.filter(
			(change) => (!focus || change.id === focus) && isOpenChange(change) && !this.#isApplying(change),
		);
		const mutable = this.#canWrite() && !isLayerUpdating(session);
		const armed = this.#armedApprove === `discard-session:${session.id}`;
		const parts: HTMLElement[] = [];
		if (active.length > 0) {
			this.#detailItems.prepend(
				h(
					"div",
					{ class: "surface-drawer-changes" },
					...active.map((change) => {
						const paths = formatConflictPaths(change.conflictPaths ?? []);
						return h(
							"div",
							{ class: "surface-drawer-change" },
							h(
								"div",
								{ class: "surface-drawer-change-acts" },
								h("b", { class: "surface-drawer-change-title" }, change.title),
								mutable
									? h(
											"button",
											{
												type: "button",
												class: "surface-change-btn",
												"data-act": "quote-change",
												"data-session": session.id,
												"data-change": change.id,
												"data-change-title": change.title,
												"aria-label": t("Modify {title}", { title: change.title }),
											},
											t("Modify"),
										)
									: null,
							),
							change.status === "conflicted"
								? h(
										"span",
										{ class: "surface-tag is-conflicted" },
										paths ? t("Needs a fix in {paths}", { paths }) : t("Needs a fix"),
									)
								: null,
							change.summary ? h("span", { class: "surface-site-note" }, change.summary) : null,
							change.kind === "git_range" && change.affectedPaths.length
								? h(
										"ul",
										{ class: "surface-site-files", "aria-label": t("Changed files") },
										...change.affectedPaths.map((path) => h("li", null, path)),
									)
								: null,
						);
					}),
				),
			);
		}
		if (proposals.length) {
			for (const proposal of proposals)
				parts.push(
					h(
						"button",
						{
							type: "button",
							class: "surface-drawer-deliverable",
							"data-act": "review-versions",
							"data-proposal": proposal.id,
						},
						icon("back"),
						t("Review versions of {title}", { title: proposal.title }),
					),
				);
		} else if (active.length && mutable) {
			this.#detailItems.append(
				h(
					"button",
					{
						type: "button",
						class: `surface-session-discard surface-discard-btn${armed ? " is-confirming" : ""}`,
						"aria-label": approveName(t("Discard"), armed),
						"data-act": "discard-session-armed",
						disabled: Boolean(store.state.busy[`discard-session:${session.id}`]),
						...(armed ? { "data-armed": "true" } : {}),
					},
					approveLabel(t("Discard"), armed),
				),
			);
		}
		return parts;
	}

	#setTail(parts: readonly HTMLElement[]): void {
		const atEnd = this.#scroll.scrollHeight - this.#scroll.scrollTop - this.#scroll.clientHeight < 24;
		this.#tail.replaceChildren(...parts);
		this.#tail.hidden = parts.length === 0;
		if (atEnd) this.#scroll.scrollTop = this.#scroll.scrollHeight;
	}

	// WHY: Reconcile thread turns in place by message id so streaming updates never tear down or re-parse unchanged turns.
	#reconcileThread(
		session: SurfaceSession,
		notes: readonly SurfaceNote[],
		surface?: SurfaceSummary,
		look?: SurfaceLook,
	): void {
		if (this.#bodyMode !== "thread") {
			this.#bodyMode = "thread";
			this.#threadNodes.clear();
		}
		const store = this.#store;
		store.ensureSessionImages(session);
		const sent = store.state.sessionImages[session.id]?.messages ?? [];
		const keepImages = new Set<string>();
		const specs: KeyedNodeSpec[] = [];
		const written = new Map<string, SessionDeliverable[]>();
		for (const entry of this.#sessionDeliverables(session, surface).open)
			written.set(entry.change.id, [...(written.get(entry.change.id) ?? []), entry]);
		const writtenAt = lastStagedNotes(session);
		const waiting = waitsOnUsage(session) ? session.waitingOnUsage?.userId : undefined;
		const waitingMessage =
			waiting &&
			session.messages
				.filter((message) => message.authorKind === "member" && message.authorUserId === waiting)
				.at(-1)?.id;
		if (session.messages.length > 0) {
			for (const message of session.messages) {
				if (isStagedNote(message)) {
					if (store.state.layered[session.surfaceId]) continue;
					const items = written.get(message.changeId ?? "");
					if (items && writtenAt.get(message.changeId ?? "") === message.id)
						specs.push({
							id: `written:${session.id}:${message.changeId}`,
							key: JSON.stringify(
								items.map(({ change, item }) => [
									item.path,
									item.slug,
									item.kind,
									item.title,
									item.readingTime ?? "",
									this.#isDeliverableOpen(look, change.id, item.slug),
								]),
							),
							build: () => this.#deliverableButtons(look, items),
						});
					continue;
				}
				const attached =
					message.authorKind === "member" ? sent.find((item) => item.messageId === message.id) : undefined;
				let imgKey = "";
				let images: HTMLElement | undefined;
				if (attached?.images.length) {
					const key = `${session.id}:${attached.clientInputId}`;
					keepImages.add(key);
					imgKey = `${key}:${attached.images.length}`;
					images = this.#media.sentView(key, session.id, attached, (sid, cid, img, sig) =>
						this.#store.readSessionImage(sid, cid, img, sig),
					).el;
				}
				const author = this.#person(message.authorUserId);
				const to =
					message.authorKind === "note"
						? (message.noteTo ?? []).flatMap((userId) => this.#person(userId) ?? [])
						: undefined;
				const id = `msg:${session.id}:${message.id}`;
				const contentKey = JSON.stringify([
					message.authorKind,
					message.authorLabel ?? "",
					message.text,
					message.createdAt,
					message.changeId ?? "",
					author?.userId ?? "",
					author?.name ?? "",
					imgKey,
					message.id === waitingMessage,
					to?.map((who) => `${who.userId}:${who.name}`) ?? null,
				]);
				specs.push({
					id,
					key: contentKey,
					build: () => {
						const row = messageRow(message, author, images, to);
						row.classList.toggle("is-waiting", message.id === waitingMessage);
						return row;
					},
				});
			}
		} else if (session.prompt) {
			const creator = this.#person(session.createdByUserId);
			specs.push({
				id: `prompt:${session.id}`,
				key: JSON.stringify([session.prompt, creator?.userId ?? "", creator?.name ?? ""]),
				build: () => memberBubble(session.prompt, "", undefined, creator),
			});
		}
		const sending = new Set<File>();
		for (const note of notes) {
			for (const file of note.files ?? []) sending.add(file);
			const to = note.to?.flatMap((userId) => this.#person(userId) ?? []);
			const fileKey = (note.files ?? []).map((file) => `${file.name}:${file.size}:${file.lastModified}`);
			specs.push({
				id: `note:${note.id}`,
				key: JSON.stringify([note.text, to?.map((who) => `${who.userId}:${who.name}`) ?? null, fileKey]),
				build: () =>
					memberBubble(note.text, "is-pending", undefined, undefined, this.#media.localImages(note.files), to),
			});
		}
		this.#media.prune(keepImages, sending);
		this.#threadNodes.reconcile(this.#body, specs);
	}

	#syncUsage(session: SurfaceSession | undefined): void {
		const card = session && usageWaitCard(this.#store, session);
		this.#usage.replaceChildren(...(card ? [card] : []));
		this.#usage.hidden = !card;
	}

	#person(userId: string | null | undefined): SurfaceTeammate | undefined {
		const name = this.#store.memberName(userId);
		return userId && name ? { userId, name } : undefined;
	}

	#click(event: MouseEvent): void {
		if (event.detail <= 1) this.#openedByPress = false;
		const hit = event.target as Element;
		const target = hit.closest<HTMLElement>("[data-act]");
		if (!target) return;
		const link = hit.closest("a");
		if (link && link !== target && target.contains(link)) return;
		if (this.#openedByPress && event.detail > 1) return;
		const store = this.#store;
		const drawer = store.state.drawer;
		const surfaceId = drawer?.surfaceId ?? this.#surfaceId;
		if (!surfaceId) return;
		const { act, change, changeTitle, answer, session, exploration, report, optionGroup } = target.dataset;
		const sessionId = session ?? drawer?.sessionId;
		const layered = store.state.layered[surfaceId];
		if (
			layered &&
			!this.#canWrite() &&
			act &&
			["quote-change", "discard-session-armed", "retry-session", "answer"].includes(act)
		)
			return;
		switch (act) {
			case "review-versions":
				if (target.dataset.proposal) store.openLayerProposal(surfaceId, target.dataset.proposal);
				return;
			case "close":
			case "close-panel":
				if (layered) store.closeDrawer();
				else store.closePanel(surfaceId);
				return;
			case "back-overview":
				store.returnToOverview(surfaceId);
				return;
			case "outputs":
				this.#outputsMenu(target, event);
				return;
			case "open-report":
				store.openReport(surfaceId, report);
				return;
			case "open-deliverable":
				if (change && report) void store.openChangeDeliverable(surfaceId, change, report, target.dataset.path);
				return;
			case "focus-session":
				if (session) {
					this.#openedByPress = true;
					store.openDrawer(surfaceId, session);
				}
				return;
			case "focus-exploration":
				if (exploration) {
					this.#openedByPress = true;
					store.openExplorationDrawer(surfaceId, exploration);
				}
				return;
			case "pick-variant":
				if (exploration && session) void store.pickVariant(surfaceId, exploration, session);
				return;
			case "choose-variant": {
				const workspace = store.workspace(surfaceId);
				const set = workspace?.explorations.find((item) => item.id === exploration);
				if (set && session) void store.chooseVariant(set, session);
				return;
			}
			case "compare-exploration":
				if (exploration) {
					if (store.state.mode === "compare" && store.state.compareTargetId === exploration) {
						store.setMode("preview");
					} else {
						store.compareExploration(exploration);
					}
				}
				return;
			case "instead-of":
				if (exploration) store.askInstead(surfaceId, exploration);
				return;
			case "discard-exploration": {
				const workspace = store.workspace(surfaceId);
				const set = workspace?.explorations.find((item) => item.id === exploration);
				if (!set || (this.#ownPage && !this.#confirmOrArm(`discard-exploration:${set.id}`))) return;
				void store.discardExploration(set);
				return;
			}
			case "pick-option":
				if (sessionId && optionGroup && change) void store.pickOption(surfaceId, sessionId, optionGroup, change);
				return;
			case "choose-option":
				if (sessionId && change) void store.chooseOption(sessionId, change);
				return;
			case "discard-option-group-armed":
				if (sessionId && optionGroup && this.#confirmOrArm(`discard-group:${sessionId}:${optionGroup}`)) {
					void store.discardOptionGroup(sessionId, optionGroup);
				}
				return;
			case "approve":
				if (sessionId && change && this.#confirmOrArm(`approve:${sessionId}:${change}`))
					void store.approveChange(sessionId, change);
				return;
			case "approve-all":
				if (sessionId && this.#confirmOrArm(`approve-all:${sessionId}`)) void store.approveAll(sessionId);
				return;
			case "open-publish": {
				const targetSurface = store.state.surfaces.find((item) => item.id === surfaceId);
				if (targetSurface) openPublishSheet(store, targetSurface);
				return;
			}
			case "retry-session":
				if (sessionId && layered && drawer?.changeId)
					void store.reply(sessionId, t("Retry and complete the requested changes."), [], drawer.changeId);
				else if (sessionId) void store.retrySession(sessionId);
				return;
			case "quote-change": {
				if (sessionId && changeTitle) {
					this.#setQuotedChange({ sessionId, changeId: change || undefined, title: changeTitle });
					this.#input.focus({ preventScroll: true });
				}
				return;
			}
			case "clear-change-quote":
				this.#setQuotedChange(undefined);
				this.#input.focus({ preventScroll: true });
				return;
			case "discard-session-armed":
				if (sessionId && this.#confirmOrArm(`discard-session:${sessionId}`)) void store.discardSession(sessionId);
				return;
			case "discard":
				if (sessionId) void store.discardSession(sessionId);
				return;
			case "answer":
				if (sessionId && answer) void store.reply(sessionId, answer, [], layered ? drawer?.changeId : undefined);
				return;
		}
	}
}
