import {
	hasExactKeys,
	hasLoneSurrogate,
	isRecord,
	SHA256_HEX_PATTERN as SHA,
	UUID_PATTERN as UUID,
	utf8ByteLength,
} from "./wire-values.ts";

export const CODING_GUEST_HELPER_MAX_BYTES = 131_072;

export interface CloudCodingCommandScope {
	readonly workerId: string;
	readonly vmId: string;
	readonly requestId: string;
	readonly turn: number;
}

export interface CloudCodingCommandReceipt {
	readonly schema: "qorpera.coding-command-result/v2";
	readonly workerId: string;
	readonly commandId: string;
	readonly inputSha256: string;
	readonly state: "running" | "succeeded" | "failed" | "cancelled" | "unconfirmed" | "machine_stopped";
	readonly exitCode: number | null;
	readonly output: string;
	readonly truncated: boolean;
	readonly log: {
		readonly offset: number;
		readonly nextOffset: number;
		readonly totalBytes: number;
		readonly limitBytes: number;
		readonly limitReached: boolean;
		readonly gapBytes?: number;
	};
}

export const CLOUD_CODING_COMMAND_PAGE_BYTES = 65_536;
export const CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES = 16_384;

export interface CloudCodingCommandRead {
	readonly commandId: string;
	readonly offset?: number;
	readonly limit?: number;
	readonly tail?: boolean;
}

const READ_KEYS = /* @__PURE__ */ Object.freeze(["commandId", "offset", "limit", "tail"]);
const RECEIPT_KEYS = /* @__PURE__ */ Object.freeze([
	"commandId",
	"exitCode",
	"inputSha256",
	"log",
	"output",
	"schema",
	"state",
	"truncated",
	"workerId",
]);
const RECEIPT_LOG_KEYS = /* @__PURE__ */ Object.freeze([
	"limitBytes",
	"limitReached",
	"nextOffset",
	"offset",
	"totalBytes",
]);
const RECEIPT_LOG_WITH_GAP_KEYS = /* @__PURE__ */ Object.freeze([
	"gapBytes",
	"limitBytes",
	"limitReached",
	"nextOffset",
	"offset",
	"totalBytes",
]);
const RECEIPT_STATES = /* @__PURE__ */ Object.freeze([
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"unconfirmed",
	"machine_stopped",
]);

export function parseCloudCodingCommandRead(value: unknown): CloudCodingCommandRead {
	if (!isRecord(value)) throw new Error("Invalid coding log read");
	if (
		Object.keys(value).some((key) => !READ_KEYS.includes(key)) ||
		typeof value.commandId !== "string" ||
		!UUID.test(value.commandId) ||
		(value.offset !== undefined && (!Number.isSafeInteger(value.offset) || Number(value.offset) < 0)) ||
		(value.limit !== undefined &&
			(!Number.isSafeInteger(value.limit) ||
				Number(value.limit) < 4 ||
				Number(value.limit) > CLOUD_CODING_COMMAND_PAGE_BYTES)) ||
		(value.tail !== undefined && typeof value.tail !== "boolean") ||
		(value.tail === true && value.offset !== undefined)
	)
		throw new Error("Invalid coding log read");
	return Object.freeze({
		commandId: value.commandId,
		...(value.tail ? { tail: true } : { offset: value.offset ?? 0 }),
		limit: value.limit ?? 4096,
	}) as CloudCodingCommandRead;
}

export function parseCloudCodingCommandReceipt(value: unknown): CloudCodingCommandReceipt {
	if (!isRecord(value)) throw new Error("Invalid coding command result");
	const output = value.output;
	const outputBytes = typeof output === "string" ? utf8ByteLength(output) : -1;
	if (
		!hasExactKeys(value, RECEIPT_KEYS) ||
		value.schema !== "qorpera.coding-command-result/v2" ||
		typeof value.workerId !== "string" ||
		!UUID.test(value.workerId) ||
		typeof value.commandId !== "string" ||
		!UUID.test(value.commandId) ||
		typeof value.inputSha256 !== "string" ||
		!SHA.test(value.inputSha256) ||
		typeof value.state !== "string" ||
		!RECEIPT_STATES.includes(value.state) ||
		typeof output !== "string" ||
		outputBytes > CLOUD_CODING_COMMAND_PAGE_BYTES ||
		hasLoneSurrogate(output) ||
		typeof value.truncated !== "boolean" ||
		(value.state === "succeeded"
			? value.exitCode !== 0
			: value.state === "failed"
				? !Number.isInteger(value.exitCode) || Number(value.exitCode) < 1 || Number(value.exitCode) > 255
				: value.exitCode !== null)
	)
		throw new Error("Invalid coding command result");
	const log = value.log;
	if (!isRecord(log)) throw new Error("Invalid coding command log");
	const hasGap = Object.hasOwn(log, "gapBytes");
	if (
		!hasExactKeys(log, hasGap ? RECEIPT_LOG_WITH_GAP_KEYS : RECEIPT_LOG_KEYS) ||
		(hasGap && (!Number.isSafeInteger(log.gapBytes) || Number(log.gapBytes) < 1)) ||
		![log.offset, log.nextOffset, log.totalBytes, log.limitBytes].every(
			(n) => Number.isSafeInteger(n) && Number(n) >= 0,
		) ||
		Number(log.limitBytes) < 1048576 ||
		Number(log.limitBytes) > 1073741824 ||
		Number(log.offset) > Number(log.nextOffset) ||
		Number(log.nextOffset) > Number(log.totalBytes) ||
		Number(log.nextOffset) - Number(log.offset) > outputBytes ||
		Number(log.totalBytes) > Number(log.limitBytes) ||
		typeof log.limitReached !== "boolean" ||
		(log.limitReached && log.totalBytes !== log.limitBytes) ||
		value.truncated !== (Number(log.nextOffset) < Number(log.totalBytes) || log.limitReached) ||
		(log.nextOffset === log.offset && output !== "")
	)
		throw new Error("Invalid coding command log");
	return Object.freeze({ ...value, log: Object.freeze({ ...log }) }) as unknown as CloudCodingCommandReceipt;
}
