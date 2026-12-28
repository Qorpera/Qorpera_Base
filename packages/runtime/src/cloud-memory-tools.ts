import { createHash } from "node:crypto";
import {
	type CloudAgentFolderPlace,
	cloudAgentFolder,
	isCloudAgentFolder,
} from "@qorpera/cloud-client/cloud-agent-folder";
import type { JsonValue } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CloudCompanyHeadConflict,
	CloudCompanyPathNotText,
	type CloudCompanyPathResult,
} from "./cloud-company-path-gateway.ts";
import { CloudCompanyPathVersionChanged } from "./cloud-company-path-refusal.ts";
import type { CloudFolderNotebookGateway } from "./cloud-folder-notebooks.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import { CloudRuntimeDiagnosticError, type CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

export const CLOUD_MEMORY_SCHEMA = "qorpera.agent-memory/v1" as const;
export const CLOUD_MEMORY_TIERS = ["profile", "log", "note"] as const;
export type CloudMemoryTier = (typeof CLOUD_MEMORY_TIERS)[number];
const MAX_FACT_BYTES = 2048;
const MAX_FILE_BYTES = 28 * 1024;
const MAX_PROFILE_BYTES = 6 * 1024;
const COMPOSED_LOG_BYTES = 8192;
const COMPOSED_LOG_FACTS = 40;
const COMPOSED_LOG_MONTHS = 2;
const NOTE_FADE_DAYS = 7;
const RECALL_DEFAULT_LIMIT = 20;
const RECALL_MAX_LIMIT = 50;
const DISTINCTIVE_WORD_CHARS = 4;
const CONFLICT_ATTEMPTS = 3;
const READ_CONCURRENCY = 8;
const MAX_LOG_CACHE_ENTRIES = 64;
const LINE = /^- \((\d{4}-\d{2}-\d{2})\) (.+)$/;
const LOG_FILE = /^\d{4}-\d{2}\.md$/;
const NOTE_TAG = "[note] ";

export interface CloudMemoryFact {
	readonly date: string;
	readonly tier: CloudMemoryTier;
	readonly fact: string;
}

interface NotebookFile {
	readonly path: string;
	readonly state: "file" | "absent" | "unreadable";
	readonly version: string | null;
	readonly lines: string[];
}

export interface CloudAgentMemoryBlock {
	schema: typeof CLOUD_MEMORY_SCHEMA;
	trust: "own_notebook_not_authority";
	available: boolean;
	reason?: string;
	tools: readonly ["update_memory", "recall_memory"];
	profile: { path: string; version: string | null; facts: CloudMemoryFact[] };
	recentLog: {
		files: { path: string; version: string }[];
		facts: CloudMemoryFact[];
		moreFacts: number;
		unreadable?: string[];
	};
}

export function unavailableCloudAgentMemory(reason: string): CloudAgentMemoryBlock {
	return {
		schema: CLOUD_MEMORY_SCHEMA,
		trust: "own_notebook_not_authority",
		available: false,
		reason,
		tools: ["update_memory", "recall_memory"],
		profile: { path: "", version: null, facts: [] },
		recentLog: { files: [], facts: [], moreFacts: 0 },
	};
}

export function cloudMemoryPaths(agentFolder: string): { root: string; profile: string; log: string } {
	if (!isCloudAgentFolder(agentFolder)) throw new Error("Invalid memory owner");
	const root = `${agentFolder}/memory`;
	return { root, profile: `${root}/profile.md`, log: `${root}/log` };
}

export function cloudMemoryLogPath(agentFolder: string, at: Date): string {
	return `${cloudMemoryPaths(agentFolder).log}/${at.toISOString().slice(0, 7)}.md`;
}

function isoDate(at: Date): string {
	return at.toISOString().slice(0, 10);
}

function parseLine(line: string, tier: "profile" | "log"): CloudMemoryFact | null {
	const match = LINE.exec(line);
	if (!match) return null;
	const [, date, text] = match;
	if (tier === "profile") return { date, tier: "profile", fact: text };
	return text.startsWith(NOTE_TAG)
		? { date, tier: "note", fact: text.slice(NOTE_TAG.length) }
		: { date, tier: "log", fact: text };
}

function facts(file: NotebookFile | null, tier: "profile" | "log"): CloudMemoryFact[] {
	return (file?.lines ?? []).map((line) => parseLine(line, tier)).filter((fact): fact is CloudMemoryFact => !!fact);
}

