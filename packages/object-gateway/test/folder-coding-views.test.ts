import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createControlServer, socketRefusal } from "../src/folder-service/control.ts";
import { DESKTOP_QUIET_MS } from "../src/folder-service/mounts.ts";
import { NasObjects } from "../src/folder-service/objects.ts";
import type { BridgeInfo, Hello } from "../src/folder-service/protocol.ts";
import type { SecretSet } from "../src/folder-service/secret-scan.ts";
import { FolderService, type MachineBoundary, type ViewHandle } from "../src/folder-service/service.ts";
import { FolderStaging } from "../src/folder-service/staging.ts";
import {
	CODE_HOST,
	CODING,
	CODING_MACHINE_ID,
	codingGrants,
	ENV,
	EXEC_HOST,
	FakeCore,
	FakeUploads,
	folder,
	hashOf,
	noSecrets,
	OFFICE,
	PROFILE,
	storeFile,
	v,
} from "./folder-service-fixtures.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SESSION = "c0d1e5e5-0001-4a00-8b00-000000000001";
const SECOND = "c0d1e5e5-0002-4a00-8b00-000000000002";
const HOST_VIEW = "c0d1e5e5-0003-4a00-8b00-000000000003";
const THIRD = "c0d1e5e5-0004-4a00-8b00-000000000004";
const OTHER_MACHINE = "c0d1e5e5-00ff-4a00-8b00-0000000000ff";
const PASSES: Record<string, string> = {
	[SESSION]: "codepass_0123456789-abcdefghijklmnopqrstuvw",
	[SECOND]: "codepass_0123456789-bcdefghijklmnopqrstuvwx",
	[HOST_VIEW]: "hostpass_0123456789-abcdefghijklmnopqrstuvw",
	[THIRD]: "codepass_0123456789-cdefghijklmnopqrstuvwxy",
};
const AT_CODING: BridgeInfo = { cid: 95, lookup: "found", machine: CODING };
const AT_HOST: BridgeInfo = { cid: 96, lookup: "found", machine: CODE_HOST };
const MACHINE_SET = `machine:${CODING_MACHINE_ID}`;
const PLAN = { path: "docs/plan.md", version: v(1), offset: 0, length: 16 };
const NOTES = { path: "docs/notes.md", version: v(2), offset: 0, length: 16 };

async function company(vouched?: readonly string[]) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-folder-coding-"));
	const core = new FakeCore();
	core.seed([
		folder("docs"),
		await storeFile(root, "docs/plan.md", "the plan", 1),
		await storeFile(root, "docs/notes.md", "the notes", 2),
	]);
	for (const viewId of [SESSION, SECOND])
		core.openView(viewId, PASSES[viewId] as string, { kind: "coding_session", codingMachineId: CODING_MACHINE_ID });
	core.openView(HOST_VIEW, PASSES[HOST_VIEW] as string, { kind: "code_host" });
	const objects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
	const services: FolderService[] = [];
	const handles: ViewHandle[] = [];
	const serve = (next = vouched, boundaryAnswerMs?: number): FolderService => {
		const service = new FolderService({
			core,
			objects,
			grants: codingGrants(),
			staging: new FolderStaging(core, new FakeUploads(root, core), objects),
			...(next === undefined ? {} : { vouched: next }),
			...(boundaryAnswerMs === undefined ? {} : { boundaryAnswerMs }),
			log: () => undefined,
		});
		service.secrets(CODING_MACHINE_ID, noSecrets());
		services.push(service);
		return service;
	};
	const service = serve();
	cleanups.push(async () => {
		for (const h of handles) h.release();
		for (const s of services) s.stop();
		await rm(root, { recursive: true, force: true });
	});
	const open = async (viewId = SESSION, bridge: BridgeInfo = AT_CODING, on = service) => {
		const hello: Hello = { protocol: 3, environmentId: ENV, viewId, pass: PASSES[viewId] as string, role: "io" };
		const handle = await on.open(hello, bridge);
		handles.push(handle);
		return handle;
	};
	return { core, service, serve, open, session: core.views.get(SESSION)! };
}

async function write(view: ViewHandle, path: string, text: string): Promise<void> {
	const { handle } = await view.open({ path, create: true, exclusive: false, truncate: true });
	const data = Buffer.from(text);
	await view.chunk({ handle, index: 0, sha256: hashOf(data), bytes: data.byteLength, offset: 0, data });
	await view.close(handle, data.byteLength);
}

const releasesOf = (core: FakeCore) =>
	core.releases.map((r) => [r.viewId, r.reads.map((read) => [read.path, read.version])]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean, ms = 3_000): Promise<void> {
	for (const end = Date.now() + ms; !done() && Date.now() < end; ) await wait(10);
	expect(done()).toBe(true);
}

