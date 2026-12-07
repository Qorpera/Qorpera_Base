import {
	effectivePhoneRecording,
	formatPhoneCardDuration,
	formatPhoneNumberDisplay,
	formatPhoneTranscriptMarkdown,
	formatPhoneTranscriptPlainText,
	isEmergencyPhoneInput,
	isPhoneCallExpandable,
	normalizeE164PhoneNumber,
	normalizeWaveformPeaks,
	PHONE_CALL_RECORDING_PEAK_COUNT,
	type PhoneCallControlAction,
	type PhoneCallRecord,
	type PhoneCallTranscriptEntry,
	type PhoneTranscriptExportRow,
	phoneCallIsExpired,
} from "@qorpera/contracts";
import { type ContextMenu, type MenuEntry, menuPoint, openContextMenu } from "./context-menu.ts";
import { button, confirmDialog, h, icon, replace } from "./dom.ts";
import { WebFileDownloads } from "./file-downloads.ts";
import { PhoneCallContextCardController, PhoneCallQuestionCardController } from "./phone-call-cards.ts";
import { t } from "./preferences.ts";

const PLAYBACK_RATES = [1, 1.5, 2] as const;

export interface PhoneCallCardCallbacks {
	readonly canControl: boolean;
	readonly memberPhoneNumber?: string | null;
	readonly onControl: (control: PhoneCallControlAction, transferPhoneNumber?: string) => Promise<void>;
	readonly onAnswerQuestion: (questionId: string, action: "send" | "skip", answer?: string) => Promise<void>;
	readonly onResolveContext: (requestId: string, decision: "approved" | "denied", context?: string) => Promise<void>;
	readonly onLoadRecording: (storagePath: string) => Promise<Blob>;
	readonly onSaveMemberPhoneNumber?: (e164: string) => Promise<void>;
}

function relativeOffsetMs(call: PhoneCallRecord, atMs: number | undefined): number | undefined {
	if (atMs === undefined) return undefined;
	const base = call.connectedAtMs ?? call.startedAtMs;
	return Math.max(0, atMs - base);
}

function sanitizeFilename(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return cleaned || "phone-call";
}

export class PhoneCallCardController {
	readonly el: HTMLElement;
	readonly #lifetime = new AbortController();
	readonly #downloads: WebFileDownloads;
	readonly #headerBtn: HTMLButtonElement;
	readonly #headerIcon: HTMLElement;
	readonly #headerCallee: HTMLElement;
	readonly #headerStatus: HTMLElement;
	readonly #actionsBtn: HTMLButtonElement;
	readonly #collapseBtn: HTMLButtonElement;
	readonly #body: HTMLElement;
	readonly #interactionsHost: HTMLElement;
	readonly #transcriptHost: HTMLElement;
	readonly #playerHost: HTMLElement;
	readonly #footerHost: HTMLElement;
	readonly #inlineTransferHost: HTMLElement;
	readonly #feedbackEl: HTMLElement;
	readonly #questionControllers = new Map<string, PhoneCallQuestionCardController>();
	readonly #contextControllers = new Map<string, PhoneCallContextCardController>();
	#call: PhoneCallRecord;
	#callbacks: PhoneCallCardCallbacks;
	#open: boolean;
	#userToggled = false;
	#pinnedToBottom = true;
	#durationTimer: ReturnType<typeof setInterval> | undefined;
	#controlBusy = false;
	#audio: HTMLAudioElement | undefined;
	#audioUrl: string | undefined;
	#audioBlob: Blob | undefined;
	#audioStoragePath: string | undefined;
	#audioLoading = false;
	#audioError: "load" | "play" | undefined;
	#audioPlaying = false;
	#audioCurrentSec = 0;
	#audioDurationSec = 0;
	#rateIndex = 0;
	#inlineTransferOpen = false;
	#lastTranscriptKey = "";
	#lastPlayerKey = "";
	#menu: ContextMenu | undefined;

