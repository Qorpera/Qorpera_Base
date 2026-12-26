import { holdsClaudeKey } from "../cloud/claude-key-text.ts";
import { CloudRpcError } from "../cloud/client.ts";
import {
	MEMBER_CHAT_PAGE,
	MEMBER_CHAT_READ_MAX,
	MEMBER_CONTACT_PLACES_MAX,
	MEMBER_MESSAGE_MAX_BYTES,
	type MemberChatCalls,
	type MemberChatList,
	type MemberChatPage,
	type MemberChatSummary,
	type MemberContactPlacing,
	type MemberMessage,
	type MemberMessageImage,
	type MemberMessageImageInput,
	memberChatImageName,
} from "../cloud/member-chats.ts";
import { type SessionAttachmentProblem, sessionAttachmentProblem } from "../cloud/session-attachments.ts";
import { claudeKeyInText } from "../ui/claude-words.ts";
import { pictureSha256 } from "../ui/picture-file.ts";
import { t } from "../ui/preferences.ts";
import { Store } from "./state.ts";

export interface OutgoingMemberMessage {
	readonly clientMessageId: string;
	readonly text: string;
	readonly files?: readonly File[];
	readonly uploaded?: readonly string[];
	readonly createdAt: string;
	readonly failed?: string;
	readonly sent?: MemberMessage;
}

export interface MemberChatThread {
	readonly messages: readonly MemberMessage[];
	readonly hasMore: boolean;
	readonly loaded: boolean;
	readonly loading: boolean;
	readonly loadingEarlier: boolean;
	readonly error?: string;
	readonly readSeq: number;
	readonly theirReadSeq: number;
	readonly outgoing: readonly OutgoingMemberMessage[];
	readonly draft: string;
	readonly attachments: readonly File[];
	readonly notice?: string;
}

export interface MemberChatsHost {
	readonly profileId: string;
	readonly userId: string;
	calls(): MemberChatCalls;
	available(): boolean;
	visible(): boolean;
	summaries(): Readonly<Record<string, MemberChatSummary>> | undefined;
	setSummaries(next: Readonly<Record<string, MemberChatSummary>>, placing?: boolean): void;
	setUnavailable(): void;
	placeFailed(): void;
	placed?(): void;
}

const EMPTY: MemberChatThread = {
	messages: [],
	hasMore: false,
	loaded: false,
	loading: false,
	loadingEarlier: false,
	readSeq: 0,
	theirReadSeq: 0,
	outgoing: [],
	draft: "",
	attachments: [],
};

export function memberChatAttachmentProblemText(problem: SessionAttachmentProblem): string {
	return problem === "type"
		? t("Choose PNG, JPEG, GIF or WebP images.")
		: problem === "size"
			? t("Choose up to 5 images totaling no more than 8 MiB.")
			: t("Choose nonempty image files.");
}

const RUN_READS = 10;

function stillOutgoing(
	outgoing: readonly OutgoingMemberMessage[],
	read: readonly MemberMessage[],
): readonly OutgoingMemberMessage[] {
	const own = new Set(read.map((message) => message.clientMessageId));
	return outgoing.some((item) => own.has(item.clientMessageId))
		? outgoing.filter((item) => !own.has(item.clientMessageId))
		: outgoing;
}

function sendProblem(error: unknown): string {
	if (error instanceof CloudRpcError && error.denied) return t("You can no longer write to this member.");
	return t("Not sent. Check your connection and try again.");
}

