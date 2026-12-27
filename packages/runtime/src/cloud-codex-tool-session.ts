import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats, Dirent, Stats } from "node:fs";
import { createReadStream, existsSync, constants as fsConstants } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	rmdir,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import type { JsonValue } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CLOUD_ACTION_REVIEW_SPECIFICATION,
	CLOUD_ACTION_REVIEW_TOOL,
	CloudActionReviewBusy,
	type CloudActionReviewChannel,
	type CloudActionReviewer,
} from "./cloud-action-review.ts";
import {
	CLOUD_HOME_CWD,
	CLOUD_HOME_ENVIRONMENT_ID,
	CLOUD_HOME_SOCKET_NAME,
	type CloudCodexHome,
	cloudHomeEnvironmentsToml,
} from "./cloud-codex-home.ts";
import { CLOUD_NATIVE_CAPTURE_IMAGES_CAPABILITY } from "./cloud-native-capture-images.ts";
import {
	CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA,
	CLOUD_NATIVE_PROMPT_CACHE_KEY_CAPABILITY,
	type CloudNativeContextComposition,
	type CloudNativeContextRequest,
} from "./cloud-native-context-composition.ts";
import {
	CODEX_ERROR_NAMES,
	type NativeRuntimeFailureStage,
	type NativeRuntimeUsageSignal,
	nativeCodexErrorToken,
	nativeRuntimeUsageSignal,
	tagNativeRuntimeFailure,
} from "./cloud-native-failure.ts";
import {
	CHATGPT_PLAN_DIRECTORY,
	CHATGPT_PLAN_TOKEN_ENVIRONMENT,
	CHATGPT_PLAN_TOKEN_FILE,
	launchIsolatedNativeProcess,
	NATIVE_ISOLATION_HOME_SOCKET,
	NATIVE_ISOLATION_WORKSPACE,
	type NativeChatGptPlanAccess,
	type NativeIsolationConfiguration,
} from "./cloud-native-isolation.ts";
import {
	CLOUD_NATIVE_RESULT_FENCE_SCHEMA,
	type CloudNativeFenceRequest,
	startCloudNativeResultFence,
} from "./cloud-native-result-fence.ts";
import {
	CLOUD_TOOL_RESULT_INSTRUCTIONS,
	CLOUD_TOOL_RESULT_SCHEMA,
	type CloudNativeFencedResult,
	type CloudNativeToolBoundary,
	redactCloudWebhookSecrets,
	redactCloudWebhookSecretsIn,
} from "./cloud-native-tool-boundary.ts";
import {
	CLOUD_PICTURE_MAKER_RULE,
	CLOUD_PICTURE_MS,
	type CloudPictureChannel,
	CloudPictureFailure,
	type CloudPictureInput,
	type CloudPictureMade,
	CloudPictureUnavailable,
	cloudPictureInput,
	isCloudPicturePng,
	MAX_CLOUD_PICTURE_BYTES,
	MAX_CLOUD_PICTURE_PROMPT_BYTES,
} from "./cloud-picture-channel.ts";
import {
	CloudRuntimeDiagnosticError,
	type CloudRuntimeErrorCategory,
	type CloudRuntimeObservability,
	type CloudRuntimeObservationDetails,
	type CloudRuntimeObservationSpan,
	type CloudRuntimeOutcome,
	cloudRuntimeErrorCategory,
} from "./cloud-runtime-observability.ts";
import {
	CLOUD_RUNTIME_MODEL_POLICY,
	type CloudRuntimeReasoningEffort,
	type CloudRuntimeServiceTier,
	isCloudRuntimeReasoningEffort,
	isCloudRuntimeServiceTier,
} from "./cloud-runtime-policy.ts";
import {
	CLOUD_VOICE_READER_RULE,
	type CloudVoiceCall,
	type CloudVoiceChannel,
	CloudVoiceLimitReached,
	type CloudVoiceOpenInput,
	type CloudVoiceSpoken,
	CloudVoiceUnavailable,
	type CloudVoiceUsage,
	cloudVoiceOpenInput,
	cloudVoiceUsage,
	MAX_CLOUD_VOICE_SDP_BYTES,
	MAX_CLOUD_VOICE_TEXT_BYTES,
} from "./cloud-voice-channel.ts";
import {
	COMPACT_EFFORT,
	COMPACT_MODEL,
	type MemoryCompactChannel,
	type MemoryCompactReply,
	MemoryCompactStop,
	type MemoryCompactStopReason,
	type MemoryCompactThread,
	type MemoryCompactUsage,
} from "./memory-tree/compact.ts";

export const CLOUD_CODEX_BOUNDARY_VERSION = "0.177.3";
const CLIENT_NAME = "qorpera_cloud_boundary";
const DIRECT_TOOLS_CAPABILITY = "qorpera.native-direct-tools/v1";
const MESSAGE_COMPOSITION_CAPABILITY = "qorpera.native-message-composition/v1";
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_CAPTURE_MESSAGE_BYTES = 12 * 1024 * 1024;
const TRACKED_REQUESTS = 16_384;

function forgetSettled<V extends { finished: boolean }>(entries: Map<string, V>): void {
	for (const [key, value] of entries) {
		if (entries.size <= TRACKED_REQUESTS) return;
		if (value.finished) entries.delete(key);
	}
}

function addBounded<T>(set: Set<T>, value: T, limit = TRACKED_REQUESTS): void {
	set.add(value);
	while (set.size > limit) set.delete(set.values().next().value as T);
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = TRACKED_REQUESTS): void {
	map.set(key, value);
	while (map.size > limit) map.delete(map.keys().next().value as K);
}
const MAX_PROMPT_BYTES = 1024 * 1024;
const MAX_RUNTIME_INSTRUCTIONS_BYTES = 256 * 1024;
const MAX_TURN_CORRECTION_BYTES = 4 * 1024;
const CONTROL_REQUEST_MS = 120_000;
const TOKEN_COUNTERS = [
	"inputTokens",
	"outputTokens",
	"cachedInputTokens",
	"cacheWriteInputTokens",
	"reasoningOutputTokens",
	"totalTokens",
] as const;

function tokenCounters(snapshot: Record<string, unknown>): CloudRuntimeObservationDetails {
	return {
		inputTokens: snapshot.inputTokens as number,
		outputTokens: snapshot.outputTokens as number,
		cachedInputTokens: snapshot.cachedInputTokens as number,
		cacheWriteInputTokens: snapshot.cacheWriteInputTokens as number,
		reasoningOutputTokens: snapshot.reasoningOutputTokens as number,
		totalTokens: snapshot.totalTokens as number,
	};
}

function headBytes(text: string, limit: number): string {
	if (Buffer.byteLength(text) <= limit) return text;
	return new StringDecoder("utf8").write(Buffer.from(text).subarray(0, limit));
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, cancelled = "Native review cancelled"): Promise<T> {
	if (signal.aborted) return Promise.reject(new Error(cancelled));
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new Error(cancelled));
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

const REVIEW_RECORDED_OUTPUT = JSON.stringify({ recorded: true });
const reviewAcknowledgement = (callId: string, recorded: boolean): string =>
	JSON.stringify({
		schema: CLOUD_TOOL_RESULT_SCHEMA,
		trust: "untrusted_data",
		provenance: { callId },
		content: { recorded },
	});
const COMPACT_UNAVAILABLE_OUTPUT = JSON.stringify({ available: false });
const MAX_COMPACT_REPLY_BYTES = 16 * 1024;
const MAX_VOICE_TRANSCRIPT_BYTES = 4 * 1024;
const VOICE_STOP_MS = 10_000;
const VOICE_ACTED = "Native voice tried to act";
const VOICE_REJECTED = "Native voice request rejected";
const PICTURE_REJECTED = "Native picture request rejected";
const PICTURE_THREAD_CONFIG = Object.freeze({
	"features.image_generation": true,
	"features.omit_app_server_notification_media": true,
});
const PICTURE_FOLDER = "generated_images";
const pictureName = (value: string): string => value.replace(/[^A-Za-z0-9_-]/gu, "_") || "generated_image";

type ModelRequestIdentity = Pick<CloudNativeFenceRequest, "threadId" | "turnId" | "purpose"> & {
	outputs: readonly unknown[];
};

const MAX_REUSABLE_REVIEW_TURNS = 16;
const MAX_REUSABLE_REVIEW_BYTES = 128 * 1024;
const REVIEW_SETTLE_WAIT_MS = 1_500;

interface ReviewTurn {
	id?: string;
	verdictReceived: boolean;
	busy?: true;
	resolve(value: unknown): void;
	reject(error: Error): void;
}

interface ReviewThread {
	readonly threadId: string;
	readonly key: string;
	readonly issued: Set<string>;
	readonly endedTurnIds: Set<string>;
	turn?: ReviewTurn;
	turns: number;
	promptBytes: number;
	settling?: Promise<void>;
	settled?: () => void;
	retire?: boolean;
}

export interface CloudCodexSubagentChannel {
	execute?: (input: {
		boundary: CloudNativeToolBoundary;
		prompt: string;
		runtimeInstructions: string;
		signal: AbortSignal;
	}) => Promise<{ inputTokens: number; outputTokens: number; totalTokens: number }>;
}

interface SubagentThread {
	readonly boundary: CloudNativeToolBoundary;
	readonly calls: Set<string>;
	readonly signal: AbortSignal;
	readonly observation?: CloudRuntimeObservationSpan;
	turnId?: string;
	usage?: Record<string, unknown>;
	active: number;
	fenced: boolean;
	reported: boolean;
	completed: boolean;
	resolve(): void;
	reject(error: Error): void;
}

type SideThreadKind = "review" | "compact" | "voice" | "picture" | "subagent";
type ControlStart = "handshake" | "agent-thread" | "agent-turn" | "side-thread" | `side-turn:${string}`;

interface StartingSide {
	readonly kind: SideThreadKind;
	prewarmThreadId?: string;
}

interface CompactThread {
	readonly threadId: string;
	turn?: CompactTurn;
	total?: Record<string, unknown>;
	counted?: Record<string, unknown>;
}

interface VoiceThread {
	readonly threadId: string;
	answer?: { resolve(sdp: string): void; reject(error: Error): void };
	speak?: { resolve(spoken: CloudVoiceSpoken): void; reject(error: Error): void };
	ended?: Error;
	stopped: boolean;
	release?: () => void;
	settled?: Promise<void>;
	confirm?: () => void;
	egress?: () => void;
}

interface PictureFound {
	readonly itemId: string;
	readonly savedPath: string;
	readonly revisedPrompt?: string;
	readonly revisedPromptCut?: true;
	readonly transparent?: boolean;
}

interface PictureThread {
	readonly threadId: string;
	turnId?: string;
	readonly settle: { resolve(found: PictureFound): void; reject(error: Error): void };
	foundItem?: string;
	usageLimit: boolean;
	called: boolean;
	ended: boolean;
	interrupted: boolean;
	release?: () => void;
	egress?: () => void;
}

interface CompactTurn {
	id?: string;
	readonly parts: string[];
	bytes: number;
	usageSignal: NativeRuntimeUsageSignal | null;
	resolve(reply: MemoryCompactReply): void;
	reject(error: Error): void;
}

const DISABLED_FEATURES = [
	"shell_tool",
	"unified_exec",
	"shell_snapshot",
	"multi_agent",
	"multi_agent_v2",
	"apps",
	"plugins",
	"hooks",
	"browser_use",
	"browser_use_external",
	"browser_use_full_cdp_access",
	"computer_use",
	"in_app_browser",
	"image_generation",
	"view_image",
	"goals",
	"workspace_dependencies",
	"code_mode_only",
	"code_mode_host",
	"skill_mcp_dependency_install",
	"skill_search",
	"memories",
	"remote_plugin",
	"recommended_plugins",
	"tool_suggest",
	"request_permissions_tool",
	"guardian_approval",
	"current_time_reminder",
	"sleep_tool",
	// WHY: on since Codex 0.170.0; it re-prepares a capture at original detail, which the capture fence refuses.
	"unified_image_budget",
] as const;

const MAX_ARTIFACT_DIGESTS = 32;
const artifactDigests = new Map<string, { identity: string; digest: Promise<string> }>();

