import type { EmailDraftAction, EmailDraftContent, EmailDraftState } from "../../cloud/email-drafts.ts";
import { type InteractionOutcome, questionInput, questionOptions, typedNote } from "../../cloud/interactions.ts";
import {
	decisionTitle,
	type OpenApproval,
	type OpenCard,
	type OpenDecision,
	type OpenDraft,
} from "../../cloud/open-decisions.ts";
import type { ActionReviewAnswer } from "../../cloud/review-rules.ts";
import type { TranscriptProjection } from "../../cloud/transcript.ts";
import type { JsonValue } from "../../cloud/types.ts";
import { type ActionReviewDraft, authorizationRequestId, renderActionReviewCard } from "../../ui/authorization-card.ts";
import { agentFigure } from "../../ui/avatar.ts";
import { h, personAvatar, replace } from "../../ui/dom.ts";
import { renderInteractionCard } from "../../ui/interaction-card.ts";
import type { MailAddressCalls } from "../../ui/mail-address.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { ChangeApproval } from "../missions-store.ts";
import type { OpenQuestions } from "../open-questions.ts";
import type { QuestionDockHost } from "./question-dock.ts";

const NARROW_BELOW = 620;
const FIGURE_BESIDE = 132;
const FIGURE_ABOVE = 58;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_SENT_DECIDED = 50;
export const UNDO_MS = 5_000;
export const SETTLE_MS = 600;

type DockDecision = OpenDecision | ChangeApproval;

interface ProjectionIndex {
	readonly failed: ReadonlySet<string>;
	readonly settledApprovals: ReadonlySet<string>;
	readonly settledInteractions: ReadonlySet<string>;
}

const PROJECTION_INDEX = new WeakMap<TranscriptProjection, ProjectionIndex>();

function projectionIndex(projection: TranscriptProjection | undefined): ProjectionIndex | undefined {
	if (!projection) return undefined;
	let indexed = PROJECTION_INDEX.get(projection);
	if (!indexed) {
		const failed = new Set<string>();
		const settledApprovals = new Set<string>();
		const settledInteractions = new Set<string>();
		for (const item of projection.items) {
			if (item.kind === "authorization_decision") {
				const requestId = authorizationRequestId(item.body);
				if (requestId) settledApprovals.add(requestId.toLowerCase());
			} else if (item.kind === "interaction") {
				const id = item.id.toLowerCase();
				if (item.answerFailed === true) failed.add(id);
				else if (Boolean(item.answer) && !item.answer?.pending) settledInteractions.add(id);
			} else if (item.kind === "authorization_request" && item.answerFailed === true) {
				failed.add(item.id.toLowerCase());
			}
		}
		indexed = { failed, settledApprovals, settledInteractions };
		PROJECTION_INDEX.set(projection, indexed);
	}
	return indexed;
}

function expiry(decision: OpenDecision): number {
	const at =
		decision.kind !== "approval" && decision.request.expiresAt ? Date.parse(decision.request.expiresAt) : Number.NaN;
	return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
}

export function decisionOrder(a: OpenDecision, b: OpenDecision): number {
	if (Boolean(a.othersAnswer) !== Boolean(b.othersAnswer)) return a.othersAnswer ? 1 : -1;
	if (expiry(a) !== expiry(b)) return expiry(a) < expiry(b) ? -1 : 1;
	if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
	return a.interactionId.localeCompare(b.interactionId);
}

interface DecidedState {
	readonly at: number;
	state: "held" | "sending" | "sent";
}

interface DecidedCard extends DecidedState {
	readonly decision: OpenCard;
	readonly outcome: InteractionOutcome;
	readonly value: Record<string, JsonValue>;
	readonly pickOf?: string;
}

interface DecidedApproval extends DecidedState {
	readonly decision: OpenApproval;
	readonly answer: ActionReviewAnswer;
	readonly ruleText?: string;
	readonly filesShown?: readonly string[];
}

interface DecidedDraft extends DecidedState {
	readonly decision: OpenDraft;
	readonly action: "send" | "discard";
	readonly content: EmailDraftContent;
}

export type Decided = DecidedCard | DecidedApproval | DecidedDraft;

interface HeldTimer {
	readonly timer: ReturnType<typeof setTimeout>;
	readonly owner: DecisionDock;
}

interface Shared {
	readonly decided: Decided[];
	readonly holds: Map<string, HeldTimer>;
	readonly errors: Map<string, string>;
	readonly typed: Map<string, string>;
	readonly docks: Set<() => void>;
}

const SHARED = new WeakMap<OpenQuestions, Shared>();