export class MemberChats {
	readonly #host: MemberChatsHost;
	readonly #threads = new Map<string, Store<MemberChatThread>>();
	readonly #reads = new Map<string, number>();
	readonly #sending = new Map<string, Promise<unknown>>();
	#listReads = 0;
	#places: Promise<unknown> = Promise.resolve();
	#placesPending = 0;
	#open: string | undefined;
	#stopped = false;
	#paused = false;
	#hintTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(host: MemberChatsHost) {
		this.#host = host;
	}

	// WHY: Parked company controllers pause member-chat timers and clear the open thread while keeping drafts intact.
	pause(): void {
		if (this.#stopped || this.#paused) return;
		this.#paused = true;
		clearTimeout(this.#hintTimer);
		this.#hintTimer = undefined;
		this.setOpen(undefined);
	}

	resume(): void {
		if (this.#stopped || !this.#paused) return;
		this.#paused = false;
	}

	thread(userId: string): Store<MemberChatThread> {
		const key = userId.toLowerCase();
		let store = this.#threads.get(key);
		if (!store) {
			store = new Store<MemberChatThread>(EMPTY);
			this.#threads.set(key, store);
		}
		return store;
	}

	setOpen(userId: string | undefined): void {
		const next = userId?.toLowerCase();
		if (next === this.#open) return;
		const previous = this.#open;
		this.#open = next;
		if (previous) {
			this.#reads.set(previous, (this.#reads.get(previous) ?? 0) + 1);
			this.thread(previous).set({
				messages: [],
				hasMore: false,
				loaded: false,
				loading: false,
				loadingEarlier: false,
				error: undefined,
			});
		}
		if (next) void this.load(next);
	}

	get open(): string | undefined {
		return this.#open;
	}

	unread(): number {
		return Object.values(this.#host.summaries() ?? {}).reduce((sum, chat) => sum + chat.unread, 0);
	}

	hinted(): void {
		if (this.#stopped || this.#paused || this.#hintTimer) return;
		this.#hintTimer = setTimeout(() => {
			this.#hintTimer = undefined;
			void this.poll();
		}, 150);
	}

	async poll(): Promise<void> {
		if (this.#stopped || this.#paused) return;
		await Promise.all([this.refresh(), this.#open ? this.load(this.#open) : undefined]);
	}

	async refresh(): Promise<void> {
		if (this.#stopped || this.#paused || !this.#host.available()) return;
		const version = ++this.#listReads;
		try {
			const list = await this.#host.calls().list();
			if (this.#stopped || version !== this.#listReads || this.#placesPending) return;
			this.#take(list);
		} catch (error) {
			if (this.#stopped || version !== this.#listReads) return;
			if (error instanceof CloudRpcError && error.missing) this.#host.setUnavailable();
		}
	}

	#take(list: MemberChatList): void {
		const next: Record<string, MemberChatSummary> = {};
		for (const chat of list.chats) {
			const seen = chat.userId === this.#open && this.#host.visible() && this.thread(chat.userId).get().loaded;
			next[chat.userId] = seen ? { ...chat, unread: 0 } : chat;
		}
		this.#host.setSummaries(next, list.placing);
		for (const chat of list.chats) {
			const store = this.#threads.get(chat.userId);
			const thread = store?.get();
			if (store && thread && (chat.readSeq > thread.readSeq || chat.theirReadSeq > thread.theirReadSeq))
				store.set({
					readSeq: Math.max(thread.readSeq, chat.readSeq),
					theirReadSeq: Math.max(thread.theirReadSeq, chat.theirReadSeq),
				});
		}
	}

	place(changes: readonly MemberContactPlacing[]): void {
		const summaries = this.#host.summaries();
		if (this.#stopped || !summaries || !this.#host.available()) return;
		const next = { ...summaries };
		const sent: MemberContactPlacing[] = [];
		for (const change of changes) {
			const userId = change.userId.toLowerCase();
			const chat = next[userId];
			if (!chat) continue;
			const { hidden: _hidden, ...rest } = chat;
			next[userId] = { ...rest, place: change.place, ...(change.hidden ? { hidden: true as const } : {}) };
			sent.push({ userId, place: change.place, hidden: change.hidden });
		}
		if (!sent.length) return;
		this.#host.setSummaries(next);
		++this.#listReads;
		this.#placesPending++;
		const run = async () => {
			let answer: MemberChatList | undefined;
			let failed = false;
			try {
				for (let start = 0; start < sent.length && !this.#stopped; start += MEMBER_CONTACT_PLACES_MAX)
					answer = await this.#host.calls().place(sent.slice(start, start + MEMBER_CONTACT_PLACES_MAX));
			} catch {
				failed = true;
			}
			this.#placesPending--;
			if (this.#stopped) return;
			++this.#listReads;
			if (failed) this.#host.placeFailed();
			else this.#host.placed?.();
			if (this.#placesPending) return;
			if (answer && !failed) this.#take(answer);
			else await this.refresh();
		};
		this.#places = this.#places.then(run, run);
	}

	async #run(key: string, shown: number, floor: number | undefined): Promise<MemberChatPage> {
		const calls = this.#host.calls();
		const newest = await calls.read(
			key,
			undefined,
			floor === undefined ? MEMBER_CHAT_PAGE : Math.min(MEMBER_CHAT_READ_MAX, shown + 10),
		);
		const chunks: (readonly MemberMessage[])[] = [newest.messages];
		let first = newest.messages[0];
		let hasMore = newest.hasMore;
		for (let reads = 1; floor !== undefined && hasMore && reads < RUN_READS; reads++) {
			if (!first || first.seq <= floor) break;
			const earlier = await calls.read(key, first.seq, MEMBER_CHAT_READ_MAX);
			if (earlier.messages.length > 0) {
				chunks.push(earlier.messages);
				first = earlier.messages[0];
			}
			hasMore = earlier.hasMore && earlier.messages.length > 0;
		}
		const messages = chunks.length === 1 ? newest.messages : chunks.reverse().flat();
		const run = floor === undefined ? messages : messages.filter((message) => message.seq >= floor);
		return { ...newest, messages: run, hasMore: hasMore || run.length < messages.length };
	}

	async load(userId: string): Promise<void> {
		const key = userId.toLowerCase();
		if (this.#stopped || !this.#host.available()) return;
		const store = this.thread(key);
		const version = (this.#reads.get(key) ?? 0) + 1;
		this.#reads.set(key, version);
		const before = store.get();
		if (!before.loaded) store.set({ loading: true, error: undefined });
		const floor = before.loaded ? before.messages[0]?.seq : undefined;
		try {
			const run = await this.#run(key, before.messages.length, floor);
			if (this.#stopped || this.#reads.get(key) !== version) return;
			store.set((thread) => {
				const reaches = floor !== undefined && run.messages[0]?.seq === floor;
				const earlier = reaches ? thread.messages.filter((message) => message.seq < floor) : [];
				const newest = run.messages[run.messages.length - 1]?.seq ?? 0;
				return {
					messages: [...earlier, ...run.messages],
					hasMore: earlier.length ? thread.hasMore : run.hasMore,
					loaded: true,
					loading: false,
					error: undefined,
					readSeq: Math.max(thread.readSeq, run.readSeq),
					theirReadSeq: Math.max(thread.theirReadSeq, run.theirReadSeq),
					outgoing: stillOutgoing(thread.outgoing, run.messages).filter(
						(item) => !item.sent || item.sent.seq > newest,
					),
				};
			});
			this.seen();
		} catch (error) {
			if (this.#stopped || this.#reads.get(key) !== version) return;
			if (error instanceof CloudRpcError && error.missing) this.#host.setUnavailable();
			store.set((thread) => ({
				loading: false,
				error: thread.loaded
					? undefined
					: error instanceof CloudRpcError && error.denied
						? t("This chat is not available.")
						: t("Could not open this chat. Check your connection."),
			}));
		}
	}

	async loadEarlier(userId: string): Promise<void> {
		const key = userId.toLowerCase();
		const store = this.thread(key);
		const thread = store.get();
		const first = thread.messages[0];
		if (this.#stopped || !this.#host.available() || !first || !thread.hasMore || thread.loadingEarlier) return;
		store.set({ loadingEarlier: true });
		try {
			const page = await this.#host.calls().read(key, first.seq);
			if (this.#stopped) return;
			store.set((now) => {
				if (now.messages[0]?.seq !== first.seq) return { loadingEarlier: false };
				return {
					messages: [...page.messages, ...now.messages],
					hasMore: page.hasMore,
					loadingEarlier: false,
					outgoing: stillOutgoing(now.outgoing, page.messages),
				};
			});
		} catch {
			if (!this.#stopped) store.set({ loadingEarlier: false });
		}
	}

	setDraft(userId: string, draft: string): void {
		const store = this.thread(userId);
		if (store.get().draft !== draft) store.set({ draft });
	}

	setAttachments(userId: string, attachments: readonly File[]): void {
		const store = this.thread(userId);
		const current = store.get().attachments;
		if (current.length !== attachments.length || attachments.some((file, index) => file !== current[index])) {
			store.set({ attachments: [...attachments] });
		}
	}

	send(userId: string, text: string, files: readonly File[] = []): boolean {
		const key = userId.toLowerCase();
		const body = text.trim();
		if (this.#stopped || (!body && !files.length) || !this.#host.available()) return false;
		const store = this.thread(key);
		if (body && new TextEncoder().encode(body).length > MEMBER_MESSAGE_MAX_BYTES) {
			store.set({ notice: t("This message is too long to send. Send it in parts.") });
			return false;
		}
		if (holdsClaudeKey(body)) {
			store.set({ notice: claudeKeyInText() });
			return false;
		}
		if (files.length) {
			const problem = sessionAttachmentProblem(files);
			if (problem) {
				store.set({ notice: memberChatAttachmentProblemText(problem) });
				return false;
			}
		}
		const outgoing: OutgoingMemberMessage = {
			clientMessageId: crypto.randomUUID(),
			text: body,
			...(files.length ? { files: [...files] } : {}),
			createdAt: new Date().toISOString(),
		};
		store.set((thread) => ({
			outgoing: [...thread.outgoing, outgoing],
			draft: "",
			attachments: [],
			notice: undefined,
		}));
		this.#deliver(key, outgoing.clientMessageId);
		return true;
	}

	retry(userId: string, clientMessageId: string): void {
		const key = userId.toLowerCase();
		const store = this.thread(key);
		if (
			this.#stopped ||
			!store.get().outgoing.some((item) => item.clientMessageId === clientMessageId && item.failed)
		)
			return;
		store.set((thread) => ({
			outgoing: thread.outgoing.map((item) =>
				item.clientMessageId === clientMessageId
					? {
							clientMessageId,
							text: item.text,
							...(item.files ? { files: item.files } : {}),
							...(item.uploaded ? { uploaded: item.uploaded } : {}),
							createdAt: item.createdAt,
						}
					: item,
			),
		}));
		this.#deliver(key, clientMessageId);
	}

	discard(userId: string, clientMessageId: string): void {
		const store = this.thread(userId);
		const removed = store.get().outgoing.find((item) => item.clientMessageId === clientMessageId && item.failed);
		if (!removed) return;
		store.set((thread) => ({
			outgoing: thread.outgoing.filter((item) => item.clientMessageId !== clientMessageId || !item.failed),
		}));
		if (removed.uploaded?.length)
			void this.#host
				.calls()
				.deleteImages?.(removed.uploaded)
				.catch(() => {});
	}

	#deliver(key: string, clientMessageId: string): void {
		const store = this.thread(key);
		const run = async () => {
			const outgoing = store.get().outgoing.find((item) => item.clientMessageId === clientMessageId);
			if (this.#stopped || !outgoing || outgoing.failed || outgoing.sent) return;
			try {
				const calls = this.#host.calls();
				let images: MemberMessageImageInput[] | undefined;
				if (outgoing.files?.length) {
					if (!calls.uploadImage) throw new Error("Image upload is unavailable.");
					const seen = new Set<string>();
					const uploaded = new Set(outgoing.uploaded ?? []);
					const inputs: MemberMessageImageInput[] = [];
					for (const file of outgoing.files) {
						const sha256 = await pictureSha256(file);
						if (this.#stopped) return;
						if (seen.has(sha256)) continue;
						seen.add(sha256);
						const objectName = memberChatImageName(
							this.#host.profileId,
							this.#host.userId,
							clientMessageId,
							sha256,
							file.type,
						);
						if (!uploaded.has(objectName)) {
							await calls.uploadImage(objectName, file);
							if (this.#stopped) return;
							uploaded.add(objectName);
							const nextUploaded = [...uploaded];
							store.set((thread) => ({
								outgoing: thread.outgoing.map((item) =>
									item.clientMessageId === clientMessageId ? { ...item, uploaded: nextUploaded } : item,
								),
							}));
						}
						inputs.push({ sha256, bytes: file.size, mediaType: file.type });
					}
					images = inputs;
				}
				const message = await calls.send(key, clientMessageId, outgoing.text, images);
				if (this.#stopped) return;
				store.set((thread) => {
					const newest = thread.messages[thread.messages.length - 1]?.seq ?? 0;
					if (thread.loaded && newest >= message.seq)
						return { outgoing: thread.outgoing.filter((item) => item.clientMessageId !== clientMessageId) };
					return {
						outgoing: thread.outgoing.map((item) =>
							item.clientMessageId === clientMessageId ? { ...item, sent: message } : item,
						),
					};
				});
				if (this.#open === key) void this.load(key);
				this.#summarize(key, (chat) => ({
					...chat,
					last: !chat.last || chat.last.seq <= message.seq ? message : chat.last,
				}));
			} catch (error) {
				if (this.#stopped) return;
				const missingUploads = error instanceof CloudRpcError && error.code === "P0002";
				store.set((thread) => ({
					outgoing: thread.outgoing.map((item) =>
						item.clientMessageId === clientMessageId
							? {
									clientMessageId: item.clientMessageId,
									text: item.text,
									...(item.files ? { files: item.files } : {}),
									...(!missingUploads && item.uploaded ? { uploaded: item.uploaded } : {}),
									createdAt: item.createdAt,
									failed: sendProblem(error),
								}
							: item,
					),
				}));
			}
		};
		const queued = (this.#sending.get(key) ?? Promise.resolve()).then(run, run);
		const tracked = queued.finally(() => {
			if (this.#sending.get(key) === tracked) this.#sending.delete(key);
		});
		this.#sending.set(key, tracked);
	}

	async remove(userId: string, messageId: string): Promise<void> {
		const key = userId.toLowerCase();
		const store = this.thread(key);
		if (this.#stopped || !this.#host.available()) return;
		const snapshot = store.get();
		const target =
			snapshot.messages.find((item) => item.id === messageId) ??
			snapshot.outgoing.find((item) => item.sent?.id === messageId)?.sent;
		const images = target?.images;
		try {
			const message = await this.#host.calls().remove(messageId);
			if (this.#stopped) return;
			store.set((thread) => ({
				messages: thread.messages.map((item) => (item.id === message.id ? message : item)),
				outgoing: thread.outgoing.map((item) => (item.sent?.id === message.id ? { ...item, sent: message } : item)),
				notice: undefined,
			}));
			this.#summarize(key, (chat) => (chat.last?.id === message.id ? { ...chat, last: message } : chat));
			if (images?.length) {
				void this.#host
					.calls()
					.deleteImages?.(images.map((item) => item.objectName))
					.catch(() => {});
			}
		} catch {
			if (!this.#stopped) store.set({ notice: t("Could not delete the message. Try again.") });
		}
	}

	async downloadImage(image: MemberMessageImage, signal?: AbortSignal): Promise<Blob> {
		signal?.throwIfAborted();
		const download = this.#host.calls().downloadImage;
		if (!download) throw new Error("Image download is unavailable.");
		const blob = await download(image.objectName);
		signal?.throwIfAborted();
		if (blob.size !== image.bytes || (await pictureSha256(blob)) !== image.sha256) {
			throw new Error("The image failed verification.");
		}
		signal?.throwIfAborted();
		return new Blob([blob], { type: image.mediaType });
	}

	seen(): void {
		const key = this.#open;
		if (this.#stopped || this.#paused || !key || !this.#host.visible() || !this.#host.available()) return;
		const store = this.thread(key);
		const thread = store.get();
		const newest = thread.messages[thread.messages.length - 1];
		if (!thread.loaded || !newest) return;
		if (this.#host.summaries()?.[key]?.unread) this.#summarize(key, (chat) => ({ ...chat, unread: 0 }));
		const me = this.#host.userId;
		if (!thread.messages.some((message) => message.authorUserId !== me && message.seq > thread.readSeq)) return;
		store.set({ readSeq: newest.seq });
		void this.#host
			.calls()
			.markRead(key, newest.seq)
			.then(
				(readSeq) => {
					if (!this.#stopped) store.set((now) => ({ readSeq: Math.max(now.readSeq, readSeq) }));
				},
				() => {
					if (this.#stopped) return;
					store.set((now) => (now.readSeq === newest.seq ? { readSeq: thread.readSeq } : {}));
					void this.refresh();
				},
			);
	}

	#summarize(key: string, change: (chat: MemberChatSummary) => MemberChatSummary): void {
		const summaries = this.#host.summaries();
		const chat = summaries?.[key];
		if (!summaries || !chat) return;
		this.#host.setSummaries({ ...summaries, [key]: change(chat) });
	}

	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		clearTimeout(this.#hintTimer);
		this.#hintTimer = undefined;
		this.#sending.clear();
		this.#reads.clear();
		queueMicrotask(() => {
			for (const store of this.#threads.values()) store.dispose();
		});
	}
}
