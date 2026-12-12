import { type CloudCodingRepository, isUuid, parseCloudCodingRepository } from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import { type CodeChangeRecordsOptions, codeChangeErrorCode } from "./code-change-records.ts";
import { type CodeHostJob, CodeHostJobFailure, SHA } from "./code-host-jobs.ts";
import type { CodeSiteTreeFile, readCodeSiteTree } from "./code-host-sites.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import { CodingControlBusy } from "./coding-executor.ts";
import {
	deployCodeSiteToNativeEdge,
	type NativeCodeSiteSpec,
	type NativeEdgeHostingConfig,
	parseNativeCodeSiteSpec,
} from "./native-webapp-deploy.ts";

export const CODE_SITE_RPCS = [
	"qorpera_code_sites_due",
	"qorpera_code_site_begin",
	"qorpera_code_site_list",
	"qorpera_code_site_missing",
	"qorpera_code_site_put",
	"qorpera_code_site_finish",
	"qorpera_code_site_failed",
] as const;

export const CODE_SITE_REQUEST_BYTES = 120 * 1024;
export const CODE_SITE_PART_BYTES = 88 * 1024;
export const CODE_SITE_PUT_PARTS = 500;
export const CODE_SITE_PUT_CONCURRENCY = 8;
const CODE_SITE_MAX_PUT_CONCURRENCY = 16;
export const CODE_SITE_LIST_FILES = 150;
export const CODE_SITE_LIST_BYTES = 100 * 1024;
export const CODE_SITE_MISSING_PATHS = 100;

const CALL_MS = 30_000;
const SHA256 = /^[0-9a-f]{64}$/;
const PROBLEM = /^[A-Z0-9_:]{1,120}$/;
const YIELDED = "CODE_HOST_JOB_YIELDED";
const UPLOAD_FAILED = "SITE_UPLOAD_FAILED";
const BUSY_PASSES = 3;
const TAKEN_DOWN = "SITE_TAKEN_DOWN";
const READ_FAILED = "CODE_HOST_SITE_READ_FAILED";
const STATES = ["ready", "live", "kept"] as const;
type Done = (typeof STATES)[number];

export type CodeSiteUploadFile = CodeSiteTreeFile;
export type CodeSiteTreeRead = (
	job: CodeHostJob,
	value: Parameters<typeof readCodeSiteTree>[1],
) => Promise<{ files: readonly CodeSiteTreeFile[]; manifestSha256: string }>;

export interface CodeSiteTarget {
	companyId: string;
	environmentId: string;
	owner: string;
	name: string;
}

export type CodeSiteSourceExport = (
	job: CodeHostJob,
	value: {
		repository: CloudCodingRepository;
		tree: string;
		kind?: "static" | "server" | "hybrid";
		useTreeDirectly?: boolean;
	},
) => Promise<{ sourceDir: string; cleanup?: () => Promise<void> }>;

export interface CodeSiteUploadsOptions {
	control: CodeChangeRecordsOptions["control"];
	hosts: Pick<CodeHostJobs, "run">;
	read: CodeSiteTreeRead;
	owner: string;
	machineIdSha256: string;
	report?: (event: Record<string, unknown>) => void;
	limit?: number;
	putConcurrency?: number;
	nativeEdge?: NativeEdgeHostingConfig;
	exportSource?: CodeSiteSourceExport;
	serialize?: <T>(repoKey: string, fn: () => Promise<T>) => Promise<T>;
	shouldSkipNative?: (changeKey: string) => boolean;
}

interface Due {
	target: CodeSiteTarget;
	change: number;
	mainSha?: string;
	site: NativeCodeSiteSpec | null;
}

