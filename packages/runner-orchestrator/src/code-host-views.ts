import { setTimeout as delay } from "node:timers/promises";
import { type CloudCodingRepository, isUuid, parseCloudCodingRepository } from "@qorpera/contracts";
import type { CodeHostLease, LxdCodeHosts } from "./code-host.ts";
import {
	type CodeHostCommandResult,
	type CodeHostGcBlock,
	type CodeHostJob,
	CodeHostJobFailure,
	type CodeHostLayout,
	type CodeHostShell,
	exportCodeBranch,
} from "./code-host-jobs.ts";
import { attachCodeSession, type CodeAreaBroker, type CodeSessionAttached } from "./code-host-seed.ts";
import type { LxdInstanceExecPipeClient } from "./lxd-client.ts";

export const CODE_HOST_RPCS = [
	"qorpera_folder_view_open",
	"qorpera_folder_view_close",
	"qorpera_folder_git_gc_begin",
	"qorpera_folder_git_gc_end",
] as const;

export interface CodeHostControl {
	call(method: (typeof CODE_HOST_RPCS)[number], args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export const CODE_HOST_LAYOUT: Readonly<CodeHostLayout> = Object.freeze({
	companyRoot: "/company",
	scratchRoot: "/var/lib/qorpera-code-host",
	git: "/usr/local/bin/git",
});

const RUN = "/run/qorpera-code-host";
const UNIT = "qorpera-code-host-folder.service";
const FOLDER = "/opt/qorpera-folder/qorpera-folder";
const CONNECT = "vsock:2:5250";
const ENV = Object.freeze({ PATH: "/usr/sbin:/usr/bin" });
const PASS = /^[A-Za-z0-9_-]{43}$/;
const STDERR_TAIL_BYTES = 64 * 1024;
const PUBLISH_OUTPUT_BYTES = 64 * 1024 ** 2;

export const CODE_HOST_FOLDER_CLEAN = `set -u
u=${UNIT}
if [ "$(systemctl show --property=LoadState --value -- "$u")" != not-found ]; then
	systemctl stop -- "$u" || exit 1
	systemctl reset-failed -- "$u" 2>/dev/null || true
fi
n=0
while mountpoint -q /company; do
	n=$((n + 1))
	[ "$n" -le 8 ] || exit 1
	umount -l /company || exit 1
done
rm -rf --one-file-system ${RUN}`;
export const CODE_HOST_VIEW_WRITE = `umask 077 && mkdir -m 0700 -- ${RUN} && cat > ${RUN}/view.json`;
export const CODE_HOST_FOLDER_STATE = `printf 'Mount=%s\\n' "$(findmnt -rn -o FSTYPE,SOURCE --mountpoint /company | tail -n 1)"
systemctl show --property=ActiveState,Result,ExecMainCode,ExecMainStatus -- ${UNIT}`;
export const CODE_HOST_FOLDER_START: readonly string[] = Object.freeze([
	"/usr/bin/systemd-run",
	`--unit=${UNIT}`,
	"--quiet",
	"--property=Type=exec",
	"--property=KillMode=mixed",
	"--property=TimeoutStopSec=20s",
	"--",
	FOLDER,
	"mount",
	"--view-file",
	`${RUN}/view.json`,
	"--mountpoint",
	"/company",
	"--state-dir",
	`${RUN}/state`,
	"--connect",
	CONNECT,
]);
export const CODE_HOST_FOLDER_PUBLISH: readonly string[] = Object.freeze([
	FOLDER,
	"publish",
	"--view-file",
	`${RUN}/view.json`,
	"--state-dir",
	`${RUN}/state`,
	"--json",
	"--connect",
	CONNECT,
]);

export type CodeHostViewEvent = {
	event: "code-host-view-error";
	step: "clean" | "close";
	project: string;
	error: unknown;
};

export interface CodeHostJobsOptions {
	hosts: Pick<LxdCodeHosts, "use"> & Partial<Pick<LxdCodeHosts, "isRunning" | "onBeforeStop">>;
	client: LxdInstanceExecPipeClient;
	control: CodeHostControl;
	log?: (event: CodeHostViewEvent) => void;
	mountWaitMs?: number;
	publishWaitMs?: number;
	cleanMs?: number;
	callMs?: number;
	pollMs?: number;
	warmViewIdleMs?: number;
}

interface View {
	readonly environmentId: string;
	readonly viewId: string;
	readonly pass: string;
}

interface WarmView {
	readonly companyId: string;
	readonly environmentId: string;
	readonly host: CodeHostLease;
	readonly view: View;
	timer: ReturnType<typeof setTimeout> | undefined;
}

const DEFAULT_WARM_VIEW_IDLE_MS = 60_000;

export type CodeHostPublishAnswer =
	| { answer: "saved" }
	| { answer: "refused" | "waiting"; detail: string }
	| { answer: "closed" | "unanswered" };

export function lxdCodeHostShell(
	client: LxdInstanceExecPipeClient,
	host: Pick<CodeHostLease, "project" | "name">,
): CodeHostShell {
	return {
		async run(command, signal): Promise<CodeHostCommandResult> {
			const result = await client.execInstancePipe(
				host.project,
				host.name,
				{
					command: command.argv,
					environment: command.env,
					cwd: command.cwd,
					...(command.stdin === undefined ? {} : { stdin: command.stdin }),
					...(command.onStdout === undefined ? {} : { stdout: command.onStdout }),
					maxStdoutBytes: command.maximumOutputBytes,
					stderrTailBytes: STDERR_TAIL_BYTES,
				},
				signal,
			);
			return { status: result.exitCode, stdout: result.stdout, stderr: result.stderrTail.toString("utf8") };
		},
	};
}

export interface CodeHostSession {
	companyId: string;
	environmentId: string;
	repository: CloudCodingRepository;
	workerId: string;
	baseSha: string;
}

export interface CodeHostJobOptions {
	yields?: boolean;
	readOnly?: boolean;
}

export class CodeHostJobs {
	readonly #hosts: CodeHostJobsOptions["hosts"];
	readonly #client: LxdInstanceExecPipeClient;
	readonly #control: CodeHostControl;
	readonly #log: (event: CodeHostViewEvent) => void;
	readonly #mountWaitMs: number;
	readonly #publishWaitMs: number;
	readonly #cleanMs: number;
	readonly #callMs: number;
	readonly #pollMs: number;
	readonly #warmViewIdleMs: number;
	readonly #tails = new Map<string, Promise<void>>();
	readonly #yielding = new Map<string, Set<AbortController>>();
	readonly #warmViews = new Map<string, WarmView>();
	readonly #pendingCloses = new Set<Promise<void>>();
	readonly #unsubscribeBeforeStop: (() => void) | undefined;
	#closed = false;

	constructor(options: CodeHostJobsOptions) {
		this.#hosts = options.hosts;
		this.#client = options.client;
		this.#control = options.control;
		this.#log = options.log ?? (() => undefined);
		this.#mountWaitMs = options.mountWaitMs ?? 40_000;
		this.#publishWaitMs = options.publishWaitMs ?? 60_000;
		this.#cleanMs = options.cleanMs ?? 60_000;
		this.#callMs = options.callMs ?? 10_000;
		this.#pollMs = options.pollMs ?? 200;
		this.#warmViewIdleMs = options.warmViewIdleMs ?? DEFAULT_WARM_VIEW_IDLE_MS;
		if (
			![this.#mountWaitMs, this.#publishWaitMs, this.#cleanMs, this.#callMs, this.#pollMs].every(
				(ms) => Number.isSafeInteger(ms) && ms >= 1 && ms <= 3_600_000,
			) ||
			!Number.isSafeInteger(this.#warmViewIdleMs) ||
			this.#warmViewIdleMs < 0 ||
			this.#warmViewIdleMs > 3_600_000
		)
			throw new Error("INVALID_CODE_HOST_JOBS");
		this.#unsubscribeBeforeStop = this.#hosts.onBeforeStop?.((companyId) => this.#onHostStopped(companyId));
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#unsubscribeBeforeStop?.();
		for (const warm of this.#warmViews.values()) {
			if (warm.timer) clearTimeout(warm.timer);
			warm.timer = undefined;
		}
		const companies = new Set<string>([...this.#warmViews.keys(), ...this.#tails.keys()]);
		await Promise.allSettled(
			[...companies].map(async (companyId) => {
				const yielding = new AbortController();
				const timeout = AbortSignal.timeout(this.#cleanMs);
				const signal = AbortSignal.any([yielding.signal, timeout]);
				let done: (() => void) | undefined;
				try {
					done = await this.#turn(companyId, signal, yielding);
					const warm = this.#takeWarm(companyId);
					if (warm) await this.#teardownWarm(warm, timeout);
				} catch {
					const warm = this.#takeWarm(companyId);
					if (warm) await this.#closeView(warm.host, warm.view);
				} finally {
					done?.();
				}
			}),
		);
		while (this.#pendingCloses.size > 0) await Promise.allSettled([...this.#pendingCloses]);
	}

	async run<T>(
		companyId: string,
		environmentId: string,
		signal: AbortSignal,
		job: (job: CodeHostJob, gc: CodeHostGcBlock) => Promise<T>,
		options: CodeHostJobOptions = {},
	): Promise<T> {
		if (
			!isUuid(companyId) ||
			!isUuid(environmentId) ||
			![undefined, false, true].includes(options?.yields) ||
			![undefined, false, true].includes(options?.readOnly)
		)
			throw new Error("INVALID_CODE_HOST_JOB");
		const readOnly = options?.readOnly === true;
		const yielding = options?.yields ? new AbortController() : undefined;
		const until = yielding ? AbortSignal.any([signal, yielding.signal]) : signal;
		try {
			const done = await this.#turn(companyId, until, yielding);
			try {
				return await this.#hosts.use(companyId, until, (host) =>
					this.#run(host, environmentId, until, job, yielding && { yielding, caller: signal }, readOnly),
				);
			} finally {
				done();
			}
		} catch (error) {
			if (yielding?.signal.aborted && !signal.aborted) throw yielding.signal.reason;
			throw error;
		}
	}

	async attach(value: CodeHostSession, broker: CodeAreaBroker, signal: AbortSignal): Promise<CodeSessionAttached> {
		const { companyId, environmentId, repository, workerId, baseSha } = sessionOf(value);
		return await this.run(companyId, environmentId, signal, (job) =>
			attachCodeSession(job, { repository, workerId, baseSha }, broker),
		);
	}

	async export(
		value: CodeHostSession & { headSha: string },
		options: { maximumBytes: number },
		signal: AbortSignal,
	): Promise<{ headSha: string; bundle: Buffer | null }> {
		const { companyId, environmentId, repository, workerId, baseSha, headSha } = sessionOf(value, true);
		return await this.run(companyId, environmentId, signal, (job) =>
			exportCodeBranch(job, { repository, workerId, baseSha, headSha }, options),
		);
	}

	async #turn(companyId: string, signal: AbortSignal, yielding?: AbortController): Promise<() => void> {
		const before = this.#tails.get(companyId) ?? Promise.resolve();
		if (!signal.aborted && !yielding)
			for (const other of this.#yielding.get(companyId) ?? [])
				other.abort(new CodeHostJobFailure("CODE_HOST_JOB_YIELDED", "another job of the company joined the line"));
		let leave!: () => void;
		const mine = new Promise<void>((resolve) => {
			leave = resolve;
		});
		if (yielding)
			this.#yielding.set(companyId, (this.#yielding.get(companyId) ?? new Set<AbortController>()).add(yielding));
		const done = () => {
			if (yielding) this.#yielded(companyId, yielding);
			leave();
		};
		const tail = before.then(() => mine);
		this.#tails.set(companyId, tail);
		void tail.then(() => {
			if (this.#tails.get(companyId) === tail) this.#tails.delete(companyId);
		});
		try {
			await waitFor(before, signal);
		} catch (error) {
			done();
			throw error;
		}
		return done;
	}

	#yielded(companyId: string, yielding: AbortController): void {
		const yields = this.#yielding.get(companyId);
		if (yields?.delete(yielding) && yields.size === 0) this.#yielding.delete(companyId);
	}

	async #run<T>(
		host: CodeHostLease,
		environmentId: string,
		signal: AbortSignal,
		job: (job: CodeHostJob, gc: CodeHostGcBlock) => Promise<T>,
		yields?: { yielding: AbortController; caller: AbortSignal },
		readOnly = false,
	): Promise<T> {
		const shell = lxdCodeHostShell(this.#client, host);
		const prior = this.#takeWarm(host.companyId);
		let view: View | undefined;
		if (prior) {
			if (prior.environmentId === environmentId && (await this.#verifyWarm(shell, signal))) {
				view = prior.view;
			} else {
				await this.#teardownView(shell, host, prior.view);
			}
		}
		if (!view) {
			await this.#clean(shell, AbortSignal.any([signal, AbortSignal.timeout(this.#cleanMs)])).catch(
				(error: unknown) => {
					signal.throwIfAborted();
					throw error;
				},
			);
			view = await this.#open(environmentId, signal);
		}
		let failure: { error: unknown } | undefined, result: T | undefined;
		try {
			if (!prior || view !== prior.view) await this.#mount(shell, view, signal);
			result = await job({ shell, layout: CODE_HOST_LAYOUT, signal }, this.#gcBlock(view));
			if (yields) {
				yields.yielding.signal.throwIfAborted();
				this.#yielded(host.companyId, yields.yielding);
			}
			if (!readOnly) {
				const published = await this.#publish(shell, yields?.caller ?? signal);
				if (published.answer === "closed") throw new CodeHostJobFailure("CODE_HOST_VIEW_CLOSED", "the view closed");
				if (published.answer === "refused")
					throw new CodeHostJobFailure("CODE_HOST_PUBLISH_REFUSED", published.detail);
				if (published.answer === "waiting")
					throw new CodeHostJobFailure(
						"CODE_HOST_PUBLISH_UNANSWERED",
						published.detail || "the node did not prove the publish complete",
					);
				if (published.answer === "unanswered")
					throw new CodeHostJobFailure("CODE_HOST_PUBLISH_UNANSWERED", "the node did not answer the publish");
			}
		} catch (error) {
			failure = { error };
		}
		if (!failure && this.#warmViewIdleMs > 0 && !this.#closed) {
			await this.#storeWarm(host, view);
			return result as T;
		}
		await this.#teardownView(shell, host, view);
		if (failure) throw failure.error;
		return result as T;
	}

	#takeWarm(companyId: string): WarmView | undefined {
		const warm = this.#warmViews.get(companyId);
		if (!warm) return undefined;
		this.#warmViews.delete(companyId);
		if (warm.timer) clearTimeout(warm.timer);
		warm.timer = undefined;
		return warm;
	}

	#trackClose(work: Promise<void>): void {
		const tracked = work.finally(() => {
			this.#pendingCloses.delete(tracked);
		});
		this.#pendingCloses.add(tracked);
	}

	#onHostStopped(companyId: string): void {
		const warm = this.#takeWarm(companyId);
		if (!warm) return;
		this.#trackClose(this.#closeView(warm.host, warm.view));
	}

	async #storeWarm(host: CodeHostLease, view: View): Promise<void> {
		const prior = this.#takeWarm(host.companyId);
		if (prior) await this.#closeView(prior.host, prior.view);
		const warm: WarmView = {
			companyId: host.companyId,
			environmentId: view.environmentId,
			host,
			view,
			timer: undefined,
		};
		warm.timer = setTimeout(() => {
			void this.#evictIdle(host.companyId, view.viewId);
		}, this.#warmViewIdleMs);
		warm.timer.unref?.();
		this.#warmViews.set(host.companyId, warm);
	}

	async #verifyWarm(shell: CodeHostShell, signal: AbortSignal): Promise<boolean> {
		const bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.min(this.#mountWaitMs, this.#callMs))]);
		try {
			const state = await this.#ok(shell, ["/usr/bin/sh", "-c", CODE_HOST_FOLDER_STATE], bounded);
			const fields = new Map(
				state.stdout
					.toString("utf8")
					.split("\n")
					.filter((line) => line.includes("="))
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
			);
			const active = fields.get("ActiveState");
			if (
				active !== "active" ||
				!["fuse qorpera-company", "fuse.qorpera qorpera-company"].includes(fields.get("Mount") ?? "")
			)
				return false;
			const refresh = await this.#publish(shell, bounded);
			return refresh.answer === "saved";
		} catch {
			signal.throwIfAborted();
			return false;
		}
	}

	async #evictIdle(companyId: string, viewId: string): Promise<void> {
		const yielding = new AbortController();
		let done: (() => void) | undefined;
		try {
			done = await this.#turn(companyId, yielding.signal, yielding);
			const current = this.#warmViews.get(companyId);
			if (!current || current.view.viewId !== viewId) return;
			this.#takeWarm(companyId);
			await this.#teardownWarm(current, yielding.signal);
		} catch {
			return;
		} finally {
			done?.();
		}
	}

	async #teardownWarm(warm: WarmView, signal?: AbortSignal): Promise<void> {
		if (this.#hosts.isRunning?.(warm.companyId) !== false) {
			const bounded = signal
				? AbortSignal.any([signal, AbortSignal.timeout(this.#cleanMs)])
				: AbortSignal.timeout(this.#cleanMs);
			await this.#hosts
				.use(warm.companyId, bounded, async (host) => {
					const shell = lxdCodeHostShell(this.#client, host);
					await this.#clean(shell, AbortSignal.timeout(this.#cleanMs)).catch((error: unknown) =>
						this.#log({ event: "code-host-view-error", step: "clean", project: host.project, error }),
					);
				})
				.catch((error: unknown) => {
					if (!signal?.aborted) {
						this.#log({ event: "code-host-view-error", step: "clean", project: warm.host.project, error });
					}
				});
		}
		await this.#closeView(warm.host, warm.view);
	}

	async #teardownView(shell: CodeHostShell, host: CodeHostLease, view: View): Promise<void> {
		await this.#clean(shell, AbortSignal.timeout(this.#cleanMs)).catch((error: unknown) =>
			this.#log({ event: "code-host-view-error", step: "clean", project: host.project, error }),
		);
		await this.#closeView(host, view);
	}

	async #closeView(host: CodeHostLease, view: View): Promise<void> {
		await this.#control
			.call(
				"qorpera_folder_view_close",
				{ p_view_id: view.viewId, p_pass: view.pass },
				AbortSignal.timeout(this.#callMs),
			)
			.catch((error: unknown) =>
				this.#log({ event: "code-host-view-error", step: "close", project: host.project, error }),
			);
	}

	async #open(environmentId: string, signal: AbortSignal): Promise<View> {
		let answer: unknown;
		try {
			answer = await this.#call(
				"qorpera_folder_view_open",
				{ p_environment_id: environmentId, p_opener: { kind: "platform" }, p_kind: "code_host", p_anchor: {} },
				signal,
			);
		} catch (error) {
			signal.throwIfAborted();
			throw new CodeHostJobFailure("CODE_HOST_VIEW_UNAVAILABLE", error instanceof Error ? error.message : "");
		}
		const { schema, viewId, pass } = isRecord(answer) ? answer : {};
		if (schema !== "qorpera.folder-view/v1" || !isUuid(viewId) || typeof pass !== "string" || !PASS.test(pass))
			throw new CodeHostJobFailure("CODE_HOST_VIEW_UNAVAILABLE", "the core's answer is not a view");
		return { environmentId, viewId, pass };
	}

	#gcBlock(view: View): CodeHostGcBlock {
		const args = (repository: string) => ({
			p_environment_id: view.environmentId,
			p_actor: { kind: "view", viewId: view.viewId, pass: view.pass },
			p_repository: repository,
		});
		return {
			begin: async (repository, signal) => {
				const answer = await this.#call("qorpera_folder_git_gc_begin", args(repository), signal);
				if (isRecord(answer) && answer.schema === "qorpera.folder-git-gc/v1") {
					if (answer.state === "busy") return { state: "busy" };
					if (answer.state === "blocking" && Number.isSafeInteger(answer.held) && (answer.held as number) >= 0)
						return { state: "blocking", held: answer.held as number };
				}
				throw new CodeHostJobFailure("CODE_HOST_GC_UNANSWERED", "the core's answer is not a gc block");
			},
			end: async (repository, signal) => {
				const answer = await this.#call("qorpera_folder_git_gc_end", args(repository), signal);
				if (!isRecord(answer) || answer.schema !== "qorpera.folder-git-gc/v1" || answer.state !== "ended")
					throw new CodeHostJobFailure("CODE_HOST_GC_UNANSWERED", "the core's answer is not a gc end");
			},
		};
	}

	async #mount(shell: CodeHostShell, view: View, signal: AbortSignal): Promise<void> {
		const deadline = AbortSignal.timeout(this.#mountWaitMs),
			bounded = AbortSignal.any([signal, deadline]);
		const unavailable = () =>
			new CodeHostJobFailure("CODE_HOST_FOLDER_UNAVAILABLE", "the folder program did not mount the view");
		try {
			await this.#ok(
				shell,
				["/usr/bin/sh", "-c", CODE_HOST_VIEW_WRITE],
				bounded,
				Buffer.from(JSON.stringify({ environmentId: view.environmentId, viewId: view.viewId, pass: view.pass })),
			);
			await this.#ok(shell, CODE_HOST_FOLDER_START, bounded);
			for (;;) {
				const state = await this.#ok(shell, ["/usr/bin/sh", "-c", CODE_HOST_FOLDER_STATE], bounded);
				const fields = new Map(
					state.stdout
						.toString("utf8")
						.split("\n")
						.filter((line) => line.includes("="))
						.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
				);
				const active = fields.get("ActiveState");
				if (
					active === "active" &&
					["fuse qorpera-company", "fuse.qorpera qorpera-company"].includes(fields.get("Mount") ?? "")
				)
					return;
				if (
					active === "failed" &&
					fields.get("Result") === "exit-code" &&
					fields.get("ExecMainCode") === "1" &&
					fields.get("ExecMainStatus") === "3"
				)
					throw new CodeHostJobFailure("CODE_HOST_VIEW_CLOSED", "the node closed or refused the view");
				if (active === "failed" || active === "inactive")
					throw new CodeHostJobFailure("CODE_HOST_FOLDER_FAILED", "the folder program stopped before it mounted");
				if (deadline.aborted) throw unavailable();
				await delay(this.#pollMs, undefined, { signal: bounded });
			}
		} catch (error) {
			signal.throwIfAborted();
			if (deadline.aborted && !(error instanceof CodeHostJobFailure)) throw unavailable();
			throw error;
		}
	}

	// WHY: Never retry an unanswered publish; its boundary may have already settled a conflict so a retry would falsely report exit 0.
	async #publish(shell: CodeHostShell, signal: AbortSignal): Promise<CodeHostPublishAnswer> {
		const until = Date.now() + this.#publishWaitMs;
		for (;;) {
			let answer: CodeHostPublishAnswer;
			try {
				const result = await shell.run(
					{ argv: CODE_HOST_FOLDER_PUBLISH, env: ENV, cwd: "/", maximumOutputBytes: PUBLISH_OUTPUT_BYTES },
					AbortSignal.any([signal, AbortSignal.timeout(Math.max(until - Date.now(), 1))]),
				);
				answer = codeHostPublishAnswer(result.status, result.stdout);
			} catch {
				signal.throwIfAborted();
				return { answer: "unanswered" };
			}
			if (answer.answer !== "waiting" || Date.now() + this.#pollMs * 5 >= until) return answer;
			await delay(this.#pollMs * 5, undefined, { signal });
		}
	}

	async #clean(shell: CodeHostShell, signal: AbortSignal): Promise<void> {
		let result: CodeHostCommandResult;
		try {
			result = await shell.run(
				{ argv: ["/usr/bin/sh", "-c", CODE_HOST_FOLDER_CLEAN], env: ENV, cwd: "/", maximumOutputBytes: 64 * 1024 },
				signal,
			);
		} catch (error) {
			throw new CodeHostJobFailure("CODE_HOST_FOLDER_UNCLEAN", error instanceof Error ? error.message : "");
		}
		if (result.status !== 0) throw new CodeHostJobFailure("CODE_HOST_FOLDER_UNCLEAN", result.stderr.slice(-2000));
	}

	async #ok(
		shell: CodeHostShell,
		argv: readonly string[],
		signal: AbortSignal,
		stdin?: Uint8Array,
	): Promise<CodeHostCommandResult> {
		const result = await shell.run(
			{ argv, env: ENV, cwd: "/", ...(stdin ? { stdin } : {}), maximumOutputBytes: 64 * 1024 },
			signal,
		);
		if (result.status !== 0) throw new CodeHostJobFailure("CODE_HOST_FOLDER_FAILED", result.stderr.slice(-2000));
		return result;
	}

