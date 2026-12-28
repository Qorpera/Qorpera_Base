import { createHash } from "node:crypto";
import {
	CloudRequestTimeoutError,
	readBoundedCloudResponse,
	withCloudDeadline,
} from "@qorpera/cloud-client/cloud-request";
import {
	type CloudCodingCommandRead,
	type CloudMachineCommandReceipt,
	isCloudMachineFolderLost,
	isRecord,
	parseCloudCodingCommandRead,
	parseCloudMachineCommandReceipt,
	UUID_PATTERN as UUID,
} from "@qorpera/contracts";
import { CloudCommandPages } from "./cloud-command-pages.ts";
import { isValidBase64UrlToken, parseTrustedOrigin } from "./cloud-http-server-kit.ts";
import { MACHINE_ACCOUNT_FILL_REFUSALS } from "./cloud-machine-account-fill.ts";
import { MACHINE_CODING_VALUE_REFUSALS } from "./cloud-machine-coding-value.ts";
import {
	MACHINE_SCREEN_MAX_PNG_BYTES,
	MACHINE_SCREEN_MAX_SETTLE_MS,
	MACHINE_SCREEN_REFUSALS,
	type MachineScreenAction,
	type MachineScreenHeader,
	parseMachineScreenAction,
	parseMachineScreenHeader,
} from "./cloud-machine-screen.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";

export const CLOUD_MACHINE_TOOL_VERSION = "qorpera.machine-tools/v1";
const HASH = /^[0-9a-f]{64}$/;
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;
const REQUEST_LIMIT = 128 * 1024;
const RESULT_LIMIT = 128 * 1024;
const ERROR = "Machine command gateway unavailable";

function isCanonicalBase64(value: string): boolean {
	if (value.length === 0 || value.length % 4 !== 0 || !BASE64_BODY.test(value)) return false;
	if (value.endsWith("==")) return "AQgw".includes(value[value.length - 3]!);
	if (value.endsWith("=")) return "AEIMQUYcgkosw048".includes(value[value.length - 2]!);
	return true;
}

function base64DecodedLength(value: string): number {
	const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return (value.length / 4) * 3 - pad;
}

export interface CloudMachineCommandScope {
	readonly machineId: string;
}
export type CloudMachineCommandStart = {
	commandId: string;
	inputSha256: string;
	command: string;
	timeoutMs: number | null;
	notify: boolean;
};
export type CloudMachineCommandHttpRequest = Readonly<
	{
		schema: "qorpera.machine-command-http/v1";
		binding: CloudNativeToolBinding;
		scope: CloudMachineCommandScope;
	} & (
		| { action: "start"; input: CloudMachineCommandStart }
		| { action: "read"; input: CloudCodingCommandRead }
		| { action: "cancel"; input: { commandId: string } }
	)