class SiteStopped extends Error {
	readonly step: string;
	readonly code: string;
	readonly path: string | null;
	constructor(step: string, code: string, cause?: unknown, path: string | null = null) {
		super(code, cause === undefined ? undefined : { cause });
		this.step = step;
		this.code = code;
		this.path = path;
	}
}
class SiteLost extends Error {
	readonly step: string;
	constructor(step: string) {
		super("CODE_SITE_LOST");
		this.step = step;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
const whole = (value: unknown, least = 0): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const cOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export class CodeSiteUploads {
	readonly #control: CodeSiteUploadsOptions["control"];
	readonly #hosts: Pick<CodeHostJobs, "run">;
	readonly #read: CodeSiteTreeRead;
	readonly #owner: string;
	readonly #machineIdSha256: string;
	readonly #report: (event: Record<string, unknown>) => void;
	readonly #limit: number;
	readonly #putConcurrency: number;
	readonly #nativeEdge: NativeEdgeHostingConfig | undefined;
	readonly #exportSource: CodeSiteSourceExport | undefined;
	readonly #serialize: (<T>(repoKey: string, fn: () => Promise<T>) => Promise<T>) | undefined;
	readonly #shouldSkipNative: ((changeKey: string) => boolean) | undefined;
	readonly #busy = new Map<string, number>();
	#woken = false;
	readonly #waiting = new Set<() => void>();

	constructor(options: CodeSiteUploadsOptions) {
		const limit = options.limit ?? 10;
		const putConcurrency = options.putConcurrency ?? CODE_SITE_PUT_CONCURRENCY;
		if (
			typeof options.owner !== "string" ||
			!options.owner ||
			typeof options.machineIdSha256 !== "string" ||
			!SHA256.test(options.machineIdSha256) ||
			typeof options.read !== "function" ||
			!whole(limit, 1) ||
			limit > 20 ||
			!whole(putConcurrency, 1) ||
			putConcurrency > CODE_SITE_MAX_PUT_CONCURRENCY
		)
			throw new Error("INVALID_CODE_SITE_UPLOADS");
		this.#control = options.control;
		this.#hosts = options.hosts;
		this.#read = options.read;
		this.#owner = options.owner;
		this.#machineIdSha256 = options.machineIdSha256;
		const report = options.report;
		this.#report = (event) => {
			try {
				report?.(event);
			} catch {
				undefined;
			}
		};
		this.#limit = limit;
		this.#putConcurrency = putConcurrency;
		this.#nativeEdge = options.nativeEdge;
		this.#exportSource = options.exportSource;
		this.#serialize = options.serialize;
		this.#shouldSkipNative = options.shouldSkipNative;
	}

	wake(): void {
		this.#woken = true;
		for (const end of [...this.#waiting]) end();
	}

	wait(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve) => {
			if (this.#woken || signal.aborted) {
				this.#woken = false;
				resolve();
				return;
			}
			const end = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", end);
				this.#waiting.delete(end);
				this.#woken = false;
				resolve();
			};
			const timer = setTimeout(end, Math.max(0, ms));
			signal.addEventListener("abort", end, { once: true });
			this.#waiting.add(end);
		});
	}

	async pass(signal: AbortSignal): Promise<{ uploaded: number; failed: number }> {
		const counts = { uploaded: 0, failed: 0 };
		await withAbortScope(signal, async (scoped) => {
			let due: Due[];
			try {
				due = await this.#due(scoped);
			} catch (error) {
				if (!scoped.aborted) this.#report({ event: "code-site-error", step: "due", error });
				return;
			}
			if (due.length) this.#report({ event: "code-site", step: "due", sites: due.length });
			for (const site of due) {
				if (scoped.aborted) return;
				const ended = await this.#site(site, scoped);
				if (ended) counts[ended] += 1;
			}
		});
		return counts;
	}