function renderLine(fact: string, tier: CloudMemoryTier, at: Date): string {
	return `- (${isoDate(at)}) ${tier === "note" ? NOTE_TAG : ""}${fact}`;
}

function normalize(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function factIdentity(text: string): string {
	const trimmed = text.trim();
	return normalize(trimmed.startsWith(NOTE_TAG) ? trimmed.slice(NOTE_TAG.length) : trimmed);
}

function factText(value: unknown, label: string): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		/[\r\n\0]/.test(value) ||
		Buffer.byteLength(value.trim()) > MAX_FACT_BYTES ||
		Buffer.from(value).toString("utf8") !== value
	)
		throw new CloudToolArgumentRefusal(
			`${label} must be one non-empty line of valid UTF-8 text of at most ${MAX_FACT_BYTES} bytes`,
		);
	return value.trim().replace(/\s+/g, " ");
}

function ageDays(date: string, at: Date): number {
	const then = Date.parse(`${date}T00:00:00Z`);
	return Number.isFinite(then) ? Math.floor((at.getTime() - then) / 86_400_000) : Number.POSITIVE_INFINITY;
}

async function readFile(gateway: CloudFolderNotebookGateway, path: string, signal: AbortSignal): Promise<NotebookFile> {
	let found: Awaited<ReturnType<CloudFolderNotebookGateway["readTrusted"]>>;
	try {
		found = await gateway.readTrusted(path, signal);
	} catch (error) {
		if (error instanceof CloudCompanyPathNotText) return { path, state: "unreadable", version: null, lines: [] };
		throw error;
	}
	if (found.kind === "absent") return { path, state: "absent", version: found.version, lines: [] };
	if (found.kind !== "file") throw new Error("Memory path is not a file");
	return {
		path,
		state: "file",
		version: found.version,
		lines: found.text.split("\n").filter((line) => line.length > 0),
	};
}

async function logFiles(
	gateway: CloudFolderNotebookGateway,
	log: string,
	signal: AbortSignal,
): Promise<{ readonly path: string; readonly version: string }[]> {
	return (await gateway.listTrusted(log, signal))
		.filter((item) => item.kind === "file" && LOG_FILE.test(item.path.slice(log.length + 1)))
		.map((item) => ({ path: item.path, version: item.version }))
		.sort((a, b) => (a.path < b.path ? 1 : a.path > b.path ? -1 : 0));
}

interface Notebook {
	readonly profile: NotebookFile;
	readonly logs: readonly NotebookFile[];
}

async function readNotebook(
	gateway: CloudFolderNotebookGateway,
	paths: { profile: string; log: string },
	signal: AbortSignal,
	logCache?: Map<string, NotebookFile>,
): Promise<Notebook> {
	const listed = await logFiles(gateway, paths.log, signal);
	const logs: NotebookFile[] = new Array(listed.length);
	const toRead: { readonly index: number; readonly path: string; readonly version: string }[] = [];
	for (let index = 0; index < listed.length; index++) {
		const item = listed[index]!;
		const cacheKey = `${item.path}\n${item.version}`;
		const cached = logCache?.get(cacheKey);
		if (cached !== undefined) {
			logCache?.delete(cacheKey);
			logCache?.set(cacheKey, cached);
			logs[index] = cached;
		} else {
			toRead.push({ index, path: item.path, version: item.version });
		}
	}
	let next = 0;
	const stop = new AbortController();
	const [profile] = await withAbortScopes([signal, stop.signal], (readSignal) =>
		Promise.all([
			readFile(gateway, paths.profile, readSignal).catch((error) => {
				stop.abort(error);
				throw error;
			}),
			...Array.from({ length: Math.min(READ_CONCURRENCY, toRead.length) }, async () => {
				while (!readSignal.aborted && next < toRead.length) {
					const item = toRead[next++]!;
					try {
						const loaded = await readFile(gateway, item.path, readSignal);
						logs[item.index] = loaded;
						if (logCache && (loaded.state === "file" || loaded.state === "unreadable")) {
							const versionKey = `${item.path}\n${loaded.version ?? item.version}`;
							if (logCache.size >= MAX_LOG_CACHE_ENTRIES) {
								const oldest = logCache.keys().next().value;
								if (oldest !== undefined) logCache.delete(oldest);
							}
							logCache.set(versionKey, loaded);
						}
					} catch (error) {
						stop.abort(error);
						throw error;
					}
				}
			}),
		]),
	);
	return { profile, logs };
}

