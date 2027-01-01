import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { CLAUDE_BOX_SETPRIV } from "@qorpera/contracts";
import type { CloudActionReviewer } from "./cloud-action-review.ts";
import {
	CLAUDE_BOX_CONFIGURATION,
	CLAUDE_BOX_PATHS,
	CLAUDE_BOX_RESUME_SESSION_ID,
	CLAUDE_WARM_REVIEWER_CONCURRENCY,
	type ClaudeBoxConfiguration,
	type ClaudeBoxSpending,
	type ClaudeCodeBoxOptions,
	ClaudeCodeReviewer,
	checkClaudeCodePin,
	claudeBoxAlone,
	claudeBoxAloneCommand,
	claudeBoxEnvironment,
	claudeBoxNoChildrenFilter,
	claudeBoxSecret,
	claudeBoxStdoutLines,
	claudeBudgetArguments,
	claudeKeySpending,
	giveClaudeBoxSecret,
	killClaudeBoxChild,
	WarmClaudeReviewerPool,
	waitClaudeBoxExit,
} from "./cloud-claude-box.ts";
import type { ClaudeKeyMeter } from "./cloud-claude-key-use.ts";
import { CLOUD_CLAUDE_MCP_SERVER_NAME } from "./cloud-claude-mcp-bridge.ts";
import {
	assertNativeSocketPath,
	NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
	NATIVE_EGRESS_SOCKET_NAME,
	startNativeCodexEgress,
} from "./cloud-native-egress.ts";
import { privateDirectory, rootOwnedFile } from "./cloud-native-isolation.ts";
import {
	CLOUD_RUNTIME_CLAUDE_EFFORTS,
	CLOUD_RUNTIME_CLAUDE_MODELS,
	type CloudRuntimeClaudeEffort,
	type CloudRuntimeClaudeModel,
} from "./cloud-runtime-policy.ts";

export const CLAUDE_CONVERSATION_MAX_TURNS = 400;
export const CLAUDE_CONVERSATION_SYSTEM_MAX_BYTES = 1024 * 1024;
const TOOL_WAIT_MS = 6 * 60 * 60_000;
const REVIEWER_RETRIES = 1;
const MCP_PORT = 47_100;

export function claudeConversationSettings(): string {
	return `${JSON.stringify({
		permissions: {
			defaultMode: "bypassPermissions",
			// WHY: Claude Code can read files for a message without any tool; the sign-in lies in this box.
			deny: ["Read(//**)", "Edit(//**)", "Write(//**)"],
		},
		disableAllHooks: true,
		sandbox: { enabled: false },
	})}\n`;
}

export function claudeConversationArguments(options: {
	readonly model: CloudRuntimeClaudeModel;
	readonly effort: CloudRuntimeClaudeEffort;
	readonly spending?: ClaudeBoxSpending;
	readonly resumeSessionId?: string;
}): string[] {
	if (options.resumeSessionId !== undefined && !CLAUDE_BOX_RESUME_SESSION_ID.test(options.resumeSessionId))
		throw new Error("Invalid Claude session");
	if (!Object.hasOwn(CLOUD_RUNTIME_CLAUDE_MODELS, options.model)) throw new Error("Invalid Claude model");
	if (!CLOUD_RUNTIME_CLAUDE_EFFORTS.includes(options.effort)) throw new Error("Invalid Claude effort");
	return [
		"-p",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--include-partial-messages",
		"--verbose",
		"--permission-mode",
		"bypassPermissions",
		"--settings",
		CLAUDE_BOX_PATHS.settings,
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--mcp-config",
		CLAUDE_BOX_PATHS.mcpConfig,
		"--tools",
		"",
		"--system-prompt-file",
		CLAUDE_BOX_PATHS.systemNote,
		"--model",
		options.model,
		"--effort",
		options.effort,
		"--max-turns",
		String(CLAUDE_CONVERSATION_MAX_TURNS),
		...(options.resumeSessionId ? ["--resume", options.resumeSessionId] : []),
		...claudeBudgetArguments(options.spending?.maxBudgetUsd),
	];
}

