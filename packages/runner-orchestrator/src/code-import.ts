import {
	type CloudCodingRepository,
	folderKey,
	isUuid,
	parseClosedRecord,
	parseCloudCodingRepository,
	SHA256_HEX_PATTERN,
} from "@qorpera/contracts";
import { CODE_BUNDLE_NAME, type CodeBundleRef, type CodeBundleTarget, codeBundleName } from "./code-bundle-store.ts";
import { CODE_FOLDER_CONTROL as CONTROL, codeImportFolderPathValid } from "./code-folder-names.ts";
import {
	CODE_AREA_IN_QORPERA_REF,
	type CodeAreaRef,
	type CodeBundleSink,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	codeRefsSha256,
} from "./code-host-jobs.ts";

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const CODE_IMPORT_MAXIMUM_BYTES = 1 * GiB;
export const CODE_IMPORT_MAXIMUM_BYTES_LIMIT = 2 * GiB;
export const CODE_IMPORT_FILE_MAXIMUM_BYTES = 256 * MiB;
export const CODE_IMPORT_REF_LINES = 20_000;
export const CODE_IMPORT_REF_LIST_BYTES = 4 * MiB;
export const CODE_IMPORT_ADVERTISEMENT_BYTES = 64 * KiB;
export const CODE_IMPORT_WANTS = 5_000;
export const CODE_IMPORT_PKT_LINE_BYTES = 65_520;
export const CODE_IMPORT_REF_NAME_BYTES = 1_000;
export const CODE_IMPORT_REF_PART_BYTES = 255;
export const CODE_IMPORT_REF_LAST_PART_BYTES = 250;
export const CODE_IMPORT_BRANCH_BYTES = 200;
export const CODE_IMPORT_FETCH_MS = 60 * 60_000;
export const CODE_IMPORT_IDLE_MS = 2 * 60_000;
export const CODE_IMPORT_CONNECT_MS = 10_000;
export const CODE_IMPORT_HEADERS_MS = 30_000;
export const CODE_IMPORT_PIECE_BYTES = 1 * MiB;
export const CODE_IMPORT_READ_PIECE_BYTES = 16 * MiB;
export const CODE_IMPORT_SCRATCH_FACTOR = 5;
export const CODE_IMPORT_FSCK_MS = 30 * 60_000;
export const CODE_IMPORT_MAIN_ENTRIES = 9_000;
export const CODE_IMPORT_TAGS = 500;
export const CODE_IMPORT_BRANCHES = 200;
export const CODE_IMPORT_BRANCH_DAYS = 90;
export const CODE_IMPORT_AUTHOR_DAYS = 30;
export const CODE_IMPORT_SCAN_BLOB_BYTES = 1 * MiB;
export const CODE_IMPORT_SCAN_BYTES = 2 * GiB;
export const CODE_IMPORT_SCAN_SECONDS = 600;
export const CODE_IMPORT_SCAN_OUTPUT_BYTES = 65_536;
export const CODE_IMPORT_LOOK_BYTES = 15 * KiB;
export const CODE_IMPORT_LOOK_COLUMN_BYTES = 16 * KiB;
export const CODE_IMPORT_LOOK_PATH_BYTES = 200;
export const CODE_IMPORT_LOOK_PATHS = 10;
export const CODE_IMPORT_LOOK_SHOWN = 30;
export const CODE_IMPORT_LOOK_LINES = 10;
export const CODE_IMPORT_LINES_SECONDS = 300;
export const CODE_IMPORT_LINE_TREE_BYTES = 32 * MiB;
export const CODE_IMPORT_PROGRESS_BYTES = 3 * KiB;
export const CODE_IMPORT_PROGRESS_SENT_BYTES = 2_560;
export const CODE_IMPORT_LEASE_MS = 15 * 60_000;
export const CODE_IMPORT_RENEW_MS = 5 * 60_000;
export const CODE_IMPORT_CLAIMS = 5;
export const CODE_IMPORT_RELAY_REFUSALS = 3;

export const CODE_IMPORT_REFUSALS = [
	"IMPORT_TOO_LARGE",
	"IMPORT_SOURCE_REFUSED",
	"IMPORT_SOURCE_MOVED",
	"IMPORT_SOURCE_EMPTY",
	"IMPORT_SHA256_REPOSITORY",
	"IMPORT_TOO_MANY_REFS",
	"IMPORT_BRANCH_NAME",
	"IMPORT_BRANCH_UNKNOWN",
	"IMPORT_FILE_NOT_WHOLE",
	"IMPORT_FILE_CHANGED",
	"IMPORT_HISTORY_DAMAGED",
	"IMPORT_USES_LFS",
	"IMPORT_USES_SUBMODULES",
	"IMPORT_TOO_MANY_FILES",
	"IMPORT_PLACE_HALF_DONE",
] as const;
export type CodeImportRefusal = (typeof CODE_IMPORT_REFUSALS)[number];

export const CODE_IMPORT_FAILURES = [
	"IMPORT_SOURCE_PROTOCOL",
	"IMPORT_SOURCE_ERROR",
	"IMPORT_RELAY_NOT_ROUTED",
	"IMPORT_RELAY_FAILED",
	"IMPORT_FETCH_TIMEOUT",
	"IMPORT_NO_SPACE",
	"IMPORT_FSCK_TIMEOUT",
	"IMPORT_SCAN_FAILED",
] as const;
export type CodeImportFailure = (typeof CODE_IMPORT_FAILURES)[number];

export const CODE_IMPORT_BUSY = [
	"IMPORT_RELAY_REFUSED",
	"IMPORT_RELAY_BUSY",
	"IMPORT_SOURCE_BUSY",
	"IMPORT_TRANSFER_CUT",
	"IMPORT_STOPPED",
] as const;

export const CODE_IMPORT_REFUSED_CODE = /^(?:IMPORT|CODE_HOST)_[A-Z0-9_]{1,100}$/;
export const CODE_IMPORT_FAILED_CODE = /^[A-Z0-9_:]{1,120}$/;
const FIXED = /^[A-Z][A-Z0-9_]{2,80}$/;

export class CodeImportStop extends Error {
	readonly end: "refused" | "failed" | "busy";
	readonly code: string;
	readonly notOurRef: boolean;
	constructor(end: "refused" | "failed" | "busy", code: string, options: { notOurRef?: boolean } = {}) {
		super(code);
		this.name = "CodeImportStop";
		this.end = end;
		this.code = code;
		this.notOurRef = options.notOurRef === true;
	}
}
const refused = (code: CodeImportRefusal) => new CodeImportStop("refused", code);
const protocol = () => new CodeImportStop("failed", "IMPORT_SOURCE_PROTOCOL");

export function codeImportStopOf(error: unknown, signal?: AbortSignal): CodeImportStop {
	if (error instanceof CodeImportStop) return error;
	if (signal?.aborted) return new CodeImportStop("busy", "IMPORT_STOPPED");
	if (error instanceof CodeHostRefusal && CODE_IMPORT_REFUSED_CODE.test(error.code))
		return new CodeImportStop("refused", error.code);
	const code =
		error instanceof CodeHostJobFailure || error instanceof CodeHostRefusal
			? error.code
			: error instanceof Error
				? error.message
				: "";
	if (code === "CODE_HOST_JOB_YIELDED" || code === "CODE_BUNDLE_STORE_TIMEOUT")
		return new CodeImportStop("busy", code);
	return new CodeImportStop("failed", FIXED.test(code) ? code : "UNCLASSIFIED");
}

const MESSAGE_ID = /: ([a-z][A-Za-z0-9]{1,40})(?=: )/g;

export function codeImportHistoryCode(said: string, warning: boolean): string {
	let id: string | undefined;
	for (const match of String(said).matchAll(MESSAGE_ID))
		if (!/^[0-9a-f]+$/.test(match[1] as string)) {
			id = match[1] as string;
			break;
		}
	if (id === undefined) return "IMPORT_HISTORY_DAMAGED";
	const upper = id.replace(/([A-Z])/g, "_$1").toUpperCase();
	return warning ? `IMPORT_HISTORY_${upper}` : `IMPORT_HISTORY_DAMAGED_${upper}`;
}

const SHA = /^[0-9a-f]{40}$/;
const AT = /^\d{8}T\d{6}Z$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
const wellFormed = (text: string) => Buffer.from(text, "utf8").toString("utf8") === text;
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
const whole = (value: unknown, least = 0): value is number => Number.isSafeInteger(value) && (value as number) >= least;

export const CODE_IMPORT_BUNDLE_NAME = /^import-\d{8}T\d{6}Z-[0-9a-f]{12}$/;
export const CODE_IMPORT_BUNDLE_SCHEMA = "qorpera.code-import-bundle/v1";
export function codeImportBundleName(createdAt: string, mainSha: string): string {
	return `import-${codeBundleName(createdAt, mainSha)}`;
}

export const CODE_IMPORT_IMPORTED_HEADS = "refs/qorpera/imported/heads/";