	async #due(signal: AbortSignal): Promise<Due[]> {
		const answer = await this.#call(
			"qorpera_code_sites_due",
			{ p_owner: this.#owner, p_machine_id_sha256: this.#machineIdSha256, p_limit: this.#limit },
			signal,
		);
		if (!isRecord(answer) || answer.schema !== "qorpera.code-sites-due/v1" || !Array.isArray(answer.sites))
			throw new Error("CODE_SITE_DUE_UNCONFIRMED");
		const due: Due[] = [];
		for (const entry of answer.sites.slice(0, this.#limit)) {
			const { companyId, environmentId, owner, name, change, site, mainSha } = isRecord(entry) ? entry : {};
			let target: CodeSiteTarget;
			try {
				if (!isUuid(companyId) || !isUuid(environmentId) || !whole(change, 1)) throw new Error("not a site");
				const repository = parseCloudCodingRepository({ host: "qorpera", owner, name, baseBranch: "main" });
				target = { companyId, environmentId, owner: repository.owner, name: repository.name };
			} catch {
				this.#report({ event: "code-site-error", step: "due", error: new Error("CODE_SITE_DUE_UNCONFIRMED") });
				continue;
			}
			const read = parseNativeCodeSiteSpec(site);
			due.push({
				target,
				change,
				...(typeof mainSha === "string" && SHA.test(mainSha) ? { mainSha } : {}),
				site: read,
			});
		}
		return due;
	}

