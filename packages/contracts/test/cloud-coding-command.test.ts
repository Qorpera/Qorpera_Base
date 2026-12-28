import { describe, expect, it } from "vitest";
import {
	CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES,
	CLOUD_CODING_COMMAND_PAGE_BYTES,
	parseCloudCodingCommandRead,
	parseCloudCodingCommandReceipt,
} from "../src/cloud-coding-command.ts";
import {
	CLOUD_MACHINE_FOLDER_LIMITS,
	type CloudMachineCommandFolder,
	cloudMachineFolderBytes,
	parseCloudMachineCommandReceipt,
} from "../src/cloud-machine.ts";

const receipt = {
	schema: "qorpera.coding-command-result/v2",
	workerId: "12345678-1234-4234-8234-000000000001",
	commandId: "12345678-1234-4234-8234-000000000002",
	inputSha256: "a".repeat(64),
	state: "running",
	exitCode: null,
	output: "built\n",
	truncated: true,
	log: { offset: 0, nextOffset: 6, totalBytes: 9, limitBytes: 67108864, limitReached: false },
};
const machineReceipt = (patch: Record<string, unknown>) => {
	const { workerId, schema: _schema, ...rest } = { ...receipt, ...patch };
	return { ...rest, schema: "qorpera.machine-command-result/v1", machineId: workerId };
};

describe("coding command receipt", () => {
	it.each([
		{ state: "running", exitCode: null },
		{ state: "succeeded", exitCode: 0 },
		{ state: "failed", exitCode: 1 },
		{ state: "failed", exitCode: 255 },
		{ state: "cancelled", exitCode: null },
		{ state: "unconfirmed", exitCode: null },
		{ state: "machine_stopped", exitCode: null },
	])("reads state %j", (patch) => {
		expect(parseCloudCodingCommandReceipt({ ...receipt, ...patch })).toEqual({ ...receipt, ...patch });
	});

	it.each([
		{ state: "machine_stopped", exitCode: 0 },
		{ state: "machine_stopped", exitCode: 1 },
		{ state: "lost", exitCode: null },
		{ state: "stopped", exitCode: null },
	])("refuses state %j", (patch) => {
		expect(() => parseCloudCodingCommandReceipt({ ...receipt, ...patch })).toThrow("Invalid coding command result");
	});

	it("keeps a gap the machine's output ring left, with any state", () => {
		for (const state of ["running", "machine_stopped"]) {
			const gapped = { ...receipt, state, log: { ...receipt.log, gapBytes: 4096 } };
			const parsed = parseCloudCodingCommandReceipt(gapped);
			expect(parsed).toEqual(gapped);
			expect(Object.isFrozen(parsed.log)).toBe(true);
		}
		expect(parseCloudCodingCommandReceipt(receipt).log).not.toHaveProperty("gapBytes");
		expect(
			parseCloudCodingCommandReceipt({ ...receipt, log: { ...receipt.log, gapBytes: Number.MAX_SAFE_INTEGER } }).log
				.gapBytes,
		).toBe(Number.MAX_SAFE_INTEGER);
	});

	it.each([0, -1, 1.5, "4096", null, undefined, Number.MAX_SAFE_INTEGER + 1])("refuses gapBytes %j", (gapBytes) => {
		expect(() => parseCloudCodingCommandReceipt({ ...receipt, log: { ...receipt.log, gapBytes } })).toThrow(
			"Invalid coding command log",
		);
	});

	it("still refuses any other log key", () => {
		expect(() =>
			parseCloudCodingCommandReceipt({ ...receipt, log: { ...receipt.log, gapBytes: 1, droppedBytes: 1 } }),
		).toThrow("Invalid coding command log");
		expect(() => parseCloudCodingCommandReceipt({ ...receipt, log: { ...receipt.log, droppedBytes: 1 } })).toThrow(
			"Invalid coding command log",
		);
	});
});

describe("a page of a command's log (keyholes S1)", () => {
	const commandId = receipt.commandId;
	// The parsers write the bound as a number (the coding command guest's program has few bytes to spare): these pin it to
	// the constant.
	it("asks for 4 to 65,536 bytes, 4,096 when it names none", () => {
		expect(CLOUD_CODING_COMMAND_PAGE_BYTES).toBe(65536);
		expect(CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES).toBe(16384);
		expect(parseCloudCodingCommandRead({ commandId })).toEqual({ commandId, offset: 0, limit: 4096 });
		for (const limit of [4, 16384, 16385, CLOUD_CODING_COMMAND_PAGE_BYTES])
			expect(parseCloudCodingCommandRead({ commandId, tail: true, limit })).toEqual({
				commandId,
				tail: true,
				limit,
			});
		for (const limit of [3, CLOUD_CODING_COMMAND_PAGE_BYTES + 1, 1.5, "100"])
			expect(() => parseCloudCodingCommandRead({ commandId, limit })).toThrow("Invalid coding log read");
	});
	it("holds up to 65,536 bytes of output", () => {
		const page = (output: string) => ({
			...receipt,
			state: "succeeded",
			exitCode: 0,
			output,
			truncated: false,
			log: { ...receipt.log, nextOffset: Buffer.byteLength(output), totalBytes: Buffer.byteLength(output) },
		});
		const most = CLOUD_CODING_COMMAND_PAGE_BYTES;
		expect(parseCloudCodingCommandReceipt(page("x".repeat(most))).output).toHaveLength(most);
		expect(() => parseCloudCodingCommandReceipt(page("x".repeat(most + 1)))).toThrow("Invalid coding command result");
		expect(() => parseCloudCodingCommandReceipt(page("é".repeat(32769)))).toThrow("Invalid coding command result");
	});
});

