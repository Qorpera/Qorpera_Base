import type { InterfaceEmblem } from "@qorpera/cloud-client/interfaces";
import { isInterfaceName } from "@qorpera/cloud-client/interfaces";
import { forgetPictureUrl, pictureUrl } from "../app/folder-images.ts";
import type { EmailDraftContent, EmailDraftEditor, EmailDraftState } from "../cloud/email-drafts.ts";
import { MAIL_HANDLE } from "../cloud/event-hooks.ts";
import {
	type DecisionRound,
	type InteractionAnswer,
	type InteractionOutcome,
	type InteractionRequest,
	interactionState,
	isGmailDraft,
	type QuestionOption,
	questionInput,
	questionOptions,
	typedNote,
} from "../cloud/interactions.ts";
import type { JsonValue } from "../cloud/types.ts";
import { foldLong, shownLength } from "./card-fold.ts";
import { stoppedCardNote } from "./card-notes.ts";
import { badge, button, fmtTime, h, icon } from "./dom.ts";
import { renderEmailDraftCard } from "./email-draft-card.ts";
import { type GitHubAutosyncCardWatch, renderGitHubAutosyncCard } from "./github-autosync-card.ts";
import { interfaceEmblem } from "./interface-emblem.ts";
import {
	cleanHandle,
	HANDLE_MAX_CHARACTERS,
	HandleCheck,
	handleUsable,
	handleWords,
	type MailAddressCalls,
} from "./mail-address.ts";
import { appCard, markdown } from "./markdown.ts";
import { phrase, t } from "./preferences.ts";

const BODY_LINES = 5;
const BODY_CHARS = 360;
const LIST = /^\s*(?:[-*+]|\d+[.)])\s/;

export function cardBody(text: string, key: string): HTMLElement {
	const lines = text.split("\n");
	let fenced = false;
	const shaped = lines.map((line, index) => {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		const after = index > 0 && LIST.test(lines[index - 1] ?? "");
		return !fenced && after && line.trim() && !/^\s/.test(line) && !LIST.test(line) ? `\n${line}` : line;
	});
	const body = h("div", { class: "interaction-body" }, markdown(shaped.join("\n")));
	const long = lines.filter((line) => line.trim()).length > BODY_LINES || shownLength(text) > BODY_CHARS;
	return foldLong(body, long, key);
}

export interface InteractionCardApp {
	readonly title: string;
	readonly emblem: InterfaceEmblem;
	readonly cover: string | null;
}

function roundLine(round: DecisionRound, context: InteractionCardContext): HTMLElement {
	const said = round.note
		? round.by !== undefined && round.by === context.viewerId?.toLowerCase()
			? t("You said: “{note}”", { note: round.note })
			: t("{member} said: “{note}”", { member: context.memberName(round.by), note: round.note })
		: undefined;
	return h(
		"p",
		{ class: "interaction-round" },
		h("span", { class: "interaction-round-number" }, t("Round {number}", { number: String(round.number) })),
		said ? h("span", { class: "interaction-round-note" }, said) : null,
	);
}

export interface InteractionCardContext {
	agentName: string;
	memberName: (userId: string | undefined) => string;
	canAnswer: boolean;
	inThread?: boolean;
	inDock?: boolean;
	viewerId?: string;
	figure?: () => HTMLElement;
	reworking?: boolean;
	round?: DecisionRound;
	vote?: { answerer: string; own?: true; pick?: (value: string) => void };
	typed?: string | undefined;
	onTyped?: (text: string) => void;
	answer: (outcome: InteractionOutcome, answer: Record<string, JsonValue>) => Promise<void>;
	openComputer?: () => void;
	provideSecret?: (value: string) => Promise<void>;
	savesForCompany?: boolean;
	emailDraft?: EmailDraftEditor;
	loadEmailDraft?: () => Promise<EmailDraftState>;
	actEmailDraft?: (action: "save" | "send" | "discard", content: EmailDraftContent) => Promise<EmailDraftState>;
	mailAddress?: MailAddressCalls;
	githubAutosync?: GitHubAutosyncCardWatch;
	image?: (path: string, signal: AbortSignal) => Promise<Blob | null>;
	app?: (name: string) => InteractionCardApp | undefined;
	signal?: AbortSignal;
	now?: number;
}

interface PictureCache {
	readonly entries: Map<string, Promise<string | null>>;
	readonly controller: AbortController;
	disposed: boolean;
}

