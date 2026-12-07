import { withAbortScopes } from "./abort-scope.ts";
import { explainerSpokenMatches } from "./cloud-app-kit-explainer.ts";
import {
	type CloudVoiceCall,
	type CloudVoiceChannel,
	CloudVoiceLimitReached,
	type CloudVoiceName,
	CloudVoiceUnavailable,
	type CloudVoiceUsage,
	cloudVoiceUsageFull,
	MAX_CLOUD_VOICE_TEXT_BYTES,
} from "./cloud-voice-channel.ts";

export const VOICE_LOG_MARK = "QORPERA-VOICE ";
export const VOICE_COMMAND_MAX_BYTES = 16_384;
export const VOICE_LINE_MAX_BYTES = 256 * 1024;
export const VOICE_USAGE_MS = 10_000;
export const VOICE_OFFER_MS = 40_000;
export const VOICE_CONNECTED_MS = 30_000;
export const VOICE_SPEAK_MS = 45_000;
export const VOICE_TURN_MS = 20_000;
export const VOICE_ENCODE_MS = 90_000;
export const VOICE_FINISHING_SECONDS = 20;
export const VOICE_TRIES = 3;
export const VOICE_SHOWN_CHARS = 200;

export type VoiceLogLine = Readonly<Record<string, unknown>>;

export interface NarrationCaption {
	readonly hash: string;
	readonly text: string;
}

export interface NarrationSilentCaption {
	readonly caption: string;
	readonly said: string;
}

export class NarrationVoiceUnavailable extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(reason);
		this.reason = reason;
	}
}

export class NarrationVoiceLimit extends Error {
	readonly limit = true;
}

export function narrationPause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const stop = (): void => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", stop);
			resolve();
		}, ms);
		signal.addEventListener("abort", stop, { once: true });
	});
}

