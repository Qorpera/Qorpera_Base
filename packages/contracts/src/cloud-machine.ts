import { parseCloudCodingCommandReceipt } from "./cloud-coding-command.ts";
import {
	hasExactKeys,
	hasLoneSurrogate,
	isRecord,
	SHA256_HEX_PATTERN as SHA,
	UUID_PATTERN as UUID,
	utf8ByteLength,
} from "./wire-values.ts";

export interface CloudMachineCommandReceipt {
	readonly schema: "qorpera.machine-command-result/v1";
	readonly machineId: string;
	readonly commandId: string;
	readonly inputSha256: string;
	readonly state: "running" | "succeeded" | "failed" | "cancelled" | "lost" | "unconfirmed";
	readonly exitCode: number | null;
	readonly output: string;
	readonly truncated: boolean;
	readonly log: {
		readonly offset: number;
		readonly nextOffset: number;
		readonly totalBytes: number;
		readonly limitBytes: number;
		readonly limitReached: boolean;
	};
	readonly companyFolder?: CloudMachineCommandFolder;
}

export interface CloudMachineCommandFolder {
	readonly company: "mounted" | "pending" | "none";
	readonly why?: string;
	readonly heldBack?: string;
	readonly lost?: string;
	readonly notSaved?: readonly CloudMachineFolderNotSaved[];
	readonly moreNotSaved?: number;
	readonly stillNotSaved?: readonly CloudMachineFolderNotSaved[];
	readonly moreStillNotSaved?: number;
}

export interface CloudMachineFolderNotSaved {
	readonly path: string;
	readonly outcome: string;
	readonly reason?: string;
}

export const CLOUD_MACHINE_FOLDER_LIMITS = /* @__PURE__ */ Object.freeze({
	sentence: 300,
	path: 300,
	outcome: 64,
	reason: 200,
	notSaved: 8,
	bytes: 1536,
});

export const CLOUD_MACHINE_FOLDER_LOST: Readonly<Record<string, string>> = /* @__PURE__ */ Object.freeze({
	restart_unproven: "the executor restarted the machine because it could not prove what the machine read in /company",
	restart_view_closed: "the executor restarted the machine because its /company view was closed",
	restart_view_gone: "the executor restarted the machine because the company folder service lost its /company view",
	moved_unchecked: "the machine moved to a new disk because a command ran on the old one before /company was checked",
	moved_starter:
		"the machine moved to a new disk because the agent or member who started it no longer reads the whole company folder",
	moved_unreadable: "the machine moved to a new disk because something it read in /company is no longer readable",
});

export function isCloudMachineFolderLost(value: unknown): value is string {
	return typeof value === "string" && Object.hasOwn(CLOUD_MACHINE_FOLDER_LOST, value);
}

export function cloudMachineFolderBytes(folder: CloudMachineCommandFolder): number {
	return utf8ByteLength(JSON.stringify(JSON.stringify(folder)).replace(/[<>&\u2028\u2029]/g, "\\u0000"));
}

const folderText = (value: unknown, limit: number): value is string =>
	typeof value === "string" &&
	value.trim() !== "" &&
	value.length <= limit &&
	!/[\0-\x1f\x7f]/u.test(value) &&
	!hasLoneSurrogate(value);

const FOLDER_KEYS = /* @__PURE__ */ Object.freeze([
	"company",
	"why",
	"heldBack",
	"lost",
	"notSaved",
	"moreNotSaved",
	"stillNotSaved",
	"moreStillNotSaved",
]);
const FOLDER_ENTRY_KEYS = /* @__PURE__ */ Object.freeze(["path", "outcome", "reason"]);
const MACHINE_RECEIPT_KEYS = /* @__PURE__ */ Object.freeze([
	"commandId",
	"exitCode",
	"inputSha256",
	"log",
	"machineId",
	"output",
	"schema",
	"state",
	"truncated",
]);
const MACHINE_RECEIPT_WITH_FOLDER_KEYS = /* @__PURE__ */ Object.freeze([...MACHINE_RECEIPT_KEYS, "companyFolder"]);
const MACHINE_REQUEST_KEYS = /* @__PURE__ */ Object.freeze([
	"command",
	"commandId",
	"inputSha256",
	"machineId",
	"schema",
	"timeoutMs",
]);

