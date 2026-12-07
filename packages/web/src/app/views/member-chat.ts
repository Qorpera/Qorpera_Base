import type { MemberMessage } from "../../cloud/member-chats.ts";
import { SESSION_IMAGE_TYPES, sessionAttachmentProblem } from "../../cloud/session-attachments.ts";
import { AttachmentTray } from "../../ui/attachments.ts";
import { menuPoint, openContextMenu } from "../../ui/context-menu.ts";
import {
	conversationTimestampLabel,
	conversationTimestampTitle,
	needsConversationTimestamp,
	parseConversationTimestamp,
} from "../../ui/conversation-timestamps.ts";
import { button, confirmDialog, fmtTime, h, icon, notice, personAvatar, replace } from "../../ui/dom.ts";
import { matchesKey } from "../../ui/keys.ts";
import { playOnce } from "../../ui/motion.ts";
import { presentationDay, presentationLocale, presentationTimeZone, t } from "../../ui/preferences.ts";
import { quietScroll } from "../../ui/quiet-scroll.ts";
import { type AttachmentMessage, ReceivedAttachments } from "../../ui/received-attachments.ts";
import { uiScale } from "../../ui/scale.ts";
import { sentTimeHover } from "../../ui/sent-time-hover.ts";
import { messagesSkeleton } from "../../ui/skeleton.ts";
import type { CompanyController } from "../company.ts";
import { type MemberChatThread, memberChatAttachmentProblemText, type OutgoingMemberMessage } from "../member-chats.ts";
import { memberPresence, personFace } from "./person-face.ts";

export { memberPresence };