export function claudeConversationEnvironment(
	extraCa = false,
	login: "folder" | "key" | "token" = "folder",
	spending: ClaudeBoxSpending = {},
): Record<string, string> {
	const { CLAUDE_CODE_SHELL_PREFIX: _prefix, ...environment } = claudeBoxEnvironment({
		login,
		extraCa,
		mcp: true,
		ownContextOnly: true,
		...(spending.maxRetries !== undefined ? { maxRetries: spending.maxRetries } : {}),
	});
	return {
		...environment,
		MCP_TOOL_TIMEOUT: String(TOOL_WAIT_MS),
		// WHY: without it Claude Code gives up on a tool of an HTTP server that is silent for five minutes.
		CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
		QORPERA_MCP_CONFIG: CLAUDE_BOX_PATHS.mcpConfig,
		// WHY: a request made again without streaming has no end of message, and no call runs before that.
		CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
	};
}

// WHY: without the line break Claude Code runs a message that starts with a slash as one of its own commands.
export function claudeConversationMessage(text: string): string {
	return `${JSON.stringify({
		type: "user",
		message: { role: "user", content: [{ type: "text", text: `\n${text}` }] },
	})}\n`;
}

function boxFiles(root: string) {
	return {
		home: join(root, "slot-home"),
		settings: join(root, "settings.json"),
		system: join(root, "system.md"),
		mcpConfig: join(root, "mcp-config.json"),
		passwd: join(root, "passwd"),
		group: join(root, "group"),
		noChildren: join(root, "no-children.bpf"),
	};
}

export function claudeConversationInvocation(options: {
	readonly configuration: ClaudeBoxConfiguration;
	readonly scratchRoot: string;
	readonly relayPath: string;
	readonly mcpSocketPath: string;
	readonly loginFolder: string;
	readonly onDescriptor?: "key" | "token";
	readonly spending?: ClaudeBoxSpending;
	readonly resumeSessionId?: string;
	readonly model: CloudRuntimeClaudeModel;
	readonly effort: CloudRuntimeClaudeEffort;
	readonly extraCa?: string;
}): string[] {
	const c = options.configuration;
	const f = boxFiles(options.scratchRoot);
	const readOnly: [string, string][] = [
		[options.relayPath, options.relayPath],
		[options.mcpSocketPath, CLAUDE_BOX_PATHS.mcpSocket],
		[c.binary, CLAUDE_BOX_PATHS.binary],
		[c.entryPoint, `${CLAUDE_BOX_PATHS.entryPoint}${extname(c.entryPoint)}`],
		[f.mcpConfig, CLAUDE_BOX_PATHS.mcpConfig],
		[f.settings, CLAUDE_BOX_PATHS.settings],
		[f.system, CLAUDE_BOX_PATHS.systemNote],
		...(options.extraCa ? ([[options.extraCa, CLAUDE_BOX_PATHS.extraCa]] as [string, string][]) : []),
	];
	return [
		...claudeBoxAlone({ passwd: f.passwd, group: f.group, node: c.node, noChildren: f.noChildren }),
		...readOnly.flatMap(([from, to]) => ["--ro-bind", from, to]),
		"--bind",
		options.loginFolder,
		CLAUDE_BOX_PATHS.config,
		"--bind",
		f.home,
		CLAUDE_BOX_PATHS.home,
		"--tmpfs",
		"/tmp",
		...Object.entries(
			claudeConversationEnvironment(Boolean(options.extraCa), options.onDescriptor ?? "folder", options.spending),
		).flatMap(([name, value]) => ["--setenv", name, value]),
		"--chdir",
		CLAUDE_BOX_PATHS.home,
		"--remount-ro",
		"/",
		"--",
		...claudeBoxAloneCommand(c.entryPoint, options.relayPath),
		...claudeConversationArguments(options),
	];
}