export function parseCloudMachineCommandFolder(value: unknown): CloudMachineCommandFolder {
	const fail = () => new Error("Invalid machine command folder report");
	if (!isRecord(value)) throw fail();
	const L = CLOUD_MACHINE_FOLDER_LIMITS;
	const badCount = (n: unknown) => n !== undefined && (!Number.isSafeInteger(n) || Number(n) < 1);
	if (
		Object.keys(value).some((key) => !FOLDER_KEYS.includes(key)) ||
		!["mounted", "pending", "none"].includes(value.company as string) ||
		(value.company === "none") !== (value.why !== undefined) ||
		(value.why !== undefined && !folderText(value.why, L.sentence)) ||
		(value.heldBack !== undefined && !folderText(value.heldBack, L.sentence)) ||
		(value.lost !== undefined && !folderText(value.lost, L.sentence)) ||
		badCount(value.moreNotSaved) ||
		badCount(value.moreStillNotSaved)
	)
		throw fail();
	const paths = (list: unknown): readonly CloudMachineFolderNotSaved[] | undefined => {
		if (list === undefined) return undefined;
		if (!Array.isArray(list) || list.length < 1 || list.length > L.notSaved) throw fail();
		return Object.freeze(
			list.map((item: unknown) => {
				if (!isRecord(item)) throw fail();
				if (
					Object.keys(item).some((key) => !FOLDER_ENTRY_KEYS.includes(key)) ||
					!folderText(item.path, L.path) ||
					typeof item.outcome !== "string" ||
					!/^[a-z][a-z_]{0,63}$/.test(item.outcome) ||
					item.outcome === "saved" ||
					(item.reason !== undefined && !folderText(item.reason, L.reason))
				)
					throw fail();
				return Object.freeze({
					path: item.path,
					outcome: item.outcome,
					...(item.reason !== undefined ? { reason: item.reason as string } : {}),
				});
			}),
		);
	};
	const notSaved = paths(value.notSaved);
	const stillNotSaved = paths(value.stillNotSaved);
	const folder: CloudMachineCommandFolder = Object.freeze({
		company: value.company as CloudMachineCommandFolder["company"],
		...(value.why !== undefined ? { why: value.why as string } : {}),
		...(value.heldBack !== undefined ? { heldBack: value.heldBack as string } : {}),
		...(value.lost !== undefined ? { lost: value.lost as string } : {}),
		...(notSaved ? { notSaved } : {}),
		...(value.moreNotSaved !== undefined ? { moreNotSaved: value.moreNotSaved as number } : {}),
		...(stillNotSaved ? { stillNotSaved } : {}),
		...(value.moreStillNotSaved !== undefined ? { moreStillNotSaved: value.moreStillNotSaved as number } : {}),
	});
	if (cloudMachineFolderBytes(folder) > L.bytes) throw fail();
	return folder;
}

export function parseCloudMachineCommandReceipt(value: unknown): CloudMachineCommandReceipt {
	if (!isRecord(value)) throw new Error("Invalid machine command result");
	const hasCompanyFolder = Object.hasOwn(value, "companyFolder");
	if (
		!hasExactKeys(value, hasCompanyFolder ? MACHINE_RECEIPT_WITH_FOLDER_KEYS : MACHINE_RECEIPT_KEYS) ||
		value.schema !== "qorpera.machine-command-result/v1" ||
		typeof value.machineId !== "string" ||
		!UUID.test(value.machineId)
	)
		throw new Error("Invalid machine command result");
	const { machineId, schema: _schema, companyFolder, ...rest } = value;
	const folder = hasCompanyFolder ? parseCloudMachineCommandFolder(companyFolder) : undefined;
	const checked = parseCloudCodingCommandReceipt({
		...rest,
		schema: "qorpera.coding-command-result/v2",
		workerId: machineId,
		state: value.state === "lost" ? "unconfirmed" : value.state,
	});
	if (checked.state === "machine_stopped" || checked.log.gapBytes !== undefined)
		throw new Error("Invalid machine command result");
	return Object.freeze({
		schema: "qorpera.machine-command-result/v1",
		machineId,
		commandId: checked.commandId,
		inputSha256: checked.inputSha256,
		state: value.state as CloudMachineCommandReceipt["state"],
		exitCode: checked.exitCode,
		output: checked.output,
		truncated: checked.truncated,
		log: checked.log,
		...(folder ? { companyFolder: folder } : {}),
	}) as CloudMachineCommandReceipt;
}

export interface CloudMachineCommandRequest {
	readonly schema: "qorpera.machine-command-request/v1";
	readonly machineId: string;
	readonly commandId: string;
	readonly inputSha256: string;
	readonly command: string;
	readonly timeoutMs: number | null;
}

export function parseCloudMachineCommandRequest(value: unknown): CloudMachineCommandRequest {
	if (!isRecord(value)) throw new Error("Invalid machine command request");
	if (
		!hasExactKeys(value, MACHINE_REQUEST_KEYS) ||
		value.schema !== "qorpera.machine-command-request/v1" ||
		typeof value.machineId !== "string" ||
		!UUID.test(value.machineId) ||
		typeof value.commandId !== "string" ||
		!UUID.test(value.commandId) ||
		typeof value.inputSha256 !== "string" ||
		!SHA.test(value.inputSha256) ||
		typeof value.command !== "string" ||
		!value.command.trim() ||
		value.command.includes("\0") ||
		hasLoneSurrogate(value.command) ||
		utf8ByteLength(value.command) > 16384 ||
		(value.timeoutMs !== null && (!Number.isSafeInteger(value.timeoutMs) || Number(value.timeoutMs) < 1000))
	)
		throw new Error("Invalid machine command request");
	return Object.freeze({ ...value }) as unknown as CloudMachineCommandRequest;
}

export const CLOUD_MACHINE_GUEST_PATHS = /* @__PURE__ */ Object.freeze({
	helper: "/opt/qorpera-machine/cloud-machine-guest.mjs",
	state: "/var/lib/qorpera-machine",
	runtime: "/run/qorpera-machine",
	slice: "qorpera-machine.slice",
	unitPrefix: "qorpera-machine-command-",
});

export const CLOUD_MACHINE_HOME = /* @__PURE__ */ Object.freeze({
	codex: "/opt/qorpera-machine/codex",
	codexSha256: "9d6a86ec6e280e43d76653d9514aa92769ec67ec157e4ff3bb598fb4a4b48211",
	sftpServer: "/usr/lib/openssh/sftp-server",
	unitPrefix: "qorpera-machine-home-",
	cwd: "/company",
	account: "qorpera-agent",
	uid: 2000,
	gid: 2000,
	home: "/var/lib/qorpera-agent",
});