	constructor(call: PhoneCallRecord, callbacks: PhoneCallCardCallbacks) {
		this.#call = call;
		this.#callbacks = callbacks;
		this.#open = call.status !== "ended" && isPhoneCallExpandable(call);
		this.#downloads = new WebFileDownloads({
			signal: this.#lifetime.signal,
			current: () => {
				if (this.#lifetime.signal.aborted) throw new Error("Call card disposed");
			},
		});

		this.#headerIcon = h("span", { class: "phone-call-icon", "aria-hidden": "true" }, icon("phone"));
		this.#headerCallee = h("span", { class: "phone-call-callee" });
		this.#headerStatus = h("span", { class: "phone-call-status" });
		this.#headerBtn = h(
			"button",
			{
				type: "button",
				class: "phone-call-header-main",
				onclick: () => {
					if (!isPhoneCallExpandable(this.#call)) return;
					this.#userToggled = true;
					this.#open = !this.#open;
					this.#render();
				},
			},
			this.#headerIcon,
			this.#headerCallee,
			h("span", { class: "phone-call-dot", "aria-hidden": "true" }, "·"),
			this.#headerStatus,
		) as HTMLButtonElement;

		this.#actionsBtn = h(
			"button",
			{
				type: "button",
				class: "icon-btn phone-call-action-btn",
				"aria-label": t("Call actions"),
				title: t("Call actions"),
				onclick: (event: MouseEvent) => this.#openActionsMenu(event),
			},
			icon("more"),
		) as HTMLButtonElement;