const LINK = /https?:\/\/[^\s<>"']+/g;

function linked(text: string): (string | HTMLElement)[] {
	const parts: (string | HTMLElement)[] = [];
	let at = 0;
	for (const match of text.matchAll(LINK)) {
		const address = match[0].replace(/[.,!?;:)\]}]+$/, "");
		let url: URL;
		try {
			url = new URL(address);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") continue;
		if (match.index > at) parts.push(text.slice(at, match.index));
		parts.push(h("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, address));
		at = match.index + address.length;
	}
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}

function place(parent: Element, children: readonly Node[]): void {
	const wanted = new Set(children);
	for (const child of [...parent.childNodes]) if (!wanted.has(child)) child.remove();
	let cursor = parent.firstChild;
	for (const node of children) {
		if (node !== cursor) parent.insertBefore(node, cursor);
		cursor = node.nextSibling;
	}
}

function messageAttachments(message: MemberMessage): AttachmentMessage {
	const images = message.images ?? [];
	return {
		id: message.id,
		attachmentCount: images.length,
		attachments: images.map((image) => ({
			kind: "image" as const,
			name: t("Photo"),
			mediaType: image.mediaType,
			bytes: image.bytes,
			reference: { sha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType },
		})),
	};
}

function outgoingAttachments(outgoing: OutgoingMemberMessage): AttachmentMessage {
	const files = outgoing.files ?? [];
	return {
		id: outgoing.clientMessageId,
		attachmentCount: files.length,
		attachments: files.map((file) => ({
			kind: "image" as const,
			name: file.name || t("Photo"),
			mediaType: file.type,
			bytes: file.size,
			reference: { sha256: "", bytes: file.size, mediaType: file.type },
		})),
	};
}

interface Row {
	readonly shown: string;
	readonly element: HTMLElement;
	readonly files?: ReceivedAttachments;
	caption?: HTMLElement;
}

interface ComposerMetrics {
	readonly minHeight: number;
	readonly oneLine: number;
	readonly tallest: number;
	readonly frameCompact: number;
	readonly frameExpanded: number;
}

function shellFrameHeight(shell: HTMLElement): number {
	const styles = getComputedStyle(shell);
	return [styles.paddingTop, styles.paddingBottom, styles.borderTopWidth, styles.borderBottomWidth].reduce(
		(sum, value) => sum + (Number.parseFloat(value) || 0),
		0,
	);
}

export class MemberChatView {
	readonly el: HTMLElement;
	readonly userId: string;
	readonly #company: CompanyController;
	readonly #lifetime = new AbortController();
	readonly #header = h("header", { class: "thread-header is-member" });
	readonly #identity = h("div", { class: "thread-identity member-identity" });
	readonly #navigation: HTMLButtonElement;
	readonly #messages = h("div", { class: "messages" });
	readonly #log = h("div", { class: "messages-log", role: "log", "aria-live": "polite" });
	readonly #earlier: HTMLElement;
	readonly #earlierButton: HTMLButtonElement;
	readonly #status = h("div", { class: "thread-status" });
	readonly #foot = h("div", { class: "thread-foot" });
	readonly #attachments: AttachmentTray;
	readonly #attach: HTMLButtonElement;
	readonly #composer: HTMLTextAreaElement;
	readonly #send: HTMLButtonElement;
	readonly #shell: HTMLElement;
	readonly #pane: HTMLElement;
	readonly #refreshFade: () => void;
	readonly #sizes: ResizeObserver | undefined;
	readonly #timer: number;
	#rows = new Map<string, Row>();
	#lastRowsTuple: readonly unknown[] | null = null;
	#lastFootHeight = -1;
	#composerMetrics: ComposerMetrics | null = null;
	#lastComposerHeight = -1;
	#lastShellHeight = -1;
	#lastComposerExpanded: boolean | null = null;
	#lastComposerOverflow: string | null = null;
	#stick = true;
	#pinnedTop = -1;
	#settled = false;
	#identityShown = "";
	#statusShown = "";
	#disposed = false;

	constructor(company: CompanyController, userId: string, toggleNavigation?: () => void) {
		this.#company = company;
		this.userId = userId.toLowerCase();
		const chats = company.memberChats;
		const initial = chats.thread(this.userId).get();
		this.#attachments = new AttachmentTray(
			[...initial.attachments],
			(files) => {
				const hadFiles = Boolean(chats.thread(this.userId).get().attachments.length);
				chats.setAttachments(this.userId, files);
				this.#autosize();
				this.update();
				if (hadFiles && !files.length && !this.#composer.disabled) this.#composer.focus({ preventScroll: true });
			},
			t("Images stay on this device until you send. Up to 5 images, 8 MiB total."),
		);
		const fileInput = h("input", {
			type: "file",
			multiple: true,
			hidden: true,
			accept: [...SESSION_IMAGE_TYPES].join(","),
			"aria-label": t("Attach images"),
		}) as HTMLInputElement;
		fileInput.onchange = () => {
			if (!this.#composer.disabled) this.#attachments.add([...(fileInput.files ?? [])]);
			fileInput.value = "";
		};
		this.#attach = h(
			"button",
			{
				type: "button",
				class: "composer-more icon-button",
				title: t("Attach images"),
				"aria-label": t("Attach images"),
				onclick: () => {
					if (!this.#composer.disabled) fileInput.click();
				},
			},
			icon("attach"),
		) as HTMLButtonElement;
		this.#composer = h("textarea", {
			class: "composer-input",
			rows: 1,
			placeholder: t("Message…"),
			"aria-label": t("Message"),
			onkeydown: (event: KeyboardEvent) => {
				if (event.isComposing || !matchesKey(event, "accept") || event.shiftKey) return;
				event.preventDefault();
				this.#submit();
			},
			oninput: () => {
				chats.setDraft(this.userId, this.#composer.value);
				this.#autosize();
				this.#syncSend();
			},
		});
		this.#composer.value = initial.draft;
		this.#send = h(
			"button",
			{
				type: "button",
				class: "composer-send",
				"aria-label": t("Send message"),
				title: t("Send message"),
				onclick: () => this.#submit(),
			},
			icon("send"),
		);
		this.#shell = h(
			"div",
			{ class: "composer-shell" },
			this.#attachments.el,
			this.#composer,
			this.#attach,
			this.#send,
			fileInput,
		);
		this.#shell.addEventListener("paste", (event) => {
			if (this.#composer.disabled) return;
			const files = [...(event.clipboardData?.files ?? [])];
			if (files.length) {
				event.preventDefault();
				this.#attachments.add(files);
			}
		});
		this.#shell.addEventListener("dragover", (event) => {
			if (!this.#composer.disabled && event.dataTransfer?.types.includes("Files")) {
				event.preventDefault();
				this.#shell.classList.add("is-dragging");
			}
		});
		this.#shell.addEventListener("dragleave", () => this.#shell.classList.remove("is-dragging"));
		this.#shell.addEventListener("drop", (event) => {
			event.preventDefault();
			this.#shell.classList.remove("is-dragging");
			if (!this.#composer.disabled) this.#attachments.add([...(event.dataTransfer?.files ?? [])]);
		});
		this.#navigation = h(
			"button",
			{
				type: "button",
				class: "mobile-navigation-toggle icon-button",
				"aria-label": t("Company navigation"),
				"aria-controls": "company-navigation",
				"aria-expanded": "false",
				hidden: !toggleNavigation,
				onclick: toggleNavigation,
			},
			icon("navigation"),
		);
		this.#header.append(this.#navigation, this.#identity);
		this.#earlierButton = h(
			"button",
			{
				type: "button",
				class: "btn btn-small thread-earlier-button",
				onclick: () => void this.#showEarlier(),
			},
			t("Show earlier messages"),
		);
		this.#earlier = h("div", { class: "thread-earlier" }, this.#earlierButton);
		this.#messages.append(this.#log);
		sentTimeHover(this.#messages, this.#lifetime.signal);
		this.#refreshFade = quietScroll(this.#messages);
		this.#messages.addEventListener("scroll", () => {
			const { scrollTop, scrollHeight, clientHeight } = this.#messages;
			if (this.#stick && scrollTop === this.#pinnedTop) {
				this.#pinnedTop = -1;
				return;
			}
			this.#stick = scrollHeight - scrollTop - clientHeight < 48 * uiScale();
		});
		this.#messages.addEventListener("contextmenu", (event) => this.#openMenu(event));
		this.#foot.append(this.#status, h("footer", { class: "composer" }, this.#shell, this.#attachments.status));
		this.#pane = h("div", { class: "thread-conversation" }, this.#header, this.#messages, this.#foot);
		this.el = h("section", { class: "thread member-thread" }, h("div", { class: "thread-body" }, this.#pane));
		if (typeof ResizeObserver !== "undefined") {
			this.#sizes = new ResizeObserver((entries) => {
				if (this.#disposed) return;
				const footChanged =
					this.#lastFootHeight === -1 ||
					entries.length === 0 ||
					entries.some((entry) => entry.target === this.#foot);
				if (footChanged) {
					const nextHeight = this.#foot.offsetHeight;
					if (nextHeight !== this.#lastFootHeight) {
						this.#lastFootHeight = nextHeight;
						this.#pane.style.setProperty("--thread-foot", `${nextHeight}px`);
					}
				}
				this.#pin();
			});
			this.#sizes.observe(this.#messages);
			this.#sizes.observe(this.#foot);
			this.#sizes.observe(this.#log);
		}
		playOnce(this.#messages, "is-entering");
		const signal = this.#lifetime.signal;
		signal.addEventListener(
			"abort",
			chats.thread(this.userId).subscribe(() => this.update()),
		);
		const onResize = () => {
			this.#composerMetrics = null;
			this.#autosize(true);
		};
		window.addEventListener("resize", onResize, { signal });
		window.addEventListener("qorpera-rail-resize", onResize, { signal });
		// WHY: Skip minute-tick redraws while hidden and refresh timestamps immediately on tab return.
		const again = () => this.update();
		this.#timer = window.setInterval(() => {
			if (document.hidden) return;
			this.update();
		}, 60_000);
		document.addEventListener(
			"visibilitychange",
			() => {
				if (!document.hidden) this.update();
			},
			{ signal },
		);
		window.addEventListener("focus", again, { signal });
		window.addEventListener("qorpera-language-change", again, { signal });
		window.addEventListener("qorpera-time-zone-change", again, { signal });
		chats.setOpen(this.userId);
		this.update();
		queueMicrotask(() => {
			this.#composerMetrics = null;
			this.#autosize(true);
		});
	}

	focus(): void {
		if (!this.#composer.disabled) this.#composer.focus({ preventScroll: true });
	}

	setNavigationOpen(open: boolean): void {
		this.#navigation.setAttribute("aria-expanded", String(open));
	}

	update(): void {
		if (this.#disposed) return;
		const state = this.#company.store.get();
		const thread = this.#company.memberChats.thread(this.userId).get();
		const member = state.team?.members.find((item) => item.userId === this.userId);
		const name = member?.displayName ?? t("Member");
		const presence = member ? memberPresence(state, this.userId) : null;
		const identity = JSON.stringify([name, presence]);
		if (identity !== this.#identityShown) {
			this.#identityShown = identity;
			replace(
				this.#identity,
				personFace(name, this.userId, presence?.online === true),
				h(
					"span",
					{ class: "member-identity-copy" },
					h("h1", null, name),
					presence ? h("small", null, presence.text) : null,
				),
			);
		}
		const gone = Boolean(state.team) && !member;
		const closed = gone || state.accessLost === true || state.memberChatsUnavailable === true;
		this.#drawStatus(thread, gone);
		this.#drawRows(thread, name);
		if (this.#composer.disabled !== closed) this.#composer.disabled = closed;
		if (this.#attach.disabled !== closed) this.#attach.disabled = closed;
		if (closed) this.#shell.classList.remove("is-dragging");
		const previousTrayCount = this.#attachments.count;
		const problem = thread.attachments.length ? sessionAttachmentProblem(thread.attachments) : undefined;
		this.#attachments.sync(
			thread.attachments,
			closed,
			thread.attachments.length
				? problem
					? memberChatAttachmentProblemText(problem)
					: t("Images stay on this device until you send. Up to 5 images, 8 MiB total.")
				: undefined,
		);
		if (previousTrayCount !== this.#attachments.count) this.#autosize();
		this.#syncSend();
	}

	#syncSend(): void {
		const attachments = this.#company.memberChats.thread(this.userId).get().attachments;
		const problem = attachments.length ? sessionAttachmentProblem(attachments) : undefined;
		this.#send.disabled =
			this.#composer.disabled || (!this.#composer.value.trim() && !attachments.length) || Boolean(problem);
	}

	#submit(): void {
		if (this.#composer.disabled) return;
		const attachments = this.#company.memberChats.thread(this.userId).get().attachments;
		if (!this.#company.memberChats.send(this.userId, this.#composer.value, attachments)) return;
		this.#composer.value = "";
		this.#attachments.sync([], false, "");
		this.#stick = true;
		this.#autosize();
		this.#syncSend();
		this.#composer.focus({ preventScroll: true });
	}

	#drawStatus(thread: MemberChatThread, gone: boolean): void {
		const lines = [
			gone ? t("This member is no longer in the company.") : undefined,
			thread.error,
			thread.notice,
		].filter((line): line is string => Boolean(line));
		const shown = JSON.stringify(lines);
		if (shown === this.#statusShown) return;
		this.#statusShown = shown;
		replace(this.#status, ...lines.map((line, index) => notice(index === 0 && gone ? "neutral" : "danger", line)));
	}

	#drawRows(thread: MemberChatThread, name: string): void {
		const now = new Date();
		const clock = `${presentationLocale()} ${presentationTimeZone()} ${presentationDay(now)}`;
		const tuple: readonly unknown[] = [
			thread.loaded,
			thread.error ?? "",
			thread.messages,
			thread.outgoing,
			thread.hasMore,
			thread.loadingEarlier,
			thread.theirReadSeq,
			name,
			clock,
		];
		if (
			this.#lastRowsTuple !== null &&
			tuple.length === this.#lastRowsTuple.length &&
			tuple.every((value, index) => value === this.#lastRowsTuple![index])
		) {
			return;
		}
		this.#lastRowsTuple = tuple;

		const me = this.#company.userId;
		if (!thread.loaded) {
			for (const entry of this.#rows.values()) entry.files?.dispose();
			if (thread.error) {
				this.#rows = new Map();
				place(this.#log, []);
			} else if (!this.#rows.has("loading")) {
				const element = messagesSkeleton();
				this.#rows = new Map([["loading", { shown: "", element }]]);
				place(this.#log, [element]);
			}
			return;
		}
		const rows = new Map<string, Row>();
		const children: HTMLElement[] = [];
		const arriving: HTMLElement[] = [];
		const row = (key: string, shown: string, build: () => Omit<Row, "shown">, arrives = false) => {
			const kept = this.#rows.get(key);
			const entry: Row = kept?.shown === shown ? kept : { shown, ...build() };
			if (!kept && arrives && this.#settled) arriving.push(entry.element);
			if (kept && entry !== kept) kept.files?.dispose();
			if (kept && entry !== kept && kept.element === document.activeElement) {
				entry.element.tabIndex = -1;
				queueMicrotask(() => entry.element.focus({ preventScroll: true }));
			}
			rows.set(key, entry);
			children.push(entry.element);
			return entry;
		};
		if (thread.hasMore) {
			this.#earlierButton.disabled = thread.loadingEarlier;
			children.push(this.#earlier);
		}
		let previous: Date | undefined;
		const time = (key: string, iso: string) => {
			const date = parseConversationTimestamp(iso);
			if (!date) return;
			if (needsConversationTimestamp(date, previous))
				row(`time:${key}`, `${iso} ${clock}`, () => ({
					element: h(
						"time",
						{
							class: "conversation-timestamp",
							datetime: date.toISOString(),
							title: conversationTimestampTitle(date),
						},
						conversationTimestampLabel(date, now),
					),
				}));
			previous = date;
		};
		const newest = thread.messages[thread.messages.length - 1];
		for (const message of thread.messages) {
			const mine = message.authorUserId === me;
			const seen =
				mine &&
				message === newest &&
				!message.deleted &&
				!thread.outgoing.length &&
				thread.theirReadSeq >= message.seq;
			time(message.id, message.createdAt);
			const entry = row(
				`message:${message.id}`,
				JSON.stringify([message.text, message.images, message.deleted, mine, mine ? "" : name]),
				() => this.#message(message, mine, mine ? t("You") : name, seen),
				!mine,
			);
			if (seen && !entry.caption) {
				entry.caption = h("div", { class: "message-caption" }, t("Seen"));
				entry.element.append(entry.caption);
			} else if (!seen && entry.caption) {
				entry.caption.remove();
				entry.caption = undefined;
			}
		}
		for (const outgoing of thread.outgoing) {
			time(outgoing.clientMessageId, outgoing.createdAt);
			const sent = outgoing.sent;
			row(
				`outgoing:${outgoing.clientMessageId}`,
				JSON.stringify([
					outgoing.text,
					outgoing.files?.map((file) => `${file.name}:${file.size}:${file.type}`),
					outgoing.failed,
					sent?.id,
					sent?.deleted,
				]),
				() => (sent ? this.#message(sent, true, t("You"), false) : this.#outgoing(outgoing)),
				true,
			);
		}
		if (!children.length)
			row("empty", name, () => ({
				element: h(
					"div",
					{ class: "member-chat-empty" },
					personAvatar(name, this.userId),
					h("strong", null, name),
					h("p", null, t("Write the first message to {name}.", { name })),
				),
			}));
		for (const [key, kept] of this.#rows) {
			if (!rows.has(key)) kept.files?.dispose();
		}
		const before = this.#messages.scrollHeight - this.#messages.scrollTop;
		const grewAbove =
			!this.#stick && thread.messages.length > 0 && !this.#rows.has(`message:${thread.messages[0]!.id}`);
		place(this.#log, children);
		this.#rows = rows;
		if (grewAbove) this.#messages.scrollTop = this.#messages.scrollHeight - before;
		for (const element of arriving) playOnce(element, "is-arriving");
		this.#settled = true;
		this.#pin();
		this.#refreshFade();
	}

	#message(message: MemberMessage, mine: boolean, author: string, seen: boolean): Omit<Row, "shown"> {
		const label = `${author} · ${fmtTime(message.createdAt)}`;
		const bubble = message.deleted
			? h("div", { class: "bubble" }, h("div", { class: "text" }, t("Message deleted")))
			: message.text
				? h("div", { class: "bubble" }, h("div", { class: "text" }, ...linked(message.text)))
				: null;
		const files =
			!message.deleted && message.images?.length
				? new ReceivedAttachments(messageAttachments(message), (_id, index, signal) =>
						this.#company.memberChats.downloadImage(message.images![index]!, signal),
					)
				: undefined;
		const caption = seen ? h("div", { class: "message-caption" }, t("Seen")) : undefined;
		return {
			element: h(
				"article",
				{
					class: ["message", "from-member", mine && "mine", message.deleted && "message-erased"]
						.filter(Boolean)
						.join(" "),
					"aria-label": label,
					"data-message-id": message.id,
					"data-sent-at": message.createdAt,
				},
				bubble,
				files?.el,
				caption,
			),
			...(files ? { files } : {}),
			...(caption ? { caption } : {}),
		};
	}

	#outgoing(outgoing: OutgoingMemberMessage): Omit<Row, "shown"> {
		const chats = this.#company.memberChats;
		const bubble = outgoing.text
			? h("div", { class: "bubble" }, h("div", { class: "text" }, ...linked(outgoing.text)))
			: null;
		const files = outgoing.files?.length
			? new ReceivedAttachments(outgoingAttachments(outgoing), async (_id, index) => outgoing.files![index]!)
			: undefined;
		return {
			element: h(
				"article",
				{
					class: `message from-member mine ${outgoing.failed ? "pending-failed" : "pending-queued"}`,
					"aria-label": `${t("You")} · ${fmtTime(outgoing.createdAt)}`,
					"data-sent-at": outgoing.createdAt,
				},
				bubble,
				files?.el,
				outgoing.failed
					? h(
							"div",
							{ class: "message-caption member-chat-failed", role: "alert" },
							h("span", null, outgoing.failed),
							button(t("Try again"), () => chats.retry(this.userId, outgoing.clientMessageId), { small: true }),
							button(t("Delete"), () => chats.discard(this.userId, outgoing.clientMessageId), { small: true }),
						)
					: null,
			),
			...(files ? { files } : {}),
		};
	}

	async #showEarlier(): Promise<void> {
		this.#stick = false;
		await this.#company.memberChats.loadEarlier(this.userId);
	}

	#openMenu(event: MouseEvent): void {
		const target = event.target instanceof Element ? event.target : null;
		const element = target?.closest<HTMLElement>("article.message[data-message-id]") ?? null;
		const thread = this.#company.memberChats.thread(this.userId).get();
		const message = element
			? (thread.messages.find((item) => item.id === element.dataset.messageId) ??
				thread.outgoing.find((item) => item.sent?.id === element.dataset.messageId)?.sent)
			: undefined;
		if (!target || !element || !message || message.deleted) return;
		const touch = (event as Partial<PointerEvent>).pointerType === "touch";
		const keyboard = !(event.clientX || event.clientY);
		if (!keyboard && (target.closest("a[href]") || (!touch && !document.getSelection()?.isCollapsed))) return;
		const mine = message.authorUserId === this.#company.userId;
		const text = message.text ?? "";
		const copy = touch && navigator.clipboard && text.trim();
		if (!mine && !copy) return;
		event.preventDefault();
		const point = menuPoint(event, element);
		if (!element.hasAttribute("tabindex")) element.tabIndex = -1;
		openContextMenu({
			label: t("Message"),
			x: point.x,
			y: point.y,
			items: [
				...(copy
					? [
							{
								label: t("Copy message"),
								icon: "copy",
								select: () => void navigator.clipboard.writeText(text).catch(() => {}),
							},
						]
					: []),
				...(mine
					? [
							{
								label: t("Delete message"),
								icon: "trash",
								danger: true,
								select: () => void this.#remove(message),
							},
						]
					: []),
			],
			opener: element,
			findOpener: () => this.#log.querySelector<HTMLElement>(`article.message[data-message-id="${message.id}"]`),
		});
	}

	async #remove(message: MemberMessage): Promise<void> {
		const yes = await confirmDialog(
			t("Delete this message? It is deleted for both of you."),
			t("Delete message"),
			true,
			undefined,
			this.#lifetime.signal,
		);
		if (yes && !this.#disposed) await this.#company.memberChats.remove(this.userId, message.id);
	}

	#pin(): void {
		if (this.#disposed || !this.#stick) return;
		const before = this.#messages.scrollTop;
		this.#messages.scrollTop = this.#messages.scrollHeight;
		const after = this.#messages.scrollTop;
		if (after !== before) this.#pinnedTop = after;
	}

	#measureMetrics(): ComposerMetrics {
		const wasExpanded = this.#shell.classList.contains("is-expanded");
		this.#shell.classList.remove("is-expanded");
		const field = getComputedStyle(this.#composer);
		const minHeight = Number.parseFloat(field.minHeight) || 0;
		const oneLine = Math.ceil(minHeight);
		const tallest = Number.parseFloat(field.maxHeight) || Number.POSITIVE_INFINITY;
		const frameCompact = shellFrameHeight(this.#shell);
		this.#shell.classList.add("is-expanded");
		const frameExpanded = shellFrameHeight(this.#shell);
		this.#shell.classList.toggle("is-expanded", wasExpanded);
		return { minHeight, oneLine, tallest, frameCompact, frameExpanded };
	}

	#autosize(force = false): void {
		if (this.#disposed) return;
		if (!this.#composerMetrics) {
			this.#composerMetrics = this.#measureMetrics();
		}
		const metrics = this.#composerMetrics;
		const hasTray = this.#attachments.count > 0;
		let contentHeight: number;
		if (this.#composer.value === "" && !force && metrics.minHeight > 0) {
			contentHeight = metrics.minHeight;
		} else {
			this.#composer.style.height = "auto";
			contentHeight = this.#composer.scrollHeight;
		}
		const targetHeight = Math.min(contentHeight, metrics.tallest);
		const expanded = contentHeight > metrics.oneLine || hasTray;
		const overflowY = contentHeight > metrics.tallest ? "auto" : "hidden";
		if (expanded !== this.#lastComposerExpanded || force) {
			this.#shell.classList.toggle("is-expanded", expanded);
			this.#lastComposerExpanded = expanded;
		}
		const attachmentsHeight = hasTray ? this.#attachments.el.getBoundingClientRect().height : 0;
		const frame = expanded ? metrics.frameExpanded : metrics.frameCompact;
		const shellHeight = Math.max(metrics.minHeight, targetHeight) + frame + attachmentsHeight;
		if (targetHeight !== this.#lastComposerHeight || force || this.#composer.style.height === "auto") {
			this.#composer.style.height = `${targetHeight}px`;
			this.#lastComposerHeight = targetHeight;
		}
		if (shellHeight !== this.#lastShellHeight || force) {
			this.#shell.style.height = `${shellHeight}px`;
			this.#lastShellHeight = shellHeight;
		}
		if (overflowY !== this.#lastComposerOverflow || force) {
			this.#composer.style.overflowY = overflowY;
			this.#lastComposerOverflow = overflowY;
		}
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#lifetime.abort();
		this.#sizes?.disconnect();
		window.clearInterval(this.#timer);
		this.#attachments.dispose();
		for (const entry of this.#rows.values()) entry.files?.dispose();
		this.#rows.clear();
		if (this.#company.memberChats.open === this.userId) this.#company.memberChats.setOpen(undefined);
	}
}