describe("machine command receipt", () => {
	it("keeps its own states", () => {
		for (const state of ["running", "cancelled", "lost", "unconfirmed"])
			expect(parseCloudMachineCommandReceipt(machineReceipt({ state })).state).toBe(state);
	});

	it("refuses the coding session's machine_stopped and an output gap", () => {
		expect(() => parseCloudMachineCommandReceipt(machineReceipt({ state: "machine_stopped" }))).toThrow(
			"Invalid machine command result",
		);
		expect(() =>
			parseCloudMachineCommandReceipt(machineReceipt({ log: { ...receipt.log, gapBytes: 4096 } })),
		).toThrow("Invalid machine command result");
	});

	it("keeps the company folder's report, closed and frozen", () => {
		const companyFolder = {
			company: "none",
			why: "this machine's guest is from an earlier image without the company folder",
			heldBack: "the output waits for the company folder",
			lost: "the executor restarted the machine because its /company view was closed",
			notSaved: [
				{ path: "notes/a.md", outcome: "conflict", reason: "changed elsewhere first" },
				{ path: "notes/b.md", outcome: "waiting_for_review" },
			],
			moreNotSaved: 3,
			stillNotSaved: [{ path: "pay.md", outcome: "denied", reason: "denied" }],
			moreStillNotSaved: 2,
		};
		const parsed = parseCloudMachineCommandReceipt(machineReceipt({ state: "lost", companyFolder }));
		expect(parsed.companyFolder).toEqual(companyFolder);
		expect(Object.isFrozen(parsed.companyFolder)).toBe(true);
		expect(Object.isFrozen(parsed.companyFolder?.notSaved?.[0])).toBe(true);
		expect(Object.isFrozen(parsed.companyFolder?.stillNotSaved)).toBe(true);
		expect(Object.isFrozen(parsed.companyFolder?.stillNotSaved?.[0])).toBe(true);
		expect(
			parseCloudMachineCommandReceipt(machineReceipt({ companyFolder: { company: "mounted" } })).companyFolder,
		).toEqual({
			company: "mounted",
		});
		expect(parseCloudMachineCommandReceipt(machineReceipt({}))).not.toHaveProperty("companyFolder");
	});

	it.each([
		undefined,
		null,
		[],
		{},
		{ company: "open" },
		{ company: "none" },
		{ company: "mounted", why: "it is mounted" },
		{ company: "pending", note: "x" },
		{ company: "pending", heldBack: "" },
		{ company: "pending", heldBack: " " },
		{ company: "pending", heldBack: "a\nb" },
		{ company: "pending", heldBack: "\ud800" },
		{ company: "pending", heldBack: "x".repeat(301) },
		{ company: "pending", lost: 1 },
		{ company: "pending", moreNotSaved: 0 },
		{ company: "pending", moreNotSaved: 1.5 },
		{ company: "pending", notSaved: [] },
		{ company: "pending", notSaved: [{ path: "a", outcome: "saved" }] },
		{ company: "pending", notSaved: [{ path: "a", outcome: "Conflict" }] },
		{ company: "pending", notSaved: [{ path: "a", outcome: "conflict", reason: "" }] },
		{ company: "pending", notSaved: [{ path: "a", outcome: "conflict", kept: true }] },
		{ company: "pending", notSaved: [{ path: "x".repeat(301), outcome: "conflict" }] },
		{ company: "pending", notSaved: Array.from({ length: 9 }, (_, i) => ({ path: `p${i}`, outcome: "denied" })) },
		{ company: "pending", moreStillNotSaved: 0 },
		{ company: "pending", moreStillNotSaved: "1" },
		{ company: "pending", stillNotSaved: [] },
		{ company: "pending", stillNotSaved: [{ path: "a", outcome: "saved" }] },
		{ company: "pending", stillNotSaved: [{ path: "a", outcome: "denied", kept: true }] },
		{
			company: "pending",
			stillNotSaved: Array.from({ length: 9 }, (_, i) => ({ path: `p${i}`, outcome: "denied" })),
		},
	])("refuses the folder report %j", (companyFolder) => {
		expect(() => parseCloudMachineCommandReceipt(machineReceipt({ companyFolder }))).toThrow(
			"Invalid machine command folder report",
		);
	});

	it("bounds the report as the agent's tool measures it", () => {
		const entry = (path: string) => ({ path, outcome: "conflict", reason: "r".repeat(40) });
		const plain: CloudMachineCommandFolder = {
			company: "pending",
			notSaved: Array.from({ length: 8 }, (_, i) => entry(`${i}${"p".repeat(60)}`)),
		};
		expect(cloudMachineFolderBytes(plain)).toBeLessThanOrEqual(CLOUD_MACHINE_FOLDER_LIMITS.bytes);
		expect(parseCloudMachineCommandReceipt(machineReceipt({ companyFolder: plain })).companyFolder).toEqual(plain);
		// `<` costs six bytes in the tool's text: the same report with those paths no longer fits.
		const angled: CloudMachineCommandFolder = {
			company: "pending",
			notSaved: Array.from({ length: 8 }, (_, i) => entry(`${i}${"<".repeat(60)}`)),
		};
		expect(cloudMachineFolderBytes(angled)).toBeGreaterThan(CLOUD_MACHINE_FOLDER_LIMITS.bytes);
		expect(() => parseCloudMachineCommandReceipt(machineReceipt({ companyFolder: angled }))).toThrow(
			"Invalid machine command folder report",
		);
	});

	it("rejects lone surrogates in command receipt output", () => {
		expect(() => parseCloudMachineCommandReceipt(machineReceipt({ output: "bad\uD800out" }))).toThrow(
			"Invalid coding command result",
		);
	});
});