const REF_BAD = /[\u0000-\u0020\u007f~^:?*[\\]/;
export function codeImportGitRefValid(name: string): boolean {
	if (
		typeof name !== "string" ||
		!wellFormed(name) ||
		name === "@" ||
		!name.includes("/") ||
		name.endsWith("/") ||
		name.endsWith(".") ||
		REF_BAD.test(name) ||
		name.includes("..") ||
		name.includes("@{")
	)
		return false;
	return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

export function codeImportHeaderRefValid(name: string): boolean {
	return (
		typeof name === "string" &&
		/^refs\/(?:heads|tags)\/./.test(name) &&
		utf8(name) <= CODE_IMPORT_REF_NAME_BYTES &&
		codeImportGitRefValid(name) &&
		codeImportRefPartsFit(name)
	);
}

export function codeImportRefPartsFit(name: string): boolean {
	const parts = name.split("/");
	return parts.every(
		(part, index) =>
			utf8(part) <= (index === parts.length - 1 ? CODE_IMPORT_REF_LAST_PART_BYTES : CODE_IMPORT_REF_PART_BYTES),
	);
}

export function codeImportBranchValid(branch: string): boolean {
	return (
		typeof branch === "string" &&
		codeImportHeaderRefValid(`refs/heads/${branch}`) &&
		codeImportShown(branch, CODE_IMPORT_BRANCH_BYTES) === branch
	);
}

export { codeImportFolderPathValid };

const INCOMING = /^code\/_incoming\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/[A-Za-z0-9][A-Za-z0-9._-]{0,92}\.bundle$/;
export function codeImportIncomingPathValid(path: string): boolean {
	const match = typeof path === "string" ? INCOMING.exec(path) : null;
	return (
		match !== null &&
		!path.includes("..") &&
		folderKey(match[1] as string) !== "repo.git" &&
		codeImportFolderPathValid(path)
	);
}

export const CODE_IMPORT_KEY_KINDS = [
	"aws",
	"github",
	"stripe",
	"slack",
	"google",
	"private-key",
	"resend",
	"openai",
	"anthropic",
	"env-file",
] as const;
export type CodeImportKeyKind = (typeof CODE_IMPORT_KEY_KINDS)[number];
export type CodeImportScannedKind = Exclude<CodeImportKeyKind, "env-file">;

export const CODE_IMPORT_KEY_PATTERNS: Readonly<Record<CodeImportScannedKind, string>> = Object.freeze({
	aws: "\\b(AKIA|ASIA)[0-9A-Z]{16}\\b",
	github: "\\b(gh[pousr]_[0-9A-Za-z]{36,}|github_pat_[0-9A-Za-z]{22}_[0-9A-Za-z]{59})",
	stripe: "\\b[rs]k_live_[0-9A-Za-z]{24,}",
	slack: "\\bxox[abeoprs]-[0-9A-Za-z-]{10,}|\\bxapp-[0-9]-[0-9A-Za-z-]{10,}|hooks\\.slack\\.com/services/T[0-9A-Z]{8,12}/B[0-9A-Z]{8,12}/[0-9A-Za-z]{24}",
	google: "\\bAIza[0-9A-Za-z_-]{35}",
	"private-key": "-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----",
	resend: "\\bre_[0-9A-Za-z]{8,12}_[0-9A-Za-z]{20,40}\\b",
	openai: "\\bsk-(proj|svcacct|admin)-[0-9A-Za-z_-]{20,}|\\bsk-[0-9A-Za-z]{20}T3BlbkFJ[0-9A-Za-z]{20}\\b",
	anthropic: "\\bsk-ant-[0-9A-Za-z_-]{20,}",
});
const SCANNED = CODE_IMPORT_KEY_KINDS.filter((kind): kind is CodeImportScannedKind => kind !== "env-file");
const KEY_TESTS = SCANNED.map((kind) => [kind, new RegExp(CODE_IMPORT_KEY_PATTERNS[kind])] as const);

export function codeImportKeyIn(text: string): CodeImportScannedKind | null {
	for (const [kind, test] of KEY_TESTS) if (test.test(text)) return kind;
	return null;
}

export function codeImportEnvFile(path: string): boolean {
	const last = path.slice(path.lastIndexOf("/") + 1);
	return /^\.env(?:\.[^/]*)?$/i.test(last) && !/\.(?:example|sample|template)$/i.test(last);
}

export function codeImportShown(text: string | null | undefined, bytes = CODE_IMPORT_LOOK_PATH_BYTES): string | null {
	if (typeof text !== "string" || text === "" || utf8(text) > bytes || !wellFormed(text)) return null;
	if (text.includes("\ufffd") || CONTROL.test(text) || codeImportKeyIn(text) !== null) return null;
	return text;
}

export function codeImportPktLine(payload: string | Uint8Array): Buffer {
	const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
	if (data.length === 0 || data.length + 4 > CODE_IMPORT_PKT_LINE_BYTES)
		throw new Error("INVALID_CODE_IMPORT_PKT_LINE");
	return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, "0"), "latin1"), data]);
}
const FLUSH = Buffer.from("0000", "latin1");
const DELIM = Buffer.from("0001", "latin1");

export type CodeImportPacket =
	| { readonly type: "data"; readonly payload: Buffer }
	| { readonly type: "flush" | "delim" | "end" };

const LENGTH = /^[0-9a-fA-F]{4}$/;
const EMPTY = Buffer.alloc(0);

export async function* codeImportPackets(
	body: AsyncIterable<Uint8Array>,
): AsyncGenerator<CodeImportPacket, void, undefined> {
	let held: Buffer = EMPTY;
	for await (const chunk of body) {
		if (!(chunk instanceof Uint8Array)) throw protocol();
		const piece = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const buffer = held.length ? Buffer.concat([held, piece]) : piece;
		let at = 0;
		while (buffer.length - at >= 4) {
			const digits = buffer.toString("latin1", at, at + 4);
			if (!LENGTH.test(digits)) throw protocol();
			const length = Number.parseInt(digits, 16);
			if (length < 3) {
				at += 4;
				yield { type: length === 0 ? "flush" : length === 1 ? "delim" : "end" };
				continue;
			}
			if (length === 3 || length > CODE_IMPORT_PKT_LINE_BYTES) throw protocol();
			if (buffer.length - at < length) break;
			const payload = buffer.subarray(at + 4, at + length);
			at += length;
			yield { type: "data", payload };
		}
		held = at < buffer.length ? Buffer.from(buffer.subarray(at)) : EMPTY;
	}
	if (held.length) throw protocol();
}

