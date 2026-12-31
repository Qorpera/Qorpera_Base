import {
	DefaultModelsStaleError,
	DefaultModelsUnavailableError,
	defaultModelEfforts,
	defaultVoiceProfiles,
	imageModelName,
	type MemberDefaultModels,
	voiceModelName,
	type WebDefaultModels,
} from "../../cloud/default-models.ts";
import { paysWithClaudeKey } from "../../cloud/payer.ts";
import { DEFAULT_GPT_MODEL, modelName, modelProvider, type SessionEffort } from "../../cloud/session-model.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { button, h, icon, notice, replace } from "../../ui/dom.ts";
import { phrase, presentationLocale, t } from "../../ui/preferences.ts";
import {
	hasVoiceModelPreview,
	type VoiceAudioFactory,
	VoicePreviewPlayer,
	voiceSampleUrl,
} from "../../ui/voice-preview.ts";

const GEMINI_VOICE_TONES: Readonly<Record<string, string>> = {
	Charon: phrase("Informative"),
	Kore: phrase("Firm"),
	Puck: phrase("Upbeat"),
	Zephyr: phrase("Bright"),
	Aoede: phrase("Breezy"),
	Fenrir: phrase("Excitable"),
	Leda: phrase("Youthful"),
	Orus: phrase("Firm"),
	Callirrhoe: phrase("Easy-going"),
	Autonoe: phrase("Bright"),
	Enceladus: phrase("Breathy"),
	Iapetus: phrase("Clear"),
	Umbriel: phrase("Easy-going"),
	Algieba: phrase("Smooth"),
	Despina: phrase("Smooth"),
	Erinome: phrase("Clear"),
	Algenib: phrase("Gravelly"),
	Rasalgethi: phrase("Informative"),
	Laomedeia: phrase("Upbeat"),
	Achernar: phrase("Soft"),
	Alnilam: phrase("Firm"),
	Schedar: phrase("Even"),
	Gacrux: phrase("Mature"),
	Pulcherrima: phrase("Direct"),
	Achird: phrase("Friendly"),
	Zubenelgenubi: phrase("Casual"),
	Vindemiatrix: phrase("Gentle"),
	Sadachbia: phrase("Lively"),
	Sadaltager: phrase("Knowledgeable"),
	Sulafat: phrase("Warm"),
};

const CHATGPT_VOICE_LABELS: Readonly<Record<string, string>> = {
	cove: "Cove",
	juniper: "Juniper",
	maple: "Maple",
	spruce: "Spruce",
	ember: "Ember",
	vale: "Vale",
	breeze: "Breeze",
	arbor: "Arbor",
	sol: "Sol",
};

function voiceProfileLabel(voiceName: string): string {
	const tone = GEMINI_VOICE_TONES[voiceName];
	if (tone) return `${voiceName} — ${t(tone)}`;
	return CHATGPT_VOICE_LABELS[voiceName] ?? voiceName;
}

function effortLabel(effort: SessionEffort): string {
	switch (effort) {
		case "low":
			return t("Low");
		case "medium":
			return t("Medium");
		case "high":
			return t("High");
		case "xhigh":
			return t("Extra high");
		case "max":
			return t("Max");
	}
}

function clampEffort(effort: SessionEffort, allowed: readonly SessionEffort[]): SessionEffort {
	if (allowed.includes(effort)) return effort;
	if (effort === "max" && allowed.includes("xhigh")) return "xhigh";
	return allowed[allowed.length - 1] ?? "high";
}

function clampVoice(voice: string | null, allowed: readonly string[]): string {
	if (voice && allowed.includes(voice)) return voice;
	return allowed[0] ?? voice ?? "";
}

export class DefaultModelsView {
	readonly el = h("section", { class: "settings-group default-models-section" });
	readonly #client: WebDefaultModels;
	readonly #lifetime = new AbortController();
	readonly #voicePreview: VoicePreviewPlayer;
	#state: MemberDefaultModels | undefined;
	#loading = true;
	#loadError = false;
	#saving = false;
	#error: string | undefined;
	#status: string | undefined;
	#generation = 0;
	#readRequest: AbortController | undefined;
	#refreshQueued = false;