		this.#collapseBtn = h(
			"button",
			{
				type: "button",
				class: "icon-btn phone-call-action-btn",
				"aria-label": t("Hide transcript"),
				title: t("Hide transcript"),
				onclick: () => {
					this.#userToggled = true;
					this.#open = false;
					this.#render();
				},
			},
			icon("close"),
		) as HTMLButtonElement;

		this.#interactionsHost = h("div", { class: "phone-call-interactions" });
		this.#transcriptHost = h("div", { class: "phone-call-transcript" });
		this.#transcriptHost.addEventListener("scroll", () => {
			const gap =
				this.#transcriptHost.scrollHeight - this.#transcriptHost.scrollTop - this.#transcriptHost.clientHeight;
			this.#pinnedToBottom = gap <= 24;
		});
		this.#playerHost = h("div", { class: "phone-call-player-slot" });
		this.#inlineTransferHost = h("div", { class: "phone-call-transfer-inline", hidden: true });
		this.#feedbackEl = h("p", { class: "phone-call-inline-error", hidden: true });
		this.#footerHost = h("div", { class: "phone-call-footer" });

		this.#body = h(
			"div",
			{ class: "phone-call-body" },
			this.#interactionsHost,
			this.#transcriptHost,
			this.#playerHost,
			this.#inlineTransferHost,
			this.#feedbackEl,
			this.#footerHost,
		);

		this.el = h(
			"article",
			{
				class: "phone-call-card",
				"data-phone-call-id": call.callId,
			},
			h(
				"header",
				{ class: "phone-call-header" },
				this.#headerBtn,
				h("div", { class: "phone-call-header-controls" }, this.#actionsBtn, this.#collapseBtn),
			),
			this.#body,
		);

		this.#render();
		this.#syncDurationTimer();
	}

	update(call: PhoneCallRecord, callbacks: PhoneCallCardCallbacks): void {
		const prevStatus = this.#call.status;
		this.#call = call;
		this.#callbacks = callbacks;
		if (!this.#userToggled) {
			if (call.status !== "ended") this.#open = true;
			else if (prevStatus !== "ended" && !isPhoneCallExpandable(call)) this.#open = false;
		}
		if (!isPhoneCallExpandable(call)) this.#open = false;
		if (call.recording?.storagePath !== this.#audioStoragePath && this.#audioStoragePath) {
			this.#releaseAudio();
		}
		this.#render();
		this.#syncDurationTimer();
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#menu?.close();
		this.#menu = undefined;
		if (this.#durationTimer) {
			clearInterval(this.#durationTimer);
			this.#durationTimer = undefined;
		}
		this.#releaseAudio();
		for (const ctrl of this.#questionControllers.values()) ctrl.dispose();
		this.#questionControllers.clear();
		for (const ctrl of this.#contextControllers.values()) ctrl.dispose();
		this.#contextControllers.clear();
		this.#downloads.close();
	}

	#syncDurationTimer(): void {
		const needsTick = this.#call.status === "in_progress";
		if (needsTick && !this.#durationTimer) {
			this.#durationTimer = setInterval(() => this.#renderHeaderStatus(), 1_000);
		} else if (!needsTick && this.#durationTimer) {
			clearInterval(this.#durationTimer);
			this.#durationTimer = undefined;
		}
	}

	#calleeLabel(): string {
		return this.#call.name || this.#call.toDisplay;
	}

	#renderHeaderStatus(): void {
		const call = this.#call;
		const isLive = call.status !== "ended";
		this.el.classList.toggle("is-live", isLive);
		this.el.classList.toggle("is-open", this.#open);
		this.el.dataset.callStatus = call.status;

		this.#headerCallee.textContent = this.#calleeLabel();
		let statusText = "";
		if (call.ending && isLive) {
			statusText = t("Ending call…");
		} else if (call.transfer?.state === "ringing" && isLive) {
			statusText = t("Connecting you…");
		} else if (call.transfer?.state === "answered" || call.endReason === "handed_off") {
			statusText = call.transfer?.targetName
				? t("Transferred to {name}", { name: call.transfer.targetName })
				: t("Transferred to you");
		} else if (call.status === "queued" || call.status === "dialing") {
			statusText = t("Calling…");
		} else if (call.status === "in_progress") {
			const start = call.connectedAtMs ?? call.startedAtMs;
			statusText = formatPhoneCardDuration(Math.max(0, Date.now() - start));
		} else if (call.outcome === "no_answer") {
			statusText = t("No answer");
		} else if (call.outcome === "failed" && call.endReason !== "user_hangup") {
			statusText = t("Didn't go through");
		} else if (call.durationMs !== undefined && call.durationMs > 0) {
			statusText = t("{duration} · Ended", { duration: formatPhoneCardDuration(call.durationMs) });
		} else {
			statusText = t("Ended");
		}
		this.#headerStatus.textContent = statusText;
	}

	#render(): void {
		const expandable = isPhoneCallExpandable(this.#call);
		this.#headerBtn.disabled = !expandable;
		this.#headerBtn.setAttribute("aria-expanded", expandable ? String(this.#open) : "false");
		this.#renderHeaderStatus();

		this.#actionsBtn.hidden = !this.#open;
		this.#collapseBtn.hidden = !this.#open || !expandable;
		this.#body.hidden = !this.#open;
		if (!this.#open) return;

		this.#renderInteractions();
		this.#renderTranscript();
		this.#renderPlayer();
		this.#renderFooter();
	}

	#renderInteractions(): void {
		const callEnded = this.#call.status === "ended";
		const seenContexts = new Set<string>();
		const seenQuestions = new Set<string>();
		const nodes: HTMLElement[] = [];

		for (const req of this.#call.contextRequests) {
			seenContexts.add(req.id);
			let ctrl = this.#contextControllers.get(req.id);
			const cb = {
				canResolve: this.#callbacks.canControl,
				callEnded,
				onResolve: (decision: "approved" | "denied", context?: string) =>
					this.#callbacks.onResolveContext(req.id, decision, context),
			};
			if (!ctrl) {
				ctrl = new PhoneCallContextCardController(req, cb);
				this.#contextControllers.set(req.id, ctrl);
			} else {
				ctrl.update(req, cb);
			}
			nodes.push(ctrl.el);
		}

		for (const q of this.#call.questions) {
			seenQuestions.add(q.id);
			let ctrl = this.#questionControllers.get(q.id);
			const cb = {
				canAnswer: this.#callbacks.canControl,
				agentName: this.#call.agentName,
				callEnded,
				onSubmit: (action: "send" | "skip", answer?: string) =>
					this.#callbacks.onAnswerQuestion(q.id, action, answer),
			};
			if (!ctrl) {
				ctrl = new PhoneCallQuestionCardController(q, cb);
				this.#questionControllers.set(q.id, ctrl);
			} else {
				ctrl.update(q, cb);
			}
			nodes.push(ctrl.el);
		}

		for (const [id, ctrl] of this.#contextControllers) {
			if (!seenContexts.has(id)) {
				ctrl.dispose();
				this.#contextControllers.delete(id);
			}
		}
		for (const [id, ctrl] of this.#questionControllers) {
			if (!seenQuestions.has(id)) {
				ctrl.dispose();
				this.#questionControllers.delete(id);
			}
		}

		this.#interactionsHost.hidden = nodes.length === 0;
		const sameOrder =
			nodes.length === this.#interactionsHost.children.length &&
			nodes.every((node, i) => this.#interactionsHost.children[i] === node);
		if (!sameOrder) this.#interactionsHost.replaceChildren(...nodes);
	}

	#renderTranscript(): void {
		const call = this.#call;
		const expired = phoneCallIsExpired(call);
		const key = JSON.stringify([call.status, call.liveTranscript, expired, call.transcript]);
		if (key === this.#lastTranscriptKey) return;
		this.#lastTranscriptKey = key;

		const rows: HTMLElement[] = [];
		if (expired) {
			rows.push(h("p", { class: "phone-call-empty-state" }, t("Recording and transcript no longer available.")));
		} else {
			if (call.status !== "ended" && call.liveTranscript === "dropped") {
				rows.push(
					h(
						"p",
						{ class: "phone-call-dropped-banner" },
						t("The call is still going. The full transcript will be here when it ends."),
					),
				);
			}
			if (call.transcript.length === 0) {
				if (call.status === "queued" || call.status === "dialing") {
					rows.push(
						h(
							"div",
							{ class: "phone-call-empty-state" },
							h("strong", null, t("Waiting for them to pick up")),
							h("p", null, t("The live transcript will show here once the call connects.")),
						),
					);
				} else if (call.status === "in_progress") {
					rows.push(h("div", { class: "phone-call-empty-state" }, h("p", null, t("Listening…"))));
				}
			} else {
				for (const entry of call.transcript) {
					rows.push(this.#renderEntry(entry));
				}
			}
		}

		this.#transcriptHost.replaceChildren(...rows);
		this.#transcriptHost.hidden = rows.length === 0;
		if (this.#pinnedToBottom) {
			this.#transcriptHost.scrollTop = this.#transcriptHost.scrollHeight;
		}
	}

	#actionNote(entry: Extract<PhoneCallTranscriptEntry, { kind: "action" }>): string {
		if (entry.action === "transfer") {
			return entry.result === "handed_off"
				? entry.targetName
					? t("Transferred to {name}", { name: entry.targetName })
					: t("Transferred to you")
				: entry.targetName
					? t("Couldn't reach {name}", { name: entry.targetName })
					: t("Couldn't reach you");
		}
		if (entry.action === "pressed") {
			return t("{agent} pressed {keys}", { agent: this.#call.agentName, keys: entry.keys });
		}
		if (entry.action === "shared") {
			return entry.text ? t("Shared context: {text}", { text: entry.text }) : t("Shared context");
		}
		if (entry.action === "asked") {
			return t("{agent} requested context", { agent: this.#call.agentName });
		}
		return entry.result === "answered"
			? t("{agent} received context", { agent: this.#call.agentName })
			: entry.result === "skipped"
				? t("Question skipped")
				: t("No reply in time");
	}

	#exportRows(): readonly PhoneTranscriptExportRow[] {
		return this.#call.transcript.map((entry) => {
			if (entry.kind === "speech") {
				const offset = relativeOffsetMs(this.#call, entry.atMs);
				return {
					speaker: entry.speaker === "agent" ? this.#call.agentName : this.#calleeLabel(),
					...(offset !== undefined ? { time: formatPhoneCardDuration(offset) } : {}),
					text: entry.text,
				};
			}
			return { note: this.#actionNote(entry) };
		});
	}

	#renderEntry(entry: PhoneCallTranscriptEntry): HTMLElement {
		const offset = relativeOffsetMs(this.#call, entry.atMs);
		const timeEl =
			offset !== undefined ? h("span", { class: "phone-call-row-time" }, formatPhoneCardDuration(offset)) : null;

		if (entry.kind === "speech") {
			const speaker = entry.speaker === "agent" ? this.#call.agentName : this.#calleeLabel();
			return h(
				"div",
				{ class: `phone-call-speech is-${entry.speaker}` },
				h("div", { class: "phone-call-speech-meta" }, h("span", { class: "phone-call-speaker" }, speaker), timeEl),
				h("p", { class: "phone-call-speech-text" }, entry.text),
			);
		}

		if (entry.action === "transfer") {
			return h("div", { class: "phone-call-transfer-note" }, h("span", null, this.#actionNote(entry)));
		}

		const glyph =
			entry.action === "pressed"
				? "keypad"
				: entry.action === "shared"
					? "share"
					: entry.action === "asked"
						? "edit"
						: "check";
		return h(
			"div",
			{ class: "phone-call-action-row" },
			icon(glyph),
			h("span", null, this.#actionNote(entry)),
			timeEl,
		);
	}

	#renderPlayer(): void {
		const call = this.#call;
		const expired = phoneCallIsExpired(call);
		const recStatus = effectivePhoneRecording(call)?.status;
		const showPlayer =
			call.status === "ended" &&
			!expired &&
			(call.outcome === "answered" || call.connectedAtMs !== undefined || recStatus !== undefined);

		const key = JSON.stringify([
			showPlayer,
			recStatus,
			call.recording?.storagePath,
			call.recording?.peaks?.length,
			this.#audioLoading,
			this.#audioError,
			this.#audioPlaying,
			Math.floor(this.#audioCurrentSec * 4),
			Math.floor(this.#audioDurationSec),
			this.#rateIndex,
		]);
		if (key === this.#lastPlayerKey) return;
		this.#lastPlayerKey = key;

		if (!showPlayer) {
			this.#playerHost.hidden = true;
			this.#playerHost.replaceChildren();
			return;
		}
		this.#playerHost.hidden = false;

		if (recStatus === "processing") {
			replace(
				this.#playerHost,
				h("div", { class: "phone-call-player-status" }, h("span", null, t("Preparing recording…"))),
			);
			return;
		}
		if (recStatus === "unavailable" || !call.recording?.storagePath) {
			replace(
				this.#playerHost,
				h("div", { class: "phone-call-player-status" }, h("span", null, t("Recording isn't available"))),
			);
			return;
		}
		if (recStatus === "failed" || this.#audioError) {
			const msg = this.#audioError === "play" ? t("Couldn't play the recording") : t("Couldn't load recording");
			replace(
				this.#playerHost,
				h(
					"div",
					{ class: "phone-call-player-status is-error" },
					h("span", null, msg),
					button(
						t("Retry"),
						() => {
							if (recStatus === "failed" && this.#callbacks.canControl) {
								void this.#callbacks.onControl("retry_recording");
							} else {
								this.#audioError = undefined;
								void this.#togglePlay();
							}
						},
						{ small: true },
					),
				),
			);
			return;
		}

		const peaks = normalizeWaveformPeaks(call.callId, call.recording.peaks, PHONE_CALL_RECORDING_PEAK_COUNT);
		const totalSec = this.#audioDurationSec > 0 ? this.#audioDurationSec : (call.durationMs ?? 0) / 1000;
		const progress = totalSec > 0 ? Math.max(0, Math.min(1, this.#audioCurrentSec / totalSec)) : 0;
		const playedCount = Math.round(progress * peaks.length);
		const rate = PLAYBACK_RATES[this.#rateIndex]!;

		const playBtn = h(
			"button",
			{
				type: "button",
				class: "phone-call-play-btn",
				disabled: this.#audioLoading,
				"aria-label": this.#audioPlaying ? t("Pause recording") : t("Play recording"),
				onclick: () => void this.#togglePlay(),
			},
			icon(this.#audioPlaying ? "pause" : "play"),
		);

		const rateBtn = h(
			"button",
			{
				type: "button",
				class: "phone-call-rate-btn",
				"aria-label": t("Playback speed"),
				onclick: () => {
					this.#rateIndex = (this.#rateIndex + 1) % PLAYBACK_RATES.length;
					if (this.#audio) this.#audio.playbackRate = PLAYBACK_RATES[this.#rateIndex]!;
					this.#lastPlayerKey = "";
					this.#renderPlayer();
				},
			},
			`${rate}×`,
		);

		const waveform = h(
			"div",
			{
				class: "phone-call-waveform",
				role: "slider",
				tabindex: "0",
				"aria-label": t("Recording timeline"),
				"aria-valuemin": "0",
				"aria-valuemax": String(Math.round(totalSec)),
				"aria-valuenow": String(Math.round(this.#audioCurrentSec)),
				onclick: (event: MouseEvent) => {
					const rect = waveform.getBoundingClientRect();
					if (rect.width <= 0) return;
					const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
					void this.#seekFraction(fraction);
				},
				onkeydown: (event: KeyboardEvent) => {
					if (totalSec <= 0) return;
					if (event.key === "ArrowRight") {
						event.preventDefault();
						void this.#seekFraction(Math.min(1, (this.#audioCurrentSec + 5) / totalSec));
					} else if (event.key === "ArrowLeft") {
						event.preventDefault();
						void this.#seekFraction(Math.max(0, (this.#audioCurrentSec - 5) / totalSec));
					}
				},
			},
			...peaks.map((peak, index) => {
				const bar = h("span", {
					class: index < playedCount ? "phone-call-wave-bar is-played" : "phone-call-wave-bar",
				});
				bar.style.setProperty("--bar-h", `${Math.round(Math.max(0.08, Math.min(1, peak)) * 100)}%`);
				return bar;
			}),
		);

		const timeText = `${formatPhoneCardDuration(this.#audioCurrentSec * 1000)} / ${formatPhoneCardDuration(totalSec * 1000)}`;
		replace(
			this.#playerHost,
			h(
				"div",
				{ class: "phone-call-player" },
				playBtn,
				waveform,
				h("span", { class: "phone-call-player-time" }, timeText),
				rateBtn,
			),
		);
	}

	async #ensureAudio(): Promise<HTMLAudioElement | null> {
		const storagePath = this.#call.recording?.storagePath;
		if (!storagePath) return null;
		if (this.#audio && this.#audioStoragePath === storagePath) return this.#audio;
		this.#audioLoading = true;
		this.#audioError = undefined;
		this.#lastPlayerKey = "";
		this.#renderPlayer();
		try {
			const blob = await this.#callbacks.onLoadRecording(storagePath);
			if (this.#lifetime.signal.aborted) return null;
			this.#releaseAudio();
			this.#audioBlob = blob;
			this.#audioStoragePath = storagePath;
			this.#audioUrl = URL.createObjectURL(blob);
			const audio = new Audio(this.#audioUrl);
			audio.playbackRate = PLAYBACK_RATES[this.#rateIndex]!;
			audio.addEventListener("loadedmetadata", () => {
				if (Number.isFinite(audio.duration)) this.#audioDurationSec = audio.duration;
				this.#renderPlayer();
			});
			audio.addEventListener("timeupdate", () => {
				this.#audioCurrentSec = audio.currentTime;
				this.#renderPlayer();
			});
			audio.addEventListener("play", () => {
				this.#audioPlaying = true;
				this.#renderPlayer();
			});
			audio.addEventListener("pause", () => {
				this.#audioPlaying = false;
				this.#renderPlayer();
			});
			audio.addEventListener("ended", () => {
				this.#audioPlaying = false;
				this.#audioCurrentSec = 0;
				this.#renderPlayer();
			});
			audio.addEventListener("error", () => {
				this.#audioPlaying = false;
				this.#audioError = "play";
				this.#lastPlayerKey = "";
				this.#renderPlayer();
			});
			this.#audio = audio;
			return audio;
		} catch {
			this.#audioError = "load";
			return null;
		} finally {
			this.#audioLoading = false;
			this.#lastPlayerKey = "";
			this.#renderPlayer();
		}
	}

	async #togglePlay(): Promise<void> {
		const audio = await this.#ensureAudio();
		if (!audio) return;
		if (!audio.paused) {
			audio.pause();
			return;
		}
		try {
			await audio.play();
		} catch {
			this.#audioError = "play";
			this.#lastPlayerKey = "";
			this.#renderPlayer();
		}
	}

	async #seekFraction(fraction: number): Promise<void> {
		const audio = await this.#ensureAudio();
		if (!audio) return;
		const total =
			Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (this.#call.durationMs ?? 0) / 1000;
		if (total > 0) {
			audio.currentTime = fraction * total;
			this.#audioCurrentSec = audio.currentTime;
			this.#renderPlayer();
		}
	}

	#releaseAudio(): void {
		if (this.#audio) {
			this.#audio.pause();
			this.#audio.src = "";
			this.#audio = undefined;
		}
		if (this.#audioUrl) {
			URL.revokeObjectURL(this.#audioUrl);
			this.#audioUrl = undefined;
		}
		this.#audioBlob = undefined;
		this.#audioStoragePath = undefined;
		this.#audioPlaying = false;
		this.#audioCurrentSec = 0;
		this.#audioDurationSec = 0;
	}

	#renderFooter(): void {
		const call = this.#call;
		const isLive = call.status !== "ended";
		if (!isLive || !this.#callbacks.canControl) {
			this.#footerHost.hidden = true;
			this.#inlineTransferHost.hidden = true;
			return;
		}
		this.#footerHost.hidden = false;
		const transferring = call.transfer?.state === "ringing" || call.transfer?.state === "answered";
		const takeOverBtn = button(t("Take over"), () => void this.#requestTakeOver(), {
			small: true,
			disabled: this.#controlBusy || call.status !== "in_progress" || transferring || Boolean(call.ending),
		});
		const endCallBtn = button(t("End call"), () => void this.#requestEndCall(), {
			small: true,
			danger: true,
			disabled: this.#controlBusy || Boolean(call.ending),
		});
		replace(this.#footerHost, takeOverBtn, endCallBtn);
		this.#inlineTransferHost.hidden = !this.#inlineTransferOpen;
	}

	async #requestTakeOver(): Promise<void> {
		const knownNumber = this.#callbacks.memberPhoneNumber
			? formatPhoneNumberDisplay(this.#callbacks.memberPhoneNumber)
			: undefined;
		if (!knownNumber) {
			this.#openInlineTransferPrompt();
			return;
		}
		const confirmed = await confirmDialog(
			t("Take over this call?"),
			t("Take over"),
			false,
			undefined,
			this.#lifetime.signal,
			[
				t("{agent} will transfer the call to {number} immediately.", {
					agent: this.#call.agentName,
					number: knownNumber,
				}),
			],
		);
		if (!confirmed) return;
		await this.#runControl("transfer");
	}

	#openInlineTransferPrompt(): void {
		this.#inlineTransferOpen = true;
		this.#inlineTransferHost.hidden = false;
		const input = h("input", {
			type: "tel",
			class: "phone-call-transfer-input",
			placeholder: t("+1 415 555 0199"),
			"aria-label": t("Your phone number"),
		}) as HTMLInputElement;
		const cancel = button(
			t("Cancel"),
			() => {
				this.#inlineTransferOpen = false;
				this.#inlineTransferHost.hidden = true;
				this.#feedbackEl.hidden = true;
			},
			{ small: true },
		);
		const transfer = button(
			t("Take over"),
			async () => {
				const raw = input.value.trim();
				if (isEmergencyPhoneInput(raw)) {
					this.#showFeedback(t("Emergency phone numbers are not allowed."));
					return;
				}
				const e164 = normalizeE164PhoneNumber(raw);
				if (!e164) {
					this.#showFeedback(
						t("Enter a valid phone number with country code, such as +1 415 555 0199 or +45 12 34 56 78."),
					);
					return;
				}
				this.#inlineTransferOpen = false;
				this.#inlineTransferHost.hidden = true;
				if (this.#callbacks.onSaveMemberPhoneNumber) {
					void this.#callbacks.onSaveMemberPhoneNumber(e164).catch(() => undefined);
				}
				await this.#runControl("transfer", e164);
			},
			{ primary: true, small: true },
		);
		replace(
			this.#inlineTransferHost,
			h(
				"p",
				{ class: "phone-call-transfer-hint" },
				t("Enter your phone number to transfer this call to your phone."),
			),
			h("div", { class: "phone-call-transfer-row" }, input, cancel, transfer),
		);
		input.focus();
	}

	async #requestEndCall(): Promise<void> {
		const confirmed = await confirmDialog(
			t("End this call?"),
			t("End call"),
			true,
			undefined,
			this.#lifetime.signal,
			[
				t("{agent} will hang up on {callee} immediately.", {
					agent: this.#call.agentName,
					callee: this.#calleeLabel(),
				}),
			],
		);
		if (!confirmed) return;
		await this.#runControl("hang_up");
	}

	async #runControl(control: PhoneCallControlAction, transferNumber?: string): Promise<void> {
		if (this.#controlBusy) return;
		this.#controlBusy = true;
		this.#feedbackEl.hidden = true;
		this.#renderFooter();
		try {
			await this.#callbacks.onControl(control, transferNumber);
		} catch (error) {
			this.#showFeedback(error instanceof Error ? error.message : t("Something went wrong. Try again."));
		} finally {
			this.#controlBusy = false;
			this.#renderFooter();
		}
	}

	#showFeedback(message: string): void {
		this.#feedbackEl.textContent = message;
		this.#feedbackEl.hidden = false;
	}

	#openActionsMenu(event: MouseEvent): void {
		const call = this.#call;
		const expired = phoneCallIsExpired(call);
		const recReady =
			!expired && effectivePhoneRecording(call)?.status === "ready" && Boolean(call.recording?.storagePath);
		const hasTranscript = !expired && call.transcript.length > 0;
		const baseName = sanitizeFilename(call.name || call.toDisplay);
		const heading = `${t("Phone call")} · ${this.#calleeLabel()}`;
		const items: MenuEntry[] = [];

		if (recReady && call.recording?.storagePath) {
			const storagePath = call.recording.storagePath;
			items.push({
				label: t("Download recording"),
				icon: "download",
				select: () => {
					void (async () => {
						try {
							const blob = this.#audioBlob ?? (await this.#callbacks.onLoadRecording(storagePath));
							this.#downloads.offerPieces(`${baseName}.wav`, [blob], blob.size);
						} catch {
							this.#showFeedback(t("Couldn't load recording"));
						}
					})();
				},
			});
		}
		if (hasTranscript) {
			items.push({
				label: t("Export transcript (.txt)"),
				icon: "file",
				select: () => {
					const bytes = new TextEncoder().encode(formatPhoneTranscriptPlainText(heading, this.#exportRows()));
					this.#downloads.offer(`${baseName}-transcript.txt`, bytes);
				},
			});
			items.push({
				label: t("Export transcript (.md)"),
				icon: "file",
				select: () => {
					const bytes = new TextEncoder().encode(formatPhoneTranscriptMarkdown(heading, this.#exportRows()));
					this.#downloads.offer(`${baseName}-transcript.md`, bytes);
				},
			});
			items.push({
				label: t("Copy transcript"),
				icon: "copy",
				select: () => {
					void navigator.clipboard
						?.writeText(formatPhoneTranscriptPlainText(heading, this.#exportRows()))
						.catch(() => undefined);
				},
			});
		}
		if (call.conversationId) {
			const convId = call.conversationId;
			items.push({
				label: t("Copy conversation ID"),
				icon: "copy",
				select: () => {
					void navigator.clipboard?.writeText(convId).catch(() => undefined);
				},
			});
		}
		if (items.length === 0) return;

		const point = menuPoint(event, this.#actionsBtn);
		this.#menu = openContextMenu({
			x: point.x,
			y: point.y,
			opener: this.#actionsBtn,
			label: t("Call actions"),
			items,
			onClose: () => {
				this.#menu = undefined;
			},
		});
	}
}