describe("coding views", () => {
	it("serves a coding session's view to its own coding machine alone, and a code host's to its company's code host", async () => {
		const coding = { kind: "coding_session", machineId: null, companyId: PROFILE };
		expect(codingGrants().coreAccess({ ...coding, codingMachineId: CODING_MACHINE_ID })).toMatchObject({
			write: true,
			quietMs: DESKTOP_QUIET_MS,
			machine: CODING_MACHINE_ID,
		});
		const hostAccess = codingGrants().coreAccess({
			kind: "code_host",
			machineId: null,
			companyId: PROFILE,
			codingMachineId: null,
		});
		expect(hostAccess).toMatchObject({ write: true });
		expect(hostAccess?.quietMs).toBeUndefined();
		expect(codingGrants().coreAccess({ ...coding, codingMachineId: null })).toBeUndefined();
		const { open } = await company();
		const at = (machine: BridgeInfo["machine"], cid: number): BridgeInfo => ({ cid, lookup: "found", machine });
		const otherMachine = at({ ...CODING, name: `qorpera-coding-machine-${"f".repeat(32)}` }, 97);
		const unlisted = at({ ...CODING, project: "qn25b2-coding-old" }, 98);
		const otherHost = at({ ...CODE_HOST, project: `qorpera-codehost-${"e".repeat(32)}` }, 99);
		for (const bridge of [otherMachine, at(OFFICE, 90), at(EXEC_HOST, 77), unlisted, AT_HOST])
			await expect(open(SESSION, bridge)).rejects.toMatchObject({ code: "VIEW_REFUSED" });
		const view = await open();
		expect(view.writable).toBe(true);
		await expect(open(SESSION, otherMachine)).rejects.toMatchObject({ code: "VIEW_REFUSED" });
		for (const bridge of [otherHost, AT_CODING, at(OFFICE, 90)])
			await expect(open(HOST_VIEW, bridge)).rejects.toMatchObject({ code: "VIEW_REFUSED" });
		expect((await open(HOST_VIEW, AT_HOST)).writable).toBe(true);
	});

	it("records each read it serves a coding machine before the answer leaves, and takes nothing from the machine's log", async () => {
		const { core, service, open } = await company();
		const view = await open();
		expect((await view.list("docs", undefined)).entries.map((e) => e.name).sort()).toEqual(["notes.md", "plan.md"]);
		expect((await view.read(PLAN)).toString()).toBe("the plan");
		const log = v(80);
		const reads = [{ seq: 1, path: "docs/notes.md", version: v(2) }];
		expect(await view.reads({ log, reads, lost: true })).toEqual({ log, taken: 1, released: 1 });
		expect(core.releases).toEqual([]);
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			machine: CODING_MACHINE_ID,
			reads: "released",
			views: [{ viewId: SESSION, report: { commitId: null, paths: [] } }],
		});
		expect(releasesOf(core)).toEqual([
			[
				SESSION,
				[
					["docs", null],
					["docs/plan.md", v(1)],
				],
			],
		]);
		expect([...core.readSets.get(MACHINE_SET)!.keys()].sort()).toEqual(["docs", "docs/plan.md"]);
		await view.read(PLAN);
		await service.boundary(CODING_MACHINE_ID);
		expect(core.releases).toHaveLength(1);
		const second = await open(SECOND);
		await second.read(NOTES);
		await write(view, "docs/out.txt", "o");
		core.views.get(SECOND)!.state = "closed";
		await service.renewLeases();
		await expect(second.list("docs", undefined)).rejects.toMatchObject({ code: "VIEW_CLOSED" });
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unproven",
			views: [
				{
					viewId: SESSION,
					report: {
						commitId: null,
						refused: "unproven",
						paths: [{ path: "docs/out.txt", outcome: "refused", reason: "unproven", kept: true }],
					},
				},
			],
		});
		expect(core.commits).toEqual([]);
	});

	it("answers a machine's boundary only after every read of the machine is released, each before any save", async () => {
		const { core, service, open } = await company();
		const first = await open();
		const second = await open(SECOND);
		await write(first, "docs/out.txt", "o");
		await second.read(PLAN);
		let lift!: () => void;
		core.releaseGate = new Promise((resolve) => {
			lift = resolve;
		});
		const order: string[] = [];
		core.commitHook = (asked) => {
			order.push(`commit after ${core.releases.length} release(s)`);
			return asked === 0 ? second.list("docs", undefined).then(() => undefined) : undefined;
		};
		let answered: MachineBoundary | undefined;
		const boundary = service.boundary(CODING_MACHINE_ID).then((answer) => {
			answered = answer;
			return answer;
		});
		await settle();
		expect(answered).toBeUndefined();
		expect(core.commits).toEqual([]);
		core.releaseGate = undefined;
		lift();
		const answer = await boundary;
		expect(answer).toMatchObject({
			machine: CODING_MACHINE_ID,
			reads: "released",
			views: [
				{
					viewId: SESSION,
					report: { commitId: expect.any(String), paths: [{ path: "docs/out.txt", outcome: "saved" }] },
				},
				{ viewId: SECOND, report: { commitId: null, paths: [] } },
			],
		});
		expect(order).toEqual(["commit after 1 release(s)"]);
		expect(releasesOf(core)).toEqual([
			[SECOND, [["docs/plan.md", v(1)]]],
			[SECOND, [["docs", null]]],
		]);
		expect(core.entries.get("docs/out.txt")?.fileSha256).toBe(hashOf("o"));
		expect((await service.boundary(CODING_MACHINE_ID, [HOST_VIEW])).views).toContainEqual({
			viewId: HOST_VIEW,
			error: { code: "VIEW_CLOSED", message: "This service holds no open view of the machine by that id" },
		});
	});

	it("answers a machine's boundary only once none of its views holds a read unreleased, one served during the last release included", async () => {
		const { core, service, open } = await company();
		const first = await open();
		const second = await open(SECOND);
		await write(first, "docs/out.txt", "o");
		let armed = false;
		core.commitHook = (asked) => {
			if (asked !== 0) return undefined;
			armed = true;
			return second.list("docs", undefined).then(() => undefined);
		};
		core.releaseHook = (viewId) => {
			if (viewId !== SECOND || !armed) return undefined;
			armed = false;
			return first.read(NOTES).then(() => undefined);
		};
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [
				{ viewId: SESSION, report: { paths: [{ path: "docs/out.txt", outcome: "saved" }] } },
				{ viewId: SECOND, report: { commitId: null, paths: [] } },
			],
		});
		expect(armed).toBe(false);
		expect(releasesOf(core)).toEqual([
			[SECOND, [["docs", null]]],
			[SESSION, [["docs/notes.md", v(2)]]],
		]);
	});

	it("keeps a read a coding machine lost once its last view has gone, until the executor says it restarted the machine", async () => {
		const { core, service, open } = await company();
		const first = await open();
		await first.read(PLAN);
		core.views.get(SESSION)!.state = "closed";
		await service.renewLeases();
		expect(await service.boundary(CODING_MACHINE_ID)).toEqual({
			machine: CODING_MACHINE_ID,
			reads: "unproven",
			views: [],
		});
		const second = await open(SECOND);
		await write(second, "docs/b.txt", "b");
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unproven",
			views: [{ viewId: SECOND, report: { commitId: null, refused: "unproven" } }],
		});
		core.views.get(SECOND)!.state = "closed";
		await service.renewLeases();
		expect(service.restarted(CODING_MACHINE_ID)).toBe(true);
		core.openView(THIRD, PASSES[THIRD] as string, { kind: "coding_session", codingMachineId: CODING_MACHINE_ID });
		const third = await open(THIRD);
		await third.read(PLAN);
		await write(third, "docs/c.txt", "c");
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ viewId: THIRD, report: { paths: [{ path: "docs/c.txt", outcome: "saved" }] } }],
		});
		expect(releasesOf(core)).toEqual([[THIRD, [["docs/plan.md", v(1)]]]]);
		await third.read(NOTES);
		expect(service.restarted(CODING_MACHINE_ID)).toBe(true);
		await write(third, "docs/d.txt", "d");
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ viewId: THIRD, report: { commitId: null, refused: "unproven" } }],
		});
		core.views.get(THIRD)!.state = "closed";
		await service.renewLeases();
		expect(await service.boundary(CODING_MACHINE_ID)).toEqual({
			machine: CODING_MACHINE_ID,
			reads: "released",
			views: [],
		});
		expect(releasesOf(core)).toHaveLength(1);
		expect(core.commits).toHaveLength(1);
		expect(service.restarted(CODING_MACHINE_ID)).toBe(false);
	});

	it("answers a boundary the machine's restart crossed unproven, though the read lost before it was cleared", async () => {
		const { core, service, open } = await company();
		const first = await open();
		const second = await open(SECOND);
		await write(first, "docs/out.txt", "o");
		let armed = false;
		core.commitHook = (asked) => {
			if (asked !== 0) return undefined;
			armed = true;
			return second.list("docs", undefined).then(() => undefined);
		};
		core.releaseHook = (viewId) => {
			if (viewId !== SECOND || !armed) return undefined;
			armed = false;
			return (async () => {
				await first.read(PLAN);
				core.views.get(SESSION)!.state = "closed";
				await service.renewLeases();
				service.restarted(CODING_MACHINE_ID);
			})();
		};
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unproven",
			views: [
				{ viewId: SESSION, report: { paths: [{ path: "docs/out.txt", outcome: "saved" }] } },
				{ viewId: SECOND, report: { commitId: null, paths: [] } },
			],
		});
		expect(armed).toBe(false);
		expect(releasesOf(core)).toEqual([[SECOND, [["docs", null]]]]);
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ viewId: SECOND, report: { commitId: null, refused: "unproven" } }],
		});
	});

	it("publishes a coding view after its quiet period, every read of its machine released first", async () => {
		const { core, open } = await company();
		const first = await open();
		const second = await open(SECOND);
		const released: number[] = [];
		core.commitHook = () => {
			released.push(core.releases.length);
			return undefined;
		};
		await second.read(NOTES);
		await write(first, "docs/quiet.txt", "q");
		await wait(DESKTOP_QUIET_MS / 2);
		expect(core.commits).toEqual([]);
		await until(() => core.commits.length === 1, DESKTOP_QUIET_MS * 2);
		expect(released).toEqual([1]);
		expect(releasesOf(core)).toEqual([[SECOND, [["docs/notes.md", v(2)]]]]);
		expect(core.entries.get("docs/quiet.txt")?.fileSha256).toBe(hashOf("q"));
	});

	it("holds a boundary whose release is refused or not answered, and publishes once the reads go", async () => {
		const { core, service, open } = await company();
		const view = await open();
		await view.read(PLAN);
		await write(view, "docs/out.txt", "o");
		core.releaseRefusal = "stopped";
		const kept = { path: "docs/out.txt", kept: true };
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "stopped",
			views: [{ report: { commitId: null, refused: "stopped", paths: [{ ...kept, outcome: "refused" }] } }],
		});
		core.releaseRefusal = undefined;
		core.releaseFailures = { mode: "down", count: 1_000 };
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unanswered",
			views: [{ report: { commitId: null, paths: [{ ...kept, outcome: "not_applied" }] } }],
		});
		expect(core.commits).toEqual([]);
		core.releaseFailures = { mode: "down", count: 0 };
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ report: { commitId: expect.any(String), paths: [{ path: "docs/out.txt", outcome: "saved" }] } }],
		});
		expect(releasesOf(core).at(-1)).toEqual([SESSION, [["docs/plan.md", v(1)]]]);
	});

	it("refuses a save whose machine read something no longer readable, under any of its views, and holds a denied one until the view's final boundary", async () => {
		const { core, service, open } = await company();
		const first = await open();
		const second = await open(SECOND);
		await first.read(PLAN);
		await service.boundary(CODING_MACHINE_ID);
		const reportOf = (boundary: MachineBoundary) => boundary.views.find((view) => view.viewId === SECOND)?.report;
		const byPath = (boundary: MachineBoundary) =>
			[...(reportOf(boundary)?.paths ?? [])].sort((a, b) => (a.path < b.path ? -1 : 1));
		core.hidden = (path) => path === "docs/plan.md";
		await write(second, "docs/b.txt", "b");
		await second.mkdir("docs/new");
		const unreadable = await service.boundary(CODING_MACHINE_ID);
		expect(reportOf(unreadable)?.refused).toBe("unreadable");
		expect(byPath(unreadable)).toEqual([
			{ path: "docs/b.txt", outcome: "refused", reason: "unreadable", kept: true },
			{ path: "docs/new", outcome: "refused", reason: "unreadable", kept: true },
		]);
		core.hidden = () => false;
		core.commitRefusal = "denied";
		const denied = await service.boundary(CODING_MACHINE_ID);
		expect(reportOf(denied)?.refused).toBe("denied");
		expect(byPath(denied)).toEqual([
			{ path: "docs/b.txt", outcome: "refused", reason: "denied", kept: true },
			{ path: "docs/new", outcome: "refused", reason: "denied", kept: true },
		]);
		const last = await service.boundary(CODING_MACHINE_ID, [SECOND]);
		expect(reportOf(last)?.refused).toBe("denied");
		expect(byPath(last)).toEqual([
			{ path: "docs/b.txt", outcome: "refused", reason: "denied", kept: true },
			{ path: "docs/new", outcome: "refused", reason: "denied" },
		]);
		core.commitRefusal = undefined;
		expect(reportOf(await service.boundary(CODING_MACHINE_ID))?.paths).toEqual([
			{ path: "docs/b.txt", outcome: "saved" },
		]);
		expect(core.entries.has("docs/new")).toBe(false);
	});

	it("clears served_by at a clean stop, after every read is released and every change published; another run's views are refused", async () => {
		const { core, service, serve, open, session } = await company();
		const view = await open();
		await view.read(PLAN);
		await write(view, "docs/out.txt", "o");
		const host = await open(HOST_VIEW, AT_HOST);
		await write(host, "docs/host.txt", "h");
		expect(session.servedBy).not.toBeNull();
		expect(core.views.get(HOST_VIEW)?.servedBy).toBe(session.servedBy);
		expect(await service.stopCleanly()).toBe(true);
		expect(releasesOf(core)).toEqual([[SESSION, [["docs/plan.md", v(1)]]]]);
		expect(core.entries.get("docs/out.txt")?.fileSha256).toBe(hashOf("o"));
		expect(core.entries.get("docs/host.txt")?.fileSha256).toBe(hashOf("h"));
		expect(core.stopped).toHaveLength(1);
		expect(session.servedBy).toBeNull();
		expect(core.views.get(HOST_VIEW)?.servedBy).toBeNull();
		await expect(view.list("docs", undefined)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(service.boundary(CODING_MACHINE_ID)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const next = serve();
		expect((await (await open(SESSION, AT_CODING, next)).list("docs", undefined)).entries.length).toBe(4);
		await expect(open(SESSION, AT_CODING, serve())).rejects.toMatchObject({ code: "VIEW_CLOSED" });
		expect(session.state).toBe("closed");
		expect(core.stopped).toHaveLength(1);
	});

	it("does not stop cleanly while a read of a coding machine is unreleased: served_by stays", async () => {
		const { core, service, open, session } = await company();
		const view = await open();
		await view.read(PLAN);
		core.releaseRefusal = "stopped";
		expect(await service.stopCleanly()).toBe(false);
		expect(core.stopped).toEqual([]);
		expect(session.servedBy).not.toBeNull();
	});

	it("does not stop cleanly while a coding machine holds a read it lost, though none of its views is open", async () => {
		const { core, service, open } = await company();
		const view = await open();
		await view.read(PLAN);
		core.views.get(SESSION)!.state = "closed";
		await service.renewLeases();
		expect(await service.stopCleanly()).toBe(false);
		expect(core.stopped).toEqual([]);
	});

	it("counts a machine the run before did not vouch for lost until the executor says it restarted, a view of it open or not", async () => {
		const { core, service, open } = await company([OTHER_MACHINE]);
		expect(await service.boundary(CODING_MACHINE_ID)).toEqual({
			machine: CODING_MACHINE_ID,
			reads: "unproven",
			views: [],
		});
		const first = await open();
		await write(first, "docs/a.txt", "a");
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unproven",
			views: [{ viewId: SESSION, report: { commitId: null, refused: "unproven" } }],
		});
		expect(service.vouched()).toEqual([OTHER_MACHINE]);
		core.views.get(SESSION)!.state = "closed";
		await service.renewLeases();
		expect(service.restarted(CODING_MACHINE_ID)).toBe(true);
		expect(service.vouched()).toEqual([OTHER_MACHINE, CODING_MACHINE_ID]);
		const second = await open(SECOND);
		await second.read(PLAN);
		await write(second, "docs/b.txt", "b");
		expect(await service.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ viewId: SECOND, report: { paths: [{ path: "docs/b.txt", outcome: "saved" }] } }],
		});
		expect(core.entries.has("docs/a.txt")).toBe(false);
		await second.read(NOTES);
		core.views.get(SECOND)!.state = "closed";
		await service.renewLeases();
		expect(service.vouched()).toEqual([OTHER_MACHINE]);
		expect(service.restarted(CODING_MACHINE_ID)).toBe(true);
		expect(service.vouched()).toEqual([OTHER_MACHINE, CODING_MACHINE_ID]);
	});

	it("leaves the next run the machines it vouches for at a clean stop; a view unproven only for not being vouched for holds up none", async () => {
		const { core, service, serve, open } = await company([]);
		expect(service.restarted(CODING_MACHINE_ID)).toBe(true);
		const view = await open();
		await view.read(PLAN);
		expect(await service.stopCleanly()).toBe(true);
		expect(service.vouched()).toEqual([CODING_MACHINE_ID]);
		const next = serve(service.vouched());
		await write(await open(SESSION, AT_CODING, next), "docs/next.txt", "n");
		expect(await next.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "released",
			views: [{ viewId: SESSION, report: { paths: [{ path: "docs/next.txt", outcome: "saved" }] } }],
		});
		expect(await next.stopCleanly()).toBe(true);
		const last = serve([]);
		await write(await open(SESSION, AT_CODING, last), "docs/last.txt", "l");
		expect(await last.boundary(CODING_MACHINE_ID)).toMatchObject({
			reads: "unproven",
			views: [{ viewId: SESSION, report: { commitId: null, refused: "unproven" } }],
		});
		expect(await last.stopCleanly()).toBe(true);
		expect(last.vouched()).toEqual([]);
		expect(core.entries.has("docs/last.txt")).toBe(false);
		expect(core.stopped).toHaveLength(3);
	});
});