	async #site(due: Due, signal: AbortSignal): Promise<"uploaded" | "failed" | undefined> {
		const site = due.site;
		if (!site) return await this.#failed(due, "due", UPLOAD_FAILED, new Error("CODE_SITE_DUE_UNCONFIRMED"), signal);
		const started = performance.now();
		const repository: CloudCodingRepository = parseCloudCodingRepository({
			host: "qorpera",
			owner: due.target.owner,
			name: due.target.name,
			baseBranch: "main",
		});
		if (this.#nativeEdge || site.schema === "qorpera.code-site/v2") {
			return await this.#siteNative(due, site, repository, started, signal);
		}
		let tree: { files: CodeSiteUploadFile[]; bytes: number; manifestSha256: string };
		try {
			tree = treeOf(
				await this.#hosts.run(
					due.target.companyId,
					due.target.environmentId,
					signal,
					(job) => this.#read(job, { repository, tree: site.tree }),
					{ yields: true },
				),
			);
		} catch (error) {
			if (signal.aborted || (error instanceof CodeHostJobFailure && error.code === YIELDED)) return undefined;
			const code = codeChangeErrorCode(error);
			return await this.#failed(due, "read", code === "UNCLASSIFIED" ? READ_FAILED : code, error, signal);
		}
		const { files, bytes } = tree;
		this.#report({
			event: "code-site",
			step: "read",
			...named(due),
			files: files.length,
			bytes,
			ms: Math.round(performance.now() - started),
		});
		const key = `${due.target.environmentId}/${due.target.owner}/${due.target.name}/${due.change}`;
		try {
			const uploaded = await this.#upload(due, tree, signal);
			this.#busy.delete(key);
			this.#report({
				event: "code-site",
				step: "uploaded",
				...named(due),
				...uploaded,
				files: files.length,
				bytes,
				ms: Math.round(performance.now() - started),
			});
			return "uploaded";
		} catch (error) {
			if (signal.aborted) return undefined;
			if (error instanceof SiteLost) {
				this.#report({ event: "code-site-error", step: error.step, ...named(due), error });
				return "failed";
			}
			const stopped = error instanceof SiteStopped ? error : new SiteStopped("upload", UPLOAD_FAILED, error);
			if (stopped.code === TAKEN_DOWN) {
				this.#busy.delete(key);
				this.#report({ event: "code-site", step: "taken-down", ...named(due), at: stopped.step });
				return undefined;
			}
			if (stopped.cause instanceof CodingControlBusy) {
				const passes = (this.#busy.get(key) ?? 0) + 1;
				if (passes < BUSY_PASSES) {
					if (this.#busy.size >= 200) this.#busy.clear();
					this.#busy.set(key, passes);
					this.#report({ event: "code-site", step: "busy", ...named(due), at: stopped.step, passes });
					return undefined;
				}
			}
			this.#busy.delete(key);
			return await this.#failed(due, stopped.step, stopped.code, stopped.cause, signal, stopped.path);
		}
	}

	async #siteNative(
		due: Due,
		site: NativeCodeSiteSpec,
		repository: CloudCodingRepository,
		started: number,
		signal: AbortSignal,
	): Promise<"uploaded" | "failed" | undefined> {
		const repoKey = `${due.target.environmentId}:${due.target.owner.toLowerCase()}/${due.target.name.toLowerCase()}`;
		const changeKey = `${repoKey}:${due.change}`;
		const run = async (): Promise<"uploaded" | "failed" | undefined> => {
			if (this.#shouldSkipNative?.(changeKey)) return undefined;
			const edge = this.#nativeEdge;
			if (!edge) {
				return await this.#failed(
					due,
					"upload",
					"NATIVE_WEB_HOSTING_UNCONFIGURED",
					new Error("NATIVE_WEB_HOSTING_UNCONFIGURED"),
					signal,
				);
			}
			let files: CodeSiteUploadFile[] = [];
			let totalBytes = 0;
			if (site.kind === "static" || (site.kind === "hybrid" && site.files > 0)) {
				try {
					const read = treeOf(
						await this.#hosts.run(
							due.target.companyId,
							due.target.environmentId,
							signal,
							(job) => this.#read(job, { repository, tree: site.tree, native: true }),
							{ yields: true },
						),
					);
					files = read.files;
					totalBytes = read.bytes;
				} catch (error) {
					if (signal.aborted || (error instanceof CodeHostJobFailure && error.code === YIELDED)) return undefined;
					const code = codeChangeErrorCode(error);
					return await this.#failed(due, "read", code === "UNCLASSIFIED" ? READ_FAILED : code, error, signal);
				}
			}
			let exportedSource: { sourceDir: string; cleanup?: () => Promise<void> } | undefined;
			if (site.kind === "server" || site.kind === "hybrid") {
				if (this.#exportSource) {
					const exportFn = this.#exportSource;
					try {
						exportedSource = await this.#hosts.run(
							due.target.companyId,
							due.target.environmentId,
							signal,
							(job) =>
								exportFn(job, {
									repository,
									tree: due.mainSha ?? site.tree,
									kind: site.kind,
									useTreeDirectly: true,
								}),
							{ yields: true },
						);
					} catch (error) {
						if (signal.aborted || (error instanceof CodeHostJobFailure && error.code === YIELDED))
							return undefined;
						const code = codeChangeErrorCode(error);
						return await this.#failed(due, "export", code === "UNCLASSIFIED" ? READ_FAILED : code, error, signal);
					}
				} else if (!edge.buildAppImage) {
					return await this.#failed(
						due,
						"export",
						"APP_SOURCE_EXPORT_UNCONFIGURED",
						new Error("APP_SOURCE_EXPORT_UNCONFIGURED"),
						signal,
					);
				}
			}
			const key = `${due.target.environmentId}/${due.target.owner}/${due.target.name}/${due.change}`;
			try {
				const registered = await deployCodeSiteToNativeEdge({
					control: this.#control,
					owner: this.#owner,
					machineIdSha256: this.#machineIdSha256,
					target: due.target,
					change: due.change,
					spec: site,
					files,
					...(exportedSource ? { sourceDir: exportedSource.sourceDir } : {}),
					edge,
					signal,
				});
				this.#busy.delete(key);
				this.#report({
					event: "code-site",
					step: "uploaded",
					...named(due),
					state: registered.state,
					versionId: registered.versionId,
					deploymentId: registered.deploymentId,
					slug: registered.slug,
					kind: registered.kind,
					files: files.length,
					bytes: totalBytes,
					uploadedBlobs: registered.uploadedBlobs,
					deduplicatedBlobs: registered.deduplicatedBlobs,
					ms: Math.round(performance.now() - started),
				});
				return "uploaded";
			} catch (error) {
				if (signal.aborted) return undefined;
				const msg = error instanceof Error ? error.message : "";
				if (msg === "CODE_SITE_LOST") {
					this.#report({ event: "code-site-error", step: "upload", ...named(due), error });
					return "failed";
				}
				if (msg === TAKEN_DOWN) {
					this.#busy.delete(key);
					this.#report({ event: "code-site", step: "taken-down", ...named(due), at: "native-register" });
					return undefined;
				}
				if (error instanceof CodingControlBusy) {
					const passes = (this.#busy.get(key) ?? 0) + 1;
					if (passes < BUSY_PASSES) {
						if (this.#busy.size >= 200) this.#busy.clear();
						this.#busy.set(key, passes);
						this.#report({ event: "code-site", step: "busy", ...named(due), at: "native-register", passes });
						return undefined;
					}
				}
				this.#busy.delete(key);
				const problemCode = PROBLEM.test(msg) ? msg : UPLOAD_FAILED;
				return await this.#failed(due, "upload", problemCode, error, signal);
			} finally {
				if (exportedSource?.cleanup) {
					await exportedSource.cleanup().catch(() => undefined);
				}
			}
		};
		return this.#serialize ? await this.#serialize(repoKey, run) : await run();
	}

	async #upload(
		due: Due,
		tree: { files: readonly CodeSiteUploadFile[]; bytes: number; manifestSha256: string },
		signal: AbortSignal,
	): Promise<{ state: Done; versionId: string; slug: string; sent: number; calls: number }> {
		let calls = 0;
		const ask = async (step: string, args: Record<string, unknown>, callSignal: AbortSignal = signal) => {
			calls += 1;
			return await this.#ask(step, args, callSignal);
		};
		const begun = await ask("begin", {
			...this.#which(due),
			p_change: due.change,
			p_manifest: { manifestSha256: tree.manifestSha256, files: tree.files.length, bytes: tree.bytes },
		});
		const { state, versionId, slug, listed } = begun;
		if (
			!isUuid(versionId) ||
			typeof slug !== "string" ||
			!(state === "uploading" ? typeof listed === "boolean" : STATES.includes(state as Done))
		)
			throw unread("begin");
		if (state !== "uploading") return { state: state as Done, versionId, slug, sent: 0, calls };
		const version = { p_owner: this.#owner, p_machine_id_sha256: this.#machineIdSha256, p_version_id: versionId };
		const left = listed ? undefined : await this.#list(version, tree.files, ask);
		const missing = left === 0 ? [] : await this.#missing(version, tree.files, ask);
		const sent = await this.#put(version, missing, ask, signal);
		const finished = await ask("finish", version);
		if (!STATES.includes(finished.state as Done)) throw unread("finish");
		return { state: finished.state as Done, versionId, slug, sent, calls };
	}

	async #list(
		version: Record<string, unknown>,
		files: readonly CodeSiteUploadFile[],
		ask: (step: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
	): Promise<number> {
		const envelope = jsonBytes({ ...version, p_files: { files: [], last: false } });
		const pages: { path: string; bytes: number; sha256: string }[][] = [[]];
		let used = envelope;
		for (const file of files) {
			const entry = { path: file.path, bytes: file.bytes, sha256: file.sha256 };
			const size = jsonBytes(entry) + 1;
			const page = pages.at(-1) as (typeof pages)[number];
			if (page.length && (page.length >= CODE_SITE_LIST_FILES || used + size > CODE_SITE_LIST_BYTES)) {
				pages.push([]);
				used = envelope;
			}
			(pages.at(-1) as (typeof pages)[number]).push(entry);
			used += size;
		}
		for (const [at, page] of pages.entries()) {
			const last = at === pages.length - 1;
			const answer = await ask("list", { ...version, p_files: { files: page, last } });
			if (answer.state === "listed" && whole(answer.missing)) return answer.missing;
			if (!last && answer.state === "listing") continue;
			throw unread("list");
		}
		throw unread("list");
	}

	async #missing(
		version: Record<string, unknown>,
		files: readonly CodeSiteUploadFile[],
		ask: (step: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
	): Promise<CodeSiteUploadFile[]> {
		const byPath = new Map(files.map((file) => [file.path, file]));
		const found: CodeSiteUploadFile[] = [];
		let after: string | null = null;
		for (let page = 0; page <= Math.ceil(files.length / CODE_SITE_MISSING_PATHS); page++) {
			const answer = await ask("missing", { ...version, p_after: after, p_limit: CODE_SITE_MISSING_PATHS });
			const { missing, more } = answer;
			if (!Array.isArray(missing) || missing.length > CODE_SITE_MISSING_PATHS || typeof more !== "boolean")
				throw unread("missing");
			for (const entry of missing) {
				const file = isRecord(entry) && typeof entry.path === "string" ? byPath.get(entry.path) : undefined;
				if (
					!file ||
					!isRecord(entry) ||
					entry.bytes !== file.bytes ||
					(after !== null && cOrder(file.path, after) <= 0)
				)
					throw unread("missing");
				found.push(file);
				after = file.path;
			}
			if (!more) return found;
			if (!missing.length) throw unread("missing");
		}
		throw unread("missing");
	}

	// WHY: qorpera_code_site_put locks site FOR SHARE then version FOR UPDATE and reassembles parts ORDER BY part, so concurrent batches overlap WAN RTT without deadlocks or part races.
	async #put(
		version: Record<string, unknown>,
		files: readonly CodeSiteUploadFile[],
		ask: (step: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<number> {
		const batches = planPutBatches(version, files);
		if (!batches.length) {
			signal.throwIfAborted();
			return 0;
		}
		const batchAbort = new AbortController();
		const forward = (): void => batchAbort.abort(signal.reason);
		if (signal.aborted) forward();
		else signal.addEventListener("abort", forward, { once: true });
		let next = 0;
		let sent = 0;
		let failed = false;
		let firstError: unknown;
		const worker = async (): Promise<void> => {
			while (!failed && !batchAbort.signal.aborted) {
				const index = next++;
				const batch = batches[index];
				if (!batch) return;
				const parts = batch.parts.map(({ file, part, of, start, end }) => {
					const piece = file.content.subarray(start, end);
					return {
						path: file.path,
						part,
						of,
						contentBase64: Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength).toString("base64"),
					};
				});
				try {
					const answer = await ask("put", { ...version, p_parts: { parts } }, batchAbort.signal);
					if (answer.state !== "kept" || !whole(answer.filed)) throw unread("put");
					sent += batch.bytes;
				} catch (error) {
					if (!failed) {
						failed = true;
						firstError = error;
						batchAbort.abort(error);
					}
					return;
				}
			}
		};
		try {
			const workers = Math.min(this.#putConcurrency, batches.length);
			await Promise.all(Array.from({ length: workers }, () => worker()));
		} finally {
			signal.removeEventListener("abort", forward);
		}
		if (failed) throw firstError;
		signal.throwIfAborted();
		return sent;
	}

	async #ask(step: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
		let answer: unknown;
		try {
			answer = await this.#call(`qorpera_code_site_${step}` as (typeof CODE_SITE_RPCS)[number], args, signal);
		} catch (error) {
			throw new SiteStopped(step, UPLOAD_FAILED, error);
		}
		if (!isRecord(answer) || answer.schema !== `qorpera.code-site-${step}/v1`) throw unread(step);
		if (answer.state === "lost") throw new SiteLost(step);
		if (answer.state === "refused") {
			const path = typeof answer.path === "string" ? answer.path : null;
			if (typeof answer.code === "string" && PROBLEM.test(answer.code))
				throw new SiteStopped(step, answer.code, undefined, path);
			throw unread(step);
		}
		return answer;
	}

	async #failed(
		due: Due,
		step: string,
		code: string,
		error: unknown,
		signal: AbortSignal,
		path: string | null = null,
	): Promise<"failed"> {
		this.#report({
			event: "code-site-error",
			step,
			...named(due),
			problem: code,
			...(path === null ? {} : { path }),
			...(error === undefined ? {} : { error }),
		});
		try {
			const answer = await this.#call(
				"qorpera_code_site_failed",
				{ ...this.#which(due), p_change: due.change, p_code: code },
				signal,
			);
			if (!isRecord(answer) || answer.schema !== "qorpera.code-site-failed/v1" || answer.state !== "recorded")
				throw new Error(
					isRecord(answer) && answer.state === "lost" ? "CODE_SITE_FAILED_LOST" : "CODE_SITE_FAILED_UNCONFIRMED",
				);
		} catch (failure) {
			if (!signal.aborted)
				this.#report({ event: "code-site-error", step: "failed", ...named(due), problem: code, error: failure });
		}
		return "failed";
	}

	#which(due: Due): Record<string, unknown> {
		return {
			p_owner: this.#owner,
			p_machine_id_sha256: this.#machineIdSha256,
			p_environment_id: due.target.environmentId,
			p_repository_owner: due.target.owner,
			p_name: due.target.name,
		};
	}

	#call(method: (typeof CODE_SITE_RPCS)[number], args: Record<string, unknown>, signal: AbortSignal) {
		return this.#control.call(method, args, AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]));
	}
}

