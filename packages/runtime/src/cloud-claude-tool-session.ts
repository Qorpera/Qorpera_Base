import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withAbortScopes } from "./abort-scope.ts";
import type { CloudActionReviewChannel } from "./cloud-action-review.ts";
import { CLAUDE_CODE_PIN } from "./cloud-claude-box.ts";
import {
	type ClaudeConversationBox,
	type ClaudeConversationBoxOptions,
	type LaunchClaudeConversationBox,
	launchClaudeConversationBox,
} from "./cloud-claude-conversation-box.ts";
import {
	CLAUDE_HELPER_SOURCE,
	CLAUDE_KEY_GO_ON,
	CLAUDE_KEY_SOURCE,
	CLAUDE_MODEL_NOT_ALLOWED_WORDS,
	CLAUDE_ORGANISATION_WORDS,
	type ClaudeKeyEnd,
	type ClaudeKeyFailure,
	type ClaudeKeyMeter,
	type ClaudeKeyProcess,
	type ClaudeKeyReporter,
	claudeKeyEnd,
	claudeKeyFailure,
	claudeModelRefused,
	claudeSaidInDelta,
} from "./cloud-claude-key-use.ts";
import {
	type ClaudeLoginUsage,
	claudePlanLimitReached,
	claudeUsageFromRateLimitInfo,
} from "./cloud-claude-login-usage.ts";
import {
	CLOUD_CLAUDE_MCP_SERVER_NAME,
	CloudClaudeMcpBridge,
	type CloudClaudeMcpTurn,
} from "./cloud-claude-mcp-bridge.ts";
import {
	ClaudeWorkerLoginRefresher,
	type ClaudeWorkerLogins,
	type ClaudeWorkerTokenUsage,
	claudeBoxFailureCode,
	claudeKeyMeter,
	claudePlanLimitReset,
	claudeWorkerScratchPrefix,
	ofClaudeModel,
	openClaudeLoginWhenRenewed,
	parseClaudeUsageObject,
	watchClaudeKey,
	wipeClaudeLoginFolder,
} from "./cloud-claude-worker.ts";
import type {
	CloudCodexContextComposer,
	CloudCodexOpening,
	CloudCodexToolSessionResult,
} from "./cloud-codex-tool-session.ts";
import { createGeminiCompositionTracker } from "./cloud-gemini-tool-session.ts";
import { CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA } from "./cloud-native-context-composition.ts";
import {
	CLAUDE_KEY_NO_ACCESS_CODE,
	CLAUDE_MODEL_NOT_ALLOWED_CODE,
	CLAUDE_ORGANISATION_SETTINGS_CODE,
	type NativeRuntimeUsageSignal,
	nameNativeRuntimeFailure,
	tagNativeRuntimeFailure,
} from "./cloud-native-failure.ts";
import { credentialDownloadLost } from "./cloud-native-provider-host.ts";
import { CLOUD_NATIVE_RESULT_FENCE_SCHEMA, type CloudNativeFenceRequest } from "./cloud-native-result-fence.ts";
import {
	CLOUD_TOOL_RESULT_INSTRUCTIONS,
	type CloudDynamicToolResponse,
	type CloudNativeFencedResult,
	type CloudNativeResultInput,
	type CloudNativeToolBoundary,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import {
	type CloudRuntimeErrorCategory,
	type CloudRuntimeObservability,
	type CloudRuntimeObservationSpan,
	cloudRuntimeErrorCategory,
} from "./cloud-runtime-observability.ts";
import type { CloudRuntimeClaudeEffort, CloudRuntimeClaudeModel } from "./cloud-runtime-policy.ts";

const MAX_CORRECTION_BYTES = 16 * 1024;
const LOGIN_REFRESH_MS = 60_000;
const UNKNOWN_CALL_MS = 10_000;
const EXIT_SETTLE_MS = 2_000;
const WHOLE_MESSAGE_STOPS: readonly string[] = ["tool_use", "end_turn", "stop_sequence"];
const CUT_OFF_CALL =
	"MESSAGE_CUT_OFF: your message broke off before it was whole, so this call did not run and changed nothing. Make it again if you still need it.";
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

export const CLAUDE_CONVERSATION_INSTRUCTIONS =
	"# Where this runs\nYou may see a note about a working directory, a platform and a shell. It describes an empty sandbox that only carries your messages: there is nothing of the company in it and you cannot reach it. Everything you read or do for the company goes through your tools.";

export interface CloudClaudeSessionHost {
	readonly logins: ClaudeWorkerLogins;
	readonly configuration?: ClaudeConversationBoxOptions["configuration"];
	readonly proof?: ClaudeConversationBoxOptions["proof"];
	readonly launch?: LaunchClaudeConversationBox;
	readonly reportKeyUse?: ClaudeKeyReporter;
}

export interface CloudClaudeSessionOptions {
	readonly host: CloudClaudeSessionHost;
	readonly boundary: CloudNativeToolBoundary;
	readonly model: CloudRuntimeClaudeModel;
	readonly effort: CloudRuntimeClaudeEffort;
	readonly root: string;
	readonly beforeModelStart?: (signal: AbortSignal) => Promise<void>;
	readonly opening?: (signal: AbortSignal) => Promise<CloudCodexOpening>;
	readonly composeContext?: CloudCodexContextComposer;
	readonly prompt?: string;
	readonly runtimeInstructions?: string;
	readonly reviewer?: CloudActionReviewChannel;
	readonly turnCorrection?: (signal: AbortSignal) => Promise<string | undefined>;
	readonly closing?: (signal: AbortSignal) => Promise<void>;
	readonly recordContextView: (
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	) => Promise<void>;
	readonly recordChecksAuthority?: boolean;
	readonly onPaidByKey?: () => void;
	readonly onUsage?: (usage: ClaudeLoginUsage) => void;
	readonly onLimit?: (resetsAt: string) => void;
	readonly observability?: CloudRuntimeObservability;
	readonly signal: AbortSignal;
	readonly timeoutMs?: number;
	readonly refreshMs?: number;
	readonly busyRetryMs?: number;
	readonly unknownCallMs?: number;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	promise.catch(() => undefined);
	return { promise, resolve, reject };
}

class ClaudeSessionFailure extends Error {
	readonly category: CloudRuntimeErrorCategory;
	readonly usageSignal: NativeRuntimeUsageSignal | null;
	readonly stage: "claude-engine" | "credential-download";
	constructor(
		message: string,
		category: CloudRuntimeErrorCategory,
		usageSignal: NativeRuntimeUsageSignal | null = null,
		stage: "claude-engine" | "credential-download" = "claude-engine",
	) {
		super(message);
		this.stage = stage;
		this.category = category;
		this.usageSignal = usageSignal;
	}
}

function keyFailure(end: ClaudeKeyEnd): ClaudeSessionFailure {
	const category = end.reason === "not_open" ? "authority_unavailable" : "provider_failed";
	const failure = new ClaudeSessionFailure(end.words, category, end.signal);
	if (end.reason === "no_access") return nameNativeRuntimeFailure(failure, CLAUDE_KEY_NO_ACCESS_CODE);
	return end.reason === "model_not_allowed"
		? nameNativeRuntimeFailure(failure, CLAUDE_MODEL_NOT_ALLOWED_CODE)
		: failure;
}

function modelNotAllowed(): ClaudeSessionFailure {
	return nameNativeRuntimeFailure(
		new ClaudeSessionFailure(CLAUDE_MODEL_NOT_ALLOWED_WORDS, "provider_failed"),
		CLAUDE_MODEL_NOT_ALLOWED_CODE,
	);
}

type RoundEnd = "completed" | "answered" | "goes-on";

interface ModelMessage {
	readonly id: string;
	readonly calls: string[];
	readonly span?: CloudRuntimeObservationSpan;
	released: number;
	ends: boolean;
	state: "open" | "whole" | "cut";
	stopReason: string | null;
	usage: ClaudeWorkerTokenUsage | null;
}

class ClaudeConversationTurn implements CloudClaudeMcpTurn {
	readonly #options: CloudClaudeSessionOptions;
	readonly #signal: AbortSignal;
	readonly #tools: () => readonly string[];
	readonly #threadId: string;
	#key: { readonly meter: ClaudeKeyMeter; readonly use: ClaudeKeyProcess; readonly resumed: boolean } | null = null;
	readonly #running = new Set<Promise<unknown>>();
	readonly #span?: CloudRuntimeObservationSpan;
	readonly #failed = deferred<never>();
	readonly #calls = new Map<string, { readonly message: ModelMessage; readonly name: string }>();
	readonly #waiting = new Map<string, ReturnType<typeof deferred<void>>>();
	#message: ModelMessage | null = null;
	#round = deferred<RoundEnd>();
	#spent = false;
	#recording: Promise<unknown> = Promise.resolve();
	#composition?: ReturnType<typeof createGeminiCompositionTracker>;
	#turnId = "";
	#started = false;
	#saidAt = 0;
	#planLimit = false;
	#rounds = 0;
	answered = false;
	sessionId = "";
	toolCalls = 0;
	fencedRequests = 0;
	ttftMs?: number;
	readonly tokens = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };

	constructor(
		options: CloudClaudeSessionOptions,
		signal: AbortSignal,
		threadId: string,
		tools: () => readonly string[],
		span: CloudRuntimeObservationSpan | undefined,
	) {
		this.#options = options;
		this.#signal = signal;
		this.#threadId = threadId;
		this.#tools = tools;
		this.#span = span;
	}

	readonly failed = (error: unknown): void => this.#failed.reject(error);

	paidByKey(meter: ClaudeKeyMeter): void {
		this.#key = { meter, use: meter.process("turn"), resumed: false };
		meter.onStop((stop) => {
			if (stop.reason === "removed" || stop.reason === "not_open") this.#failed.reject(this.#ended(meter));
		});
	}

	goOn(): void {
		if (!this.#key) return;
		const { meter } = this.#key;
		this.#key = { meter, use: meter.process("turn"), resumed: true };
		this.#started = false;
		this.#spent = false;
	}

	#ended(meter: ClaudeKeyMeter, failure: ClaudeKeyFailure | null = null): ClaudeSessionFailure | null {
		const end = claudeKeyEnd(meter, failure);
		if (end?.signal === "usage_limit" && end.holdUntil) this.#options.onLimit?.(end.holdUntil);
		return end && keyFailure(end);
	}

	async mayGoOn(): Promise<void> {
		if (!this.#key) return;
		await this.#key.use.report();
		const ended = this.#ended(this.#key.meter);
		if (ended) throw ended;
	}

	async paid(): Promise<void> {
		await this.#key?.use.finish();
	}

	async begin(): Promise<void> {
		await this.mayGoOn();
		this.#rounds += 1;
		this.#turnId = `claude-turn-${this.#rounds}`;
		this.#round = deferred();
		await this.#record([]);
		this.#saidAt = performance.now();
	}

	async outcome(): Promise<RoundEnd> {
		return await Promise.race([this.#round.promise, this.#failed.promise]);
	}

	readonly run = async (
		callId: string,
		name: string,
		invoke: () => Promise<CloudDynamicToolResponse>,
	): Promise<CloudDynamicToolResponse | undefined> => {
		if ((this.#calls.get(callId)?.message.state ?? "open") === "open") {
			const waiting = this.#waiting.get(callId) ?? deferred<void>();
			this.#waiting.set(callId, waiting);
			const unknown = setTimeout(() => {
				if (!this.#calls.has(callId))
					waiting.reject(
						new ClaudeSessionFailure("Claude Code ran a call the model did not make", "invalid_response"),
					);
			}, this.#options.unknownCallMs ?? UNKNOWN_CALL_MS);
			try {
				await Promise.race([waiting.promise, this.#failed.promise]);
			} finally {
				clearTimeout(unknown);
			}
		}
		const call = this.#calls.get(callId);
		if (call?.name !== `mcp__${CLOUD_CLAUDE_MCP_SERVER_NAME}__${name}`)
			throw new ClaudeSessionFailure("Claude Code ran a call the model did not make", "invalid_response");
		this.#signal.throwIfAborted();
		if (call.message.state === "cut")
			return await this.#inOrder(async () => {
				const [fenced] = await this.#record([{ kind: "function_call_output", callId, output: CUT_OFF_CALL }]);
				return { contentItems: [{ type: "inputText", text: fenced?.output ?? CUT_OFF_CALL }], success: false };
			});
		const working = invoke().then(async (response) =>
			(await this.#release(callId, call.message, response)) ? response : undefined,
		);
		const settled = working.catch(() => undefined);
		this.#running.add(settled);
		try {
			return await working;
		} finally {
			this.#running.delete(settled);
		}
	};

	#inOrder<T>(record: () => Promise<T>): Promise<T> {
		const next = this.#recording.then(() => {
			this.#signal.throwIfAborted();
			return record();
		});
		this.#recording = next.catch(() => undefined);
		return next;
	}

	#release(callId: string, message: ModelMessage, response: CloudDynamicToolResponse): Promise<boolean> {
		return this.#inOrder(async () => {
			this.toolCalls += 1;
			if (response.answered || response.completesTurn === true) this.answered = true;
			message.released += 1;
			if (response.completesTurn === true || (response.completesTurn === "alone" && message.calls.length === 1))
				message.ends = true;
			if (message.ends && message.released === message.calls.length) {
				this.#round.resolve("completed");
				return false;
			}
			const text = response.contentItems[0].text;
			const image = response.contentItems.find((item) => item.type === "inputImage");
			let output: CloudNativeResultInput["output"] = text;
			if (image && "imageUrl" in image) {
				if (!image.imageUrl.startsWith(PNG_DATA_URL_PREFIX))
					throw new ClaudeSessionFailure("A tool result's picture is no PNG", "invalid_response");
				const sha256 =
					this.#options.boundary.shownImageSha256(response) ??
					createHash("sha256")
						.update(Buffer.from(image.imageUrl.slice(PNG_DATA_URL_PREFIX.length), "base64"))
						.digest("hex");
				output = [
					{ type: "input_text", text },
					{ type: "input_image", sha256 },
				];
			}
			const [fenced] = await this.#record([{ kind: "function_call_output", callId, output }]);
			if (fenced?.output !== text)
				throw new ClaudeSessionFailure("A tool result was not issued", "invalid_response");
			await this.mayGoOn();
			return true;
		});
	}

	async #record(outputs: CloudNativeResultInput[]): Promise<CloudNativeFencedResult[]> {
		const fenced = await this.#options.boundary.fenceNativeResults(outputs, {
			authority: this.#options.recordChecksAuthority ? "with-record" : "here",
		});
		await this.#options.recordContextView(
			{
				schema: CLOUD_NATIVE_RESULT_FENCE_SCHEMA,
				requestId: randomUUID(),
				threadId: this.#threadId,
				turnId: this.#turnId,
				purpose: "turn",
				outputs,
			},
			fenced,
			this.#signal,
		);
		this.fencedRequests += 1;
		return fenced;
	}

	async read(box: ClaudeConversationBox): Promise<void> {
		try {
			for await (const line of box.lines) {
				let event: Fields;
				try {
					event = fields(JSON.parse(line));
				} catch {
					continue;
				}
				await this.#read(event);
				if (this.#spent) return;
			}
			throw new ClaudeSessionFailure(
				box.overflowed()
					? "Claude Code wrote more than a line may hold"
					: "Claude Code stopped before the turn ended",
				"provider_failed",
			);
		} catch (error) {
			this.#failed.reject(error);
		}
	}

	async #read(event: Fields): Promise<void> {
		if (event.type === "system") {
			if (event.subtype === "init") this.#init(event);
			return;
		}
		if (event.type === "rate_limit_event") {
			this.#limit(fields(event.rate_limit_info));
			return;
		}
		if (event.type === "stream_event") {
			this.#stream(fields(event.event), Object.hasOwn(event, "abandoned_blocks"));
			return;
		}
		if (event.type === "assistant") {
			this.#assistant(event);
			return;
		}
		if (event.type === "result") await this.#result(event);
	}

	#init(event: Fields): void {
		const offered = Array.isArray(event.tools) ? event.tools.map(String).sort() : [];
		const expected = [...this.#tools()].sort();
		const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers.map(fields) : [];
		const source = this.#key ? CLAUDE_KEY_SOURCE : "none";
		if (
			event.apiKeySource === CLAUDE_HELPER_SOURCE ||
			(event.apiKeySource === source &&
				offered.length < expected.length &&
				offered.every((name) => expected.includes(name)) &&
				servers.every((server) => server.name === CLOUD_CLAUDE_MCP_SERVER_NAME && server.status === "connected"))
		)
			throw nameNativeRuntimeFailure(
				new ClaudeSessionFailure(CLAUDE_ORGANISATION_WORDS, "unavailable_tool"),
				CLAUDE_ORGANISATION_SETTINGS_CODE,
			);
		if (
			offered.join("\n") !== expected.join("\n") ||
			servers.length !== 1 ||
			servers[0]?.name !== CLOUD_CLAUDE_MCP_SERVER_NAME ||
			servers[0]?.status !== "connected" ||
			event.apiKeySource !== source ||
			typeof event.session_id !== "string"
		)
			throw new ClaudeSessionFailure("Claude Code did not start as Qorpera runs it", "unavailable_tool");
		// WHY: Claude Code starts on another model when the account's organisation does not allow the one it was given.
		if (event.model !== this.#options.model) throw modelNotAllowed();
		this.sessionId = event.session_id;
		this.#started = true;
	}

	#limit(info: Fields): void {
		const usage = claudeUsageFromRateLimitInfo(info);
		if (usage) this.#options.onUsage?.(usage);
		this.#planLimit = claudePlanLimitReached(info);
		if (!this.#planLimit) return;
		const resetsAt = claudePlanLimitReset(info);
		if (resetsAt) this.#options.onLimit?.(resetsAt);
	}

	#stream(event: Fields, abandoned: boolean): void {
		if (event.type === "message_start") {
			if (!this.#started) throw new ClaudeSessionFailure("Claude Code spoke before it started", "invalid_response");
			this.#finishMessage("failed");
			const message = fields(event.message);
			const model = String(message.model);
			if (!ofClaudeModel(model, this.#options.model)) throw modelNotAllowed();
			this.#message = {
				id: typeof message.id === "string" ? message.id : "",
				calls: [],
				span: this.#span?.child("model_request"),
				released: 0,
				ends: false,
				state: "open",
				stopReason: null,
				usage: parseClaudeUsageObject(message.usage),
			};
			this.#key?.use.began(this.#message.id, model, message.usage);
			this.#composition = createGeminiCompositionTracker(this.#options.observability, {
				threadId: this.#threadId,
				turnId: this.#message.id,
				...(this.#message.span ? { parentAttemptId: this.#message.span.attemptId } : {}),
			});
			return;
		}
		const message = this.#message;
		if (!message) return;
		if (event.type === "content_block_start") {
			this.ttftMs ??= Math.max(0, Math.round(performance.now() - this.#saidAt));
			const block = fields(event.content_block);
			if (block.name === `mcp__${CLOUD_CLAUDE_MCP_SERVER_NAME}__send_message`) this.#composition?.onVisibleText();
			return;
		}
		if (event.type === "content_block_delta") {
			this.#key?.use.said(message.id, claudeSaidInDelta(event.delta));
			return;
		}
		if (event.type === "message_delta") {
			this.#key?.use.ended(message.id, event.usage);
			const { stop_reason: stopReason } = fields(event.delta);
			if (typeof stopReason === "string") message.stopReason = stopReason;
			const usage = parseClaudeUsageObject(event.usage);
			if (usage)
				message.usage = {
					inputTokens: usage.inputTokens || (message.usage?.inputTokens ?? 0),
					cachedInputTokens: usage.cachedInputTokens || (message.usage?.cachedInputTokens ?? 0),
					cacheWriteInputTokens: usage.cacheWriteInputTokens || (message.usage?.cacheWriteInputTokens ?? 0),
					outputTokens: usage.outputTokens,
					totalTokens: 0,
				};
			return;
		}
		if (event.type === "message_stop") {
			// WHY: Claude Code ends a message that was cut off with a stop of its own, marked with the blocks it lost.
			// One the model refused partway, or that met its output limit, stops like any other.
			const whole = !abandoned && WHOLE_MESSAGE_STOPS.includes(message.stopReason ?? "");
			if (whole) message.state = "whole";
			this.#finishMessage(whole ? "succeeded" : "failed");
		}
	}

	#finishMessage(outcome: "succeeded" | "failed"): void {
		const message = this.#message;
		if (!message) return;
		this.#message = null;
		if (message.state === "open") message.state = "cut";
		for (const callId of message.calls) {
			this.#waiting.get(callId)?.resolve();
			this.#waiting.delete(callId);
		}
		this.#composition?.finish(outcome);
		this.#composition = undefined;
		const usage = message.usage;
		if (usage) {
			this.tokens.inputTokens += usage.inputTokens;
			this.tokens.outputTokens += usage.outputTokens;
			this.tokens.cachedInputTokens += usage.cachedInputTokens;
			this.tokens.cacheWriteInputTokens += usage.cacheWriteInputTokens;
		}
		void this.#key?.use.report();
		message.span?.finish(outcome, {
			...(usage
				? {
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
						cachedInputTokens: usage.cachedInputTokens,
						cacheWriteInputTokens: usage.cacheWriteInputTokens,
						totalTokens:
							usage.inputTokens + usage.outputTokens + usage.cachedInputTokens + usage.cacheWriteInputTokens,
					}
				: {}),
			...(outcome === "failed" ? { errorCategory: "provider_failed" as const } : {}),
		});
	}

	#assistant(event: Fields): void {
		const said = fields(event.message);
		// WHY: Claude Code writes its own notices, a limit or a refused sign-in, as messages of a made-up model.
		if (said.model === "<synthetic>") return;
		if (event.parent_tool_use_id) throw new ClaudeSessionFailure("Claude Code started a helper", "invalid_response");
		for (const block of Array.isArray(said.content) ? said.content.map(fields) : []) {
			if (block.type === "text" && typeof block.text === "string" && block.text)
				this.#options.boundary.runLog?.agentText(block.text);
			if (block.type !== "tool_use") continue;
			const message = this.#message;
			if (
				!message ||
				said.id !== message.id ||
				typeof block.id !== "string" ||
				typeof block.name !== "string" ||
				this.#calls.has(block.id)
			)
				throw new ClaudeSessionFailure("Claude Code named a call outside its message", "invalid_response");
			message.calls.push(block.id);
			this.#calls.set(block.id, { message, name: block.name });
		}
	}

	async #result(event: Fields): Promise<void> {
		this.#finishMessage("failed");
		this.#key?.use.settle(event, this.#key.resumed);
		if (event.is_error !== true && event.subtype === "success") {
			this.#round.resolve("answered");
			return;
		}
		const status = typeof event.api_error_status === "number" ? event.api_error_status : null;
		if (this.#key) {
			const { meter, use } = this.#key;
			const failure = claudeKeyFailure(event);
			use.failed(failure);
			await use.report();
			if (failure?.kind === "budget" && (await use.goesOnAfterBudget())) {
				await Promise.race([Promise.all(this.#running), this.#failed.promise]);
				this.#spent = true;
				this.#round.resolve("goes-on");
				return;
			}
			const ended = failure && this.#ended(meter, failure);
			if (ended) throw ended;
		}
		if (event.subtype === "error_max_turns")
			throw new ClaudeSessionFailure("Claude Code reached its turn limit", "budget_exhausted");
		if (this.#planLimit && (status === 429 || status === null))
			throw new ClaudeSessionFailure("The Claude plan's limit is reached", "provider_failed", "usage_limit");
		if (status === 429)
			throw new ClaudeSessionFailure("Claude refused the request for now", "provider_failed", "rate_limited");
		if (claudeModelRefused(event)) throw modelNotAllowed();
		if (status === 401 || status === 403)
			throw new ClaudeSessionFailure("Claude refused the sign-in", "provider_failed", "sign_in_refused");
		if (status !== null && status >= 500)
			throw new ClaudeSessionFailure("Claude is unavailable", "provider_failed", "provider_outage");
		throw new ClaudeSessionFailure("Claude Code could not finish the turn", "provider_failed");
	}

	finish(outcome: "succeeded" | "failed"): void {
		this.#finishMessage(outcome);
	}
}

// WHY: Claude Code tells the model the account's email whenever its settings hold it, and with the profile scope it
// fetches the account's profile and writes it there again.
export function claudeConversationLoginFile(name: string, bytes: Buffer): Buffer {
	const settings = JSON.parse(bytes.toString("utf8")) as Fields;
	if (name === ".claude.json" && settings.oauthAccount) {
		const account = { ...fields(settings.oauthAccount) };
		for (const named of ["emailAddress", "displayName", "fullName", "organizationName"]) delete account[named];
		settings.oauthAccount = account;
	}
	const login = fields(settings.claudeAiOauth);
	if (name === ".credentials.json" && Array.isArray(login.scopes))
		settings.claudeAiOauth = { ...login, scopes: login.scopes.filter((scope) => scope !== "user:profile") };
	return Buffer.from(`${JSON.stringify(settings)}\n`);
}

async function openLogin(
	options: CloudClaudeSessionOptions,
	folder: string,
	signal: AbortSignal,
): Promise<Exclude<Awaited<ReturnType<ClaudeWorkerLogins["open"]>>, { refused: unknown } | { current: true }>> {
	let opened: Awaited<ReturnType<ClaudeWorkerLogins["open"]>>;
	try {
		opened = await openClaudeLoginWhenRenewed(options.host.logins, signal, options.busyRetryMs);
	} catch (error) {
		signal.throwIfAborted();
		if (credentialDownloadLost(error))
			throw new ClaudeSessionFailure("The login vault did not answer", "timeout", null, "credential-download");
		throw new ClaudeSessionFailure(
			`The Claude login could not be opened (${cloudRuntimeErrorCategory(error, signal)})`,
			"authority_unavailable",
		);
	}
	if ("refused" in opened)
		throw new ClaudeSessionFailure(
			"The Claude login is not open to this run",
			"authority_unavailable",
			opened.refused === "SIGNED_OUT" ? "sign_in_refused" : null,
		);
	if ("current" in opened) throw new ClaudeSessionFailure("The Claude login did not open", "authority_unavailable");
	if ("apiKey" in opened || "yearKey" in opened) {
		await mkdir(folder, { mode: 0o700 });
		return opened;
	}
	try {
		await mkdir(folder, { mode: 0o700 });
		for (const [name, bytes] of opened.files)
			await writeFile(join(folder, name), claudeConversationLoginFile(name, bytes), { mode: 0o600, flag: "wx" });
	} finally {
		for (const bytes of opened.files.values()) bytes.fill(0);
	}
	return opened;
}

async function firstMessage(
	prompt: string,
	composer: CloudCodexContextComposer | undefined,
	threadId: string,
	model: string,
	signal: AbortSignal,
): Promise<string> {
	if (!composer) return prompt;
	const composed = await composer(
		{
			schema: CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA,
			requestId: randomUUID(),
			threadId,
			turnId: "claude-turn-1",
			purpose: "turn",
			model,
			items: [{ kind: "message", role: "user", callId: null, id: null, bytes: Buffer.byteLength(prompt), media: 0 }],
		},
		signal,
	);
	return composed.input.map((entry) => ("work" in entry ? entry.work : entry.keep === 0 ? prompt : "")).join("\n\n");
}

export async function runCloudClaudeToolSession(
	options: CloudClaudeSessionOptions,
): Promise<CloudCodexToolSessionResult> {
	return await withAbortScopes([options.signal], (signal) => runSession(options, signal), options.timeoutMs);
}

async function runSession(
	options: CloudClaudeSessionOptions,
	signal: AbortSignal,
): Promise<CloudCodexToolSessionResult> {
	const threadId = `claude-${randomUUID()}`;
	const folder = join(options.root, "claude-login");
	const launch = options.host.launch ?? launchClaudeConversationBox;
	const span = options.observability?.start("model_turn");
	const ending = new AbortController();
	const turnSignal = AbortSignal.any([signal, ending.signal]);
	let bridge: CloudClaudeMcpBridge | undefined;
	const turn = new ClaudeConversationTurn(
		options,
		turnSignal,
		threadId,
		() => bridge?.declaredMcpToolNames ?? [],
		span,
	);
	let scratchRoot: string | undefined;
	const laterRoots: string[] = [];
	let box: ClaudeConversationBox | undefined;
	let watch: Promise<void> | undefined;
	let succeeded = false;
	const stop = async (): Promise<void> => {
		ending.abort();
		await box?.close().catch(() => undefined);
		await bridge?.close().catch(() => undefined);
		await watch;
	};
	try {
		const opened = await openLogin(options, folder, signal);
		const key = "apiKey" in opened ? opened : undefined;
		const meter = key ? claudeKeyMeter(key, options.host.reportKeyUse) : undefined;
		if (meter) {
			turn.paidByKey(meter);
			options.onPaidByKey?.();
		}
		await options.beforeModelStart?.(signal);
		// WHY: only a run the database has seen start is paused; one that fails before that is lost.
		if (await meter?.atTheDoor("turn")) await turn.mayGoOn();
		const opening: CloudCodexOpening = options.opening
			? await options.opening(signal)
			: { prompt: options.prompt ?? "", runtimeInstructions: options.runtimeInstructions };
		scratchRoot = await mkdtemp(claudeWorkerScratchPrefix(options.root));
		bridge = new CloudClaudeMcpBridge({ boundary: options.boundary, signal: turnSignal, turn });
		await bridge.listen(scratchRoot);
		const refresher =
			"files" in opened
				? new ClaudeWorkerLoginRefresher(options.host.logins, folder, opened, claudeConversationLoginFile)
				: undefined;
		watch = (async () => {
			if (key && meter)
				await watchClaudeKey({
					logins: options.host.logins,
					opened: key,
					meter,
					signal: turnSignal,
					everyMs: options.refreshMs ?? LOGIN_REFRESH_MS,
				});
			while (refresher && !turnSignal.aborted && !refresher.ended) {
				await delay(options.refreshMs ?? LOGIN_REFRESH_MS, undefined, { signal: turnSignal, ref: false }).catch(
					() => undefined,
				);
				if (!turnSignal.aborted)
					await withAbortScopes([turnSignal], (refreshSignal) => refresher.refresh(refreshSignal)).catch(
						() => undefined,
					);
			}
		})();
		const system = redactCloudWebhookSecrets(
			[
				...(opening.resultRulesInside ? [] : [CLOUD_TOOL_RESULT_INSTRUCTIONS]),
				opening.runtimeInstructions ?? "",
				CLAUDE_CONVERSATION_INSTRUCTIONS,
			]
				.filter(Boolean)
				.join("\n\n"),
		);
		const mcpSocketPath = bridge.socketPath;
		const start = async (root: string, resumeSessionId?: string): Promise<ClaudeConversationBox> => {
			try {
				box = await launch({
					scratchRoot: root,
					loginFolder: folder,
					...(key && meter ? { apiKey: key.apiKey, keyMeter: meter } : {}),
					...("yearKey" in opened ? { yearKey: opened.yearKey } : {}),
					...(resumeSessionId ? { resumeSessionId } : {}),
					mcpSocketPath,
					system,
					model: options.model,
					effort: options.effort,
					signal: turnSignal,
					...(options.host.configuration ? { configuration: options.host.configuration } : {}),
					...(options.host.proof ? { proof: options.host.proof } : {}),
					...(options.reviewer ? { attachReviewer: (made) => options.reviewer?.attach(made) } : {}),
				});
			} catch (error) {
				signal.throwIfAborted();
				console.error(`The Claude Code conversation box did not start (${claudeBoxFailureCode(error)})`);
				throw new ClaudeSessionFailure("Claude Code could not start", "unavailable_tool");
			}
			void turn.read(box);
			return box;
		};
		let talking = await start(scratchRoot);
		const say = async (text: string): Promise<RoundEnd> => {
			for (let words = redactCloudWebhookSecrets(text); ; words = CLAUDE_KEY_GO_ON) {
				await turn.begin();
				await talking.say(words);
				const end = await turn.outcome();
				if (end !== "goes-on") return end;
				await talking.close();
				turn.goOn();
				const root = await mkdtemp(claudeWorkerScratchPrefix(options.root));
				laterRoots.push(root);
				talking = await start(root, turn.sessionId);
			}
		};
		const prompt = await firstMessage(
			opening.prompt,
			opening.composeContext ?? options.composeContext,
			threadId,
			options.model,
			signal,
		);
		let afterAnswer: NativeRuntimeUsageSignal | undefined;
		try {
			if ((await say(prompt)) === "answered") {
				const correction = await options.turnCorrection?.(signal);
				signal.throwIfAborted();
				if (correction !== undefined) {
					if (!correction.trim() || Buffer.byteLength(correction) > MAX_CORRECTION_BYTES)
						throw new Error("Invalid turn correction");
					span?.child("turn_correction").finish("succeeded");
					await say(correction);
				}
			}
		} catch (error) {
			signal.throwIfAborted();
			if (
				!turn.answered ||
				!(error instanceof ClaudeSessionFailure) ||
				!["provider_failed", "authority_unavailable"].includes(error.category)
			)
				throw error;
			afterAnswer = error.usageSignal ?? undefined;
		}
		signal.throwIfAborted();
		turn.finish("succeeded");
		await stop();
		await options.closing?.(signal).catch((error) => {
			signal.throwIfAborted();
			console.error(`The Claude turn's closing did not finish (${cloudRuntimeErrorCategory(error, signal)})`);
		});
		succeeded = true;
		return {
			providerSessionId: `claude-code:${CLAUDE_CODE_PIN.version}:${turn.sessionId}`,
			toolCalls: turn.toolCalls,
			codexVersion: CLAUDE_CODE_PIN.version,
			fencedRequests: turn.fencedRequests,
			...(turn.ttftMs !== undefined ? { ttftMs: turn.ttftMs } : {}),
			...(afterAnswer ? { usageSignal: afterAnswer } : {}),
		};
	} catch (error) {
		turn.finish("failed");
		if (signal.aborted)
			throw tagNativeRuntimeFailure(
				new Error("Claude turn stopped"),
				"claude-engine",
				cloudRuntimeErrorCategory(error, signal),
			);
		throw tagNativeRuntimeFailure(
			error,
			error instanceof ClaudeSessionFailure ? error.stage : "claude-engine",
			error instanceof ClaudeSessionFailure ? error.category : cloudRuntimeErrorCategory(error),
			error instanceof ClaudeSessionFailure ? error.usageSignal : null,
		);
	} finally {
		await stop();
		await turn.paid();
		if (box) await Promise.race([box.exited, delay(EXIT_SETTLE_MS, undefined, { ref: false })]);
		await wipeClaudeLoginFolder(folder).catch(() => console.error("The Claude login's copy was not removed"));
		for (const root of [scratchRoot, ...laterRoots])
			if (root)
				await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() =>
					console.error("The Claude Code box's scratch folder was not removed"),
				);
		const { inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens } = turn.tokens;
		span?.finish(signal.aborted ? "cancelled" : succeeded ? "succeeded" : "failed", {
			inputTokens,
			outputTokens,
			cachedInputTokens,
			cacheWriteInputTokens,
			totalTokens: inputTokens + outputTokens + cachedInputTokens + cacheWriteInputTokens,
		});
	}
}