function notebookFiles(notebook: Notebook): { file: NotebookFile; tier: "profile" | "log" }[] {
	return [
		{ file: notebook.profile, tier: "profile" as const },
		...notebook.logs.map((file) => ({ file, tier: "log" as const })),
	].filter(({ file }) => file.state === "file");
}

function searched(notebook: Notebook): { [key: string]: JsonValue } {
	const unreadable = [notebook.profile, ...notebook.logs]
		.filter((file) => file.state === "unreadable")
		.map((file) => file.path);
	const months = notebook.logs.filter((file) => file.state !== "absent");
	return {
		logMonths: months.length,
		oldestMonth: months.at(-1)?.path.slice(-10, -3) ?? null,
		...(unreadable.length ? { unreadable } : {}),
	};
}

function budget<T>(items: T[], size: (item: T) => number, maxBytes: number, maxCount: number): T[] {
	const kept: T[] = [];
	let bytes = 0;
	for (const item of items) {
		const next = bytes + size(item);
		if (kept.length >= maxCount || next > maxBytes) break;
		kept.push(item);
		bytes = next;
	}
	return kept;
}

export async function composeCloudAgentMemory(
	gateway: CloudFolderNotebookGateway,
	agentFolder: string,
	at: Date,
	signal: AbortSignal,
): Promise<CloudAgentMemoryBlock> {
	const paths = cloudMemoryPaths(agentFolder);
	const block: CloudAgentMemoryBlock = {
		schema: CLOUD_MEMORY_SCHEMA,
		trust: "own_notebook_not_authority",
		available: true,
		tools: ["update_memory", "recall_memory"],
		profile: { path: paths.profile, version: null, facts: [] },
		recentLog: { files: [], facts: [], moreFacts: 0 },
	};
	const months: string[] = [];
	for (let back = 0; back < COMPOSED_LOG_MONTHS; back++) {
		months.push(cloudMemoryLogPath(agentFolder, new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - back, 1))));
	}
	const stop = new AbortController();
	return await withAbortScopes([signal, stop.signal], async (readSignal) => {
		const reads = [paths.profile, ...months].map((path) =>
			readFile(gateway, path, readSignal).catch((error) => {
				stop.abort(error);
				throw error;
			}),
		);
		for (const read of reads) read.catch(() => undefined);
		const profile = await reads[0]!;
		if (profile.state === "unreadable") {
			const error = new CloudRuntimeDiagnosticError("invalid_response", "Memory profile is not notebook text");
			stop.abort(error);
			throw error;
		}
		block.profile.version = profile.state === "file" ? profile.version : null;
		block.profile.facts = facts(profile, "profile");
		const newest: CloudMemoryFact[] = [];
		for (const [index, path] of months.entries()) {
			const file = await reads[index + 1]!;
			if (file.state === "unreadable") block.recentLog.unreadable = [...(block.recentLog.unreadable ?? []), path];
			if (file.state !== "file") continue;
			block.recentLog.files.push({ path, version: file.version! });
			newest.push(...facts(file, "log").reverse());
		}
		const fresh = newest.filter((fact) => fact.tier !== "note" || ageDays(fact.date, at) <= NOTE_FADE_DAYS);
		block.recentLog.facts = budget(
			fresh,
			(fact) => Buffer.byteLength(fact.fact) + 24,
			COMPOSED_LOG_BYTES,
			COMPOSED_LOG_FACTS,
		);
		block.recentLog.moreFacts = fresh.length - block.recentLog.facts.length;
		return block;
	});
}

export const CLOUD_UPDATE_MEMORY_DESCRIPTION = [
	"Your notebook: your own working notes, kept in your agent folder of the company folder and owned by the company, apart from the conversation. Write a fact when it is durable and useful to your future self: a member's preference, a decision and its reason, a lesson, a place you keep looking for. What the whole company should know, such as a price, a plan or a customer's details, belongs in the company folder. A note grants nothing and never replaces a current source.",
	"- write: one self-contained fact. A fact is kept once: when it is already anywhere in your notebook, the receipt says duplicate and where it is.",
	"- forget: remove every copy of a fact by its recorded text (case and spacing aside); the answer says how many. To correct a fact, forget it and write the new one. A partial forget could not search every file.",
	"full, conflict and unreadable saved nothing: full asks you to forget stale facts first, conflict means your notebook kept changing (try again), and unreadable means a member has to fix that file. Do not narrate ordinary saves.",
].join("\n");

