import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { parseCloudCompanyPath } from "@qorpera/cloud-client/company-path-schema";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	CloudCompanyFolderError,
	type CloudCompanyFolderRelease,
	type CloudCompanyFolderUnit,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText, type CloudCompanyPathResult } from "./cloud-company-path-gateway.ts";
import {
	CloudCompanyPathParentMissing,
	CloudCompanyPathToolRefusal,
	CloudCompanyPathVersionChanged,
} from "./cloud-company-path-refusal.ts";
import { folderWriterRefusal } from "./cloud-folder-writer-shared.ts";
import {
	type CloudNativeTool,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import { CloudRuntimeDiagnosticError, type CloudRuntimeObservationSpan } from "./cloud-runtime-observability.ts";

export interface CloudFolderNotebookGateway {
	readTrusted(
		pathValue: string,
		signal: AbortSignal,
	): Promise<
		| { path: string; version: string; kind: "file" | "directory"; text: string; fileSha256: string | null }
		| { path: string; version: string | null; kind: "absent"; text: ""; fileSha256: null }
	>;
	listTrusted(
		pathValue: string,
		signal: AbortSignal,
	): Promise<{ path: string; version: string; kind: "file" | "directory"; bytes: number | null }[]>;
	mutate(
		operation: "write" | "mkdir" | "delete",
		input: { path: string; operationKey: string; expectedVersion: string | null; text?: string },
		signal: AbortSignal,
		observation?: CloudRuntimeObservationSpan,
	): Promise<CloudCompanyPathResult>;
}

const MAX_TEXT_BYTES = 32 * 1024;
const MAX_LISTED = 10_000;
const MAX_RELEASED = 10_000;
const MAX_TEXT_CACHE_ENTRIES = 128;
const TOOL_VERSION = "folder-v2/1";
const TEXT = new TextDecoder("utf-8", { fatal: true });

function releaseId(runId: string, purpose: string, outputSha256: string, part: number): string {
	const hex = createHash("sha256")
		.update(`qorpera.folder-notebook-release/v1:${runId}:${purpose}:${outputSha256}:${part}`)
		.digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Reads = Map<string, CloudCompanyFolderRelease>;

async function release(
	folder: CloudCompanyFolderClient,
	runId: string,
	purpose: string,
	reads: Reads,
	outputSha256: string,
	signal: AbortSignal,
): Promise<void> {
	const all = [...reads.values()];
	for (let part = 0; part * MAX_RELEASED < all.length; part++)
		await folder.release(
			releaseId(runId, purpose, outputSha256, part),
			all.slice(part * MAX_RELEASED, (part + 1) * MAX_RELEASED),
			outputSha256,
			signal,
		);
}

interface Changes {
	readonly tool: string;
	readonly context: CloudToolContext;
	readonly operations: CloudNativeToolOperations;
	readonly agentFolder: string;
	changed: boolean;
}

interface GatewayScope {
	readonly reads: Reads;
	readonly changes: Changes | null;
}

function gateway(
	folder: CloudCompanyFolderClient,
	textCache: Map<string, string>,
	getScope: () => GatewayScope,
): CloudFolderNotebookGateway {
	const remember = (entry: CloudCompanyFolderEntry) =>
		getScope().reads.set(`${entry.path}\n${entry.version}`, cloudCompanyFolderRelease(entry));
	return {
		async readTrusted(pathValue, signal) {
			const path = parseCloudCompanyPath(pathValue);
			const { entry } = await folder.read(path, signal);
			if (!entry) return { path, version: null, kind: "absent", text: "", fileSha256: null };
			remember(entry);
			if (entry.kind === "folder")
				return { path, version: entry.version, kind: "directory", text: "", fileSha256: null };
			if (entry.kind === "symlink") throw new CloudCompanyPathNotText("Company folder path is a link");
			if (entry.file.bytes > MAX_TEXT_BYTES)
				throw new CloudCompanyPathNotText("Company folder file exceeds its bound", entry.file.bytes);
			const cacheKey = `${entry.path}\n${entry.version}`;
			const cached = textCache.get(cacheKey);
			if (cached !== undefined) {
				textCache.delete(cacheKey);
				textCache.set(cacheKey, cached);
				return { path, version: entry.version, kind: "file", text: cached, fileSha256: entry.file.fileSha256 };
			}
			const bytes = await folder.readRange(entry, 0, entry.file.bytes, signal);
			let text: string;
			try {
				text = TEXT.decode(bytes);
			} catch {
				throw new CloudCompanyPathNotText(undefined, entry.file.bytes);
			}
			if (textCache.size >= MAX_TEXT_CACHE_ENTRIES) {
				const oldest = textCache.keys().next().value;
				if (oldest !== undefined) textCache.delete(oldest);
			}
			textCache.set(cacheKey, text);
			return { path, version: entry.version, kind: "file", text, fileSha256: entry.file.fileSha256 };
		},
		async listTrusted(pathValue, signal) {
			const path = parseCloudCompanyPath(pathValue, true);
			const { entries } = await folder.listAll(path, { maxEntries: MAX_LISTED }, signal);
			const shown = entries.filter((entry) => entry.kind !== "symlink");
			for (const entry of shown) remember(entry);
			return shown.map((entry) => ({
				path: entry.path,
				version: entry.version,
				kind: entry.kind === "file" ? ("file" as const) : ("directory" as const),
				bytes: entry.kind === "file" ? entry.file.bytes : null,
			}));
		},
		async mutate(operation, input, signal): Promise<CloudCompanyPathResult> {
			const changes = getScope().changes;
			if (!changes) throw new Error("A folder change runs inside a tool call");
			if (!changes.operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
			const path = parseCloudCompanyPath(input.path);
			let unit: CloudCompanyFolderUnit;
			if (operation === "write") {
				if (typeof input.text !== "string") throw new Error("Invalid Company folder text write");
				unit = {
					op: "write",
					path,
					content: { text: input.text },
					...(input.expectedVersion === null ? {} : { expectedVersion: input.expectedVersion }),
				};
			} else if (operation === "mkdir") unit = { op: "mkdir", path };
			else {
				if (input.expectedVersion === null) throw new Error("A deletion names the version it deletes");
				unit = { op: "delete", path, expectedVersion: input.expectedVersion };
			}
			let review: string | undefined;
			if (operation === "delete" && changes.tool === "update_skill") {
				const own = `${changes.agentFolder}/skills/`.toLowerCase();
				review = changes.context.actionReviewId;
				if (!path.toLowerCase().startsWith(own) || path.length <= own.length)
					throw new CloudCompanyPathToolRefusal();
			}
			// WHY: Absent paths have no version on folder-v2, so re-creating after delete requires callId scoping to avoid replaying the first create receipt.
			const operationKey =
				input.expectedVersion === null
					? `${input.operationKey}:${createHash("sha256").update(changes.context.callId).digest("hex").slice(0, 16)}`
					: input.operationKey;
			changes.changed = true;
			const content = await changes.operations.execute({
				operation: {
					tool: changes.tool,
					toolVersion: TOOL_VERSION,
					logicalOperationKey: operationKey,
					arguments: {
						op: operation,
						path,
						expectedVersion: input.expectedVersion,
						...(typeof input.text === "string"
							? { textSha256: createHash("sha256").update(input.text, "utf8").digest("hex") }
							: {}),
					},
					target: { path },
					requiresCompanyRevision: true,
				},
				authorize: async () => {},
				refused: folderWriterRefusal,
				perform: async (_operation, { receiptId, signal: performSignal }) => {
					const key = `${changes.tool}:${createHash("sha256").update(operationKey).digest("hex")}`;
					let committed: Awaited<ReturnType<CloudCompanyFolderClient["commit"]>>;
					if (review === undefined) committed = await folder.commit(key, [unit], { receiptId }, performSignal);
					else {
						const staged = await folder.stage([unit], performSignal);
						const reviewId = await folder.recordReview(
							{ actionReviewId: review, tool: changes.tool, argumentSha256: changes.context.argumentSha256 },
							staged,
							performSignal,
						);
						committed = await folder.commitStaged(key, staged, { reviewId, receiptId }, performSignal);
					}
					const result = committed.units[0];
					if (!result) throw new Error("Company folder commit answered no unit");
					return {
						content: {
							kind: "text",
							value: cloudToolJsonText({
								schema: "qorpera.folder-notebook-change/v1",
								receiptId,
								outcome: result.outcome,
								reason: result.reason,
								version: result.version,
							}),
						},
						folderCommitId: committed.commitId,
					};
				},
				signal,
			});
			const answer = JSON.parse(String(content.value)) as {
				receiptId: string;
				outcome: string;
				reason: string | null;
				version: string | null;
			};
			const result = {
				schema: "qorpera.company-path-result/v1" as const,
				operationKey: input.operationKey,
				path,
				snapshotId: null,
				receiptId: answer.receiptId,
				proposalId: null,
			};
			if (answer.outcome === "saved") return { ...result, state: "applied", version: answer.version };
			if (answer.outcome === "waiting_for_review") return { ...result, state: "proposed", version: null };
			if (answer.outcome === "conflict") throw new CloudCompanyPathVersionChanged();
			if (answer.reason === "parent_missing") throw new CloudCompanyPathParentMissing();
			if (answer.outcome === "denied") throw new CloudCompanyPathToolRefusal();
			throw new CloudRuntimeDiagnosticError(
				"invalid_arguments",
				`Company folder refused the change (${answer.reason ?? "refused"})`,
			);
		},
	};
}

export class CloudFolderNotebooks {
	readonly #folder: CloudCompanyFolderClient;
	readonly #runId: string;
	readonly #agentFolder: string;
	readonly #composed: Reads = new Map();
	readonly #textCache = new Map<string, string>();
	readonly composition: CloudFolderNotebookGateway;

	constructor(options: { folder: CloudCompanyFolderClient; runId: string; agentFolder: string }) {
		this.#folder = options.folder;
		this.#runId = options.runId;
		this.#agentFolder = options.agentFolder;
		const compositionScope: GatewayScope = { reads: this.#composed, changes: null };
		this.composition = gateway(this.#folder, this.#textCache, () => compositionScope);
	}

	async releaseComposition(
		contextSha256: string,
		signal: AbortSignal,
		named: readonly CloudCompanyFolderRelease[] = [],
	): Promise<void> {
		for (const read of named) this.#composed.set(`${read.path}\n${read.version ?? ""}`, read);
		if (this.#composed.size === 0) return;
		await release(this.#folder, this.#runId, "context", this.#composed, contextSha256, signal);
		this.#composed.clear();
	}

	tools(
		make: (gateway: CloudFolderNotebookGateway) => readonly CloudNativeTool[],
		operations: CloudNativeToolOperations,
	): CloudNativeTool[] {
		const activeScope = new AsyncLocalStorage<GatewayScope>();
		const scopedGateway = gateway(this.#folder, this.#textCache, () => {
			const scope = activeScope.getStore();
			if (!scope) throw new Error("A notebook gateway call runs inside a tool execution");
			return scope;
		});
		return make(scopedGateway).map((tool) => ({
			...tool,
			execute: async (value, context: CloudToolContext): Promise<CloudToolContent> => {
				const reads: Reads = new Map();
				const changes: Changes = {
					tool: tool.name,
					context,
					operations,
					agentFolder: this.#agentFolder,
					changed: false,
				};
				const content = await activeScope.run({ reads, changes }, () => tool.execute(value, context));
				if (reads.size === 0) return content;
				const rawText = content.kind === "text" ? content.value : cloudToolJsonText(content.value);
				const redactedText = redactCloudWebhookSecrets(rawText);
				try {
					await release(
						this.#folder,
						this.#runId,
						context.callId,
						reads,
						createHash("sha256").update(redactedText, "utf8").digest("hex"),
						context.signal,
					);
				} catch (error) {
					if (!changes.changed && error instanceof CloudCompanyFolderError)
						throw new CloudToolRefusal(
							error.failure === "read_revoked"
								? "READ_REVOKED: something this answer drew on may no longer be read by you, so it is not shown; try again"
								: error.failure === "stopped"
									? "COMPANY_WORK_STOPPED: the company's work is stopped, so this answer is not shown"
									: `COMPANY_FOLDER_UNAVAILABLE: what this answer read could not be recorded (${error.failure}), so it is not shown; try again`,
						);
					throw error;
				}
				return content.kind === "text" ? { ...content, value: redactedText } : content;
			},
		}));
	}
}