function decidedWords(entry: Decided): { word: string; said: string } {
	if (entry.decision.kind === "draft") {
		const { action, content } = entry as DecidedDraft;
		return { word: action === "send" ? t("Email sent") : t("Discarded"), said: content.subject };
	}
	if (entry.decision.kind === "approval") {
		const { answer, ruleText } = entry as DecidedApproval;
		return {
			word: answer === "deny" ? t("Denied") : answer === "always_allow" ? t("Always allowed") : t("Allowed once"),
			said: answer === "always_allow" && ruleText ? ruleText : "",
		};
	}
	const { outcome, value } = entry as DecidedCard;
	if (outcome !== "answered") return { word: t("Skipped"), said: "" };
	const note = typedNote(entry.decision.request, { outcome, answer: value });
	if (note !== undefined) return { word: t("Your note"), said: `“${note}”` };
	const labels = new Map(questionOptions(entry.decision.request).map((option) => [option.value, option.label]));
	const values = Array.isArray(value.values)
		? value.values.filter((picked): picked is string => typeof picked === "string")
		: [];
	const { pickOf } = entry as DecidedCard;
	return {
		word: pickOf ? t("{name}'s pick", { name: pickOf }) : t("Decided"),
		said: values.map((picked) => labels.get(picked) ?? picked).join(", "),
	};
}

function draftOutcome({ action, content }: DecidedDraft): string {
	return action === "send" ? `${t("To")} ${[...content.to, ...content.cc].join(", ")}` : t("Nothing was sent");
}

export class DecisionDock {
	readonly el: HTMLElement;
	readonly #host: QuestionDockHost;
	readonly #lifetime = new AbortController();
	readonly #decided: Decided[];
	readonly #holds: Map<string, HeldTimer>;
	readonly #errors: Map<string, string>;
	readonly #typed: Map<string, string>;
	readonly #docks: Set<() => void>;
	readonly #redraw = () => this.#draw();
	readonly #listeners = new Set<() => void>();
	readonly #stage = h("div", { class: "decision-stage" });
	readonly #tabs = h("div", { class: "decision-tabs", role: "tablist" });
	readonly #stopWatch: () => void;
	readonly #deferred = new Map<string, string>();
	readonly #sizes: ResizeObserver | undefined;
	#current: string | undefined;
	#watched: { sessionId: string; stop: () => void } | undefined;
	readonly #decidedThreads = new Map<string, () => void>();
	readonly #ruleDrafts = new Map<string, ActionReviewDraft>();
	#stageKey = "";
	#votesKey = "";
	#shown: string | undefined;
	#shownOthers = false;
	#shownVoting = false;
	#chose = false;
	#pickPainted = "";
	#shownNone = false;
	#staged: string | undefined;
	#byMember = false;
	#settlesAt = 0;
	readonly #voteCalls = new Map<string, number>();
	#tabsKey = "";
	#waiting = "";
	#waitingSet: ReadonlySet<string> = new Set();
	#decidedKey = "";
	#told = "";
	#narrow = false;
	#expires: ReturnType<typeof setTimeout> | undefined;
	#cut: { disconnect: () => void } | undefined;
	#stageAbort: AbortController | undefined;

