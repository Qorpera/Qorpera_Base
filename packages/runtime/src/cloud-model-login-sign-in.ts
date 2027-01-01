import { constants } from "node:fs";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { UUID_PATTERN as UUID } from "@qorpera/contracts";
import type { ClaudeYearKeySignIn } from "./cloud-claude-login-reader.ts";
import { claudeYearKeyText } from "./cloud-claude-year-key.ts";
import type { NativeHarnessDriver, NativeHarnessLoginHandle } from "./cloud-native-provider-host.ts";

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_AUTH_JSON_BYTES = 32 * 1024;
export const CLAUDE_LOGIN_FILES = [".credentials.json", ".claude.json"] as const;
export const CLAUDE_LOGIN_FILES_SCHEMA = "qorpera.claude-login-files/v1";
const MAX_CLAUDE_FILE_BYTES = 16 * 1024;
const MAX_CLAUDE_FILES_BYTES = 64 * 1024;
const CODE_WAIT_MS = 25_000;
const MAX_SIGN_IN_MS = 15 * 60_000;
const SETTLED_KEEP_MS = 5 * 60_000;
const ENDED_MEMORY_MS = MAX_SIGN_IN_MS;

export type ModelLoginSignInState =
	| { readonly status: "preparing" }
	| { readonly status: "awaiting_member"; readonly interactionUrl?: string; readonly userCode?: string }
	| {
			readonly status: "completed";
			readonly authJson: string;
			readonly providerAccountReference?: string;
			readonly providerAccountEmail?: string;
	  }
	| { readonly status: "failed"; readonly reason: string };

export interface ModelLoginSignInBinding {
	readonly signInId: string;
	readonly companyId: string;
	readonly computeIdentityId: string;
	readonly capabilitySha256: string;
	readonly expiresAt: string;
	readonly harness?: "claude-code";
	readonly lasts?: "year";
}

export interface ClaudeYearKeySource {
	beginYearKey(root: string, signal: AbortSignal): Promise<ClaudeYearKeySignIn>;
}

export interface ModelLoginSignInHelper {
	beginSignIn(binding: ModelLoginSignInBinding, signal: AbortSignal): Promise<ModelLoginSignInState>;
	readSignIn(
		request: { signInId: string; companyId: string },
		signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }>;
	listCompletedSignIns(
		request: { companyId: string },
		signal: AbortSignal,
	): Promise<ReadonlyArray<{ signInId: string; capabilitySha256: string }>>;
	finishSignIn(request: { signInId: string; companyId: string }, signal: AbortSignal): Promise<void>;
	submitCode?(
		request: { signInId: string; companyId: string; code: string },
		signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }>;
}

interface Entry {
	binding: ModelLoginSignInBinding;
	root?: string;
	state: ModelLoginSignInState;
	cancel?: () => Promise<void>;
	submitCode?: (code: string) => void;
	startup?: Promise<void>;
	abortStartup: () => void;
	timer: ReturnType<typeof setTimeout>;
	changed: Promise<void>;
	notify: () => void;
	ended: boolean;
}