async function* within(
	body: AsyncIterable<Uint8Array>,
	maximum: number,
	stop: () => CodeImportStop,
): AsyncGenerator<Uint8Array, void, undefined> {
	let bytes = 0;
	for await (const chunk of body) {
		bytes += chunk.byteLength;
		if (bytes > maximum) throw stop();
		yield chunk;
	}
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
function textOf(payload: Buffer): string {
	let text: string;
	try {
		text = strictUtf8.decode(payload);
	} catch {
		throw protocol();
	}
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}
function errorLine(payload: Buffer): CodeImportStop | null {
	if (payload.length < 4 || payload.toString("latin1", 0, 4) !== "ERR ") return null;
	return new CodeImportStop("failed", "IMPORT_SOURCE_ERROR", {
		notOurRef: payload.toString("latin1").includes("not our ref"),
	});
}

export interface CodeImportServer {
	readonly capabilities: ReadonlyMap<string, string | null>;
	readonly objectFormat: "sha1";
}

export async function codeImportAdvertisement(body: AsyncIterable<Uint8Array>): Promise<CodeImportServer> {
	const packets = codeImportPackets(within(body, CODE_IMPORT_ADVERTISEMENT_BYTES, protocol));
	const next = async () => {
		const read = await packets.next();
		return read.done ? null : read.value;
	};
	const text = (packet: CodeImportPacket | null) => {
		if (packet?.type !== "data") return null;
		const stop = errorLine(packet.payload);
		if (stop) throw stop;
		return textOf(packet.payload);
	};
	const capabilities = new Map<string, string | null>();
	try {
		let packet = await next();
		if (text(packet) === "# service=git-upload-pack") {
			if ((await next())?.type !== "flush") throw protocol();
			packet = await next();
		}
		if (text(packet) !== "version 2") throw protocol();
		for (;;) {
			packet = await next();
			if (packet?.type === "flush") break;
			const line = text(packet);
			const capability = line === null ? null : /^([A-Za-z0-9-]{1,64})(?:=([\x20-\x7e]{0,1024}))?$/.exec(line);
			if (!capability || capabilities.has(capability[1] as string)) throw protocol();
			capabilities.set(capability[1] as string, capability[2] ?? null);
		}
		if ((await next()) !== null) throw protocol();
	} finally {
		await packets.return(undefined);
	}
	if (!capabilities.has("ls-refs") || !capabilities.has("fetch")) throw protocol();
	const format = capabilities.get("object-format");
	if (format === "sha256") throw refused("IMPORT_SHA256_REPOSITORY");
	if (format !== undefined && format !== "sha1") throw protocol();
	return { capabilities, objectFormat: "sha1" };
}

export function codeImportLsRefsRequest(): Buffer {
	return Buffer.concat([
		codeImportPktLine("command=ls-refs\n"),
		codeImportPktLine("object-format=sha1\n"),
		DELIM,
		codeImportPktLine("peel\n"),
		codeImportPktLine("symrefs\n"),
		codeImportPktLine("ref-prefix HEAD\n"),
		codeImportPktLine("ref-prefix refs/heads/\n"),
		codeImportPktLine("ref-prefix refs/tags/\n"),
		FLUSH,
	]);
}

export interface CodeImportListedRef {
	readonly name: string;
	readonly oid: string;
	readonly peeled: string | null;
}
export interface CodeImportRefList {
	readonly head: { readonly oid: string | null; readonly target: string | null } | null;
	readonly refs: readonly CodeImportListedRef[];
	readonly unreadable: number;
}

export async function codeImportRefList(body: AsyncIterable<Uint8Array>): Promise<CodeImportRefList> {
	let lines = 0,
		unreadable = 0,
		ended = false,
		closed = false,
		head: CodeImportRefList["head"] = null;
	const refs: CodeImportListedRef[] = [],
		names = new Set<string>();
	for await (const packet of codeImportPackets(
		within(body, CODE_IMPORT_REF_LIST_BYTES, () => refused("IMPORT_TOO_MANY_REFS")),
	)) {
		if (ended) {
			if (packet.type !== "end" || closed) throw protocol();
			closed = true;
			continue;
		}
		if (packet.type === "flush") {
			ended = true;
			continue;
		}
		if (packet.type !== "data") throw protocol();
		const stop = errorLine(packet.payload);
		if (stop) throw stop;
		lines += 1;
		if (lines > CODE_IMPORT_REF_LINES) throw refused("IMPORT_TOO_MANY_REFS");
		const raw = packet.payload.toString("latin1");
		const fields = (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split(" ");
		const [oid, latin] = fields;
		if (oid === undefined || latin === undefined || latin === "" || !(SHA.test(oid) || oid === "unborn"))
			throw protocol();
		let symref: string | null = null,
			peeled: string | null = null;
		for (const attribute of fields.slice(2)) {
			if (attribute.startsWith("symref-target:")) symref = attribute.slice("symref-target:".length);
			else if (attribute.startsWith("peeled:")) {
				peeled = attribute.slice("peeled:".length);
				if (!SHA.test(peeled)) throw protocol();
			}
		}
		let name: string;
		try {
			name = strictUtf8.decode(Buffer.from(latin, "latin1"));
			if (symref !== null) symref = strictUtf8.decode(Buffer.from(symref, "latin1"));
		} catch {
			unreadable += 1;
			continue;
		}
		if (name === "HEAD") {
			if (head !== null) throw protocol();
			head = { oid: oid === "unborn" ? null : oid, target: symref };
			continue;
		}
		if (oid === "unborn" || names.has(name)) throw protocol();
		names.add(name);
		if (!name.startsWith("refs/heads/") && !name.startsWith("refs/tags/")) {
			unreadable += 1;
			continue;
		}
		refs.push({ name, oid, peeled });
	}
	if (!ended) throw protocol();
	return { head, refs, unreadable };
}

export interface CodeImportWanted {
	readonly defaultBranch: string;
	readonly mainSha: string;
	readonly refs: readonly CodeBundleRef[];
	readonly wants: readonly string[];
	readonly leftOut: number;
	readonly sourceBranch: string | null;
}

export function codeImportWants(
	list: CodeImportRefList,
	options: { branch?: string | null; maximumWants?: number } = {},
): CodeImportWanted {
	const maximum = options.maximumWants ?? CODE_IMPORT_WANTS;
	if (!whole(maximum, 1) || maximum > CODE_IMPORT_WANTS) throw new Error("INVALID_CODE_IMPORT");
	const byName = new Map(list.refs.map((ref) => [ref.name, ref]));
	let target: string;
	if (options.branch !== undefined && options.branch !== null) {
		if (!codeImportBranchValid(options.branch)) throw refused("IMPORT_BRANCH_NAME");
		target = `refs/heads/${options.branch}`;
		if (!byName.has(target)) throw refused("IMPORT_BRANCH_UNKNOWN");
	} else {
		if (list.head === null || list.head.oid === null) throw refused("IMPORT_SOURCE_EMPTY");
		if (list.head.target === null || !list.head.target.startsWith("refs/heads/") || !byName.has(list.head.target))
			throw refused("IMPORT_BRANCH_UNKNOWN");
		target = list.head.target;
	}
	const defaultBranch = target.slice("refs/heads/".length);
	if (!codeImportBranchValid(defaultBranch)) throw refused("IMPORT_BRANCH_NAME");
	const ownName = list.head?.target;
	const own =
		typeof ownName === "string" &&
		ownName !== target &&
		ownName.startsWith("refs/heads/") &&
		codeImportBranchValid(ownName.slice("refs/heads/".length))
			? byName.get(ownName)
			: undefined;
	const main = byName.get(target) as CodeImportListedRef;
	const sorted = (prefix: string) =>
		list.refs
			.filter((ref) => ref.name.startsWith(prefix) && ref !== main && ref !== own)
			.sort((a, b) => byBytes(a.name, b.name));
	const wanted = new Set<string>(),
		refs: CodeBundleRef[] = [];
	let leftOut = list.unreadable;
	for (const ref of [main, ...(own ? [own] : []), ...sorted("refs/heads/"), ...sorted("refs/tags/")]) {
		if (!codeImportHeaderRefValid(ref.name)) {
			leftOut += 1;
			continue;
		}
		if (!wanted.has(ref.oid)) {
			if (wanted.size >= maximum) {
				leftOut += 1;
				continue;
			}
			wanted.add(ref.oid);
		}
		refs.push({ name: ref.name, sha: ref.oid });
	}
	const sourceBranch = own && refs.some((ref) => ref.name === own.name) ? own.name.slice("refs/heads/".length) : null;
	return { defaultBranch, mainSha: main.oid, refs, wants: [...wanted], leftOut, sourceBranch };
}

export function codeImportFetchRequest(wants: readonly string[]): Buffer {
	if (
		!Array.isArray(wants) ||
		wants.length < 1 ||
		wants.length > CODE_IMPORT_WANTS ||
		!wants.every((want) => typeof want === "string" && SHA.test(want)) ||
		new Set(wants).size !== wants.length
	)
		throw new Error("INVALID_CODE_IMPORT");
	return Buffer.concat([
		codeImportPktLine("command=fetch\n"),
		codeImportPktLine("object-format=sha1\n"),
		DELIM,
		codeImportPktLine("ofs-delta\n"),
		...wants.map((want) => codeImportPktLine(`want ${want}\n`)),
		codeImportPktLine("done\n"),
		FLUSH,
	]);
}

export interface CodeImportPackStats {
	packets: number;
	progress: number;
	keepAlives: number;
	bytes: number;
}
export function codeImportPackStats(): CodeImportPackStats {
	return { packets: 0, progress: 0, keepAlives: 0, bytes: 0 };
}

export async function* codeImportPack(
	body: AsyncIterable<Uint8Array>,
	stats: CodeImportPackStats = codeImportPackStats(),
): AsyncGenerator<Buffer, void, undefined> {
	const packets = codeImportPackets(body);
	const next = async () => {
		const read = await packets.next();
		return read.done ? null : read.value;
	};
	try {
		const first = await next();
		if (first?.type !== "data") throw protocol();
		const stop = errorLine(first.payload);
		if (stop) throw stop;
		if (first.payload.toString("latin1") !== "packfile\n") throw protocol();
		let start: Buffer[] | null = [];
		for (;;) {
			const packet = await next();
			if (packet?.type === "flush") break;
			if (packet?.type !== "data") throw protocol();
			stats.packets += 1;
			const { payload } = packet;
			const error = errorLine(payload);
			if (error) throw error;
			if (payload.length === 0) throw protocol();
			const band = payload[0],
				data = payload.subarray(1);
			if (band === 2) {
				stats.progress += 1;
				continue;
			}
			if (band === 3)
				throw new CodeImportStop("failed", "IMPORT_SOURCE_ERROR", {
					notOurRef: data.toString("latin1").includes("not our ref"),
				});
			if (band !== 1) throw protocol();
			if (data.length === 0) {
				stats.keepAlives += 1;
				continue;
			}
			stats.bytes += data.length;
			if (start === null) {
				yield data;
				continue;
			}
			start.push(data);
			if (stats.bytes < 12) continue;
			const seen = Buffer.concat(start).subarray(0, 12);
			if (seen.toString("latin1", 0, 4) !== "PACK" || ![2, 3].includes(seen.readUInt32BE(4))) throw protocol();
			const held = start;
			start = null;
			for (const piece of held) yield piece;
		}
		const after = await next();
		if (after !== null && (after.type !== "end" || (await next()) !== null)) throw protocol();
		if (start !== null || stats.bytes < 32) throw protocol();
	} finally {
		await packets.return(undefined);
	}
}

export function codeImportBundleHeader(refs: readonly CodeBundleRef[]): Buffer {
	if (!Array.isArray(refs) || refs.length === 0) throw new Error("INVALID_CODE_IMPORT_BUNDLE_HEADER");
	const names = new Set<string>(),
		lines = ["# v2 git bundle\n"];
	for (const ref of refs) {
		if (
			typeof ref?.sha !== "string" ||
			!SHA.test(ref.sha) ||
			!codeImportHeaderRefValid(ref.name) ||
			names.has(ref.name)
		)
			throw new Error("INVALID_CODE_IMPORT_BUNDLE_HEADER");
		names.add(ref.name);
		lines.push(`${ref.sha} ${ref.name}\n`);
	}
	lines.push("\n");
	return Buffer.from(lines.join(""), "utf8");
}

export interface CodeImportBundleHeader {
	readonly version: 2 | 3;
	readonly capabilities: ReadonlyMap<string, string | null>;
	readonly prerequisites: number;
	readonly refs: readonly CodeBundleRef[];
	readonly bytes: number;
}

export function codeImportBundleHeaderOf(start: Uint8Array): CodeImportBundleHeader {
	const bytes = Buffer.from(start.buffer, start.byteOffset, Math.min(start.byteLength, CODE_IMPORT_REF_LIST_BYTES));
	const end = bytes.indexOf("\n\n", 0, "latin1");
	const notWhole = () => refused("IMPORT_FILE_NOT_WHOLE");
	if (end < 0) throw notWhole();
	let text: string;
	try {
		text = strictUtf8.decode(bytes.subarray(0, end + 1));
	} catch {
		throw notWhole();
	}
	const lines = text.split("\n").slice(0, -1);
	const version = lines[0] === "# v2 git bundle" ? 2 : lines[0] === "# v3 git bundle" ? 3 : null;
	if (version === null) throw notWhole();
	const capabilities = new Map<string, string | null>(),
		refs: CodeBundleRef[] = [];
	let prerequisites = 0;
	let at = 1;
	for (; version === 3 && at < lines.length; at++) {
		const capability = /^@([A-Za-z0-9-]{1,64})(?:=(.{0,1024}))?$/.exec(lines[at] as string);
		if (!capability) break;
		capabilities.set(capability[1] as string, capability[2] ?? null);
	}
	const format = capabilities.get("object-format");
	if (format === "sha256") throw refused("IMPORT_SHA256_REPOSITORY");
	if (format !== undefined && format !== "sha1") throw notWhole();
	for (const line of lines.slice(at)) {
		const ref = /^(-?)([0-9a-f]{40})(?: (.*))?$/.exec(line);
		if (!ref) throw notWhole();
		if (ref[1] === "-") prerequisites += 1;
		else if (ref[3] === undefined || ref[3] === "") throw notWhole();
		else refs.push({ name: ref[3], sha: ref[2] as string });
	}
	return { version, capabilities, prerequisites, refs, bytes: end + 2 };
}

export async function* codeImportBundlePieces(
	header: Uint8Array,
	pack: AsyncIterable<Uint8Array>,
	maximumBytes: number,
	pieceBytes = CODE_IMPORT_PIECE_BYTES,
): AsyncGenerator<Buffer, void, undefined> {
	if (
		!(header instanceof Uint8Array) ||
		!whole(maximumBytes, 1) ||
		maximumBytes > CODE_IMPORT_MAXIMUM_BYTES_LIMIT ||
		!whole(pieceBytes, 1) ||
		pieceBytes > CODE_IMPORT_READ_PIECE_BYTES
	)
		throw new Error("INVALID_CODE_IMPORT");
	let piece = Buffer.allocUnsafe(pieceBytes),
		filled = 0,
		total = 0;
	const sources = (async function* () {
		yield header;
		yield* pack;
	})();
	for await (const chunk of sources) {
		total += chunk.byteLength;
		if (total > maximumBytes) throw refused("IMPORT_TOO_LARGE");
		for (let offset = 0; offset < chunk.byteLength; ) {
			const taken = Math.min(pieceBytes - filled, chunk.byteLength - offset);
			piece.set(chunk.subarray(offset, offset + taken), filled);
			filled += taken;
			offset += taken;
			if (filled === pieceBytes) {
				yield piece;
				piece = Buffer.allocUnsafe(pieceBytes);
				filled = 0;
			}
		}
	}
	if (filled) yield piece.subarray(0, filled);
}

export type CodeImportAnswer =
	| {
			readonly by: "source";
			readonly status: number;
			readonly contentType: string | null;
			readonly body: AsyncIterable<Uint8Array>;
	  }
	| { readonly by: "relay"; readonly status: number; readonly error: string | null };

export interface CodeImportTransport {
	refs(signal: AbortSignal): Promise<CodeImportAnswer>;
	uploadPack(body: Uint8Array, signal: AbortSignal): Promise<CodeImportAnswer>;
}
export interface CodeImportTransports {
	connection(
		scope: { companyId: string; requestId: string; leaseToken: string },
		repository: { owner: string; name: string },
	): CodeImportTransport;
	public(repository: { owner: string; name: string }): CodeImportTransport;
}

export function codeImportAnswerStop(
	answer: CodeImportAnswer,
	type: "advertisement" | "result",
): CodeImportStop | null {
	const { status } = answer;
	if (answer.by === "relay") {
		if (status === 403) return new CodeImportStop("busy", "IMPORT_RELAY_REFUSED");
		if (status === 503) return new CodeImportStop("busy", "IMPORT_RELAY_BUSY");
		return new CodeImportStop("failed", status === 404 ? "IMPORT_RELAY_NOT_ROUTED" : "IMPORT_RELAY_FAILED");
	}
	if (status === 200) return answer.contentType === `application/x-git-upload-pack-${type}` ? null : protocol();
	if (status >= 300 && status < 400) return refused("IMPORT_SOURCE_MOVED");
	if (status === 401 || status === 403 || status === 404) return refused("IMPORT_SOURCE_REFUSED");
	if (status === 429 || (status >= 500 && status < 600)) return new CodeImportStop("busy", "IMPORT_SOURCE_BUSY");
	return protocol();
}

export function codeImportRelayRefusals(
	previous: number,
	stop: CodeImportStop | null,
): { relayRefused: number; stop: CodeImportStop | null } {
	if (stop?.code !== "IMPORT_RELAY_REFUSED") return { relayRefused: 0, stop };
	const relayRefused = Math.max(0, Math.trunc(previous) || 0) + 1;
	return relayRefused >= CODE_IMPORT_RELAY_REFUSALS
		? { relayRefused, stop: refused("IMPORT_SOURCE_REFUSED") }
		: { relayRefused, stop };
}

export interface CodeImportRefSeen {
	readonly name: string;
	readonly sha: string;
	readonly type: string;
	readonly peeledType: string;
	readonly time: number;
}

export interface CodeImportLeftOut {
	readonly name: number;
	readonly clash: number;
	readonly notCommit: number;
	readonly older: number;
	readonly over: number;
	readonly other: number;
}

export interface CodeImportRefsPlan {
	readonly mainSha: string;
	readonly refs: readonly CodeAreaRef[];
	readonly refsSha256: string;
	readonly stdin: Buffer;
	readonly tags: { readonly seen: number; readonly kept: number };
	readonly branches: { readonly seen: number; readonly kept: number };
	readonly leftOut: number;
	readonly leftOutBy: CodeImportLeftOut;
}

export function codeImportRefsPlan(value: {
	repository: CloudCodingRepository;
	defaultBranch: string;
	refs: readonly CodeImportRefSeen[];
	now: number;
	sourceBranch?: string | null;
}): CodeImportRefsPlan {
	let repository: CloudCodingRepository;
	try {
		repository = parseCloudCodingRepository(value?.repository);
	} catch {
		throw new Error("INVALID_CODE_IMPORT");
	}
	const { defaultBranch, refs, now } = value;
	const sourceBranch = value.sourceBranch ?? null;
	if (
		repository.host !== "qorpera" ||
		!whole(now) ||
		(sourceBranch !== null && (typeof sourceBranch !== "string" || !codeImportBranchValid(sourceBranch))) ||
		!Array.isArray(refs) ||
		!refs.every(
			(ref) =>
				typeof ref?.name === "string" &&
				ref.name.startsWith("refs/") &&
				wellFormed(ref.name) &&
				!/[\0\n]/.test(ref.name) &&
				typeof ref.sha === "string" &&
				SHA.test(ref.sha) &&
				typeof ref.type === "string" &&
				typeof ref.peeledType === "string" &&
				Number.isSafeInteger(ref.time),
		) ||
		new Set(refs.map((ref) => ref.name)).size !== refs.length
	)
		throw new Error("INVALID_CODE_IMPORT");
	if (!codeImportBranchValid(defaultBranch)) throw refused("IMPORT_BRANCH_NAME");
	const base = refs.find((ref) => ref.name === `refs/heads/${defaultBranch}`);
	if (!base || base.type !== "commit") throw refused("IMPORT_BRANCH_UNKNOWN");
	const place = `code/${repository.owner}/${repository.name}/repo.git/`;
	const named = (name: string) =>
		codeImportGitRefValid(name) &&
		/^refs\/[^\s\0]+$/.test(name) &&
		codeImportRefPartsFit(name) &&
		codeImportFolderPathValid(`${place}${name}`);
	const spelled = new Map<string, string>();
	const prefixes = (name: string) => {
		const parts = name.split("/");
		return parts.map((_, index) => {
			const path = parts.slice(0, index + 1).join("/");
			return {
				key: path.split("/").map(folderKey).join("/"),
				as: `${index === parts.length - 1 ? "ref" : "folder"} ${path}`,
			};
		});
	};
	const clashes = (name: string) => prefixes(name).some(({ key, as }) => spelled.has(key) && spelled.get(key) !== as);
	const kept: CodeAreaRef[] = [];
	const keep = (name: string, sha: string) => {
		for (const { key, as } of prefixes(name)) if (!spelled.has(key)) spelled.set(key, as);
		kept.push({ name, sha });
	};
	keep("refs/heads/main", base.sha);
	keep(CODE_AREA_IN_QORPERA_REF, base.sha);
	const left = { name: 0, clash: 0, notCommit: 0, older: 0, over: 0, other: 0 };
	const newest = (a: CodeImportRefSeen, b: CodeImportRefSeen) => b.time - a.time || byBytes(a.name, b.name);
	const tags = refs.filter((ref) => ref.name.startsWith("refs/tags/")).sort(newest);
	const own =
		sourceBranch === null || sourceBranch === defaultBranch
			? undefined
			: refs.find((ref) => ref.name === `refs/heads/${sourceBranch}`);
	const heads = refs
		.filter((ref) => ref.name.startsWith("refs/heads/") && ref !== base)
		.sort((a, b) => Number(b === own) - Number(a === own) || newest(a, b));
	left.other = refs.length - 1 - tags.length - heads.length;
	const since = Math.floor(now / 1000) - CODE_IMPORT_BRANCH_DAYS * 86_400;
	const consider = (
		ref: CodeImportRefSeen,
		name: string,
		eligible: boolean,
		recent: boolean,
		cap: number,
		count: number,
	) => {
		if (!eligible) left.notCommit += 1;
		else if (!recent) left.older += 1;
		else if (!named(name)) left.name += 1;
		else if (count >= cap) left.over += 1;
		else if (clashes(name)) left.clash += 1;
		else {
			keep(name, ref.sha);
			return 1;
		}
		return 0;
	};
	let keptTags = 0,
		keptHeads = 0;
	for (const tag of tags)
		keptTags += consider(
			tag,
			tag.name,
			tag.type === "commit" || (tag.type === "tag" && tag.peeledType === "commit"),
			true,
			CODE_IMPORT_TAGS,
			keptTags,
		);
	for (const head of heads)
		keptHeads += consider(
			head,
			`${CODE_IMPORT_IMPORTED_HEADS}${head.name.slice("refs/heads/".length)}`,
			head.type === "commit",
			head === own || head.time >= since,
			CODE_IMPORT_BRANCHES,
			keptHeads,
		);
	kept.sort((a, b) => byBytes(a.name, b.name));
	const finalSha = new Map(kept.map((ref) => [ref.name, ref.sha])),
		givenSha = new Map(refs.map((ref) => [ref.name, ref.sha]));
	const deletes = refs.filter((ref) => finalSha.get(ref.name) !== ref.sha),
		creates = kept.filter((ref) => givenSha.get(ref.name) !== ref.sha);
	const transaction = (lines: string[]) => (lines.length ? ["start", ...lines, "prepare", "commit"] : []);
	const commands = [
		...transaction(deletes.map((ref) => `delete ${ref.name}\0${ref.sha}`)),
		...transaction(creates.map((ref) => `create ${ref.name}\0${ref.sha}`)),
	];
	const leftOut = left.name + left.clash + left.notCommit + left.older + left.over + left.other;
	return {
		mainSha: base.sha,
		refs: kept,
		refsSha256: codeRefsSha256(kept),
		stdin: Buffer.from(commands.map((command) => `${command}\0`).join(""), "utf8"),
		tags: { seen: tags.length, kept: keptTags },
		branches: { seen: heads.length, kept: keptHeads },
		leftOut,
		leftOutBy: left,
	};
}

export function codeImportFileBranch(value: {
	branch: string | null;
	refs: readonly CodeBundleRef[];
	headSha: string | null;
}): string {
	const heads = (Array.isArray(value?.refs) ? value.refs : [])
		.filter((ref) => typeof ref?.name === "string" && ref.name.startsWith("refs/heads/"))
		.map((ref) => ({ branch: ref.name.slice("refs/heads/".length), sha: ref.sha }));
	const has = (branch: string) => heads.some((head) => head.branch === branch);
	let branch: string | undefined;
	if (value.branch !== null && value.branch !== undefined) branch = has(value.branch) ? value.branch : undefined;
	else if (heads.length === 1) branch = heads[0]?.branch;
	else if (has("main")) branch = "main";
	else if (has("master")) branch = "master";
	else {
		const atHead = heads.filter((head) => value.headSha !== null && head.sha === value.headSha);
		branch = atHead.length === 1 ? atHead[0]?.branch : undefined;
	}
	if (branch === undefined) throw refused("IMPORT_BRANCH_UNKNOWN");
	if (!codeImportBranchValid(branch)) throw refused("IMPORT_BRANCH_NAME");
	return branch;
}

export function codeImportLfsPointer(content: Uint8Array): boolean {
	return (
		content.byteLength < 1024 &&
		Buffer.from(content.buffer, content.byteOffset, content.byteLength)
			.toString("latin1")
			.startsWith("version https://git-lfs.github.com/spec/")
	);
}

const ALL = SCANNED.map((kind) => `(${CODE_IMPORT_KEY_PATTERNS[kind]})`).join("|");
const RULES = SCANNED.map((kind) => `-e 's#^([0-9]+):(${CODE_IMPORT_KEY_PATTERNS[kind]})$#\\1 ${kind}#p'`).join(" ");

export const CODE_IMPORT_SCAN = [
	"status=$1 list=$2 seconds=$3",
	"shift 3",
	"export LC_ALL=C",
	`{ timeout -k 10 "$seconds" "$@" <"$list"; echo "git $?" >>"$status"; } |`,
	`\t{ grep -a -b -o -E -e '${ALL}'; echo "grep $?" >>"$status"; } |`,
	`\t{ sed -n -E ${RULES}; echo "sed $?" >>"$status"; } |`,
	`\thead -c ${CODE_IMPORT_SCAN_OUTPUT_BYTES}`,
].join("\n");

export interface CodeImportScanHit {
	readonly offset: number;
	readonly kind: CodeImportScannedKind;
}

const SCAN_LINE = new RegExp(`^(0|[1-9][0-9]{0,12}) (${SCANNED.join("|")})$`);

export function codeImportScanAnswer(
	stdout: Uint8Array,
	status: string | null,
): { hits: CodeImportScanHit[]; all: boolean } {
	const fail = () => new CodeImportStop("failed", "IMPORT_SCAN_FAILED");
	if (!(stdout instanceof Uint8Array) || stdout.byteLength > CODE_IMPORT_SCAN_OUTPUT_BYTES) throw fail();
	const bounded = stdout.byteLength === CODE_IMPORT_SCAN_OUTPUT_BYTES;
	const lines = Buffer.from(stdout.buffer, stdout.byteOffset, stdout.byteLength).toString("latin1").split("\n");
	const last = lines.pop();
	if (last !== "" && !bounded) throw fail();
	const hits: CodeImportScanHit[] = [];
	for (const line of lines) {
		const hit = SCAN_LINE.exec(line);
		if (!hit) throw fail();
		hits.push({ offset: Number(hit[1]), kind: hit[2] as CodeImportScannedKind });
	}
	const said = new Map<string, number>();
	let readable = typeof status === "string";
	for (const line of (typeof status === "string" ? status : "").split("\n").filter(Boolean)) {
		const entry = /^(git|grep|sed) ([0-9]{1,3})$/.exec(line);
		if (!entry || said.has(entry[1] as string)) readable = false;
		else said.set(entry[1] as string, Number(entry[2]));
	}
	const all =
		readable &&
		!bounded &&
		said.size === 3 &&
		said.get("git") === 0 &&
		(said.get("grep") === 0 || said.get("grep") === 1) &&
		said.get("sed") === 0;
	return { hits, all };
}

export function codeImportScanBlobs(
	sizes: ArrayLike<number>,
	hits: readonly CodeImportScanHit[],
): { blobs: { index: number; kind: CodeImportScannedKind }[]; outside: number } {
	const sorted = [...hits].sort((a, b) => a.offset - b.offset);
	const found = new Map<number, Set<CodeImportScannedKind>>();
	let outside = 0,
		index = 0,
		start = 0;
	const size = (at: number) => {
		const value = sizes[at];
		if (!whole(value)) throw new Error("INVALID_CODE_IMPORT");
		return value;
	};
	for (const hit of sorted) {
		while (index < sizes.length) {
			const bytes = size(index),
				end = start + 47 + String(bytes).length + bytes + 1;
			if (hit.offset < end) break;
			start = end;
			index += 1;
		}
		if (index >= sizes.length) {
			outside += 1;
			continue;
		}
		const bytes = size(index),
			content = start + 47 + String(bytes).length;
		if (hit.offset < content || hit.offset >= content + bytes) {
			outside += 1;
			continue;
		}
		const kinds = found.get(index) ?? new Set<CodeImportScannedKind>();
		kinds.add(hit.kind);
		found.set(index, kinds);
	}
	const blobs = [...found]
		.sort(([a], [b]) => a - b)
		.flatMap(([at, kinds]) => SCANNED.filter((kind) => kinds.has(kind)).map((kind) => ({ index: at, kind })));
	return { blobs, outside };
}

export const CODE_IMPORT_LOOK_SCHEMA = "qorpera.code-import-look/v1";

export interface CodeImportLook {
	readonly schema: typeof CODE_IMPORT_LOOK_SCHEMA;
	readonly bytes: number;
	readonly defaultBranch: string | null;
	readonly mainSha: string;
	readonly commits: number;
	readonly firstAt: string | null;
	readonly lastAt: string | null;
	readonly authors30d: number;
	readonly tags: { readonly seen: number; readonly kept: number };
	readonly branches: { readonly seen: number; readonly kept: number };
	readonly lines?: CodeImportLines;
	readonly leftOut: number;
	readonly files: number;
	readonly entries: number;
	readonly biggest: { readonly path: string | null; readonly bytes: number };
	readonly lfs: { readonly pointers: number };
	readonly submodules: number;
	readonly refused: {
		readonly code: string | null;
		readonly paths: readonly (string | null)[];
		readonly more: number;
	};
	readonly secrets: {
		readonly found: number;
		readonly shown: readonly {
			readonly kind: CodeImportKeyKind;
			readonly path: string | null;
			readonly inMain: boolean;
		}[];
		readonly scan: { readonly blobs: number; readonly bytes: number; readonly all: boolean };
	};
	readonly fits: boolean;
	readonly why: string | null;
}

export interface CodeImportLine {
	readonly name: string | null;
	readonly ahead: number;
	readonly behind: number;
	readonly lastAt: string | null;
	readonly fits: boolean | null;
}
export interface CodeImportLines {
	readonly count: number;
	readonly changes: number;
	readonly shown: readonly CodeImportLine[];
}

export interface CodeImportLineSeen {
	readonly name: string;
	readonly ahead: number;
	readonly behind: number;
	readonly time: number;
	readonly fits: boolean | null;
}

function lineOrder(a: CodeImportLine, b: CodeImportLine): number {
	const last = (x: string | null, y: string | null) => (x === null ? 1 : 0) - (y === null ? 1 : 0);
	return (
		b.ahead - a.ahead ||
		last(a.lastAt, b.lastAt) ||
		byBytes(b.lastAt ?? "", a.lastAt ?? "") ||
		last(a.name, b.name) ||
		byBytes(a.name ?? "", b.name ?? "")
	);
}
const lineShown = (line: Omit<CodeImportLineSeen, "fits">) => ({
	name: codeImportShown(line.name),
	ahead: line.ahead,
	behind: line.behind,
	lastAt: codeImportTime(line.time),
	fits: null,
});

export function codeImportLinesShown<T extends Omit<CodeImportLineSeen, "fits">>(lines: readonly T[]): T[] {
	return [...lines]
		.sort((a, b) => lineOrder(lineShown(a), lineShown(b)) || byBytes(a.name, b.name))
		.slice(0, CODE_IMPORT_LOOK_LINES);
}

export interface CodeImportLookFacts {
	bytes: number;
	defaultBranch: string;
	mainSha: string;
	commits: number;
	firstAt: string | null;
	lastAt: string | null;
	authors30d: number;
	tags: { seen: number; kept: number };
	branches: { seen: number; kept: number };
	lines?: { count: number; changes: number; shown: readonly CodeImportLineSeen[] };
	leftOut: number;
	files: number;
	entries: number;
	biggest: { path: string; bytes: number } | null;
	lfsPointers: number;
	submodules: number;
	refused: { code: string; paths: readonly string[] } | null;
	secrets: readonly { kind: CodeImportKeyKind; path: string | null; inMain: boolean }[];
	scan: { blobs: number; bytes: number; all: boolean };
	why: string | null;
}

export function codeImportJsonbBound(value: unknown): number {
	const size = (item: unknown): number => {
		if (item === null || typeof item === "boolean") return 0;
		if (typeof item === "string") return utf8(item);
		if (typeof item === "number") return 9 + 2 * Math.ceil(String(Math.abs(Math.trunc(item))).length / 4);
		if (Array.isArray(item)) return 7 + 4 * item.length + item.reduce((sum: number, entry) => sum + size(entry), 0);
		if (typeof item === "object")
			return Object.entries(item as Record<string, unknown>).reduce(
				(sum, [key, entry]) => sum + 8 + utf8(key) + size(entry),
				7,
			);
		throw new Error("INVALID_CODE_IMPORT");
	};
	return 4 + size(value !== null && typeof value === "object" ? value : [value]);
}
const lookFits = (look: CodeImportLook) =>
	utf8(JSON.stringify(look)) <= CODE_IMPORT_LOOK_BYTES && codeImportJsonbBound(look) <= CODE_IMPORT_LOOK_BYTES;

export function codeImportLook(facts: CodeImportLookFacts): CodeImportLook {
	const refusedPaths = (facts.refused?.paths ?? []).map((path) => codeImportShown(path));
	const order = (kind: CodeImportKeyKind) => CODE_IMPORT_KEY_KINDS.indexOf(kind);
	const seen = new Set<string>();
	const shown = (facts.secrets ?? [])
		.map((hit) => ({ kind: hit.kind, path: codeImportShown(hit.path), inMain: hit.inMain === true }))
		.sort(
			(a, b) =>
				Number(b.inMain) - Number(a.inMain) ||
				order(a.kind) - order(b.kind) ||
				(a.path === null ? 1 : 0) - (b.path === null ? 1 : 0) ||
				byBytes(a.path ?? "", b.path ?? ""),
		)
		.filter((hit) => {
			const key = JSON.stringify(hit);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	const look = {
		schema: CODE_IMPORT_LOOK_SCHEMA,
		bytes: facts.bytes,
		defaultBranch: codeImportBranchValid(facts.defaultBranch) ? facts.defaultBranch : null,
		mainSha: facts.mainSha,
		commits: facts.commits,
		firstAt: facts.firstAt,
		lastAt: facts.lastAt,
		authors30d: facts.authors30d,
		tags: { seen: facts.tags?.seen, kept: facts.tags?.kept },
		branches: { seen: facts.branches?.seen, kept: facts.branches?.kept },
		...(facts.lines === undefined
			? {}
			: {
					lines: {
						count: facts.lines.count,
						changes: facts.lines.changes,
						shown: codeImportLinesShown(facts.lines.shown ?? []).map((line) => ({
							...lineShown(line),
							fits: line.fits,
						})),
					},
				}),
		leftOut: facts.leftOut,
		files: facts.files,
		entries: facts.entries,
		biggest: { path: codeImportShown(facts.biggest?.path), bytes: facts.biggest?.bytes ?? 0 },
		lfs: { pointers: facts.lfsPointers },
		submodules: facts.submodules,
		refused: {
			code: facts.refused?.code ?? null,
			paths: refusedPaths.slice(0, CODE_IMPORT_LOOK_PATHS),
			more: Math.max(0, refusedPaths.length - CODE_IMPORT_LOOK_PATHS),
		},
		secrets: {
			found: (facts.secrets ?? []).length,
			shown: shown.slice(0, CODE_IMPORT_LOOK_SHOWN),
			scan: { blobs: facts.scan?.blobs, bytes: facts.scan?.bytes, all: facts.scan?.all },
		},
		fits: facts.why === null,
		why: facts.why,
	} as CodeImportLook & {
		refused: { paths: (string | null)[]; more: number };
		secrets: { shown: CodeImportLook["secrets"]["shown"][number][] };
	};
	while (!lookFits(look)) {
		if (!look.secrets.shown.length) throw new Error("INVALID_CODE_IMPORT_LOOK");
		look.secrets.shown.pop();
	}
	return codeImportLookOf(look);
}

function closed<R extends string, O extends string = never>(
	value: unknown,
	required: readonly R[],
	optional: readonly O[],
	error: string,
): Record<R, unknown> & Partial<Record<O, unknown>> {
	try {
		return parseClosedRecord(value, error, required, optional) as Record<R, unknown> & Partial<Record<O, unknown>>;
	} catch {
		throw new Error(error);
	}
}

const time = (value: unknown) =>
	value === null || (typeof value === "string" && ISO.test(value) && Number.isFinite(Date.parse(value)));
const shownOrNull = (value: unknown) =>
	value === null || (typeof value === "string" && codeImportShown(value) === value);

export function codeImportLookOf(value: unknown): CodeImportLook {
	const fail = "INVALID_CODE_IMPORT_LOOK";
	const look = closed(
		value,
		[
			"schema",
			"bytes",
			"defaultBranch",
			"mainSha",
			"commits",
			"firstAt",
			"lastAt",
			"authors30d",
			"tags",
			"branches",
			"leftOut",
			"files",
			"entries",
			"biggest",
			"lfs",
			"submodules",
			"refused",
			"secrets",
			"fits",
			"why",
		],
		["lines"],
		fail,
	);
	const pair = (item: unknown, cap: number) => {
		const { seen, kept } = closed(item, ["seen", "kept"], [], fail);
		return whole(seen) && whole(kept) && kept <= seen && kept <= cap;
	};
	const linesFit = (item: unknown, kept: number) => {
		const { count, changes, shown } = closed(item, ["count", "changes", "shown"], [], fail);
		if (
			!whole(count) ||
			!whole(changes) ||
			count > kept ||
			count >= 1 !== changes >= 1 ||
			!Array.isArray(shown) ||
			shown.length > Math.min(CODE_IMPORT_LOOK_LINES, count)
		)
			return false;
		const read = shown.map((line) => closed(line, ["name", "ahead", "behind", "lastAt", "fits"], [], fail));
		if (
			!read.every(
				(line) =>
					shownOrNull(line.name) &&
					whole(line.ahead, 1) &&
					line.ahead <= changes &&
					whole(line.behind) &&
					time(line.lastAt) &&
					(line.fits === null || typeof line.fits === "boolean"),
			)
		)
			return false;
		const lines = read as unknown as CodeImportLine[];
		return lines.every((line, index) => index === 0 || lineOrder(lines[index - 1] as CodeImportLine, line) <= 0);
	};
	const biggest = closed(look.biggest, ["path", "bytes"], [], fail),
		lfs = closed(look.lfs, ["pointers"], [], fail),
		turnedDown = closed(look.refused, ["code", "paths", "more"], [], fail),
		secrets = closed(look.secrets, ["found", "shown", "scan"], [], fail),
		scan = closed(secrets.scan, ["blobs", "bytes", "all"], [], fail);
	const shown = secrets.shown,
		paths = turnedDown.paths;
	if (
		look.schema !== CODE_IMPORT_LOOK_SCHEMA ||
		!whole(look.bytes, 1) ||
		!shownOrNull(look.defaultBranch) ||
		(look.defaultBranch !== null && !codeImportBranchValid(look.defaultBranch as string)) ||
		typeof look.mainSha !== "string" ||
		!SHA.test(look.mainSha) ||
		!whole(look.commits, 1) ||
		!time(look.firstAt) ||
		!time(look.lastAt) ||
		!whole(look.authors30d) ||
		!pair(look.tags, CODE_IMPORT_TAGS) ||
		!pair(look.branches, CODE_IMPORT_BRANCHES) ||
		("lines" in look && !linesFit(look.lines, (look.branches as { kept: number }).kept)) ||
		!whole(look.leftOut) ||
		!whole(look.files) ||
		!whole(look.entries) ||
		!shownOrNull(biggest.path) ||
		!whole(biggest.bytes) ||
		!whole(lfs.pointers) ||
		!whole(look.submodules) ||
		!(
			turnedDown.code === null ||
			(typeof turnedDown.code === "string" && CODE_IMPORT_REFUSED_CODE.test(turnedDown.code))
		) ||
		!Array.isArray(paths) ||
		paths.length > CODE_IMPORT_LOOK_PATHS ||
		!paths.every(shownOrNull) ||
		!whole(turnedDown.more) ||
		(turnedDown.code === null && (paths.length > 0 || turnedDown.more > 0)) ||
		!whole(secrets.found) ||
		!Array.isArray(shown) ||
		shown.length > CODE_IMPORT_LOOK_SHOWN ||
		shown.length > secrets.found ||
		!shown.every((hit) => {
			const { kind, path, inMain } = closed(hit, ["kind", "path", "inMain"], [], fail);
			return (
				(CODE_IMPORT_KEY_KINDS as readonly unknown[]).includes(kind) &&
				shownOrNull(path) &&
				typeof inMain === "boolean"
			);
		}) ||
		!whole(scan.blobs) ||
		!whole(scan.bytes) ||
		typeof scan.all !== "boolean" ||
		!(look.why === null || (typeof look.why === "string" && CODE_IMPORT_REFUSED_CODE.test(look.why))) ||
		look.fits !== (look.why === null) ||
		(turnedDown.code !== null && look.why === null)
	)
		throw new Error(fail);
	const parsed = value as CodeImportLook;
	if (!lookFits(parsed)) throw new Error(fail);
	return parsed;
}

export function codeImportAuthors(emails: Iterable<string>): number {
	const seen = new Set<string>();
	for (const email of emails) {
		const address = String(email).trim().toLowerCase();
		if (
			!address ||
			address === "code@qorpera.com" ||
			address.endsWith("@coding.qorpera.com") ||
			address.includes("[bot]@")
		)
			continue;
		seen.add(address);
	}
	return seen.size;
}

export function codeImportTime(seconds: number): string | null {
	if (!Number.isSafeInteger(seconds) || seconds < -62_135_596_800 || seconds > 253_402_300_799) return null;
	return `${new Date(seconds * 1000).toISOString().slice(0, 19)}Z`;
}

export type CodeImportFrom =
	| { readonly github: string; readonly branch?: string }
	| { readonly file: string; readonly branch?: string };

export interface CodeImportInput {
	readonly from: CodeImportFrom;
	readonly via: "connection" | "public" | "file";
	readonly look: boolean;
	readonly maximumBytes: number;
	readonly fileSha256: string | null;
}

export function codeImportGitHubOf(value: string): { owner: string; name: string } {
	const [owner, name, more] = typeof value === "string" ? value.split("/") : [];
	if (more !== undefined) throw new Error("INVALID_CODE_IMPORT_INPUT");
	try {
		const repository = parseCloudCodingRepository({ host: "github.com", owner, name, baseBranch: "main" });
		return { owner: repository.owner, name: repository.name };
	} catch {
		throw new Error("INVALID_CODE_IMPORT_INPUT");
	}
}

export function codeImportInputOf(value: unknown): CodeImportInput {
	const fail = "INVALID_CODE_IMPORT_INPUT";
	const input = closed(value, ["from", "via", "look", "maximumBytes"], ["fileSha256"], fail);
	const from = closed(input.from, [], ["github", "file", "branch"], fail);
	const { via, look, maximumBytes, fileSha256 } = input;
	const branch = from.branch;
	if (
		(branch !== undefined &&
			(typeof branch !== "string" ||
				utf8(branch) > CODE_IMPORT_BRANCH_BYTES ||
				!codeImportHeaderRefValid(`refs/heads/${branch}`))) ||
		typeof look !== "boolean" ||
		!whole(maximumBytes, 1) ||
		maximumBytes > CODE_IMPORT_MAXIMUM_BYTES_LIMIT
	)
		throw new Error(fail);
	const branchKey = branch === undefined ? {} : { branch };
	if (from.github !== undefined && from.file === undefined) {
		if (typeof from.github !== "string" || (via !== "connection" && via !== "public") || fileSha256 !== undefined)
			throw new Error(fail);
		codeImportGitHubOf(from.github);
		return { from: { github: from.github, ...branchKey }, via, look, maximumBytes, fileSha256: null };
	}
	if (
		from.file === undefined ||
		from.github !== undefined ||
		typeof from.file !== "string" ||
		!codeImportIncomingPathValid(from.file) ||
		via !== "file" ||
		typeof fileSha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(fileSha256)
	)
		throw new Error(fail);
	return { from: { file: from.file, ...branchKey }, via, look, maximumBytes, fileSha256 };
}

export const CODE_IMPORT_STEPS = ["fetch", "read", "look", "close", "set-aside", "build", "open"] as const;
export type CodeImportStep = (typeof CODE_IMPORT_STEPS)[number];

export interface CodeImportRaw {
	readonly name: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly defaultBranch: string;
	readonly mainSha: string;
	readonly refs: number;
	readonly leftOut: number;
	readonly sourceBranch?: string;
}
export interface CodeImportKept {
	readonly name: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly refsSha256: string;
	readonly mainSha: string;
	readonly refs: number;
}
export interface CodeImportRecorded {
	readonly change: 1;
	readonly bundle: string;
	readonly mainSha: string;
}
export interface CodeImportProgress {
	readonly step?: CodeImportStep;
	readonly raw?: CodeImportRaw;
	readonly kept?: CodeImportKept;
	readonly at?: string;
	readonly setAside?: string | null;
	readonly built?: true;
	readonly relayRefused?: number;
	readonly recorded?: CodeImportRecorded;
	readonly waiting?: string;
}

const PROGRESS_OWN = ["step", "raw", "kept", "at", "setAside", "built", "relayRefused"] as const;
const SET_ASIDE = /^code\/_set-aside\/./;

function rawOf(value: unknown, fail: string): CodeImportRaw {
	const raw = closed(
		value,
		["name", "sha256", "bytes", "defaultBranch", "mainSha", "refs", "leftOut"],
		["sourceBranch"],
		fail,
	);
	if (
		typeof raw.name !== "string" ||
		!CODE_IMPORT_BUNDLE_NAME.test(raw.name) ||
		typeof raw.sha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(raw.sha256) ||
		!whole(raw.bytes, 1) ||
		typeof raw.defaultBranch !== "string" ||
		!codeImportBranchValid(raw.defaultBranch) ||
		typeof raw.mainSha !== "string" ||
		!SHA.test(raw.mainSha) ||
		!raw.name.endsWith(`-${raw.mainSha.slice(0, 12)}`) ||
		!whole(raw.refs, 1) ||
		!whole(raw.leftOut) ||
		(raw.sourceBranch !== undefined &&
			(typeof raw.sourceBranch !== "string" ||
				!codeImportBranchValid(raw.sourceBranch) ||
				raw.sourceBranch === raw.defaultBranch))
	)
		throw new Error(fail);
	return {
		name: raw.name,
		sha256: raw.sha256,
		bytes: raw.bytes,
		defaultBranch: raw.defaultBranch,
		mainSha: raw.mainSha,
		refs: raw.refs,
		leftOut: raw.leftOut,
		...(raw.sourceBranch === undefined ? {} : { sourceBranch: raw.sourceBranch as string }),
	};
}

function keptOf(value: unknown, fail: string): CodeImportKept {
	const kept = closed(value, ["name", "sha256", "bytes", "refsSha256", "mainSha", "refs"], [], fail);
	if (
		typeof kept.name !== "string" ||
		!CODE_BUNDLE_NAME.test(kept.name) ||
		typeof kept.sha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(kept.sha256) ||
		!whole(kept.bytes, 1) ||
		typeof kept.refsSha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(kept.refsSha256) ||
		typeof kept.mainSha !== "string" ||
		!SHA.test(kept.mainSha) ||
		!kept.name.endsWith(`-${kept.mainSha.slice(0, 12)}`) ||
		!whole(kept.refs, 2)
	)
		throw new Error(fail);
	return {
		name: kept.name,
		sha256: kept.sha256,
		bytes: kept.bytes,
		refsSha256: kept.refsSha256,
		mainSha: kept.mainSha,
		refs: kept.refs,
	};
}

export function codeImportProgressOf(value: unknown): CodeImportProgress {
	const fail = "INVALID_CODE_IMPORT_PROGRESS";
	if (value === null || value === undefined) return {};
	const input = closed(value, [], [...PROGRESS_OWN, "recorded", "waiting"], fail);
	const progress: Record<string, unknown> = {};
	if (input.step !== undefined) {
		if (!(CODE_IMPORT_STEPS as readonly unknown[]).includes(input.step)) throw new Error(fail);
		progress.step = input.step;
	}
	if (input.raw !== undefined) progress.raw = rawOf(input.raw, fail);
	if (input.kept !== undefined) progress.kept = keptOf(input.kept, fail);
	if (input.at !== undefined) {
		if (typeof input.at !== "string" || !AT.test(input.at)) throw new Error(fail);
		progress.at = input.at;
	}
	if (input.setAside !== undefined) {
		const { setAside } = input;
		if (setAside !== null && (typeof setAside !== "string" || !SET_ASIDE.test(setAside) || utf8(setAside) > 1024))
			throw new Error(fail);
		progress.setAside = setAside;
	}
	if (input.built !== undefined) {
		if (input.built !== true) throw new Error(fail);
		progress.built = true;
	}
	if (input.relayRefused !== undefined) {
		if (!whole(input.relayRefused) || input.relayRefused > CODE_IMPORT_RELAY_REFUSALS) throw new Error(fail);
		progress.relayRefused = input.relayRefused;
	}
	if (input.recorded !== undefined) {
		const recorded = closed(input.recorded, ["change", "bundle", "mainSha"], [], fail);
		if (
			recorded.change !== 1 ||
			typeof recorded.bundle !== "string" ||
			!CODE_BUNDLE_NAME.test(recorded.bundle) ||
			typeof recorded.mainSha !== "string" ||
			!SHA.test(recorded.mainSha)
		)
			throw new Error(fail);
		progress.recorded = { change: 1, bundle: recorded.bundle, mainSha: recorded.mainSha };
	}
	if (input.waiting !== undefined) {
		if (typeof input.waiting !== "string" || !/^[A-Z][A-Z0-9_]{1,60}$/.test(input.waiting)) throw new Error(fail);
		progress.waiting = input.waiting;
	}
	return progress as CodeImportProgress;
}

export function codeImportProgressValue(progress: CodeImportProgress): Record<string, unknown> {
	const own: Record<string, unknown> = {};
	for (const key of PROGRESS_OWN) if (progress?.[key] !== undefined) own[key] = progress[key];
	const checked = codeImportProgressOf(own) as Record<string, unknown>;
	const sent: Record<string, unknown> = {};
	for (const key of PROGRESS_OWN) if (checked[key] !== undefined) sent[key] = checked[key];
	if (
		utf8(JSON.stringify(sent)) > CODE_IMPORT_PROGRESS_SENT_BYTES ||
		codeImportJsonbBound(sent) > CODE_IMPORT_PROGRESS_SENT_BYTES
	)
		throw new Error("INVALID_CODE_IMPORT_PROGRESS");
	return sent;
}

export interface CodeImportRequest {
	readonly requestId: string;
	readonly token: string;
	readonly leaseUntil: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly owner: string;
	readonly name: string;
	readonly kind: "import";
	readonly input: CodeImportInput;
	readonly progress: CodeImportProgress;
	readonly looked: CodeImportLook | null;
}

export function codeImportRequestOf(value: unknown): CodeImportRequest {
	const fail = "INVALID_CODE_IMPORT_REQUEST";
	const entry = closed(
		value,
		[
			"requestId",
			"token",
			"leaseUntil",
			"companyId",
			"environmentId",
			"owner",
			"name",
			"kind",
			"input",
			"progress",
			"looked",
		],
		[],
		fail,
	);
	const { requestId, token, leaseUntil, companyId, environmentId, owner, name } = entry;
	if (
		![requestId, token, companyId, environmentId].every((id) => isUuid(id)) ||
		entry.kind !== "import" ||
		typeof leaseUntil !== "string" ||
		!Number.isFinite(Date.parse(leaseUntil))
	)
		throw new Error(fail);
	try {
		parseCloudCodingRepository({ host: "qorpera", owner, name, baseBranch: "main" });
	} catch {
		throw new Error(fail);
	}
	return {
		requestId: requestId as string,
		token: token as string,
		leaseUntil,
		companyId: companyId as string,
		environmentId: environmentId as string,
		owner: owner as string,
		name: name as string,
		kind: "import",
		input: codeImportInputOf(entry.input),
		progress: codeImportProgressOf(entry.progress),
		looked: entry.looked === null ? null : codeImportLookOf(entry.looked),
	};
}

export type CodeImportOutcome = { readonly schema: "qorpera.code-request-outcome/v1" } & (
	| {
			readonly state: "done";
			readonly result: "imported";
			readonly change: 1;
			readonly mainSha: string;
			readonly bundle: string;
			readonly rawBundle: string;
			readonly setAside: string | null;
	  }
	| { readonly state: "done"; readonly result: "looked" }
	| { readonly state: "refused"; readonly code: string }
	| { readonly state: "failed"; readonly code: string }
	| { readonly state: "busy" }
);

export function codeImportOutcomeOf(value: unknown): CodeImportOutcome {
	const fail = "INVALID_CODE_IMPORT_OUTCOME";
	const schema = "qorpera.code-request-outcome/v1";
	const head = closed(
		value,
		["schema", "state"],
		["result", "change", "mainSha", "bundle", "rawBundle", "setAside", "code"],
		fail,
	);
	if (head.schema !== schema) throw new Error(fail);
	if (head.state === "busy") {
		closed(value, ["schema", "state"], [], fail);
		return { schema, state: "busy" };
	}
	if (head.state === "refused" || head.state === "failed") {
		const { code } = closed(value, ["schema", "state", "code"], [], fail);
		const pattern = head.state === "refused" ? CODE_IMPORT_REFUSED_CODE : CODE_IMPORT_FAILED_CODE;
		if (typeof code !== "string" || !pattern.test(code)) throw new Error(fail);
		return { schema, state: head.state, code };
	}
	if (head.state !== "done") throw new Error(fail);
	if (head.result === "looked") {
		closed(value, ["schema", "state", "result"], [], fail);
		return { schema, state: "done", result: "looked" };
	}
	const done = closed(
		value,
		["schema", "state", "result", "change", "mainSha", "bundle", "rawBundle", "setAside"],
		[],
		fail,
	);
	if (
		done.result !== "imported" ||
		done.change !== 1 ||
		typeof done.mainSha !== "string" ||
		!SHA.test(done.mainSha) ||
		typeof done.bundle !== "string" ||
		!CODE_BUNDLE_NAME.test(done.bundle) ||
		typeof done.rawBundle !== "string" ||
		!CODE_IMPORT_BUNDLE_NAME.test(done.rawBundle) ||
		!(
			done.setAside === null ||
			(typeof done.setAside === "string" && SET_ASIDE.test(done.setAside) && utf8(done.setAside) <= 1024)
		)
	)
		throw new Error(fail);
	return {
		schema,
		state: "done",
		result: "imported",
		change: 1,
		mainSha: done.mainSha,
		bundle: done.bundle,
		rawBundle: done.rawBundle,
		setAside: done.setAside as string | null,
	};
}

export const CODE_IMPORT_RECORD_SCHEMA = "qorpera.code-import-record/v1";
export interface CodeImportRecord {
	readonly schema: typeof CODE_IMPORT_RECORD_SCHEMA;
	readonly bundle: string;
	readonly mainSha: string;
	readonly files: number;
}
export function codeImportRecord(value: { bundle: string; mainSha: string; files: number }): CodeImportRecord {
	const { bundle, mainSha, files } = closed(value, ["bundle", "mainSha", "files"], [], "INVALID_CODE_IMPORT_RECORD");
	if (
		typeof bundle !== "string" ||
		!CODE_BUNDLE_NAME.test(bundle) ||
		typeof mainSha !== "string" ||
		!SHA.test(mainSha) ||
		!bundle.endsWith(`-${mainSha.slice(0, 12)}`) ||
		!whole(files)
	)
		throw new Error("INVALID_CODE_IMPORT_RECORD");
	return { schema: CODE_IMPORT_RECORD_SCHEMA, bundle, mainSha, files };
}

export const CODE_IMPORT_RPCS = ["qorpera_code_import_looked", "qorpera_code_import_record"] as const;

export function codeImportLookedAnswer(value: unknown): "recorded" | "lost" {
	const answer = value as Record<string, unknown> | null;
	if (
		answer &&
		typeof answer === "object" &&
		!Array.isArray(answer) &&
		Object.keys(answer).sort().join() === "schema,state" &&
		answer.schema === "qorpera.code-import-looked/v1" &&
		(answer.state === "recorded" || answer.state === "lost")
	)
		return answer.state;
	throw new Error("CODE_IMPORT_LOOKED_UNCONFIRMED");
}

export function codeImportRecordedAnswer(value: unknown): { state: "recorded"; change: 1 } | { state: "lost" } {
	const answer = value as Record<string, unknown> | null;
	const keys = answer && typeof answer === "object" && !Array.isArray(answer) ? Object.keys(answer).sort().join() : "";
	if (answer && answer.schema === "qorpera.code-import-recorded/v1") {
		if (keys === "change,schema,state" && answer.state === "recorded" && answer.change === 1)
			return { state: "recorded", change: 1 };
		if (keys === "schema,state" && answer.state === "lost") return { state: "lost" };
	}
	throw new Error("CODE_IMPORT_RECORD_UNCONFIRMED");
}

export interface CodeImportSink {
	write(chunk: Uint8Array, signal?: AbortSignal): Promise<void>;
}

export interface CodeImportFetched {
	readonly sha256: string;
	readonly bytes: number;
	readonly defaultBranch: string;
	readonly mainSha: string;
	readonly refs: readonly CodeBundleRef[];
	readonly leftOut: number;
	readonly sourceBranch?: string | null;
}

export interface CodeImportFetchOptions {
	readonly transport: CodeImportTransport;
	readonly repository: { readonly owner: string; readonly name: string };
	readonly branch: string | null;
	readonly maximumBytes: number;
	readonly signal: AbortSignal;
}
export type CodeImportFetch = (options: CodeImportFetchOptions, writer: CodeImportSink) => Promise<CodeImportFetched>;

export interface CodeImportBundleFacts {
	readonly environmentId: string;
	readonly createdAt: string;
	readonly from: CodeImportFrom;
	readonly defaultBranch: string;
	readonly sourceBranch?: string;
	readonly mainSha: string;
	readonly refs: readonly CodeBundleRef[];
	readonly leftOut: number;
	readonly sha256: string;
	readonly bytes: number;
	readonly executorOwner: string;
}
export interface CodeImportBundleManifest {
	readonly schema: typeof CODE_IMPORT_BUNDLE_SCHEMA;
	readonly companyId: string;
	readonly environmentId: string;
	readonly repository: { readonly host: "qorpera"; readonly owner: string; readonly name: string };
	readonly createdAt: string;
	readonly from: CodeImportFrom;
	readonly defaultBranch: string;
	readonly sourceBranch?: string;
	readonly mainSha: string;
	readonly refs: readonly CodeBundleRef[];
	readonly refsCount: number;
	readonly leftOut: number;
	readonly sha256: string;
	readonly bytes: number;
	readonly executorOwner: string;
}
export interface CodeImportBundleWriter extends CodeImportSink {
	commit(name: string, facts: CodeImportBundleFacts, signal?: AbortSignal): Promise<CodeImportBundleManifest>;
	abort(): Promise<void>;
}
export interface CodeImportBundleStore {
	begin(
		target: CodeBundleTarget,
		options: { kind: "import"; expectedBytes?: number; maximumBytes?: number },
		signal?: AbortSignal,
	): Promise<CodeImportBundleWriter>;
	readImport(
		target: CodeBundleTarget,
		name: string,
		signal?: AbortSignal,
	): Promise<{ manifest: CodeImportBundleManifest; pieces: AsyncIterable<Uint8Array> }>;
	names(target: CodeBundleTarget, signal?: AbortSignal): Promise<string[]>;
	remove(target: CodeBundleTarget, name: string, signal?: AbortSignal): Promise<boolean>;
}

export interface CodeImportReadValue {
	readonly repository: CloudCodingRepository;
	readonly path: string;
	readonly sha256: string;
	readonly branch: string | null;
	readonly maximumBytes: number;
}
export type CodeImportReadJob = (
	job: CodeHostJob,
	value: CodeImportReadValue,
	sink: CodeImportSink,
) => Promise<CodeImportFetched>;

export interface CodeImportLookValue {
	readonly repository: CloudCodingRepository;
	readonly raw: CodeImportRaw;
	readonly look: boolean;
	readonly now: number;
}
export type CodeImportLooked =
	| { readonly state: "looked"; readonly look: CodeImportLook }
	| {
			readonly state: "kept";
			readonly look: CodeImportLook;
			readonly bundle: {
				readonly sha256: string;
				readonly bytes: number;
				readonly gitVersion: string;
				readonly refs: readonly CodeAreaRef[];
				readonly refsSha256: string;
				readonly mainSha: string;
			};
	  };
export type CodeImportLookJob = (
	job: CodeHostJob,
	value: CodeImportLookValue,
	source: AsyncIterable<Uint8Array>,
	sink: CodeBundleSink,
	options?: { fsckMs?: number; scanSeconds?: number; chunkBytes?: number },
) => Promise<CodeImportLooked>;

export interface CodeImportJobs {
	readonly read: CodeImportReadJob;
	readonly look: CodeImportLookJob;
}
