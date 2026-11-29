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
import { pictureSha256 } from "../ui/picture-file.ts";
import { t } from "../ui/preferences.ts";
import { Store } from "./state.ts";

/* A member's chats with the other members of the company (Jonas, 10 Nov 2026: "a contact for the members I work with
 * that's a direct way to message and communicate with my friends im building with"). The list (one entry per other
 * member: unread, last online, the newest message) is the company's state, read on every hint and on the clock. A
 * message shows at once and is sent behind it; one that could not be sent stays, to be sent again or dropped.
 *
 * The messages a chat shows are always one whole run of it, from the oldest one shown to its newest, and every read
 * brings that whole run again (on a hint, on the clock, after a send): a message taken back, however old, loses its
 * words, and no hole ever stands between two messages. Nothing but a read puts a message among them: a sent message
 * waits after them until a read brings it, and one taken back changes only where it already stands. A chat off screen
 * keeps its draft and what is still to send, not its messages: it is read whole when it opens again.
 *
 * Where the member keeps each contact in their rail, and which they hid, comes with the list too. A place is drawn
 * the moment it is made and kept by the cloud behind it; while one is on its way, a list read from before it is not
 * taken, so the row never jumps back and forth. */

/** A message this browser wrote: on its way, refused, or sent and not yet in a read of the chat. */
export interface OutgoingMemberMessage {
	readonly clientMessageId: string;
	readonly text: string;
	readonly files?: readonly File[];
	readonly uploaded?: readonly string[];
	readonly createdAt: string;
	/** Why it was not sent. It stays until it is sent again or dropped. */
	readonly failed?: string;
	/** Sent: the message as the cloud answered it. It stands here, after the chat's messages, until a read of the chat
	 * reaches its place: the messages themselves only ever come from a read, so nothing is put among them by guess. It
	 * is the same message all the while: it can be taken back as any other. */
	readonly sent?: MemberMessage;
}

export interface MemberChatThread {
	/** Oldest first: one whole run of the chat, up to its newest message. */
	readonly messages: readonly MemberMessage[];
	/** There are messages before the first one here. */
	readonly hasMore: boolean;
	/** The chat was read at least once. */
	readonly loaded: boolean;
	readonly loading: boolean;
	readonly loadingEarlier: boolean;
	readonly error?: string;
	/** The newest message this member has seen, and the newest the other member has. */
	readonly readSeq: number;
	readonly theirReadSeq: number;
	readonly outgoing: readonly OutgoingMemberMessage[];
	readonly draft: string;
	readonly attachments: readonly File[];
	/** Why the last send or take-back did not go through, until the next one. */
	readonly notice?: string;
}

export interface MemberChatsHost {
	readonly profileId: string;
	readonly userId: string;
	calls(): MemberChatCalls;
	/** This member is in the company with someone to write to, and the company is open here. */
	available(): boolean;
	/** Whether someone is looking at this tab. */
	visible(): boolean;
	summaries(): Readonly<Record<string, MemberChatSummary>> | undefined;
	/** `placing`, with a list the cloud answered: whether it keeps contacts' places (20260930717000). */
	setSummaries(next: Readonly<Record<string, MemberChatSummary>>, placing?: boolean): void;
	/** The cloud has no member chats (before migration 20260930715000): the rail shows none. */
	setUnavailable(): void;
	/** A place the member made was not kept: the rail says so, and shows what the cloud has. */
	placeFailed(): void;
	/** The cloud kept the places the member made: what counts as the member's own changes has changed. */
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

/** How many reads one refresh of a chat may take to reach the oldest message shown (2,000 messages). Past that the
 * chat starts at what was read: it shows less, never a hole. */
const RUN_READS = 10;

/** The sends that messages just read do not account for. A message of this browser's that a read holds (the cloud
 * names each of the member's own by the id it was sent with) is among the chat's messages now, whatever became of its
 * send's answer: still on its way, or lost. It no longer waits after them. */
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
	/** The newest read of each chat: an older answer never replaces a newer one. */
	readonly #reads = new Map<string, number>();
	/** Each chat's sends go one after the other, so they land in the order written. */
	readonly #sending = new Map<string, Promise<unknown>>();
	#listReads = 0;
	/** Places on their way to the cloud, one after the other, and how many. */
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

	/** One chat's messages, draft and sends. Kept while the company is open, so a draft survives a look elsewhere. */
	thread(userId: string): Store<MemberChatThread> {
		const key = userId.toLowerCase();
		let store = this.#threads.get(key);
		if (!store) {
			store = new Store<MemberChatThread>(EMPTY);
			this.#threads.set(key, store);
		}
		return store;
	}