describe("the control socket", () => {
	const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
	const VALUE = { length: 15, start: 629920, whole: "5X_nxV1CHyqs5ZYNTg0gzw" };
	const most = (count: number) =>
		Array.from({ length: count }, (_, i) => {
			const whole = Buffer.alloc(16);
			whole.writeUInt32BE(i, 12);
			return { length: 32 * 1024, start: 2 ** 20 - 1, whole: whole.toString("base64url") };
		});
	const ask = (path: string, text = "") =>
		new Promise<unknown[]>((resolve, reject) => {
			const socket = connect(path);
			let answer = "";
			const done = () =>
				resolve(
					answer
						.split("\n")
						.filter((l) => l !== "")
						.map((l) => JSON.parse(l)),
				);
			socket.setEncoding("utf8");
			socket.on("data", (part: string) => {
				answer += part;
			});
			socket.on("end", done);
			socket.on("error", (error) => (answer === "" ? reject(error) : done()));
			if (text !== "") socket.end(text);
		});

	it("answers the coding executor's boundaries, restarts and secret values, and refuses every peer while the socket's file lets another connect", async () => {
		const dir = await realpath(await mkdtemp("/tmp/qfc-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "control.sock");
		const uid = process.getuid?.() ?? 0;
		const asked: [string, readonly string[]][] = [];
		const restarts: string[] = [];
		const sets: [string, SecretSet][] = [];
		const target = {
			boundary: async (machine: string, final: readonly string[]): Promise<MachineBoundary> => {
				asked.push([machine, final]);
				return { machine, reads: "released", views: [] };
			},
			restarted: (machine: string) => {
				restarts.push(machine);
				return restarts.length === 1;
			},
			openWindow: () => undefined,
			closeWindow: async (machine: string): Promise<MachineBoundary> => ({ machine, reads: "released", views: [] }),
			secrets: (machine: string, set: SecretSet) => {
				sets.push([machine, set]);
				return set.size;
			},
		};
		const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
		const listen = async (executorUid: number | undefined, mode: number) => {
			await rm(path, { force: true });
			const server = createControlServer({ target, path, executorUid, log: () => undefined });
			await new Promise<void>((resolve) => server.listen(path, resolve));
			cleanups.push(() => close(server));
			await chmod(path, mode);
			return server;
		};
		const REFUSED = "This socket admits only the executor of the coding and test machines";
		const refused = { error: { code: "VIEW_REFUSED", message: REFUSED } };
		const MACHINE = "machine is a coding machine's id or a test machine's placement id";

		let server = await listen(uid + 1, 0o600);
		expect(socketRefusal(path, uid + 1)).toMatch(/not the executor's/);
		expect(await ask(path)).toEqual([refused]);
		await close(server);
		server = await listen(undefined, 0o600);
		expect(socketRefusal(path, undefined)).toMatch(/no executor uid/);
		expect(await ask(path)).toEqual([refused]);
		await close(server);
		server = await listen(uid, 0o660);
		expect(socketRefusal(path, uid)).toMatch(/lets other users connect/);
		expect(await ask(path)).toEqual([refused]);
		await chmod(path, 0o600);
		await chmod(dir, 0o777);
		expect(socketRefusal(path, uid)).toMatch(/may be changed by another user/);
		expect(await ask(path)).toEqual([refused]);
		await chmod(dir, 0o700);
		expect(socketRefusal(dir, uid)).toMatch(/is not a socket/);
		expect(asked).toEqual([]);
		expect(restarts).toEqual([]);

		expect(socketRefusal(path, uid)).toBeUndefined();
		const answers = await ask(
			path,
			[
				{ op: "boundary", machine: CODING_MACHINE_ID },
				{ op: "publish", machine: CODING_MACHINE_ID },
				{ op: "boundary", machine: "machine-1" },
				{ op: "boundary", machine: CODING_MACHINE_ID, final: [SESSION, SESSION] },
				{ op: "restarted", machine: CODING_MACHINE_ID, final: [] },
				{ op: "restarted", machine: "machine-1" },
				{ op: "restarted", machine: CODING_MACHINE_ID },
				{ op: "restarted", machine: CODING_MACHINE_ID, dropped: false },
				{ op: "restarted", machine: CODING_MACHINE_ID },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [VALUE, VALUE] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: most(4096) },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: most(4097) },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [], value: "x" },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: `${KEY}=`, values: [] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: `${KEY.slice(0, -1)}9`, values: [] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY.slice(0, -1), values: [] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [{ ...VALUE, length: 7 }] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [{ ...VALUE, length: 32 * 1024 + 1 }] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [{ ...VALUE, start: 2 ** 20 }] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [{ ...VALUE, start: -1 }] },
				{
					op: "secrets",
					machine: CODING_MACHINE_ID,
					key: KEY,
					values: [{ ...VALUE, whole: VALUE.whole.slice(1) }],
				},
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [{ ...VALUE, value: "test-value-0001" }] },
				{ op: "secrets", machine: CODING_MACHINE_ID, key: KEY, values: [[15, 629920, VALUE.whole]] },
				{ op: "secrets", machine: "machine-1", key: KEY, values: [] },
			]
				.map((line) => `${JSON.stringify(line)}\n`)
				.join(""),
		);
		const VALUES =
			"values is a list of at most 4096 values, each {length, start, whole}: a length of 8 to 32768 bytes, a start below 2^20, and 16 bytes base64url";
		const KEY_IS = "key is 32 bytes, base64url";
		expect(answers).toEqual([
			{ boundary: { machine: CODING_MACHINE_ID, reads: "released", views: [] } },
			{
				error: {
					code: "BAD_REQUEST",
					message: "A request's op is boundary, release-reads, restarted, open, close or secrets",
				},
			},
			{ error: { code: "BAD_REQUEST", message: MACHINE } },
			{ boundary: { machine: CODING_MACHINE_ID, reads: "released", views: [] } },
			{ error: { code: "BAD_REQUEST", message: "A restarted request is {op, machine}" } },
			{ error: { code: "BAD_REQUEST", message: MACHINE } },
			{ restarted: { machine: CODING_MACHINE_ID, dropped: true } },
			{ error: { code: "BAD_REQUEST", message: "A restarted request is {op, machine}" } },
			{ restarted: { machine: CODING_MACHINE_ID, dropped: false } },
			{ secrets: { machine: CODING_MACHINE_ID, values: 1 } },
			{ secrets: { machine: CODING_MACHINE_ID, values: 0 } },
			{ secrets: { machine: CODING_MACHINE_ID, values: 4096 } },
			{ error: { code: "BAD_REQUEST", message: VALUES } },
			{ error: { code: "BAD_REQUEST", message: VALUES } },
			{ error: { code: "BAD_REQUEST", message: "A secrets request is {op, machine, key, values}" } },
			{ error: { code: "BAD_REQUEST", message: KEY_IS } },
			{ error: { code: "BAD_REQUEST", message: KEY_IS } },
			{ error: { code: "BAD_REQUEST", message: KEY_IS } },
			...Array.from({ length: 7 }, () => ({ error: { code: "BAD_REQUEST", message: VALUES } })),
			{ error: { code: "BAD_REQUEST", message: MACHINE } },
		]);
		expect(asked).toEqual([
			[CODING_MACHINE_ID, []],
			[CODING_MACHINE_ID, [SESSION]],
		]);
		expect(restarts).toEqual([CODING_MACHINE_ID, CODING_MACHINE_ID]);
		expect(sets.map(([machine, set]) => [machine, set.size])).toEqual([
			[CODING_MACHINE_ID, 1],
			[CODING_MACHINE_ID, 0],
			[CODING_MACHINE_ID, 4096],
		]);
		expect(sets[0]?.[1].carries("a test-value-0001 in a name")).toBe(true);
		expect(sets[0]?.[1].carries("a test-value-0002 in a name")).toBe(false);
	});

	it("answers a machine's boundary in time while one view's save still runs: the other view's report is in it, and the slow save goes on once", async () => {
		const { core, serve, open } = await company();
		const service = serve(undefined, 200);
		const slow = await open(SESSION, AT_CODING, service);
		const quick = await open(SECOND, AT_CODING, service);
		await write(slow, "docs/slow.txt", "a large save");
		await write(quick, "docs/quick.txt", "a small save");

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const commit = core.commit.bind(core);
		const asked: string[] = [];
		core.commit = async (...args) => {
			const viewId = args[1].kind === "view" ? args[1].viewId : "";
			asked.push(viewId);
			if (viewId === SESSION) await gate;
			return commit(...args);
		};

		const started = performance.now();
		const first = await service.boundary(CODING_MACHINE_ID);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(first.reads).toBe("released");
		expect(first.views.find((view) => view.viewId === SESSION)).toEqual({
			viewId: SESSION,
			error: { code: "SAVING", message: "The view is still saving; ask again" },
		});
		expect(first.views.find((view) => view.viewId === SECOND)?.report?.paths).toEqual([
			{ path: "docs/quick.txt", outcome: "saved" },
		]);
		expect(core.entries.has("docs/quick.txt")).toBe(true);

		await write(quick, "docs/quick-2.txt", "the other session works on");
		const second = await service.boundary(CODING_MACHINE_ID);
		expect(second.views.find((view) => view.viewId === SESSION)?.error?.code).toBe("SAVING");
		expect(second.views.find((view) => view.viewId === SECOND)?.report?.paths).toEqual([
			{ path: "docs/quick-2.txt", outcome: "saved" },
		]);
		expect(asked.filter((viewId) => viewId === SESSION)).toHaveLength(1);

		release();
		const third = await service.boundary(CODING_MACHINE_ID);
		expect(third.views.find((view) => view.viewId === SESSION)?.report?.paths).toEqual([
			{ path: "docs/slow.txt", outcome: "saved" },
		]);
		expect(asked.filter((viewId) => viewId === SESSION)).toHaveLength(1);
		expect(core.entries.has("docs/slow.txt")).toBe(true);
	});

	it("coalesces concurrent machine boundaries and runs lightweight releaseReads without flushing sibling writes", async () => {
		const { core, service, open } = await company();
		const first = await open(SESSION);
		const second = await open(SECOND);
		await first.read(PLAN);
		await write(second, "docs/pending-only.txt", "still-pending");

		let releaseGateResolve!: () => void;
		const releaseGate = new Promise<void>((resolve) => {
			releaseGateResolve = resolve;
		});
		const origRelease = core.releaseReads.bind(core);
		let releaseCalls = 0;
		core.releaseReads = async (...args) => {
			releaseCalls += 1;
			await releaseGate;
			return origRelease(...args);
		};

		const [rr1, rr2] = await Promise.all([
			service.releaseReads(CODING_MACHINE_ID),
			(async () => {
				await wait(5);
				const p = service.releaseReads(CODING_MACHINE_ID);
				releaseGateResolve();
				return p;
			})(),
		]);
		expect(rr1).toEqual({ machine: CODING_MACHINE_ID, reads: "released" });
		expect(rr2).toEqual({ machine: CODING_MACHINE_ID, reads: "released" });
		expect(releaseCalls).toBe(1);
		expect(core.entries.has("docs/pending-only.txt")).toBe(false);

		core.releaseReads = origRelease;
		let commitGateResolve!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			commitGateResolve = resolve;
		});
		const origCommit = core.commit.bind(core);
		let commitCalls = 0;
		core.commit = async (...args) => {
			commitCalls += 1;
			await commitGate;
			return origCommit(...args);
		};
		const b1 = service.boundary(CODING_MACHINE_ID);
		await wait(5);
		const b2 = service.boundary(CODING_MACHINE_ID);
		commitGateResolve();
		const [res1, res2] = await Promise.all([b1, b2]);
		expect(res1.reads).toBe("released");
		expect(res2.reads).toBe("released");
		expect(commitCalls).toBe(1);
		expect(core.entries.has("docs/pending-only.txt")).toBe(true);
	});

	it("invalidates boundary coalescing on live deletions, handle close/discard, secrets updates, restarts, and closeWindow", async () => {
		const { core, service, open } = await company();
		const first = await open(SESSION);
		const second = await open(SECOND);

		await write(first, "docs/initial.txt", "v1");
		let commitGateResolve!: () => void;
		let commitEntered!: () => void;
		const commitStarted = new Promise<void>((resolve) => {
			commitEntered = resolve;
		});
		const commitGate = new Promise<void>((resolve) => {
			commitGateResolve = resolve;
		});
		const origCommit = core.commit.bind(core);
		let commitCalls = 0;
		core.commit = async (...args) => {
			commitCalls += 1;
			if (commitCalls === 1) {
				commitEntered();
				await commitGate;
			}
			return origCommit(...args);
		};
		const b1 = service.boundary(CODING_MACHINE_ID);
		await commitStarted;
		const deletePending = second.unlink("docs/notes.md", undefined);
		await wait(10);
		const b2 = service.boundary(CODING_MACHINE_ID);
		commitGateResolve();
		await Promise.all([b1, deletePending, b2]);
		expect(commitCalls).toBe(2);
		expect(core.entries.has("docs/notes.md")).toBe(false);

		core.commit = origCommit;
		const openDraft = await first.open({
			path: "docs/plan.md",
			create: false,
			exclusive: false,
			truncate: false,
		});
		let releaseEntered!: () => void;
		let releaseGateResolve!: () => void;
		const releaseStarted = new Promise<void>((resolve) => {
			releaseEntered = resolve;
		});
		const releaseGate = new Promise<void>((resolve) => {
			releaseGateResolve = resolve;
		});
		const origRelease = core.releaseReads.bind(core);
		let releaseCalls = 0;
		core.releaseReads = async (...args) => {
			releaseCalls += 1;
			if (releaseCalls === 1) {
				releaseEntered();
				await releaseGate;
			}
			return origRelease(...args);
		};
		await second.read(PLAN);
		const bOpen = service.boundary(CODING_MACHINE_ID);
		await releaseStarted;
		await first.discard(openDraft.handle);
		const bAfterDiscard = service.boundary(CODING_MACHINE_ID);
		releaseGateResolve();
		const [rOpen, rAfterDiscard] = await Promise.all([bOpen, bAfterDiscard]);
		expect(rOpen.views.find((v) => v.viewId === SESSION)?.report?.paths).toEqual([
			expect.objectContaining({ path: "docs/plan.md", outcome: "waiting" }),
		]);
		expect(rAfterDiscard.views.find((v) => v.viewId === SESSION)?.report?.paths).toEqual([]);
		core.releaseReads = origRelease;

		let firstBlocked!: () => void;
		let unblockFirst!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			firstBlocked = resolve;
		});
		const firstGate = new Promise<void>((resolve) => {
			unblockFirst = resolve;
		});
		let restartCommitCalls = 0;
		core.commit = async (...args) => {
			restartCommitCalls += 1;
			if (restartCommitCalls === 1) {
				firstBlocked();
				await firstGate;
			}
			return origCommit(...args);
		};
		await write(first, "docs/r1.txt", "1");
		const flight1 = service.boundary(CODING_MACHINE_ID);
		await firstStarted;
		await write(second, "docs/r2.txt", "2");
		const queued = service.boundary(CODING_MACHINE_ID);
		service.restarted(CODING_MACHINE_ID);
		const postRestart = service.boundary(CODING_MACHINE_ID);
		unblockFirst();
		await Promise.all([flight1, queued, postRestart]);
		expect(core.entries.has("docs/r1.txt")).toBe(true);
		expect(core.entries.has("docs/r2.txt")).toBe(true);
		core.commit = origCommit;

		let cwCalls = 0;
		let cwEntered!: () => void;
		let cwRelease!: () => void;
		const cwStarted = new Promise<void>((resolve) => {
			cwEntered = resolve;
		});
		const cwGate = new Promise<void>((resolve) => {
			cwRelease = resolve;
		});
		core.commit = async (...args) => {
			cwCalls += 1;
			if (cwCalls === 1) {
				cwEntered();
				await cwGate;
			}
			return origCommit(...args);
		};
		await write(first, "docs/cw.txt", "cw");
		const bWindow = service.boundary(CODING_MACHINE_ID);
		await cwStarted;
		const cwBoundary = service.closeWindow(CODING_MACHINE_ID, "00000000-0000-4000-8000-0000000000aa");
		cwRelease();
		const [resB, resCw] = await Promise.all([bWindow, cwBoundary]);
		expect(resB.reads).toBe("released");
		expect(resCw.reads).toBe("released");
		expect(cwCalls).toBe(1);
		core.commit = origCommit;
	});

	it("invalidates boundary coalescing when secrets arrive during an unchecked in-flight boundary", async () => {
		const root = await mkdtemp(join(tmpdir(), "qorpera-folder-coding-sec-"));
		const core = new FakeCore();
		core.seed([folder("docs"), await storeFile(root, "docs/plan.md", "the plan", 1)]);
		core.openView(SESSION, PASSES[SESSION]!, { kind: "coding_session", codingMachineId: CODING_MACHINE_ID });
		const objects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
		const service = new FolderService({
			core,
			objects,
			grants: codingGrants(),
			staging: new FolderStaging(core, new FakeUploads(root, core), objects),
			log: () => undefined,
		});
		const handle = await service.open(
			{ protocol: 3, environmentId: ENV, viewId: SESSION, pass: PASSES[SESSION]!, role: "io" },
			AT_CODING,
		);
		cleanups.push(async () => {
			handle.release();
			service.stop();
			await rm(root, { recursive: true, force: true });
		});

		await write(handle, "docs/waiting-secrets.txt", "ready");
		await handle.read(PLAN);
		let releaseEntered!: () => void;
		let releaseUnblock!: () => void;
		const releaseStarted = new Promise<void>((resolve) => {
			releaseEntered = resolve;
		});
		const releaseGate = new Promise<void>((resolve) => {
			releaseUnblock = resolve;
		});
		const origRelease = core.releaseReads.bind(core);
		let calls = 0;
		core.releaseReads = async (...args) => {
			calls += 1;
			if (calls === 1) {
				releaseEntered();
				await releaseGate;
			}
			return origRelease(...args);
		};
		const b1 = service.boundary(CODING_MACHINE_ID);
		await releaseStarted;
		service.secrets(CODING_MACHINE_ID, noSecrets());
		const b2 = service.boundary(CODING_MACHINE_ID);
		releaseUnblock();
		const [r1, r2] = await Promise.all([b1, b2]);
		expect(r1.views[0]?.report?.paths).toEqual([
			expect.objectContaining({ path: "docs/waiting-secrets.txt", outcome: "not_applied" }),
		]);
		expect(r2.views[0]?.report?.paths).toEqual([
			expect.objectContaining({ path: "docs/waiting-secrets.txt", outcome: "saved" }),
		]);
		expect(core.entries.has("docs/waiting-secrets.txt")).toBe(true);
	});

	it("bounds control server close grace and rejects oversized multi-byte UTF-8 lines", async () => {
		const dir = await realpath(await mkdtemp("/tmp/qfc-bound-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const path = join(dir, "control.sock");
		const uid = process.getuid?.() ?? 0;
		const target = {
			boundary: async (machine: string): Promise<MachineBoundary> => ({ machine, reads: "released", views: [] }),
			restarted: () => false,
			openWindow: () => undefined,
			closeWindow: async (machine: string): Promise<MachineBoundary> => ({ machine, reads: "released", views: [] }),
			secrets: () => 0,
		};
		const server = createControlServer({
			target,
			path,
			executorUid: uid,
			closeGraceMs: 40,
			drainMs: 100,
			log: () => undefined,
		});
		await new Promise<void>((resolve) => server.listen(path, resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		await chmod(path, 0o600);

		const stalled = connect(path);
		let reply = "";
		const closedAt = new Promise<number>((resolve) => {
			stalled.on("data", (chunk: Buffer) => {
				reply += chunk.toString("utf8");
			});
			stalled.on("close", () => resolve(performance.now()));
			stalled.on("error", () => undefined);
		});
		const started = performance.now();
		const bigUtf8 = `${"€".repeat(120 * 1024)}\n`;
		expect(bigUtf8.length).toBeLessThan(320 * 1024);
		expect(Buffer.byteLength(bigUtf8, "utf8")).toBeGreaterThan(320 * 1024);
		stalled.write(bigUtf8);
		const elapsed = (await closedAt) - started;
		expect(elapsed).toBeLessThan(1_000);
		expect(JSON.parse(reply.trim())).toEqual({
			error: { code: "BAD_REQUEST", message: "The request is too long" },
		});

		const halfOpen = connect(path);
		halfOpen.resume();
		const halfOpenClosed = new Promise<number>((resolve) => {
			halfOpen.on("close", () => resolve(performance.now()));
			halfOpen.on("error", () => undefined);
		});
		const badStart = performance.now();
		halfOpen.write(`{"op":"unknown"}\n`);
		halfOpen.end();
		expect((await halfOpenClosed) - badStart).toBeLessThan(1_000);
	});
});
