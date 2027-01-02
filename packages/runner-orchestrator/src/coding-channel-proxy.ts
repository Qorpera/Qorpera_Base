import { randomBytes, randomUUID } from "node:crypto";
import { CLOUD_MACHINE_HOME, CODING_GUEST, isRecord, UUID_PATTERN } from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import {
	type CodingCommandSecretMask,
	type CodingCommandSecrets,
	type CodingResolvedSecrets,
	CodingSessionRefused,
} from "./coding-command-secrets.ts";
import type { CodingFolderControl } from "./coding-folder-control.ts";
import { type CodingHostPrepared, codingFolderGitEnvironment, validGuestUid } from "./coding-host-utils.ts";
import { type LxdCodingMachineBinding, lxdCodingMachineName } from "./coding-machine.ts";
import type { CodingUnsavedWords } from "./coding-unsaved-files.ts";
import type { LxdInstanceExecPipeClient } from "./lxd-client.ts";
import { LINE_PIPE_BYTES, LinePipe, sftpBytes, sftpLines } from "./machine-exec-server.ts";
import { HomeOutputGate } from "./machine-home-folder.ts";

export const CODING_MACHINE_CHANNEL = Object.freeze({
	codex: "/opt/qorpera-coding/codex",
	codexSha256: CLOUD_MACHINE_HOME.codexSha256,
	sftpServer: CLOUD_MACHINE_HOME.sftpServer,
	unitPrefix: "qorpera-coding-ch-",
	resolvConf: "/run/systemd/resolve/resolv.conf",
});

const CODING_CHANNEL_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; ' +
	"worker=$1; uid=$2; make_codex=$3; shift 3; " +
	`user_file="${CODING_GUEST.state}/sessions/$worker/user.json"; ` +
	'[ -f "$user_file" ] || exit 94; ' +
	'awk -v u="$uid" \'BEGIN { all = "" } { gsub(/[[:space:]]/, ""); all = all $0 } END { ok = (index(all, "\\"uid\\":" u ",") || index(all, "\\"uid\\":" u "}")) && (index(all, "\\"gid\\":" u ",") || index(all, "\\"gid\\":" u "}")); exit(ok ? 0 : 1) }\' "$user_file" || exit 94; ' +
	'/usr/bin/systemctl is-active --quiet "qorpera-folder-$worker.service" || exit 96; ' +
	`awk -v m="${CODING_GUEST.folder}/mounts/$worker" 'BEGIN { ok = 0 } { sep = 0; for (i = 1; i <= NF; i++) if ($i == "-") { sep = i; break } if ($5 == m) ok = (sep > 0 && ($(sep+1) == "fuse" || $(sep+1) == "fuse.qorpera") && $(sep+2) == "qorpera-company") ? 1 : 0 } END { exit(ok ? 0 : 1) }' /proc/self/mountinfo || exit 96; ` +
	'if [ "$make_codex" = 1 ]; then /usr/bin/install -d -m 0700 -o "$uid" -g "$uid" "/home/qorpera-$uid/.codex" || exit 95; fi; ' +
	'if [ -e /run/systemd/resolve/resolv.conf ]; then cmd=$1; shift; exec "$cmd" --property=BindReadOnlyPaths=/run/systemd/resolve/resolv.conf:/etc/resolv.conf "$@"; fi; ' +
	'exec "$@"';
const CODING_CHANNEL_CODEX_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; [ -f "$1" ] || exit 98; exec /usr/bin/sha256sum -- "$1"';
const CODING_CHANNEL_SFTP_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; [ -x "$1" ] || exit 98';
const CODING_CHANNEL_HASH_MS = 60_000;
const CODING_CHANNEL_BOUNDARY_MS = 15_000;
const CODING_CHANNEL_CLOSE_BOUNDARY_MS = 5_000;
const CODING_CHANNEL_RELEASE_SPACING_MS = 200;
const CODING_CHANNEL_RELEASE_BURST = 4;
const CODING_CHANNEL_SFTP_RELEASE_SPACING_MS = 0;
const CODING_CHANNEL_RELEASE_TRIES = 3;
const CODING_CHANNEL_OUTPUT_WAIT_BYTES = 16 * 1024 * 1024;
const CODING_CHANNEL_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const CODING_CHANNEL_CLIENT_ENV = new Set([
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_SESSION_ID",
	"GIT_EDITOR",
	"TERM",
	"COLUMNS",
]);
const CODING_CHANNEL_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function codingSessionChannelEnvironment(uid: number): Record<string, string> {
	const user = `qorpera-${uid}`;
	const runtime = `/run/user/${uid}`;
	return {
		HOME: `/home/${user}`,
		USER: user,
		LOGNAME: user,
		SHELL: "/bin/bash",
		PATH: CODING_CHANNEL_PATH,
		LANG: "C.UTF-8",
		TZ: "UTC",
		NO_COLOR: "1",
		TMPDIR: "/tmp",
		CODEX_HOME: `/home/${user}/.codex`,
		XDG_RUNTIME_DIR: runtime,
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
		DOCKER_HOST: `unix://${runtime}/docker.sock`,
	};
}