async function waitForChange(changed: Promise<void>, timeoutMs: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			changed,
			new Promise<void>((resolveWait) => {
				timer = setTimeout(resolveWait, timeoutMs);
				timer.unref?.();
				onAbort = () => resolveWait();
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function checkBinding(binding: ModelLoginSignInBinding): number {
	if (
		!UUID.test(binding.signInId) ||
		!UUID.test(binding.companyId) ||
		!UUID.test(binding.computeIdentityId) ||
		!SHA256.test(binding.capabilitySha256) ||
		(binding.harness !== undefined && binding.harness !== "claude-code") ||
		(binding.lasts !== undefined && (binding.lasts !== "year" || binding.harness !== "claude-code"))
	)
		throw new Error("Sign-in binding is invalid");
	const expiresAt = Date.parse(binding.expiresAt);
	if (!Number.isFinite(expiresAt)) throw new Error("Sign-in expiry is invalid");
	return expiresAt;
}

const settled = (state: ModelLoginSignInState): boolean => state.status === "completed" || state.status === "failed";

export async function claudeLoginFile(path: string): Promise<Buffer> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size > MAX_CLAUDE_FILE_BYTES) throw new Error("Claude login file is unsafe");
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

async function claudeLoginFiles(configDirectory: string): Promise<string> {
	const files: Record<string, string> = {};
	for (const name of CLAUDE_LOGIN_FILES) {
		let bytes: Buffer;
		try {
			bytes = await claudeLoginFile(join(configDirectory, name));
		} catch (error) {
			if (name !== ".credentials.json" && (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
			throw error;
		}
		try {
			if (bytes.byteLength < 2 || bytes.byteLength > MAX_CLAUDE_FILE_BYTES)
				throw new Error("Claude login file size");
			files[name] = bytes.toString("base64");
		} finally {
			bytes.fill(0);
		}
	}
	return JSON.stringify({ schema: CLAUDE_LOGIN_FILES_SCHEMA, files });
}

export class CodexSignIns implements ModelLoginSignInHelper {
	readonly #driver: Pick<NativeHarnessDriver, "beginLogin">;
	readonly #claude: boolean;
	readonly #yearKeys: ClaudeYearKeySource | undefined;
	readonly #temporaryRoot: string;
	readonly #limit: number;
	readonly #companyLimit: number;
	readonly #promptWaitMs: number;
	readonly #entries = new Map<string, Entry>();
	readonly #ended = new Map<string, number>();
	readonly #cleanups = new Set<Promise<void>>();

	constructor(options: {
		driver: Pick<NativeHarnessDriver, "beginLogin">;
		temporaryRoot: string;
		limit?: number;
		companyLimit?: number;
		promptWaitMs?: number;
		claude?: boolean;
		yearKeys?: ClaudeYearKeySource;
	}) {
		if (!isAbsolute(options.temporaryRoot) || resolve(options.temporaryRoot) !== options.temporaryRoot)
			throw new Error("Sign-in temporary root must be absolute");
		this.#driver = options.driver;
		this.#claude = options.claude ?? false;
		this.#yearKeys = options.yearKeys;
		this.#temporaryRoot = options.temporaryRoot;
		this.#limit = options.limit ?? 6;
		this.#companyLimit = options.companyLimit ?? 2;
		this.#promptWaitMs = options.promptWaitMs ?? 12_000;
	}

	async beginSignIn(binding: ModelLoginSignInBinding, signal: AbortSignal): Promise<ModelLoginSignInState> {
		const expiresAt = checkBinding(binding);
		let entry = this.#entries.get(binding.signInId);
		if (
			entry &&
			(entry.binding.companyId !== binding.companyId ||
				entry.binding.computeIdentityId !== binding.computeIdentityId ||
				entry.binding.capabilitySha256 !== binding.capabilitySha256 ||
				entry.binding.harness !== binding.harness ||
				entry.binding.lasts !== binding.lasts)
		)
			throw new Error("Sign-in belongs to another company or capability");
		if (!entry) {
			const lifetime = Math.min(expiresAt - Date.now(), MAX_SIGN_IN_MS);
			if (lifetime <= 0) return { status: "failed", reason: "sign_in_expired" };
			for (const [id, until] of this.#ended) if (until <= Date.now()) this.#ended.delete(id);
			if (this.#ended.has(binding.signInId)) return { status: "preparing" };
			const replacedCleanups: Promise<void>[] = [];
			for (const [id, other] of this.#entries) {
				if (
					other.binding.companyId === binding.companyId &&
					other.binding.computeIdentityId === binding.computeIdentityId &&
					!settled(other.state)
				) {
					const cleanup = this.#detach(id);
					if (cleanup) replacedCleanups.push(cleanup);
				}
			}
			const running = [...this.#entries.values()].filter((other) => !settled(other.state));
			if (
				running.length >= this.#limit ||
				running.filter((other) => other.binding.companyId === binding.companyId).length >= this.#companyLimit
			)
				return { status: "preparing" };
			entry = this.#start(binding, lifetime, replacedCleanups);
		}
		if (entry.state.status !== "preparing" || signal.aborted) return entry.state;
		await waitForChange(entry.changed, this.#promptWaitMs, signal);
		return entry.state;
	}

	async readSignIn(
		request: { signInId: string; companyId: string },
		_signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }> {
		const entry = this.#entries.get(request.signInId);
		if (!entry || entry.binding.companyId !== request.companyId) return { status: "unknown" };
		return entry.state;
	}

	async listCompletedSignIns(
		request: { companyId: string },
		_signal: AbortSignal,
	): Promise<ReadonlyArray<{ signInId: string; capabilitySha256: string }>> {
		return [...this.#entries.values()]
			.filter((entry) => entry.binding.companyId === request.companyId && entry.state.status === "completed")
			.map((entry) => ({ signInId: entry.binding.signInId, capabilitySha256: entry.binding.capabilitySha256 }));
	}

	async finishSignIn(request: { signInId: string; companyId: string }, _signal: AbortSignal): Promise<void> {
		const entry = this.#entries.get(request.signInId);
		if (!entry || entry.binding.companyId !== request.companyId) return;
		await this.#end(request.signInId);
	}

	async submitCode(
		request: { signInId: string; companyId: string; code: string },
		signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }> {
		const entry = this.#entries.get(request.signInId);
		if (!entry || entry.binding.companyId !== request.companyId) return { status: "unknown" };
		if (entry.binding.harness !== "claude-code" || entry.state.status !== "awaiting_member" || !entry.submitCode)
			throw new Error("Sign-in takes no code now");
		const changed = entry.changed;
		entry.submitCode(request.code);
		entry.submitCode = undefined;
		await waitForChange(changed, CODE_WAIT_MS, signal);
		return entry.state;
	}

	async close(): Promise<void> {
		for (const id of [...this.#entries.keys()]) this.#detach(id);
		while (this.#cleanups.size > 0) await Promise.allSettled([...this.#cleanups]);
	}

	#trackCleanup(cleanup: Promise<void>): void {
		this.#cleanups.add(cleanup);
		void cleanup.finally(() => {
			this.#cleanups.delete(cleanup);
		});
	}

	#start(binding: ModelLoginSignInBinding, lifetime: number, replacedCleanups: readonly Promise<void>[]): Entry {
		let notify = (): void => undefined;
		const startupAbort = new AbortController();
		const entry: Entry = {
			binding,
			state: { status: "preparing" },
			abortStartup: () => startupAbort.abort(),
			timer: setTimeout(() => void this.#end(binding.signInId), lifetime),
			changed: new Promise<void>((resolveChange) => {
				notify = resolveChange;
			}),
			notify: () => notify(),
			ended: false,
		};
		this.#entries.set(binding.signInId, entry);
		const settle = (state: ModelLoginSignInState): void => {
			if (entry.ended || this.#entries.get(binding.signInId) !== entry) return;
			entry.state = state;
			entry.notify();
			entry.changed = new Promise<void>((resolveChange) => {
				notify = resolveChange;
			});
			if (settled(state)) {
				clearTimeout(entry.timer);
				entry.timer = setTimeout(() => void this.#end(binding.signInId), SETTLED_KEEP_MS);
				if (entry.root) {
					this.#trackCleanup(
						rm(entry.root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined),
					);
				}
			}
		};
		entry.startup = (async () => {
			try {
				if (replacedCleanups.length > 0) await Promise.allSettled(replacedCleanups);
				if (entry.ended) return;
				const root = await mkdtemp(join(this.#temporaryRoot, "qorpera-sign-in-"));
				entry.root = root;
				if (entry.ended) {
					await rm(root, { recursive: true, force: true });
					return;
				}
				const claude = binding.harness === "claude-code";
				const yearKeys = binding.lasts === "year" ? this.#yearKeys : undefined;
				if ((claude && !this.#claude) || (binding.lasts === "year" && !yearKeys)) {
					settle({ status: "failed", reason: "claude_unavailable" });
					return;
				}
				const signal = AbortSignal.any([startupAbort.signal, AbortSignal.timeout(lifetime)]);
				const handle: NativeHarnessLoginHandle = yearKeys
					? await yearKeys.beginYearKey(root, signal)
					: await this.#driver.beginLogin(claude ? "claude-code" : "codex-cli", root, signal);
				entry.cancel = () => handle.cancel();
				if (claude) {
					if (!handle.submitCode) throw new Error("Claude Code takes no code");
					entry.submitCode = (code) => handle.submitCode?.(code);
				}
				if (entry.ended) {
					await handle.cancel().catch(() => undefined);
					return;
				}
				handle.prompt.then(
					(prompt) => {
						if (entry.state.status !== "preparing") return;
						if (!prompt.interactionUrl && !prompt.userCode) return;
						settle({
							status: "awaiting_member",
							...(prompt.interactionUrl ? { interactionUrl: prompt.interactionUrl } : {}),
							...(prompt.userCode ? { userCode: prompt.userCode } : {}),
						});
					},
					() => settle({ status: "failed", reason: "sign_in_no_prompt" }),
				);
				handle.completed.then(
					async (account) => {
						let authJson: string;
						try {
							authJson = yearKeys
								? claudeYearKeyText(account.yearKey ?? "")
								: claude
									? await claudeLoginFiles(join(root, "claude"))
									: await readFile(join(root, "codex", "auth.json"), "utf8");
						} catch {
							settle({ status: "failed", reason: "sign_in_no_login" });
							return;
						}
						if (Buffer.byteLength(authJson) > (claude ? MAX_CLAUDE_FILES_BYTES : MAX_AUTH_JSON_BYTES)) {
							settle({ status: "failed", reason: "sign_in_login_too_large" });
							return;
						}
						settle({
							status: "completed",
							authJson,
							...(account.providerAccountReference
								? { providerAccountReference: account.providerAccountReference }
								: {}),
							...(account.providerAccountEmail ? { providerAccountEmail: account.providerAccountEmail } : {}),
						});
					},
					() => settle({ status: "failed", reason: "sign_in_not_completed" }),
				);
			} catch {
				settle({
					status: "failed",
					reason: binding.harness === "claude-code" ? "claude_launch_failed" : "codex_launch_failed",
				});
			}
		})();
		return entry;
	}

	#detach(signInId: string): Promise<void> | undefined {
		const entry = this.#entries.get(signInId);
		if (!entry) return undefined;
		this.#entries.delete(signInId);
		this.#ended.set(signInId, Date.now() + ENDED_MEMORY_MS);
		entry.ended = true;
		clearTimeout(entry.timer);
		entry.abortStartup();
		entry.notify();
		const cleanup = (async () => {
			await entry.startup?.catch(() => undefined);
			await entry.cancel?.().catch(() => undefined);
			if (entry.root) await rm(entry.root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
		})();
		this.#trackCleanup(cleanup);
		return cleanup;
	}

	async #end(signInId: string): Promise<void> {
		await this.#detach(signInId);
	}
}
