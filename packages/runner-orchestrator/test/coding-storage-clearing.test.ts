import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodingExecutorHttpControl } from "../../../deploy/coding-worker/control.ts";
import {
	CODING_STORAGE_MARK,
	CodingStorageClearing,
	type CodingStorageClearingMode,
	type CodingStorageClearingOptions,
} from "../src/coding-storage-clearing.ts";

const made: string[] = [];
afterEach(async () => {
	for (const path of made.splice(0)) {
		await chmod(path, 0o700).catch(() => undefined);
		await rm(path, { recursive: true, force: true });
	}
});
const signal = () => AbortSignal.timeout(20_000);

async function storage(mode: CodingStorageClearingMode, settled: (workerId: string) => unknown = () => undefined) {
	const rootPath = await realpath(await mkdtemp(join(tmpdir(), "coding-storage-clearing-")));
	made.push(rootPath);
	await mkdir(join(rootPath, "control"));
	const database = { marks: undefined as { mark: string; previous: string | null; at: number } | undefined, now: 0 };
	const markOf = ({ p_current: current, p_next: next }: Record<string, unknown>): string => {
		const known = database.marks;
		if (!known) {
			if (current) return "different";
			if (next) database.marks = { mark: next as string, previous: null, at: database.now };
			return next ? "first" : "none";
		}
		if (current ? current !== known.mark && current !== known.previous : known.previous) return "different";
		if (current !== known.mark && known.at > database.now - 15) return "busy";
		const same = current === known.mark;
		if (next) database.marks = { mark: next as string, previous: current as string | null, at: database.now };
		if (!current) return next ? "first" : "none";
		return same ? "same" : "behind";
	};
	const settledOf = (args: Record<string, unknown>): unknown =>
		(args.p_sessions as { workerId: string }[]).flatMap(({ workerId }) => {
			const why = settled(workerId);
			return why === undefined ? [] : [{ workerId, settled: why }];
		});
	const ask = vi.fn(settledOf);
	const mark = vi.fn(markOf);
	const requests: string[] = [];
	const control = new CodingExecutorHttpControl({
		supabaseUrl: "https://database.example.test",
		serviceRoleKey: "service-role",
		fetch: async (url, init) => {
			const name = new URL(String(url)).pathname.split("/").at(-1) ?? "";
			requests.push(name);
			const args = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json(await (name === "qorpera_coding_storage_mark" ? mark(args) : ask(args)));
		},
	});
	const clearing = (more: Partial<CodingStorageClearingOptions> = {}) =>
		new CodingStorageClearing({
			rootPath,
			owner: "exec-1",
			machineIdSha256: "a".repeat(64),
			mode,
			call: (name, args, checked) => control.call(name, args, checked),
			...more,
		});
	const paired = async () => {
		if (mode === "remove") expect(await clearing().pass(signal())).toMatchObject({ mark: "first", removed: 0 });
		ask.mockClear();
	};
	const kept = async () => (await readFile(join(rootPath, "control", CODING_STORAGE_MARK), "utf8")).trim();
	const session = async (companyId: string = randomUUID(), commands = 1) => {
		const ids = { companyId, environmentId: randomUUID(), workerId: randomUUID() };
		const folder = join(rootPath, "workers", companyId, ids.environmentId, ids.workerId);
		await mkdir(join(folder, "data"), { recursive: true });
		await mkdir(join(folder, "guest-state"), { recursive: true });
		await writeFile(join(folder, "guest-state", ".qorpera-volume.json"), "{}");
		for (let n = 0; n < commands; n++) {
			const command = join(folder, "guest-state", "host-commands", randomUUID().replaceAll("-", ""));
			await mkdir(command, { recursive: true });
			await writeFile(join(command, "request.json"), "12345");
			await writeFile(join(command, "output.log"), "1234567890");
		}
		return { ...ids, folder };
	};
	return { rootPath, database, ask, mark, requests, clearing, paired, kept, session };
}