const MAX_CARD_PICTURES = 48;
const PICTURES = new WeakMap<NonNullable<InteractionCardContext["image"]>, PictureCache>();

export function disposeCardPictures(read: NonNullable<InteractionCardContext["image"]> | undefined): void {
	if (!read) return;
	const cache = PICTURES.get(read);
	if (!cache) return;
	PICTURES.delete(read);
	cache.disposed = true;
	cache.controller.abort();
	for (const pending of cache.entries.values()) {
		void pending.then((url) => {
			if (url) forgetPictureUrl(url);
		});
	}
	cache.entries.clear();
}

function picture(read: NonNullable<InteractionCardContext["image"]>, path: string): Promise<string | null> {
	let cache = PICTURES.get(read);
	if (!cache) {
		cache = { entries: new Map(), controller: new AbortController(), disposed: false };
		PICTURES.set(read, cache);
	}
	let shown = cache.entries.get(path);
	if (shown) {
		cache.entries.delete(path);
		cache.entries.set(path, shown);
	}
	if (!shown) {
		if (cache.entries.size >= MAX_CARD_PICTURES) {
			const oldestKey = cache.entries.keys().next().value;
			if (oldestKey !== undefined) {
				const evicted = cache.entries.get(oldestKey);
				cache.entries.delete(oldestKey);
				void evicted?.then((url) => {
					if (url) forgetPictureUrl(url);
				});
			}
		}
		const active = cache;
		shown = read(path, active.controller.signal)
			.then(async (blob) => {
				if (!blob || active.disposed) return null;
				const url = await pictureUrl(blob);
				if (active.disposed) {
					forgetPictureUrl(url);
					return null;
				}
				return url;
			})
			.catch(() => null);
		cache.entries.set(path, shown);
		const reading = shown;
		void reading.then((url) => {
			if (!url && active.entries.get(path) === reading) active.entries.delete(path);
		});
	}
	return shown;
}

type PictureReader = NonNullable<InteractionCardContext["image"]>;
type AppReader = NonNullable<InteractionCardContext["app"]>;

const appShown = (app: InteractionCardApp | undefined) =>
	app ? JSON.stringify([app.title, app.emblem, app.cover]) : "";

function choicePicture(
	preview: string,
	apps: AppReader | undefined,
	read: PictureReader | undefined,
	coverOnly = false,
): HTMLElement | null {
	const shown = (path: string) => {
		if (!read) return null;
		const box = h("span", { class: "choice-picture is-loading", "aria-hidden": "true" });
		void picture(read, path).then((url) => {
			box.classList.remove("is-loading");
			if (url) box.append(h("img", { src: url, alt: "", decoding: "async" }));
			else box.remove();
		});
		return box;
	};
	const named = /^app:(.+)$/.exec(preview)?.[1];
	if (named === undefined) return shown(preview);
	const app = isInterfaceName(named) ? apps?.(named) : undefined;
	if (!app) return null;
	const cover = app.cover ? shown(app.cover) : null;
	if (coverOnly) return cover;
	return (
		cover ??
		h(
			"span",
			{ class: "choice-picture is-app", "aria-hidden": "true" },
			interfaceEmblem(app.emblem, 40),
			h("span", { class: "choice-app-name" }, app.title),
		)
	);
}

function visualChoices(
	options: readonly QuestionOption[],
	context: InteractionCardContext,
	pick: ((option: QuestionOption, box: HTMLButtonElement) => void) | null,
	chosen: ReadonlySet<string>,
	isBusy: () => boolean,
	multi = false,
	others: HTMLElement | null = null,
): HTMLElement {
	const boxes = options.map((option) => {
		const app = appPreviewName(option.preview);
		const box = h(
			"button",
			{
				type: "button",
				class: `choice-box${chosen.has(option.value) ? " is-chosen" : ""}`,
				...(pick ? {} : { disabled: true }),
				...(pick && multi ? { "aria-pressed": String(chosen.has(option.value)) } : {}),
				...(isBusy() ? { "aria-disabled": "true" } : {}),
				dataset: {
					optionValue: option.value,
					...(app ? { previewApp: app, previewShown: appShown(context.app?.(app)) } : {}),
				},
			},
			option.preview ? choicePicture(option.preview, context.app, context.image) : null,
			h("strong", { class: "choice-label" }, option.label),
			option.description ? h("span", { class: "choice-description" }, option.description) : null,
		) as HTMLButtonElement;
		if (pick)
			box.addEventListener("click", () => {
				if (!isBusy()) pick(option, box);
			});
		return box;
	});
	const apps = [
		...new Set(options.map((option) => appPreviewName(option.preview)).filter((name) => name !== undefined)),
	];
	const grid = h(
		"div",
		{ class: "interaction-choices" },
		...boxes,
		others,
		apps.length
			? h(
					"div",
					{ class: "choice-apps" },
					h(
						"div",
						{ class: "app-cards" },
						...apps.map((name) => appCard(name, context.app?.(name)?.title ?? name)),
					),
				)
			: null,
	);
	// WHY: set through style object because CSP forbids inline style attributes.
	grid.style.setProperty("--choices", String(Math.max(2, Math.min(boxes.length, 3))));
	return grid;
}