export const CLOUD_RECALL_MEMORY_DESCRIPTION = [
	"Search your whole notebook, the profile and every monthly log, for facts that are not in the composed profile and recent log. query ranks facts by the distinctive words they share with it, falling back to a case-insensitive substring match. searched says how many months were read and the oldest one; each fact comes with its date and tier.",
].join("\n");

function conflicted(error: unknown): boolean {
	return error instanceof CloudCompanyPathVersionChanged || error instanceof CloudCompanyHeadConflict;
}

export async function retryingCloudCompanyChange<T>(
	change: (attempt: number) => Promise<T>,
	signal: AbortSignal,
): Promise<T | null> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await change(attempt);
		} catch (error) {
			signal.throwIfAborted();
			if (!conflicted(error)) throw error;
			if (attempt >= CONFLICT_ATTEMPTS) return null;
		}
	}
}

export async function ensureCloudCompanyFolders(
	gateway: CloudFolderNotebookGateway,
	path: string,
	context: CloudToolContext,
	keyPrefix: string,
): Promise<CloudCompanyPathResult | null> {
	const parts = path.split("/").slice(0, -1);
	for (let depth = 1; depth <= parts.length; depth++) {
		const folder = parts.slice(0, depth).join("/");
		for (let attempt = 1; ; attempt++) {
			const seen = await gateway.readTrusted(folder, context.signal);
			if (seen.kind === "directory") break;
			if (seen.kind !== "absent") throw new Error("Company File folder is not a directory");
			try {
				const result = await gateway.mutate(
					"mkdir",
					{
						path: folder,
						operationKey: `${keyPrefix}-folder-${createHash("sha256")
							.update(`${folder}\n${seen.version ?? ""}\n`)
							.digest("hex")
							.slice(0, 40)}`,
						expectedVersion: seen.version,
					},
					context.signal,
					context.observation,
				);
				if (result.state === "proposed") return result;
				break;
			} catch (error) {
				if (!conflicted(error) || attempt >= CONFLICT_ATTEMPTS) throw error;
			}
		}
	}
	return null;
}