export function codingMachineChannelCommand(input: {
	readonly bootId: string;
	readonly workerId: string;
	readonly uid: number;
	readonly cwd: string;
	readonly channel: string;
	readonly kind?: "exec" | "sftp";
}): string[] {
	const kind = input.kind ?? "exec";
	if (
		!UUID_PATTERN.test(input.bootId) ||
		!UUID_PATTERN.test(input.workerId) ||
		validGuestUid(input.uid) === null ||
		!/^\/[^\0]*$/.test(input.cwd) ||
		!/^[0-9a-f]{8,32}$/.test(input.channel) ||
		(kind !== "exec" && kind !== "sftp")
	)
		throw new Error("CODING_CHANNEL_COMMAND_INVALID");
	const worker = input.workerId.replaceAll("-", "").toLowerCase();
	const baseEnv = codingSessionChannelEnvironment(input.uid);
	const env: Record<string, string> =
		kind === "sftp"
			? {
					HOME: baseEnv.HOME!,
					USER: baseEnv.USER!,
					LOGNAME: baseEnv.LOGNAME!,
					PATH: baseEnv.PATH!,
					LANG: baseEnv.LANG!,
					TZ: baseEnv.TZ!,
				}
			: baseEnv;
	for (const [key, value] of Object.entries(env)) {
		if (!CODING_CHANNEL_ENV_NAME.test(key) || value.includes("\0") || value.includes("\n"))
			throw new Error("CODING_CHANNEL_COMMAND_INVALID");
	}
	const command = [
		"/bin/sh",
		"-c",
		CODING_CHANNEL_ON_BOOT,
		input.bootId,
		worker,
		String(input.uid),
		kind === "exec" ? "1" : "0",
		"/usr/bin/systemd-run",
		"--quiet",
		"--pipe",
		"--wait",
		"--collect",
		"--service-type=exec",
		"--expand-environment=no",
		`--unit=${CODING_MACHINE_CHANNEL.unitPrefix}${worker}-${kind === "sftp" ? "sftp-" : ""}${input.channel}`,
		`--slice=qorpera-coding-${worker}.slice`,
		`--uid=${input.uid}`,
		`--gid=${input.uid}`,
		`--working-directory=${input.cwd}`,
		"--property=KillMode=control-group",
		"--property=TimeoutStopSec=10",
		"--property=ProtectProc=invisible",
		"--property=PrivateIPC=yes",
		`--property=NetworkNamespacePath=/run/netns/qorpera-${worker}`,
		`--property=BindPaths=${CODING_GUEST.folder}/mounts/${worker}:/company`,
		`--property=BindReadOnlyPaths=${CODING_GUEST.folder}/views/${worker}.json:${CODING_GUEST.folder}/view.json`,
		...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
		"--",
		...(kind === "sftp"
			? [CODING_MACHINE_CHANNEL.sftpServer]
			: [CODING_MACHINE_CHANNEL.codex, "exec-server", "--listen", "stdio"]),
	];
	if (command.length > 64) throw new Error("CODING_CHANNEL_COMMAND_INVALID");
	return command;
}

export function injectCodingChannelExecEnv(
	line: string,
	authoritativeEnv: Readonly<Record<string, string>>,
	readProcessById?: Map<string, string>,
): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return line;
	}
	if (!isRecord(parsed) || !isRecord(parsed.params)) return line;
	if (
		parsed.method === "process/read" &&
		readProcessById &&
		(typeof parsed.id === "string" || typeof parsed.id === "number") &&
		typeof parsed.params.processId === "string"
	) {
		if (readProcessById.size >= 1024) {
			const oldest = readProcessById.keys().next().value;
			if (oldest !== undefined) readProcessById.delete(oldest);
		}
		readProcessById.set(String(parsed.id), parsed.params.processId);
		return line;
	}
	if (parsed.method !== "process/start") return line;
	const rawEnv = isRecord(parsed.params.env) ? parsed.params.env : {};
	const merged: Record<string, string> = { ...authoritativeEnv };
	for (const [name, value] of Object.entries(rawEnv)) {
		if (
			CODING_CHANNEL_CLIENT_ENV.has(name) &&
			typeof value === "string" &&
			value.length <= 4096 &&
			!value.includes("\0")
		)
			merged[name] = value;
	}
	return JSON.stringify({ ...parsed, params: { ...parsed.params, env: merged } });
}

function maskBytesOnce(bytes: Uint8Array, createMask: () => CodingCommandSecretMask): Buffer {
	const mask = createMask();
	const head = mask.push(bytes);
	const tail = mask.end();
	if (head.byteLength === 0) return Buffer.from(tail);
	if (tail.byteLength === 0) return Buffer.from(head);
	return Buffer.concat([Buffer.from(head), Buffer.from(tail)]);
}