function appPreviewName(preview: string | undefined): string | undefined {
	const name = /^app:(.+)$/.exec(preview ?? "")?.[1];
	return name !== undefined && isInterfaceName(name) ? name : undefined;
}

export function refreshAppPreviews(root: ParentNode, apps: AppReader, read?: PictureReader): void {
	for (const box of root.querySelectorAll<HTMLElement>(
		":is(.choice-box, .interaction-body .app-card)[data-preview-app]",
	)) {
		const name = box.dataset.previewApp ?? "";
		const shown = appShown(apps(name));
		if (box.dataset.previewShown === shown) continue;
		box.dataset.previewShown = shown;
		for (const old of box.querySelectorAll(":scope > .choice-picture")) old.remove();
		const picture = choicePicture(`app:${name}`, apps, read, box.classList.contains("app-card"));
		if (picture) box.prepend(picture);
	}
	for (const card of root.querySelectorAll<HTMLElement>(".choice-apps .app-card[data-app-name]")) {
		const name = card.dataset.appName ?? "";
		const title = card.querySelector(".app-card-title");
		const text = apps(name)?.title ?? name;
		if (title && title.textContent !== text) title.textContent = text;
	}
}

function mailAddressParts(
	options: readonly QuestionOption[],
	calls: MailAddressCalls | undefined,
	isBusy: () => boolean,
	use: (handle: string, refused: (text: string) => void) => void,
	signal: AbortSignal,
	typed: string | undefined,
): { body: HTMLElement[]; actions: HTMLElement[] } {
	const suggestions = [...new Set(options.map((option) => option.value).filter((value) => MAIL_HANDLE.test(value)))];
	const able = calls?.canChoose === true;
	const input = h("input", {
		type: "text",
		class: "interaction-address-handle",
		value: typed ?? suggestions[0] ?? "",
		maxlength: String(HANDLE_MAX_CHARACTERS),
		autocomplete: "off",
		autocapitalize: "none",
		spellcheck: "false",
		placeholder: t("e.g. acme"),
		"aria-label": t("The company's part of the address"),
		disabled: !able,
	});
	const domain = h("span", { class: "interaction-address-domain" }, "@…");
	const line = h("p", { class: "interaction-address-check service-outcome", role: "status" });
	let mailOff = false;
	const say = (text: string, tone: "ok" | "error" | "") => {
		if (line.textContent !== text) line.textContent = text;
		line.classList.toggle("is-ok", tone === "ok");
		line.classList.toggle("is-error", tone === "error");
	};
	const syncUseDisabled = () => {
		const state = check?.state ?? "unknown";
		if (useButton) useButton.disabled = isBusy() || mailOff || !handleUsable(state) || state === "checking";
	};
	const submit = () => {
		if (isBusy() || !able || mailOff || !check || !handleUsable(check.state)) return;
		use(input.value, (text) => {
			say(text, "error");
			syncUseDisabled();
		});
	};
	const useButton = able ? pill(t("Use this address"), submit, "primary", isBusy) : null;
	const draw = () => {
		const state = check?.state ?? "unknown";
		syncUseDisabled();
		if (!calls) say(t("The address can be chosen in the chat."), "");
		else if (!able) say(t("Only founders and admins can choose the address"), "");
		else if (mailOff) say(t("Company mail is not set up yet."), "error");
		else
			say(
				handleWords(state),
				state === "free" || state === "ours"
					? "ok"
					: state === "taken" || state === "invalid" || state === "reserved"
						? "error"
						: "",
			);
	};
	const check = able && calls ? new HandleCheck(calls.status, draw) : undefined;
	if (signal.aborted) check?.stop();
	else signal.addEventListener("abort", () => check?.stop(), { once: true });
	input.addEventListener(
		"input",
		() => {
			if (isBusy()) return;
			const cleaned = cleanHandle(input.value);
			if (cleaned !== input.value) input.value = cleaned;
			check?.set(cleaned);
		},
		{ signal },
	);
	input.addEventListener(
		"keydown",
		(event) => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			submit();
		},
		{ signal },
	);
	if (!signal.aborted) {
		void calls?.handles(signal).then(
			(mail) => {
				if (signal.aborted) return;
				if (mail.domain === null) mailOff = true;
				else domain.textContent = `@${mail.domain}`;
				draw();
			},
			() => undefined,
		);
	}
	const pills =
		able && suggestions.length > 1
			? h(
					"div",
					{ class: "interaction-options interaction-address-suggestions" },
					...suggestions.map((handle) =>
						pill(
							handle,
							() => {
								if (isBusy() || input.getAttribute("aria-disabled") === "true") return;
								input.value = handle;
								check?.set(handle);
								input.focus();
							},
							"secondary",
							isBusy,
						),
					),
				)
			: null;
	draw();
	check?.set(input.value);
	return {
		body: [h("label", { class: "interaction-address" }, input, domain), ...(pills ? [pills] : []), line],
		actions: useButton ? [useButton] : [],
	};
}