	constructor(host: QuestionDockHost) {
		this.#host = host;
		let shared = SHARED.get(host.questions);
		if (!shared) {
			shared = { decided: [], holds: new Map(), errors: new Map(), typed: new Map(), docks: new Set() };
			SHARED.set(host.questions, shared);
		}
		this.#decided = shared.decided;
		this.#holds = shared.holds;
		this.#errors = shared.errors;
		this.#typed = shared.typed;
		this.#docks = shared.docks;
		this.#docks.add(this.#redraw);
		this.el = h("aside", { class: "decision-dock", "aria-label": t("Decisions for you"), hidden: true });
		this.#tabs.setAttribute("aria-label", t("Decisions for you"));
		this.#tabs.addEventListener("keydown", (event) => this.#step(event));
		this.#stage.addEventListener(
			"click",
			(event) => {
				if (Date.now() >= this.#settlesAt) return;
				event.stopPropagation();
				event.preventDefault();
			},
			true,
		);
		this.el.append(this.#stage, this.#tabs);
		const unsubscribe = host.questions.store.subscribe(() => this.#draw());
		this.#stopWatch = host.questions.watch();
		this.#lifetime.signal.addEventListener("abort", unsubscribe, { once: true });
		if (host.missions) {
			const stopMissions = host.missions.watch(() => this.#draw());
			this.#lifetime.signal.addEventListener("abort", stopMissions, { once: true });
		}
		if (typeof window !== "undefined") {
			const signal = this.#lifetime.signal;
			window.addEventListener("pagehide", () => this.#sendHeld(true), { signal });
			document.addEventListener(
				"visibilitychange",
				() => {
					if (document.visibilityState === "hidden") this.#sendHeld(true);
				},
				{ signal },
			);
			window.addEventListener(
				"beforeunload",
				(event) => {
					if (!this.#hasOwnHeld()) return;
					event.preventDefault();
					this.#sendHeld(true);
				},
				{ signal },
			);
		}
		if (typeof ResizeObserver === "function") {
			this.#sizes = new ResizeObserver(() => {
				const narrow = this.el.clientWidth > 0 && this.el.clientWidth < NARROW_BELOW;
				if (narrow === this.#narrow) return;
				this.#narrow = narrow;
				this.#draw();
			});
			this.#sizes.observe(this.el);
		}
		this.#draw();
	}

	shows(interactionId: string): boolean {
		return this.#waitingSet.has(interactionId.toLowerCase());
	}

	get waiting(): string {
		return this.#waiting;
	}

	get decided(): readonly Decided[] {
		return this.#decided;
	}

	get decidedKey(): string {
		return this.#decidedKey;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	undo(interactionId: string): void {
		const target = interactionId.toLowerCase();
		const index = this.#decided.findIndex(
			(entry) => entry.decision.interactionId.toLowerCase() === target && entry.state === "held",
		);
		if (index < 0) return;
		const id = this.#decided[index]!.decision.interactionId;
		const held = this.#holds.get(target);
		if (held) {
			clearTimeout(held.timer);
			this.#holds.delete(target);
		}
		this.#decided.splice(index, 1);
		this.#host.questions.release(id);
		this.#current = id;
		this.#byMember = true;
		this.#everyDock();
	}

	renderDecided(entry: Decided): HTMLElement {
		const { decision } = entry;
		const agent = this.#host.agent(decision.staffAgentId);
		const name = agent?.displayName ?? t("The agent");
		const title = decisionTitle(decision);
		const { word, said } = decidedWords(entry);
		const by =
			decision.kind === "draft"
				? draftOutcome(entry as DecidedDraft)
				: entry.state === "held"
					? t("Goes to {name} in a moment", { name })
					: entry.state === "sending"
						? t("Sending to {name}…", { name })
						: t("Sent to {name}", { name });
		const ring = h("span", { class: "decided-ring", "aria-hidden": "true" });
		ring.style.animationDuration = `${UNDO_MS}ms`;
		ring.style.animationDelay = `${Math.min(0, entry.at - Date.now())}ms`;
		return h(
			"section",
			{
				class: `decided is-${entry.state}`,
				dataset: { decided: decision.interactionId },
				"aria-label": `${word}: ${title}`,
			},
			h("div", { class: "decided-rule" }, h("span", null, word)),
			h(
				"p",
				{ class: "decided-ask" },
				h("span", { class: "decided-figure" }, agentFigure(agent, name, { size: 22, still: true })),
				h("span", null, title),
			),
			said ? h("p", { class: "decided-answer" }, said) : null,
			h(
				"p",
				{ class: "decided-by" },
				h("span", { "aria-live": "polite" }, by),
				entry.state === "held"
					? h(
							"button",
							{ type: "button", class: "decided-undo", onclick: () => this.undo(decision.interactionId) },
							ring,
							t("Undo"),
						)
					: null,
			),
		);
	}

	dispose(): void {
		this.#sendHeld(this.#docks.size > 1);
		this.#lifetime.abort();
		this.#stageAbort?.abort();
		this.#stageAbort = undefined;
		this.#stopWatch();
		this.#sizes?.disconnect();
		this.#cut?.disconnect();
		this.#watched?.stop();
		this.#watched = undefined;
		if (this.#expires !== undefined) clearTimeout(this.#expires);
		this.#docks.delete(this.#redraw);
		for (const stop of this.#decidedThreads.values()) stop();
		this.#decidedThreads.clear();
		this.#listeners.clear();
		this.el.remove();
	}

	#hasOwnHeld(): boolean {
		for (const entry of this.#decided) {
			if (entry.state !== "held") continue;
			const held = this.#holds.get(entry.decision.interactionId.toLowerCase());
			if (!held || held.owner === this) return true;
		}
		return false;
	}

	#settledInThread(entry: Decided): boolean {
		if (entry.state !== "sent") return false;
		const id = entry.decision.interactionId.toLowerCase();
		const thread = this.#host.questions.conversationState(entry.decision.sessionId);
		if (!thread) return false;
		if (thread.interactionAnswers?.[id]) return false;
		const indexed = projectionIndex(thread.projection);
		if (!indexed) return false;
		return entry.decision.kind === "approval"
			? indexed.settledApprovals.has(id)
			: indexed.settledInteractions.has(id);
	}

	#dropUndelivered(): boolean {
		const filtered = this.#decided.filter((entry) => {
			if (entry.state !== "sent") return true;
			const id = entry.decision.interactionId.toLowerCase();
			const thread = this.#host.questions.conversationState(entry.decision.sessionId);
			if (!thread) return true;
			if (thread.interactionAnswers?.[id]) return true;
			return !projectionIndex(thread.projection)?.failed.has(id);
		});
		// WHY: Bound retained "sent" entries across long sessions so SHARED.decided cannot grow without limit.
		let sentCount = 0;
		for (const entry of filtered) if (entry.state === "sent") sentCount++;
		let dropSent = Math.max(0, sentCount - MAX_SENT_DECIDED);
		const kept =
			dropSent > 0
				? filtered.filter((entry) => {
						if (entry.state === "sent" && dropSent > 0) {
							dropSent--;
							return false;
						}
						return true;
					})
				: filtered;
		if (kept.length === this.#decided.length) return false;
		this.#decided.splice(0, this.#decided.length, ...kept);
		return true;
	}

	#watchDecided(): void {
		// WHY: Release thread store subscriptions once every sent decision for that thread is confirmed settled.
		const sessions = new Set(
			this.#decided.filter((entry) => !this.#settledInThread(entry)).map((entry) => entry.decision.sessionId),
		);
		for (const [sessionId, stop] of this.#decidedThreads) {
			if (sessions.has(sessionId)) continue;
			stop();
			this.#decidedThreads.delete(sessionId);
		}
		for (const sessionId of sessions)
			if (!this.#decidedThreads.has(sessionId))
				this.#decidedThreads.set(sessionId, this.#host.conversation(sessionId).subscribe(this.#redraw));
	}

	#syncKeys(cards: readonly OpenDecision[]): void {
		const waitingIds = new Set<string>();
		const ordered: string[] = [];
		for (const card of cards) {
			const id = card.interactionId.toLowerCase();
			waitingIds.add(id);
			ordered.push(id);
		}
		for (const entry of this.#decided) {
			const id = entry.decision.interactionId.toLowerCase();
			waitingIds.add(id);
			ordered.push(id);
		}
		this.#waitingSet = waitingIds;
		this.#waiting = ordered.join(" ");
		this.#decidedKey = this.#decided.map((entry) => `${entry.decision.interactionId}:${entry.state}`).join(" ");
	}