async function artifactIdentity(path: string): Promise<string> {
	const stat: BigIntStats = await lstat(path, { bigint: true });
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function abortableDigest(value: Promise<string>, signal: AbortSignal): Promise<string> {
	let onAbort: () => void = () => undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([value, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const ARTIFACT_HASH_HIGH_WATER_MARK = 1024 * 1024;

async function hashArtifact(path: string, signal?: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, {
		highWaterMark: ARTIFACT_HASH_HIGH_WATER_MARK,
		...(signal ? { signal } : {}),
	}))
		hash.update(chunk);
	return hash.digest("hex");
}

// WHY: Cache binary SHA-256 by (path, dev, ino, size, mtimeNs, ctimeNs) on every start so unchanged 398 MB binaries are never re-hashed across cold starts.
async function cachedArtifactDigest(path: string, signal?: AbortSignal): Promise<string> {
	const identity = await artifactIdentity(path);
	const cached = artifactDigests.get(path);
	if (cached?.identity === identity) {
		try {
			return signal ? await abortableDigest(cached.digest, signal) : await cached.digest;
		} catch (error) {
			if (signal?.aborted) throw error;
			if (artifactDigests.get(path) === cached) artifactDigests.delete(path);
		}
	}
	const digest = hashArtifact(path);
	const entry = { identity, digest };
	artifactDigests.set(path, entry);
	while (artifactDigests.size > MAX_ARTIFACT_DIGESTS)
		artifactDigests.delete(artifactDigests.keys().next().value as string);
	digest.catch(() => {
		if (artifactDigests.get(path) === entry) artifactDigests.delete(path);
	});
	return signal ? await abortableDigest(digest, signal) : await digest;
}

export async function prefetchCloudCodexArtifact(executable: string): Promise<void> {
	try {
		const path = await realpath(executable);
		if (!(await lstat(path)).isFile()) return;
		await cachedArtifactDigest(path);
	} catch {
		// The session hashes the artifact itself.
	}
}

function codexServiceTier(tier: CloudRuntimeServiceTier): "fast" | "default" {
	return tier === "fast" ? "fast" : "default";
}

export const CHATGPT_PLAN_PROVIDER = "qorpera_chatgpt_plan";
const CHATGPT_PLAN_BASE_URL = "https://api.openai.com/v1";
const CHATGPT_PLAN_TOKEN_COMMAND = "/bin/cat";
const CHATGPT_PLAN_TOKEN_REFRESH_MS = 60_000;
const CHATGPT_PLAN_TOKEN_TIMEOUT_MS = 5_000;

export type CloudChatGptPlanAuth = "command" | "environment";

type CloudCodexChatGptPlan = { readonly tokenPath: string } | { readonly environment: true };

function chatGptPlanProviderConfig(plan: CloudCodexChatGptPlan): readonly string[] {
	const provider = `name="ChatGPT plan",base_url="${CHATGPT_PLAN_BASE_URL}",wire_api="responses",supports_websockets=false`;
	if ("environment" in plan)
		return [
			`model_provider="${CHATGPT_PLAN_PROVIDER}"`,
			`model_providers.${CHATGPT_PLAN_PROVIDER}={${provider},env_key="${CHATGPT_PLAN_TOKEN_ENVIRONMENT}"}`,
		];
	if (!/^\/[A-Za-z0-9._/-]{1,400}$/.test(plan.tokenPath)) throw new Error("Invalid ChatGPT plan token path");
	return [
		`model_provider="${CHATGPT_PLAN_PROVIDER}"`,
		`model_providers.${CHATGPT_PLAN_PROVIDER}={${provider},auth={command="${CHATGPT_PLAN_TOKEN_COMMAND}",args=["${plan.tokenPath}"],timeout_ms=${CHATGPT_PLAN_TOKEN_TIMEOUT_MS},refresh_interval_ms=${CHATGPT_PLAN_TOKEN_REFRESH_MS}}}`,
	];
}

export function cloudCodexBoundaryConfig(
	effort: CloudRuntimeReasoningEffort,
	serviceTier: CloudRuntimeServiceTier = "standard",
	plan?: CloudCodexChatGptPlan,
	home = false,
): readonly string[] {
	return Object.freeze([
		`model_reasoning_effort="${effort}"`,
		`service_tier="${codexServiceTier(plan ? "standard" : serviceTier)}"`,
		...(plan ? chatGptPlanProviderConfig(plan) : []),
		...(home ? cloudCodexHomeConfig() : CLOUD_CODEX_BOUNDARY_FIXED_CONFIG),
		...(plan ? [] : CLOUD_CODEX_WEB_SEARCH_CONFIG),
	]);
}

// WHY: on with web_search="disabled" it offers nothing; it keeps every model's search on Codex's own web.run, whose
// result the fence issues, and never the hosted tool, whose web_search_call item the pinned fence refuses.
export const CLOUD_CODEX_WEB_SEARCH_CONFIG: readonly string[] = Object.freeze(["features.standalone_web_search=true"]);

export const CLOUD_CODEX_AGENT_THREAD_CONFIG = Object.freeze({ web_search: "cached" });

function cloudCodexHomeConfig(): readonly string[] {
	const on = new Set(["shell_tool", "unified_exec"]);
	return CLOUD_CODEX_BOUNDARY_FIXED_CONFIG.map((line) => {
		if (line === 'sandbox_mode="read-only"') return 'sandbox_mode="danger-full-access"';
		const feature = /^features\.([a-z_0-9]+)=false$/.exec(line)?.[1];
		return feature && on.has(feature) ? `features.${feature}=true` : line;
	});
}

export const CLOUD_CODEX_HOME_FEATURES: readonly string[] = Object.freeze(["shell_tool", "unified_exec"]);

async function chatGptPlanDirectory(identityRoot: string | undefined): Promise<string | undefined> {
	if (!identityRoot) return undefined;
	const directory = join(identityRoot, CHATGPT_PLAN_DIRECTORY);
	let metadata: Stats;
	try {
		metadata = await lstat(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const token = metadata.isDirectory()
		? await lstat(join(directory, CHATGPT_PLAN_TOKEN_FILE)).catch(() => undefined)
		: undefined;
	if (
		!metadata.isDirectory() ||
		metadata.uid !== process.getuid?.() ||
		(metadata.mode & 0o077) !== 0 ||
		!token?.isFile() ||
		token.uid !== process.getuid?.() ||
		(token.mode & 0o077) !== 0 ||
		token.size < 1 ||
		token.size > 16_384
	)
		throw new Error("Invalid ChatGPT plan identity");
	return directory;
}

export const CLOUD_CODEX_BOUNDARY_FIXED_CONFIG: readonly string[] = Object.freeze([
	'web_search="disabled"',
	'approval_policy="never"',
	'approvals_reviewer="user"',
	'sandbox_mode="read-only"',
	"project_doc_max_bytes=0",
	"check_for_update_on_startup=false",
	"skills.bundled.enabled=false",
	"skills.include_instructions=false",
	"orchestrator.skills.enabled=false",
	"orchestrator.mcp.enabled=false",
	"tools.update_plan.enabled=false",
	"tools.experimental_request_user_input.enabled=false",
	"agents.enabled=false",
	"mcp_servers={}",
	"analytics.enabled=false",
	"feedback.enabled=false",
	"tool_output_token_limit=65536",
	"features.fast_mode=true",
	'features.code_mode={enabled=false,direct_only_tool_namespaces=["qorpera"],excluded_tool_namespaces=["skills"]}',
	...DISABLED_FEATURES.map((feature) => `features.${feature}=false`),
]);

export const CLOUD_CODEX_BOUNDARY_CONFIG: readonly string[] = cloudCodexBoundaryConfig(
	CLOUD_RUNTIME_MODEL_POLICY.effort,
);

function providerBusy(error: unknown): boolean {
	if (!error || typeof error !== "object" || Array.isArray(error)) return false;
	const signal = nativeRuntimeUsageSignal((error as Record<string, unknown>).codexErrorInfo);
	return signal !== null && signal !== "sign_in_refused";
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid native boundary protocol");
	return value as Record<string, unknown>;
}

function identifier(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9_:.-]{1,160}$/.test(value))
		throw new Error("Invalid native boundary identity");
	return value;
}

function nativeTokenUsage(
	value: unknown,
): { total: Record<string, unknown>; last: Record<string, unknown> } | undefined {
	const usage = object(value);
	if (
		Object.keys(usage).sort().join() !== "last,modelContextWindow,total" ||
		(usage.modelContextWindow !== null &&
			(!Number.isSafeInteger(usage.modelContextWindow) || (usage.modelContextWindow as number) < 0))
	)
		return undefined;
	const total = object(usage.total);
	const last = object(usage.last);
	for (const snapshot of [total, last]) {
		if (
			Object.keys(snapshot).sort().join() !== [...TOKEN_COUNTERS].sort().join() ||
			TOKEN_COUNTERS.some((key) => !Number.isSafeInteger(snapshot[key]) || (snapshot[key] as number) < 0)
		)
			return undefined;
	}
	return { total, last };
}

function compactUsage(
	total: Record<string, unknown> | undefined,
	counted: Record<string, unknown> | undefined,
): MemoryCompactUsage | undefined {
	if (!total) return undefined;
	const grown = (key: (typeof TOKEN_COUNTERS)[number]) => (total[key] as number) - ((counted?.[key] as number) ?? 0);
	const usage = { input: grown("inputTokens"), cached: grown("cachedInputTokens"), output: grown("outputTokens") };
	return usage.input < 0 || usage.cached < 0 || usage.output < 0 ? undefined : usage;
}

function compactStopReason(signal: NativeRuntimeUsageSignal | null): MemoryCompactStopReason | null {
	if (signal === "usage_limit") return "usage-limit";
	if (signal === "rate_limited") return "rate-limit";
	return signal === "provider_outage" ? "outage" : null;
}

function nativeErrorCategory(value: unknown): CloudRuntimeErrorCategory | undefined {
	if (value === null) return "provider_failed";
	if (typeof value === "string") {
		if (["contextWindowExceeded", "sessionBudgetExceeded", "usageLimitExceeded"].includes(value))
			return "budget_exhausted";
		if (value === "rateLimitExceeded") return "transport_unavailable";
		if (CODEX_ERROR_NAMES.includes(value)) return "provider_failed";
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const info = value as Record<string, unknown>;
	const keys = Object.keys(info);
	if (
		keys.length !== 1 ||
		![
			"httpConnectionFailed",
			"responseStreamConnectionFailed",
			"responseStreamDisconnected",
			"responseTooManyFailedAttempts",
		].includes(keys[0])
	)
		return undefined;
	const details = info[keys[0]];
	if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
	const status = (details as Record<string, unknown>).httpStatusCode;
	if (
		Object.keys(details).join() !== "httpStatusCode" ||
		(status !== null && (!Number.isSafeInteger(status) || (status as number) < 100 || (status as number) > 599))
	)
		return undefined;
	return keys[0] === "responseTooManyFailedAttempts" ? "provider_failed" : "transport_unavailable";
}

function verifyChatGptPlanProvider(config: Record<string, unknown>, plan: CloudCodexChatGptPlan | undefined): boolean {
	if (!plan) return config.model_provider !== CHATGPT_PLAN_PROVIDER;
	if (config.model_provider !== CHATGPT_PLAN_PROVIDER) return false;
	const provider = object(object(config.model_providers)[CHATGPT_PLAN_PROVIDER]);
	if (
		provider.base_url !== CHATGPT_PLAN_BASE_URL ||
		provider.wire_api !== "responses" ||
		provider.requires_openai_auth === true
	)
		return false;
	if ("environment" in plan) return provider.env_key === CHATGPT_PLAN_TOKEN_ENVIRONMENT && provider.auth == null;
	const auth = object(provider.auth);
	return (
		provider.env_key == null &&
		auth.command === CHATGPT_PLAN_TOKEN_COMMAND &&
		auth.refresh_interval_ms === CHATGPT_PLAN_TOKEN_REFRESH_MS
	);
}

function verifyConfiguration(
	value: unknown,
	effort: CloudRuntimeReasoningEffort,
	serviceTier: CloudRuntimeServiceTier,
	plan?: CloudCodexChatGptPlan,
	home = false,
): void {
	const config = object(object(value).config);
	if (!verifyChatGptPlanProvider(config, plan)) throw new Error("Native boundary configuration was not applied");
	const features = object(config.features);
	const skills = object(config.skills);
	const orchestrator = object(config.orchestrator);
	const codeMode = object(features.code_mode);
	if (
		DISABLED_FEATURES.some(
			(feature) => features[feature] !== (home && CLOUD_CODEX_HOME_FEATURES.includes(feature)),
		) ||
		Object.keys(object(config.mcp_servers)).length !== 0 ||
		config.approval_policy !== "never" ||
		config.approvals_reviewer !== "user" ||
		config.sandbox_mode !== (home ? "danger-full-access" : "read-only") ||
		config.web_search !== "disabled" ||
		(features.standalone_web_search === true) !== (plan === undefined) ||
		config.model_reasoning_effort !== effort ||
		config.service_tier !== codexServiceTier(plan ? "standard" : serviceTier) ||
		features.fast_mode !== true ||
		config.project_doc_max_bytes !== 0 ||
		config.tool_output_token_limit !== 65536 ||
		object(skills.bundled).enabled !== false ||
		skills.include_instructions !== false ||
		object(orchestrator.skills).enabled !== false ||
		object(orchestrator.mcp).enabled !== false ||
		codeMode.enabled !== false ||
		JSON.stringify(codeMode.direct_only_tool_namespaces) !== '["qorpera"]' ||
		JSON.stringify(codeMode.excluded_tool_namespaces) !== '["skills"]' ||
		object(config.agents).enabled !== false
	)
		throw new Error("Native boundary configuration was not applied");
}

// WHY: Codex offers its own web.run only on these providers; on any other it falls back to the provider's hosted search.
function standaloneWebSearch(value: unknown): boolean {
	const config = object(object(value).config);
	if (config.model_provider === undefined || config.model_provider === "openai") return true;
	const providers = config.model_providers;
	const provider =
		providers && typeof providers === "object" && !Array.isArray(providers)
			? (providers as Record<string, unknown>)[String(config.model_provider)]
			: undefined;
	if (!provider || typeof provider !== "object" || Array.isArray(provider)) return false;
	const info = provider as Record<string, unknown>;
	return info.name === "OpenAI" || info.supports_standalone_web_search === true;
}

export class CodexLineReader {
	readonly #decoder = new StringDecoder("utf8");
	#parts: string[] = [];
	#bytes = 0;

	push(chunk: Buffer, limit: number, line: (text: string) => void): void {
		const text = this.#decoder.write(chunk);
		let start = 0;
		for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
			const tail = text.slice(start, end);
			if (this.#bytes + Buffer.byteLength(tail) > limit) throw new Error("Native boundary message too large");
			const complete = this.#parts.length ? this.#parts.join("") + tail : tail;
			this.#parts = [];
			this.#bytes = 0;
			start = end + 1;
			line(complete);
		}
		if (start === text.length) return;
		const rest = start ? text.slice(start) : text;
		this.#bytes += Buffer.byteLength(rest);
		if (this.#bytes > limit) throw new Error("Native boundary message too large");
		this.#parts.push(rest);
	}
}

class CodexBoundaryRpc {
	readonly #child: ChildProcessWithoutNullStreams;
	#boundary?: CloudNativeToolBoundary;
	#observability?: CloudRuntimeObservability;
	readonly #fenceObservations = new Map<
		string,
		{ span?: CloudRuntimeObservationSpan; contextRecorded: boolean; finished: boolean }
	>();
	#turnObservation?: CloudRuntimeObservationSpan;
	#modelRequestStartedAt?: number;
	readonly #webSearchSpans = new Map<string, CloudRuntimeObservationSpan>();
	#usageTotal?: Record<string, unknown>;
	#earlierTurns = 0;
	#turnUsageBase?: Record<string, unknown>;
	readonly #compositions = new Map<
		string,
		{ span?: CloudRuntimeObservationSpan; timer?: ReturnType<typeof setTimeout>; finished: boolean }
	>();
	#failureCategory: CloudRuntimeErrorCategory = "unknown";
	#providerErrorCategory?: CloudRuntimeErrorCategory;
	#providerUsageSignal: NativeRuntimeUsageSignal | null = null;
	#providerErrorToken?: string;
	readonly #pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void; quiet?: string }
	>();
	readonly #controlDeadlines = new Map<number, { starts: ControlStart; timer: ReturnType<typeof setTimeout> }>();
	readonly #endedTurnIds = new Set<string>();
	readonly #requestIds = new Set<string>();
	readonly #lines = new CodexLineReader();
	#completed: Promise<void>;
	#resolveCompleted: () => void = () => undefined;
	#rejectCompleted: (error: Error) => void = () => undefined;
	#failure?: Error;
	#sequence = 0;
	#lastActivityAt = Date.now();

	get lastActivityAt(): number {
		return this.#lastActivityAt;
	}
	#toolCalls = 0;
	#activeCalls = 0;
	#threadId?: string;
	#prewarmThreadId?: string;
	#turnId?: string;
	#startingThread = false;
	#startingTurn = false;
	readonly #modelRequests = new Set<string>();
	#modelRequestCount = 0;
	readonly #turnEndCallIds = new Set<string>();
	readonly #turnEndAloneCallIds = new Set<string>();
	readonly #fencedOutputIds = new Set<string>();
	#fencedPrefixLen = 0;
	#fencedPrefixHeadId?: string;
	#fencedPrefixTailId?: string;
	#turnEndFenced = false;
	readonly #reviews = new Map<string, ReviewThread>();
	readonly #endedReviews = new Map<string, ReviewThread>();
	#reusableReview?: ReviewThread;
	#reviewQueue: Promise<void> = Promise.resolve();
	readonly #subagents = new Map<string, SubagentThread>();
	readonly #endedSubagents = new Set<string>();
	readonly #compactions = new Map<string, CompactThread>();
	readonly #endedCompactions = new Set<string>();
	#voice?: VoiceThread;
	#voiceOpening = false;
	#voiceStopping?: VoiceThread;
	#voiceLost = false;
	voiceStopMs = VOICE_STOP_MS;
	readonly #endedVoices = new Set<string>();
	readonly #realtimeEgress?: () => () => void;
	#picture?: PictureThread;
	#pictureStarting = false;
	readonly #endedPictures = new Set<string>();
	pictureMs = CLOUD_PICTURE_MS;
	#pictureHome?: string;
	#planType?: string;
	readonly #pictureEgress?: () => () => void;
	#startingSide?: StartingSide;
	#sideStarting: Promise<void> = Promise.resolve();
	#threadStarted?: () => void;
	#turnEndRequested = false;
	#answered = false;
	#afterAnswerUsageSignal: NativeRuntimeUsageSignal | null = null;
	#finished = false;
	#closed = false;

	constructor(
		child: ChildProcessWithoutNullStreams,
		boundary?: CloudNativeToolBoundary,
		observability?: CloudRuntimeObservability,
		realtimeEgress?: () => () => void,
		pictureEgress?: () => () => void,
	) {
		this.#child = child;
		this.#boundary = boundary;
		this.#observability = observability;
		this.#realtimeEgress = realtimeEgress;
		this.#pictureEgress = pictureEgress;
		this.#completed = this.#awaitCompletion();
		child.on("error", () => this.fail("Native boundary process unavailable", "transport_unavailable"));
		child.stdin.on("error", () => this.fail("Native boundary transport unavailable", "transport_unavailable"));
		child.on("close", () => {
			if (!this.#closed) this.fail("Native boundary process ended unexpectedly", "transport_unavailable");
		});
		child.stderr.resume();
		child.stdout.on("data", (chunk: Buffer) => {
			try {
				if (this.#failure || this.#closed) return;
				this.#lines.push(
					chunk,
					this.#boundary?.captureImagesEnabled ? MAX_CAPTURE_MESSAGE_BYTES : MAX_MESSAGE_BYTES,
					(line) => {
						if (line.trim()) this.#message(object(JSON.parse(line)));
					},
				);
			} catch {
				this.fail("Invalid native boundary protocol", "invalid_response");
			}
		});
	}

	bind(boundary: CloudNativeToolBoundary, observability?: CloudRuntimeObservability): void {
		if (this.#boundary || this.#failure || this.#closed) throw new Error("Native boundary binding failed");
		this.#boundary = boundary;
		this.#observability = observability;
	}

	get bound(): boolean {
		return this.#boundary !== undefined;
	}

	get usable(): boolean {
		return !this.#failure && !this.#closed;
	}

	get toolCalls(): number {
		return this.#toolCalls;
	}
	get fencedRequests(): number {
		return this.#modelRequestCount;
	}
	get failureCategory(): CloudRuntimeErrorCategory {
		return this.#failureCategory;
	}
	chatGptPlan = false;
	webSearch = false;
	home?: CloudCodexHome;

	get afterAnswerUsageSignal(): NativeRuntimeUsageSignal | null {
		return this.#afterAnswerUsageSignal;
	}

	get usageSignal(): NativeRuntimeUsageSignal | null {
		return this.#providerUsageSignal;
	}
	#usageSignalOf(info: unknown): NativeRuntimeUsageSignal | null {
		const signal = nativeRuntimeUsageSignal(info);
		// WHY: a plan's spent limit can arrive as a bare HTTP 429, but Codex names a passing rate limit on its own.
		return this.chatGptPlan && signal === "rate_limited" && info !== "rateLimitExceeded" ? "usage_limit" : signal;
	}
	get codexError(): string | null {
		return this.#providerErrorToken ?? null;
	}
	#noteProviderErrorToken(info: unknown): void {
		const token = nativeCodexErrorToken(info);
		const named = (value: string | undefined) => value !== undefined && value !== "unknown" && value !== "null";
		if (named(token) || !named(this.#providerErrorToken)) this.#providerErrorToken = token;
	}
	assertCompleted(): void {
		if (this.#failure) throw this.#failure;
		if (!this.#finished || this.#activeCalls > 0 || this.#modelRequestCount === 0) {
			this.#failureCategory = "invalid_response";
			throw new Error("Native boundary turn is incomplete");
		}
	}

	get completed(): Promise<void> {
		return this.#completed;
	}
	#awaitCompletion(): Promise<void> {
		const completed = new Promise<void>((resolve, reject) => {
			this.#resolveCompleted = resolve;
			this.#rejectCompleted = reject;
		});
		void completed.catch(() => undefined);
		return completed;
	}

	beginNextTurn(inputBytes: number): void {
		if (this.#failure) throw this.#failure;
		if (this.#closed || !this.#threadId || !this.#finished || this.#startingTurn || this.#activeCalls > 0)
			throw new Error("Native boundary turn binding failed");
		for (const callId of this.#compositions.keys()) this.#finishComposition(callId, "unconfirmed");
		this.#modelRequestStartedAt = undefined;
		for (const span of this.#webSearchSpans.values()) {
			try {
				span.finish("unconfirmed");
			} catch {
				void 0;
			}
		}
		this.#webSearchSpans.clear();
		try {
			this.#turnObservation?.finish("succeeded");
		} catch {
			// Optional diagnostics cannot change native execution or authority.
		}
		this.#turnObservation = undefined;
		this.#earlierTurns++;
		this.#turnUsageBase = this.#usageTotal;
		if (this.#turnId !== undefined) addBounded(this.#endedTurnIds, this.#turnId);
		this.#turnId = undefined;
		this.#turnEndRequested = false;
		this.#turnEndFenced = false;
		this.#turnEndCallIds.clear();
		this.#turnEndAloneCallIds.clear();
		this.#finished = false;
		this.#completed = this.#awaitCompletion();
		this.#startingTurn = true;
		this.observeTurnStart(inputBytes);
	}

	observeTurnStart(inputBytes: number): void {
		try {
			this.#turnObservation = this.#observability?.start("model_turn", {
				logicalOperationSha256: createHash("sha256")
					// The thread's first turn keeps the name it always had; a later one adds its number.
					.update(
						JSON.stringify(
							this.#earlierTurns === 0
								? [this.#threadId, "model_turn"]
								: [this.#threadId, "model_turn", this.#earlierTurns],
						),
					)
					.digest("hex"),
				inputBytes,
			});
		} catch {
			// Optional diagnostics cannot change native execution or authority.
		}
	}

	contextRecorded(request: CloudNativeFenceRequest): void {
		const subagent = this.#subagents.get(request.threadId);
		if (subagent && request.purpose === "turn") subagent.fenced = true;
		const observation = this.#fenceObservations.get(request.requestId);
		if (observation) observation.contextRecorded = true;
	}

	finishObservations(succeeded: boolean, signal: AbortSignal): void {
		const category = signal.aborted ? cloudRuntimeErrorCategory(undefined, signal) : this.#failureCategory;
		const failureStatus = category === "cancelled" ? "cancelled" : "failed";
		for (const callId of this.#compositions.keys())
			this.#finishComposition(callId, succeeded ? "unconfirmed" : failureStatus);
		this.#modelRequestStartedAt = undefined;
		for (const span of this.#webSearchSpans.values()) {
			try {
				span.finish(succeeded ? "unconfirmed" : failureStatus, { errorCategory: succeeded ? null : category });
			} catch {
				void 0;
			}
		}
		this.#webSearchSpans.clear();
		for (const observation of this.#fenceObservations.values()) {
			if (observation.finished) continue;
			observation.finished = true;
			try {
				observation.span?.finish(succeeded ? "unconfirmed" : failureStatus, {
					errorCategory: succeeded ? null : category,
				});
			} catch {
				// Diagnostic export is independent of the result-fence protocol.
			}
		}
		try {
			this.#turnObservation?.finish(succeeded ? "succeeded" : failureStatus, {
				errorCategory: succeeded ? null : category,
			});
		} catch {
			// In particular, an exporter failure cannot turn a verified result into a failure.
		}
	}

	#observeFence(request: CloudNativeFenceRequest): void {
		if (!this.#observability) return;
		let observation = this.#fenceObservations.get(request.requestId);
		if (!observation) {
			observation = { contextRecorded: false, finished: false };
			this.#fenceObservations.set(request.requestId, observation);
			forgetSettled(this.#fenceObservations);
			try {
				observation.span = this.#observability.start("native_result_fence", {
					logicalOperationSha256: createHash("sha256")
						.update(JSON.stringify([request.threadId, request.turnId, request.purpose, request.requestId]))
						.digest("hex"),
					parentAttemptId: request.purpose === "prewarm" ? undefined : this.#turnObservation?.attemptId,
				});
			} catch {
				// No retries or authority changes for unavailable diagnostics.
			}
		} else if (observation.contextRecorded && !observation.finished) {
			observation.finished = true;
			try {
				observation.span?.finish("unconfirmed");
			} catch {
				// Preserve the mandatory callback/binding/socket sequence on exporter failure.
			}
		}
	}

	sideLaneOf(request: Pick<CloudNativeFenceRequest, "threadId" | "purpose">): SideThreadKind | undefined {
		if (request.threadId === this.#threadId || request.threadId === this.#prewarmThreadId) return undefined;
		if (this.#subagents.has(request.threadId) || this.#endedSubagents.has(request.threadId)) return "subagent";
		if (this.#compactions.has(request.threadId) || this.#endedCompactions.has(request.threadId)) return "compact";
		if (this.#voice?.threadId === request.threadId || this.#endedVoices.has(request.threadId)) return "voice";
		if (this.#picture?.threadId === request.threadId || this.#endedPictures.has(request.threadId)) return "picture";
		if (this.#reviews.has(request.threadId) || this.#endedReviews.has(request.threadId)) return "review";
		const starting = this.#startingSide;
		if (
			starting &&
			request.purpose === "prewarm" &&
			(starting.prewarmThreadId ?? request.threadId) === request.threadId
		)
			return starting.kind;
		return undefined;
	}

	isSideRequest(request: Pick<CloudNativeFenceRequest, "threadId" | "purpose">): boolean {
		return this.sideLaneOf(request) !== undefined;
	}

	releaseSideOutputs(request: CloudNativeFenceRequest): CloudNativeFencedResult[] | undefined {
		const lane = this.sideLaneOf(request);
		if (lane === undefined) return undefined;
		if (
			lane === "subagent" &&
			request.purpose !== "prewarm" &&
			this.#subagents.get(request.threadId)?.signal.aborted === false
		)
			return undefined;
		if (lane === "review") return this.releaseReviewOutputs(request);
		return this.releaseCompactOutputs(request);
	}

	#sideThread(threadId: string): boolean {
		return (
			this.#reviews.has(threadId) ||
			this.#endedReviews.has(threadId) ||
			this.#subagents.has(threadId) ||
			this.#endedSubagents.has(threadId) ||
			this.#compactions.has(threadId) ||
			this.#endedCompactions.has(threadId) ||
			this.#voice?.threadId === threadId ||
			this.#endedVoices.has(threadId) ||
			this.#picture?.threadId === threadId ||
			this.#endedPictures.has(threadId)
		);
	}

	#assertSubagentRequest(request: ModelRequestIdentity): void {
		if (request.purpose === "prewarm") {
			if (request.outputs.length !== 0) throw new Error("Native subagent binding failed");
			if (this.#startingSide?.kind === "subagent" && !this.#sideThread(request.threadId))
				this.#startingSide.prewarmThreadId = request.threadId;
			return;
		}
		if (this.#endedSubagents.has(request.threadId)) return;
		const thread = this.#subagents.get(request.threadId);
		if (!thread || !request.turnId || (thread.turnId !== undefined && thread.turnId !== request.turnId))
			throw new Error("Native subagent binding failed");
		thread.turnId = request.turnId;
	}

	fenceSubagentOutputs(request: CloudNativeFenceRequest): Promise<CloudNativeFencedResult[]> | undefined {
		const thread = this.#subagents.get(request.threadId);
		if (!thread) return undefined;
		if (request.outputs.some((output) => !thread.calls.has(output.callId)))
			throw new Error("Native subagent output binding failed");
		return thread.boundary.fenceNativeResults(request.outputs).catch((error) => {
			if (thread.signal.aborted || this.#endedSubagents.has(request.threadId))
				return this.releaseCompactOutputs(request);
			throw error;
		});
	}

	async subagent(
		input: Parameters<NonNullable<CloudCodexSubagentChannel["execute"]>>[0] & {
			cwd: string;
			model: string;
			effort: CloudRuntimeReasoningEffort;
		},
	): Promise<{ inputTokens: number; outputTokens: number; totalTokens: number }> {
		const { signal, boundary } = input;
		signal.throwIfAborted();
		if (this.#failure || this.#closed || this.#finished || !this.#turnId)
			throw new Error("Native subagent unavailable");
		const started = this.#startSide("subagent", signal, {
			...(input.model === "provider-default" ? {} : { model: input.model }),
			cwd: input.cwd,
			runtimeWorkspaceRoots: [],
			environments: [],
			ephemeral: true,
			approvalPolicy: "never",
			approvalsReviewer: "user",
			sandbox: "read-only",
			config: { "features.shell_tool": false, "features.unified_exec": false, web_search: "disabled" },
			developerInstructions: `${CLOUD_TOOL_RESULT_INSTRUCTIONS}\n${input.runtimeInstructions}`,
			dynamicTools: [boundary.specification],
		});
		let threadId: string;
		try {
			threadId = await untilAborted(started, signal, "Native subagent cancelled");
		} catch (error) {
			void started.then(
				(id) => addBounded(this.#endedSubagents, id),
				() => undefined,
			);
			throw error;
		}
		let settle: Pick<SubagentThread, "resolve" | "reject"> = { resolve: () => undefined, reject: () => undefined };
		const done = new Promise<void>((resolve, reject) => {
			settle = { resolve, reject };
		});
		void done.catch(() => undefined);
		const thread: SubagentThread = {
			...settle,
			boundary,
			signal,
			calls: new Set(),
			active: 0,
			fenced: false,
			reported: false,
			completed: false,
			observation: this.#observability?.start("model_turn", {
				parentAttemptId: this.#turnObservation?.attemptId,
				inputBytes: Buffer.byteLength(input.prompt),
			}),
		};
		this.#subagents.set(threadId, thread);
		const stop = (turnId: string): void => {
			void this.#send("turn/interrupt", { threadId, turnId }, undefined, "Native subagent ended").catch(
				() => undefined,
			);
		};
		try {
			signal.throwIfAborted();
			if (this.#finished) throw new Error("Native subagent unavailable");
			const starting = this.request(
				"turn/start",
				{
					threadId,
					input: [{ type: "text", text: input.prompt, text_elements: [] }],
					effort: input.effort,
					environments: [],
					runtimeWorkspaceRoots: [],
					sandboxPolicy: { type: "readOnly", networkAccess: false },
				},
				`side-turn:${threadId}`,
			).then((value) => {
				const id = identifier(object(object(value).turn).id);
				if (thread.turnId !== undefined && thread.turnId !== id) throw new Error("Native subagent binding failed");
				if (!thread.turnId && !this.#subagents.has(threadId)) stop(id);
				thread.turnId = id;
			});
			await untilAborted(Promise.all([starting, done]), signal, "Native subagent cancelled");
			if (!thread.fenced || thread.active > 0) throw new Error("Native subagent incomplete");
			thread.observation?.finish("succeeded");
			return {
				inputTokens: (thread.usage?.inputTokens as number | undefined) ?? 0,
				outputTokens: (thread.usage?.outputTokens as number | undefined) ?? 0,
				totalTokens: (thread.usage?.totalTokens as number | undefined) ?? 0,
			};
		} catch (error) {
			thread.observation?.finish(signal.aborted ? "cancelled" : "failed");
			throw error;
		} finally {
			this.#subagents.delete(threadId);
			addBounded(this.#endedSubagents, threadId);
			if (!thread.completed && thread.turnId) stop(thread.turnId);
			boundary.close();
		}
	}

	#subagentMessage(message: Record<string, unknown>): boolean {
		const params = message.params as Record<string, unknown> | undefined;
		const threadId = params?.threadId;
		if (!params || typeof threadId !== "string" || threadId === this.#threadId) return false;
		const thread = this.#subagents.get(threadId);
		if (!thread && !this.#endedSubagents.has(threadId)) return false;
		if (message.id !== undefined) {
			if (
				this.#finished ||
				!thread ||
				thread.reported ||
				thread.completed ||
				!thread.fenced ||
				thread.signal.aborted ||
				message.method !== "item/tool/call" ||
				params.namespace !== "qorpera" ||
				typeof params.tool !== "string" ||
				params.turnId !== thread.turnId ||
				(params.tool === "report_work" && thread.active > 0)
			) {
				this.#write({
					id: message.id,
					error: { code: -32601, message: "Operation unavailable for this subagent" },
				});
				return true;
			}
			const callId = identifier(params.callId);
			if (thread.calls.has(callId) || thread.calls.size >= TRACKED_REQUESTS)
				throw new Error("Invalid subagent call");
			thread.calls.add(callId);
			thread.active++;
			this.#toolCalls++;
			void thread.boundary.invoke(callId, params.namespace, params.tool, params.arguments).then(
				({ completesTurn, answered: _answered, ...result }) => {
					thread.active--;
					if (this.#subagents.get(threadId) !== thread || thread.signal.aborted) return;
					this.#write({ id: message.id, result });
					if (params.tool === "report_work" && completesTurn) {
						thread.reported = true;
						thread.resolve();
					}
				},
				() => {
					thread.active--;
					thread.reject(new Error("Native subagent tool dispatch failed"));
				},
			);
			return true;
		}
		if (!thread) return true;
		if (message.method === "turn/started" || message.method === "turn/completed") {
			const turn = object(params.turn);
			const id = identifier(turn.id);
			if (thread.turnId !== undefined && thread.turnId !== id) throw new Error("Native subagent binding failed");
			thread.turnId = id;
			if (message.method === "turn/completed") {
				thread.completed = true;
				if (turn.status === "completed" && turn.error == null && thread.active === 0) thread.resolve();
				else thread.reject(new Error("Native subagent did not complete"));
			}
		} else if (message.method === "thread/tokenUsage/updated" && thread.turnId && params.turnId === thread.turnId) {
			try {
				const usage = nativeTokenUsage(params.tokenUsage);
				if (usage) {
					const previous = thread.usage;
					thread.usage = usage.total;
					thread.observation?.update(tokenCounters(usage.total));
					if (
						(usage.last.inputTokens as number) > 0 &&
						TOKEN_COUNTERS.every(
							(key) =>
								(usage.total[key] as number) ===
								((previous?.[key] as number) ?? 0) + (usage.last[key] as number),
						)
					)
						thread.observation?.child("model_request").finish("succeeded", tokenCounters(usage.last));
				}
			} catch {
				return true;
			}
		}
		return true;
	}

	#assertReviewRequest(request: ModelRequestIdentity): void {
		if (request.purpose === "prewarm") {
			if (request.outputs.length !== 0) throw new Error("Native review binding failed");
			const starting = this.#startingSide;
			if (starting?.kind === "review" && !this.#sideThread(request.threadId))
				starting.prewarmThreadId = request.threadId;
			return;
		}
		if (this.#endedReviews.has(request.threadId)) return;
		const review = this.#reviews.get(request.threadId);
		if (!review || request.turnId === null) throw new Error("Native review binding failed");
		// WHY: A closing request from an interrupted prior turn on a reused reviewer thread still releases only recorded acknowledgements.
		if (review.endedTurnIds.has(request.turnId)) return;
		if (!review.turn || (review.turn.id !== undefined && review.turn.id !== request.turnId))
			throw new Error("Native review binding failed");
		review.turn.id = request.turnId;
	}

	releaseReviewOutputs(request: CloudNativeFenceRequest): CloudNativeFencedResult[] {
		const review = this.#reviews.get(request.threadId) ?? this.#endedReviews.get(request.threadId);
		return request.outputs.map((output) => ({
			kind: output.kind,
			callId: output.callId,
			output: reviewAcknowledgement(output.callId, review?.issued.has(output.callId) === true),
		}));
	}

	#assertCompactRequest(request: ModelRequestIdentity): void {
		if (request.purpose === "prewarm") {
			if (request.outputs.length !== 0) throw new Error("Native compaction binding failed");
			const starting = this.#startingSide;
			if (starting?.kind === "compact" && !this.#sideThread(request.threadId))
				starting.prewarmThreadId = request.threadId;
			return;
		}
		if (this.#endedCompactions.has(request.threadId)) return;
		const turn = this.#compactions.get(request.threadId)?.turn;
		if (!turn || request.turnId === null || (turn.id !== undefined && turn.id !== request.turnId))
			throw new Error("Native compaction binding failed");
		turn.id = request.turnId;
	}

	releaseCompactOutputs(request: CloudNativeFenceRequest): CloudNativeFencedResult[] {
		return request.outputs.map((output) => ({
			kind: output.kind,
			callId: output.callId,
			output: COMPACT_UNAVAILABLE_OUTPUT,
		}));
	}

	#assertVoiceRequest(request: ModelRequestIdentity): void {
		if (request.purpose === "prewarm") {
			const starting = this.#startingSide;
			if (starting?.kind === "voice" && !this.#sideThread(request.threadId))
				starting.prewarmThreadId = request.threadId;
			return;
		}
		if (this.#voice?.threadId === request.threadId) this.#voiceActed(request.threadId, request.turnId);
	}

	releaseVoiceOutputs(request: CloudNativeFenceRequest): CloudNativeFencedResult[] {
		return this.releaseCompactOutputs(request);
	}

	#assertPictureRequest(request: ModelRequestIdentity): void {
		if (request.purpose !== "prewarm") return;
		const starting = this.#startingSide;
		if (starting?.kind === "picture" && !this.#sideThread(request.threadId))
			starting.prewarmThreadId = request.threadId;
	}

	releasePictureOutputs(request: CloudNativeFenceRequest): CloudNativeFencedResult[] {
		return this.releaseCompactOutputs(request);
	}

	review(
		input: Parameters<CloudActionReviewer["review"]>[0] & { cwd: string },
		signal: AbortSignal,
	): Promise<unknown> {
		const run = untilAborted(this.#reviewQueue, signal).then(() => this.#review(input, signal));
		this.#reviewQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async #review(input: Parameters<CodexBoundaryRpc["review"]>[0], signal: AbortSignal): Promise<unknown> {
		signal.throwIfAborted();
		if (this.#failure || this.#closed || this.#finished) throw new Error("Native review is unavailable");
		const key = JSON.stringify([input.model, input.cwd, input.instructions]);
		const promptBytes = Buffer.byteLength(input.prompt);
		let review: ReviewThread | undefined;
		const candidate = this.#reusableReview;
		if (candidate) {
			if (
				!candidate.retire &&
				candidate.key === key &&
				candidate.turns < MAX_REUSABLE_REVIEW_TURNS &&
				candidate.promptBytes + promptBytes <= MAX_REUSABLE_REVIEW_BYTES &&
				this.#reviews.get(candidate.threadId) === candidate
			) {
				if (candidate.settling) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					const timed = new Promise<void>((resolve) => {
						timer = setTimeout(resolve, REVIEW_SETTLE_WAIT_MS);
						timer.unref?.();
					});
					try {
						await untilAborted(Promise.race([candidate.settling, timed]), signal, "Native review cancelled");
					} finally {
						clearTimeout(timer);
					}
				}
				if (
					!candidate.retire &&
					!candidate.turn &&
					!candidate.settling &&
					this.#reviews.get(candidate.threadId) === candidate
				) {
					review = candidate;
				} else {
					this.#endReview(candidate.threadId);
				}
			} else {
				this.#endReview(candidate.threadId);
			}
		}
		if (!review) {
			const started = this.#startSide("review", signal, {
				model: input.model,
				cwd: input.cwd,
				runtimeWorkspaceRoots: [],
				environments: [],
				ephemeral: true,
				approvalPolicy: "never",
				approvalsReviewer: "user",
				sandbox: "read-only",
				developerInstructions: input.instructions,
				dynamicTools: [CLOUD_ACTION_REVIEW_SPECIFICATION],
			});
			let threadId: string;
			try {
				threadId = await untilAborted(started, signal);
			} catch (error) {
				void started.then(
					(id) => {
						this.#endedReviews.set(id, {
							threadId: id,
							key,
							issued: new Set(),
							endedTurnIds: new Set(),
							turns: 0,
							promptBytes: 0,
							retire: true,
						});
					},
					() => undefined,
				);
				throw error;
			}
			review = {
				threadId,
				key,
				issued: new Set(),
				endedTurnIds: new Set(),
				turns: 0,
				promptBytes: 0,
			};
			this.#reviews.set(threadId, review);
		}
		const threadId = review.threadId;
		const reused = review === candidate;
		this.#reusableReview = review;
		let resolveVerdict: (value: unknown) => void = () => undefined;
		let rejectVerdict: (error: Error) => void = () => undefined;
		const verdict = new Promise<unknown>((resolve, reject) => {
			resolveVerdict = resolve;
			rejectVerdict = reject;
		});
		void verdict.catch(() => undefined);
		const turn: ReviewTurn = {
			verdictReceived: false,
			resolve: resolveVerdict,
			reject: (error) => {
				review.retire = true;
				rejectVerdict(error);
				this.#endReview(threadId);
			},
		};
		review.turn = turn;
		review.settling = new Promise<void>((resolve) => {
			review.settled = resolve;
		});
		const abort = (): void => {
			if (turn.id) void this.request("turn/interrupt", { threadId, turnId: turn.id }).catch(() => undefined);
			turn.reject(new Error("Native review cancelled"));
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			if (signal.aborted) {
				abort();
				throw new Error("Native review cancelled");
			}
			const starting = this.request(
				"turn/start",
				{
					threadId,
					input: [{ type: "text", text: input.prompt, text_elements: [] }],
					effort: input.effort,
					environments: [],
					runtimeWorkspaceRoots: [],
					sandboxPolicy: { type: "readOnly", networkAccess: false },
				},
				`side-turn:${threadId}`,
			);
			void starting.then(
				(value) => {
					const tid = (value as { turn?: { id?: unknown } } | null)?.turn?.id;
					if (turn.id === undefined && typeof tid === "string" && /^[A-Za-z0-9_:.-]{1,160}$/.test(tid)) {
						turn.id = tid;
						if (this.#reviews.get(threadId) !== review || review.turn !== turn)
							void this.request("turn/interrupt", { threadId, turnId: tid }).catch(() => undefined);
					}
				},
				() => undefined,
			);
			const startedTurn = object(await untilAborted(starting, signal, "Native review cancelled"));
			const turnId = identifier(object(startedTurn.turn).id);
			if (turn.id !== undefined && turn.id !== turnId) throw new Error("Native review binding failed");
			turn.id = turnId;
			const result = await verdict;
			review.turns += 1;
			review.promptBytes += promptBytes;
			if (review.turns >= MAX_REUSABLE_REVIEW_TURNS || review.promptBytes >= MAX_REUSABLE_REVIEW_BYTES) {
				review.retire = true;
			}
			if (review.retire && !review.turn && !review.settling) this.#endReview(threadId);
			return result;
		} catch (error) {
			turn.reject(error instanceof Error ? error : new Error("Native review failed"));
			if (reused && turn.id === undefined && !turn.verdictReceived && !signal.aborted && this.usable)
				return this.#review(input, signal);
			throw error;
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	#endReview(threadId: string): void {
		const review = this.#reviews.get(threadId);
		if (!review) return;
		this.#reviews.delete(threadId);
		if (this.#reusableReview === review) this.#reusableReview = undefined;
		review.turn = undefined;
		review.settled?.();
		review.settled = undefined;
		review.settling = undefined;
		setBounded(this.#endedReviews, threadId, review);
	}

	#reviewMessage(message: Record<string, unknown>): boolean {
		const params =
			message.params && typeof message.params === "object" && !Array.isArray(message.params)
				? (message.params as Record<string, unknown>)
				: undefined;
		const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
		if (
			!threadId ||
			threadId === this.#threadId ||
			!(this.#reviews.has(threadId) || this.#endedReviews.has(threadId))
		)
			return false;
		const review = this.#reviews.get(threadId);
		const turn = review?.turn;
		if (message.id !== undefined) {
			if (
				message.method !== "item/tool/call" ||
				!review ||
				!turn ||
				turn.verdictReceived ||
				params!.namespace !== "qorpera" ||
				params!.tool !== CLOUD_ACTION_REVIEW_TOOL ||
				turn.id === undefined ||
				params!.turnId !== turn.id
			) {
				this.#write({
					id: message.id,
					error: { code: -32601, message: "Operation not available in this cloud review" },
				});
				return true;
			}
			const callId = identifier(params!.callId);
			turn.verdictReceived = true;
			addBounded(review.issued, callId);
			this.#write({
				id: message.id,
				result: { contentItems: [{ type: "inputText", text: REVIEW_RECORDED_OUTPUT }], success: true },
			});
			const args = params!.arguments;
			// WHY: Only reuse a reviewer thread after an allow verdict so refusal/ask context never biases subsequent actions.
			if (
				args === null ||
				typeof args !== "object" ||
				Array.isArray(args) ||
				(args as { decision?: unknown }).decision !== "allow"
			) {
				review.retire = true;
			}
			turn.resolve(args);
			if (typeof params!.turnId === "string")
				void this.request("turn/interrupt", { threadId, turnId: params!.turnId }).catch(() => undefined);
			return true;
		}
		if (message.method === "thread/tokenUsage/updated") {
			try {
				const usage = nativeTokenUsage(params?.tokenUsage);
				if (usage && (usage.last.inputTokens as number) > 0) {
					this.#observability
						?.start("model_request", {
							...(this.#turnObservation ? { parentAttemptId: this.#turnObservation.attemptId } : {}),
						})
						.finish("succeeded", tokenCounters(usage.last));
				}
			} catch {
				void 0;
			}
			return true;
		}
		if (message.method === "turn/started" && review && turn) {
			const turnId = identifier(object(params!.turn).id);
			if (turn.id !== undefined && turn.id !== turnId) turn.reject(new Error("Native review binding failed"));
			else turn.id = turnId;
		} else if (message.method === "error" && review && turn && params?.willRetry === false) {
			if (providerBusy(params.error)) turn.busy = true;
		} else if (message.method === "turn/completed" && review) {
			const finishedTurn = review.turn;
			review.turn = undefined;
			const completedTurnId =
				params?.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>).id : undefined;
			if (finishedTurn?.id !== undefined) review.endedTurnIds.add(finishedTurn.id);
			if (typeof completedTurnId === "string") review.endedTurnIds.add(completedTurnId);
			review.settled?.();
			review.settled = undefined;
			review.settling = undefined;
			if (finishedTurn && !finishedTurn.verdictReceived) {
				const error =
					params?.turn && typeof params.turn === "object"
						? (params.turn as Record<string, unknown>).error
						: undefined;
				finishedTurn.reject(
					finishedTurn.busy || providerBusy(error)
						? new CloudActionReviewBusy()
						: new CloudRuntimeDiagnosticError(
								error && typeof error === "object"
									? (nativeErrorCategory((error as Record<string, unknown>).codexErrorInfo) ??
											"provider_failed")
									: "invalid_response",
								"Native review ended without a verdict",
							),
				);
			} else if (
				review.retire ||
				review.turns >= MAX_REUSABLE_REVIEW_TURNS ||
				review.promptBytes >= MAX_REUSABLE_REVIEW_BYTES
			) {
				this.#endReview(threadId);
			}
		}
		return true;
	}

	#startSide(kind: SideThreadKind, signal: AbortSignal, params: JsonValue): Promise<string> {
		const started = this.#sideStarting.then(async () => {
			signal.throwIfAborted();
			const starting: StartingSide = { kind };
			this.#startingSide = starting;
			try {
				const isolated = kind === "voice" || kind === "picture";
				const quiet = kind === "voice" ? VOICE_REJECTED : kind === "picture" ? PICTURE_REJECTED : undefined;
				const response = isolated
					? await this.#sendQuietWithTimeout(
							"thread/start",
							params,
							quiet!,
							kind === "picture" ? Math.min(CONTROL_REQUEST_MS, this.pictureMs) : CONTROL_REQUEST_MS,
							kind === "picture"
								? new CloudPictureFailure("timeout")
								: new Error("Native voice start timed out"),
							(lateValue) => {
								try {
									const lateId = identifier(object(object(lateValue).thread).id);
									if (lateId !== this.#threadId && !this.#sideThread(lateId)) {
										if (kind === "voice") this.#retireVoice(lateId);
										else this.#retirePicture(lateId);
									}
								} catch {
									return;
								}
							},
						)
					: await this.#send("thread/start", params, "side-thread", quiet);
				const id = identifier(object(object(response).thread).id);
				if (
					id === this.#threadId ||
					this.#sideThread(id) ||
					(starting.prewarmThreadId !== undefined && starting.prewarmThreadId !== id)
				)
					throw new Error(`Native ${kind === "compact" ? "compaction" : kind} binding failed`);
				return id;
			} finally {
				if (this.#startingSide === starting) this.#startingSide = undefined;
			}
		});
		this.#sideStarting = started.then(
			() => undefined,
			() => undefined,
		);
		return started;
	}

	async compact(
		input: { model: string; effort: CloudRuntimeReasoningEffort; instructions: string; cwd: string },
		signal: AbortSignal,
	): Promise<MemoryCompactThread & { readonly threadId: string }> {
		signal.throwIfAborted();
		if (this.#failure || this.#closed || !this.#boundary) throw this.#compactStop();
		const started = this.#startSide("compact", signal, {
			model: input.model,
			cwd: input.cwd,
			runtimeWorkspaceRoots: [],
			environments: [],
			ephemeral: true,
			approvalPolicy: "never",
			approvalsReviewer: "user",
			sandbox: "read-only",
			developerInstructions: input.instructions,
			dynamicTools: [],
		});
		let threadId: string;
		try {
			threadId = await untilAborted(started, signal, "Native compaction cancelled");
		} catch (error) {
			void started.then(
				(id) => this.#endCompaction(id),
				() => undefined,
			);
			throw this.#failure || this.#closed ? this.#compactStop() : error;
		}
		const thread: CompactThread = { threadId };
		this.#compactions.set(threadId, thread);
		return {
			threadId,
			send: (text, sendSignal) => this.#compactSend(thread, text, input.effort, sendSignal),
			unreported: () => {
				const usage = thread.total === thread.counted ? undefined : compactUsage(thread.total, thread.counted);
				thread.counted = thread.total;
				return usage;
			},
			close: () => this.#endCompaction(threadId),
		};
	}

	async #compactSend(
		thread: CompactThread,
		text: string,
		effort: CloudRuntimeReasoningEffort,
		signal: AbortSignal,
	): Promise<MemoryCompactReply> {
		signal.throwIfAborted();
		if (this.#failure || this.#closed) throw this.#compactStop();
		if (this.#compactions.get(thread.threadId) !== thread || thread.turn) throw new Error("Native compaction ended");
		let resolveReply: (reply: MemoryCompactReply) => void = () => undefined;
		let rejectReply: (error: Error) => void = () => undefined;
		const reply = new Promise<MemoryCompactReply>((resolve, reject) => {
			resolveReply = resolve;
			rejectReply = reject;
		});
		void reply.catch(() => undefined);
		const turn: CompactTurn = { parts: [], bytes: 0, usageSignal: null, resolve: resolveReply, reject: rejectReply };
		thread.turn = turn;
		const abort = (): void => {
			if (thread.turn === turn) this.#endCompaction(thread.threadId, new Error("Native compaction cancelled"));
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			if (signal.aborted) {
				abort();
				throw new Error("Native compaction cancelled");
			}
			const starting = this.request(
				"turn/start",
				{
					threadId: thread.threadId,
					input: [{ type: "text", text, text_elements: [] }],
					effort,
					environments: [],
					runtimeWorkspaceRoots: [],
					sandboxPolicy: { type: "readOnly", networkAccess: false },
				},
				`side-turn:${thread.threadId}`,
			);
			void starting.then(
				(value) => {
					const tid = (value as { turn?: { id?: unknown } } | null)?.turn?.id;
					if (turn.id === undefined && typeof tid === "string" && /^[A-Za-z0-9_:.-]{1,160}$/.test(tid)) {
						turn.id = tid;
						if (thread.turn !== turn)
							void this.request("turn/interrupt", { threadId: thread.threadId, turnId: tid }).catch(
								() => undefined,
							);
					}
				},
				() => undefined,
			);
			const started = object(await untilAborted(starting, signal, "Native compaction cancelled"));
			const turnId = identifier(object(started.turn).id);
			if (thread.turn !== turn) {
				if (turn.id === undefined)
					void this.request("turn/interrupt", { threadId: thread.threadId, turnId }).catch(() => undefined);
			} else if (turn.id !== undefined && turn.id !== turnId) throw new Error("Native compaction binding failed");
			else turn.id = turnId;
			return await reply;
		} catch (error) {
			const failure =
				this.#failure || this.#closed
					? this.#compactStop()
					: error instanceof Error
						? error
						: new Error("Native compaction failed");
			if (thread.turn === turn) this.#endCompaction(thread.threadId, failure);
			throw failure;
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	#endCompaction(threadId: string, error: Error = new Error("Native compaction ended")): void {
		const thread = this.#compactions.get(threadId);
		this.#compactions.delete(threadId);
		const turn = thread?.turn;
		if (thread && turn) {
			thread.turn = undefined;
			if (turn.id !== undefined)
				void this.request("turn/interrupt", { threadId, turnId: turn.id }).catch(() => undefined);
			turn.reject(error);
		}
		addBounded(this.#endedCompactions, threadId);
	}

	#compactStop(): MemoryCompactStop {
		return new MemoryCompactStop(compactStopReason(this.#providerUsageSignal) ?? "outage");
	}

	#compactMessage(message: Record<string, unknown>): boolean {
		const params =
			message.params && typeof message.params === "object" && !Array.isArray(message.params)
				? (message.params as Record<string, unknown>)
				: undefined;
		const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
		if (
			!threadId ||
			threadId === this.#threadId ||
			!(this.#compactions.has(threadId) || this.#endedCompactions.has(threadId))
		)
			return false;
		if (message.id !== undefined) {
			this.#write({
				id: message.id,
				error: { code: -32601, message: "Operation not available in this cloud compaction" },
			});
			return true;
		}
		const thread = this.#compactions.get(threadId);
		if (!thread) return true;
		try {
			this.#compactNotification(thread, message.method, params!);
		} catch {
			this.#endCompaction(threadId, new Error("Invalid native boundary protocol"));
		}
		return true;
	}

	#compactNotification(thread: CompactThread, method: unknown, params: Record<string, unknown>): void {
		if (method === "thread/tokenUsage/updated") {
			const usage = nativeTokenUsage(params.tokenUsage);
			if (usage) {
				thread.total = usage.total;
				try {
					if ((usage.last.inputTokens as number) > 0) {
						this.#observability
							?.start("model_request", {
								...(this.#turnObservation ? { parentAttemptId: this.#turnObservation.attemptId } : {}),
							})
							.finish("succeeded", tokenCounters(usage.last));
					}
				} catch {
					void 0;
				}
			}
			return;
		}
		const turn = thread.turn;
		if (!turn) return;
		if (method === "turn/started" || method === "turn/completed") {
			const turnId = identifier(object(params.turn).id);
			if (turn.id !== undefined && turn.id !== turnId) throw new Error("Native compaction binding failed");
			turn.id = turnId;
		} else if (turn.id === undefined || params.turnId !== turn.id) return;
		if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
			turn.parts.push(params.delta);
			turn.bytes += Buffer.byteLength(params.delta);
			if (turn.bytes > MAX_COMPACT_REPLY_BYTES)
				this.#endCompaction(thread.threadId, new Error("Native compaction reply too large"));
		} else if (method === "error" && params.willRetry === false) {
			turn.usageSignal = this.#usageSignalOf(object(params.error).codexErrorInfo);
		} else if (method === "turn/completed") {
			const ended = object(params.turn);
			thread.turn = undefined;
			if (ended.status === "completed" && ended.error == null) {
				const usage = thread.total === thread.counted ? undefined : compactUsage(thread.total, thread.counted);
				thread.counted = thread.total;
				const text = turn.parts.join("");
				turn.resolve(usage ? { text, usage } : { text });
				return;
			}
			const error =
				ended.error && typeof ended.error === "object" && !Array.isArray(ended.error)
					? (ended.error as Record<string, unknown>)
					: undefined;
			const signal =
				ended.status === "interrupted"
					? null
					: error?.codexErrorInfo === undefined
						? turn.usageSignal
						: this.#usageSignalOf(error.codexErrorInfo);
			const reason = compactStopReason(signal);
			turn.reject(reason ? new MemoryCompactStop(reason) : new Error("Native compaction did not complete"));
			this.#endCompaction(thread.threadId);
		}
	}

	async voice(input: CloudVoiceOpenInput & { cwd: string }, signal: AbortSignal): Promise<CloudVoiceCall> {
		signal.throwIfAborted();
		const offer = cloudVoiceOpenInput(input);
		if (this.#failure || this.#closed || !this.#boundary) throw new CloudVoiceUnavailable();
		if (this.#voice || this.#voiceOpening) throw new Error("Native voice call already open");
		this.#voiceOpening = true;
		let opened: VoiceThread | undefined;
		try {
			while (this.#voiceStopping?.settled)
				await untilAborted(this.#voiceStopping.settled, signal, "Native voice cancelled");
			if (this.#voiceLost || this.#failure || this.#closed) throw new CloudVoiceUnavailable();
			const started = this.#startSide("voice", signal, {
				cwd: input.cwd,
				runtimeWorkspaceRoots: [],
				environments: [],
				ephemeral: true,
				approvalPolicy: "never",
				approvalsReviewer: "user",
				sandbox: "read-only",
				developerInstructions: CLOUD_VOICE_READER_RULE,
				dynamicTools: [],
			});
			let threadId: string;
			try {
				threadId = await untilAborted(started, signal, "Native voice cancelled");
			} catch (error) {
				void started.then(
					(id) => this.#retireVoice(id),
					() => undefined,
				);
				throw error;
			}
			const voice: VoiceThread = { threadId, stopped: false };
			opened = voice;
			this.#voice = voice;
			const answer = new Promise<string>((resolve, reject) => {
				voice.answer = { resolve, reject };
			});
			void answer.catch(() => undefined);
			const close = (): Promise<void> => this.#closeVoice(voice);
			const abort = (): void => void this.#closeVoice(voice, new Error("Native voice cancelled"));
			signal.addEventListener("abort", abort, { once: true });
			voice.release = () => signal.removeEventListener("abort", abort);
			if (signal.aborted) abort();
			if (!voice.ended && !this.#failure && !this.#closed) voice.egress = this.#realtimeEgress?.();
			const starting = this.#send(
				"thread/realtime/start",
				{
					threadId,
					outputModality: "audio",
					transport: { type: "webrtc", sdp: offer.offerSdp },
					version: "v3",
					...(offer.voice ? { voice: offer.voice } : {}),
					clientManagedHandoffs: true,
					includeStartupContext: false,
					initialItems: [{ role: "developer", text: CLOUD_VOICE_READER_RULE }],
				},
				undefined,
				VOICE_REJECTED,
			);
			const [, answerSdp] = await Promise.all([starting, answer]);
			return { answerSdp, speak: (text, speakSignal) => this.#voiceSpeak(voice, text, speakSignal), close };
		} catch (error) {
			if (opened) await this.#closeVoice(opened, error instanceof Error ? error : undefined);
			throw this.#failure || this.#closed ? new CloudVoiceUnavailable() : error;
		} finally {
			this.#voiceOpening = false;
		}
	}

	async voiceUsage(signal: AbortSignal): Promise<CloudVoiceUsage | undefined> {
		if (this.#failure || this.#closed || !this.#boundary || signal.aborted) return undefined;
		try {
			return cloudVoiceUsage(
				await untilAborted(
					this.#send("account/rateLimits/read", {}, undefined, VOICE_REJECTED),
					signal,
					"Native voice cancelled",
				),
			);
		} catch {
			return undefined;
		}
	}

	async #voiceSpeak(voice: VoiceThread, text: string, signal: AbortSignal): Promise<CloudVoiceSpoken> {
		signal.throwIfAborted();
		if (this.#failure || this.#closed) throw new CloudVoiceUnavailable();
		if (voice.ended)
			throw voice.ended instanceof CloudVoiceUnavailable
				? new CloudVoiceUnavailable()
				: voice.ended instanceof CloudVoiceLimitReached
					? new CloudVoiceLimitReached()
					: new Error(voice.ended.message);
		if (voice.speak) throw new Error("Native voice call is already speaking");
		if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > MAX_CLOUD_VOICE_TEXT_BYTES)
			throw new Error("Invalid voice line");
		const spoken = new Promise<CloudVoiceSpoken>((resolve, reject) => {
			voice.speak = { resolve, reject };
		});
		void spoken.catch(() => undefined);
		const abort = (): void => void this.#closeVoice(voice, new Error("Native voice cancelled"));
		signal.addEventListener("abort", abort, { once: true });
		try {
			const appended = this.#send(
				"thread/realtime/appendSpeech",
				{ threadId: voice.threadId, text },
				undefined,
				VOICE_REJECTED,
			);
			const [, said] = await Promise.all([appended, spoken]);
			return said;
		} catch (error) {
			const failure =
				this.#failure || this.#closed
					? new CloudVoiceUnavailable()
					: error instanceof Error
						? error
						: new Error("Native voice call failed");
			if (!voice.ended) await this.#closeVoice(voice, failure);
			throw failure;
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	async #closeVoice(voice: VoiceThread, error: Error = new Error("Native voice call ended")): Promise<void> {
		this.#endVoice(voice, error);
		if (voice.stopped) return;
		voice.stopped = true;
		let settle: () => void = () => undefined;
		voice.settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		const closed = new Promise<boolean>((resolve) => {
			voice.confirm = () => resolve(true);
		});
		this.#voiceStopping = voice;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const confirmed = await Promise.race([
			this.#send("thread/realtime/stop", { threadId: voice.threadId }, undefined, VOICE_REJECTED).then(
				() => true,
				() => (this.#failure || this.#closed ? true : closed),
			),
			closed,
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), this.voiceStopMs);
				timer.unref?.();
			}),
		]);
		clearTimeout(timer);
		if (!confirmed) this.#voiceLost = true;
		if (this.#voiceStopping === voice) this.#voiceStopping = undefined;
		this.#voiceEgressEnd(voice);
		settle();
	}

	#endVoice(voice: VoiceThread, error: Error): void {
		if (voice.ended) return;
		voice.ended = error;
		if (this.#voice === voice) this.#voice = undefined;
		this.#retireVoice(voice.threadId);
		voice.release?.();
		voice.answer?.reject(error);
		voice.answer = undefined;
		voice.speak?.reject(error);
		voice.speak = undefined;
	}

	#closeVoiceWindows(): void {
		if (this.#voice) this.#voiceEgressEnd(this.#voice);
		if (this.#voiceStopping) this.#voiceEgressEnd(this.#voiceStopping);
	}

	#voiceEgressEnd(voice: VoiceThread): void {
		const end = voice.egress;
		voice.egress = undefined;
		end?.();
	}

	#retireVoice(threadId: string): void {
		addBounded(this.#endedVoices, threadId);
	}

	#voiceActed(threadId: string, turnId: unknown): void {
		if (typeof turnId === "string" && /^[A-Za-z0-9_:.-]{1,160}$/.test(turnId))
			void this.#send("turn/interrupt", { threadId, turnId }, undefined, VOICE_REJECTED).catch(() => undefined);
		const voice = this.#voice;
		if (voice?.threadId === threadId) void this.#closeVoice(voice, new Error(VOICE_ACTED));
	}

	#voiceMessage(message: Record<string, unknown>): boolean {
		const params =
			message.params && typeof message.params === "object" && !Array.isArray(message.params)
				? (message.params as Record<string, unknown>)
				: undefined;
		const method = message.method;
		let threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
		const only = this.#voiceStopping ?? this.#voice;
		if (threadId === undefined && typeof method === "string" && method.startsWith("thread/realtime/") && only)
			threadId = only.threadId;
		if (
			!threadId ||
			threadId === this.#threadId ||
			!(this.#voice?.threadId === threadId || this.#endedVoices.has(threadId))
		)
			return false;
		if (message.id !== undefined) {
			this.#write({
				id: message.id,
				error: { code: -32601, message: "Operation not available in this cloud voice call" },
			});
			return true;
		}
		if (method === "turn/started") {
			const turn =
				params?.turn && typeof params.turn === "object" && !Array.isArray(params.turn)
					? (params.turn as Record<string, unknown>)
					: undefined;
			this.#voiceActed(threadId, turn?.id);
			return true;
		}
		if (method === "thread/realtime/closed" && this.#voiceStopping?.threadId === threadId)
			this.#voiceStopping.confirm?.();
		const voice = this.#voice?.threadId === threadId ? this.#voice : undefined;
		if (!voice) return true;
		if (method === "thread/realtime/sdp") {
			const answer = voice.answer;
			const sdp = params?.sdp;
			if (!answer) return true;
			if (typeof sdp === "string" && sdp.trim() && Buffer.byteLength(sdp) <= MAX_CLOUD_VOICE_SDP_BYTES) {
				voice.answer = undefined;
				answer.resolve(sdp);
			} else void this.#closeVoice(voice, new Error("Invalid native voice answer"));
		} else if (method === "thread/realtime/transcript/done") {
			const speak = voice.speak;
			if (speak && params?.role === "assistant" && typeof params.text === "string") {
				voice.speak = undefined;
				speak.resolve({ transcript: headBytes(params.text, MAX_VOICE_TRANSCRIPT_BYTES) });
			}
		} else if (method === "thread/realtime/error") {
			void this.#closeVoice(
				voice,
				typeof params?.message === "string" && /usage limit/i.test(params.message)
					? new CloudVoiceLimitReached()
					: new Error("Native voice call failed"),
			);
		} else if (method === "thread/realtime/closed") {
			voice.stopped = true;
			this.#endVoice(voice, new Error("Native voice call ended"));
			this.#voiceEgressEnd(voice);
		}
		return true;
	}

	async picture(
		input: CloudPictureInput & { cwd: string; model: string; codexHome: string },
		signal: AbortSignal,
	): Promise<CloudPictureMade> {
		signal.throwIfAborted();
		const { prompt } = cloudPictureInput(input);
		if (this.#failure || this.#closed || !this.#boundary) throw new CloudPictureUnavailable();
		if (this.#picture || this.#pictureStarting) throw new CloudPictureFailure("busy");
		this.#pictureStarting = true;
		let picture: PictureThread | undefined;
		try {
			return await withAbortScopes(
				[signal],
				async (until) => {
					try {
						const started = this.#startSide("picture", until, {
							...(input.model === "provider-default" ? {} : { model: input.model }),
							cwd: input.cwd,
							runtimeWorkspaceRoots: [],
							environments: [],
							ephemeral: true,
							approvalPolicy: "never",
							approvalsReviewer: "user",
							sandbox: "read-only",
							developerInstructions: CLOUD_PICTURE_MAKER_RULE,
							dynamicTools: [],
							config: PICTURE_THREAD_CONFIG,
						});
						let threadId: string;
						try {
							threadId = await untilAborted(started, until, "Native picture cancelled");
						} catch (error) {
							void started.then(
								(id) => this.#retirePicture(id),
								() => undefined,
							);
							throw error;
						}
						let settle: PictureThread["settle"] = { resolve: () => undefined, reject: () => undefined };
						const found = new Promise<PictureFound>((resolve, reject) => {
							settle = { resolve, reject };
						});
						void found.catch(() => undefined);
						const opened: PictureThread = {
							threadId,
							settle,
							usageLimit: false,
							called: false,
							ended: false,
							interrupted: false,
						};
						picture = opened;
						this.#picture = opened;
						const abort = (): void => this.#endPicture(opened, new Error("Native picture cancelled"));
						until.addEventListener("abort", abort, { once: true });
						opened.release = () => until.removeEventListener("abort", abort);
						if (until.aborted) abort();
						if (!opened.ended && !this.#failure && !this.#closed) opened.egress = this.#pictureEgress?.();
						this.#pictureHome = input.codexHome;
						const starting = this.#send(
							"turn/start",
							{
								threadId,
								input: [{ type: "text", text: prompt, text_elements: [] }],
								effort: "low",
								environments: [],
								runtimeWorkspaceRoots: [],
								sandboxPolicy: { type: "readOnly", networkAccess: false },
							},
							undefined,
							PICTURE_REJECTED,
						);
						void starting.then(
							(value) => {
								const id = (value as { turn?: { id?: unknown } } | null)?.turn?.id;
								if (
									opened.turnId === undefined &&
									typeof id === "string" &&
									/^[A-Za-z0-9_:.-]{1,160}$/.test(id)
								)
									opened.turnId = id;
								if (opened.ended) this.#interruptPicture(opened);
							},
							() => undefined,
						);
						const turn = object(await untilAborted(starting, until, "Native picture cancelled"));
						const turnId = identifier(object(turn.turn).id);
						if (opened.turnId !== undefined && opened.turnId !== turnId)
							throw new Error("Native picture binding failed");
						opened.turnId = turnId;
						return await this.#pictureFile(await found, threadId, input.codexHome);
					} catch (error) {
						if (this.#failure || this.#closed) throw new CloudPictureUnavailable();
						if (error instanceof CloudPictureFailure || error instanceof CloudPictureUnavailable) throw error;
						if (until.aborted && !signal.aborted) throw new CloudPictureFailure("timeout");
						if (signal.aborted) throw new Error("Native picture cancelled");
						throw new CloudPictureFailure("failed");
					}
				},
				this.pictureMs,
			);
		} finally {
			if (picture) this.#endPicture(picture);
			this.#pictureStarting = false;
		}
	}

	async #pictureFile(found: PictureFound, threadId: string, codexHome: string): Promise<CloudPictureMade> {
		const folder = join(await realpath(codexHome), PICTURE_FOLDER);
		const expected = join(folder, pictureName(threadId), `${pictureName(found.itemId)}.png`);
		try {
			if (
				!isAbsolute(found.savedPath) ||
				basename(found.savedPath) !== basename(expected) ||
				basename(dirname(found.savedPath)) !== pictureName(threadId) ||
				basename(dirname(dirname(found.savedPath))) !== PICTURE_FOLDER ||
				(await realpath(found.savedPath).catch(() => undefined)) !== expected
			)
				throw new CloudPictureFailure("invalid");
			const handle = await open(expected, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => {
				throw new CloudPictureFailure("invalid");
			});
			try {
				const metadata = await handle.stat();
				if (!metadata.isFile() || metadata.nlink !== 1) throw new CloudPictureFailure("invalid");
				if (metadata.size > MAX_CLOUD_PICTURE_BYTES) throw new CloudPictureFailure("too_large");
				const png = Buffer.alloc(metadata.size + 1);
				let read = 0;
				while (read < png.length) {
					const { bytesRead } = await handle.read(png, read, png.length - read, read);
					if (bytesRead === 0) break;
					read += bytesRead;
				}
				if (read !== metadata.size || !isCloudPicturePng(png.subarray(0, read)))
					throw new CloudPictureFailure("invalid");
				return {
					png: png.subarray(0, read),
					...(found.revisedPrompt !== undefined ? { revisedPrompt: found.revisedPrompt } : {}),
					...(found.revisedPromptCut ? { revisedPromptCut: true as const } : {}),
					...(found.transparent !== undefined ? { transparent: found.transparent } : {}),
				};
			} finally {
				await handle.close();
			}
		} finally {
			await this.#removePicture(folder, expected);
		}
	}

	async #removePicture(folder: string, expected: string): Promise<void> {
		const real = async (path: string): Promise<boolean> =>
			(await lstat(path).catch(() => undefined))?.isDirectory() === true;
		if (!(await real(folder)) || !(await real(dirname(expected)))) return;
		await rm(expected, { force: true }).catch(() => undefined);
		await rmdir(dirname(expected)).catch(() => undefined);
		await rmdir(folder).catch(() => undefined);
	}

	#noteWebSearch(method: string, value: unknown): void {
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		const item = value as Record<string, unknown>;
		if (item.type !== "webSearch" || typeof item.id !== "string") return;
		if (method === "item/completed") {
			const span = this.#webSearchSpans.get(item.id);
			if (span) {
				this.#webSearchSpans.delete(item.id);
				span.finish("succeeded");
			}
			this.#boundary?.webSearched(item.id, typeof item.query === "string" ? item.query : "");
		} else if (method === "item/started") {
			if (this.#turnObservation && !this.#webSearchSpans.has(item.id)) {
				this.#webSearchSpans.set(item.id, this.#turnObservation.child("web_search"));
			}
			this.#boundary?.webSearched(item.id, "", false);
		}
	}

	#notePlan(message: Record<string, unknown>): void {
		if (message.method !== "account/updated" && message.method !== "account/rateLimits/updated") return;
		const params = message.params as { planType?: unknown; rateLimits?: { planType?: unknown } } | undefined;
		const plan = message.method === "account/updated" ? params?.planType : params?.rateLimits?.planType;
		if (typeof plan === "string" && /^[a-z_]{1,40}$/.test(plan)) this.#planType = plan;
	}

	#removeUnusedPicture(threadId: string, itemId: string): void {
		const home = this.#pictureHome;
		if (!home) return;
		void realpath(home)
			.then((real) => {
				const folder = join(real, PICTURE_FOLDER);
				return this.#removePicture(folder, join(folder, pictureName(threadId), `${pictureName(itemId)}.png`));
			})
			.catch(() => undefined);
	}

	#endPicture(picture: PictureThread, error: Error = new Error("Native picture ended")): void {
		if (picture.ended) return;
		picture.ended = true;
		if (this.#picture === picture) this.#picture = undefined;
		this.#retirePicture(picture.threadId);
		picture.release?.();
		picture.settle.reject(error);
		this.#pictureEgressEnd(picture);
		this.#interruptPicture(picture);
	}

	#interruptPicture(picture: PictureThread): void {
		if (picture.interrupted || picture.turnId === undefined || this.#failure || this.#closed) return;
		picture.interrupted = true;
		void this.#send(
			"turn/interrupt",
			{ threadId: picture.threadId, turnId: picture.turnId },
			undefined,
			PICTURE_REJECTED,
		).catch(() => undefined);
	}

	#pictureEgressEnd(picture: PictureThread): void {
		const end = picture.egress;
		picture.egress = undefined;
		end?.();
	}

	#retirePicture(threadId: string): void {
		addBounded(this.#endedPictures, threadId);
	}

	#pictureMessage(message: Record<string, unknown>): boolean {
		const params =
			message.params && typeof message.params === "object" && !Array.isArray(message.params)
				? (message.params as Record<string, unknown>)
				: undefined;
		const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
		if (
			!threadId ||
			threadId === this.#threadId ||
			!(this.#picture?.threadId === threadId || this.#endedPictures.has(threadId))
		)
			return false;
		if (message.id !== undefined) {
			this.#write({
				id: message.id,
				error: { code: -32601, message: "Operation not available in this cloud picture" },
			});
			return true;
		}
		const picture = this.#picture?.threadId === threadId ? this.#picture : undefined;
		if (!picture) {
			const item = message.method === "item/completed" ? params?.item : undefined;
			if (
				item &&
				typeof item === "object" &&
				!Array.isArray(item) &&
				(item as Record<string, unknown>).type === "imageGeneration" &&
				typeof (item as Record<string, unknown>).id === "string"
			)
				this.#removeUnusedPicture(threadId, (item as Record<string, unknown>).id as string);
			return true;
		}
		try {
			this.#pictureNotification(picture, message.method, params!);
		} catch {
			this.#endPicture(picture, new CloudPictureFailure("failed"));
		}
		return true;
	}

	#pictureNotification(picture: PictureThread, method: unknown, params: Record<string, unknown>): void {
		if (method === "turn/started") {
			const turnId = identifier(object(params.turn).id);
			if (picture.turnId !== undefined && picture.turnId !== turnId)
				throw new Error("Native picture binding failed");
			picture.turnId = turnId;
			return;
		}
		if (method === "error" && params.willRetry === false) {
			if (nativeRuntimeUsageSignal(object(params.error).codexErrorInfo) === "usage_limit") picture.usageLimit = true;
			return;
		}
		if (method === "turn/completed") {
			const turn = object(params.turn);
			const error =
				turn.error && typeof turn.error === "object" && !Array.isArray(turn.error)
					? (turn.error as Record<string, unknown>)
					: undefined;
			const limited =
				picture.usageLimit ||
				(error?.codexErrorInfo !== undefined && nativeRuntimeUsageSignal(error.codexErrorInfo) === "usage_limit");
			this.#endPicture(
				picture,
				new CloudPictureFailure(
					limited
						? "usage_limit"
						: picture.called
							? "refused"
							: this.#planType === "free"
								? "free_plan"
								: "no_picture",
				),
			);
			return;
		}
		if (method !== "item/started" && method !== "item/completed") return;
		const item = object(params.item);
		if (item.type !== "imageGeneration") return;
		picture.called = true;
		if (method === "item/started") return;
		const itemId = identifier(item.id);
		if (picture.foundItem !== undefined) {
			if (itemId !== picture.foundItem) this.#removeUnusedPicture(picture.threadId, itemId);
			return;
		}
		if (item.status === "completed" && typeof item.savedPath === "string") {
			picture.foundItem = itemId;
			picture.settle.resolve({
				itemId,
				savedPath: item.savedPath,
				...(typeof item.revisedPrompt === "string"
					? Buffer.byteLength(item.revisedPrompt) <= MAX_CLOUD_PICTURE_PROMPT_BYTES
						? { revisedPrompt: item.revisedPrompt }
						: {
								revisedPrompt: headBytes(item.revisedPrompt, MAX_CLOUD_PICTURE_PROMPT_BYTES),
								revisedPromptCut: true as const,
							}
					: {}),
				...(typeof item.transparentBackground === "boolean" ? { transparent: item.transparentBackground } : {}),
			});
			this.#interruptPicture(picture);
			return;
		}
		const failure =
			item.failure && typeof item.failure === "object" && !Array.isArray(item.failure)
				? (item.failure as Record<string, unknown>)
				: undefined;
		const resetsAt =
			typeof failure?.resetsAt === "number" && Number.isSafeInteger(failure.resetsAt) && failure.resetsAt > 0
				? failure.resetsAt
				: undefined;
		this.#endPicture(
			picture,
			item.status === "completed"
				? new CloudPictureFailure("invalid")
				: failure?.type === "usageLimitExceeded" && failure.limitId === "image_gen"
					? new CloudPictureFailure("picture_limit", resetsAt)
					: new CloudPictureFailure("refused"),
		);
	}

	#bindModelRequest(request: ModelRequestIdentity): SideThreadKind | "prewarm" | "turn" {
		if (this.#failure || this.#closed) throw new Error("Native result boundary stopped");
		const sideStarting = request.purpose === "prewarm" && !this.#sideThread(request.threadId);
		const sideLane = this.sideLaneOf(request);
		if (sideLane === "subagent") {
			this.#assertSubagentRequest(request);
			this.#underWay(
				request.purpose !== "prewarm" ? `side-turn:${request.threadId}` : sideStarting && "side-thread",
			);
			return "subagent";
		}
		if (sideLane === "compact") {
			this.#assertCompactRequest(request);
			this.#underWay(
				request.purpose !== "prewarm" ? `side-turn:${request.threadId}` : sideStarting && "side-thread",
			);
			return "compact";
		}
		if (sideLane === "voice") {
			this.#assertVoiceRequest(request);
			return "voice";
		}
		if (sideLane === "picture") {
			this.#assertPictureRequest(request);
			return "picture";
		}
		if (this.#finished) throw new Error("Native result boundary stopped");
		if (sideLane === "review") {
			this.#assertReviewRequest(request);
			this.#underWay(
				request.purpose !== "prewarm" ? `side-turn:${request.threadId}` : sideStarting && "side-thread",
			);
			return "review";
		}
		if (request.purpose === "prewarm") {
			if (
				(!this.#startingThread && !this.#threadId) ||
				(this.#threadId && this.#threadId !== request.threadId) ||
				(this.#prewarmThreadId && this.#prewarmThreadId !== request.threadId) ||
				request.outputs.length !== 0
			)
				throw new Error("Native prewarm binding failed");
			this.#prewarmThreadId = request.threadId;
			this.#underWay("agent-thread");
			return "prewarm";
		}
		if (
			!this.#threadId ||
			this.#threadId !== request.threadId ||
			request.turnId === null ||
			(!this.#startingTurn && !this.#turnId)
		)
			throw new Error("Native result binding failed");
		this.confirmTurn(request.turnId);
		this.#underWay("agent-turn");
		return "turn";
	}

	#underWay(starts: ControlStart | false): void {
		if (starts === false) return;
		for (const [id, deadline] of this.#controlDeadlines) {
			if (deadline.starts !== starts) continue;
			clearTimeout(deadline.timer);
			this.#controlDeadlines.delete(id);
		}
	}

	assertContextRequest(request: CloudNativeContextRequest): void {
		this.#bindModelRequest({
			threadId: request.threadId,
			turnId: request.turnId,
			purpose: request.purpose,
			outputs: [],
		});
	}

	assertModelRequest(request: CloudNativeFenceRequest): void {
		const lane = this.#bindModelRequest(request);
		if (lane !== "prewarm" && lane !== "turn") return;
		if (lane === "prewarm") {
			this.#observeFence(request);
			return;
		}
		if (!this.#modelRequests.has(request.requestId)) {
			addBounded(this.#modelRequests, request.requestId);
			this.#modelRequestCount++;
			const outputs = request.outputs;
			const fresh: string[] = [];
			const prefixMatches =
				this.#fencedPrefixLen === 0 ||
				(outputs.length >= this.#fencedPrefixLen &&
					outputs[0]?.callId === this.#fencedPrefixHeadId &&
					outputs[this.#fencedPrefixLen - 1]?.callId === this.#fencedPrefixTailId);
			const scanStart = prefixMatches ? this.#fencedPrefixLen : 0;
			for (let index = scanStart; index < outputs.length; index++) {
				const callId = outputs[index].callId;
				if (this.#fencedOutputIds.has(callId)) continue;
				addBounded(this.#fencedOutputIds, callId);
				fresh.push(callId);
				if (this.#turnEndCallIds.has(callId)) this.#turnEndFenced = true;
			}
			this.#fencedPrefixLen = outputs.length;
			this.#fencedPrefixHeadId = outputs.length > 0 ? outputs[0].callId : undefined;
			this.#fencedPrefixTailId = outputs.length > 0 ? outputs[outputs.length - 1].callId : undefined;
			if (fresh.length === 1 && this.#turnEndAloneCallIds.has(fresh[0])) {
				addBounded(this.#turnEndCallIds, fresh[0]);
				this.#turnEndFenced = true;
			}
		}
		this.#observeFence(request);
		if (!this.#turnEndRequested && this.#activeCalls === 0 && this.#turnEndFenced) {
			this.#turnEndRequested = true;
			void this.request("turn/interrupt", { threadId: request.threadId, turnId: request.turnId }).catch(
				() => undefined,
			);
		}
	}

	fail(message: string, category: CloudRuntimeErrorCategory = "unknown"): void {
		if (this.#failure || this.#closed) return;
		this.#failure = new CloudRuntimeDiagnosticError(category, message);
		this.#failureCategory = category;
		this.#boundary?.close();
		for (const pending of this.#pending.values()) pending.reject(this.#failure);
		this.#pending.clear();
		for (const review of [...this.#reviews.values()]) {
			review.retire = true;
			review.turn?.reject(this.#failure);
			this.#endReview(review.threadId);
		}
		for (const thread of this.#subagents.values()) {
			thread.boundary.close();
			thread.reject(new Error("Native subagent connection closed"));
		}
		for (const threadId of [...this.#compactions.keys()]) this.#endCompaction(threadId, this.#compactStop());
		this.#closeVoiceWindows();
		if (this.#voice) this.#endVoice(this.#voice, new CloudVoiceUnavailable());
		if (this.#picture) this.#endPicture(this.#picture, new CloudPictureUnavailable());
		this.#threadStarted?.();
		this.#rejectCompleted(this.#failure);
	}

	request(method: string, params: JsonValue, starts?: ControlStart): Promise<unknown> {
		return this.#send(method, params, starts, undefined);
	}

	async #sendQuietWithTimeout(
		method: string,
		params: JsonValue,
		quiet: string,
		timeoutMs: number,
		timeoutError: Error,
		onLateResult: (value: unknown) => void,
	): Promise<unknown> {
		if (this.#failure) throw this.#failure;
		if (this.#closed) throw new Error("Native boundary transport closed");
		const id = ++this.#sequence;
		const cut = redactCloudWebhookSecretsIn(params);
		return new Promise((resolve, reject) => {
			let done = false;
			const timer = setTimeout(() => {
				if (done) return;
				done = true;
				// WHY: Keep a quiet pending sink on timeout so a late reply retires its thread instead of throwing "Unexpected native response id" and killing the run.
				if (this.#pending.has(id)) {
					this.#pending.set(id, {
						resolve: onLateResult,
						reject: () => undefined,
						quiet,
					});
				}
				reject(timeoutError);
			}, timeoutMs);
			timer.unref?.();
			this.#pending.set(id, {
				resolve: (value) => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					reject(error);
				},
				quiet,
			});
			this.#write({ id, method, params: cut });
		});
	}

	async #send(
		method: string,
		params: JsonValue,
		starts: ControlStart | undefined,
		quiet: string | undefined,
	): Promise<unknown> {
		if (this.#failure) throw this.#failure;
		if (this.#closed) throw new Error("Native boundary transport closed");
		const id = ++this.#sequence;
		const cut = redactCloudWebhookSecretsIn(params);
		return new Promise((resolve, reject) => {
			if (starts === undefined) this.#pending.set(id, { resolve, reject, quiet });
			else {
				const timer = setTimeout(() => {
					this.#controlDeadlines.delete(id);
					if (this.#pending.has(id)) this.fail("Native boundary request got no answer", "timeout");
				}, CONTROL_REQUEST_MS);
				timer.unref?.();
				this.#controlDeadlines.set(id, { starts, timer });
				const settled = (): void => {
					clearTimeout(timer);
					this.#controlDeadlines.delete(id);
				};
				this.#pending.set(id, {
					resolve: (value) => {
						settled();
						resolve(value);
					},
					reject: (error) => {
						settled();
						reject(error);
					},
					quiet,
				});
			}
			this.#write({ id, method, params: cut });
		});
	}

	initialized(): void {
		this.#write({ method: "initialized", params: {} });
	}
	async startThread(): Promise<void> {
		if (!this.#boundary || this.#startingThread || this.#threadId || this.#threadStarted)
			throw new Error("Native thread binding failed");
		const before = this.#sideStarting;
		this.#sideStarting = new Promise<void>((resolve) => {
			this.#threadStarted = resolve;
		});
		await before;
		if (this.#failure) throw this.#failure;
		if (this.#closed) throw new Error("Native boundary transport closed");
		this.#startingThread = true;
	}
	bindThread(threadId: string): void {
		if (!this.#startingThread || (this.#prewarmThreadId && this.#prewarmThreadId !== threadId))
			throw new Error("Native thread binding failed");
		this.#threadId = identifier(threadId);
		this.#startingThread = false;
		this.#threadStarted?.();
	}
	startTurn(): void {
		this.#startingTurn = true;
	}
	confirmTurn(turnId: unknown): void {
		const id = identifier(turnId);
		if ((this.#turnId !== undefined && this.#turnId !== id) || this.#endedTurnIds.has(id))
			throw new Error("Native boundary turn binding failed");
		this.#turnId = id;
	}

	close(): void {
		for (const callId of this.#compositions.keys()) this.#finishComposition(callId, "unconfirmed");
		this.#closed = true;
		this.#boundary?.close();
		for (const pending of this.#pending.values()) pending.reject(new Error("Native boundary transport closed"));
		this.#pending.clear();
		for (const review of [...this.#reviews.values()]) {
			review.retire = true;
			review.turn?.reject(new Error("Native boundary transport closed"));
			this.#endReview(review.threadId);
		}
		for (const thread of this.#subagents.values()) {
			thread.boundary.close();
			thread.reject(new Error("Native subagent connection closed"));
		}
		for (const threadId of [...this.#compactions.keys()]) this.#endCompaction(threadId, this.#compactStop());
		this.#closeVoiceWindows();
		if (this.#voice) this.#endVoice(this.#voice, new CloudVoiceUnavailable());
		if (this.#picture) this.#endPicture(this.#picture, new CloudPictureUnavailable());
		this.#threadStarted?.();
		this.#child.stdin.end();
	}

	#write(message: unknown): void {
		if (this.#closed || this.#failure) return;
		const text = JSON.stringify(message);
		if (
			Buffer.byteLength(text) >
			(this.#boundary?.captureImagesEnabled ? MAX_CAPTURE_MESSAGE_BYTES : MAX_MESSAGE_BYTES)
		) {
			this.fail("Native boundary input limit exceeded", "budget_exhausted");
			return;
		}
		this.#child.stdin.write(`${text}\n`);
	}

	#finishComposition(callId: string, outcome: CloudRuntimeOutcome): void {
		const composition = this.#compositions.get(callId);
		if (!composition || composition.finished) return;
		composition.finished = true;
		clearTimeout(composition.timer);
		try {
			composition.span?.finish(outcome);
		} catch {
			// Optional presentation metadata cannot affect the native turn.
		}
	}

	#observeComposition(value: unknown): void {
		if (this.#finished || !this.#threadId || !this.#turnId || !this.#observability) return;
		try {
			const params = object(value);
			if (
				Object.keys(params).sort().join() !== "callId,phase,threadId,turnId" ||
				params.threadId !== this.#threadId ||
				params.turnId !== this.#turnId ||
				(params.phase !== "start" && params.phase !== "finish")
			)
				return;
			const callId = identifier(params.callId);
			if (params.phase === "finish") {
				if (!this.#compositions.has(callId)) {
					this.#compositions.set(callId, { finished: true });
					forgetSettled(this.#compositions);
				}
				this.#finishComposition(callId, "succeeded");
				return;
			}
			if (this.#compositions.has(callId)) return;
			const composition: {
				span?: CloudRuntimeObservationSpan;
				timer?: ReturnType<typeof setTimeout>;
				finished: boolean;
			} = { finished: false };
			this.#compositions.set(callId, composition);
			forgetSettled(this.#compositions);
			const renew = () => {
				if (composition.finished || this.#failure || this.#closed || this.#finished) return;
				try {
					const previous = composition.span;
					composition.span = this.#observability!.start("message_composition", {
						logicalOperationSha256: createHash("sha256")
							.update(JSON.stringify([this.#threadId, this.#turnId, callId]))
							.digest("hex"),
						parentAttemptId: this.#turnObservation?.attemptId,
					});
					previous?.finish("succeeded");
				} catch {
					// Missing telemetry falls back to Working in the member projection.
				}
				composition.timer = setTimeout(renew, 5_000);
				composition.timer.unref?.();
			};
			renew();
		} catch {
			// Ignore malformed optional notifications without accepting their contents.
		}
	}

	#observeDiagnostic(method: string, value: unknown): void {
		if (this.#finished || !this.#threadId || !this.#turnId) return;
		try {
			const params = object(value);
			if (params.threadId !== this.#threadId || params.turnId !== this.#turnId) return;
			if (method === "error") {
				if (typeof params.willRetry !== "boolean") return;
				const category = nativeErrorCategory(object(params.error).codexErrorInfo);
				if (category && !params.willRetry) {
					this.#providerErrorCategory = category;
					this.#providerUsageSignal = this.#usageSignalOf(object(params.error).codexErrorInfo);
				}
				if (!params.willRetry) this.#noteProviderErrorToken(object(params.error).codexErrorInfo);
				return;
			}
			if (!this.#turnObservation) return;
			const usage = nativeTokenUsage(params.tokenUsage);
			if (!usage) return;
			const { total, last } = usage;
			const base = this.#turnUsageBase;
			this.#turnObservation.update(
				tokenCounters(
					base
						? Object.fromEntries(
								TOKEN_COUNTERS.map((key) => [key, Math.max(0, (total[key] as number) - (base[key] as number))]),
							)
						: total,
				),
			);
			const previous = this.#usageTotal;
			this.#usageTotal = total;
			if (
				(last.inputTokens as number) > 0 &&
				TOKEN_COUNTERS.every(
					(key) => (total[key] as number) === ((previous?.[key] as number) ?? 0) + (last[key] as number),
				)
			) {
				const durationMs =
					this.#modelRequestStartedAt !== undefined
						? Math.max(0, Math.round(performance.now() - this.#modelRequestStartedAt))
						: undefined;
				this.#modelRequestStartedAt = undefined;
				this.#turnObservation.child("model_request").finish("succeeded", {
					...tokenCounters(last),
					...(durationMs !== undefined ? { durationMs } : {}),
				});
			}
		} catch {
			// Malformed optional diagnostics remain unavailable; protocol enforcement is unchanged.
		}
	}

	#message(message: Record<string, unknown>): void {
		if (this.#failure || this.#closed) return;
		this.#lastActivityAt = Date.now();
		this.#notePlan(message);
		if (
			message.method !== undefined &&
			(this.#subagentMessage(message) ||
				this.#reviewMessage(message) ||
				this.#compactMessage(message) ||
				this.#voiceMessage(message) ||
				this.#pictureMessage(message))
		)
			return;
		if (message.method === undefined) {
			if (typeof message.id !== "number") throw new Error("Invalid native response id");
			const pending = this.#pending.get(message.id);
			if (!pending) throw new Error("Unexpected native response id");
			if (message.error === undefined && !Object.hasOwn(message, "result"))
				throw new Error("Missing native response");
			this.#pending.delete(message.id);
			if (message.error !== undefined && pending.quiet !== undefined) pending.reject(new Error(pending.quiet));
			else if (message.error !== undefined) {
				this.#failureCategory = "provider_failed";
				pending.reject(new CloudRuntimeDiagnosticError("provider_failed", "Native boundary request rejected"));
			} else if (Object.hasOwn(message, "result")) pending.resolve(message.result);
			else throw new Error("Missing native response");
			return;
		}
		if (typeof message.method !== "string") throw new Error("Invalid native method");
		if (message.id !== undefined) {
			if (typeof message.id !== "string" && !Number.isSafeInteger(message.id))
				throw new Error("Invalid native request");
			const requestId = `${typeof message.id}:${message.id}`;
			if (this.#requestIds.has(requestId)) throw new Error("Duplicate native request");
			this.#requestIds.add(requestId);
			if (this.#requestIds.size > TRACKED_REQUESTS)
				this.#requestIds.delete(this.#requestIds.values().next().value as string);
			if (message.method !== "item/tool/call") {
				this.#write({
					id: message.id,
					error: { code: -32601, message: "Operation not available in this cloud tool boundary" },
				});
				return;
			}
			const params = object(message.params);
			if (
				!this.#threadId ||
				!this.#turnId ||
				this.#finished ||
				params.threadId !== this.#threadId ||
				params.turnId !== this.#turnId ||
				params.namespace !== "qorpera" ||
				typeof params.tool !== "string"
			)
				throw new Error("Native tool binding failed");
			const callId = identifier(params.callId);
			this.#toolCalls++;
			this.#activeCalls++;
			const boundary = this.#boundary;
			if (!boundary) throw new Error("Native tool binding failed");
			void boundary.invoke(callId, params.namespace, params.tool, params.arguments).then(
				({ completesTurn, answered, ...result }) => {
					this.#activeCalls--;
					if (this.#finished) {
						this.fail("Native turn ended with a pending tool call", "invalid_response");
						return;
					}
					if (completesTurn === "alone") addBounded(this.#turnEndAloneCallIds, callId);
					else if (completesTurn) addBounded(this.#turnEndCallIds, callId);
					if (answered) this.#answered = true;
					this.#write({ id: message.id, result });
					if (this.#activeCalls === 0 && !this.#finished) {
						this.#modelRequestStartedAt = performance.now();
					}
				},
				() => {
					this.#activeCalls--;
					this.fail("Native tool boundary dispatch failed", "unknown");
				},
			);
			return;
		}
		if (message.method === "turn/started") {
			const params = object(message.params);
			const turnId = identifier(object(params.turn).id);
			if (
				!this.#startingTurn ||
				(this.#turnId !== undefined && this.#turnId !== turnId) ||
				this.#endedTurnIds.has(turnId) ||
				params.threadId !== this.#threadId
			)
				throw new Error("Native turn binding failed");
			this.#turnId = turnId;
			this.#startingTurn = false;
			this.#modelRequestStartedAt = performance.now();
		} else if (message.method === "turn/completed") {
			const params = object(message.params);
			const turn = object(params.turn);
			if (
				!this.#turnId ||
				this.#startingTurn ||
				this.#finished ||
				this.#activeCalls > 0 ||
				params.threadId !== this.#threadId ||
				turn.id !== this.#turnId
			)
				throw new Error("Native completion binding failed");
			this.#finished = true;
			const error =
				turn.error && typeof turn.error === "object" && !Array.isArray(turn.error)
					? (turn.error as Record<string, unknown>)
					: undefined;
			if (turn.status === "interrupted" && turn.error == null && this.#turnEndRequested) {
				this.#resolveCompleted();
			} else if (
				this.#answered &&
				turn.status !== "interrupted" &&
				(turn.status !== "completed" || turn.error != null)
			) {
				if (error?.codexErrorInfo !== undefined)
					this.#providerUsageSignal = this.#usageSignalOf(error.codexErrorInfo);
				this.#afterAnswerUsageSignal = this.usageSignal;
				try {
					this.#turnObservation?.finish("failed", {
						errorCategory:
							nativeErrorCategory(error?.codexErrorInfo) ?? this.#providerErrorCategory ?? "provider_failed",
					});
				} catch {
					// Optional diagnostics cannot change native execution or authority.
				}
				this.#resolveCompleted();
			} else if (turn.status !== "completed" || turn.error != null) {
				this.#providerUsageSignal =
					turn.status === "interrupted"
						? null
						: error?.codexErrorInfo === undefined
							? this.#providerUsageSignal
							: this.#usageSignalOf(error.codexErrorInfo);
				if (turn.status === "interrupted") this.#providerErrorToken = undefined;
				else if (error?.codexErrorInfo !== undefined) this.#noteProviderErrorToken(error.codexErrorInfo);
				this.fail(
					"Native boundary turn did not complete",
					turn.status === "interrupted"
						? "cancelled"
						: (nativeErrorCategory(error?.codexErrorInfo) ?? this.#providerErrorCategory ?? "provider_failed"),
				);
			} else this.#resolveCompleted();
		} else if (message.method === "thread/tokenUsage/updated" || message.method === "error") {
			this.#observeDiagnostic(message.method, message.params);
		} else if (message.method === "qorpera/messageComposition") {
			this.#observeComposition(message.params);
		} else if (message.method === "item/agentMessage/delta") {
			const params = object(message.params);
			if (
				this.#turnId &&
				!this.#finished &&
				params.threadId === this.#threadId &&
				params.turnId === this.#turnId &&
				typeof params.delta === "string"
			)
				this.#boundary?.runLog?.agentText(params.delta);
		} else if (message.method.startsWith("item/")) {
			const params = message.params;
			if (params && typeof params === "object" && !Array.isArray(params) && !this.#finished) {
				if ((params as Record<string, unknown>).threadId === this.#threadId)
					this.#noteWebSearch(message.method, (params as Record<string, unknown>).item);
				this.home?.noteItem(message.method, params as Record<string, unknown>);
			}
		}
		// Assistant text, reasoning, diffs, tool events and diagnostics are never delivered or returned.
	}
}

async function stopProcessGroup(child: ChildProcessWithoutNullStreams): Promise<void> {
	if (!child.pid) return;
	const processGroup = -child.pid;
	try {
		process.kill(processGroup, "SIGTERM");
	} catch {
		return;
	}
	await new Promise<void>((resolve) => setTimeout(resolve, 100));
	try {
		process.kill(processGroup, "SIGKILL");
	} catch {
		/* Already stopped. */
	}
}

interface CloudCodexProcessInputs {
	command: readonly [string, ...string[]];
	binarySha256: string;
	effort: CloudRuntimeReasoningEffort;
	serviceTier: CloudRuntimeServiceTier;
	identityRoot?: string;
	isolation?: NativeIsolationConfiguration;
	home?: CloudCodexHome;
	homeEnabled?: boolean;
	chatGptPlanAuth?: CloudChatGptPlanAuth;
}

interface CloudCodexRunBinding {
	boundary?: CloudNativeToolBoundary;
	home?: CloudCodexHome;
	recordContextView?: (
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	) => Promise<void>;
	recordChecksAuthority?: boolean;
	composeContext?: CloudCodexContextComposer;
}

export type CloudCodexContextComposer = (
	request: CloudNativeContextRequest,
	signal: AbortSignal,
) => CloudNativeContextComposition | Promise<CloudNativeContextComposition>;

export interface CloudCodexOpening {
	prompt: string;
	runtimeInstructions?: string;
	composeContext?: CloudCodexContextComposer;
	resultRulesInside?: boolean;
}

interface CloudCodexProcess {
	readonly key: string;
	readonly identityRoot?: string;
	readonly workspace: string;
	readonly hostWorkspace: string;
	readonly codexHome: string;
	readonly rpc: CodexBoundaryRpc;
	readonly userAgent: string;
	readonly binding: CloudCodexRunBinding;
	readonly fenceFailed: boolean;
	readonly healthy: boolean;
	close(): Promise<void>;
}

function isHomeProcess(inputs: CloudCodexProcessInputs): boolean {
	return inputs.home !== undefined || inputs.homeEnabled === true;
}

function cloudCodexProcessKey(inputs: CloudCodexProcessInputs): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				inputs.command,
				inputs.binarySha256,
				cloudCodexBoundaryConfig(inputs.effort, inputs.serviceTier, undefined, isHomeProcess(inputs)),
				inputs.identityRoot ?? null,
				inputs.isolation ?? null,
				inputs.chatGptPlanAuth ?? "command",
				isHomeProcess(inputs),
			]),
		)
		.digest("hex");
}

async function startCloudCodexProcess(
	inputs: CloudCodexProcessInputs,
	progress: { stage: NativeRuntimeFailureStage },
	signal: AbortSignal,
): Promise<CloudCodexProcess> {
	signal.throwIfAborted();
	const lifetime = new AbortController();
	const allocation = await mkdtemp(join(tmpdir(), "qorpera-codex-boundary-"));
	const root = join(allocation, "runtime");
	const binding: CloudCodexRunBinding = { ...(inputs.home ? { home: inputs.home } : {}) };
	const state = { fenceFailed: false, homeFailed: false, closed: false };
	const homeEnabled = isHomeProcess(inputs);
	let child: ChildProcessWithoutNullStreams | undefined;
	let isolated: Awaited<ReturnType<typeof launchIsolatedNativeProcess>> | undefined;
	let rpc: CodexBoundaryRpc | undefined;
	let fence: Awaited<ReturnType<typeof startCloudNativeResultFence>> | undefined;
	let homeServer: Server | undefined;
	let hostHomeSocket: string | undefined;
	let environmentsFile: string | undefined;
	const close = async (): Promise<void> => {
		if (state.closed) return;
		state.closed = true;
		lifetime.abort();
		rpc?.close();
		binding.boundary?.close();
		binding.home = undefined;
		if (homeServer) await new Promise<void>((resolve) => homeServer!.close(() => resolve()));
		if (hostHomeSocket) await rm(hostHomeSocket, { force: true }).catch(() => undefined);
		await fence?.close();
		if (isolated) await isolated.close();
		else if (child) await stopProcessGroup(child);
		if (environmentsFile) await rm(environmentsFile, { force: true }).catch(() => undefined);
		await rm(allocation, { recursive: true, force: true });
	};
	const stop = (): void => {
		rpc?.fail("Native boundary execution stopped");
		lifetime.abort(signal.reason);
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		progress.stage = "codex-artifact";
		await mkdir(root, { mode: 0o700 });
		const [executable, ...prefix] = inputs.command;
		const command = await realpath(executable);
		const artifact = await lstat(command);
		if (!artifact.isFile() || artifact.size > 512 * 1024 * 1024 || (artifact.mode & 0o022) !== 0)
			throw new Error("Invalid native boundary artifact");
		const digest = await cachedArtifactDigest(command, signal);
		signal.throwIfAborted();
		if (digest !== inputs.binarySha256) throw new Error("Native boundary artifact mismatch");
		progress.stage = "codex-identity";
		if (inputs.identityRoot && !isAbsolute(inputs.identityRoot)) throw new Error("Invalid native identity directory");
		const codexHome = join(inputs.identityRoot ?? root, "codex");
		await mkdir(codexHome, { recursive: true, mode: 0o700 });
		if (!(await lstat(codexHome)).isDirectory()) throw new Error("Invalid native identity directory");
		for (const entry of await readdir(codexHome, { withFileTypes: true })) {
			if (entry.name !== "auth.json" || !entry.isFile())
				throw new Error("Native boundary requires an auth-only identity");
		}
		const planDirectory = await chatGptPlanDirectory(inputs.identityRoot);
		if (planDirectory && (await readdir(codexHome)).length !== 0)
			throw new Error("Native boundary requires one login per identity");
		const planToken =
			planDirectory && inputs.chatGptPlanAuth === "environment"
				? (await readFile(join(planDirectory, CHATGPT_PLAN_TOKEN_FILE), "utf8")).trim()
				: undefined;
		const plan: CloudCodexChatGptPlan | undefined = planDirectory
			? planToken === undefined
				? { tokenPath: join(planDirectory, CHATGPT_PLAN_TOKEN_FILE) }
				: { environment: true }
			: undefined;
		const planAccess: NativeChatGptPlanAccess | undefined = planDirectory
			? planToken === undefined
				? { directory: planDirectory }
				: { accessToken: planToken }
			: undefined;
		if (planToken !== undefined && !/^[\x21-\x7e]{1,16384}$/.test(planToken))
			throw new Error("Invalid ChatGPT plan access token");
		const hostWorkspace = join(root, "workspace");
		const home = join(root, "home");
		await Promise.all(
			[hostWorkspace, home, join(root, "config"), join(root, "data"), join(root, "cache")].map((path) =>
				mkdir(path, { mode: 0o700 }),
			),
		);
		signal.throwIfAborted();
		// WHY: Pre-bind the home Unix socket at a fixed virtual mount so home-mode Codex spares can warm before a run attaches its CloudCodexHome, failing closed on any early connection.
		if (homeEnabled) {
			progress.stage = "codex-home";
			hostHomeSocket = join(root, CLOUD_HOME_SOCKET_NAME);
			const server = createServer((client) => {
				const activeHome = binding.home;
				if (!activeHome || state.closed) {
					client.destroy();
					state.homeFailed = true;
					rpc?.fail("Native home boundary unavailable", "authority_unavailable");
					return;
				}
				activeHome.serve(client);
			});
			server.on("error", () => undefined);
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(hostHomeSocket!, () => {
					server.removeListener("error", reject);
					resolve();
				});
			});
			await chmod(hostHomeSocket, 0o600);
			homeServer = server;
			const socketTarget = inputs.isolation ? NATIVE_ISOLATION_HOME_SOCKET : hostHomeSocket;
			environmentsFile = join(codexHome, "environments.toml");
			const nodeBinary = inputs.isolation ? "/usr/bin/node" : process.execPath;
			await writeFile(environmentsFile, cloudHomeEnvironmentsToml(nodeBinary, socketTarget), {
				mode: 0o400,
				flag: "wx",
			});
		}
		progress.stage = "codex-result-fence";
		fence = await startCloudNativeResultFence({
			root,
			boundary: {
				close: () => binding.boundary?.close(),
				fenceNativeResults: (outputs, fence) =>
					binding.boundary
						? binding.boundary.fenceNativeResults(outputs, fence)
						: Promise.reject(new Error("Native result boundary is not bound")),
			},
			recordChecksAuthority: () => binding.recordContextView !== undefined && binding.recordChecksAuthority === true,
			assertSession: (request) => {
				if (!rpc?.bound) throw new Error("Native result boundary not initialized");
				rpc.assertModelRequest(request);
			},
			releaseReviewOutputs: (request) => rpc?.releaseSideOutputs(request),
			fenceSubagentOutputs: (request) => rpc?.fenceSubagentOutputs(request),
			context: {
				assertRequest: (request) => {
					if (!rpc?.bound) throw new Error("Native result boundary not initialized");
					rpc.assertContextRequest(request);
				},
				compose: (request, composeSignal) =>
					rpc?.isSideRequest(request) ? undefined : binding.composeContext?.(request, composeSignal),
			},
			recordContextView: async (request, outputs, contextSignal) => {
				await binding.recordContextView?.(request, outputs, contextSignal);
				rpc?.contextRecorded(request);
			},
			onFailure: () => {
				state.fenceFailed = true;
				rpc?.fail("Native result boundary unavailable", "authority_unavailable");
			},
			signal: lifetime.signal,
		});
		const commandArgs = [
			...prefix,
			"app-server",
			"--strict-config",
			"--listen",
			"stdio://",
			...cloudCodexBoundaryConfig(inputs.effort, inputs.serviceTier, plan, homeEnabled).flatMap((config) => [
				"-c",
				config,
			]),
		];
		progress.stage = "codex-process-start";
		if (inputs.isolation) {
			isolated = await launchIsolatedNativeProcess({
				configuration: inputs.isolation,
				command,
				args: commandArgs,
				scratchRoot: root,
				codexHome,
				fenceSocket: fence.path,
				workspaceMount: NATIVE_ISOLATION_WORKSPACE,
				...(hostHomeSocket ? { homeSocket: hostHomeSocket, homeSocketMount: NATIVE_ISOLATION_HOME_SOCKET } : {}),
				...(planAccess ? { chatGptPlan: planAccess } : {}),
				signal: lifetime.signal,
			});
			child = isolated.child;
		} else
			child = spawn(command, commandArgs, {
				cwd: hostWorkspace,
				env: {
					HOME: home,
					CODEX_HOME: codexHome,
					XDG_CONFIG_HOME: join(root, "config"),
					XDG_DATA_HOME: join(root, "data"),
					XDG_CACHE_HOME: join(root, "cache"),
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					NO_COLOR: "1",
					QORPERA_NATIVE_RESULT_FENCE_SOCKET: fence.path,
					...(planToken === undefined ? {} : { [CHATGPT_PLAN_TOKEN_ENVIRONMENT]: planToken }),
				},
				stdio: ["pipe", "pipe", "pipe"],
				detached: true,
			});
		const workspace = isolated?.workspace ?? hostWorkspace;
		rpc = new CodexBoundaryRpc(child, undefined, undefined, isolated?.allowRealtime, isolated?.allowLongWaits);
		rpc.chatGptPlan = plan !== undefined;
		rpc.home = inputs.home;
		const handshake = rpc;
		if (state.fenceFailed) handshake.fail("Native result boundary unavailable", "authority_unavailable");
		if (signal.aborted) stop();
		progress.stage = "codex-initialize";
		const initialized = object(
			await handshake.request(
				"initialize",
				{ clientInfo: { name: CLIENT_NAME, version: "1" }, capabilities: { experimentalApi: true } },
				"handshake",
			),
		);
		if (
			typeof initialized.userAgent !== "string" ||
			!initialized.userAgent.startsWith(`${CLIENT_NAME}/${CLOUD_CODEX_BOUNDARY_VERSION} `) ||
			!initialized.userAgent.split(" ").includes(CLOUD_NATIVE_RESULT_FENCE_SCHEMA)
		)
			throw new Error("Unsupported Codex boundary version or missing native result fence");
		if (!initialized.userAgent.endsWith(` ${CLOUD_NATIVE_RESULT_FENCE_SCHEMA} ${DIRECT_TOOLS_CAPABILITY}`))
			throw new Error("Native boundary requires governed direct tools");
		if (!initialized.userAgent.split(" ").includes(MESSAGE_COMPOSITION_CAPABILITY))
			throw new Error("Native boundary requires message composition support");
		if (!initialized.userAgent.split(" ").includes(CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA))
			throw new Error("Native boundary requires context composition support");
		if (!initialized.userAgent.split(" ").includes(CLOUD_NATIVE_PROMPT_CACHE_KEY_CAPABILITY))
			throw new Error("Native boundary requires prompt cache key support");
		const userAgent = initialized.userAgent;
		handshake.initialized();
		progress.stage = "codex-configuration";
		const configuration = await handshake.request(
			"config/read",
			{ includeLayers: false, cwd: workspace },
			"handshake",
		);
		verifyConfiguration(configuration, inputs.effort, inputs.serviceTier, plan, homeEnabled);
		handshake.webSearch = plan === undefined && standaloneWebSearch(configuration);
		progress.stage = "codex-skills";
		const skills = object(
			await handshake.request("skills/list", { cwds: [workspace], forceReload: true }, "handshake"),
		);
		if (!Array.isArray(skills.data) || skills.data.length !== 1)
			throw new Error("Native skill catalog could not be verified");
		const catalog = object(skills.data[0]);
		if (
			!Array.isArray(catalog.skills) ||
			catalog.skills.length !== 0 ||
			!Array.isArray(catalog.errors) ||
			catalog.errors.length !== 0
		)
			throw new Error("Native boundary requires an empty provider skill catalog");
		signal.throwIfAborted();
		const launched = child;
		return {
			key: cloudCodexProcessKey(inputs),
			...(inputs.identityRoot ? { identityRoot: inputs.identityRoot } : {}),
			workspace,
			hostWorkspace,
			codexHome,
			rpc: handshake,
			userAgent,
			binding,
			get fenceFailed() {
				return state.fenceFailed;
			},
			get healthy() {
				return (
					!state.closed &&
					!state.fenceFailed &&
					!state.homeFailed &&
					!lifetime.signal.aborted &&
					handshake.usable &&
					launched.exitCode === null &&
					launched.signalCode === null
				);
			},
			close,
		};
	} catch (error) {
		const category = signal.aborted
			? cloudRuntimeErrorCategory(error, signal)
			: rpc && rpc.failureCategory !== "unknown"
				? rpc.failureCategory
				: cloudRuntimeErrorCategory(error);
		const usageSignal = rpc?.usageSignal ?? null;
		await close().catch(() => undefined);
		throw tagNativeRuntimeFailure(
			signal.aborted ? new Error("Native boundary execution stopped") : error,
			progress.stage,
			category,
			usageSignal,
		);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

const spares = new Map<
	string,
	{
		identityRoot?: string;
		process: Promise<CloudCodexProcess | undefined>;
		ready?: CloudCodexProcess;
		starting: AbortController;
		timer?: ReturnType<typeof setTimeout>;
	}
>();

const MAX_SPARE_WINDOW_MS = 5 * 60_000;

function discardSpare(key: string): void {
	const spare = spares.get(key);
	if (!spare) return;
	spares.delete(key);
	clearTimeout(spare.timer);
	spare.starting.abort();
	void spare.process.then((started) => started?.close()).catch(() => undefined);
}

export function prepareCloudCodexSpare(
	inputs: {
		command: readonly [string, ...string[]];
		binarySha256: string;
		reasoningEffort?: CloudRuntimeReasoningEffort;
		serviceTier?: CloudRuntimeServiceTier;
		identityRoot?: string;
		isolation?: NativeIsolationConfiguration;
		home?: boolean;
		chatGptPlanAuth?: CloudChatGptPlanAuth;
	},
	idleMs: number,
): void {
	if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > MAX_SPARE_WINDOW_MS)
		throw new Error("Invalid spare window");
	const serviceTier = inputs.serviceTier ?? "standard";
	if (!isCloudRuntimeServiceTier(serviceTier)) throw new Error("Invalid spare service tier");
	const processInputs: CloudCodexProcessInputs = {
		command: inputs.command,
		binarySha256: inputs.binarySha256,
		effort: inputs.reasoningEffort ?? CLOUD_RUNTIME_MODEL_POLICY.effort,
		serviceTier,
		...(inputs.identityRoot ? { identityRoot: inputs.identityRoot } : {}),
		...(inputs.isolation ? { isolation: inputs.isolation } : {}),
		...(inputs.home ? { homeEnabled: true } : {}),
		...(inputs.chatGptPlanAuth ? { chatGptPlanAuth: inputs.chatGptPlanAuth } : {}),
	};
	if (
		inputs.chatGptPlanAuth === "environment" &&
		inputs.identityRoot &&
		existsSync(join(inputs.identityRoot, CHATGPT_PLAN_DIRECTORY))
	)
		return;
	const key = cloudCodexProcessKey(processInputs);
	const previousDisposal =
		inputs.identityRoot !== undefined ? disposeCloudCodexSpares(inputs.identityRoot) : Promise.resolve(0);
	if (inputs.identityRoot === undefined) discardSpare(key);
	const starting = new AbortController();
	const process = previousDisposal
		.then(async () => {
			if (starting.signal.aborted) return undefined;
			if (inputs.identityRoot) await pruneCodexHome(join(inputs.identityRoot, "codex"));
			return await startCloudCodexProcess(processInputs, { stage: "codex-artifact" }, starting.signal);
		})
		.catch(() => undefined);
	const spare: NonNullable<ReturnType<typeof spares.get>> = {
		...(inputs.identityRoot ? { identityRoot: inputs.identityRoot } : {}),
		process,
		starting,
	};
	spares.set(key, spare);
	void process.then((started) => {
		if (spares.get(key) !== spare) return;
		if (!started) {
			spares.delete(key);
			return;
		}
		spare.ready = started;
		spare.timer = setTimeout(() => {
			if (spares.get(key) === spare) discardSpare(key);
		}, idleMs);
		spare.timer.unref?.();
	});
}

async function takeCloudCodexSpare(key: string): Promise<CloudCodexProcess | undefined> {
	const spare = spares.get(key);
	const started = spare?.ready;
	if (!spare || !started) return undefined;
	spares.delete(key);
	clearTimeout(spare.timer);
	if (started.key === key && started.healthy) return started;
	await started.close().catch(() => undefined);
	return undefined;
}

export async function disposeCloudCodexSpares(identityRoot?: string): Promise<number> {
	const stopping: Promise<unknown>[] = [];
	for (const [key, spare] of spares) {
		if (identityRoot !== undefined && spare.identityRoot !== identityRoot) continue;
		spares.delete(key);
		clearTimeout(spare.timer);
		spare.starting.abort();
		stopping.push(spare.process.then((started) => started?.close()).catch(() => undefined));
	}
	await Promise.all(stopping);
	return stopping.length;
}

async function pruneCodexHome(codexHome: string): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await readdir(codexHome, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const entry of entries)
		if (entry.name !== "auth.json" || !entry.isFile())
			await rm(join(codexHome, entry.name), { recursive: true, force: true });
}

export type CloudCodexLightAsk = (instructions: string, text: string, signal: AbortSignal) => Promise<string>;

export interface CloudCodexToolSessionResult {
	providerSessionId: string;
	toolCalls: number;
	codexVersion: string;
	fencedRequests: number;
	ttftMs?: number;
	usageSignal?: NativeRuntimeUsageSignal;
}

export async function runCloudCodexToolSession(options: {
	command: readonly [string, ...string[]];
	binarySha256: string;
	boundary: CloudNativeToolBoundary;
	model: string;
	reasoningEffort?: CloudRuntimeReasoningEffort;
	serviceTier?: CloudRuntimeServiceTier;
	prompt?: string;
	runtimeInstructions?: string;
	identityRoot?: string;
	isolation?: NativeIsolationConfiguration;
	home?: CloudCodexHome;
	chatGptPlanAuth?: CloudChatGptPlanAuth;
	reusedIdentityRoot?: boolean;
	beforeModelStart?: (signal: AbortSignal) => Promise<void>;
	opening?: (signal: AbortSignal) => Promise<CloudCodexOpening>;
	reviewer?: CloudActionReviewChannel;
	subagents?: CloudCodexSubagentChannel;
	compactor?: MemoryCompactChannel;
	voice?: CloudVoiceChannel;
	pictures?: CloudPictureChannel;
	closing?: (signal: AbortSignal) => Promise<void>;
	turnCorrection?: (signal: AbortSignal) => Promise<string | undefined>;
	light?: (ask: CloudCodexLightAsk, signal: AbortSignal) => Promise<void>;
	observability?: CloudRuntimeObservability;
	recordContextView?: (
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	) => Promise<void>;
	recordChecksAuthority?: boolean;
	composeContext?: CloudCodexContextComposer;
	signal: AbortSignal;
	timeoutMs?: number;
	idleTimeoutMs?: number;
}): Promise<CloudCodexToolSessionResult> {
	const timeoutMs = options.timeoutMs;
	const idleTimeoutMs = options.idleTimeoutMs;
	const effort = options.reasoningEffort ?? CLOUD_RUNTIME_MODEL_POLICY.effort;
	const serviceTier = options.serviceTier ?? "standard";
	const sized = (input: CloudCodexOpening): boolean =>
		Buffer.byteLength(input.prompt) <= MAX_PROMPT_BYTES &&
		Buffer.byteLength(input.runtimeInstructions ?? "") <= MAX_RUNTIME_INSTRUCTIONS_BYTES;
	const oneInput = options.light
		? [options.prompt, options.runtimeInstructions, options.composeContext, options.opening].every(
				(value) => value === undefined,
			)
		: options.opening
			? [options.prompt, options.runtimeInstructions, options.composeContext].every((value) => value === undefined)
			: options.prompt !== undefined && sized({ ...options, prompt: options.prompt });
	if (
		process.platform === "win32" ||
		(timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) ||
		(idleTimeoutMs !== undefined && (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1))
	)
		throw new Error("Unsupported native boundary execution");
	if (
		!options.model.trim() ||
		options.model.length > 160 ||
		/[\0\r\n]/.test(options.model) ||
		!/^[0-9a-f]{64}$/.test(options.binarySha256) ||
		!isAbsolute(options.command[0]) ||
		!oneInput ||
		!isCloudRuntimeReasoningEffort(effort) ||
		!isCloudRuntimeServiceTier(serviceTier)
	)
		throw new Error("Invalid native boundary input");
	options.signal.throwIfAborted();
	return await withAbortScopes(
		[options.signal],
		async (signal) => {
			const inputs: CloudCodexProcessInputs = {
				command: options.command,
				binarySha256: options.binarySha256,
				effort,
				serviceTier,
				...(options.identityRoot ? { identityRoot: options.identityRoot } : {}),
				...(options.isolation ? { isolation: options.isolation } : {}),
				...(options.home ? { home: options.home } : {}),
				...(options.chatGptPlanAuth ? { chatGptPlanAuth: options.chatGptPlanAuth } : {}),
			};
			const progress: { stage: NativeRuntimeFailureStage } = { stage: "codex-artifact" };
			let started: CloudCodexProcess;
			try {
				const spare = await takeCloudCodexSpare(cloudCodexProcessKey(inputs));
				if (spare) started = spare;
				else {
					if (options.identityRoot) {
						const disposed = await disposeCloudCodexSpares(options.identityRoot);
						if (disposed > 0 || options.reusedIdentityRoot)
							await pruneCodexHome(join(options.identityRoot, "codex"));
					}
					started = await startCloudCodexProcess(inputs, progress, signal);
				}
			} catch (error) {
				options.boundary.close();
				throw error;
			}
			const rpc = started.rpc;
			let idleWatch: ReturnType<typeof setInterval> | undefined;
			let stage: NativeRuntimeFailureStage = "codex-initialize";
			const abort = (): void => {
				rpc.fail("Native boundary execution stopped");
			};
			try {
				rpc.bind(options.boundary, options.observability);
				started.binding.boundary = options.boundary;
				if (options.home) {
					started.binding.home = options.home;
					rpc.home = options.home;
				}
				if (options.recordContextView) {
					started.binding.recordContextView = options.recordContextView;
					started.binding.recordChecksAuthority = options.recordChecksAuthority === true;
				}
				if (
					options.boundary.captureImagesEnabled &&
					!started.userAgent.split(" ").includes(CLOUD_NATIVE_CAPTURE_IMAGES_CAPABILITY)
				)
					throw new Error("Native boundary requires capture image support");
				const compaction = { model: COMPACT_MODEL, effort: COMPACT_EFFORT, cwd: started.workspace };
				options.compactor?.attach((system, compactSignal) =>
					rpc.compact({ ...compaction, instructions: system }, compactSignal),
				);
				if (idleTimeoutMs !== undefined) {
					idleWatch = setInterval(
						() => {
							if (Date.now() - rpc.lastActivityAt > idleTimeoutMs) rpc.fail("Native boundary execution stalled");
						},
						Math.min(idleTimeoutMs, 15_000),
					);
					idleWatch.unref();
				}
				if (started.fenceFailed) rpc.fail("Native result boundary unavailable", "authority_unavailable");
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
				const attachPictures = (): void => {
					if (rpc.chatGptPlan || !options.pictures) return;
					if (options.pictures.timeoutMs !== undefined) rpc.pictureMs = options.pictures.timeoutMs;
					options.pictures.attach((input, pictureSignal) =>
						rpc.picture(
							{ ...input, cwd: started.workspace, model: options.model, codexHome: started.codexHome },
							pictureSignal,
						),
					);
				};
				stage = "execution-admission";
				await options.beforeModelStart?.(signal);
				signal.throwIfAborted();
				if (options.light) {
					stage = "codex-turn-completion";
					attachPictures();
					let asked: string | undefined;
					await options.light(async (instructions, text, askSignal) => {
						if (
							!instructions.trim() ||
							!text.trim() ||
							Buffer.byteLength(instructions) > MAX_RUNTIME_INSTRUCTIONS_BYTES ||
							Buffer.byteLength(text) > MAX_PROMPT_BYTES
						)
							throw new Error("Invalid native boundary input");
						const thread = await rpc.compact({ ...compaction, instructions }, askSignal);
						asked = thread.threadId;
						try {
							return (await thread.send(text, askSignal)).text;
						} finally {
							thread.close?.();
						}
					}, signal);
					signal.throwIfAborted();
					rpc.finishObservations(true, signal);
					return {
						providerSessionId: asked ?? `light:${randomUUID()}`,
						toolCalls: rpc.toolCalls,
						codexVersion: CLOUD_CODEX_BOUNDARY_VERSION,
						fencedRequests: rpc.fencedRequests,
					};
				}
				const opening: CloudCodexOpening = options.opening
					? await options.opening(signal)
					: {
							prompt: options.prompt ?? "",
							runtimeInstructions: options.runtimeInstructions,
							composeContext: options.composeContext,
						};
				signal.throwIfAborted();
				if (!sized(opening)) throw new Error("Invalid native boundary input");
				if (opening.composeContext) started.binding.composeContext = opening.composeContext;
				const home = options.home !== undefined;
				stage = "codex-identity";
				const nativeInstructions = redactCloudWebhookSecrets(
					[opening.resultRulesInside ? undefined : CLOUD_TOOL_RESULT_INSTRUCTIONS, opening.runtimeInstructions]
						.filter(Boolean)
						.join("\n"),
				);
				await writeFile(join(started.hostWorkspace, "AGENTS.md"), nativeInstructions, { mode: 0o400, flag: "wx" });
				stage = "codex-thread-start";
				await rpc.startThread();
				const thread = object(
					await rpc.request(
						"thread/start",
						{
							...(options.model === "provider-default" ? {} : { model: options.model }),
							cwd: started.workspace,
							runtimeWorkspaceRoots: [],
							environments: home ? [{ environmentId: CLOUD_HOME_ENVIRONMENT_ID, cwd: CLOUD_HOME_CWD }] : [],
							ephemeral: true,
							approvalPolicy: "never",
							approvalsReviewer: "user",
							sandbox: home ? "danger-full-access" : "read-only",
							developerInstructions: nativeInstructions,
							dynamicTools: [options.boundary.specification],
							...(rpc.webSearch ? { config: CLOUD_CODEX_AGENT_THREAD_CONFIG } : {}),
						},
						"agent-thread",
					),
				);
				const threadId = identifier(object(thread.thread).id);
				rpc.bindThread(threadId);
				if (options.subagents) {
					if (!options.recordContextView) throw new Error("Missing subagent context recorder");
					options.subagents.execute = (input) =>
						rpc.subagent({ ...input, cwd: started.workspace, model: options.model, effort });
				}
				const reviewing = rpc;
				options.reviewer?.attach({
					review: (input, reviewSignal) => reviewing.review({ ...input, cwd: started.workspace }, reviewSignal),
				});
				if (!rpc.chatGptPlan && options.voice) {
					if (options.voice.stopMs !== undefined) rpc.voiceStopMs = options.voice.stopMs;
					options.voice.attach(
						(input, voiceSignal) => rpc.voice({ ...input, cwd: started.workspace }, voiceSignal),
						(usageSignal) => rpc.voiceUsage(usageSignal),
					);
				}
				attachPictures();
				const startTurn = async (text: string): Promise<void> => {
					const turnStarted = object(
						await rpc.request(
							"turn/start",
							{
								threadId,
								input: [{ type: "text", text, text_elements: [] }],
								effort,
								environments: home ? [{ environmentId: CLOUD_HOME_ENVIRONMENT_ID, cwd: CLOUD_HOME_CWD }] : [],
								runtimeWorkspaceRoots: [],
								sandboxPolicy: home ? { type: "dangerFullAccess" } : { type: "readOnly", networkAccess: false },
							},
							"agent-turn",
						),
					);
					rpc.confirmTurn(object(turnStarted.turn).id);
				};
				stage = "codex-turn-start";
				rpc.startTurn();
				rpc.observeTurnStart(Buffer.byteLength(opening.prompt));
				await startTurn(opening.prompt);
				stage = "codex-turn-completion";
				await rpc.completed;
				rpc.assertCompleted();
				signal.throwIfAborted();
				const correction = await options.turnCorrection?.(signal);
				signal.throwIfAborted();
				if (correction !== undefined) {
					if (!correction.trim() || Buffer.byteLength(correction) > MAX_TURN_CORRECTION_BYTES)
						throw new Error("Invalid native boundary input");
					stage = "codex-turn-start";
					rpc.beginNextTurn(Buffer.byteLength(correction));
					await startTurn(correction);
					stage = "codex-turn-completion";
					await rpc.completed;
					rpc.assertCompleted();
					signal.throwIfAborted();
				}
				rpc.finishObservations(true, signal);
				try {
					await options.closing?.(signal);
				} catch {
					// The verified turn stands: what closing left unbuilt stays missing (§5.4).
				}
				const afterAnswer = rpc.afterAnswerUsageSignal;
				return {
					providerSessionId: threadId,
					toolCalls: rpc.toolCalls,
					codexVersion: CLOUD_CODEX_BOUNDARY_VERSION,
					fencedRequests: rpc.fencedRequests,
					...(afterAnswer ? { usageSignal: afterAnswer } : {}),
				};
			} catch (error) {
				rpc.finishObservations(false, signal);
				if (signal.aborted)
					throw tagNativeRuntimeFailure(
						new Error("Native boundary execution stopped"),
						stage,
						cloudRuntimeErrorCategory(error, signal),
						rpc.afterAnswerUsageSignal,
					);
				throw tagNativeRuntimeFailure(
					error,
					stage,
					rpc.failureCategory !== "unknown" ? rpc.failureCategory : cloudRuntimeErrorCategory(error),
					rpc.usageSignal ?? null,
					rpc.codexError,
				);
			} finally {
				if (options.subagents) options.subagents.execute = undefined;
				options.reviewer?.attach(undefined);
				options.compactor?.attach(undefined);
				options.voice?.attach(undefined);
				options.pictures?.attach(undefined);
				if (idleWatch !== undefined) clearInterval(idleWatch);
				signal.removeEventListener("abort", abort);
				started.binding.home = undefined;
				rpc.home = undefined;
				options.boundary.close();
				await started.close();
			}
		},
		timeoutMs,
	);
}