function maskJsonValue(value: unknown, maskString: (text: string) => string): unknown {
	if (typeof value === "string") return value.length === 0 ? value : maskString(value);
	if (Array.isArray(value)) return value.map((item) => maskJsonValue(item, maskString));
	if (isRecord(value)) {
		const next: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) next[key] = maskJsonValue(entry, maskString);
		return next;
	}
	return value;
}

function maskJsonRecordExcluding(
	record: Record<string, unknown>,
	maskString: (text: string) => string,
	skipKey: string,
): Record<string, unknown> {
	const next: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) {
		if (key === skipKey) continue;
		next[key] = maskJsonValue(entry, maskString);
	}
	return next;
}

const PROCESS_EVENTS = new Set(["process/output", "process/exited", "process/closed"]);

export async function* withCommandWords(
	lines: AsyncIterable<string>,
	waiting: Map<string, () => string>,
): AsyncGenerator<string> {
	for await (const line of lines) {
		if (waiting.size && line.includes('"process/')) {
			const event = codingChannelRecord(line);
			const params = event && isRecord(event.params) ? event.params : undefined;
			const words = PROCESS_EVENTS.has(String(event?.method)) ? waiting.get(String(params?.processId)) : undefined;
			if (params && words) {
				waiting.delete(String(params.processId));
				const says = words();
				if (says)
					yield JSON.stringify({
						method: "process/output",
						params: {
							processId: params.processId,
							stream: params.stream === "pty" ? "pty" : "stderr",
							chunk: Buffer.from(says).toString("base64"),
						},
					});
			}
		}
		yield line;
	}
}

// WHY: with the end of a command and not with any output, because a server that runs on writes where nobody may be reading.
export async function* withUnsavedWords(
	lines: AsyncIterable<string>,
	unsaved: () => CodingUnsavedWords | undefined,
): AsyncGenerator<string> {
	for await (const line of lines) {
		const words = line.includes('"process/exited"') ? unsaved() : undefined;
		if (words) {
			const event = codingChannelRecord(line);
			const processId = event?.method === "process/exited" && isRecord(event.params) ? event.params.processId : null;
			if (typeof processId === "string") {
				yield JSON.stringify({
					method: "process/output",
					params: { processId, stream: "stderr", chunk: Buffer.from(words.text).toString("base64") },
				});
				words.said();
			}
		}
		yield line;
	}
}

export function commandWithoutSecretsWords(error: unknown): string {
	if (error instanceof CodingSessionRefused)
		return "Qorpera: this command was not started. The company's vault refuses this turn its secrets, because the turn has ended or this agent may no longer use them. Trying again does not help.\n";
	const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) ? error.message : undefined;
	return code === "CODING_ENVIRONMENT_UNAVAILABLE"
		? "Qorpera: this command was not started. The vault with the company's secrets gives no answer, and no earlier one counts any more. Nothing was refused or taken away. Try the command again in a minute.\n"
		: `Qorpera: this command was not started, because the secrets of this turn could not be set${code ? ` (${code})` : ""}. Nothing was refused or taken away.\n`;
}

export function commandThatOnlySays(line: string, words: string): string {
	const start = codingChannelRecord(line);
	const params = start && isRecord(start.params) ? start.params : {};
	return JSON.stringify({
		...start,
		params: {
			...params,
			argv: ["/bin/sh", "-c", 'printf %s "$1" >&2; exit 126', "sh", words],
			tty: false,
			arg0: null,
		},
	});
}