	/** The chat on screen, if any: it is read now, kept up to date, and marked read while someone looks. The chat that
	 * leaves the screen keeps its draft and what is still to send, and lets its messages go: what it shows when it
	 * opens again is read then, so nothing taken back meanwhile is ever shown. */
	setOpen(userId: string | undefined): void {
		const next = userId?.toLowerCase();
		if (next === this.#open) return;
		const previous = this.#open;
		this.#open = next;
		if (previous) {
			// A read of it still on its way is not waited for.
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

	/** Messages waiting for this member, over all chats. */
	unread(): number {
		return Object.values(this.#host.summaries() ?? {}).reduce((sum, chat) => sum + chat.unread, 0);
	}

	/** The cloud said a chat of this member's changed: the list, and the open chat, are read again. Hints about one
	 * change arrive together (the message, then the read mark it moved). */
	hinted(): void {
		if (this.#stopped || this.#paused || this.#hintTimer) return;
		this.#hintTimer = setTimeout(() => {
			this.#hintTimer = undefined;
			void this.poll();
		}, 150);
	}

	/** The clock's read, and a hint's: the list, and the open chat whole. A hint can be missed (and a browser that
	 * listens the old way gets none), so whatever a hint would have brought (a new message, one taken back, the other
	 * member's look) shows no later than the next turn of the clock. */
	async poll(): Promise<void> {
		if (this.#stopped || this.#paused) return;
		await Promise.all([this.refresh(), this.#open ? this.load(this.#open) : undefined]);
	}

	/** Reads the list again. */
	async refresh(): Promise<void> {
		if (this.#stopped || this.#paused || !this.#host.available()) return;
		const version = ++this.#listReads;
		try {
			const list = await this.#host.calls().list();
			// A place on its way is drawn already, and this list may be from before it: the place's own answer is the
			// list that counts.
			if (this.#stopped || version !== this.#listReads || this.#placesPending) return;
			this.#take(list);
		} catch (error) {
			if (this.#stopped || version !== this.#listReads) return;
			if (error instanceof CloudRpcError && error.missing) this.#host.setUnavailable();
		}
	}

	/** A list the cloud answered becomes the list shown. */
	#take(list: MemberChatList): void {
		const next: Record<string, MemberChatSummary> = {};
		for (const chat of list.chats) {
			// The chat on screen, in front of someone, is read: its count never flashes up between the hint and the mark.
			const seen = chat.userId === this.#open && this.#host.visible() && this.thread(chat.userId).get().loaded;
			next[chat.userId] = seen ? { ...chat, unread: 0 } : chat;
		}
		this.#host.setSummaries(next, list.placing);
		// The list's read marks are newer than a chat's own, or as new: "Seen" follows them without a read of the chat.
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

	/** Places contacts in this member's own rail: where each stands, and whether it is hidden. Drawn at once and kept
	 * by the cloud behind it, one change after the other; a change that is not kept is said in the rail, and the rail
	 * shows what the cloud has. */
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
		// A list read that is on its way says nothing of this change: it is not taken.
		++this.#listReads;
		this.#placesPending++;
		const run = async () => {
			let answer: MemberChatList | undefined;
			let failed = false;
			try {
				// The cloud takes so many at once; a bigger change goes in parts, each answering the list.
				for (let start = 0; start < sent.length && !this.#stopped; start += MEMBER_CONTACT_PLACES_MAX)
					answer = await this.#host.calls().place(sent.slice(start, start + MEMBER_CONTACT_PLACES_MAX));
			} catch {
				failed = true;
			}
			this.#placesPending--;
			if (this.#stopped) return;
			// Reads sent while this was on its way may be from before it.
			++this.#listReads;
			if (failed) this.#host.placeFailed();
			else this.#host.placed?.();
			if (this.#placesPending) return;
			// The last change's answer is the list as it stands. After a failure the list is read again: it shows what
			// the cloud kept, and whether it keeps places at all.
			if (answer && !failed) this.#take(answer);
			else await this.refresh();
		};
		this.#places = this.#places.then(run, run);
	}

	/** One whole run of the chat, read now: its newest messages back to `floor`, the oldest message shown, or its
	 * newest page when nothing is shown yet. The first read asks for what is shown and a little more; when more than
	 * that is new it reads on backwards until it reaches `floor`, so the run has no hole. */
	async #run(key: string, shown: number, floor: number | undefined): Promise<MemberChatPage> {
		const calls = this.#host.calls();
		const newest = await calls.read(
			key,
			undefined,
			floor === undefined ? MEMBER_CHAT_PAGE : Math.min(MEMBER_CHAT_READ_MAX, shown + 10),
		);
		let messages = newest.messages;
		let hasMore = newest.hasMore;
		for (let reads = 1; floor !== undefined && hasMore && reads < RUN_READS; reads++) {
			const first = messages[0];
			if (!first || first.seq <= floor) break;
			const earlier = await calls.read(key, first.seq, MEMBER_CHAT_READ_MAX);
			messages = [...earlier.messages, ...messages];
			hasMore = earlier.hasMore && earlier.messages.length > 0;
		}
		// No further back than what was shown: the chat keeps its place, and "Show earlier messages" its meaning.
		const run = floor === undefined ? messages : messages.filter((message) => message.seq >= floor);
		return { ...newest, messages: run, hasMore: hasMore || run.length < messages.length };
	}

	/** Reads the chat again, whole: every message it shows (or its newest page, when it shows none yet) and both read
	 * marks. What it showed is replaced, never added to. */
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
				// Earlier messages read in meanwhile ("Show earlier messages") end right where this run starts, when it
				// starts at the oldest message that was shown: then they stay. A run that did not reach that far back
				// (more was new than it reads in one go) starts the chat over: joined, the two would leave a hole.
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
					// A send the run holds is among the messages now. A sent one whose place the run reaches without
					// holding it stands before the oldest message shown. Neither waits after the messages any more.
					outgoing: stillOutgoing(thread.outgoing, run.messages).filter(
						(item) => !item.sent || item.sent.seq > newest,
					),
				};
			});
			this.seen();
		} catch (error) {
			if (this.#stopped || this.#reads.get(key) !== version) return;
			if (error instanceof CloudRpcError && error.missing) this.#host.setUnavailable();
			// A chat already on screen keeps what it shows; the next hint or the clock reads again.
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

	/** Reads the page before the oldest message shown. */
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
				// The chat left the screen or starts elsewhere now: this page no longer joins it.
				if (now.messages[0]?.seq !== first.seq) return { loadingEarlier: false };
				return {
					messages: [...page.messages, ...now.messages],
					hasMore: page.hasMore,
					loadingEarlier: false,
					// A send whose answer was lost may stand on this page: then it waits after the messages no more.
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

	/** Sends the words to the member. The message shows at once; false when there was nothing to send. */
	send(userId: string, text: string, files: readonly File[] = []): boolean {
		const key = userId.toLowerCase();
		const body = text.trim();
		if (this.#stopped || (!body && !files.length) || !this.#host.available()) return false;
		const store = this.thread(key);
		if (body && new TextEncoder().encode(body).length > MEMBER_MESSAGE_MAX_BYTES) {
			store.set({ notice: t("This message is too long to send. Send it in parts.") });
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

	/** Tries a message that was not sent once more: the same message, so one that did arrive is not sent twice. */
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

	/** Drops a message that was not sent. */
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
					// A read that came before this answer (a hint's) already reaches its place: it is among the messages
					// shown, and stands nowhere twice. (Such a read also takes it off this list itself.)
					const newest = thread.messages[thread.messages.length - 1]?.seq ?? 0;
					if (thread.loaded && newest >= message.seq)
						return { outgoing: thread.outgoing.filter((item) => item.clientMessageId !== clientMessageId) };
					// Sent. It keeps its place after the chat's messages until a read brings it among them.
					return {
						outgoing: thread.outgoing.map((item) =>
							item.clientMessageId === clientMessageId ? { ...item, sent: message } : item,
						),
					};
				});
				// The chat is read whole again: the message takes its place among the others, after whatever came since
				// the last read. A chat off screen is read when it opens.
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
		this.#sending.set(key, queued);
	}

	/** Takes back a message of this member's own: its words go for both. */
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
			// Only where it stands: among the messages shown, or after them while it waits for a read. An answer that
			// comes after the chat was opened again further down puts nothing above them.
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

	/** The open chat is in front of someone: what it shows is read. The rail's count goes at once; the cloud is told,
	 * and the other member then sees "Seen". Only the other member's messages need a mark: this member's own are never
	 * unread to them, and writing moves no mark. */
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
					// Not marked: the mark steps back, so the next look tries again, and the list says what is so.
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
		queueMicrotask(() => {
			for (const store of this.#threads.values()) store.dispose();
		});
	}
}