export interface ClaudeConversationBox {
	readonly lines: AsyncIterable<string>;
	readonly exited: Promise<void>;
	readonly exitCode: () => number | string | null;
	readonly overflowed: () => boolean;
	say(text: string): Promise<void>;
	close(): Promise<void>;
}

export interface ClaudeConversationBoxOptions {
	readonly configuration?: ClaudeBoxConfiguration;
	readonly scratchRoot: string;
	readonly loginFolder: string;
	readonly apiKey?: string;
	readonly yearKey?: string;
	readonly keyMeter?: ClaudeKeyMeter;
	readonly resumeSessionId?: string;
	readonly mcpSocketPath: string;
	readonly system: string;
	readonly model: CloudRuntimeClaudeModel;
	readonly effort: CloudRuntimeClaudeEffort;
	readonly attachReviewer?: (reviewer: CloudActionReviewer | undefined) => void;
	readonly signal: AbortSignal;
	readonly proof?: Pick<NonNullable<ClaudeCodeBoxOptions["proof"]>, "transport" | "extraCa" | "onReviewerFailure"> & {
		readonly onStderr?: (text: string) => void;
	};
}

export type LaunchClaudeConversationBox = (options: ClaudeConversationBoxOptions) => Promise<ClaudeConversationBox>;

export const launchClaudeConversationBox: LaunchClaudeConversationBox = async (options) => {
	const configuration = options.configuration ?? CLAUDE_BOX_CONFIGURATION;
	if (process.platform !== "linux" || !process.getuid?.())
		throw new Error("The Claude Code box needs unprivileged Linux");
	options.signal.throwIfAborted();
	for (const file of [
		configuration.binary,
		configuration.entryPoint,
		configuration.bwrap,
		configuration.node,
		CLAUDE_BOX_SETPRIV,
		...(options.proof?.extraCa ? [options.proof.extraCa] : []),
	])
		await rootOwnedFile(file);
	await checkClaudeCodePin(configuration.binary, options.signal);
	return startClaudeConversationBox({ ...options, configuration }, spawn);
};