>;
export type CloudMachineCodingValueInput = { commandId: string; envelope: string };
export type CloudMachineCodingValueHttpRequest = Readonly<{
	schema: "qorpera.machine-command-http/v1";
	binding: CloudNativeToolBinding;
	scope: CloudMachineCommandScope;
	action: "coding_value";
	input: CloudMachineCodingValueInput;
}>;
export const CLOUD_MACHINE_CODING_VALUE_SCHEMA = "qorpera.machine-coding-value/v1";
export interface CloudMachineCodingValueAnswer {
	readonly schema: typeof CLOUD_MACHINE_CODING_VALUE_SCHEMA;
	readonly commandId: string;
	readonly box: Readonly<Record<string, string>>;
}
export const CLOUD_MACHINE_CODING_VALUE_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"DESKTOP_MEMBER_IN_CONTROL",
	"MACHINE_IMAGE_WITHOUT_CODING_VALUES",
	...MACHINE_CODING_VALUE_REFUSALS,
] as const;
export type CloudMachineCodingValueRefusalCode = (typeof CLOUD_MACHINE_CODING_VALUE_REFUSALS)[number];
export class CloudMachineCodingValueRefusal extends Error {
	readonly code: CloudMachineCodingValueRefusalCode;
	constructor(code: CloudMachineCodingValueRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMachineCodingValueRefusal(code: unknown): code is CloudMachineCodingValueRefusalCode {
	return (CLOUD_MACHINE_CODING_VALUE_REFUSALS as readonly unknown[]).includes(code);
}
export type CloudMachineScreenInput = {
	commandId: string | null;
	envelope: string | null;
	settleMs: number;
	look: boolean;
};
export type CloudMachineScreenHttpRequest = Readonly<{
	schema: "qorpera.machine-command-http/v1";
	binding: CloudNativeToolBinding;
	scope: CloudMachineCommandScope;
	action: "screen";
	input: CloudMachineScreenInput;
}>;
export const CLOUD_MACHINE_SCREEN_SCHEMA = "qorpera.machine-screen-answer/v1";
export interface CloudMachineScreenAnswer {
	readonly schema: typeof CLOUD_MACHINE_SCREEN_SCHEMA;
	readonly commandId: string | null;
	readonly header: MachineScreenHeader;
	readonly png: string | null;
	readonly heldBack?: string;
	readonly memberTouched?: CloudMachineScreenMemberTouched;
}
export interface CloudMachineScreenMemberTouched {
	readonly name: string;
	readonly secondsAgo: number;
}
export const CLOUD_MACHINE_SCREEN_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"MACHINE_IMAGE_WITHOUT_SCREEN",
	"MACHINE_BOOT_CHANGED",
	"SCREEN_ACTION_TAKEN",
	"DESKTOP_BUSY",
	"DESKTOP_MEMBER_IN_CONTROL",
	...MACHINE_SCREEN_REFUSALS,
] as const;
export type CloudMachineScreenRefusalCode = (typeof CLOUD_MACHINE_SCREEN_REFUSALS)[number];
export class CloudMachineScreenRefusal extends Error {
	readonly code: CloudMachineScreenRefusalCode;
	constructor(code: CloudMachineScreenRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMachineScreenRefusal(code: unknown): code is CloudMachineScreenRefusalCode {
	return (CLOUD_MACHINE_SCREEN_REFUSALS as readonly unknown[]).includes(code);
}
export const CLOUD_MACHINE_SCREEN_RESPONSE_LIMIT = 12 * 1024 * 1024;
const SCREEN_DEADLINE_MS = 30000;
const POINTER_DEADLINE_MS = 3000;

export const CLOUD_MEMBER_MACHINE_SCREEN_HTTP_SCHEMA = "qorpera.member-machine-screen-http/v1";
export const CLOUD_MEMBER_MACHINE_SCREEN_SCHEMA = "qorpera.member-machine-screen-answer/v1";
const ETAG = /^[0-9a-f]{64}$/;
export interface CloudMemberMachineScreenPeerRequest {
	readonly schema: typeof CLOUD_MEMBER_MACHINE_SCREEN_HTTP_SCHEMA;
	readonly useId: string;
	readonly etag: string | null;
}
export interface CloudMemberMachineScreen {
	readonly etag: string;
	readonly png: Buffer | null;
}
export const CLOUD_MEMBER_MACHINE_SCREEN_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"SCREEN_TOO_SOON",
	"DESKTOP_NOT_RUNNING",
	"MACHINE_BOOT_CHANGED",
	"MACHINE_IMAGE_WITHOUT_SCREEN",
	"SCREEN_HIDDEN",
	"SCREEN_HELD",
	"DESKTOP_MEMBER_IN_CONTROL",
] as const;
export type CloudMemberMachineScreenRefusalCode = (typeof CLOUD_MEMBER_MACHINE_SCREEN_REFUSALS)[number];
export class CloudMemberMachineScreenRefusal extends Error {
	readonly code: CloudMemberMachineScreenRefusalCode;
	constructor(code: CloudMemberMachineScreenRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMemberMachineScreenRefusal(code: unknown): code is CloudMemberMachineScreenRefusalCode {
	return (CLOUD_MEMBER_MACHINE_SCREEN_REFUSALS as readonly unknown[]).includes(code);
}
export function parseCloudMemberMachineScreenPeerRequest(value: unknown): CloudMemberMachineScreenPeerRequest {
	const input = closedObject(value, ["schema", "useId", "etag"]);
	if (
		input.schema !== CLOUD_MEMBER_MACHINE_SCREEN_HTTP_SCHEMA ||
		typeof input.useId !== "string" ||
		!UUID.test(input.useId) ||
		(input.etag !== null && (typeof input.etag !== "string" || !ETAG.test(input.etag)))
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MEMBER_MACHINE_SCREEN_HTTP_SCHEMA,
		useId: input.useId,
		etag: input.etag as string | null,
	});
}
export function cloudMemberMachineScreenAnswer(
	request: CloudMemberMachineScreenPeerRequest,
	screen: CloudMemberMachineScreen,
): { schema: string; useId: string; etag: string; png: string | null } {
	return {
		schema: CLOUD_MEMBER_MACHINE_SCREEN_SCHEMA,
		useId: request.useId,
		etag: screen.etag,
		png: screen.png ? screen.png.toString("base64") : null,
	};
}
export function parseCloudMemberMachineScreenAnswer(
	request: CloudMemberMachineScreenPeerRequest,
	value: unknown,
): CloudMemberMachineScreen {
	const answer = closedObject(value, ["schema", "useId", "etag", "png"]);
	if (
		answer.schema !== CLOUD_MEMBER_MACHINE_SCREEN_SCHEMA ||
		answer.useId !== request.useId ||
		typeof answer.etag !== "string" ||
		!ETAG.test(answer.etag)
	)
		throw new Error(ERROR);
	if (answer.png === null) {
		if (answer.etag !== request.etag) throw new Error(ERROR);
		return Object.freeze({ etag: answer.etag, png: null });
	}
	if (
		typeof answer.png !== "string" ||
		answer.png.length > Math.ceil(MACHINE_SCREEN_MAX_PNG_BYTES / 3) * 4 ||
		!isCanonicalBase64(answer.png)
	)
		throw new Error(ERROR);
	const png = Buffer.from(answer.png, "base64");
	if (png.length === 0 || createHash("sha256").update(png).digest("hex") !== answer.etag) throw new Error(ERROR);
	return Object.freeze({ etag: answer.etag, png });
}

export const CLOUD_MEMBER_MACHINE_ACT_HTTP_SCHEMA = "qorpera.member-machine-act-http/v1";
export const CLOUD_MEMBER_MACHINE_ACT_SCHEMA = "qorpera.member-machine-act-answer/v1";
export interface CloudMemberMachineActPeerRequest {
	readonly schema: typeof CLOUD_MEMBER_MACHINE_ACT_HTTP_SCHEMA;
	readonly actionId: string;
	readonly action: MachineScreenAction;
}
export interface CloudMemberMachineAct {
	readonly exitCode: number | null;
}
export const CLOUD_MEMBER_MACHINE_ACT_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"DESKTOP_MEMBER_IN_CONTROL",
	"DESKTOP_CONTROL_ENDED",
	"DESKTOP_BUSY",
	"MACHINE_BOOT_CHANGED",
	"MACHINE_IMAGE_WITHOUT_SCREEN",
	"SCREEN_ACTION_TAKEN",
	"DESKTOP_ACTIONS_TOO_FAST",
	"DESKTOP_HELD_SINCE",
	...MACHINE_SCREEN_REFUSALS,
] as const;
export type CloudMemberMachineActRefusalCode = (typeof CLOUD_MEMBER_MACHINE_ACT_REFUSALS)[number];
export class CloudMemberMachineActRefusal extends Error {
	readonly code: CloudMemberMachineActRefusalCode;
	constructor(code: CloudMemberMachineActRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMemberMachineActRefusal(code: unknown): code is CloudMemberMachineActRefusalCode {
	return (CLOUD_MEMBER_MACHINE_ACT_REFUSALS as readonly unknown[]).includes(code);
}
export function parseCloudMemberMachineAction(value: unknown): MachineScreenAction {
	let action: MachineScreenAction;
	try {
		action = parseMachineScreenAction(value);
	} catch {
		throw new Error("MEMBER_ACTION_INVALID");
	}
	if (action.type === "open") throw new Error("MEMBER_ACTION_INVALID");
	return action;
}
export function cloudMemberMachineActRecord(action: MachineScreenAction): Record<string, unknown> {
	if (action.type !== "type") return { ...action };
	return { type: "type", length: [...action.text].length };
}
export function parseCloudMemberMachineActPeerRequest(value: unknown): CloudMemberMachineActPeerRequest {
	const input = closedObject(value, ["schema", "actionId", "action"]);
	if (
		input.schema !== CLOUD_MEMBER_MACHINE_ACT_HTTP_SCHEMA ||
		typeof input.actionId !== "string" ||
		!UUID.test(input.actionId)
	)
		throw new Error(ERROR);
	let action: MachineScreenAction;
	try {
		action = parseCloudMemberMachineAction(input.action);
	} catch {
		throw new Error(ERROR);
	}
	return Object.freeze({ schema: CLOUD_MEMBER_MACHINE_ACT_HTTP_SCHEMA, actionId: input.actionId, action });
}
export function cloudMemberMachineActAnswer(
	request: CloudMemberMachineActPeerRequest,
	act: CloudMemberMachineAct,
): { schema: string; actionId: string; exitCode: number | null } {
	return { schema: CLOUD_MEMBER_MACHINE_ACT_SCHEMA, actionId: request.actionId, exitCode: act.exitCode };
}
export function parseCloudMemberMachineActAnswer(
	request: CloudMemberMachineActPeerRequest,
	value: unknown,
): CloudMemberMachineAct {
	const answer = closedObject(value, ["schema", "actionId", "exitCode"]);
	if (
		answer.schema !== CLOUD_MEMBER_MACHINE_ACT_SCHEMA ||
		answer.actionId !== request.actionId ||
		(answer.exitCode !== null &&
			(!Number.isSafeInteger(answer.exitCode) ||
				(answer.exitCode as number) < 0 ||
				(answer.exitCode as number) > 255))
	)
		throw new Error(ERROR);
	return Object.freeze({ exitCode: answer.exitCode as number | null });
}

export const CLOUD_MEMBER_MACHINE_START_HTTP_SCHEMA = "qorpera.member-machine-start-http/v1";
export const CLOUD_MEMBER_MACHINE_START_SCHEMA = "qorpera.member-machine-start-answer/v1";
export interface CloudMemberMachineStartPeerRequest {
	readonly schema: typeof CLOUD_MEMBER_MACHINE_START_HTTP_SCHEMA;
	readonly startId: string;
}
export interface CloudMemberMachineStart {
	readonly outcome: "started" | "running" | "opened";
}
export const CLOUD_MEMBER_MACHINE_START_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"DESKTOP_MACHINE_TOO_SMALL",
	"DESKTOP_START_TOO_SOON",
	"MACHINE_BOOT_CHANGED",
	"MACHINE_IMAGE_WITHOUT_SCREEN",
	"DESKTOP_DID_NOT_START",
	"DESKTOP_OPEN_PATH_INVALID",
	"DESKTOP_OPEN_NOT_FOUND",
	"DESKTOP_MEMBER_IN_CONTROL",
	"DESKTOP_OPEN_NO_FOLDER",
	"DESKTOP_DID_NOT_OPEN",
	"DESKTOP_BUSY",
] as const;
export type CloudMemberMachineStartRefusalCode = (typeof CLOUD_MEMBER_MACHINE_START_REFUSALS)[number];
export class CloudMemberMachineStartRefusal extends Error {
	readonly code: CloudMemberMachineStartRefusalCode;
	constructor(code: CloudMemberMachineStartRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMemberMachineStartRefusal(code: unknown): code is CloudMemberMachineStartRefusalCode {
	return (CLOUD_MEMBER_MACHINE_START_REFUSALS as readonly unknown[]).includes(code);
}
export function parseCloudMemberMachineStartPeerRequest(value: unknown): CloudMemberMachineStartPeerRequest {
	const input = closedObject(value, ["schema", "startId"]);
	if (
		input.schema !== CLOUD_MEMBER_MACHINE_START_HTTP_SCHEMA ||
		typeof input.startId !== "string" ||
		!UUID.test(input.startId)
	)
		throw new Error(ERROR);
	return Object.freeze({ schema: CLOUD_MEMBER_MACHINE_START_HTTP_SCHEMA, startId: input.startId });
}
export function cloudMemberMachineStartAnswer(
	request: CloudMemberMachineStartPeerRequest,
	start: CloudMemberMachineStart,
): { schema: string; startId: string; outcome: string } {
	return { schema: CLOUD_MEMBER_MACHINE_START_SCHEMA, startId: request.startId, outcome: start.outcome };
}
export function parseCloudMemberMachineStartAnswer(
	request: CloudMemberMachineStartPeerRequest,
	value: unknown,
): CloudMemberMachineStart {
	const answer = closedObject(value, ["schema", "startId", "outcome"]);
	if (
		answer.schema !== CLOUD_MEMBER_MACHINE_START_SCHEMA ||
		answer.startId !== request.startId ||
		(answer.outcome !== "started" && answer.outcome !== "running" && answer.outcome !== "opened")
	)
		throw new Error(ERROR);
	return Object.freeze({ outcome: answer.outcome });
}

export const CLOUD_MEMBER_MACHINE_POINTER_HTTP_SCHEMA = "qorpera.member-machine-pointer-http/v1";
export const CLOUD_MEMBER_MACHINE_POINTER_SCHEMA = "qorpera.member-machine-pointer-answer/v1";
export const CLOUD_MEMBER_MACHINE_POINTER_MAX_X = 3839;
export const CLOUD_MEMBER_MACHINE_POINTER_MAX_Y = 2159;
export interface CloudMemberMachinePointerPeerRequest {
	readonly schema: typeof CLOUD_MEMBER_MACHINE_POINTER_HTTP_SCHEMA;
	readonly passId: string;
	readonly x: number;
	readonly y: number;
}
export interface CloudMemberMachinePointerMove {
	readonly moved: boolean;
}
export const CLOUD_MEMBER_MACHINE_POINTER_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"DESKTOP_MACHINE_TOO_SMALL",
	"DESKTOP_MEMBER_IN_CONTROL",
	"DESKTOP_HELD_SINCE",
	"DESKTOP_CONTROL_ENDED",
	"DESKTOP_NOT_RUNNING",
	"MACHINE_BOOT_CHANGED",
	"MACHINE_IMAGE_WITHOUT_SCREEN",
	"POINTER_PASS_ENDED",
] as const;
export type CloudMemberMachinePointerRefusalCode = (typeof CLOUD_MEMBER_MACHINE_POINTER_REFUSALS)[number];
export class CloudMemberMachinePointerRefusal extends Error {
	readonly code: CloudMemberMachinePointerRefusalCode;
	constructor(code: CloudMemberMachinePointerRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMemberMachinePointerRefusal(code: unknown): code is CloudMemberMachinePointerRefusalCode {
	return (CLOUD_MEMBER_MACHINE_POINTER_REFUSALS as readonly unknown[]).includes(code);
}
export function isCloudMemberMachinePointerPosition(x: unknown, y: unknown): boolean {
	return (
		typeof x === "number" &&
		typeof y === "number" &&
		Number.isInteger(x) &&
		Number.isInteger(y) &&
		x >= 0 &&
		y >= 0 &&
		x <= CLOUD_MEMBER_MACHINE_POINTER_MAX_X &&
		y <= CLOUD_MEMBER_MACHINE_POINTER_MAX_Y
	);
}
export function parseCloudMemberMachinePointerPeerRequest(value: unknown): CloudMemberMachinePointerPeerRequest {
	const input = closedObject(value, ["schema", "passId", "x", "y"]);
	if (
		input.schema !== CLOUD_MEMBER_MACHINE_POINTER_HTTP_SCHEMA ||
		typeof input.passId !== "string" ||
		!UUID.test(input.passId) ||
		!isCloudMemberMachinePointerPosition(input.x, input.y)
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MEMBER_MACHINE_POINTER_HTTP_SCHEMA,
		passId: input.passId,
		x: input.x as number,
		y: input.y as number,
	});
}
export function cloudMemberMachinePointerAnswer(
	request: CloudMemberMachinePointerPeerRequest,
	move: CloudMemberMachinePointerMove,
): { schema: string; passId: string; moved: boolean } {
	return { schema: CLOUD_MEMBER_MACHINE_POINTER_SCHEMA, passId: request.passId, moved: move.moved };
}
export function parseCloudMemberMachinePointerAnswer(
	request: CloudMemberMachinePointerPeerRequest,
	value: unknown,
): CloudMemberMachinePointerMove {
	const answer = closedObject(value, ["schema", "passId", "moved"]);
	if (
		answer.schema !== CLOUD_MEMBER_MACHINE_POINTER_SCHEMA ||
		answer.passId !== request.passId ||
		typeof answer.moved !== "boolean"
	)
		throw new Error(ERROR);
	return Object.freeze({ moved: answer.moved });
}

export const CLOUD_MEMBER_MACHINE_STREAM_HTTP_SCHEMA = "qorpera.member-machine-stream-http/v1";
export interface CloudMemberMachineStreamPeerRequest {
	readonly schema: typeof CLOUD_MEMBER_MACHINE_STREAM_HTTP_SCHEMA;
	readonly passId: string;
	readonly epoch: number | null;
}
export function parseCloudMemberMachineStreamPeerRequest(value: unknown): CloudMemberMachineStreamPeerRequest {
	const input = closedObject(value, ["schema", "passId", "epoch"]);
	if (
		input.schema !== CLOUD_MEMBER_MACHINE_STREAM_HTTP_SCHEMA ||
		typeof input.passId !== "string" ||
		!UUID.test(input.passId) ||
		!(input.epoch === null || (Number.isSafeInteger(input.epoch) && (input.epoch as number) >= 0))
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MEMBER_MACHINE_STREAM_HTTP_SCHEMA,
		passId: input.passId,
		epoch: input.epoch as number | null,
	});
}
export function cloudMemberMachineStreamFrameHead(kind: 1 | 2, length: number): Buffer {
	const head = Buffer.alloc(5);
	head[0] = kind;
	head.writeUInt32BE(length, 1);
	return head;
}
export function cloudMemberMachineStreamFrame(kind: 1 | 2, payload: Buffer): Buffer {
	return Buffer.concat([cloudMemberMachineStreamFrameHead(kind, payload.byteLength), payload]);
}
const STREAM_MESSAGE_BYTES = 8 * 1024 * 1024 + 1024;

class PeerFramePieces {
	readonly #pieces: Buffer[] = [];
	#length = 0;
	push(piece: Buffer): void {
		if (piece.byteLength === 0) return;
		this.#pieces.push(piece);
		this.#length += piece.byteLength;
	}
	head(): { kind: number; length: number } | null {
		if (this.#length < 5) return null;
		if ((this.#pieces[0] as Buffer).byteLength < 5) {
			let count = 0;
			let size = 0;
			while (size < 5) size += (this.#pieces[count++] as Buffer).byteLength;
			this.#pieces.splice(0, count, Buffer.concat(this.#pieces.slice(0, count), size));
		}
		const head = this.#pieces[0] as Buffer;
		return { kind: head[0] as number, length: head.readUInt32BE(1) };
	}
	take(length: number): Buffer | null {
		if (this.#length < 5 + length) return null;
		const all = this.#pieces.length === 1 ? (this.#pieces[0] as Buffer) : Buffer.concat(this.#pieces, this.#length);
		const payload = all.subarray(5, 5 + length);
		const rest = all.subarray(5 + length);
		this.#pieces.length = 0;
		this.#length = 0;
		if (rest.byteLength > 0) {
			// WHY: Copy small remainders out of multi-MiB backing slabs so old video frames are not pinned in RAM.
			this.push(rest.byteLength * 2 < all.buffer.byteLength ? Buffer.from(rest) : rest);
		}
		return payload;
	}
}

export type CloudMachineAccountFillInput = { commandId: string; envelope: string; idempotencyKey: string };
export type CloudMachineAccountFillHttpRequest = Readonly<{
	schema: "qorpera.machine-command-http/v1";
	binding: CloudNativeToolBinding;
	scope: CloudMachineCommandScope;
	action: "account_fill";
	input: CloudMachineAccountFillInput;
}>;
export const CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA = "qorpera.machine-account-fill/v1";
export interface CloudMachineAccountFillAnswer {
	readonly schema: typeof CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA;
	readonly commandId: string;
	readonly filled: true;
}
export const CLOUD_MACHINE_ACCOUNT_FILL_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"ACCOUNTS_SWITCHED_OFF",
	"ACCOUNT_NOT_OPEN",
	"DESKTOP_MEMBER_IN_CONTROL",
	"MACHINE_IMAGE_WITHOUT_ACCOUNT_FILLS",
	"VAULT_REFUSED",
	...MACHINE_ACCOUNT_FILL_REFUSALS,
] as const;
export type CloudMachineAccountFillRefusalCode = (typeof CLOUD_MACHINE_ACCOUNT_FILL_REFUSALS)[number];
export class CloudMachineAccountFillRefusal extends Error {
	readonly code: CloudMachineAccountFillRefusalCode;
	readonly vault?: string;
	constructor(code: CloudMachineAccountFillRefusalCode, vault?: string) {
		super(code);
		this.code = code;
		if (code === "VAULT_REFUSED" && vault !== undefined) this.vault = vault;
	}
}
export function isCloudMachineAccountFillRefusal(code: unknown): code is CloudMachineAccountFillRefusalCode {
	return (CLOUD_MACHINE_ACCOUNT_FILL_REFUSALS as readonly unknown[]).includes(code);
}
export function cloudMachineVaultWords(value: unknown): string | undefined {
	return typeof value === "string" && value.length >= 1 && value.length <= 512 && !/[\0-\x1f\x7f]/.test(value)
		? value
		: undefined;
}

export const CLOUD_MACHINE_APP_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"COMPANY_MACHINE_FOLDER_HELD",
	"MACHINE_APP_TARGET_UNHEALTHY",
	"MACHINE_APP_SPEC_INVALID",
	"MACHINE_GUEST_LEASE_UNAVAILABLE",
] as const;
export type CloudMachineAppRefusalCode = (typeof CLOUD_MACHINE_APP_REFUSALS)[number];
export class CloudMachineAppRefusal extends Error {
	readonly code: CloudMachineAppRefusalCode;
	constructor(code: CloudMachineAppRefusalCode) {
		super(code);
		this.code = code;
	}
}
export function isCloudMachineAppRefusal(value: unknown): value is CloudMachineAppRefusalCode {
	return typeof value === "string" && (CLOUD_MACHINE_APP_REFUSALS as readonly string[]).includes(value);
}

export interface CloudMachineAppStartInput {
	readonly receiptId: string;
	readonly envelope: string;
	readonly slug: string;
	readonly command: string;
	readonly port: number;
	readonly healthPath?: string;
	readonly cwd?: string;
}

export interface CloudMachineAppStartAnswer {
	readonly schema: "qorpera.machine-app-started/v1";
	readonly machineId: string;
	readonly slug: string;
	readonly unit: string;
	readonly port: number;
}

export interface CloudMachineAppStopInput {
	readonly receiptId: string;
	readonly envelope: string;
	readonly slug: string;
}

export interface CloudMachineAppStopAnswer {
	readonly schema: "qorpera.machine-app-stopped/v1";
	readonly slug: string;
	readonly unit: string;
}

export interface CloudMachineAppHealthInput {
	readonly slug: string;
}

export interface CloudMachineAppHealthAnswer {
	readonly schema: "qorpera.machine-app-health/v1";
	readonly slug: string;
	readonly unit: string;
	readonly activeState: string;
	readonly subState: string;
	readonly restarts: number;
	readonly port: number | null;
	readonly healthy: boolean;
	readonly lastStatus: number | null;
	readonly lastLatencyMs: number | null;
	readonly crashSummary: Record<string, unknown> | null;
}

export interface CloudMachineAppReloadInput {
	readonly receiptId: string;
	readonly envelope: string;
	readonly slug: string;
	readonly port?: number;
	readonly healthPath?: string;
}

export interface CloudMachineAppReloadAnswer {
	readonly schema: "qorpera.machine-app-reload/v1";
	readonly slug: string;
	readonly previousPort: number | null;
	readonly activePort: number;
	readonly healthy: boolean;
	readonly restarted: boolean;
}

export interface CloudMachineAppLogsInput {
	readonly slug: string;
	readonly grep?: string;
	readonly tail?: number;
	readonly stream?: "stdout" | "stderr" | "all";
	readonly since?: string;
}

export interface CloudMachineAppLogEntry {
	readonly ts: string;
	readonly seq: number;
	readonly stream: "stdout" | "stderr";
	readonly line: string;
}

export interface CloudMachineAppLogsAnswer {
	readonly schema: "qorpera.machine-app-logs/v1";
	readonly slug: string;
	readonly lines: readonly CloudMachineAppLogEntry[];
	readonly totalMatched: number;
	readonly truncated: boolean;
	readonly crashSummary: Record<string, unknown> | null;
}

export type CloudMachineAppOpInput =
	| Readonly<{ op: "start" } & CloudMachineAppStartInput>
	| Readonly<{ op: "stop" } & CloudMachineAppStopInput>
	| Readonly<{ op: "logs" } & CloudMachineAppLogsInput>
	| Readonly<{ op: "health" } & CloudMachineAppHealthInput>
	| Readonly<{ op: "reload" } & CloudMachineAppReloadInput>;

export type CloudMachineAppAnswer =
	| CloudMachineAppStartAnswer
	| CloudMachineAppStopAnswer
	| CloudMachineAppLogsAnswer
	| CloudMachineAppHealthAnswer
	| CloudMachineAppReloadAnswer;

export type CloudMachineAppHttpRequest = Readonly<{
	schema: "qorpera.machine-command-http/v1";
	binding: CloudNativeToolBinding;
	scope: CloudMachineCommandScope;
	action: "app";
	input: CloudMachineAppOpInput;
}>;

export interface CloudMachineCommandGateway {
	start(
		scope: CloudMachineCommandScope,
		input: CloudMachineCommandStart,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt>;
	read(
		scope: CloudMachineCommandScope,
		input: CloudCodingCommandRead,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt>;
	cancel(scope: CloudMachineCommandScope, commandId: string, signal: AbortSignal): Promise<CloudMachineCommandReceipt>;
	wake?(scope: CloudMachineCommandScope, wait: boolean, signal: AbortSignal): Promise<boolean>;
	codingValue?(
		scope: CloudMachineCommandScope,
		input: CloudMachineCodingValueInput,
		signal: AbortSignal,
	): Promise<CloudMachineCodingValueAnswer>;
	accountFill?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAccountFillInput,
		signal: AbortSignal,
	): Promise<CloudMachineAccountFillAnswer>;
	screen?(
		scope: CloudMachineCommandScope,
		input: CloudMachineScreenInput,
		signal: AbortSignal,
	): Promise<CloudMachineScreenAnswer>;
	appStart?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAppStartInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppStartAnswer>;
	appStop?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAppStopInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppStopAnswer>;
	appLogs?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAppLogsInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppLogsAnswer>;
	appHealth?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAppHealthInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppHealthAnswer>;
	appReload?(
		scope: CloudMachineCommandScope,
		input: CloudMachineAppReloadInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppReloadAnswer>;
}

export const CLOUD_MACHINE_WAKE_WAIT_MS = 20000;
const WAKE_DEADLINE_MS = CLOUD_MACHINE_WAKE_WAIT_MS + 5000;
export const CLOUD_MACHINE_WAKE_SCHEMA = "qorpera.machine-wake/v1";
export type CloudMachineWakeHttpRequest = Readonly<{
	schema: "qorpera.machine-command-http/v1";
	binding: CloudNativeToolBinding;
	scope: CloudMachineCommandScope;
	action: "wake";
	input: { wait: boolean };
}>;

function closedObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!isRecord(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error(ERROR);
	return value;
}
export function cloudMachineCommandHead(command: string): string {
	const head = command.trim().replace(/\s+/g, " ");
	return head.length > 300 ? `${head.slice(0, 297)}...` : head;
}
export function parseCloudMachineCommandHttpRequest(value: unknown, action: string): CloudMachineCommandHttpRequest {
	const input = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	if (
		input.schema !== "qorpera.machine-command-http/v1" ||
		input.action !== action ||
		!["start", "read", "cancel"].includes(action)
	)
		throw new Error(ERROR);
	const scope = closedObject(input.scope, ["machineId"]);
	if (typeof scope.machineId !== "string" || !UUID.test(scope.machineId)) throw new Error(ERROR);
	const body =
		action === "read"
			? { ...parseCloudCodingCommandRead(input.input) }
			: closedObject(
					input.input,
					action === "start" ? ["commandId", "inputSha256", "command", "timeoutMs", "notify"] : ["commandId"],
				);
	if (typeof body.commandId !== "string" || !UUID.test(body.commandId)) throw new Error(ERROR);
	if (
		action === "start" &&
		(typeof body.inputSha256 !== "string" ||
			!HASH.test(body.inputSha256) ||
			typeof body.command !== "string" ||
			!body.command.trim() ||
			body.command.includes("\0") ||
			Buffer.from(body.command).toString("utf8") !== body.command ||
			Buffer.byteLength(body.command) > 16384 ||
			Buffer.byteLength(JSON.stringify(body.command)) > 60000 ||
			typeof body.notify !== "boolean" ||
			(body.timeoutMs !== null && (!Number.isSafeInteger(body.timeoutMs) || Number(body.timeoutMs) < 1000)))
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(input.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action,
		input: Object.freeze({ ...body }),
	}) as CloudMachineCommandHttpRequest;
}
export function parseCloudMachineWakeHttpRequest(value: unknown): CloudMachineWakeHttpRequest {
	const input = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	const scope = closedObject(input.scope, ["machineId"]);
	const body = closedObject(input.input, ["wait"]);
	if (
		input.schema !== "qorpera.machine-command-http/v1" ||
		input.action !== "wake" ||
		typeof scope.machineId !== "string" ||
		!UUID.test(scope.machineId) ||
		typeof body.wait !== "boolean"
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(input.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action: "wake",
		input: Object.freeze({ wait: body.wait }),
	});
}
export function parseCloudMachineCodingValueHttpRequest(value: unknown): CloudMachineCodingValueHttpRequest {
	const input = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	const scope = closedObject(input.scope, ["machineId"]);
	const body = closedObject(input.input, ["commandId", "envelope"]);
	if (
		input.schema !== "qorpera.machine-command-http/v1" ||
		input.action !== "coding_value" ||
		typeof scope.machineId !== "string" ||
		!UUID.test(scope.machineId) ||
		typeof body.commandId !== "string" ||
		!UUID.test(body.commandId) ||
		typeof body.envelope !== "string" ||
		!body.envelope ||
		Buffer.byteLength(body.envelope) > 65536
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(input.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action: "coding_value",
		input: Object.freeze({ commandId: body.commandId, envelope: body.envelope }),
	});
}
const APP_SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const APP_RESPONSE_LIMIT = 131072;

function validAppHealthPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		(value === "" || (value.startsWith("/") && value.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(value)))
	);
}

export function parseCloudMachineAppHttpRequest(value: unknown): CloudMachineAppHttpRequest {
	const req = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	const scope = closedObject(req.scope, ["machineId"]);
	if (
		req.schema !== "qorpera.machine-command-http/v1" ||
		req.action !== "app" ||
		typeof scope.machineId !== "string" ||
		!UUID.test(scope.machineId) ||
		!req.input ||
		typeof req.input !== "object" ||
		Array.isArray(req.input)
	)
		throw new Error(ERROR);
	const raw = req.input as Record<string, unknown>;
	const op = raw.op;
	const slug = raw.slug;
	if (typeof slug !== "string" || !APP_SLUG.test(slug)) throw new Error(ERROR);
	const validReceipt = (rawReceiptId: unknown, rawEnvelope: unknown): { receiptId: string; envelope: string } => {
		if (
			typeof rawReceiptId !== "string" ||
			!UUID.test(rawReceiptId) ||
			typeof rawEnvelope !== "string" ||
			!rawEnvelope ||
			Buffer.byteLength(rawEnvelope) > 65536
		)
			throw new Error(ERROR);
		return { receiptId: rawReceiptId, envelope: rawEnvelope };
	};
	let input: CloudMachineAppOpInput;
	if (op === "start") {
		const allowed = new Set(["op", "receiptId", "envelope", "slug", "command", "port", "healthPath", "cwd"]);
		if (Object.keys(raw).some((k) => !allowed.has(k))) throw new Error(ERROR);
		const receipt = validReceipt(raw.receiptId, raw.envelope);
		if (
			typeof raw.command !== "string" ||
			!raw.command.trim() ||
			raw.command.includes("\0") ||
			Buffer.byteLength(raw.command) > 16384 ||
			Buffer.byteLength(JSON.stringify(raw.command)) > 32768 ||
			!Number.isInteger(raw.port) ||
			Number(raw.port) < 1 ||
			Number(raw.port) > 65535 ||
			(raw.healthPath !== undefined && !validAppHealthPath(raw.healthPath)) ||
			(raw.cwd !== undefined &&
				(typeof raw.cwd !== "string" ||
					!raw.cwd.startsWith("/") ||
					raw.cwd.length > 512 ||
					/[\0\r\n]/.test(raw.cwd)))
		)
			throw new Error(ERROR);
		input = Object.freeze({
			op: "start",
			...receipt,
			slug,
			command: raw.command,
			port: Number(raw.port),
			...(raw.healthPath !== undefined ? { healthPath: raw.healthPath } : {}),
			...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
		});
	} else if (op === "stop") {
		closedObject(raw, ["op", "receiptId", "envelope", "slug"]);
		input = Object.freeze({ op: "stop", ...validReceipt(raw.receiptId, raw.envelope), slug });
	} else if (op === "health") {
		closedObject(raw, ["op", "slug"]);
		input = Object.freeze({ op: "health", slug });
	} else if (op === "reload") {
		const allowed = new Set(["op", "receiptId", "envelope", "slug", "port", "healthPath"]);
		if (Object.keys(raw).some((k) => !allowed.has(k))) throw new Error(ERROR);
		const receipt = validReceipt(raw.receiptId, raw.envelope);
		if (
			(raw.port !== undefined &&
				(!Number.isInteger(raw.port) || Number(raw.port) < 1 || Number(raw.port) > 65535)) ||
			(raw.healthPath !== undefined && !validAppHealthPath(raw.healthPath))
		)
			throw new Error(ERROR);
		input = Object.freeze({
			op: "reload",
			...receipt,
			slug,
			...(raw.port !== undefined ? { port: Number(raw.port) } : {}),
			...(raw.healthPath !== undefined ? { healthPath: raw.healthPath } : {}),
		});
	} else if (op === "logs") {
		const allowed = new Set(["op", "slug", "grep", "tail", "stream", "since"]);
		if (Object.keys(raw).some((k) => !allowed.has(k))) throw new Error(ERROR);
		if (
			(raw.grep !== undefined && (typeof raw.grep !== "string" || raw.grep.length > 256)) ||
			(raw.tail !== undefined && (!Number.isInteger(raw.tail) || Number(raw.tail) < 1 || Number(raw.tail) > 500)) ||
			(raw.stream !== undefined && raw.stream !== "stdout" && raw.stream !== "stderr" && raw.stream !== "all") ||
			(raw.since !== undefined &&
				(typeof raw.since !== "string" || raw.since.length > 64 || Number.isNaN(Date.parse(raw.since))))
		)
			throw new Error(ERROR);
		input = Object.freeze({
			op: "logs",
			slug,
			...(raw.grep !== undefined ? { grep: raw.grep } : {}),
			...(raw.tail !== undefined ? { tail: Number(raw.tail) } : {}),
			...(raw.stream !== undefined ? { stream: raw.stream } : {}),
			...(raw.since !== undefined ? { since: raw.since } : {}),
		});
	} else {
		throw new Error(ERROR);
	}
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(req.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action: "app",
		input,
	});
}

export function parseCloudMachineAppAnswer(request: CloudMachineAppHttpRequest, value: unknown): CloudMachineAppAnswer {
	if (!isRecord(value) || value.slug !== request.input.slug) throw new Error(ERROR);
	if (request.input.op === "start") {
		const raw = closedObject(value, ["schema", "machineId", "slug", "unit", "port"]);
		if (
			raw.schema !== "qorpera.machine-app-started/v1" ||
			typeof raw.machineId !== "string" ||
			typeof raw.unit !== "string" ||
			!Number.isInteger(raw.port)
		)
			throw new Error(ERROR);
		return Object.freeze({
			schema: "qorpera.machine-app-started/v1",
			machineId: raw.machineId,
			slug: request.input.slug,
			unit: raw.unit,
			port: Number(raw.port),
		});
	}
	if (request.input.op === "stop") {
		const raw = closedObject(value, ["schema", "slug", "unit"]);
		if (raw.schema !== "qorpera.machine-app-stopped/v1" || typeof raw.unit !== "string") throw new Error(ERROR);
		return Object.freeze({
			schema: "qorpera.machine-app-stopped/v1",
			slug: request.input.slug,
			unit: raw.unit,
		});
	}
	if (request.input.op === "health") {
		const raw = closedObject(value, [
			"schema",
			"slug",
			"unit",
			"activeState",
			"subState",
			"restarts",
			"port",
			"healthy",
			"lastStatus",
			"lastLatencyMs",
			"crashSummary",
		]);
		if (
			raw.schema !== "qorpera.machine-app-health/v1" ||
			typeof raw.unit !== "string" ||
			typeof raw.activeState !== "string" ||
			typeof raw.subState !== "string" ||
			!Number.isSafeInteger(raw.restarts) ||
			(raw.port !== null && !Number.isInteger(raw.port)) ||
			typeof raw.healthy !== "boolean" ||
			(raw.lastStatus !== null && !Number.isInteger(raw.lastStatus)) ||
			(raw.lastLatencyMs !== null &&
				(typeof raw.lastLatencyMs !== "number" || !Number.isFinite(raw.lastLatencyMs))) ||
			(raw.crashSummary !== null && !isRecord(raw.crashSummary))
		)
			throw new Error(ERROR);
		return Object.freeze({
			schema: "qorpera.machine-app-health/v1",
			slug: request.input.slug,
			unit: raw.unit,
			activeState: raw.activeState,
			subState: raw.subState,
			restarts: Number(raw.restarts),
			port: raw.port === null ? null : Number(raw.port),
			healthy: raw.healthy,
			lastStatus: raw.lastStatus === null ? null : Number(raw.lastStatus),
			lastLatencyMs: raw.lastLatencyMs === null ? null : Number(raw.lastLatencyMs),
			crashSummary: (raw.crashSummary as Record<string, unknown> | null) ?? null,
		});
	}
	if (request.input.op === "reload") {
		const raw = closedObject(value, ["schema", "slug", "previousPort", "activePort", "healthy", "restarted"]);
		if (
			raw.schema !== "qorpera.machine-app-reload/v1" ||
			(raw.previousPort !== null && !Number.isInteger(raw.previousPort)) ||
			!Number.isInteger(raw.activePort) ||
			typeof raw.healthy !== "boolean" ||
			typeof raw.restarted !== "boolean"
		)
			throw new Error(ERROR);
		return Object.freeze({
			schema: "qorpera.machine-app-reload/v1",
			slug: request.input.slug,
			previousPort: raw.previousPort === null ? null : Number(raw.previousPort),
			activePort: Number(raw.activePort),
			healthy: raw.healthy,
			restarted: raw.restarted,
		});
	}
	const raw = closedObject(value, ["schema", "slug", "lines", "totalMatched", "truncated", "crashSummary"]);
	if (
		raw.schema !== "qorpera.machine-app-logs/v1" ||
		!Array.isArray(raw.lines) ||
		!Number.isSafeInteger(raw.totalMatched) ||
		typeof raw.truncated !== "boolean" ||
		(raw.crashSummary !== null && !isRecord(raw.crashSummary))
	)
		throw new Error(ERROR);
	const lines: CloudMachineAppLogEntry[] = [];
	for (const item of raw.lines) {
		const entry = closedObject(item, ["ts", "seq", "stream", "line"]);
		if (
			typeof entry.ts !== "string" ||
			!Number.isSafeInteger(entry.seq) ||
			(entry.stream !== "stdout" && entry.stream !== "stderr") ||
			typeof entry.line !== "string"
		)
			throw new Error(ERROR);
		lines.push(
			Object.freeze({
				ts: entry.ts,
				seq: Number(entry.seq),
				stream: entry.stream,
				line: entry.line,
			}),
		);
	}
	return Object.freeze({
		schema: "qorpera.machine-app-logs/v1",
		slug: request.input.slug,
		lines: Object.freeze(lines),
		totalMatched: Number(raw.totalMatched),
		truncated: raw.truncated,
		crashSummary: (raw.crashSummary as Record<string, unknown> | null) ?? null,
	});
}

export function parseCloudMachineAccountFillHttpRequest(value: unknown): CloudMachineAccountFillHttpRequest {
	const input = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	const scope = closedObject(input.scope, ["machineId"]);
	const body = closedObject(input.input, ["commandId", "envelope", "idempotencyKey"]);
	if (
		input.schema !== "qorpera.machine-command-http/v1" ||
		input.action !== "account_fill" ||
		typeof scope.machineId !== "string" ||
		!UUID.test(scope.machineId) ||
		typeof body.commandId !== "string" ||
		!UUID.test(body.commandId) ||
		typeof body.envelope !== "string" ||
		!body.envelope ||
		Buffer.byteLength(body.envelope) > 65536 ||
		typeof body.idempotencyKey !== "string" ||
		!HASH.test(body.idempotencyKey)
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(input.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action: "account_fill",
		input: Object.freeze({ commandId: body.commandId, envelope: body.envelope, idempotencyKey: body.idempotencyKey }),
	});
}
export function parseCloudMachineAccountFillAnswer(
	request: CloudMachineAccountFillHttpRequest,
	value: unknown,
): CloudMachineAccountFillAnswer {
	const answer = closedObject(value, ["schema", "commandId", "filled"]);
	if (
		answer.schema !== CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA ||
		answer.commandId !== request.input.commandId ||
		answer.filled !== true
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA,
		commandId: request.input.commandId,
		filled: true,
	});
}
export function parseCloudMachineCodingValueAnswer(
	request: CloudMachineCodingValueHttpRequest,
	value: unknown,
): CloudMachineCodingValueAnswer {
	const answer = closedObject(value, ["schema", "commandId", "box"]);
	const box = closedObject(answer.box, ["schema", "ephemeralPublicKey", "iv", "tag", "ciphertext"]);
	if (
		answer.schema !== CLOUD_MACHINE_CODING_VALUE_SCHEMA ||
		answer.commandId !== request.input.commandId ||
		Object.values(box).some((part) => typeof part !== "string" || !part || part.length > 8192)
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MACHINE_CODING_VALUE_SCHEMA,
		commandId: request.input.commandId,
		box: Object.freeze({ ...(box as Record<string, string>) }),
	});
}
export function parseCloudMachineScreenHttpRequest(value: unknown): CloudMachineScreenHttpRequest {
	const input = closedObject(value, ["schema", "binding", "scope", "action", "input"]);
	const scope = closedObject(input.scope, ["machineId"]);
	const body = closedObject(input.input, ["commandId", "envelope", "settleMs", "look"]);
	if (
		input.schema !== "qorpera.machine-command-http/v1" ||
		input.action !== "screen" ||
		typeof scope.machineId !== "string" ||
		!UUID.test(scope.machineId) ||
		(body.commandId === null) !== (body.envelope === null) ||
		(body.commandId !== null && (typeof body.commandId !== "string" || !UUID.test(body.commandId))) ||
		(body.envelope !== null &&
			(typeof body.envelope !== "string" || !body.envelope || Buffer.byteLength(body.envelope) > 65536)) ||
		!Number.isSafeInteger(body.settleMs) ||
		(body.settleMs as number) < 0 ||
		(body.settleMs as number) > MACHINE_SCREEN_MAX_SETTLE_MS ||
		typeof body.look !== "boolean"
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: "qorpera.machine-command-http/v1",
		binding: parseCloudNativeToolBinding(input.binding),
		scope: Object.freeze({ machineId: scope.machineId }),
		action: "screen",
		input: Object.freeze({
			commandId: body.commandId as string | null,
			envelope: body.envelope as string | null,
			settleMs: body.settleMs as number,
			look: body.look,
		}),
	});
}
export function parseCloudMachineScreenAnswer(
	request: CloudMachineScreenHttpRequest,
	value: unknown,
): CloudMachineScreenAnswer {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(ERROR);
	const held = "heldBack" in value;
	const touched = "memberTouched" in value;
	const answer = closedObject(value, [
		"schema",
		"commandId",
		"header",
		"png",
		...(held ? ["heldBack"] : []),
		...(touched ? ["memberTouched"] : []),
	]);
	let memberTouched: CloudMachineScreenMemberTouched | undefined;
	if (touched) {
		const told = answer.memberTouched;
		if (
			!told ||
			typeof told !== "object" ||
			Array.isArray(told) ||
			Object.keys(told).sort().join() !== "name,secondsAgo"
		)
			throw new Error(ERROR);
		const { name, secondsAgo } = told as Record<string, unknown>;
		if (
			typeof name !== "string" ||
			!name.trim() ||
			[...name].length > 256 ||
			typeof secondsAgo !== "number" ||
			!Number.isSafeInteger(secondsAgo) ||
			secondsAgo < 0
		)
			throw new Error(ERROR);
		memberTouched = Object.freeze({ name, secondsAgo });
	}
	let header: MachineScreenHeader;
	try {
		header = parseMachineScreenHeader(answer.header);
	} catch {
		throw new Error(ERROR);
	}
	const pngBytes =
		typeof answer.png === "string" &&
		answer.png.length <= Math.ceil(MACHINE_SCREEN_MAX_PNG_BYTES / 3) * 4 &&
		isCanonicalBase64(answer.png)
			? base64DecodedLength(answer.png)
			: null;
	if (
		answer.schema !== CLOUD_MACHINE_SCREEN_SCHEMA ||
		answer.commandId !== request.input.commandId ||
		(answer.png !== null && (pngBytes === null || pngBytes !== header.png)) ||
		(answer.png === null && header.png !== 0) ||
		(held &&
			(answer.png !== null ||
				typeof answer.heldBack !== "string" ||
				!answer.heldBack ||
				answer.heldBack.length > 300 ||
				header.windows.length > 0 ||
				header.activeWindow !== null))
	)
		throw new Error(ERROR);
	return Object.freeze({
		schema: CLOUD_MACHINE_SCREEN_SCHEMA,
		commandId: request.input.commandId,
		header,
		png: answer.png as string | null,
		...(held ? { heldBack: answer.heldBack as string } : {}),
		...(memberTouched ? { memberTouched } : {}),
	});
}
function validToken(value: string): boolean {
	return isValidBase64UrlToken(value);
}
function origin(value: string, allowLoopback: boolean): string {
	return parseTrustedOrigin(value, allowLoopback, ERROR);
}
export function checkCloudMachineCommandReceipt(
	request: CloudMachineCommandHttpRequest,
	value: unknown,
): CloudMachineCommandReceipt {
	const receipt = parseCloudMachineCommandReceipt(value);
	if (
		receipt.machineId !== request.scope.machineId ||
		receipt.commandId !== request.input.commandId ||
		(request.action === "start" && receipt.inputSha256 !== request.input.inputSha256) ||
		(request.action === "read" &&
			((!request.input.tail && receipt.log.offset !== (request.input.offset ?? 0)) ||
				Buffer.byteLength(receipt.output) > (request.input.limit ?? 4096)))
	)
		throw new Error(ERROR);
	return receipt;
}

export class CloudMachineCommandUnanswered extends Error {
	constructor() {
		super(ERROR);
	}
}

async function readJsonResponse(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
	return JSON.parse(
		new TextDecoder("utf8", { fatal: true }).decode(await readBoundedCloudResponse(response, maxBytes, signal)),
	);
}

interface MachinePostOptions<T> {
	readonly transport: typeof fetch;
	readonly url: string;
	readonly token: string;
	readonly holder?: (() => string) | null;
	readonly body: string;
	readonly checkRequestLimit?: boolean;
	readonly deadlineMs: number;
	readonly responseLimit: number;
	readonly signal: AbortSignal;
	readonly onHeaders?: (headers: Headers) => void;
	readonly on409?: (parsed: Record<string, unknown>) => Error;
	readonly parse: (value: unknown) => T;
	readonly passError?: (error: unknown) => boolean;
	readonly treatNetworkAsUnanswered?: boolean;
}

async function postMachineJson<T>(opts: MachinePostOptions<T>): Promise<T> {
	const unansweredOnTransport = opts.treatNetworkAsUnanswered !== false;
	try {
		if (opts.checkRequestLimit && Buffer.byteLength(opts.body) > REQUEST_LIMIT) throw new Error(ERROR);
		return await withCloudDeadline(
			async (requestSignal) => {
				const fetchPromise = opts.transport(opts.url, {
					method: "POST",
					redirect: "error",
					signal: requestSignal,
					headers: {
						authorization: `Bearer ${opts.token}`,
						"content-type": "application/json",
						...(opts.holder ? { "x-qorpera-identity": opts.holder() } : {}),
					},
					body: opts.body,
				});
				const response = unansweredOnTransport
					? await fetchPromise.catch(() => {
							throw new CloudMachineCommandUnanswered();
						})
					: await fetchPromise;
				opts.onHeaders?.(response.headers);
				if (unansweredOnTransport && response.status >= 500) {
					void response.body?.cancel().catch(() => undefined);
					throw new CloudMachineCommandUnanswered();
				}
				if (response.status === 409 && opts.on409) {
					const raw = await readJsonResponse(response, 4096, requestSignal);
					throw opts.on409(isRecord(raw) ? raw : {});
				}
				if (response.status !== 200) {
					void response.body?.cancel().catch(() => undefined);
					throw new Error(ERROR);
				}
				return opts.parse(await readJsonResponse(response, opts.responseLimit, requestSignal));
			},
			opts.deadlineMs,
			opts.signal,
		);
	} catch (error) {
		if (
			unansweredOnTransport &&
			(error instanceof CloudMachineCommandUnanswered || error instanceof CloudRequestTimeoutError)
		)
			throw new CloudMachineCommandUnanswered();
		if (opts.passError?.(error)) throw error;
		throw new Error(ERROR);
	}
}

export function createHttpCloudMachineCommandGateway(options: {
	url: string;
	token: string;
	binding: CloudNativeToolBinding;
	holder: (() => string) | null;
	pages?: CloudCommandPages;
	allowLoopback?: boolean;
	fetch?: typeof fetch;
}): CloudMachineCommandGateway {
	const base = origin(options.url, options.allowLoopback ?? false);
	if (!validToken(options.token)) throw new Error(ERROR);
	const binding = parseCloudNativeToolBinding(options.binding);
	const transport = options.fetch ?? fetch;
	const pages = options.pages ?? new CloudCommandPages();
	const send = async (
		action: "start" | "read" | "cancel",
		scope: CloudMachineCommandScope,
		input: unknown,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt> => {
		const read = action === "read" ? parseCloudCodingCommandRead(input) : undefined;
		const asked = read ? { ...read, limit: Math.min(read.limit ?? 4096, pages.of(base)) } : input;
		let admitted: CloudMachineCommandHttpRequest;
		try {
			admitted = parseCloudMachineCommandHttpRequest(
				{ schema: "qorpera.machine-command-http/v1", binding, scope, action, input: asked },
				action,
			);
		} catch {
			throw new Error(ERROR);
		}
		return postMachineJson({
			transport,
			url: `${base}/v1/machine-commands/${action}`,
			token: options.token,
			holder: options.holder,
			body: JSON.stringify(admitted),
			checkRequestLimit: true,
			deadlineMs: 30000,
			responseLimit: RESULT_LIMIT,
			signal,
			onHeaders: (headers) => pages.heard(base, headers),
			on409: ({ code, folderLost }) => {
				if ((CLOUD_MACHINE_COMMAND_REFUSALS as readonly unknown[]).includes(code))
					return new CloudMachineCommandRefusal(
						code as CloudMachineCommandRefusalCode,
						isCloudMachineFolderLost(folderLost) ? folderLost : undefined,
					);
				return new Error(typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code) ? code : ERROR);
			},
			parse: (value) => checkCloudMachineCommandReceipt(admitted, value),
			passError: (error) => error instanceof Error && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.message),
		});
	};
	const request = async (
		action: "start" | "read" | "cancel",
		scope: CloudMachineCommandScope,
		input: unknown,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt> => {
		const limit = (): number => {
			try {
				return action === "read" ? Math.min(parseCloudCodingCommandRead(input).limit ?? 4096, pages.of(base)) : 0;
			} catch {
				return 0;
			}
		};
		const asked = limit();
		try {
			return await send(action, scope, input, signal);
		} catch (error) {
			if (
				error instanceof CloudMachineCommandRefusal ||
				error instanceof CloudMachineCommandUnanswered ||
				limit() >= asked
			)
				throw error;
			return send(action, scope, input, signal);
		}
	};
	const postApp = (
		scope: CloudMachineCommandScope,
		input: CloudMachineAppOpInput,
		signal: AbortSignal,
	): Promise<CloudMachineAppAnswer> => {
		let admitted: CloudMachineAppHttpRequest;
		try {
			admitted = parseCloudMachineAppHttpRequest({
				schema: "qorpera.machine-command-http/v1",
				binding,
				scope,
				action: "app",
				input,
			});
		} catch {
			return Promise.reject(new Error(ERROR));
		}
		return postMachineJson({
			transport,
			url: `${base}/v1/machine-commands/app`,
			token: options.token,
			holder: options.holder,
			body: JSON.stringify(admitted),
			checkRequestLimit: true,
			deadlineMs: 30000,
			responseLimit: APP_RESPONSE_LIMIT,
			signal,
			on409: ({ code }) => (isCloudMachineAppRefusal(code) ? new CloudMachineAppRefusal(code) : new Error(ERROR)),
			parse: (value) => parseCloudMachineAppAnswer(admitted, value),
			passError: (error) => error instanceof CloudMachineAppRefusal,
		});
	};
	return Object.freeze<CloudMachineCommandGateway>({
		start: (scope, input, signal) => request("start", scope, input, signal),
		read: (scope, input, signal) => request("read", scope, input, signal),
		cancel: (scope, commandId, signal) => request("cancel", scope, { commandId }, signal),
		wake: (scope, wait, signal) => {
			let admitted: CloudMachineWakeHttpRequest;
			try {
				admitted = parseCloudMachineWakeHttpRequest({
					schema: "qorpera.machine-command-http/v1",
					binding,
					scope,
					action: "wake",
					input: { wait },
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/wake`,
				token: options.token,
				holder: options.holder,
				body: JSON.stringify(admitted),
				deadlineMs: WAKE_DEADLINE_MS,
				responseLimit: 4096,
				signal,
				treatNetworkAsUnanswered: false,
				parse: (value) => {
					const answer = closedObject(value, ["schema", "told"]);
					if (answer.schema !== CLOUD_MACHINE_WAKE_SCHEMA || typeof answer.told !== "boolean")
						throw new Error(ERROR);
					return answer.told;
				},
			});
		},
		codingValue: (scope, input, signal) => {
			let admitted: CloudMachineCodingValueHttpRequest;
			try {
				admitted = parseCloudMachineCodingValueHttpRequest({
					schema: "qorpera.machine-command-http/v1",
					binding,
					scope,
					action: "coding_value",
					input,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/coding-value`,
				token: options.token,
				holder: options.holder,
				body: JSON.stringify(admitted),
				checkRequestLimit: true,
				deadlineMs: 30000,
				responseLimit: 16384,
				signal,
				on409: ({ code }) =>
					isCloudMachineCodingValueRefusal(code) ? new CloudMachineCodingValueRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMachineCodingValueAnswer(admitted, value),
				passError: (error) => error instanceof CloudMachineCodingValueRefusal,
			});
		},
		accountFill: (scope, input, signal) => {
			let admitted: CloudMachineAccountFillHttpRequest;
			try {
				admitted = parseCloudMachineAccountFillHttpRequest({
					schema: "qorpera.machine-command-http/v1",
					binding,
					scope,
					action: "account_fill",
					input,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/account-fill`,
				token: options.token,
				holder: options.holder,
				body: JSON.stringify(admitted),
				checkRequestLimit: true,
				deadlineMs: 30000,
				responseLimit: 4096,
				signal,
				on409: ({ code, vault }) =>
					isCloudMachineAccountFillRefusal(code)
						? new CloudMachineAccountFillRefusal(code, cloudMachineVaultWords(vault))
						: new Error(ERROR),
				parse: (value) => parseCloudMachineAccountFillAnswer(admitted, value),
				passError: (error) => error instanceof CloudMachineAccountFillRefusal,
			});
		},
		screen: (scope, input, signal) => {
			let admitted: CloudMachineScreenHttpRequest;
			try {
				admitted = parseCloudMachineScreenHttpRequest({
					schema: "qorpera.machine-command-http/v1",
					binding,
					scope,
					action: "screen",
					input,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/screen`,
				token: options.token,
				holder: options.holder,
				body: JSON.stringify(admitted),
				checkRequestLimit: true,
				deadlineMs: SCREEN_DEADLINE_MS,
				responseLimit: CLOUD_MACHINE_SCREEN_RESPONSE_LIMIT,
				signal,
				on409: ({ code }) =>
					isCloudMachineScreenRefusal(code) ? new CloudMachineScreenRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMachineScreenAnswer(admitted, value),
				passError: (error) => error instanceof CloudMachineScreenRefusal,
			});
		},
		appStart: async (scope, input, signal) =>
			(await postApp(scope, { op: "start", ...input }, signal)) as CloudMachineAppStartAnswer,
		appStop: async (scope, input, signal) =>
			(await postApp(scope, { op: "stop", ...input }, signal)) as CloudMachineAppStopAnswer,
		appLogs: async (scope, input, signal) =>
			(await postApp(scope, { op: "logs", ...input }, signal)) as CloudMachineAppLogsAnswer,
		appHealth: async (scope, input, signal) =>
			(await postApp(scope, { op: "health", ...input }, signal)) as CloudMachineAppHealthAnswer,
		appReload: async (scope, input, signal) =>
			(await postApp(scope, { op: "reload", ...input }, signal)) as CloudMachineAppReloadAnswer,
	});
}

async function sendOrAbort(
	sink: { send(message: Buffer): Promise<void> },
	message: Buffer,
	signal: AbortSignal,
): Promise<void> {
	if (signal.aborted) throw new Error("MEMBER_MACHINE_STREAM_CANCELLED");
	let give: () => void = () => {};
	const stopped = new Promise<never>((_, reject) => {
		give = () => reject(new Error("MEMBER_MACHINE_STREAM_CANCELLED"));
		signal.addEventListener("abort", give, { once: true });
	});
	stopped.catch(() => {});
	try {
		await Promise.race([sink.send(message), stopped]);
	} finally {
		signal.removeEventListener("abort", give);
	}
}

export function createHttpMemberMachineScreenPeer(options: {
	url: string;
	token: string;
	allowLoopback?: boolean;
	fetch?: typeof fetch;
	streamConnectTimeoutMs?: number;
}): {
	memberScreen(
		request: { useId: string; etag: string | null },
		signal: AbortSignal,
	): Promise<CloudMemberMachineScreen>;
	memberAct(
		request: { actionId: string; action: MachineScreenAction },
		signal: AbortSignal,
	): Promise<CloudMemberMachineAct>;
	memberStart(request: { startId: string }, signal: AbortSignal): Promise<CloudMemberMachineStart>;
	memberPointer(
		request: { passId: string; x: number; y: number },
		signal: AbortSignal,
	): Promise<CloudMemberMachinePointerMove>;
	memberStream(
		request: { passId: string; epoch: number | null },
		sink: { send(message: Buffer): Promise<void> },
		signal: AbortSignal,
	): Promise<string>;
} {
	const base = origin(options.url, options.allowLoopback ?? false);
	if (!validToken(options.token)) throw new Error(ERROR);
	const transport = options.fetch ?? fetch;
	return Object.freeze({
		memberScreen: (input: { useId: string; etag: string | null }, signal: AbortSignal) => {
			let admitted: CloudMemberMachineScreenPeerRequest;
			try {
				admitted = parseCloudMemberMachineScreenPeerRequest({
					schema: CLOUD_MEMBER_MACHINE_SCREEN_HTTP_SCHEMA,
					useId: input.useId,
					etag: input.etag,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/member-screen`,
				token: options.token,
				body: JSON.stringify(admitted),
				deadlineMs: SCREEN_DEADLINE_MS,
				responseLimit: CLOUD_MACHINE_SCREEN_RESPONSE_LIMIT,
				signal,
				on409: ({ code }) =>
					isCloudMemberMachineScreenRefusal(code) ? new CloudMemberMachineScreenRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMemberMachineScreenAnswer(admitted, value),
				passError: (error) => error instanceof CloudMemberMachineScreenRefusal,
			});
		},
		memberAct: (input: { actionId: string; action: MachineScreenAction }, signal: AbortSignal) => {
			let admitted: CloudMemberMachineActPeerRequest;
			try {
				admitted = parseCloudMemberMachineActPeerRequest({
					schema: CLOUD_MEMBER_MACHINE_ACT_HTTP_SCHEMA,
					actionId: input.actionId,
					action: input.action,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/member-act`,
				token: options.token,
				body: JSON.stringify(admitted),
				deadlineMs: SCREEN_DEADLINE_MS,
				responseLimit: 4096,
				signal,
				on409: ({ code }) =>
					isCloudMemberMachineActRefusal(code) ? new CloudMemberMachineActRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMemberMachineActAnswer(admitted, value),
				passError: (error) => error instanceof CloudMemberMachineActRefusal,
			});
		},
		memberStart: (input: { startId: string }, signal: AbortSignal) => {
			let admitted: CloudMemberMachineStartPeerRequest;
			try {
				admitted = parseCloudMemberMachineStartPeerRequest({
					schema: CLOUD_MEMBER_MACHINE_START_HTTP_SCHEMA,
					startId: input.startId,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/member-start`,
				token: options.token,
				body: JSON.stringify(admitted),
				deadlineMs: SCREEN_DEADLINE_MS,
				responseLimit: 4096,
				signal,
				on409: ({ code }) =>
					isCloudMemberMachineStartRefusal(code) ? new CloudMemberMachineStartRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMemberMachineStartAnswer(admitted, value),
				passError: (error) => error instanceof CloudMemberMachineStartRefusal,
			});
		},
		memberStream: async (
			input: { passId: string; epoch: number | null },
			sink: { send(message: Buffer): Promise<void> },
			signal: AbortSignal,
		) => {
			const admitted = parseCloudMemberMachineStreamPeerRequest({
				schema: CLOUD_MEMBER_MACHINE_STREAM_HTTP_SCHEMA,
				passId: input.passId,
				epoch: input.epoch,
			});
			// WHY: Bound peer connect/header wait without AbortSignal.any so a blackholed node cannot pin a stream slot for hours.
			const connectTimeoutMs = options.streamConnectTimeoutMs ?? 15_000;
			const requestController = new AbortController();
			const abortRequest = () => requestController.abort(signal.reason);
			if (signal.aborted) requestController.abort(signal.reason);
			else signal.addEventListener("abort", abortRequest, { once: true });
			let connectTimer: ReturnType<typeof setTimeout> | undefined;
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			try {
				connectTimer = setTimeout(() => {
					requestController.abort(new Error("STREAM_CONNECT_TIMEOUT"));
				}, connectTimeoutMs);
				let response: Response;
				try {
					response = await transport(`${base}/v1/machine-commands/member-stream`, {
						method: "POST",
						redirect: "error",
						signal: requestController.signal,
						headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
						body: JSON.stringify(admitted),
					});
				} catch {
					return signal.aborted ? "closed" : "STREAM_UNAVAILABLE";
				}
				if (response.status === 409) {
					const raw = await readJsonResponse(response, 4096, requestController.signal);
					const code = isRecord(raw) ? raw.code : undefined;
					return isCloudMemberMachinePointerRefusal(code) ? code : "STREAM_UNAVAILABLE";
				}
				clearTimeout(connectTimer);
				connectTimer = undefined;
				if (response.status !== 200 || !response.body) {
					void response.body?.cancel().catch(() => undefined);
					return "STREAM_UNAVAILABLE";
				}
				reader = response.body.getReader();
				const pieces = new PeerFramePieces();
				for (;;) {
					const next = await reader.read();
					if (next.done) return signal.aborted ? "closed" : "STREAM_UNAVAILABLE";
					pieces.push(Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength));
					for (;;) {
						const head = pieces.head();
						if (!head) break;
						const { kind, length } = head;
						if ((kind !== 1 && kind !== 2) || length > STREAM_MESSAGE_BYTES) return "STREAM_UNAVAILABLE";
						const payload = pieces.take(length);
						if (!payload) break;
						if (kind === 2) {
							const reason = payload.toString("utf8");
							return /^[A-Za-z_]{1,64}$/.test(reason) ? reason : "STREAM_UNAVAILABLE";
						}
						if (signal.aborted) return "closed";
						await sendOrAbort(sink, payload, signal);
					}
				}
			} catch {
				return signal.aborted ? "closed" : "STREAM_UNAVAILABLE";
			} finally {
				if (connectTimer !== undefined) clearTimeout(connectTimer);
				signal.removeEventListener("abort", abortRequest);
				void reader?.cancel().catch(() => undefined);
			}
		},
		memberPointer: (input: { passId: string; x: number; y: number }, signal: AbortSignal) => {
			let admitted: CloudMemberMachinePointerPeerRequest;
			try {
				admitted = parseCloudMemberMachinePointerPeerRequest({
					schema: CLOUD_MEMBER_MACHINE_POINTER_HTTP_SCHEMA,
					passId: input.passId,
					x: input.x,
					y: input.y,
				});
			} catch {
				return Promise.reject(new Error(ERROR));
			}
			return postMachineJson({
				transport,
				url: `${base}/v1/machine-commands/member-pointer`,
				token: options.token,
				body: JSON.stringify(admitted),
				deadlineMs: POINTER_DEADLINE_MS,
				responseLimit: 4096,
				signal,
				on409: ({ code }) =>
					isCloudMemberMachinePointerRefusal(code) ? new CloudMemberMachinePointerRefusal(code) : new Error(ERROR),
				parse: (value) => parseCloudMemberMachinePointerAnswer(admitted, value),
				passError: (error) => error instanceof CloudMemberMachinePointerRefusal,
			});
		},
	});
}

export const CLOUD_MACHINE_COMMAND_REFUSALS = [
	"MACHINE_NOT_RUNNING",
	"MACHINE_COMMAND_ENDED",
	"DESKTOP_MEMBER_IN_CONTROL",
] as const;
export type CloudMachineCommandRefusalCode = (typeof CLOUD_MACHINE_COMMAND_REFUSALS)[number];
export class CloudMachineCommandRefusal extends Error {
	readonly code: CloudMachineCommandRefusalCode;
	readonly folderLost?: string;
	constructor(code: CloudMachineCommandRefusalCode, folderLost?: string) {
		super(code);
		this.code = code;
		if (folderLost !== undefined) this.folderLost = folderLost;
	}
}
export function cloudMachineCommandRefusal(error: unknown): CloudMachineCommandRefusalCode | null {
	if (error instanceof CloudMachineCommandRefusal) return error.code;
	return error instanceof Error && (CLOUD_MACHINE_COMMAND_REFUSALS as readonly string[]).includes(error.message)
		? (error.message as CloudMachineCommandRefusalCode)
		: null;
}

export interface CloudMachineCommandServiceOptions {
	authorize(request: CloudMachineCommandHttpRequest, signal: AbortSignal): Promise<{ inputSha256: string }>;
	execute(request: CloudMachineCommandHttpRequest, signal: AbortSignal): Promise<unknown>;
	wake?(request: CloudMachineWakeHttpRequest, signal: AbortSignal): Promise<boolean>;
	codingValue?(
		request: CloudMachineCodingValueHttpRequest,
		signal: AbortSignal,
	): Promise<CloudMachineCodingValueAnswer>;
	accountFill?(
		request: CloudMachineAccountFillHttpRequest,
		signal: AbortSignal,
	): Promise<CloudMachineAccountFillAnswer>;
	screen?(request: CloudMachineScreenHttpRequest, signal: AbortSignal): Promise<CloudMachineScreenAnswer>;
	app?(request: CloudMachineAppHttpRequest, signal: AbortSignal): Promise<CloudMachineAppAnswer>;
	memberScreen?(request: CloudMemberMachineScreenPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineScreen>;
	memberAct?(request: CloudMemberMachineActPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineAct>;
	memberStart?(request: CloudMemberMachineStartPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineStart>;
	memberPointer?(
		request: CloudMemberMachinePointerPeerRequest,
		signal: AbortSignal,
	): Promise<CloudMemberMachinePointerMove>;
	memberStream?(
		request: CloudMemberMachineStreamPeerRequest,
		sink: { send(message: Buffer): Promise<void> },
		signal: AbortSignal,
	): Promise<string>;
}
export async function serveCloudMachineCommand(
	options: CloudMachineCommandServiceOptions,
	body: unknown,
	action: string,
	signal: AbortSignal,
): Promise<CloudMachineCommandReceipt> {
	const admitted = parseCloudMachineCommandHttpRequest(body, action);
	const authority = await options.authorize(admitted, signal);
	if (
		!HASH.test(authority.inputSha256) ||
		(admitted.action === "start" && authority.inputSha256 !== admitted.input.inputSha256)
	)
		throw new Error(ERROR);
	signal.throwIfAborted();
	const receipt = checkCloudMachineCommandReceipt(admitted, await options.execute(admitted, signal));
	if (receipt.inputSha256 !== authority.inputSha256) throw new Error(ERROR);
	let after: { inputSha256: string };
	try {
		after = await options.authorize(admitted, signal);
	} catch (error) {
		if (cloudMachineCommandRefusal(error)) return receipt;
		throw error;
	}
	signal.throwIfAborted();
	if (after.inputSha256 !== authority.inputSha256) throw new Error(ERROR);
	return receipt;
}