	#call(
		method: (typeof CODE_HOST_RPCS)[number],
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#control.call(method, args, AbortSignal.any([signal, AbortSignal.timeout(this.#callMs)]));
	}
}

const RETRYABLE_NOT_APPLIED_REASONS = new Set([
	"the save did not get through yet",
	"the boundary split reached its batch limit; remaining changes stay pending",
]);

// WHY: Exit 4 whose unsaved paths are all transient waiting or retryable not_applied must retry in #publish instead of failing permanently.
function isRetryablePublishEntry(entry: { outcome: string; reason?: string }): boolean {
	if (entry.outcome === "waiting") return true;
	return (
		entry.outcome === "not_applied" &&
		typeof entry.reason === "string" &&
		RETRYABLE_NOT_APPLIED_REASONS.has(entry.reason)
	);
}

export function codeHostPublishAnswer(status: number, stdout: Buffer): CodeHostPublishAnswer {
	if (status === 3) return { answer: "closed" };
	let report: unknown;
	try {
		const text = new TextDecoder("utf8", { fatal: true }).decode(stdout);
		report = /^[^\n]+\n?$/.test(text) ? JSON.parse(text) : undefined;
	} catch {
		return { answer: "unanswered" };
	}
	if (
		!isRecord(report) ||
		!Array.isArray(report.paths) ||
		!report.paths.every(
			(entry) =>
				isRecord(entry) &&
				typeof entry.path === "string" &&
				typeof entry.outcome === "string" &&
				(entry.reason === undefined || entry.reason === null || typeof entry.reason === "string"),
		)
	)
		return { answer: "unanswered" };
	const refused = report.refused === undefined || report.refused === null ? undefined : String(report.refused);
	const unsaved = (report.paths as { path: string; outcome: string; reason?: string | null }[]).filter(
		(entry) => entry.outcome !== "saved",
	);
	const detail = () =>
		[
			...(refused === undefined ? [] : [`refused: ${refused.slice(0, 200)}`]),
			...unsaved.slice(0, 20).map((entry) => {
				const reason =
					typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim().slice(0, 120) : "";
				return reason ? `${entry.path}: ${entry.outcome} (${reason})` : `${entry.path}: ${entry.outcome}`;
			}),
			...(unsaved.length > 20 ? [`and ${unsaved.length - 20} more`] : []),
		].join(", ");
	const allRetryable = () =>
		unsaved.every((entry) =>
			isRetryablePublishEntry({
				outcome: entry.outcome,
				...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
			}),
		);
	if (status === 0 && refused === undefined && unsaved.length === 0) return { answer: "saved" };
	if (status === 4 && (refused !== undefined || unsaved.length > 0)) {
		if (refused === undefined && unsaved.length > 0 && allRetryable()) {
			return { answer: "waiting", detail: detail() };
		}
		return { answer: "refused", detail: detail() };
	}
	if (status === 1)
		return {
			answer: refused !== undefined || !allRetryable() ? "refused" : "waiting",
			detail: detail(),
		};
	return { answer: "unanswered" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SESSION_KEYS = ["baseSha", "companyId", "environmentId", "repository", "workerId"];
const SHA = /^[0-9a-f]{40}$/;

function sessionOf<T extends CodeHostSession>(value: T, head = false): T {
	const isSha = (commit: unknown) => typeof commit === "string" && SHA.test(commit);
	if (
		!isRecord(value) ||
		Object.keys(value).sort().join() !== [...SESSION_KEYS, ...(head ? ["headSha"] : [])].sort().join() ||
		!isUuid(value.workerId) ||
		!isSha(value.baseSha) ||
		(head && !isSha(value.headSha))
	)
		throw new Error("INVALID_CODE_HOST_JOB");
	return { ...value, repository: parseCloudCodingRepository(value.repository) } as T;
}

function waitFor(promise: Promise<void>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void promise.then(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		});
	});
}