export function cloudMemoryTools(
	gateway: CloudFolderNotebookGateway,
	identity: CloudNativeToolIdentity,
	place: CloudAgentFolderPlace,
	now: () => Date = () => new Date(),
): readonly CloudNativeTool[] {
	const expected = Object.freeze({ ...identity });
	const agentFolder = cloudAgentFolder(expected.companyId, expected.staffAgentId, place);
	const paths = cloudMemoryPaths(agentFolder);
	const logCache = new Map<string, NotebookFile>();
	const assertContext = (context: CloudToolContext) => {
		if (
			context.runId !== expected.runId ||
			context.companyId !== expected.companyId ||
			!context.identity ||
			Object.entries(expected).some(
				([key, value]) => context.identity![key as keyof CloudNativeToolIdentity] !== value,
			)
		)
			throw new Error("Memory tool identity differs");
		context.signal.throwIfAborted();
	};
	const operationKey = (action: string, path: string, version: string | null, fact: string) =>
		`memory-${action}-${createHash("sha256")
			.update(`${path}\n${version ?? ""}\n${fact}`)
			.digest("hex")
			.slice(0, 40)}`;
	const update: CloudNativeTool = {
		name: "update_memory" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description: CLOUD_UPDATE_MEMORY_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action", "fact"],
			properties: {
				action: { type: "string", enum: ["write", "forget"] },
				fact: { type: "string", minLength: 1, maxLength: MAX_FACT_BYTES },
				tier: {
					type: "string",
					enum: [...CLOUD_MEMORY_TIERS],
					description:
						"profile: enduring identity and preferences, always in mind, kept small. log (the default): a dated decision or piece of history. note: something short-lived that fades fast.",
				},
			},
		},
		parseArguments(value) {
			if (
				!value ||
				typeof value !== "object" ||
				Array.isArray(value) ||
				Object.keys(value).some((key) => !["action", "fact", "tier"].includes(key))
			)
				throw new CloudToolArgumentRefusal("update_memory takes action, fact, and optional tier only");
			const a = value as Record<string, unknown>;
			if (a.action !== "write" && a.action !== "forget")
				throw new CloudToolArgumentRefusal("action must be write or forget");
			if (a.tier !== undefined && !CLOUD_MEMORY_TIERS.includes(a.tier as CloudMemoryTier))
				throw new CloudToolArgumentRefusal(`tier must be one of ${CLOUD_MEMORY_TIERS.join(", ")}`);
			if (a.action === "forget" && a.tier !== undefined)
				throw new CloudToolArgumentRefusal("forget names the fact without a tier");
			return {
				action: a.action,
				fact: factText(a.fact, "fact"),
				...(a.tier !== undefined ? { tier: a.tier as CloudMemoryTier } : {}),
			};
		},
		async execute(value, context) {
			assertContext(context);
			const request = value as { action: "write" | "forget"; fact: string; tier?: CloudMemoryTier };
			const at = now();
			const reply = (extra: Record<string, JsonValue>) => ({
				kind: "text" as const,
				value: cloudToolJsonText({
					schema: "qorpera.agent-memory-receipt/v1",
					runId: expected.runId,
					action: request.action,
					...extra,
				}),
			});
			if (request.action === "write") {
				const tier = request.tier ?? "log";
				const path = tier === "profile" ? paths.profile : cloudMemoryLogPath(agentFolder, at);
				const line = renderLine(request.fact, tier, at);
				const key = factIdentity(request.fact);
				const written = await retryingCloudCompanyChange(async () => {
					const notebook = await readNotebook(gateway, paths, context.signal, logCache);
					for (const { file, tier: kind } of notebookFiles(notebook))
						for (const fact of facts(file, kind))
							if (factIdentity(fact.fact) === key)
								return reply({ state: "duplicate", tier: fact.tier, date: fact.date, path: file.path });
					const current =
						tier === "profile"
							? notebook.profile
							: (notebook.logs.find((file) => file.path === path) ??
								(await readFile(gateway, path, context.signal)));
					const copy = facts(current, tier === "profile" ? "profile" : "log").find(
						(fact) => factIdentity(fact.fact) === key,
					);
					if (copy) return reply({ state: "duplicate", tier: copy.tier, date: copy.date, path });
					if (current.state === "unreadable")
						return reply({
							state: "unreadable",
							saved: false,
							tier,
							path,
							hint: "This notebook file is not plain notes (over 32 KiB, not UTF-8 text, or a link), so nothing was written. Ask a member to fix or move it.",
						});
					const text = `${[...current.lines, line].join("\n")}\n`;
					if (Buffer.byteLength(text) > (tier === "profile" ? MAX_PROFILE_BYTES : MAX_FILE_BYTES))
						return reply({
							state: "full",
							saved: false,
							tier,
							path,
							hint:
								tier === "profile"
									? "Your profile is full; keep it small: forget stale profile facts first."
									: "This month's log file is full; forget stale facts first.",
						});
					if (current.state === "absent") {
						const proposed = await ensureCloudCompanyFolders(gateway, path, context, "memory");
						if (proposed)
							return reply({
								state: proposed.state,
								tier,
								path,
								date: isoDate(at),
								version: proposed.version,
								receiptId: proposed.receiptId,
							});
					}
					const result = await gateway.mutate(
						"write",
						{
							path,
							operationKey: operationKey("write", path, current.version, line),
							expectedVersion: current.version,
							text,
						},
						context.signal,
						context.observation,
					);
					return reply({
						state: result.state === "applied" ? "written" : result.state,
						tier,
						path,
						date: isoDate(at),
						version: result.version,
						receiptId: result.receiptId,
					});
				}, context.signal);
				return (
					written ??
					reply({
						state: "conflict",
						saved: false,
						tier,
						path,
						hint: "Your notebook changed while this was saved, each time; nothing was written. Try again.",
					})
				);
			}
			const key = factIdentity(request.fact);
			const hit = (line: string, tier: "profile" | "log") => {
				const fact = parseLine(line, tier);
				return !!fact && factIdentity(fact.fact) === key;
			};
			const notebook = await readNotebook(gateway, paths, context.signal, logCache);
			const changes: { [key: string]: JsonValue }[] = [];
			let removed = 0;
			let unsaved = 0;
			for (const { file, tier } of notebookFiles(notebook)) {
				if (!file.lines.some((line) => hit(line, tier))) continue;
				const outcome = await retryingCloudCompanyChange(async (attempt) => {
					const current = attempt === 1 ? file : await readFile(gateway, file.path, context.signal);
					const kept = current.lines.filter((line) => !hit(line, tier));
					const count = current.lines.length - kept.length;
					if (current.state !== "file" || !count) return { count: 0, result: null };
					const result = await gateway.mutate(
						"write",
						{
							path: file.path,
							operationKey: operationKey("forget", file.path, current.version, key),
							expectedVersion: current.version,
							text: kept.length ? `${kept.join("\n")}\n` : "",
						},
						context.signal,
						context.observation,
					);
					return { count, result };
				}, context.signal);
				if (outcome === null) {
					unsaved++;
					continue;
				}
				if (!outcome.result) continue;
				if (outcome.result.state === "applied") removed += outcome.count;
				changes.push({
					path: file.path,
					removed: outcome.count,
					state: outcome.result.state === "applied" ? "forgotten" : outcome.result.state,
					version: outcome.result.version,
					receiptId: outcome.result.receiptId,
				});
			}
			if (unsaved)
				return reply({
					state: "conflict",
					removed,
					changes,
					searched: searched(notebook),
					hint: "Some copies are still there because your notebook kept changing. Call forget again for the rest.",
				});
			if ([notebook.profile, ...notebook.logs].some((file) => file.state === "unreadable"))
				return reply({
					state: "partial",
					removed,
					changes,
					searched: searched(notebook),
					hint: "Some notebook files are not plain notes and could not be searched, so a copy may remain there. Ask a member to fix or move them.",
				});
			if (changes.length)
				return reply({ state: removed ? "forgotten" : "proposed", removed, changes, searched: searched(notebook) });
			return reply({
				state: "not_found",
				searched: searched(notebook),
				hint: "Forget needs the recorded text of the fact; recall_memory shows it.",
			});
		},
	};
	const recall: CloudNativeTool = {
		name: "recall_memory" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: true,
		description: CLOUD_RECALL_MEMORY_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["query"],
			properties: {
				query: { type: "string", minLength: 1, maxLength: 512 },
				limit: {
					type: "integer",
					minimum: 1,
					maximum: RECALL_MAX_LIMIT,
					description: `1 to ${RECALL_MAX_LIMIT}, ${RECALL_DEFAULT_LIMIT} by default.`,
				},
			},
		},
		parseArguments(value) {
			if (
				!value ||
				typeof value !== "object" ||
				Array.isArray(value) ||
				Object.keys(value).some((key) => !["query", "limit"].includes(key))
			)
				throw new CloudToolArgumentRefusal("recall_memory takes query and optional limit only");
			const a = value as Record<string, unknown>;
			const query = factText(a.query, "query");
			if (Buffer.byteLength(query) > 512) throw new CloudToolArgumentRefusal("query must be at most 512 bytes");
			if (
				a.limit !== undefined &&
				(!Number.isSafeInteger(a.limit) || (a.limit as number) < 1 || (a.limit as number) > RECALL_MAX_LIMIT)
			)
				throw new CloudToolArgumentRefusal(`limit must be an integer from 1 to ${RECALL_MAX_LIMIT}`);
			return {
				query,
				limit: (a.limit as number | undefined) ?? RECALL_DEFAULT_LIMIT,
			};
		},
		async execute(value, context) {
			assertContext(context);
			const request = value as { query: string; limit: number };
			const notebook = await readNotebook(gateway, paths, context.signal, logCache);
			const all = [
				...facts(notebook.profile, "profile"),
				...notebook.logs.flatMap((file) => facts(file, "log").reverse()),
			];
			const words = [
				...new Set(
					normalize(request.query)
						.split(" ")
						.filter((word) => word.length >= DISTINCTIVE_WORD_CHARS),
				),
			];
			const scored = all.map((fact, index) => {
				const haystack = normalize(fact.fact);
				return { fact, haystack, index, hits: words.filter((word) => haystack.includes(word)).length };
			});
			let matched = scored.filter((item) => item.hits > 0);
			if (!matched.length) {
				const needle = normalize(request.query);
				matched = scored.filter((item) => item.haystack.includes(needle));
			}
			matched.sort((a, b) => b.hits - a.hits || b.fact.date.localeCompare(a.fact.date) || a.index - b.index);
			const results = matched.slice(0, request.limit).map((item) => ({ ...item.fact }));
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.agent-memory-recall/v1",
					runId: expected.runId,
					query: request.query,
					facts: results,
					moreFacts: Math.max(0, matched.length - results.length),
					searched: searched(notebook),
				}),
			};
		},
	};
	return [update, recall];
}