	constructor(client: WebDefaultModels, signal: AbortSignal, createAudio?: VoiceAudioFactory) {
		this.#client = client;
		this.#voicePreview = new VoicePreviewPlayer(
			() => {
				if (!this.#lifetime.signal.aborted) this.#draw();
			},
			() => {
				if (this.#lifetime.signal.aborted) return;
				this.#error = t("Voice sample could not be played. Try again.");
				this.#draw();
			},
			createAudio,
		);
		if (signal.aborted) {
			this.#lifetime.abort();
			this.#voicePreview.dispose();
			return;
		}
		signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		this.#draw();
		void this.refresh();
	}

	dispose(): void {
		this.#generation += 1;
		this.#readRequest?.abort();
		this.#readRequest = undefined;
		this.#lifetime.abort();
		this.#voicePreview.dispose();
		this.el.replaceChildren();
		this.el.remove();
	}

	async refresh(): Promise<void> {
		if (this.#lifetime.signal.aborted) return;
		if (this.#saving) {
			this.#refreshQueued = true;
			return;
		}
		this.#readRequest?.abort();
		const request = new AbortController();
		this.#readRequest = request;
		const abortRead = () => request.abort();
		this.#lifetime.signal.addEventListener("abort", abortRead, { once: true });
		const generation = ++this.#generation;
		this.#loading = true;
		this.#loadError = false;
		if (!this.#state) this.#draw();
		try {
			const next = await this.#client.read(request.signal);
			if (this.#lifetime.signal.aborted || request.signal.aborted || this.#generation !== generation) return;
			const previous = this.#state;
			if (previous && next.version < previous.version) return;
			if (
				previous &&
				(previous.voiceModel !== next.voiceModel ||
					previous.voiceName !== next.voiceName ||
					previous.storedVoiceModel !== next.storedVoiceModel ||
					previous.storedVoiceName !== next.storedVoiceName)
			) {
				this.#voicePreview.stop();
			}
			this.#state = next;
			this.#loadError = false;
		} catch {
			if (this.#lifetime.signal.aborted || request.signal.aborted || this.#generation !== generation) return;
			this.#loadError = true;
		} finally {
			this.#lifetime.signal.removeEventListener("abort", abortRead);
			if (this.#readRequest === request) this.#readRequest = undefined;
			if (!this.#lifetime.signal.aborted && this.#generation === generation) {
				this.#loading = false;
				this.#draw();
			}
		}
	}

	async #testVoice(url: string, key: string): Promise<void> {
		if (this.#saving || this.#lifetime.signal.aborted) return;
		this.#error = undefined;
		await this.#voicePreview.play(url, key);
	}

	async #save(patch: {
		conversationModel?: string;
		conversationEffort?: SessionEffort;
		codingModel?: string;
		codingEffort?: SessionEffort;
		voiceModel?: string;
		voiceName?: string;
		imageModel?: string;
	}): Promise<void> {
		const current = this.#state;
		if (!current || this.#saving || this.#lifetime.signal.aborted) return;
		this.#readRequest?.abort();
		this.#readRequest = undefined;
		const generation = ++this.#generation;
		this.#saving = true;
		this.#refreshQueued = false;
		this.#error = undefined;
		this.#status = undefined;
		this.#draw();
		let refreshed = false;
		try {
			const saved = await this.#client.set(
				{
					...patch,
					expectedVersion: current.version,
				},
				this.#lifetime.signal,
			);
			if (this.#lifetime.signal.aborted || this.#generation !== generation) return;
			this.#state = saved;
			this.#status = t("Default models saved.");
		} catch (error) {
			if (this.#lifetime.signal.aborted || this.#generation !== generation) return;
			if (error instanceof DefaultModelsStaleError) {
				this.#error = t("Default models changed elsewhere. Refreshed to latest.");
				this.#saving = false;
				refreshed = true;
				await this.refresh();
				return;
			}
			if (error instanceof DefaultModelsUnavailableError) {
				this.#error = t("Connect that subscription below before choosing it as a default.");
				this.#saving = false;
				refreshed = true;
				await this.refresh();
				return;
			}
			this.#error = t("Default models could not be saved. Try again.");
		} finally {
			if (!this.#lifetime.signal.aborted && !refreshed) {
				this.#saving = false;
				this.#draw();
				if (this.#refreshQueued) {
					this.#refreshQueued = false;
					void this.refresh();
				}
			}
		}
	}

	#select(
		role: string,
		ariaLabel: string,
		options: readonly { value: string; label: string; disabled?: boolean }[],
		selected: string,
		onChange: (value: string) => void,
		disabled = false,
	): HTMLSelectElement {
		const select = h(
			"select",
			{
				class: role.endsWith("-effort") || role === "voice-name" ? "default-effort-select" : "default-model-select",
				"aria-label": ariaLabel,
				dataset: { role },
				disabled: this.#saving || disabled,
				onchange: (event: Event) => {
					onChange((event.currentTarget as HTMLSelectElement).value);
				},
			},
			...options.map((option) =>
				h(
					"option",
					{ value: option.value, selected: option.value === selected, disabled: option.disabled === true },
					option.label,
				),
			),
		);
		select.value = selected;
		return select;
	}

	#draw(): void {
		const heading = h(
			"div",
			{ class: "connection-section-heading" },
			h("h2", null, t("Default models")),
			this.#saving ? h("span", { class: "muted small", role: "status" }, t("Saving…")) : null,
		);
		const feedback = this.#error ? notice("danger", this.#error) : this.#status ? notice("ok", this.#status) : null;

		if (this.#loading && !this.#state) {
			replace(this.el, heading, h("p", { class: "connection-empty muted", role: "status" }, t("Checking…")));
			return;
		}
		if (this.#loadError && !this.#state) {
			replace(
				this.el,
				heading,
				h(
					"div",
					null,
					notice("danger", t("Your default models could not be read.")),
					button(t("Try again"), () => void this.refresh()),
				),
			);
			return;
		}

		const state = this.#state;
		if (!state) return;

		const convModels = state.conversationModels;
		const convUnavailable =
			state.storedConversationModel !== null && !convModels.includes(state.storedConversationModel);
		const codingUnavailable =
			state.storedCodingModel !== null && !state.codingModels.includes(state.storedCodingModel);
		const shownConvModel = convUnavailable
			? state.storedConversationModel!
			: convModels.includes(state.conversationModel)
				? state.conversationModel
				: (convModels[0] ?? DEFAULT_GPT_MODEL);
		const shownCodingModel = codingUnavailable ? state.storedCodingModel! : state.codingModel;

		const convEfforts = defaultModelEfforts(
			state,
			"conversation",
			convUnavailable && modelProvider(shownConvModel) === "anthropic"
				? (convModels[0] ?? DEFAULT_GPT_MODEL)
				: shownConvModel,
		);
		const codingEfforts = defaultModelEfforts(state, "coding", shownCodingModel);

		const convModelOptions: { value: string; label: string; disabled?: boolean }[] = [
			...(convUnavailable
				? [
						{
							value: state.storedConversationModel!,
							label: t("{model} (unavailable here)", { model: modelName(state.storedConversationModel!) }),
							disabled: true,
						},
					]
				: []),
			...convModels.map((id) => ({ value: id, label: modelName(id) })),
		];
		const codingModelOptions: { value: string; label: string; disabled?: boolean }[] = [
			...(codingUnavailable
				? [
						{
							value: state.storedCodingModel!,
							label: t("{model} (unavailable here)", { model: modelName(state.storedCodingModel!) }),
							disabled: true,
						},
					]
				: []),
			...state.codingModels.map((id) => ({ value: id, label: modelName(id) })),
		];

		const convModelSelect = this.#select(
			"conversation-model",
			t("Conversational model"),
			convModelOptions,
			shownConvModel,
			(value) => {
				const allowed = defaultModelEfforts(state, "conversation", value);
				const clamped = clampEffort(state.conversationEffort, allowed);
				void this.#save(
					clamped !== state.conversationEffort
						? { conversationModel: value, conversationEffort: clamped }
						: { conversationModel: value },
				);
			},
		);
		const convEffortSelect = this.#select(
			"conversation-effort",
			t("Conversational effort"),
			convEfforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
			clampEffort(state.conversationEffort, convEfforts),
			(value) => {
				void this.#save({ conversationEffort: value as SessionEffort });
			},
		);
		const codingModelSelect = this.#select(
			"coding-model",
			t("Coding and working model"),
			codingModelOptions,
			shownCodingModel,
			(value) => {
				const allowed = defaultModelEfforts(state, "coding", value);
				const clamped = clampEffort(state.codingEffort, allowed);
				void this.#save(
					clamped !== state.codingEffort ? { codingModel: value, codingEffort: clamped } : { codingModel: value },
				);
			},
		);
		const codingEffortSelect = this.#select(
			"coding-effort",
			t("Coding and working effort"),
			codingEfforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
			clampEffort(state.codingEffort, codingEfforts),
			(value) => {
				const effort = value as SessionEffort;
				void this.#save(
					(effort === "xhigh" || effort === "max") && state.storedCodingModel === null
						? { codingModel: state.codingModel, codingEffort: effort }
						: { codingEffort: effort },
				);
			},
		);

		const previewableVoiceModels = state.voiceModels.filter(hasVoiceModelPreview);
		const availableVoiceModels = previewableVoiceModels.length > 0 ? previewableVoiceModels : ["chatgpt-voice"];
		const voiceUnavailable = state.storedVoiceModel !== null && !state.voiceModels.includes(state.storedVoiceModel);
		const voiceWithoutPreview =
			state.storedVoiceModel !== null && !voiceUnavailable && !availableVoiceModels.includes(state.storedVoiceModel);
		const voiceUnselectable = voiceUnavailable || voiceWithoutPreview;
		const shownVoiceModel = voiceUnselectable
			? state.storedVoiceModel!
			: availableVoiceModels.includes(state.voiceModel)
				? state.voiceModel
				: availableVoiceModels[0]!;
		const voiceProfiles = defaultVoiceProfiles(state, shownVoiceModel);
		const currentVoice =
			voiceUnselectable && state.storedVoiceName !== null
				? clampVoice(state.storedVoiceName, voiceProfiles)
				: clampVoice(state.voiceName, voiceProfiles);
		const voiceModelOptions: { value: string; label: string; disabled?: boolean }[] = [
			...(voiceUnselectable
				? [
						{
							value: state.storedVoiceModel!,
							label: voiceUnavailable
								? t("{model} (unavailable here)", { model: voiceModelName(state.storedVoiceModel!) })
								: t("{model} (no preview)", { model: voiceModelName(state.storedVoiceModel!) }),
							disabled: true,
						},
					]
				: []),
			...availableVoiceModels.map((id) => ({ value: id, label: voiceModelName(id) })),
		];
		const voiceProfileOptions = voiceProfiles.map((profile) => ({
			value: profile,
			label: voiceProfileLabel(profile),
		}));
		const voiceModelSelect = this.#select(
			"voice-model",
			t("Voice model"),
			voiceModelOptions,
			shownVoiceModel,
			(value) => {
				this.#voicePreview.stop();
				const allowed = defaultVoiceProfiles(state, value);
				const nextVoice = clampVoice(currentVoice, allowed);
				void this.#save(
					nextVoice && nextVoice !== currentVoice
						? { voiceModel: value, voiceName: nextVoice }
						: { voiceModel: value },
				);
			},
		);
		const voiceNameSelect = this.#select(
			"voice-name",
			t("Voice profile"),
			voiceProfileOptions,
			currentVoice,
			(value) => {
				this.#voicePreview.stop();
				void this.#save(
					state.storedVoiceModel !== shownVoiceModel
						? { voiceModel: shownVoiceModel, voiceName: value }
						: { voiceName: value },
				);
			},
			voiceUnselectable,
		);
		const voiceLocale = presentationLocale();
		const sampleUrl = voiceSampleUrl(shownVoiceModel, currentVoice, voiceLocale);
		const previewKey = `${shownVoiceModel}:${currentVoice}:${voiceLocale}`;
		const isTestingVoice = this.#voicePreview.isPlaying(previewKey);
		const voiceTestButton = h(
			"button",
			{
				type: "button",
				class: isTestingVoice ? "btn default-voice-test is-playing" : "btn default-voice-test",
				dataset: { role: "voice-test" },
				"aria-pressed": isTestingVoice ? "true" : "false",
				"aria-label": isTestingVoice
					? t("Stop voice sample")
					: t("Test {voice} voice", { voice: voiceProfileLabel(currentVoice) }),
				disabled: !isTestingVoice && (this.#saving || sampleUrl === null),
				onclick: () => {
					if (isTestingVoice) {
						this.#voicePreview.stop();
						return;
					}
					if (sampleUrl) void this.#testVoice(sampleUrl, previewKey);
				},
			},
			icon(isTestingVoice ? "stop" : "volume"),
			isTestingVoice ? t("Stop") : t("Test"),
		);
		const voiceRow = h(
			"div",
			{ class: "settings-preference-row default-model-row" },
			h(
				"div",
				{ class: "settings-copy" },
				h("strong", null, t("Voice")),
				h("small", null, t("Default model and voice profile for narrated Studio breakdowns.")),
			),
			h("div", { class: "default-model-controls" }, voiceModelSelect, voiceNameSelect, voiceTestButton),
		);

		const showImageRow = state.imageModelSupported !== false;
		const imageUnavailable = state.storedImageModel !== null && !state.imageModels.includes(state.storedImageModel);
		const shownImageModel = imageUnavailable ? state.storedImageModel! : state.imageModel;
		const imageModelOptions: { value: string; label: string; disabled?: boolean }[] = [
			...(imageUnavailable
				? [
						{
							value: state.storedImageModel!,
							label: t("{model} (unavailable here)", { model: imageModelName(state.storedImageModel!) }),
							disabled: true,
						},
					]
				: []),
			...state.imageModels.map((id) => ({ value: id, label: imageModelName(id) })),
		];
		const imageModelSelect = this.#select(
			"image-model",
			t("Image generation model"),
			imageModelOptions,
			shownImageModel,
			(value) => {
				void this.#save({ imageModel: value });
			},
		);
		const imageRow = showImageRow
			? h(
					"div",
					{ class: "settings-preference-row default-model-row" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, t("Image generation")),
						h("small", null, t("Default model for generated images across chats, coding, workers, and Studio.")),
					),
					h("div", { class: "default-model-controls" }, imageModelSelect),
				)
			: null;

		const missingExtraProviders =
			!convModels.includes("gemini-4-neon") ||
			(showImageRow && !state.imageModels.includes("gemini-3-pro-image")) ||
			!state.codingModels.some((id) => modelProvider(id) === "anthropic");

		const refocusRole =
			document.activeElement instanceof HTMLElement && this.el.contains(document.activeElement)
				? document.activeElement.dataset.role
				: undefined;

		replace(
			this.el,
			heading,
			feedback,
			h(
				"div",
				{ class: "settings-rows default-models-card" },
				h(
					"div",
					{ class: "settings-preference-row default-model-row" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, t("Conversational")),
						h(
							"small",
							null,
							t(
								"Default for chats and rooms without a chosen model. It also sets your scheduled agents, which run at Medium until you choose an effort.",
							),
						),
					),
					h("div", { class: "default-model-controls" }, convModelSelect, convEffortSelect),
				),
				h(
					"div",
					{ class: "settings-preference-row default-model-row" },
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, t("Coding & working")),
						h(
							"small",
							null,
							convModels.some((id) => modelProvider(id) === "anthropic") && paysWithClaudeKey()
								? `${t("Default for background workers, coding sessions, Studio, and Ops. A Claude model runs on your Claude API key.")} ${claudeCosts()}`
								: convModels.some((id) => modelProvider(id) === "anthropic")
									? t(
											"Default for background workers, coding sessions, Studio, and Ops. With a Claude model, the Interface sessions you start run on your Claude login. Each routine shows the login it runs on.",
										)
									: t(
											"Default for background workers, coding sessions, Studio, and Ops. Routines keep using your ChatGPT login.",
										),
						),
					),
					h("div", { class: "default-model-controls" }, codingModelSelect, codingEffortSelect),
				),
				voiceRow,
				imageRow,
			),
			missingExtraProviders
				? h(
						"p",
						{ class: "settings-help" },
						t("Connect Claude or add a Gemini API key below to choose their models here."),
					)
				: null,
		);

		if (refocusRole === "voice-test") {
			this.el.querySelector<HTMLButtonElement>('[data-role="voice-test"]')?.focus({ preventScroll: true });
		}
	}
}
