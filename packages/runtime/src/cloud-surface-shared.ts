import {
	CLOUD_CODING_COMMAND_PAGE_BYTES,
	type CloudCodingCommandReceipt,
	isSurfaceOptionGroupKey,
	isUuid,
	type JsonValue,
	parseCloudCodingCommandRead,
	parseCloudCodingCommandReceipt,
	SURFACE_MAX_CHANGE_SUMMARY_CHARS,
	SURFACE_MAX_CHANGE_TITLE_CHARS,
	SURFACE_MAX_OPTION_GROUP_TITLE_CHARS,
} from "@qorpera/contracts";
import { cloudControlPause } from "./cloud-control-errors.ts";
import { cloudToolRequest } from "./cloud-native-tool-authority.ts";
import { CloudToolArgumentRefusal, type CloudToolContext, CloudToolRefusal } from "./cloud-native-tool-boundary.ts";
import type { StudioChatGptVoiceMachine } from "./cloud-studio-voice-recorder.ts";

const CANCEL_ON_ABORT_MS = 5_000;
const DISALLOWED_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface SurfaceChangeMetaArgs {
	readonly title?: string;
	readonly summary?: string;
	readonly changeId?: string;
	readonly createNew: boolean;
	readonly optionGroup?: string;
	readonly optionGroupTitle?: string;
}

export interface SurfaceChangeMetaLookup {
	getChangeMeta(changeId: string): { readonly title: string; readonly summary: string } | undefined;
}