function codingChannelRecord(line: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function refusedSecretsWords(refused: NonNullable<CodingResolvedSecrets["refused"]>["of"]): string {
	return refused
		.map(({ repository, why, hadSecrets }) => {
			const because =
				why === "taken_off" ? "it was taken off the company" : "the company's agent may no longer use it";
			return hadSecrets
				? `Qorpera: the secrets of ${repository} are gone, because ${because} while this turn ran. What it had under a name that is another secret elsewhere stays unset until the next turn. The other repositories go on as before.\n`
				: `Qorpera: ${repository} has no secrets in this turn, because ${because}. What is set belongs to the other repositories, so run nothing of ${repository} with it.\n`;
		})
		.join("");
}

export async function* maskCodingChannelExecLines(
	lines: AsyncIterable<string>,
	createMask: () => CodingCommandSecretMask,
	readProcessById?: Map<string, string>,
): AsyncGenerator<string> {
	interface TrackedStream {
		readonly kind: "output" | "read";
		readonly processId: string | number;
		readonly stream: string;
		readonly mask: CodingCommandSecretMask;
		lastReadChunk?: Record<string, unknown>;
	}
	const streams = new Map<string, TrackedStream>();
	const maxSeqByProc = new Map<string, number>();
	let metaMaskText: ((text: string) => string) | undefined;
	let metaMaskBytes: ((bytes: Uint8Array) => Uint8Array) | undefined;
	let metaProbed = false;
	const captureMetaMask = (stream: CodingCommandSecretMask): void => {
		if (metaMaskText || !stream.maskText) return;
		metaMaskText = (text) => stream.maskText!(text);
		if (stream.maskBytes) metaMaskBytes = (bytes) => stream.maskBytes!(bytes);
		metaProbed = true;
	};
	const ensureMetaMask = (): void => {
		if (metaProbed) return;
		metaProbed = true;
		captureMetaMask(createMask());
	};
	const maskString = (text: string): string => {
		if (text.length === 0) return text;
		ensureMetaMask();
		if (metaMaskText) return metaMaskText(text);
		return maskBytesOnce(Buffer.from(text, "utf8"), createMask).toString("utf8");
	};
	const maskBytes = (bytes: Uint8Array): Buffer => {
		if (bytes.byteLength === 0) return Buffer.alloc(0);
		ensureMetaMask();
		if (metaMaskBytes) return Buffer.from(metaMaskBytes(bytes));
		return maskBytesOnce(bytes, createMask);
	};
	const noteProcSeq = (procId: string, seq: number): void => {
		const prev = maxSeqByProc.get(procId);
		if (prev === undefined && maxSeqByProc.size >= 1024) {
			const oldest = maxSeqByProc.keys().next().value;
			if (oldest !== undefined) maxSeqByProc.delete(oldest);
		}
		if (prev === undefined || seq > prev) maxSeqByProc.set(procId, seq);
	};
	const flushTracked = (entry: TrackedStream): string | undefined => {
		const tail = entry.mask.end();
		if (entry.kind === "read" || tail.byteLength === 0) return undefined;
		return JSON.stringify({
			method: "process/output",
			params: {
				processId: entry.processId,
				stream: entry.stream,
				chunk: Buffer.from(tail).toString("base64"),
			},
		});
	};
	const takeStream = (
		key: string,
		kind: "output" | "read",
		processId: string | number,
		stream: string,
	): { entry: TrackedStream; mask: CodingCommandSecretMask; evicted?: string } => {
		const existing = streams.get(key);
		if (existing) return { entry: existing, mask: existing.mask };
		let evicted: string | undefined;
		if (streams.size >= 1024) {
			const oldest = streams.entries().next().value;
			if (oldest) {
				streams.delete(oldest[0]);
				evicted = flushTracked(oldest[1]);
			}
		}
		const mask = createMask();
		captureMetaMask(mask);
		const created: TrackedStream = { kind, processId, stream, mask };
		streams.set(key, created);
		return evicted ? { entry: created, mask, evicted } : { entry: created, mask };
	};
	for await (const line of lines) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			yield maskString(line);
			continue;
		}
		if (!isRecord(parsed)) {
			yield JSON.stringify(maskJsonValue(parsed, maskString));
			continue;
		}
		if (parsed.method === "process/output" && isRecord(parsed.params) && typeof parsed.params.chunk === "string") {
			const processId =
				typeof parsed.params.processId === "string" || typeof parsed.params.processId === "number"
					? parsed.params.processId
					: String(parsed.params.processId ?? "");
			const streamName = String(parsed.params.stream ?? "stdout");
			const taken = takeStream(`out\0${String(processId)}\0${streamName}`, "output", processId, streamName);
			if (taken.evicted) yield taken.evicted;
			const maskedChunk = taken.mask.push(Buffer.from(parsed.params.chunk, "base64"));
			const maskedMessage = maskJsonRecordExcluding(parsed, maskString, "params");
			const maskedParams = maskJsonRecordExcluding(parsed.params, maskString, "chunk");
			yield JSON.stringify({
				...maskedMessage,
				params: { ...maskedParams, chunk: Buffer.from(maskedChunk).toString("base64") },
			});
			continue;
		}
		// WHY: `process/exited` does not end the masks: output follows it, both late and from children that still write.
		// `codex exec-server` sends `process/closed` only after a process's last output.
		if (parsed.method === "process/closed" && isRecord(parsed.params) && parsed.params.processId !== undefined) {
			const procKey = String(parsed.params.processId);
			for (const [key, entry] of [...streams.entries()]) {
				if (entry.kind !== "output" || String(entry.processId) !== procKey) continue;
				streams.delete(key);
				const flushed = flushTracked(entry);
				if (flushed) yield flushed;
			}
			yield JSON.stringify(maskJsonValue(parsed, maskString));
			continue;
		}
		if (isRecord(parsed.result) && Array.isArray(parsed.result.chunks)) {
			const reqKey = typeof parsed.id === "string" || typeof parsed.id === "number" ? String(parsed.id) : undefined;
			const readProc = reqKey !== undefined ? readProcessById?.get(reqKey) : undefined;
			if (reqKey !== undefined) readProcessById?.delete(reqKey);
			const procId = readProc ?? (reqKey !== undefined ? `read:${reqKey}` : "read");
			const maskedMessage = maskJsonRecordExcluding(parsed, maskString, "result");
			const maskedResult = maskJsonRecordExcluding(parsed.result, maskString, "chunks");
			const touchedKeys = new Set<string>();
			const lastChunkIndexByStream = new Map<string, number>();
			const chunks: unknown[] = [];
			if (typeof maskedResult.nextSeq === "number") noteProcSeq(procId, maskedResult.nextSeq - 1);
			for (const entry of parsed.result.chunks) {
				if (isRecord(entry) && typeof entry.chunk === "string") {
					const streamName = String(entry.stream ?? "stdout");
					const streamKey = `read\0${procId}\0${streamName}`;
					const taken = takeStream(streamKey, "read", procId, streamName);
					if (taken.evicted) yield taken.evicted;
					touchedKeys.add(streamKey);
					const maskedEntry = maskJsonRecordExcluding(entry, maskString, "chunk");
					if (typeof maskedEntry.seq === "number") noteProcSeq(procId, maskedEntry.seq);
					taken.entry.lastReadChunk = maskedEntry;
					const maskedChunk = taken.mask.push(Buffer.from(entry.chunk, "base64"));
					lastChunkIndexByStream.set(streamName, chunks.length);
					chunks.push({ ...maskedEntry, chunk: Buffer.from(maskedChunk).toString("base64") });
				} else {
					chunks.push(maskJsonValue(entry, maskString));
				}
			}
			if (parsed.result.closed === true) {
				const readPrefix = `read\0${procId}\0`;
				for (const [key, entry] of [...streams.entries()]) {
					if (!key.startsWith(readPrefix) && !touchedKeys.has(key)) continue;
					streams.delete(key);
					const tail = entry.mask.end();
					if (tail.byteLength > 0) {
						const lastIdx = lastChunkIndexByStream.get(entry.stream);
						const lastChunk = lastIdx !== undefined ? chunks[lastIdx] : undefined;
						if (isRecord(lastChunk) && typeof lastChunk.chunk === "string") {
							const merged = Buffer.concat([Buffer.from(lastChunk.chunk, "base64"), Buffer.from(tail)]);
							chunks[lastIdx!] = { ...lastChunk, chunk: merged.toString("base64") };
						} else {
							const base = entry.lastReadChunk ? { ...entry.lastReadChunk } : {};
							if (typeof base.seq === "number" || maxSeqByProc.has(procId)) {
								const prevSeq = maxSeqByProc.get(procId) ?? (typeof base.seq === "number" ? base.seq : 0);
								const nextSeq = prevSeq + 1;
								noteProcSeq(procId, nextSeq);
								base.seq = nextSeq;
							}
							chunks.push({ ...base, stream: entry.stream, chunk: Buffer.from(tail).toString("base64") });
						}
					}
				}
				const highestSeq = maxSeqByProc.get(procId);
				if (typeof maskedResult.nextSeq === "number" && highestSeq !== undefined) {
					maskedResult.nextSeq = Math.max(maskedResult.nextSeq, highestSeq + 1);
				}
				maxSeqByProc.delete(procId);
			}
			yield JSON.stringify({ ...maskedMessage, result: { ...maskedResult, chunks } });
			continue;
		}
		if (isRecord(parsed.result) && typeof parsed.result.dataBase64 === "string") {
			const maskedMessage = maskJsonRecordExcluding(parsed, maskString, "result");
			const maskedResult = maskJsonRecordExcluding(parsed.result, maskString, "dataBase64");
			const maskedData = maskBytes(Buffer.from(parsed.result.dataBase64, "base64"));
			yield JSON.stringify({
				...maskedMessage,
				result: { ...maskedResult, dataBase64: maskedData.toString("base64") },
			});
			continue;
		}
		yield JSON.stringify(maskJsonValue(parsed, maskString));
	}
	for (const [key, entry] of [...streams.entries()]) {
		streams.delete(key);
		const flushed = flushTracked(entry);
		if (flushed) yield flushed;
	}
}