export async function startClaudeConversationBox(
	options: ClaudeConversationBoxOptions & { readonly configuration: ClaudeBoxConfiguration },
	spawnBox: typeof spawn,
): Promise<ClaudeConversationBox> {
	const { configuration, scratchRoot, loginFolder, apiKey, yearKey } = options;
	if (apiKey !== undefined && yearKey !== undefined) throw new Error("One login pays for a conversation");
	const given = apiKey !== undefined ? { apiKey } : yearKey !== undefined ? { token: yearKey } : undefined;
	const secret = given && claudeBoxSecret(given);
	if (!options.system || Buffer.byteLength(options.system) > CLAUDE_CONVERSATION_SYSTEM_MAX_BYTES)
		throw new Error("Invalid Claude instructions");
	if (!isAbsolute(loginFolder) || loginFolder.startsWith(`${scratchRoot}/`))
		throw new Error("Invalid Claude login folder");
	claudeConversationArguments(options);
	await privateDirectory(scratchRoot);
	await privateDirectory(loginFolder);
	assertNativeSocketPath(join(scratchRoot, NATIVE_EGRESS_SOCKET_NAME), "The Claude Code box's");
	assertNativeSocketPath(options.mcpSocketPath, "The Claude Code box's MCP");
	const uid = process.getuid?.() ?? 0;
	const gid = process.getgid?.() ?? uid;
	const f = boxFiles(scratchRoot);
	const cleanups: (() => Promise<void>)[] = [];
	let child: ChildProcess | undefined;
	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			options.signal.removeEventListener("abort", stop);
			for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
		})();
		return closing;
	};
	const stop = (): void => void close();
	options.signal.addEventListener("abort", stop, { once: true });
	try {
		await mkdir(f.home, { mode: 0o700 });
		const files: [string, string, number][] = [
			[f.settings, claudeConversationSettings(), 0o400],
			[f.system, options.system, 0o400],
			[f.passwd, `claude:x:${uid}:${gid}::${CLAUDE_BOX_PATHS.home}:/bin/bash\n`, 0o400],
			[f.group, `claude:x:${gid}:\n`, 0o400],
			[
				f.mcpConfig,
				`${JSON.stringify({
					mcpServers: {
						[CLOUD_CLAUDE_MCP_SERVER_NAME]: {
							type: "http",
							url: `http://127.0.0.1:${MCP_PORT}/mcp`,
							headers: { Authorization: `Bearer ${randomBytes(32).toString("base64url")}` },
						},
					},
				})}\n`,
				0o400,
			],
		];
		for (const [path, text, mode] of files) await writeFile(path, text, { mode, flag: "wx" });
		await writeFile(f.noChildren, claudeBoxNoChildrenFilter(), { mode: 0o400, flag: "wx" });
		const relay = await startNativeCodexEgress({
			root: scratchRoot,
			signal: options.signal,
			hosts: NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
			...(options.proof?.transport ? { transport: options.proof.transport } : {}),
		});
		cleanups.push(() => relay.close());
		if (options.attachReviewer) {
			const attach = options.attachReviewer;
			const pool = new WarmClaudeReviewerPool({
				configuration,
				scratchRoot,
				relayPath: relay.path,
				login: given ?? { folder: loginFolder },
				...(options.proof ? { proof: options.proof } : {}),
				spawnBox,
				maxRetries: REVIEWER_RETRIES,
				...(options.keyMeter ? { keyMeter: options.keyMeter } : {}),
			});
			const reviewer = new ClaudeCodeReviewer(
				(input, reviewSignal) => pool.review(input, reviewSignal),
				() => pool.close(),
				CLAUDE_WARM_REVIEWER_CONCURRENCY,
			);
			attach(reviewer);
			cleanups.push(async () => {
				attach(undefined);
				await reviewer.dispose();
			});
		}
		options.signal.throwIfAborted();
		const launched = spawnBox(
			configuration.bwrap,
			claudeConversationInvocation({
				configuration,
				scratchRoot,
				relayPath: relay.path,
				mcpSocketPath: options.mcpSocketPath,
				loginFolder,
				...(given ? { onDescriptor: "token" in given ? ("token" as const) : ("key" as const) } : {}),
				...(options.keyMeter ? { spending: claudeKeySpending(options.keyMeter) } : {}),
				...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
				model: options.model,
				effort: options.effort,
				...(options.proof?.extraCa ? { extraCa: options.proof.extraCa } : {}),
			}),
			{
				cwd: scratchRoot,
				env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
				stdio: ["pipe", "pipe", "pipe", secret !== undefined ? "pipe" : "ignore"],
				detached: true,
			},
		);
		child = launched;
		if (secret !== undefined) giveClaudeBoxSecret(launched.stdio[3] as Writable, secret);
		const exited = new Promise<void>((resolve) => {
			launched.once("error", () => resolve());
			launched.once("close", () => resolve());
		});
		cleanups.push(async () => {
			killClaudeBoxChild(child);
			await waitClaudeBoxExit(exited);
		});
		const stdin = launched.stdin as Writable;
		stdin.on("error", () => undefined);
		const stderr = launched.stderr as Readable;
		stderr.setEncoding("utf8");
		stderr.on("data", (text: string) => options.proof?.onStderr?.(text));
		const stdout = launched.stdout as Readable;
		stdout.setEncoding("utf8");
		let overflowed = false;
		return {
			lines: claudeBoxStdoutLines(stdout as AsyncIterable<string>, undefined, () => {
				overflowed = true;
				void close();
			}),
			exited,
			exitCode: () => launched.exitCode ?? launched.signalCode,
			overflowed: () => overflowed,
			say: (text) =>
				new Promise<void>((resolve, reject) => {
					if (stdin.destroyed || stdin.writableEnded) {
						reject(new Error("Claude Code no longer listens"));
						return;
					}
					stdin.write(claudeConversationMessage(text), (error) => (error ? reject(error) : resolve()));
				}),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