export interface InteractionCardItem {
	id: string;
	actorUserId: string;
	request: InteractionRequest;
	answer?: InteractionAnswer;
	answerFailed?: boolean;
	chainStopped?: boolean;
	createdAt: string;
}

const STATE_LABEL = {
	waiting: phrase("Waiting for you"),
	answered: phrase("Answered"),
	declined: phrase("Declined"),
	expired: phrase("Expired"),
} as const;

const SURFACE_LABEL = {
	question: phrase("Question"),
	secret: phrase("Secret"),
	form: phrase("Form"),
	takeover: phrase("Computer"),
	draft: phrase("Draft"),
	credential: phrase("Sign-in"),
	github_autosync: phrase("GitHub"),
} as const;

const OUTCOME_LABEL: Record<InteractionOutcome, string> = {
	answered: phrase("Filled in"),
	provided: phrase("Saved to the company vault"),
	handed_back: phrase("Handed back"),
	sent: phrase("Sent"),
	approved: phrase("Approved"),
	declined: phrase("Declined"),
	dismissed: phrase("Skipped"),
	discarded: phrase("Discarded"),
};

function answerText(request: InteractionRequest, answer: InteractionAnswer): string {
	if (answer.outcome === "declined" && (request.surface === "question" || request.surface === "form"))
		return t(OUTCOME_LABEL.dismissed);
	if (answer.outcome !== "answered" || request.surface !== "question") return t(OUTCOME_LABEL[answer.outcome]);
	const values = Array.isArray(answer.answer.values)
		? answer.answer.values.filter((value): value is string => typeof value === "string")
		: [];
	const labels = new Map(questionOptions(request).map((option) => [option.value, option.label]));
	return values.map((value) => labels.get(value) ?? value).join(", ") || t("Answered");
}

const NAME_MARK = "\u0000";

function named(line: string, name: string): (string | HTMLElement)[] {
	const at = line.indexOf(NAME_MARK);
	return at < 0 ? [line] : [line.slice(0, at), h("b", null, name), line.slice(at + NAME_MARK.length)];
}

function pill(label: string, onClick: () => void, kind: "primary" | "secondary" | "quiet", isBusy: () => boolean) {
	const element = button(
		label,
		() => {
			if (!isBusy()) onClick();
		},
		{ primary: kind === "primary" },
	);
	element.classList.add(`interaction-${kind}`);
	if (isBusy()) element.setAttribute("aria-disabled", "true");
	return element;
}