export interface CodingChannelOpenContext {
	readonly ready: CodingHostPrepared;
	readonly readyFolder: NonNullable<CodingHostPrepared["folder"]>;
	readonly configuredImageFingerprint: string;
	readonly kind: "exec" | "sftp";
	readonly exec: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>;
	readonly assertCurrent: () => void;
	readonly authorizeRun: (signal: AbortSignal) => Promise<void>;
	readonly newDiskDue: (signal: AbortSignal) => Promise<boolean>;
	readonly sessionSecrets?: CodingCommandSecrets;
	readonly secretsPerCommand?: boolean;
	readonly setupEnv?: Readonly<Record<string, string>>;
	readonly packageCacheEnv: Readonly<Record<string, string>>;
	readonly unsaved?: () => CodingUnsavedWords | undefined;
	readonly folderBoundary: (
		onUnreadable: () => void,
	) => Pick<CodingFolderControl, "boundary"> & Partial<Pick<CodingFolderControl, "releaseReads">>;
}

const CODING_IMAGE_NOTICE_MS = 3_600_000;
const CODING_CHANNEL_SECRETS_MS = 25_000;

export interface CodingImageCodexMismatch {
	readonly event: "operator-notice";
	readonly code: "CODING_CODEX_NOT_PINNED";
	readonly configuredImageFingerprint: string;
	readonly machineImageFingerprint: string;
	readonly codexSha256: string;
	readonly pinnedCodexSha256: string;
	readonly text: string;
}