function treeOf(value: { files: readonly CodeSiteUploadFile[]; manifestSha256: string }): {
	files: CodeSiteUploadFile[];
	bytes: number;
	manifestSha256: string;
} {
	if (
		!isRecord(value) ||
		!Array.isArray(value.files) ||
		typeof value.manifestSha256 !== "string" ||
		!SHA256.test(value.manifestSha256) ||
		!value.files.every(
			(file: unknown) =>
				isRecord(file) &&
				typeof file.path === "string" &&
				whole(file.bytes) &&
				typeof file.sha256 === "string" &&
				SHA256.test(file.sha256) &&
				file.content instanceof Uint8Array &&
				file.content.byteLength === file.bytes,
		)
	)
		throw new Error(READ_FAILED);
	const files = [...value.files].sort((a, b) => cOrder(a.path, b.path));
	return { files, bytes: files.reduce((sum, file) => sum + file.bytes, 0), manifestSha256: value.manifestSha256 };
}

function unread(step: string): SiteStopped {
	return new SiteStopped(step, UPLOAD_FAILED, new Error("CODE_SITE_ANSWER_UNCONFIRMED"));
}

function named(due: Due): Record<string, unknown> {
	return {
		companyId: due.target.companyId,
		environmentId: due.target.environmentId,
		repository: `${due.target.owner}/${due.target.name}`,
		change: due.change,
	};
}

