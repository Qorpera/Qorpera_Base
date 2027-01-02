import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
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
	const call = vi.fn<CodingStorageClearingOptions["call"]>(async (_name, args) =>
		(args.p_sessions as { workerId: string }[]).flatMap(({ workerId }) => {
			const why = settled(workerId);
			return why === undefined ? [] : [{ workerId, settled: why }];
		}),
	);
	const clearing = (more: Partial<CodingStorageClearingOptions> = {}) =>
		new CodingStorageClearing({ rootPath, owner: "exec-1", machineIdSha256: "a".repeat(64), mode, call, ...more });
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
	return { rootPath, call, clearing, session };
}

describe("what settled sessions leave on the coding storage", () => {
	it("only counts unless it is told to remove, and asks by ids with what makes the storage this executor's", async () => {
		const why = new Map<string, string>();
		const f = await storage("count", (workerId) => why.get(workerId));
		const [gone, archived, alive] = [await f.session(), await f.session(undefined, 2), await f.session()];
		why.set(gone.workerId, "company").set(archived.workerId, "session");
		expect(await f.clearing().pass(signal())).toEqual({
			mode: "count",
			listed: 3,
			company: { sessions: 1, files: 3, bytes: 17 },
			session: { sessions: 1, files: 4, bytes: 30 },
			removed: 0,
			notOurs: 0,
			complete: true,
		});
		for (const { folder } of [gone, archived, alive])
			expect(await readdir(join(folder, "guest-state"))).toContain("host-commands");
		const [name, args] = f.call.mock.calls[0] ?? [];
		expect([name, args?.p_owner, args?.p_machine_id_sha256, args?.p_root_path]).toEqual([
			"qorpera_coding_storage_settled",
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
		expect(await f.clearing().pass(signal())).toMatchObject({ removed: 2, notOurs: 0, complete: true });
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
		for (const answer of [
			null,
			{},
			[{ workerId: randomUUID(), settled: "company" }],
			[{ workerId: folder.split("/").at(-1), settled: "everything" }],
			[null],
		]) {
			f.call.mockResolvedValueOnce(answer);
			await expect(f.clearing().pass(signal())).rejects.toThrow("CODING_STORAGE_SETTLED_INVALID");
		}
		f.call.mockRejectedValueOnce(new Error("42501"));
		await expect(f.clearing().pass(signal())).rejects.toThrow("42501");
		expect(await readdir(join(folder, "guest-state", "host-commands"))).toHaveLength(1);
	});

	it("looks at nothing that is not a session's folder by its name, and follows no link", async () => {
		const f = await storage("remove", () => "company");
		const outside = join(f.rootPath, "control");
		await mkdir(outside);
		await writeFile(join(outside, "keep.json"), "{}");
		const { companyId, folder } = await f.session();
		await mkdir(join(f.rootPath, "workers", "not-a-company", randomUUID(), randomUUID()), { recursive: true });
		await symlink(outside, join(f.rootPath, "workers", companyId, randomUUID()));
		await rm(join(folder, "data"), { recursive: true });
		await symlink(outside, join(folder, "data"));
		expect(await f.clearing().pass(signal())).toMatchObject({ listed: 1, removed: 1 });
		expect(await readdir(outside)).toEqual(["keep.json"]);
		expect((await readdir(join(f.rootPath, "workers"))).sort()).toEqual([companyId, "not-a-company"].sort());
	});

	it("asks for two hundred at once, clears fifty in a pass, and says when more is left", async () => {
		const f = await storage("remove", () => "company");
		const company = randomUUID();
		for (let n = 0; n < 205; n++) await f.session(company, 0);
		const first = await f.clearing().pass(signal());
		expect(f.call.mock.calls.map(([, args]) => (args.p_sessions as unknown[]).length)).toEqual([200, 5]);
		expect(first).toMatchObject({ listed: 205, company: { sessions: 205 }, removed: 50, complete: false });
		expect(await f.clearing({ passMs: 0 }).pass(signal())).toMatchObject({
			listed: 155,
			removed: 0,
			complete: false,
		});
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
			const passed = await f.clearing().pass(signal());
			await chmod(locked, 0o700);
			expect(passed).toMatchObject({ removed: 1, notOurs: 1, complete: true });
			expect(await readdir(join(f.rootPath, "workers"))).not.toContain(gone.companyId);
		},
	);

	it("checks the storage before it looks, and stops with its caller", async () => {
		const f = await storage("remove", () => "company");
		await f.session();
		const assert = vi.fn(async () => Promise.reject(new Error("CODING_STORAGE_ROOT_CHANGED")));
		await expect(f.clearing({ assert }).pass(signal())).rejects.toThrow("CODING_STORAGE_ROOT_CHANGED");
		expect(f.call).not.toHaveBeenCalled();
		await expect(f.clearing().pass(AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
		expect(() => f.clearing({ rootPath: "workers/.." })).toThrow("Invalid coding storage root");
	});
});