export class CodingChannelProxy {
	readonly #report: ((notice: CodingImageCodexMismatch) => void) | undefined;
	readonly #reportedCodexes = new Map<string, number>();
	readonly #refusedTurns = new Map<string, { sequence: number; machineId: string }>();
	readonly #channelCodexes = new Map<
		string,
		{ bootId: string; sha: Promise<string>; waiters: number; controller: AbortController; settled: boolean }
	>();
	readonly #channelSftps = new Map<string, string>();
	readonly #codingChannels = new Map<string, Set<() => void>>();

	constructor(report?: (notice: CodingImageCodexMismatch) => void) {
		this.#report = report;
	}

	codexRefused(workerId: string, sequence: number): boolean {
		return this.#refusedTurns.get(workerId)?.sequence === sequence;
	}

	#refuseCodex({ ready, configuredImageFingerprint }: CodingChannelOpenContext, codexSha256: string): Error {
		const { imageFingerprint, machineId } = ready.machine;
		this.#refusedTurns.set(ready.claim.workerId, { sequence: ready.claim.sequence, machineId });
		const now = performance.now();
		if (now - (this.#reportedCodexes.get(codexSha256) ?? Number.NEGATIVE_INFINITY) >= CODING_IMAGE_NOTICE_MS) {
			this.#reportedCodexes.set(codexSha256, now);
			this.#report?.({
				event: "operator-notice",
				code: "CODING_CODEX_NOT_PINNED",
				configuredImageFingerprint,
				machineImageFingerprint: imageFingerprint,
				codexSha256,
				pinnedCodexSha256: CODING_MACHINE_CHANNEL.codexSha256,
				text: "This coding image holds another Codex than this executor's pin, so every shell command of a Claude coding turn on it is refused. Install the coding image and the executor of the same release on this node, so that both have the same Codex.",
			});
		}
		return new Error("CODING_CODEX_NOT_PINNED");
	}

	clearMachine(machineId: string): void {
		for (const [workerId, refused] of this.#refusedTurns)
			if (refused.machineId === machineId) this.#refusedTurns.delete(workerId);
		const codex = this.#channelCodexes.get(machineId);
		this.#channelCodexes.delete(machineId);
		if (codex && !codex.settled) codex.controller.abort();
		this.#channelSftps.delete(machineId);
	}

	abortWorker(workerId: string): void {
		const active = this.#codingChannels.get(workerId);
		if (!active) return;
		this.#codingChannels.delete(workerId);
		for (const abort of active) abort();
	}

	async openChannel(
		context: CodingChannelOpenContext,
		signal: AbortSignal,
	): Promise<{ write(line: string): void; lines: AsyncIterable<string>; close(): Promise<void> }> {
		const { ready, readyFolder, kind, exec } = context;
		context.assertCurrent();
		await context.authorizeRun(signal);
		if (await context.newDiskDue(signal)) throw new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_NEW_DISK");
		if (kind === "sftp") {
			if (!(await this.#channelSftp(ready.machine, ready.bootId, exec, signal)))
				throw new Error("CODING_SFTP_MISSING");
		} else {
			const codex = await this.#channelCodex(ready.machine, ready.bootId, exec, signal);
			if (codex !== CODING_MACHINE_CHANNEL.codexSha256) throw this.#refuseCodex(context, codex);
		}
		context.assertCurrent();

		const resolve = (secrets: CodingCommandSecrets, checked: AbortSignal) =>
			secrets.resolve(
				{
					companyId: ready.claim.profileId,
					workerId: ready.claim.workerId,
					machineId: ready.machine.machineId,
					commandId: randomUUID(),
					kind: "command",
				},
				checked,
			);
		const perCommand = kind === "exec" && context.secretsPerCommand ? context.sessionSecrets : undefined;
		let resolvedSecrets: CodingResolvedSecrets | undefined;
		if (kind === "exec" && context.sessionSecrets && !perCommand) {
			resolvedSecrets = await resolve(context.sessionSecrets, signal);
			context.assertCurrent();
		}
		const nonSecretEnv: Readonly<Record<string, string>> = Object.freeze({
			...context.setupEnv,
			...codingFolderGitEnvironment(ready.claim.workerId),
			...context.packageCacheEnv,
		});
		const envWith = (secrets: Readonly<Record<string, string>>): Readonly<Record<string, string>> =>
			Object.freeze({ ...secrets, ...nonSecretEnv, ...codingSessionChannelEnvironment(readyFolder.uid) });
		const execEnv = envWith(resolvedSecrets?.environment ?? {});

		let unreadableSeen = false;
		const boundaryControl = context.folderBoundary(() => {
			unreadableSeen = true;
		});
		const release = async (checkSignal: AbortSignal): Promise<string | undefined> => {
			if (unreadableSeen) return "MACHINE_NEW_DISK";
			for (let attempt = 0; attempt < CODING_CHANNEL_RELEASE_TRIES; attempt++) {
				try {
					const result = boundaryControl.releaseReads
						? await withTimeoutScope(checkSignal, CODING_CHANNEL_BOUNDARY_MS, (checked) =>
								boundaryControl.releaseReads!(ready.machine.machineId, checked),
							)
						: await withTimeoutScope(checkSignal, CODING_CHANNEL_BOUNDARY_MS, (checked) =>
								boundaryControl.boundary(ready.machine.machineId, [], checked),
							);
					if (result.reads === "released") return undefined;
					if (result.reads === "unreadable") return "MACHINE_NEW_DISK";
					return `READS_${result.reads.toUpperCase()}`;
				} catch {
					if (checkSignal.aborted) return "CODING_CHANNEL_CLOSED";
				}
			}
			return "CODING_OUTPUT_UNRELEASED";
		};
		const initialHeld = await release(signal);
		if (initialHeld !== undefined) {
			if (initialHeld === "MACHINE_NEW_DISK") throw new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_NEW_DISK");
			throw new Error(initialHeld);
		}
		context.assertCurrent();

		const toMachine = new LinePipe();
		const fromMachine = new LinePipe();
		const run = new AbortController();
		const stop = (): void => run.abort();
		let activeSet = this.#codingChannels.get(ready.claim.workerId);
		if (!activeSet) {
			activeSet = new Set();
			this.#codingChannels.set(ready.claim.workerId, activeSet);
		}
		activeSet.add(stop);
		const unregister = (): void => {
			signal.removeEventListener("abort", stop);
			const set = this.#codingChannels.get(ready.claim.workerId);
			if (set) {
				set.delete(stop);
				if (set.size === 0) this.#codingChannels.delete(ready.claim.workerId);
			}
		};

		let gate: HomeOutputGate | undefined;
		let execPipe: ReturnType<NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>>;
		try {
			signal.addEventListener("abort", stop, { once: true });
			gate = new HomeOutputGate({
				release: () => release(run.signal),
				pass: (chunk) => fromMachine.push(chunk),
				fail: () => {
					run.abort();
					fromMachine.end();
				},
				spacingMs: kind === "sftp" ? CODING_CHANNEL_SFTP_RELEASE_SPACING_MS : CODING_CHANNEL_RELEASE_SPACING_MS,
				burst: kind === "sftp" ? 1 : CODING_CHANNEL_RELEASE_BURST,
				limitBytes: CODING_CHANNEL_OUTPUT_WAIT_BYTES,
			});
			execPipe = exec(
				ready.machine.project,
				lxdCodingMachineName(ready.machine.machineId),
				{
					command: codingMachineChannelCommand({
						bootId: ready.bootId,
						workerId: ready.claim.workerId,
						uid: readyFolder.uid,
						cwd: readyFolder.cwd,
						channel: randomBytes(8).toString("hex"),
						kind,
					}),
					environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
					cwd: "/",
					stdin: toMachine.read(),
					stdout: (chunk) => gate!.push(chunk),
					maxStdoutBytes: LINE_PIPE_BYTES,
					stderrTailBytes: 4096,
				},
				run.signal,
			);
		} catch (error) {
			unregister();
			gate?.close();
			fromMachine.end();
			toMachine.end();
			throw error;
		}
		const pipe = execPipe
			.catch(() => undefined)
			.then(async () => {
				unregister();
				await gate?.drained();
				fromMachine.end();
				toMachine.end();
				await withTimeoutScope(new AbortController().signal, CODING_CHANNEL_CLOSE_BOUNDARY_MS, (checked) =>
					boundaryControl.boundary(ready.machine.machineId, [], checked),
				).catch(() => undefined);
			});
		const ended = (): void => {
			toMachine.end();
			gate?.close();
			run.abort();
		};
		const maskFactory = perCommand ? perCommand.mask?.() : resolvedSecrets?.mask;
		const readProcessById = new Map<string, string>();
		const waitingWords = new Map<string, () => string>();
		const said = context.unsaved ? withUnsavedWords(fromMachine.lines(), context.unsaved) : fromMachine.lines();
		const masked = maskFactory ? maskCodingChannelExecLines(said, maskFactory, readProcessById) : said;
		const lines =
			kind === "sftp" ? sftpLines(fromMachine.read()) : perCommand ? withCommandWords(masked, waitingWords) : masked;
		const send = (line: string, env: Readonly<Record<string, string>>): void =>
			toMachine.push(Buffer.from(`${injectCodingChannelExecEnv(line, env, readProcessById)}\n`, "utf8"));
		const starts = async (secrets: CodingCommandSecrets, line: string, processId: string): Promise<void> => {
			let now: CodingResolvedSecrets;
			try {
				now = await withTimeoutScope(run.signal, CODING_CHANNEL_SECRETS_MS, (checked) => resolve(secrets, checked));
			} catch (error) {
				if (run.signal.aborted) return;
				context.assertCurrent();
				send(commandThatOnlySays(line, commandWithoutSecretsWords(error)), envWith({}));
				return;
			}
			context.assertCurrent();
			const { refused } = now;
			if (refused) waitingWords.set(processId, () => refusedSecretsWords(refused.tell()));
			send(line, envWith(now.environment));
		};
		const starting = new Map<string, Promise<void>>();
		const inTurn = (secrets: CodingCommandSecrets, line: string): void => {
			const isStart = line.includes('"process/start"');
			const record = isStart || starting.size ? codingChannelRecord(line) : undefined;
			const processId = isRecord(record?.params) ? String(record.params.processId) : "";
			const before = starting.get(processId);
			if (!before && !(isStart && record?.method === "process/start")) {
				send(line, execEnv);
				return;
			}
			const mine = (before ? before.then(() => send(line, execEnv)) : starts(secrets, line, processId))
				.catch(ended)
				.finally(() => {
					if (starting.get(processId) === mine) starting.delete(processId);
				});
			starting.set(processId, mine);
		};
		return {
			write:
				kind === "sftp"
					? (line) => {
							const bytes = sftpBytes(line);
							if (bytes) toMachine.push(bytes);
							else ended();
						}
					: perCommand
						? (line) => inTurn(perCommand, line)
						: (line) => send(line, execEnv),
			lines,
			close: async () => {
				ended();
				await pipe;
			},
		};
	}

	async #channelCodex(
		machine: Readonly<LxdCodingMachineBinding>,
		bootId: string,
		exec: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		signal: AbortSignal,
	): Promise<string> {
		signal.throwIfAborted();
		let entry = this.#channelCodexes.get(machine.machineId);
		if (!entry || entry.bootId !== bootId) {
			const controller = new AbortController();
			const created = {
				bootId,
				sha: undefined as unknown as Promise<string>,
				waiters: 0,
				controller,
				settled: false,
			};
			created.sha = withTimeoutScope(controller.signal, CODING_CHANNEL_HASH_MS, async (checked) => {
				const result = await exec(
					machine.project,
					lxdCodingMachineName(machine.machineId),
					{
						command: ["/bin/sh", "-c", CODING_CHANNEL_CODEX_ON_BOOT, bootId, CODING_MACHINE_CHANNEL.codex],
						environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
						cwd: "/",
						maxStdoutBytes: 1024,
						stderrTailBytes: 512,
					},
					checked,
				);
				if (result.exitCode === 97) throw new Error("CODING_BOOT_CHANGED");
				if (result.exitCode === 98) return "missing";
				const read = /^([0-9a-f]{64}) /.exec(result.stdout.toString("utf8"));
				if (result.exitCode !== 0 || !read) throw new Error("CODING_CODEX_UNREADABLE");
				return read[1] as string;
			}).then(
				(value) => {
					created.settled = true;
					return value;
				},
				(error) => {
					created.settled = true;
					if (this.#channelCodexes.get(machine.machineId) === created)
						this.#channelCodexes.delete(machine.machineId);
					throw error;
				},
			);
			created.sha.catch(() => undefined);
			if (entry && !entry.settled) entry.controller.abort();
			this.#channelCodexes.set(machine.machineId, created);
			entry = created;
		}
		if (entry.settled) return await entry.sha;
		entry.waiters += 1;
		let onAbort: (() => void) | undefined;
		try {
			return await Promise.race([
				entry.sha,
				new Promise<never>((_, reject) => {
					onAbort = () => reject(signal.reason);
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}),
			]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
			entry.waiters -= 1;
			if (!entry.settled && entry.waiters === 0) {
				if (this.#channelCodexes.get(machine.machineId) === entry) this.#channelCodexes.delete(machine.machineId);
				entry.controller.abort(signal.reason);
			}
		}
	}

	async #channelSftp(
		machine: Readonly<LxdCodingMachineBinding>,
		bootId: string,
		exec: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		signal: AbortSignal,
	): Promise<boolean> {
		if (this.#channelSftps.get(machine.machineId) === bootId) return true;
		const result = await withTimeoutScope(signal, CODING_CHANNEL_HASH_MS, (checked) =>
			exec(
				machine.project,
				lxdCodingMachineName(machine.machineId),
				{
					command: ["/bin/sh", "-c", CODING_CHANNEL_SFTP_ON_BOOT, bootId, CODING_MACHINE_CHANNEL.sftpServer],
					environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
					cwd: "/",
					maxStdoutBytes: 1024,
					stderrTailBytes: 512,
				},
				checked,
			),
		);
		if (result.exitCode === 97) throw new Error("CODING_BOOT_CHANGED");
		if (result.exitCode === 98) return false;
		if (result.exitCode !== 0) throw new Error("CODING_SFTP_UNREADABLE");
		this.#channelSftps.set(machine.machineId, bootId);
		return true;
	}
}