describe("what settled sessions leave on the coding storage", () => {
	it("only counts unless it is told to remove, and asks by ids with what makes the storage this executor's", async () => {
		const why = new Map<string, string>();
		const f = await storage("count", (workerId) => why.get(workerId));
		const [gone, archived, alive] = [await f.session(), await f.session(undefined, 2), await f.session()];
		why.set(gone.workerId, "company").set(archived.workerId, "session");
		expect(await f.clearing().pass(signal())).toEqual({
			mode: "count",
			mark: "none",
			listed: 3,
			company: { sessions: 1, files: 3, bytes: 17 },
			session: { sessions: 1, files: 4, bytes: 30 },
			removed: 0,
			notOurs: 0,
			complete: true,
		});
		for (const { folder } of [gone, archived, alive])
			expect(await readdir(join(folder, "guest-state"))).toContain("host-commands");
		expect(await readdir(join(f.rootPath, "control"))).toEqual([]);
		expect(f.requests).toEqual(["qorpera_coding_storage_mark", "qorpera_coding_storage_settled"]);
		const [args] = f.ask.mock.calls[0] ?? [];
		expect([args?.p_owner, args?.p_machine_id_sha256, args?.p_root_path]).toEqual([
			"exec-1",
			"a".repeat(64),
			f.rootPath,
		]);
		expect(args?.p_sessions).toContainEqual({
			companyId: alive.companyId,
			environmentId: alive.environmentId,
			workerId: alive.workerId,
		});
	});

	it("removes all of a deleted company's sessions, of an archived one only its commands, and nothing else", async () => {
		const why = new Map<string, string>();
		const f = await storage("remove", (workerId) => why.get(workerId));
		const shared = randomUUID();
		const [gone, archived, alive] = [await f.session(), await f.session(shared), await f.session(shared)];
		why.set(gone.workerId, "company").set(archived.workerId, "session");
		await f.paired();
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "same", removed: 2, notOurs: 0, complete: true });
		expect(await readdir(join(f.rootPath, "workers"))).toEqual([shared]);
		expect((await readdir(join(archived.folder, "guest-state"))).sort()).toEqual([".qorpera-volume.json"]);
		expect(await readdir(archived.folder)).toContain("data");
		expect(await readdir(join(alive.folder, "guest-state", "host-commands"))).toHaveLength(1);
		const again = await f.clearing().pass(signal());
		expect(again).toMatchObject({ listed: 2, removed: 0, session: { sessions: 0 } });
	});

	it("removes nothing when the database does not answer, or answers what it was not asked", async () => {
		const f = await storage("remove");
		const { folder } = await f.session();
		await f.paired();
		for (const answer of [
			null,
			{},
			[{ workerId: randomUUID(), settled: "company" }],
			[{ workerId: folder.split("/").at(-1), settled: "everything" }],
			[null],
		]) {
			f.ask.mockReturnValueOnce(answer);
			await expect(f.clearing().pass(signal())).rejects.toThrow("CODING_STORAGE_SETTLED_INVALID");
		}
		f.ask.mockImplementationOnce(() => {
			throw new Error("42501");
		});
		await expect(f.clearing().pass(signal())).rejects.toThrow("CODING_CONTROL_UNCONFIRMED");
		expect(await readdir(join(folder, "guest-state", "host-commands"))).toHaveLength(1);
	});

	it("looks at nothing that is not a session's folder by its name, and follows no link", async () => {
		const f = await storage("remove", () => "company");
		const outside = join(f.rootPath, "control");
		await writeFile(join(outside, "keep.json"), "{}");
		const { companyId, folder } = await f.session();
		await mkdir(join(f.rootPath, "workers", "not-a-company", randomUUID(), randomUUID()), { recursive: true });
		await symlink(outside, join(f.rootPath, "workers", companyId, randomUUID()));
		await rm(join(folder, "data"), { recursive: true });
		await symlink(outside, join(folder, "data"));
		await f.paired();
		expect(await f.clearing().pass(signal())).toMatchObject({ listed: 1, removed: 1 });
		expect((await readdir(outside)).sort()).toEqual(["keep.json", CODING_STORAGE_MARK]);
		expect((await readdir(join(f.rootPath, "workers"))).sort()).toEqual([companyId, "not-a-company"].sort());
	});

	it("asks for two hundred at once, clears fifty in a pass, and says when more is left", async () => {
		const f = await storage("remove", () => "company");
		const company = randomUUID();
		for (let n = 0; n < 205; n++) await f.session(company, 0);
		await f.paired();
		const first = await f.clearing().pass(signal());
		expect(f.ask.mock.calls.map(([args]) => (args.p_sessions as unknown[]).length)).toEqual([200, 5]);
		expect(first).toMatchObject({ listed: 205, company: { sessions: 205 }, removed: 50, complete: false });
		f.ask.mockClear();
		expect(await f.clearing({ passMs: 0 }).pass(signal())).toMatchObject({
			listed: 155,
			removed: 0,
			complete: false,
		});
		expect(f.ask).not.toHaveBeenCalled();
	});

	it.runIf(process.platform === "linux" && process.geteuid?.() !== 0)(
		"says which folders are not this executor's to remove, and goes on",
		async () => {
			const f = await storage("remove", () => "company");
			const [kept, gone] = [await f.session(), await f.session()];
			const locked = join(kept.folder, "data", "locked");
			await mkdir(locked);
			await writeFile(join(locked, "theirs"), "x");
			await chmod(locked, 0o500);
			await f.paired();
			const passed = await f.clearing().pass(signal());
			await chmod(locked, 0o700);
			expect(passed).toMatchObject({ removed: 1, notOurs: 1, complete: true });
			expect(await readdir(join(f.rootPath, "workers"))).not.toContain(gone.companyId);
		},
	);

	it("changes the mark on both sides with every removing pass, so a copy of the database may remove nothing", async () => {
		const f = await storage("remove", () => "company");
		const { folder } = await f.session();
		await f.paired();
		const copy = structuredClone(f.database.marks);
		const first = await f.kept();
		f.ask.mockReturnValueOnce([]);
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "same", removed: 0 });
		expect(await f.kept()).not.toBe(first);
		expect(await f.kept()).toBe(f.database.marks?.mark);
		const original = f.database.marks;
		f.database.marks = copy;
		f.database.now += 1000;
		const mark = await f.kept();
		for (let n = 0; n < 3; n++)
			expect(await f.clearing().pass(signal())).toMatchObject({
				mark: "different",
				company: { sessions: 1 },
				removed: 0,
			});
		expect(f.database.marks).toEqual(copy);
		expect(await f.kept()).toBe(mark);
		expect(await readdir(folder)).toContain("guest-state");
		f.database.marks = undefined;
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "different", removed: 0 });
		f.database.marks = original;
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "same", removed: 1 });
	});

	it("only counts after a pass that ended between the two marks, says so, and goes on by itself", async () => {
		const f = await storage("remove", () => "company");
		await f.session();
		const changedHereOnly = async () => {
			const markOf = f.mark.getMockImplementation();
			f.mark.mockImplementationOnce((args) => {
				markOf?.(args);
				throw new Error("the executor was killed");
			});
			await expect(f.clearing().pass(signal())).rejects.toThrow("CODING_CONTROL_UNCONFIRMED");
		};
		await changedHereOnly();
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "busy", removed: 0 });
		f.database.now += 60;
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "first", removed: 0 });
		await changedHereOnly();
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "busy", removed: 0 });
		f.database.now += 60;
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "behind", company: { sessions: 1 }, removed: 0 });
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "same", removed: 1 });
	});

	it("only counts, and says so, when the mark is lost or cannot be read, and refuses an answer it does not know", async () => {
		const f = await storage("remove", () => "company");
		await f.session();
		const path = join(f.rootPath, "control", CODING_STORAGE_MARK);
		await writeFile(path, "no mark");
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "different", removed: 0 });
		await rm(path);
		await f.paired();
		f.ask.mockReturnValueOnce([]);
		await f.clearing().pass(signal());
		await writeFile(path, "");
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "different", removed: 0 });
		await rm(path);
		expect(await f.clearing().pass(signal())).toMatchObject({ mark: "different", removed: 0 });
		f.mark.mockReturnValueOnce("yes");
		await expect(f.clearing().pass(signal())).rejects.toThrow("CODING_STORAGE_MARK_INVALID");
	});

	it("checks the storage before it looks, and stops with its caller", async () => {
		const f = await storage("remove", () => "company");
		await f.session();
		const assert = vi.fn(async () => Promise.reject(new Error("CODING_STORAGE_ROOT_CHANGED")));
		await expect(f.clearing({ assert }).pass(signal())).rejects.toThrow("CODING_STORAGE_ROOT_CHANGED");
		expect(f.requests).toEqual([]);
		await expect(f.clearing().pass(AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
		expect(() => f.clearing({ rootPath: "workers/.." })).toThrow("Invalid coding storage root");
	});
});