interface PutPartSpec {
	readonly file: CodeSiteUploadFile;
	readonly part: number;
	readonly of: number;
	readonly start: number;
	readonly end: number;
}

interface PutBatch {
	readonly parts: readonly PutPartSpec[];
	readonly bytes: number;
}

function planPutBatches(version: Record<string, unknown>, files: readonly CodeSiteUploadFile[]): PutBatch[] {
	const envelope = jsonBytes({ ...version, p_parts: { parts: [] } });
	const batches: PutBatch[] = [];
	let parts: PutPartSpec[] = [];
	let carried = 0;
	let used = envelope;
	for (const file of files) {
		const of = Math.max(1, Math.ceil(file.bytes / CODE_SITE_PART_BYTES));
		for (let part = 0; part < of; part++) {
			const start = part * CODE_SITE_PART_BYTES;
			const end = Math.min(file.bytes, start + CODE_SITE_PART_BYTES);
			const length = end - start;
			const size = jsonBytes({ path: file.path, part, of, contentBase64: "" }) + Math.ceil(length / 3) * 4 + 1;
			if (
				parts.length &&
				(parts.length >= CODE_SITE_PUT_PARTS ||
					carried + length > CODE_SITE_PART_BYTES ||
					used + size > CODE_SITE_REQUEST_BYTES)
			) {
				batches.push({ parts, bytes: carried });
				parts = [];
				carried = 0;
				used = envelope;
			}
			if (used + size > CODE_SITE_REQUEST_BYTES)
				throw new SiteStopped("put", UPLOAD_FAILED, new Error("CODE_SITE_PART_TOO_LARGE"), file.path);
			parts.push({ file, part, of, start, end });
			carried += length;
			used += size;
		}
	}
	if (parts.length) batches.push({ parts, bytes: carried });
	return batches;
}