export function sanitizeRefusalDetail(text: string, maxChars = 600): string {
	const cleaned = text
		.replace(/[^\u0020-\u007e\u00c0-\u00ff]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function applyStudioJsonMerge(base: unknown, patch: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const target: Record<string, unknown> =
		base && typeof base === "object" && !Array.isArray(base) ? { ...(base as Record<string, unknown>) } : {};
	for (const [key, value] of Object.entries(patch)) {
		if (DISALLOWED_MERGE_KEYS.has(key)) continue;
		const prior = target[key];
		if (value === null) {
			delete target[key];
		} else if (
			typeof value === "object" &&
			!Array.isArray(value) &&
			prior &&
			typeof prior === "object" &&
			!Array.isArray(prior)
		) {
			target[key] = applyStudioJsonMerge(prior, value as Record<string, unknown>);
		} else {
			target[key] = structuredClone(value);
		}
	}
	return target;
}

export function parseSurfaceChangeMetaArgs(rec: Record<string, unknown>): SurfaceChangeMetaArgs {
	const title =
		rec.title === undefined
			? undefined
			: typeof rec.title === "string" &&
					rec.title.trim().length > 0 &&
					rec.title.trim().length <= SURFACE_MAX_CHANGE_TITLE_CHARS
				? rec.title.trim()
				: null;
	if (title === null) {
		throw new CloudToolArgumentRefusal(`title must be 1..${SURFACE_MAX_CHANGE_TITLE_CHARS} characters`);
	}
	const summary =
		rec.summary === undefined
			? undefined
			: typeof rec.summary === "string" &&
					rec.summary.trim().length > 0 &&
					rec.summary.trim().length <= SURFACE_MAX_CHANGE_SUMMARY_CHARS
				? rec.summary.trim()
				: null;
	if (summary === null) {
		throw new CloudToolArgumentRefusal(`summary must be 1..${SURFACE_MAX_CHANGE_SUMMARY_CHARS} characters`);
	}
	const changeId =
		rec.changeId === undefined
			? undefined
			: typeof rec.changeId === "string" && isUuid(rec.changeId.trim())
				? rec.changeId.trim().toLowerCase()
				: null;
	if (changeId === null) {
		throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
	}
	const createNew = rec.createNew === undefined ? false : typeof rec.createNew === "boolean" ? rec.createNew : null;
	if (createNew === null) {
		throw new CloudToolArgumentRefusal("createNew must be a boolean");
	}
	if (changeId && createNew) {
		throw new CloudToolArgumentRefusal(
			"Pass either changeId to update an existing change in place or createNew: true to add a separate new change, not both.",
		);
	}
	const optionGroup =
		rec.optionGroup === undefined
			? undefined
			: typeof rec.optionGroup === "string" && isSurfaceOptionGroupKey(rec.optionGroup.trim())
				? rec.optionGroup.trim()
				: null;
	if (optionGroup === null) {
		throw new CloudToolArgumentRefusal("optionGroup must be a lowercase slug");
	}
	const optionGroupTitle =
		rec.optionGroupTitle === undefined
			? undefined
			: typeof rec.optionGroupTitle === "string" &&
					rec.optionGroupTitle.trim().length > 0 &&
					rec.optionGroupTitle.trim().length <= SURFACE_MAX_OPTION_GROUP_TITLE_CHARS
				? rec.optionGroupTitle.trim()
				: null;
	if (optionGroupTitle === null) {
		throw new CloudToolArgumentRefusal(
			`optionGroupTitle must be 1..${SURFACE_MAX_OPTION_GROUP_TITLE_CHARS} characters`,
		);
	}
	if (optionGroupTitle && !optionGroup) {
		throw new CloudToolArgumentRefusal("optionGroupTitle requires optionGroup");
	}
	return {
		...(title !== undefined ? { title } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(changeId ? { changeId } : {}),
		createNew,
		...(optionGroup ? { optionGroup } : {}),
		...(optionGroupTitle ? { optionGroupTitle } : {}),
	};
}

export function resolveChangeTitleAndSummary(
	args: Pick<SurfaceChangeMetaArgs, "title" | "summary">,
	targetChangeId: string | null,
	patchTracker: SurfaceChangeMetaLookup | undefined,
	fallback: { readonly title: string; readonly summary: string },
): { readonly title: string; readonly summary: string } {
	const existing = targetChangeId ? patchTracker?.getChangeMeta(targetChangeId) : undefined;
	const existingTitle = existing?.title?.trim() || "";
	const existingSummary = existing?.summary?.trim() || "";
	return {
		title: (args.title ?? (existingTitle || fallback.title)).slice(0, SURFACE_MAX_CHANGE_TITLE_CHARS),
		summary: (args.summary ?? (existingSummary || fallback.summary)).slice(0, SURFACE_MAX_CHANGE_SUMMARY_CHARS),
	};
}

export async function runBoundedConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	signal: AbortSignal,
	worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	const limit = Math.max(1, Math.min(concurrency, items.length));
	let nextIndex = 0;
	let firstError: unknown;
	let hasError = false;
	const run = async (): Promise<void> => {
		while (!hasError && !signal.aborted) {
			const idx = nextIndex++;
			if (idx >= items.length) return;
			try {
				await worker(items[idx]!, idx);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
				return;
			}
		}
	};
	await Promise.all(Array.from({ length: limit }, () => run()));
	if (hasError) throw firstError;
	signal.throwIfAborted();
}

export interface StudioCodingCommandResult {
	readonly exitCode: number | null;
	readonly state: string;
	readonly output: string;
}

export async function runStudioCodingCommand(options: {
	readonly machine: StudioChatGptVoiceMachine;
	readonly key: string;
	readonly command: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly context: CloudToolContext;
	readonly pollMs: number;
	readonly timeoutRefusal: string;
	readonly tooLargeRefusal: string;
	readonly incompleteOutputRefusal: string;
	readonly skipOutputWhenFailed?: boolean;
}): Promise<StudioCodingCommandResult> {
	const {
		machine,
		key,
		command,
		timeoutMs,
		maxOutputBytes,
		context,
		pollMs,
		timeoutRefusal,
		tooLargeRefusal,
		incompleteOutputRefusal,
		skipOutputWhenFailed = false,
	} = options;
	const { scope, operations, gateway } = machine;
	const target = { schema: "qorpera.coding-command-target/v1", ...scope };

	const checkedReceipt = (value: unknown, commandId: string, inputSha256?: string): CloudCodingCommandReceipt => {
		const receipt = parseCloudCodingCommandReceipt(value);
		if (
			receipt.workerId !== scope.workerId ||
			receipt.commandId !== commandId ||
			(inputSha256 !== undefined && receipt.inputSha256 !== inputSha256)
		) {
			throw new Error("Coding command result differs");
		}
		return receipt;
	};

	const cancelOnAbort = async (commandId: string): Promise<void> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), CANCEL_ON_ABORT_MS);
		timer.unref?.();
		try {
			await gateway.cancel(scope, commandId, controller.signal);
		} catch {
			return;
		} finally {
			clearTimeout(timer);
		}
	};

	const childObservation = context.observation?.child("coding_run_command");
	let startedRunningId: string | null = null;
	let startContent: { kind: string; value?: unknown };
	try {
		startContent = await operations.execute({
			operation: {
				tool: "coding_run_command",
				toolVersion: "v1",
				logicalOperationKey: key,
				arguments: { operationKey: key, command, timeoutMs },
				target,
				requiresCompanyRevision: false,
			},
			authorize: (_operation, admitted, authSignal) => gateway.authorize(scope, admitted, authSignal),
			perform: async (_operation, effect) => {
				const started = checkedReceipt(
					await gateway.start(
						scope,
						{
							commandId: effect.receiptId,
							inputSha256: effect.inputSha256,
							command,
							timeoutMs,
						},
						effect.signal,
					),
					effect.receiptId,
					effect.inputSha256,
				);
				if (started.state === "running") startedRunningId = started.commandId;
				return { content: { kind: "json", value: started as unknown as JsonValue } };
			},
			signal: context.signal,
			...(childObservation ? { observation: childObservation } : {}),
		});
	} catch (error) {
		if (context.signal.aborted && startedRunningId !== null) await cancelOnAbort(startedRunningId);
		throw error;
	}
	if (startContent.kind !== "json") throw new Error("Coding command result differs");
	let current = parseCloudCodingCommandReceipt(startContent.value);

	const readReceipt = async (commandId: string, offset: number, limit: number): Promise<CloudCodingCommandReceipt> => {
		const parsed = parseCloudCodingCommandRead({ commandId, offset, limit });
		return checkedReceipt(
			await cloudToolRequest((requestSignal) => gateway.read(scope, parsed, requestSignal), context.signal),
			commandId,
		);
	};

	const deadline = Date.now() + timeoutMs + 5_000;
	let delay = pollMs;
	while (current.state === "running") {
		if (context.signal.aborted) {
			await cancelOnAbort(current.commandId);
			context.signal.throwIfAborted();
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			await cancelOnAbort(current.commandId);
			throw new CloudToolRefusal(timeoutRefusal);
		}
		try {
			await cloudControlPause(Math.min(delay, remaining), context.signal);
		} catch (error) {
			if (context.signal.aborted) await cancelOnAbort(current.commandId);
			throw error;
		}
		delay = Math.min(1000, Math.max(pollMs, Math.round(delay * 1.5)));
		current = await readReceipt(current.commandId, current.log.totalBytes, 4);
	}

	if (skipOutputWhenFailed && current.state !== "succeeded") {
		return { exitCode: current.exitCode, state: current.state, output: "" };
	}

	if (current.log.limitReached || current.log.gapBytes !== undefined || current.log.totalBytes > maxOutputBytes) {
		throw new CloudToolRefusal(tooLargeRefusal);
	}

	const chunks: string[] = [];
	let cursor = 0;
	let collectedBytes = 0;
	if (current.log.offset === 0 && current.output.length > 0) {
		chunks.push(current.output);
		collectedBytes = Buffer.byteLength(current.output, "utf8");
		cursor = current.log.nextOffset;
	}
	const total = current.log.totalBytes;
	while (cursor < total) {
		context.signal.throwIfAborted();
		const page = await readReceipt(
			current.commandId,
			cursor,
			Math.max(4, Math.min(CLOUD_CODING_COMMAND_PAGE_BYTES, total - cursor)),
		);
		if (
			page.log.limitReached ||
			page.log.gapBytes !== undefined ||
			page.log.totalBytes !== total ||
			page.log.offset !== cursor ||
			page.log.nextOffset <= cursor
		) {
			throw new CloudToolRefusal(incompleteOutputRefusal);
		}
		collectedBytes += Buffer.byteLength(page.output, "utf8");
		if (collectedBytes > maxOutputBytes) {
			throw new CloudToolRefusal(tooLargeRefusal);
		}
		chunks.push(page.output);
		cursor = page.log.nextOffset;
	}

	return { exitCode: current.exitCode, state: current.state, output: chunks.join("") };
}