export function renderInteractionCard(item: InteractionCardItem, context: InteractionCardContext): HTMLElement {
	const { request } = item;
	if (isGmailDraft(request)) return renderEmailDraftCard(item, context);
	if (request.surface === "github_autosync") return renderGitHubAutosyncCard(item, context);
	const state = interactionState(request, item.answer, context.now);
	let busy = false;
	const isBusy = () => busy;
	let card: HTMLElement;
	let disposeParts: (() => void) | undefined;
	let disabledByBusy: (HTMLButtonElement | HTMLInputElement)[] = [];
	const setBusy = (next: boolean) => {
		busy = next;
		if (next) {
			disabledByBusy = [];
			for (const control of card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) {
				control.setAttribute("aria-disabled", "true");
				if (!control.disabled) {
					control.disabled = true;
					disabledByBusy.push(control);
				}
			}
			return;
		}
		for (const control of card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input"))
			control.removeAttribute("aria-disabled");
		for (const control of disabledByBusy) control.disabled = false;
		disabledByBusy = [];
	};
	const rerender = () => {
		disposeParts?.();
		disposeParts = undefined;
		if (context.signal?.aborted || !card.isConnected) return;
		const next = renderInteractionCard(item, { ...context, now: context.now });
		card.replaceWith(next);
		card = next;
	};
	const answer = (outcome: InteractionOutcome, value: Record<string, JsonValue> = {}) => {
		if (busy || !context.canAnswer) return;
		setBusy(true);
		void context.answer(outcome, value).then(rerender, () => {
			if (context.signal?.aborted) return;
			setBusy(false);
		});
	};
	const open = state === "waiting" && context.canAnswer;
	const vote =
		state === "waiting" &&
		!context.canAnswer &&
		request.surface === "question" &&
		questionInput(request) !== "mail_address"
			? context.vote
			: undefined;
	const stateTone = state === "waiting" ? "warn" : state === "answered" ? "ok" : "neutral";

	const words = request.body ? cardBody(request.body, item.id) : null;
	const body: (HTMLElement | null)[] = [];
	const actions: (HTMLElement | null)[] = [];
	const result: (HTMLElement | null)[] = [];
	const note = typedNote(request, item.answer);
	const reworking = context.inThread === true && context.reworking === true && note !== undefined;
	const exchange = context.inThread === true && state !== "waiting" && !reworking;
	const asking = context.inThread === true && open;
	const mark = (name: "check" | "close") =>
		exchange
			? h(
					"span",
					{ class: `review-mark is-${name === "check" ? "approved" : "declined"}`, "aria-hidden": "true" },
					icon(name),
				)
			: null;
	if (reworking) {
		body.push(h("p", { class: "interaction-text interaction-noted" }, `“${note}”`));
	} else if (state === "answered" && item.answer) {
		const { answeredBy, answeredAt, pending } = item.answer;
		const own = !answeredBy || answeredBy === context.viewerId;
		const said = request.surface === "question" && item.answer.outcome === "answered";
		const who = answeredBy ? context.memberName(answeredBy) : t("You");
		const asked =
			said && answeredBy && item.actorUserId && answeredBy !== item.actorUserId ? item.actorUserId : undefined;
		const sentFor = asked
			? own
				? t("{name}'s pick, sent by you", { name: context.memberName(asked) })
				: asked === context.viewerId
					? t("Your pick, sent by {sender}", { sender: who })
					: t("{name}'s pick, sent by {sender}", { name: context.memberName(asked), sender: who })
			: undefined;
		const beside = [sentFor ?? (own ? null : who), pending ? t("Sending") : null].filter(Boolean).join(" · ");
		const whole = `${sentFor ?? who}${answeredAt ? ` · ${fmtTime(answeredAt)}` : ""}${pending ? ` · ${t("Sending")}` : ""}`;
		result.push(
			h(
				"p",
				{
					class: `interaction-result${exchange ? (said ? ` is-said${own ? " mine" : ""}` : " is-done") : ""}`,
					...(exchange && answeredAt ? { dataset: { sentAt: answeredAt } } : {}),
				},
				said ? null : mark("check"),
				h(
					"span",
					{ class: `interaction-chosen${exchange && said ? " bubble" : ""}` },
					answerText(request, item.answer),
				),
				" ",
				exchange
					? h(
							"span",
							{ class: "interaction-attribution" },
							h("span", { class: "interaction-beside", "aria-hidden": "true" }, document.createTextNode(beside)),
							h("span", { class: "visually-hidden" }, whole),
						)
					: h("span", { class: "interaction-attribution" }, whole),
			),
		);
	} else if (state === "declined" && item.answer) {
		result.push(
			h(
				"p",
				{
					class: `interaction-result${exchange ? " is-done" : ""}`,
					...(exchange && item.answer.answeredAt ? { dataset: { sentAt: item.answer.answeredAt } } : {}),
				},
				mark("close"),
				answerText(request, item.answer),
			),
		);
	} else if (state === "expired") {
		result.push(
			h(
				"p",
				{ class: `interaction-result${exchange ? " is-done" : ""}` },
				t("This card is past its time. The agent will ask again if it still needs it."),
			),
		);
	} else if (state === "waiting" && item.answerFailed && context.canAnswer) {
		result.push(h("p", { class: "interaction-result" }, t("Your answer did not reach the agent. Answer again.")));
	}
	if (state === "waiting" && item.chainStopped)
		result.push(h("p", { class: "interaction-result" }, stoppedCardNote(context.canAnswer)));

	if (request.surface === "question") {
		const options = questionOptions(request);
		const multi = request.payload.multiSelect === true;
		const custom = request.payload.allowCustom === true;
		const chosen = new Set<string>();
		const linked = new Map(
			[...(words?.querySelectorAll<HTMLElement>(".app-card[data-app-name]") ?? [])].map((card) => [
				card.dataset.appName ?? "",
				card,
			]),
		);
		const boxed = (option: QuestionOption) =>
			Boolean(option.preview) && !linked.has(appPreviewName(option.preview) ?? "");
		const pictured = options.filter(boxed);
		const visual = pictured.length > 0;
		for (const [name, linkCard] of linked) {
			if (!options.some((option) => appPreviewName(option.preview) === name)) continue;
			linkCard.dataset.previewApp = name;
			linkCard.dataset.previewShown = appShown(context.app?.(name));
			const cover = choicePicture(`app:${name}`, context.app, context.image, true);
			if (cover) linkCard.prepend(cover);
		}
		if (visual && !open && state === "answered" && item.answer?.answer && note === undefined) {
			const values = item.answer.answer.values;
			body.push(
				visualChoices(
					pictured,
					context,
					null,
					new Set(
						Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [],
					),
					() => false,
				),
			);
		}
		if (open && questionInput(request) === "mail_address") {
			const cardAbort = new AbortController();
			const onContextAbort = () => cardAbort.abort();
			if (context.signal?.aborted) cardAbort.abort();
			else context.signal?.addEventListener("abort", onContextAbort, { once: true });
			disposeParts = () => {
				context.signal?.removeEventListener("abort", onContextAbort);
				cardAbort.abort();
			};
			const parts = mailAddressParts(
				options,
				context.mailAddress,
				isBusy,
				(handle, refused) => {
					if (busy || !context.mailAddress) return;
					context.onTyped?.(handle);
					setBusy(true);
					void context.mailAddress.choose(handle).then(
						() => {
							if (!cardAbort.signal.aborted) rerender();
						},
						(error: unknown) => {
							if (cardAbort.signal.aborted) return;
							setBusy(false);
							refused(
								error instanceof Error && error.message
									? error.message
									: t("The address could not be made. Try again."),
							);
						},
					);
				},
				cardAbort.signal,
				context.typed,
			);
			body.push(...parts.body);
			actions.push(
				...parts.actions,
				pill(t("Skip"), () => answer("declined"), "quiet", isBusy),
			);
		} else if (open || vote) {
			const send = () => {
				if (busy) return;
				const values = [...chosen];
				if (values.length) answer("answered", { values });
			};
			const optionButtons = options
				.filter((option) => !boxed(option))
				.map((option) => {
					const element = pill(
						option.label,
						() => {
							if (vote) {
								vote.pick?.(option.value);
								return;
							}
							if (!multi) {
								answer("answered", { values: [option.value] });
								return;
							}
							if (chosen.has(option.value)) chosen.delete(option.value);
							else chosen.add(option.value);
							element.setAttribute("aria-pressed", String(chosen.has(option.value)));
						},
						option.style === "primary" ? "primary" : "secondary",
						isBusy,
					);
					if (multi && !vote) element.setAttribute("aria-pressed", "false");
					if (option.description) element.title = option.description;
					element.dataset.optionValue = option.value;
					if (vote && !vote.pick) element.disabled = true;
					return element;
				});
			const pickBox =
				vote && !vote.pick
					? null
					: (option: QuestionOption, box: HTMLButtonElement) => {
							if (vote) {
								vote.pick?.(option.value);
								return;
							}
							if (!multi) {
								answer("answered", { values: [option.value] });
								return;
							}
							if (chosen.has(option.value)) chosen.delete(option.value);
							else chosen.add(option.value);
							box.setAttribute("aria-pressed", String(chosen.has(option.value)));
							box.classList.toggle("is-chosen", chosen.has(option.value));
						};
			body.push(
				visual
					? visualChoices(
							pictured,
							context,
							pickBox,
							chosen,
							isBusy,
							multi && !vote,
							optionButtons.length
								? h("div", { class: "interaction-options choice-others" }, ...optionButtons)
								: null,
						)
					: h("div", { class: "interaction-options" }, ...optionButtons),
			);
			const field =
				custom && !vote
					? (h("input", {
							type: "text",
							class: "interaction-field",
							value: context.typed ?? "",
							placeholder: t("Something else…"),
							"aria-label": t("Your own answer"),
							onkeydown: (event: KeyboardEvent) => {
								if (event.key !== "Enter") return;
								event.preventDefault();
								sendOwn();
							},
						}) as HTMLInputElement)
					: null;
			const sendOwn = () => {
				if (busy) return;
				const value = field?.value.trim();
				if (!value) return;
				context.onTyped?.(value);
				answer("answered", { values: [value] });
			};
			let own: HTMLElement | null = field;
			if (field && asking && !multi) {
				const sendOwnButton = h(
					"button",
					{
						type: "button",
						class: "interaction-send",
						"aria-label": t("Send"),
						disabled: !context.typed,
						onclick: sendOwn,
					},
					icon("send"),
				) as HTMLButtonElement;
				field.addEventListener("input", () => {
					sendOwnButton.disabled = busy || !field.value.trim();
				});
				own = h("span", { class: "interaction-own" }, field, sendOwnButton);
			}
			const sendButton = multi && !vote ? pill(t("Send"), send, "primary", isBusy) : null;
			actions.push(own, sendButton, vote ? null : pill(t("Skip"), () => answer("declined"), "quiet", isBusy));
		}
	} else if (request.surface === "takeover") {
		const instruction = typeof request.payload.instruction === "string" ? request.payload.instruction : "";
		if (instruction) body.push(h("p", { class: "interaction-text" }, instruction));
		if (open) {
			actions.push(
				context.openComputer ? pill(t("Open computer"), context.openComputer, "primary", isBusy) : null,
				pill(t("I'm done"), () => answer("handed_back"), context.openComputer ? "secondary" : "primary", isBusy),
				pill(t("Skip"), () => answer("dismissed"), "quiet", isBusy),
			);
		}
	} else if (request.surface === "secret") {
		const purpose = typeof request.payload.purpose === "string" ? request.payload.purpose : "";
		if (purpose) body.push(h("p", { class: "interaction-text" }, purpose));
		const coding = request.payload.connectorId === "environment";
		const repository = typeof request.payload.repository === "string" ? request.payload.repository : "";
		const variable = typeof request.payload.name === "string" ? request.payload.name.toUpperCase() : "";
		if (open && context.provideSecret) {
			const label = typeof request.payload.label === "string" ? request.payload.label : t("Secret");
			const field = h("input", {
				type: "password",
				class: "interaction-field interaction-secret",
				value: context.typed ?? "",
				autocomplete: "off",
				placeholder: t("Paste your {label}", { label: label.toLowerCase() }),
				"aria-label": label,
			}) as HTMLInputElement;
			const save = () => {
				const value = field.value;
				if (!value.trim() || busy || !context.provideSecret) return;
				context.onTyped?.(value);
				setBusy(true);
				void context.provideSecret(value).then(
					() => {
						field.value = "";
						rerender();
					},
					() => {
						if (context.signal?.aborted) return;
						setBusy(false);
					},
				);
			};
			field.addEventListener("keydown", (event) => {
				if (event.key !== "Enter") return;
				event.preventDefault();
				save();
			});
			body.push(
				h("div", { class: "interaction-secret-row" }, field, pill(t("Save securely"), save, "primary", isBusy)),
			);
			body.push(
				h(
					"p",
					{ class: "interaction-note" },
					icon("lock"),
					` ${
						coding
							? repository && context.savesForCompany
								? t(
										"Encrypted in the company vault. Coding sessions in {repository} get it as {variable}; it never shows in the chat.",
										{ repository, variable },
									)
								: t(
										"Saved as your own in the company vault: your coding sessions in every repository get it as {variable}. It never shows in the chat.",
										{ variable },
									)
							: t("Encrypted in the company vault. The agent never sees the value, only that it was saved.")
					}`,
				),
			);
			actions.push(pill(t("Decline"), () => answer("declined"), "quiet", isBusy));
		} else if (open) {
			body.push(
				h(
					"p",
					{ class: "interaction-note" },
					icon("lock"),
					` ${t("Saving a secret to the company vault is unavailable here. Do not paste it into chat.")}`,
				),
			);
			actions.push(pill(t("Decline"), () => answer("declined"), "quiet", isBusy));
		}
	} else if (request.surface === "form") {
		const domain = typeof request.payload.domain === "string" ? request.payload.domain : "";
		if (domain) body.push(h("p", { class: "interaction-note" }, t("Website: {domain}", { domain })));
		if (state === "waiting") {
			body.push(h("p", { class: "interaction-note" }, t("Filling a webpage through this card is unavailable.")));
		}
		if (open) actions.push(pill(t("Skip"), () => answer("declined"), "quiet", isBusy));
	} else if (request.surface === "draft") {
		const subject = typeof request.payload.subject === "string" ? request.payload.subject : "";
		const text = typeof request.payload.body === "string" ? request.payload.body : "";
		if (subject) body.push(h("p", { class: "interaction-text interaction-subject" }, subject));
		if (text) body.push(h("pre", { class: "interaction-draft" }, text));
		if (open) {
			body.push(
				h("p", { class: "interaction-note" }, t("Sending this draft from here needs a newer version of the app.")),
			);
			actions.push(pill(t("Discard"), () => answer("discarded"), "quiet", isBusy));
		}
	} else if (request.surface === "credential") {
		const domain = typeof request.payload.domain === "string" ? request.payload.domain : "";
		body.push(
			h(
				"p",
				{ class: "interaction-note" },
				` ${
					domain
						? t("Signing in to {domain} through this card is unavailable.", { domain })
						: t("Signing in through this card is unavailable.")
				}`,
			),
		);
	}

	const pictures = body.filter((part) => part?.classList.contains("interaction-choices"));
	card = h(
		"article",
		{
			class: `interaction-card surface-${request.surface} state-${state}${exchange ? " is-exchange" : ""}${asking || reworking || vote ? " is-asking" : ""}${reworking ? " is-reworking" : ""}${vote ? " is-voting" : ""}`,
			dataset: {
				interactionId: item.id,
				surface: request.surface,
				state,
				...(asking ? { sentAt: item.createdAt } : {}),
			},
			"aria-label": t("{kind} from {name}: {title}", {
				kind: t(SURFACE_LABEL[request.surface]),
				name: context.agentName,
				title: request.title,
			}),
		},
		h(
			"div",
			{
				class: `interaction-ask${exchange ? " bubble" : ""}`,
				...(exchange ? { dataset: { sentAt: item.createdAt } } : {}),
			},
			asking || reworking || vote
				? h(
						"div",
						{ class: "interaction-call" },
						context.figure
							? h("span", { class: "interaction-figure" }, context.figure())
							: h("span", { class: "interaction-dot", "aria-hidden": "true" }),
						h(
							"strong",
							null,
							...named(
								reworking
									? t("{name} is reworking this", { name: NAME_MARK })
									: vote && !vote.own
										? t("{name} asks {member}", { name: NAME_MARK, member: vote.answerer })
										: request.surface === "question"
											? t("{name} asks you", { name: NAME_MARK })
											: t("{name} needs you", { name: NAME_MARK }),
								context.agentName,
							),
						),
					)
				: null,
			h(
				"header",
				{
					class: `interaction-heading${exchange || asking || reworking || vote || context.inDock === true ? " visually-hidden" : ""}`,
				},
				h("span", { class: "interaction-kind" }, t(SURFACE_LABEL[request.surface])),
				h("span", { class: "interaction-from" }, `${context.agentName} · ${fmtTime(item.createdAt)}`),
				badge(t(STATE_LABEL[state]), stateTone),
			),
			context.round && state === "waiting" ? roundLine(context.round, context) : null,
			h("h3", { class: "interaction-title" }, request.title),
			reworking ? null : words,
			...body.filter((part) => !pictures.includes(part)),
		),
		...pictures,
		...result,
		actions.some(Boolean) ? h("div", { class: "interaction-actions" }, ...actions) : null,
	);
	return card;
}