	#everyDock(): void {
		for (const redraw of [...this.#docks]) redraw();
	}

	#onItsWay(interactionId: string): boolean {
		const target = interactionId.toLowerCase();
		return this.#decided.some(
			(entry) => entry.decision.interactionId.toLowerCase() === target && entry.state !== "sent",
		);
	}

	#cards(): DockDecision[] {
		const now = Date.now();
		const { questions, missions } = this.#host;
		const cards = [
			...questions.store
				.get()
				.decisions.filter(
					(decision) =>
						!(decision.kind === "draft" && decision.othersAnswer) &&
						(expiry(decision) > now || (decision.kind === "draft" && questions.draftUnsettled(decision))) &&
						!this.#onItsWay(decision.interactionId) &&
						!this.#host.questions.conversationState(decision.sessionId)?.interactionAnswers?.[
							decision.interactionId.toLowerCase()
						],
				),
			...questions.unsettledDrafts(),
		].sort(decisionOrder);
		if (!missions) return cards;
		return [
			...cards,
			...missions.approvals.filter((item) => this.#deferred.get(item.interactionId) !== item.revision),
		];
	}

	#untilNextExpiry(cards: OpenDecision[]): void {
		if (this.#expires !== undefined) clearTimeout(this.#expires);
		this.#expires = undefined;
		const now = Date.now();
		const next = Math.min(...cards.map(expiry).filter((at) => at > now));
		if (!Number.isFinite(next)) return;
		this.#expires = setTimeout(
			() => {
				this.#expires = undefined;
				this.#draw();
			},
			Math.min(next - now + 1, MAX_TIMER_MS),
		);
	}

	#draw(): void {
		if (this.#lifetime.signal.aborted) return;
		this.#dropUndelivered();
		const cards = this.#cards();
		const threadCards = cards.filter((card) => card.kind !== "changes");
		this.#untilNextExpiry(threadCards);
		const current =
			cards.find((card) => card.interactionId === this.#current) ??
			(this.#shownOthers ? cards.find((card) => card.othersAnswer) : undefined) ??
			cards[0];
		if (
			current &&
			(current.interactionId !== this.#shown
				? this.#shown !== undefined || this.#shownNone
				: this.#shownVoting !== (current.othersAnswer === true || this.#picksOwn(current)))
		)
			this.#settlesAt = this.#byMember ? 0 : Date.now() + SETTLE_MS;
		this.#shownNone = !current && this.#host.questions.store.get().read;
		this.#chose = this.#byMember;
		this.#byMember = false;
		this.#shown = current?.interactionId;
		this.#shownOthers = current?.othersAnswer === true;
		this.#shownVoting = current !== undefined && (current.othersAnswer === true || this.#picksOwn(current));
		this.#current = current?.interactionId;
		this.#watch(current?.sessionId);
		this.#syncKeys(threadCards);
		this.#watchDecided();
		this.el.hidden = !current;
		this.el.classList.toggle("is-narrow", this.#narrow);
		if (current) {
			if (current.kind === "changes") this.#drawChanges(current);
			else {
				this.#drawStage(current);
				this.#paintVotes(current);
			}
			this.#drawTabs(cards, current);
		} else {
			this.#stageKey = "";
			this.#tabsKey = "";
			this.#stageAbort?.abort();
			this.#stageAbort = undefined;
			this.#cut?.disconnect();
			this.#cut = undefined;
			replace(this.#stage);
			replace(this.#tabs);
		}
		const told = `${this.#waiting}|${this.#decidedKey}`;
		if (told === this.#told) return;
		this.#told = told;
		for (const listener of this.#listeners) listener();
	}

	#figure(current: DockDecision): HTMLElement {
		const agent = this.#host.agent(current.staffAgentId ?? this.#host.cofounderId ?? "");
		const name = agent?.displayName ?? t("The agent");
		return h(
			"div",
			{ class: "decision-figure" },
			agentFigure(agent, name, {
				size: this.#narrow ? FIGURE_ABOVE : FIGURE_BESIDE,
				activity: "Waiting",
				ask: current.kind === "question" ? "question" : "bang",
			}),
		);
	}

	#drawChanges(current: ChangeApproval): void {
		const key = JSON.stringify([current, this.#narrow, presentationLocale()]);
		if (key === this.#stageKey) return;
		this.#stageKey = key;
		this.#stageAbort?.abort();
		this.#stageAbort = new AbortController();
		const { signal } = this.#stageAbort;
		const actions = h("div", { class: "decision-actions" });
		const later = h(
			"button",
			{
				type: "button",
				class: "btn",
				onclick: () => {
					if (signal.aborted) return;
					this.#deferred.set(current.interactionId, current.revision);
					this.#draw();
				},
			},
			t("Not now"),
		);
		const review = () => {
			if (signal.aborted || current.busy) return;
			const links = current.changes.map(({ label, slug, sessionId }) =>
				h(
					"button",
					{
						type: "button",
						class: "btn btn-small",
						"aria-label": t("Review {surface}", { surface: label }),
						onclick: () => !signal.aborted && this.#host.openSurface?.(slug, sessionId),
					},
					label,
				),
			);
			const approve = h(
				"button",
				{
					type: "button",
					class: "btn btn-primary",
					onclick: (event: MouseEvent) => {
						if (!signal.aborted && event.detail < 2) current.approve();
					},
				},
				current.publishNotice ? t("Approve and publish") : t("Approve changes"),
			);
			this.#settlesAt = Date.now() + SETTLE_MS;
			actions.before(h("div", { class: "interaction-options" }, ...links));
			replace(actions, later, approve);
			links[0]?.focus({ preventScroll: true });
		};
		const card = h(
			"section",
			{ class: "auth-card action-review-card" },
			h("h3", { class: "review-headline" }, current.title),
			current.publishNotice ? h("p", null, current.publishNotice) : null,
			current.error ? h("p", { class: "review-failed", role: "alert" }, current.error) : null,
			actions,
		);
		actions.append(
			later,
			h(
				"button",
				{ type: "button", class: "btn btn-primary", disabled: current.busy, onclick: review },
				t("Review changes"),
			),
		);
		this.#markCut(card);
		replace(this.#stage, h("div", { class: "decision-card" }, card), this.#figure(current));
	}

	#drawStage(current: OpenDecision): void {
		const error = this.#errors.get(current.interactionId);
		const others = current.othersAnswer === true;
		const mayVote = this.#host.questions.mayVote();
		const ownPick = this.#picksOwn(current);
		const address = current.kind === "question" && !others && questionInput(current.request) === "mail_address";
		const canChooseMail = address ? this.#host.questions.canChooseMailAddress() : null;
		const key = JSON.stringify([
			current.interactionId,
			error,
			this.#narrow,
			presentationLocale(),
			others,
			mayVote,
			ownPick,
			canChooseMail,
		]);
		if (key === this.#stageKey) return;
		this.#stageKey = key;
		this.#votesKey = "";
		this.#stageAbort?.abort();
		const stageAbort = new AbortController();
		this.#stageAbort = stageAbort;
		const agent = this.#host.agent(current.staffAgentId);
		const name = agent?.displayName ?? t("The agent");
		const id = current.interactionId;
		const card =
			current.kind === "draft"
				? this.#draftCard(current, name)
				: current.kind === "approval"
					? renderActionReviewCard(current.review, undefined, {
							memberName: (userId) => this.#host.memberName(userId),
							draft: this.#ruleDrafts.get(current.interactionId),
							onDraft: (draft) => this.#ruleDrafts.set(current.interactionId, draft),
							...(others
								? {}
								: {
										answer: (answer: ActionReviewAnswer, ruleText?: string, filesShown?: readonly string[]) =>
											this.#hold({
												decision: current,
												answer,
												...(ruleText === undefined ? {} : { ruleText }),
												...(filesShown === undefined ? {} : { filesShown }),
												at: Date.now(),
												state: "held",
											}),
									}),
						})
					: renderInteractionCard(
							{
								id: current.interactionId,
								actorUserId: current.actorUserId,
								request: current.request,
								createdAt: current.createdAt,
							},
							{
								agentName: name,
								memberName: (userId) => this.#host.memberName(userId),
								canAnswer: !others && !ownPick,
								inThread: true,
								viewerId: this.#host.questions.viewerId,
								signal: stageAbort.signal,
								...(current.kind === "question" && current.round ? { round: current.round } : {}),
								...(others || ownPick
									? {
											vote: {
												answerer: this.#host.memberName(current.actorUserId),
												...(ownPick ? { own: true as const } : {}),
												...(mayVote ? { pick: (value: string) => this.#pick(id, value) } : {}),
											},
										}
									: {}),
								...(this.#host.image ? { image: this.#host.image } : {}),
								...(this.#host.app ? { app: this.#host.app } : {}),
								...(address ? { mailAddress: this.#mailAddress(current, stageAbort.signal) } : {}),
								typed: this.#typed.get(id),
								onTyped: (text) => this.#typed.set(id, text),
								answer: async (outcome, value) =>
									this.#hold({ decision: current, outcome, value, at: Date.now(), state: "held" }),
							},
						);
		this.#markCut(card);
		const mine = (current.votes ?? []).find((vote) => vote.userId === this.#host.questions.viewerId);
		const typed = this.#staged === id ? this.#stage.querySelector<HTMLInputElement>(".decision-note") : null;
		const typing = typed !== null && typed === document.activeElement;
		this.#staged = id;
		const note =
			others && mayVote
				? (h("input", {
						type: "text",
						class: "decision-note",
						maxlength: 500,
						value: typed?.value ?? mine?.note ?? "",
						placeholder: t("Add a note…"),
						"aria-label": t("Your note on this decision"),
						onkeydown: (event: KeyboardEvent) => {
							if (event.key !== "Enter") return;
							event.preventDefault();
							this.#say(id, (event.currentTarget as HTMLInputElement).value);
						},
					}) as HTMLInputElement)
				: null;
		replace(
			this.#stage,
			h(
				"div",
				{ class: "decision-card" },
				card,
				h(
					"div",
					{ class: "decision-votes" },
					h("ul", { class: "vote-notes" }),
					note,
					h("div", { class: "decision-pick" }),
				),
				error ? h("p", { class: "decision-error", role: "alert" }, error) : null,
			),
			this.#figure(current),
		);
		if (typing) note?.focus({ preventScroll: true });
	}

	#listed(id: string): OpenDecision | undefined {
		return this.#host.questions.store.get().decisions.find((decision) => decision.interactionId === id);
	}

	#mine(decision: OpenDecision) {
		return (decision.votes ?? []).find((vote) => vote.userId === this.#host.questions.viewerId);
	}

	#pick(id: string, value: string): void {
		const decision = this.#listed(id);
		if (!decision) return;
		const mine = this.#mine(decision);
		this.#vote(decision, mine?.choice === value ? undefined : value, mine?.note);
	}

	#say(id: string, words: string): void {
		const decision = this.#listed(id);
		if (decision) this.#vote(decision, this.#mine(decision)?.choice, words.trim() || undefined);
	}

	#vote(decision: OpenDecision, choice: string | undefined, note: string | undefined): void {
		const id = decision.interactionId;
		const call = (this.#voteCalls.get(id) ?? 0) + 1;
		this.#voteCalls.set(id, call);
		this.#errors.delete(id);
		void this.#host.questions.vote(decision, choice, note).catch((error: unknown) => {
			if (this.#voteCalls.get(id) !== call) return;
			this.#errors.set(
				id,
				error instanceof Error && error.message ? error.message : t("Your vote could not be saved. Try again."),
			);
			this.#everyDock();
		});
	}

	#paintVotes(current: OpenDecision): void {
		const votes = current.votes ?? [];
		const others = current.othersAnswer === true || this.#picksOwn(current);
		const hasLogin = this.#host.questions.canAnswer(current.sessionId) === true;
		const key = JSON.stringify([current.interactionId, votes, others, hasLogin, presentationLocale()]);
		if (key === this.#votesKey) return;
		this.#votesKey = key;
		this.#paintPick(current, hasLogin);
		const mine = this.#mine(current);
		const face = (userId: string) => {
			const avatar = personAvatar(this.#host.memberName(userId), userId);
			avatar.title = this.#host.memberName(userId);
			return avatar;
		};
		for (const option of this.#stage.querySelectorAll<HTMLElement>("[data-option-value]")) {
			option.querySelector(":scope > .vote-faces")?.remove();
			const voters = votes.filter((vote) => vote.choice === option.dataset.optionValue);
			if (voters.length)
				option.append(
					h(
						"span",
						{ class: "vote-faces" },
						...voters.map((vote) => face(vote.userId)),
						h(
							"span",
							{ class: "visually-hidden" },
							t("Voted for by {names}", {
								names: voters.map((vote) => this.#host.memberName(vote.userId)).join(", "),
							}),
						),
					),
				);
			if (!others) continue;
			const voted = mine?.choice === option.dataset.optionValue;
			option.classList.toggle("is-voted", voted);
			option.setAttribute("aria-pressed", String(voted));
		}
		const notes = this.#stage.querySelector<HTMLElement>(".vote-notes");
		if (notes)
			replace(
				notes,
				...votes
					.filter((vote) => vote.note)
					.map((vote) =>
						h(
							"li",
							null,
							face(vote.userId),
							h("b", null, this.#host.memberName(vote.userId)),
							h("span", null, vote.note ?? ""),
						),
					),
			);
	}

	#picksOwn(current: DockDecision): boolean {
		return (
			current.kind === "question" &&
			!current.othersAnswer &&
			questionInput(current.request) === undefined &&
			questionOptions(current.request).length > 0 &&
			current.votes !== undefined &&
			this.#host.questions.canAnswer(current.sessionId) === false &&
			this.#host.questions.mayVote()
		);
	}

	#paintPick(current: OpenDecision, hasLogin: boolean): void {
		const place = this.#stage.querySelector<HTMLElement>(".decision-pick");
		if (!place) return;
		const pick =
			current.kind === "question" && current.othersAnswer && hasLogin && this.#host.questions.mayVote()
				? (current.votes ?? []).find((vote) => vote.userId === current.actorUserId)?.choice
				: undefined;
		const option =
			current.kind === "question" && pick !== undefined
				? questionOptions(current.request).find((candidate) => candidate.value === pick)
				: undefined;
		const painted = option ? `${current.interactionId} ${option.value}` : "";
		if (painted && painted !== this.#pickPainted && !this.#chose) this.#settlesAt = Date.now() + SETTLE_MS;
		this.#pickPainted = painted;
		if (this.#picksOwn(current)) {
			replace(
				place,
				h(
					"p",
					{ class: "decision-pick-words" },
					t(
						"You have no login here that can answer, so a tap is your pick, not an answer. A member who has one can then send your pick; tap it again to take it back.",
					),
				),
			);
			return;
		}
		const standing = current.kind === "question" && !current.othersAnswer ? this.#mine(current) : undefined;
		if (standing?.choice !== undefined) {
			replace(
				place,
				h(
					"p",
					{ class: "decision-pick-words" },
					t("Your pick stands: a member with a login can send it. Answer here yourself, or take it back."),
				),
				h(
					"button",
					{
						type: "button",
						class: "decision-pick-back",
						onclick: () => this.#vote(current, undefined, standing.note),
					},
					t("Take my pick back"),
				),
			);
			return;
		}
		if (current.kind !== "question" || !option) {
			replace(place);
			return;
		}
		const name = this.#host.memberName(current.actorUserId);
		replace(
			place,
			h(
				"p",
				{ class: "decision-pick-words" },
				t(
					"The work then runs on your login. The agent's next questions about this will come to you, and your approval rules apply.",
				),
			),
			h(
				"button",
				{
					type: "button",
					class: "decision-pick-send",
					onclick: () =>
						this.#hold({
							decision: current,
							outcome: "answered",
							value: { values: [option.value] },
							pickOf: name,
							at: Date.now(),
							state: "held",
						}),
				},
				t("Send {name}'s pick: {option}", { name, option: option.label }),
			),
		);
	}

	#mailAddress(card: OpenCard, signal: AbortSignal): MailAddressCalls {
		const calls = this.#host.questions.mailAddressCalls(card);
		return {
			...calls,
			choose: async (handle) => {
				const id = card.interactionId;
				this.#errors.delete(id);
				let address: string;
				try {
					address = await calls.choose(handle);
				} catch (error) {
					if (signal.aborted) {
						const said = this.#host.questions.conversationState(card.sessionId)?.interactionError;
						this.#errors.set(
							id,
							said ??
								(error instanceof Error && error.message
									? error.message
									: t("The address could not be made. Try again.")),
						);
						this.#everyDock();
					}
					throw error;
				}
				if (!this.#decided.some((entry) => entry.decision.interactionId.toLowerCase() === id.toLowerCase())) {
					this.#decided.push({
						decision: card,
						outcome: "answered",
						value: { values: [address] },
						at: Date.now(),
						state: "sent",
					});
				}
				this.#typed.delete(id);
				this.#host.questions.forget(id);
				void this.#host.questions.refresh();
				if (this.#current === id) this.#current = undefined;
				this.#everyDock();
				return address;
			},
		};
	}

	#draftCard(draft: OpenDraft, name: string): HTMLElement {
		const { questions } = this.#host;
		return renderInteractionCard(
			{
				id: draft.interactionId,
				actorUserId: draft.actorUserId,
				request: draft.request,
				createdAt: draft.createdAt,
			},
			{
				agentName: name,
				memberName: (userId) => this.#host.memberName(userId),
				canAnswer: true,
				inThread: true,
				answer: async () => {},
				emailDraft: questions.draftEditor(draft),
				loadEmailDraft: () => this.#draftStep(draft, questions.loadDraft(draft)),
				actEmailDraft: (action: EmailDraftAction, content: EmailDraftContent) =>
					this.#draftStep(draft, questions.actDraft(draft, action, content)),
			},
		);
	}

	async #draftStep(draft: OpenDraft, step: Promise<EmailDraftState>): Promise<EmailDraftState> {
		const state = await step;
		const id = draft.interactionId;
		if (
			(state.status !== "sent" && state.status !== "discarded") ||
			state.notificationPending ||
			this.#decided.some((entry) => entry.decision.interactionId.toLowerCase() === id.toLowerCase())
		)
			return state;
		this.#decided.push({
			decision: draft,
			action: state.status === "sent" ? "send" : "discard",
			content: state.content,
			at: Date.now(),
			state: "sent",
		});
		this.#host.questions.forget(id);
		void this.#host.questions.refresh();
		if (this.#current === id) this.#current = undefined;
		this.#everyDock();
		return state;
	}

	#markCut(card: HTMLElement): void {
		this.#cut?.disconnect();
		this.#cut = undefined;
		const mark = () => card.classList.toggle("is-cut", card.scrollHeight - card.scrollTop - card.clientHeight > 4);
		card.addEventListener("scroll", mark, { passive: true });
		if (typeof ResizeObserver !== "function") return;
		const sizes = new ResizeObserver(mark);
		sizes.observe(card);
		for (const part of card.children) sizes.observe(part);
		const redrawn = new MutationObserver(() => {
			for (const part of card.children) sizes.observe(part);
			mark();
		});
		redrawn.observe(card, { childList: true });
		this.#cut = {
			disconnect: () => {
				sizes.disconnect();
				redrawn.disconnect();
			},
		};
	}

	#drawTabs(cards: DockDecision[], current: DockDecision): void {
		this.#tabs.hidden = cards.length < 2;
		const key = JSON.stringify([
			cards.map((card) => [
				card.interactionId,
				card.othersAnswer === true,
				card.kind === "changes" ? card.title : null,
			]),
			presentationLocale(),
		]);
		if (key !== this.#tabsKey) {
			this.#tabsKey = key;
			replace(
				this.#tabs,
				...cards.map((card) => {
					const agent = this.#host.agent(card.staffAgentId ?? this.#host.cofounderId ?? "");
					const name = agent?.displayName ?? t("The agent");
					const title = card.kind === "changes" ? card.title : decisionTitle(card);
					return h(
						"button",
						{
							type: "button",
							role: "tab",
							class: card.othersAnswer ? "decision-tab is-others" : "decision-tab",
							title: `${name}: ${title}`,
							dataset: { decision: card.interactionId },
							onclick: () => this.#select(card.interactionId),
						},
						h("span", { class: "decision-tab-figure" }, agentFigure(agent, name, { size: 28, still: true })),
						h("span", { class: "decision-tab-label" }, title),
					);
				}),
			);
		}
		for (const tab of this.#tabs.querySelectorAll<HTMLElement>(".decision-tab")) {
			const chosen = tab.dataset.decision === current.interactionId;
			tab.setAttribute("aria-selected", String(chosen));
			tab.tabIndex = chosen ? 0 : -1;
		}
	}

	#select(interactionId: string): void {
		this.#byMember = true;
		this.#current = interactionId;
		this.#draw();
	}

	#step(event: KeyboardEvent): void {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const cards = this.#cards();
		const index = cards.findIndex((card) => card.interactionId === this.#current);
		const next = cards[(index + (event.key === "ArrowRight" ? 1 : -1) + cards.length) % cards.length];
		if (!next) return;
		event.preventDefault();
		this.#select(next.interactionId);
		this.#tabs.querySelector<HTMLElement>('.decision-tab[aria-selected="true"]')?.focus({ preventScroll: true });
	}

	#hold(entry: Decided): void {
		const id = entry.decision.interactionId;
		const key = id.toLowerCase();
		if (this.#onItsWay(id)) return;
		this.#errors.delete(id);
		this.#decided.push(entry);
		this.#host.questions.hold(id);
		this.#holds.set(key, {
			timer: setTimeout(() => void this.#send(entry), UNDO_MS),
			owner: this,
		});
		if (this.#current === id) this.#current = undefined;
		this.#everyDock();
	}

	#sendHeld(ownOnly: boolean): void {
		for (const entry of [...this.#decided]) {
			if (entry.state !== "held") continue;
			if (ownOnly) {
				const held = this.#holds.get(entry.decision.interactionId.toLowerCase());
				if (held && held.owner !== this) continue;
			}
			void this.#send(entry);
		}
	}

	async #send(entry: Decided): Promise<void> {
		const { decision } = entry;
		const id = decision.interactionId;
		const key = id.toLowerCase();
		const held = this.#holds.get(key);
		if (held) {
			clearTimeout(held.timer);
			this.#holds.delete(key);
		}
		if (entry.state !== "held") return;
		entry.state = "sending";
		this.#everyDock();
		try {
			if (entry.decision.kind === "approval") {
				const { answer, ruleText, filesShown } = entry as DecidedApproval;
				await this.#host.questions.answerApproval(entry.decision, answer, ruleText, filesShown);
			} else {
				const { outcome, value } = entry as DecidedCard;
				await this.#host.questions.answer(entry.decision, outcome, value);
			}
		} catch (error) {
			const said = this.#host.questions.conversationState(decision.sessionId)?.interactionError;
			const pickOf = entry.decision.kind === "question" ? (entry as DecidedCard).pickOf : undefined;
			const stale =
				pickOf !== undefined &&
				error instanceof Error &&
				/Only the member this card was raised for can answer it/.test(error.message);
			const fresh = pickOf !== undefined && (await this.#host.questions.refreshAfter());
			const sent = pickOf === undefined ? undefined : (entry as DecidedCard).value.values;
			const listed = fresh ? this.#listed(id) : undefined;
			const unchanged =
				listed?.kind === "question" &&
				Array.isArray(sent) &&
				(listed.votes ?? []).find((vote) => vote.userId === listed.actorUserId)?.choice === sent[0];
			this.#errors.set(
				id,
				stale && !unchanged
					? t("Nothing was sent. {name}'s pick is not that option now. Look at their vote again.", {
							name: pickOf,
						})
					: (said ??
							(error instanceof Error && error.message
								? error.message
								: t("Your answer could not be sent. Try again."))),
			);
			const index = this.#decided.indexOf(entry);
			if (index >= 0) this.#decided.splice(index, 1);
			this.#host.questions.release(id);
			this.#current = id;
			this.#everyDock();
			return;
		}
		entry.state = "sent";
		this.#typed.delete(id);
		this.#host.questions.forget(id);
		void this.#host.questions.refresh();
		this.#everyDock();
	}

	#watch(sessionId: string | undefined): void {
		if (this.#watched?.sessionId === sessionId) return;
		this.#watched?.stop();
		this.#watched = sessionId
			? { sessionId, stop: this.#host.conversation(sessionId).subscribe(() => this.#draw()) }
			: undefined;
	}
}