export function narrationPlain(text: unknown, max = 300): string {
	const flat = String(text)
		.replace(/[\0-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	const chars = [...flat];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

export function narrateSpokenLine(caption: string): string {
	let open = true;
	const quoted = caption.replace(/"/g, () => {
		const mark = open ? "“" : "”";
		open = !open;
		return mark;
	});
	return `Speak exactly this line and nothing else: "${quoted}"`;
}

export function narrationEndedReason(line: VoiceLogLine | undefined): string | undefined {
	return line && "ended" in line ? narrationPlain(line.ended) : undefined;
}

export function narrationScriptCommand(
	work: string,
	file: string,
	script: string,
	then: string,
	delimiter: string,
	errorMessages: { readonly delimiter: string; readonly bound: string },
): string {
	if (script.split("\n").includes(delimiter)) throw new Error(errorMessages.delimiter);
	const command = `mkdir -p ${work} && cat > ${work}/${file} <<'${delimiter}' && ${then}\n${script.endsWith("\n") ? script : `${script}\n`}${delimiter}\n`;
	if (Buffer.byteLength(command, "utf8") > VOICE_COMMAND_MAX_BYTES) throw new Error(errorMessages.bound);
	return command;
}

export function narrationAnswerHandoverCommand(work: string, answerSdp: string, tooLargeMessage: string): string {
	const answer = answerSdp.endsWith("\n") ? answerSdp : `${answerSdp}\n`;
	const handover = `mkdir -p ${work} && printf '%s' '${Buffer.from(answer, "utf8").toString("base64")}' | base64 -d > ${work}/answer.sdp.part && mv -f ${work}/answer.sdp.part ${work}/answer.sdp`;
	if (Buffer.byteLength(handover, "utf8") > VOICE_COMMAND_MAX_BYTES) {
		throw new NarrationVoiceUnavailable(tooLargeMessage);
	}
	return handover;
}

export interface NarrationCommandPage {
	readonly output: string;
	readonly nextOffset: number;
	readonly totalBytes: number;
	readonly ended: boolean;
	readonly exitCode?: number | null;
	readonly mounted?: boolean;
	readonly why?: string;
	readonly heldBack?: string;
}

export interface NarrationCommandWatcherState {
	offset: number;
	partial: string;
	done: boolean;
	exitCode: number | null;
	mounted: boolean;
	why: string | undefined;
	heldBack: string | undefined;
	said: string;
	rawOverflow: boolean;
}

export interface NarrationCommandWatcher {
	readonly lines: readonly VoiceLogLine[];
	readonly state: NarrationCommandWatcherState;
	rawText(): string;
	until(find: (line: VoiceLogLine) => boolean, end: number): Promise<VoiceLogLine | undefined>;
	look(): Promise<void>;
	finish(end: number): Promise<void>;
}

export function createNarrationCommandWatcher(options: {
	readonly readPage: (offset: number, until: number) => Promise<NarrationCommandPage | undefined>;
	readonly initialPage?: NarrationCommandPage;
	readonly now: () => number;
	readonly pollMs: number;
	readonly lookMs: number;
	readonly signal: AbortSignal;
	readonly captureRaw?: boolean;
	readonly maxRawBytes?: number;
}): NarrationCommandWatcher {
	const { readPage, now, pollMs, lookMs, signal } = options;
	const captureRaw = options.captureRaw === true;
	const maxRawBytes = options.maxRawBytes ?? 12 * 1024 * 1024;
	const lines: VoiceLogLine[] = [];
	const rawChunks: string[] = [];
	let rawBytes = 0;
	const state: NarrationCommandWatcherState = {
		offset: 0,
		partial: "",
		done: false,
		exitCode: null,
		mounted: false,
		why: undefined,
		heldBack: undefined,
		said: "",
		rawOverflow: false,
	};

	const takeLine = (line: string): void => {
		if (!line.startsWith(VOICE_LOG_MARK)) {
			if (line.trim()) state.said = narrationPlain(`${state.said} ${line}`.slice(-600));
			return;
		}
		try {
			const parsed = JSON.parse(line.slice(VOICE_LOG_MARK.length)) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) lines.push(parsed as VoiceLogLine);
		} catch {
			return;
		}
	};

	const ingest = (page: NarrationCommandPage): void => {
		if (page.mounted) state.mounted = true;
		if (page.why !== undefined) state.why = page.why;
		if (page.heldBack !== undefined) state.heldBack = page.heldBack;
		state.offset = page.nextOffset;
		if (page.exitCode !== undefined) state.exitCode = page.exitCode;
		if (captureRaw) {
			if (page.output && !state.rawOverflow) {
				const bytes = Buffer.byteLength(page.output, "utf8");
				if (rawBytes + bytes > maxRawBytes) {
					state.rawOverflow = true;
					rawChunks.length = 0;
				} else {
					rawChunks.push(page.output);
					rawBytes += bytes;
				}
			}
			if (page.ended && state.offset >= page.totalBytes && page.heldBack === undefined) {
				state.done = true;
			}
			return;
		}
		if (page.output) {
			const combined = state.partial ? state.partial + page.output : page.output;
			let start = 0;
			for (;;) {
				const at = combined.indexOf("\n", start);
				if (at < 0) break;
				takeLine(combined.slice(start, at));
				start = at + 1;
			}
			state.partial = start > 0 ? combined.slice(start) : combined;
			if (Buffer.byteLength(state.partial) > VOICE_LINE_MAX_BYTES) state.partial = "";
		}
		if (page.ended && state.offset >= page.totalBytes && page.heldBack === undefined) {
			if (state.partial) takeLine(state.partial);
			state.partial = "";
			state.done = true;
		}
	};

	if (options.initialPage) ingest(options.initialPage);

	const poll = async (until: number): Promise<boolean> => {
		if (state.done) return false;
		const page = await readPage(state.offset, until);
		if (!page) return false;
		ingest(page);
		return page.output !== "";
	};

	const until = async (find: (line: VoiceLogLine) => boolean, end: number): Promise<VoiceLogLine | undefined> => {
		for (;;) {
			const found = lines.find(find);
			if (found) return found;
			if (state.done || now() >= end) return undefined;
			if (!(await poll(end))) await narrationPause(Math.max(1, Math.min(pollMs, end - now())), signal);
		}
	};

	const look = async (): Promise<void> => {
		const end = now() + lookMs;
		while (!state.done && now() < end && (await poll(end)));
	};

	const finish = async (end: number): Promise<void> => {
		while (!state.done && now() < end) {
			if (!(await poll(end))) await narrationPause(Math.max(1, Math.min(pollMs, end - now())), signal);
		}
	};

	return {
		lines,
		state,
		rawText: () => (state.rawOverflow ? "" : rawChunks.join("")),
		until,
		look,
		finish,
	};
}

export type NarrationPeerBatchOutcome<TCaption extends NarrationCaption> =
	| {
			readonly status: "open_failed";
			readonly limitReached: boolean;
			readonly reason: string;
			readonly usage: CloudVoiceUsage | undefined;
			readonly peerEnded: string | undefined;
	  }
	| {
			readonly status: "completed";
			readonly kept: readonly { readonly turn: number; readonly caption: TCaption }[];
			readonly silent: readonly NarrationSilentCaption[];
			readonly limitMet: boolean;
			readonly callEnded: string | undefined;
			readonly peerEnded: string | undefined;
			readonly usage: CloudVoiceUsage | undefined;
	  };

export async function runNarrationPeerSession<TCaption extends NarrationCaption>(options: {
	readonly peer: NarrationCommandWatcher;
	readonly voice: Pick<CloudVoiceChannel, "open" | "usage">;
	readonly voiceName?: CloudVoiceName;
	readonly captions: readonly TCaption[];
	readonly work: string;
	readonly startAnswer: (handoverCommand: string) => Promise<void>;
	readonly stopPeer: () => Promise<string | undefined>;
	readonly reserveMs: number;
	readonly left: () => number;
	readonly by: (ms: number) => number;
	readonly usageNow: () => Promise<CloudVoiceUsage | undefined>;
	readonly initialUsage: CloudVoiceUsage | undefined;
	readonly signal: AbortSignal;
	readonly messages: {
		readonly noOfferPrefix: string;
		readonly answerTooLarge: string;
		readonly notConnectedPrefix: string;
		readonly callEnded: string;
	};
}): Promise<NarrationPeerBatchOutcome<TCaption>> {
	const { peer, voice, work, startAnswer, stopPeer, reserveMs, left, by, usageNow, initialUsage, signal, messages } =
		options;
	const kept: { readonly turn: number; readonly caption: TCaption }[] = [];
	const silent: NarrationSilentCaption[] = [];
	let call: CloudVoiceCall | undefined;
	let peerStopped = false;
	let peerEnded: string | undefined;
	let callEnded: string | undefined;
	let limitMet = false;
	let heard = 0;
	let unanswered = false;

	const turnsPrinted = () =>
		peer.lines.reduce((most, line) => (typeof line.turn === "number" ? Math.max(most, line.turn) : most), 0);
	const unasked = (): void => {
		if (kept.at(-1)?.turn === heard) kept.pop();
		callEnded ??= "the recorder heard a turn that was not asked for";
	};
	const stopOnce = async (): Promise<void> => {
		if (peerStopped) return;
		peerStopped = true;
		peerEnded = await stopPeer();
	};

	try {
		try {
			const offer = await peer.until(
				(line) => typeof line.offer === "string" || "ended" in line,
				by(VOICE_OFFER_MS),
			);
			if (typeof offer?.offer !== "string") {
				const reason = narrationEndedReason(offer);
				throw new NarrationVoiceUnavailable(`${messages.noOfferPrefix}${reason ? ` (${reason})` : ""}`);
			}
			try {
				call = await voice.open(
					{ offerSdp: offer.offer, ...(options.voiceName ? { voice: options.voiceName } : {}) },
					signal,
				);
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof CloudVoiceLimitReached) throw new NarrationVoiceLimit();
				throw new NarrationVoiceUnavailable(
					error instanceof CloudVoiceUnavailable
						? "no voice call can be placed in this run"
						: "the voice call could not be placed",
				);
			}
			const handover = narrationAnswerHandoverCommand(work, call.answerSdp, messages.answerTooLarge);
			await startAnswer(handover);
			const connected = await peer.until(
				(line) => line.connected === true || "ended" in line,
				by(VOICE_CONNECTED_MS),
			);
			if (connected?.connected !== true) {
				const reason = narrationEndedReason(connected);
				throw new NarrationVoiceUnavailable(`${messages.notConnectedPrefix}${reason ? ` (${reason})` : ""}`);
			}
		} catch (error) {
			if (!(error instanceof NarrationVoiceUnavailable) && !(error instanceof NarrationVoiceLimit)) throw error;
			await call?.close().catch(() => undefined);
			call = undefined;
			await stopOnce();
			const after = await usageNow();
			const limitReached = error instanceof NarrationVoiceLimit || cloudVoiceUsageFull(after) !== undefined;
			return {
				status: "open_failed",
				limitReached,
				reason: error instanceof NarrationVoiceUnavailable ? error.reason : "",
				usage: after,
				peerEnded,
			};
		}

		batch: for (const caption of options.captions) {
			if (signal.aborted || left() < reserveMs) break;
			const spokenPrompt = narrateSpokenLine(caption.text);
			if (Buffer.byteLength(spokenPrompt, "utf8") > MAX_CLOUD_VOICE_TEXT_BYTES) {
				silent.push({ caption: narrationPlain(caption.text, VOICE_SHOWN_CHARS), said: "" });
				continue;
			}
			let said = "";
			for (let attempt = 1; attempt <= VOICE_TRIES; attempt++) {
				if (signal.aborted || left() < reserveMs) break batch;
				await peer.look();
				if (turnsPrinted() > heard) {
					unasked();
					break batch;
				}
				try {
					const activeCall = call;
					said = (
						await withAbortScopes(
							[signal],
							(speakSignal) => activeCall.speak(spokenPrompt, speakSignal),
							Math.max(1, Math.min(VOICE_SPEAK_MS, left())),
						)
					).transcript;
				} catch (error) {
					signal.throwIfAborted();
					limitMet = error instanceof CloudVoiceLimitReached;
					callEnded = messages.callEnded;
					unanswered = true;
					break batch;
				}
				heard += 1;
				const turn = heard;
				const recorded = await peer.until((line) => line.turn === turn || "ended" in line, by(VOICE_TURN_MS));
				if (recorded?.turn !== turn) {
					callEnded =
						recorded && "ended" in recorded ? "the recorder ended" : "a recording did not arrive in time";
					break batch;
				}
				if (explainerSpokenMatches(caption.text, said)) {
					kept.push({ turn, caption });
					break;
				}
				if (attempt === VOICE_TRIES) {
					silent.push({
						caption: narrationPlain(caption.text, VOICE_SHOWN_CHARS),
						said: narrationPlain(said, VOICE_SHOWN_CHARS),
					});
				}
			}
		}
	} finally {
		await call?.close().catch(() => undefined);
		call = undefined;
		await stopOnce();
	}

	if (turnsPrinted() > heard + (unanswered ? 1 : 0)) unasked();
	const usage = callEnded ? await usageNow() : initialUsage;
	if (callEnded && cloudVoiceUsageFull(usage)) limitMet = true;

	return {
		status: "completed",
		kept,
		silent,
		limitMet,
		callEnded,
		peerEnded,
		usage,
	};
}
