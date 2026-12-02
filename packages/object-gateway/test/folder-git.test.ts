import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectStatementTimeout } from "../src/dependency.ts";
import { CoreAnswerError, type CoreReceipt, SupabaseFolderCore } from "../src/folder-service/core.ts";
import {
	type GitUnit,
	gitBatches,
	gitFolders,
	gitLockTarget,
	gitPlace,
	gitPlatformObjectIndex,
	gitPublishedObject,
	gitReflog,
	gitRefused,
	gitShared,
	gitUnpublished,
} from "../src/folder-service/git.ts";
import type { Transport } from "../src/folder-service/https-request.ts";
import { NasObjects } from "../src/folder-service/objects.ts";
import { type BridgeInfo, type Hello, ProtocolError, type ReadLogEntry } from "../src/folder-service/protocol.ts";
import type { SecretSet } from "../src/folder-service/secret-scan.ts";
import { FolderService, type ViewHandle } from "../src/folder-service/service.ts";
import { FolderStaging } from "../src/folder-service/staging.ts";
import {
	ALLOCATION,
	CODING,
	CODING_MACHINE_ID,
	codeHostGrants,
	codingGrants,
	companyGrants,
	ENV,
	FakeCore,
	FakeUploads,
	folder,
	hashOf,
	looseObject,
	noSecrets,
	OFFICE,
	PASS,
	PLACEMENT,
	secretsOf,
	storeFile,
	TEST_MACHINE,
	testGrants,
	v,
} from "./folder-service-fixtures.ts";

const R = "code/acme/app/repo.git";

describe("git paths", () => {
	it("places a path in a code area", () => {
		expect(gitPlace("code/acme/app")).toEqual({ kind: "other" });
		expect(gitPlace("notes/repo.git/HEAD")).toEqual({ kind: "other" });
		expect(gitPlace(R)).toEqual({ kind: "git", area: "code/acme/app", rest: "" });
		expect(gitPlace(`${R}/refs/heads/main`)).toEqual({ kind: "git", area: "code/acme/app", rest: "refs/heads/main" });
		expect(gitPlace("code/acme/app/worktrees")).toEqual({ kind: "other" });
		expect(gitPlace("code/acme/app/worktrees/w1")).toEqual({
			kind: "worktree",
			area: "code/acme/app",
			worker: "w1",
			rest: "",
		});
		expect(gitPlace("code/acme/app/worktrees/w1/src/a.ts")).toMatchObject({ worker: "w1", rest: "src/a.ts" });
	});

	it("takes leases on refs, packed-refs and shallow only", () => {
		expect(gitLockTarget(`${R}/refs/heads/main.lock`)).toBe(`${R}/refs/heads/main`);
		expect(gitLockTarget(`${R}/HEAD.lock`)).toBeNull();
		expect(gitLockTarget(`${R}/packed-refs.lock`)).toBe(`${R}/packed-refs`);
		expect(gitLockTarget(`${R}/shallow.lock`)).toBe(`${R}/shallow`);
		expect(gitLockTarget(`${R}/config.lock`)).toBeNull();
		expect(gitLockTarget(`${R}/worktrees/w1/index.lock`)).toBeNull();
		expect(gitLockTarget(`${R}/refs/heads/main`)).toBeNull();
		expect(gitLockTarget("code/acme/app/worktrees/w1/refs/heads/main.lock")).toBeNull();
		expect(gitReflog(`${R}/refs/heads/main`)).toBe(`${R}/logs/refs/heads/main`);
	});

	it("shares everything in the git directory but objects, workers' files and the session's own", () => {
		for (const rest of ["HEAD", "refs/heads/main", "packed-refs", "logs/HEAD", "FETCH_HEAD"])
			expect(gitShared(rest), rest).toBe(true);
		for (const rest of [
			"",
			"objects/ab/cd",
			"worktrees",
			"worktrees/w1/HEAD",
			"config",
			"hooks/pre-commit",
			"info/exclude",
		])
			expect(gitShared(rest), rest).toBe(false);
	});

	it("shares in the code host's view only what a lease guards: refs, packed-refs, shallow and ref logs", () => {
		for (const rest of [
			"refs",
			"refs/heads/main",
			"refs/heads/main.lock",
			"packed-refs",
			"packed-refs.lock",
			"shallow",
			"shallow.lock",
			"logs/refs",
			"logs/refs/heads/main",
		])
			expect(gitShared(rest, true), rest).toBe(true);
		for (const rest of ["HEAD", "HEAD.lock", "tXXXXXX", "description", "logs", "logs/HEAD", "FETCH_HEAD", "config"])
			expect(gitShared(rest, true), rest).toBe(false);
	});

	it("refuses the session's own files and alternates, and in the code host's view only alternates", () => {
		for (const rest of [
			"config",
			"config.lock",
			"hooks/pre-commit",
			"info/exclude",
			"worktrees/w1/config.worktree",
			"objects/info/alternates",
			"objects/info/http-alternates.lock",
		])
			expect(gitRefused(`${R}/${rest}`), rest).toBe(true);
		for (const rest of ["HEAD", "objects/info/packs", "worktrees/w1/index", "worktrees/w1/HEAD"])
			expect(gitRefused(`${R}/${rest}`), rest).toBe(false);
		expect(gitRefused("code/acme/app/worktrees/w1/hooks/x")).toBe(false);
		for (const rest of ["config", "config.lock", "hooks/pre-commit", "info/exclude", "worktrees/w1/config.worktree"])
			expect(gitRefused(`${R}/${rest}`, true), rest).toBe(false);
		expect(gitRefused(`${R}/objects/info/alternates`, true)).toBe(true);
	});

	it("never publishes what git has not finished, and keeps object indexes platform-only", () => {
		const sha1 = "0123456789abcdef0123456789abcdef01234567";
		const sha256 = `${sha1}${"89abcdef".repeat(3)}`;
		for (const rest of [
			"refs/heads/main.lock",
			"worktrees/w1/index.lock",
			"objects/ab/tmp_obj_Xy12",
			"objects/pack/tmp_pack_Ab12",
			"objects/pack/tmp_idx_Ab12",
			"objects/incoming-Q1/pack/pack-1.pack",
			"objects/pack/pack-1.keep",
			"objects/info/packs",
			"objects/info/packs_Ab12Cd",
			"objects/info/commit-graph",
			"objects/info/commit-graph.lock",
			"objects/info/commit-graphs",
			"objects/info/commit-graphs/commit-graph-chain",
			"objects/info/commit-graphs/commit-graph-chain.lock",
			"objects/info/commit-graphs/tmp_graph_Ab12",
			`objects/info/commit-graphs/graph-${sha1}.graph`,
			"objects/pack/multi-pack-index",
			"objects/pack/multi-pack-index.lock",
			"objects/pack/tmp_midx_Ab12",
			`objects/pack/multi-pack-index-${sha1}.bitmap`,
			"objects/pack/multi-pack-index.d/multi-pack-index-0123.midx",
		])
			expect(gitUnpublished(`${R}/${rest}`), rest).toBe(true);
		for (const rest of [
			"objects/ab/cdef",
			"objects/pack/pack-1.pack",
			"objects/info",
			"objects/info/alternates",
			"objects/pack",
			"refs/heads/main",
			"worktrees/w1/index",
			"info/packs",
		])
			expect(gitUnpublished(`${R}/${rest}`), rest).toBe(false);
		for (const rest of [
			"objects/info/commit-graph",
			"objects/info/commit-graphs",
			"objects/info/commit-graphs/commit-graph-chain",
			`objects/info/commit-graphs/graph-${sha1}.graph`,
			`objects/info/commit-graphs/graph-${sha256}.graph`,
			"objects/pack/multi-pack-index",
			`objects/pack/multi-pack-index-${sha1}.bitmap`,
			`objects/pack/multi-pack-index-${sha256}.bitmap`,
		])
			expect(gitUnpublished(`${R}/${rest}`, true), `codeHost:${rest}`).toBe(false);
		for (const rest of [
			"objects/info/packs",
			"objects/info/packs_Ab12Cd",
			"objects/info/commit-graph.lock",
			"objects/info/commit-graphs/commit-graph-chain.lock",
			"objects/info/commit-graphs/tmp_graph_Ab12",
			"objects/info/commit-graphs/graph-0123.graph",
			`objects/info/commit-graphs/graph-${sha1.toUpperCase()}.graph`,
			`objects/info/commit-graphs/graph-${sha1}a.graph`,
			"objects/info/commit-graphs/evil.txt",
			"objects/pack/multi-pack-index.lock",
			"objects/pack/tmp_midx_Ab12",
			"objects/pack/multi-pack-index-0123.bitmap",
			`objects/pack/multi-pack-index-${sha1}.pack`,
			`objects/pack/multi-pack-index.d/multi-pack-index-${sha1}.midx`,
		])
			expect(gitUnpublished(`${R}/${rest}`, true), `codeHost:${rest}`).toBe(true);
		for (const rest of [
			"objects/info/commit-graph",
			"objects/info/commit-graphs/commit-graph-chain",
			`objects/info/commit-graphs/graph-${sha1}.graph`,
			`objects/info/commit-graphs/graph-${sha256}.graph`,
			"objects/pack/multi-pack-index",
			`objects/pack/multi-pack-index-${sha1}.bitmap`,
			`objects/pack/multi-pack-index-${sha256}.bitmap`,
		])
			expect(gitPlatformObjectIndex(`${R}/${rest}`), rest).toBe(true);
		for (const rest of [
			"objects/info/commit-graphs",
			"objects/info/commit-graphs/graph-0123.graph",
			"objects/info/commit-graphs/evil.txt",
			"objects/info/packs",
			"objects/pack/multi-pack-index-0123.bitmap",
			`objects/pack/multi-pack-index-${sha1}.pack`,
			`objects/pack/multi-pack-index.d/multi-pack-index-${sha1}.midx`,
		])
			expect(gitPlatformObjectIndex(`${R}/${rest}`), rest).toBe(false);
		expect(gitUnpublished("code/acme/app/worktrees/w1/objects/info/packs")).toBe(false);
		expect(gitUnpublished("code/acme/app/worktrees/w1/yarn.lock")).toBe(false);

		const ownWorker = "11111111-2222-4333-8444-555555555551";
		const otherWorker = "11111111-2222-4333-8444-555555555552";
		expect(gitUnpublished(`${R}/worktrees/main/index`, false)).toBe(true);
		expect(gitUnpublished(`${R}/worktrees/main/index`, false, ownWorker)).toBe(true);
		expect(gitUnpublished(`${R}/worktrees/main/index`, false, null)).toBe(true);
		expect(gitUnpublished(`${R}/worktrees/main/index`, true, null)).toBe(false);
		expect(gitUnpublished(`${R}/worktrees/${otherWorker}/index`, false, ownWorker)).toBe(true);
		expect(gitUnpublished(`${R}/worktrees/${ownWorker}/index`, false, ownWorker)).toBe(false);
		expect(gitUnpublished(`${R}/worktrees/${ownWorker.toUpperCase()}/index`, false, ownWorker)).toBe(false);
		expect(gitUnpublished(`${R}/worktrees/${ownWorker}/index`, false, null)).toBe(true);
		expect(gitUnpublished(`${R}/worktrees/${otherWorker}/index`, true, ownWorker)).toBe(false);
	});

	it("carries only git's objects in a lock's publish, as the core takes them", () => {
		const sha1 = "0123456789abcdef0123456789abcdef01234567";
		const sha256 = `${sha1}${"89abcdef".repeat(3)}`;
		for (const rest of [
			`objects/${sha1.slice(0, 2)}/${sha1.slice(2)}`,
			`objects/${sha256.slice(0, 2)}/${sha256.slice(2)}`,
			...["pack", "idx", "rev", "bitmap", "mtimes", "promisor"].map((kind) => `objects/pack/pack-${sha1}.${kind}`),
			`objects/pack/pack-${sha256}.pack`,
		])
			expect(gitPublishedObject(`${R}/${rest}`), rest).toBe(true);
		for (const rest of [
			"objects/ab/cdef",
			"objects/info/packs",
			"objects/info/commit-graph",
			"objects/info/commit-graphs/commit-graph-chain",
			`objects/info/commit-graphs/graph-${sha1}.graph`,
			"objects/pack/multi-pack-index",
			`objects/pack/multi-pack-index-${sha1}.bitmap`,
			`objects/pack/pack-${sha1}.keep`,
			`objects/pack/tmp_pack_${sha1}`,
			`objects/incoming-Q1/pack/pack-${sha1}.pack`,
			"refs/heads/main",
		])
			expect(gitPublishedObject(`${R}/${rest}`), rest).toBe(false);
		expect(gitPublishedObject(`code/acme/app/worktrees/w1/objects/pack/pack-${sha1}.pack`)).toBe(false);
	});

	it("splits git's units into change sets the core takes, the folders made for them counted", () => {
		const object = (i: number) => ({
			path: `${R}/objects/${(i % 200).toString(16).padStart(2, "0")}/${i.toString(16).padStart(38, "0")}`,
		});
		expect(gitFolders(object(171).path)).toEqual([`${R}/objects`, `${R}/objects/ab`]);
		expect(gitFolders(MAIN_LOG)).toEqual([`${R}/logs`, `${R}/logs/refs`, `${R}/logs/refs/heads`]);
		expect(gitFolders(`${R}/packed-refs`)).toEqual([]);
		const [ab, ab2, cd] = [object(171), object(371), object(205)];
		const ref = { path: MAIN };
		expect(gitBatches([ab, ab2, cd, ref], 5)).toEqual([[ab, ab2], [cd], [ref]]);
		// 800 objects in 200 folders: the first 799 with `objects` and its 200 folders make 1000.
		const units = Array.from({ length: 800 }, (_, i) => object(i));
		const batches = gitBatches(units);
		expect(batches.map((batch) => batch.length)).toEqual([799, 1]);
		expect(batches.flat()).toEqual(units);
		expect(gitBatches([])).toEqual([]);
	});
});

describe("the core's git leases", () => {
	const actor = { kind: "view", viewId: "git-view", pass: PASS } as const;
	const MAIN = `${R}/refs/heads/main`;

	function coreAnswering(answer: unknown) {
		const asked: { path: string; body: unknown }[] = [];
		const transport: Transport = async (url, request) => {
			asked.push({ path: url.pathname, body: JSON.parse(request.body ?? "null") });
			return { status: 200, body: Buffer.from(JSON.stringify(answer)) };
		};
		return {
			asked,
			core: new SupabaseFolderCore({ projectUrl: "https://cloud.test", secretKey: "sb_secret_fixture", transport }),
		};
	}

	it("takes a lease and reads each of its answers", async () => {
		const held = {
			schema: "qorpera.folder-git-lease/v1",
			state: "held",
			leaseId: v(5),
			path: MAIN,
			versions: { file: v(1), reflog: null, packedRefs: v(2) },
		};
		const { asked, core } = coreAnswering(held);
		expect(await core.gitLeaseTake(ENV, actor, MAIN)).toEqual({
			state: "held",
			leaseId: v(5),
			path: MAIN,
			versions: { file: v(1), reflog: null, packedRefs: v(2) },
		});
		expect(asked).toEqual([
			{
				path: "/rest/v1/rpc/qorpera_folder_git_lease_take",
				body: { p_environment_id: ENV, p_actor: { kind: "view", viewId: "git-view", pass: PASS }, p_path: MAIN },
			},
		]);
		const take = (answer: unknown) => coreAnswering(answer).core.gitLeaseTake(ENV, actor, MAIN);
		const busy = { schema: "qorpera.folder-git-lease/v1", state: "busy", leaseUntil: "2026-10-15T10:00:00Z" };
		expect(await take(busy)).toEqual({ state: "busy", leaseUntil: "2026-10-15T10:00:00Z", reason: null });
		expect(await take({ ...busy, reason: "maintenance" })).toMatchObject({ reason: "maintenance" });
		expect(await take({ schema: "qorpera.folder-git-lease/v1", state: "refused", reason: "git_stash" })).toEqual({
			state: "refused",
			reason: "git_stash",
		});
		for (const bad of [
			{ ...held, schema: "qorpera.folder-git-lease/v2" },
			{ ...held, path: `${R}/HEAD` },
			{ ...held, versions: { file: "1", reflog: null, packedRefs: null } },
			{ ...busy, leaseUntil: 7 },
			{ ...held, state: "taken" },
		])
			await expect(take(bad)).rejects.toBeInstanceOf(CoreAnswerError);
	});

	it("publishes whole, releases and drops", async () => {
		const units: GitUnit[] = [{ op: "delete", path: MAIN, expectedVersion: v(1) }];
		const answer = {
			schema: "qorpera.folder-commit/v1",
			commitId: v(9),
			seq: 4,
			units: [{ unit: 1, outcome: "saved", version: null }],
			published: true,
		};
		const { asked, core } = coreAnswering(answer);
		expect(await core.gitPublish(ENV, actor, v(5), "key-1", units)).toMatchObject({ seq: 4, published: true });
		expect(await core.gitLeaseRelease(ENV, actor, v(5), units)).toMatchObject({ published: true });
		expect(await core.gitLeaseRelease(ENV, actor, v(5), null)).toBeNull();
		expect(asked.map((a) => a.path)).toEqual([
			"/rest/v1/rpc/qorpera_folder_git_publish",
			"/rest/v1/rpc/qorpera_folder_git_lease_release",
			"/rest/v1/rpc/qorpera_folder_git_lease_release",
		]);
		expect(asked[0]?.body).toMatchObject({ p_lease_id: v(5), p_operation_key: "key-1", p_units: units });
		expect(asked[2]?.body).toMatchObject({ p_lease_id: v(5), p_units: null });
		const { published: _, ...unmarked } = answer;
		await expect(coreAnswering(unmarked).core.gitPublish(ENV, actor, v(5), "k", units)).rejects.toBeInstanceOf(
			CoreAnswerError,
		);
		expect(await coreAnswering([MAIN]).core.gitLeasesDrop(ENV, actor)).toEqual([MAIN]);
		await expect(coreAnswering([7]).core.gitLeasesDrop(ENV, actor)).rejects.toBeInstanceOf(CoreAnswerError);
	});
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const AT_OFFICE: BridgeInfo = { cid: 90, lookup: "found", machine: OFFICE };
const AT_CODING: BridgeInfo = { cid: 95, lookup: "found", machine: CODING };
const SESSIONS = {
	first: { viewId: "5e6f7081-92a3-4b4c-8d5e-6f708192a3b4", pass: "cmdpass_0123456789-abcdefghijklmnopqrstuvwx" },
	second: { viewId: "6f708192-a3b4-4c5d-8e6f-708192a3b4c5", pass: "cmdpass_1123456789-abcdefghijklmnopqrstuvwx" },
} as const;
const CODE_HOST = {
	viewId: "708192a3-b4c5-4d6e-8f70-8192a3b4c5d6",
	pass: "cmdpass_2123456789-abcdefghijklmnopqrstuvwx",
};
const MAIN = `${R}/refs/heads/main`;
const MAIN_LOG = `${R}/logs/refs/heads/main`;
const TOPIC = `${R}/refs/heads/topic`;
const TOPIC_LOG = `${R}/logs/refs/heads/topic`;
const OBJECT = `${R}/objects/ab/${"cdef01".padEnd(38, "0")}`;
/** A second loose object, in a folder of its own. */
const NAME_CD = "ef0123".padEnd(38, "0");
const OBJECT_CD = `${R}/objects/cd/${NAME_CD}`;
const LOG = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
const receipt = (n: number): CoreReceipt => ({
	resourceId: v(60),
	resourceRevision: n,
	grantId: v(61),
	grantRevision: 1,
});
/** A read of `main` the machine logged, as its read log hands it over. */
const readOfMain = (seq: number): ReadLogEntry => ({ seq, path: MAIN, version: v(101), authority: receipt(1) });

/** A code area's git directory with two branches, two shell commands' views on it (two sessions, as the core opens
 * them), and the node's service. `coding`: the two are coding sessions' views on one coding machine (F3 5c), whose
 * executor sent `secrets` as its secret values (5j-5), or none yet. */
async function repo(grants = companyGrants(), coding = false, secrets: SecretSet | null = noSecrets()) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-folder-git-"));
	const core = new FakeCore();
	const folders = ["code", "code/acme", "code/acme/app", R, `${R}/objects`, `${R}/objects/ab`, `${R}/refs`];
	const more = [`${R}/refs/heads`, `${R}/logs`, `${R}/logs/refs`, `${R}/logs/refs/heads`];
	core.seed([
		...[...folders, ...more].map((path) => folder(path)),
		await storeFile(root, MAIN, "1111\n", 101),
		await storeFile(root, MAIN_LOG, "0000 1111\n", 102),
		await storeFile(root, TOPIC, "2222\n", 103),
		await storeFile(root, TOPIC_LOG, "0000 2222\n", 104),
	]);
	for (const { viewId, pass } of Object.values(SESSIONS))
		core.openView(
			viewId,
			pass,
			coding
				? { kind: "coding_session", codingMachineId: CODING_MACHINE_ID }
				: { kind: "computer_shell_command", machineId: ALLOCATION },
		);
	const objects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
	const service = new FolderService({
		core,
		objects,
		grants,
		staging: new FolderStaging(core, new FakeUploads(root, core), objects),
		log: () => undefined,
	});
	if (coding && secrets) service.secrets(CODING_MACHINE_ID, secrets);
	const handles: ViewHandle[] = [];
	cleanups.push(async () => {
		for (const h of handles) h.release();
		service.stop();
		await rm(root, { recursive: true, force: true });
	});
	const openAs = async (view: { viewId: string; pass: string }) => {
		const hello: Hello = { protocol: coding ? 3 : 2, environmentId: ENV, ...view, role: "io" };
		const handle = await service.open(hello, coding ? AT_CODING : AT_OFFICE);
		handles.push(handle);
		return handle;
	};
	const open = (session: keyof typeof SESSIONS) => openAs(SESSIONS[session]);
	return { core, service, open, openAs };
}

/** A small file, written as the folder program writes it: opened (exclusively, as git takes a lock), its one chunk,
 * closed. */
async function write(view: ViewHandle, path: string, text: string | Buffer, exclusive = false): Promise<void> {
	const { handle } = await view.open({ path, create: true, exclusive, truncate: true });
	const data = typeof text === "string" ? Buffer.from(text) : text;
	if (data.byteLength > 0)
		await view.chunk({ handle, index: 0, sha256: hashOf(data), bytes: data.byteLength, offset: 0, data });
	await view.close(handle, data.byteLength);
}

async function refused(promise: Promise<unknown>, code: string): Promise<void> {
	await expect(promise).rejects.toBeInstanceOf(ProtocolError);
	await expect(promise).rejects.toMatchObject({ code });
}

const names = async (view: ViewHandle, path: string) => (await view.list(path, undefined)).entries.map((e) => e.name);

describe("the lock protocol in the folder service", () => {
	it("takes the lease on a lock's create and publishes the ref, its log and new objects at its rename", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, OBJECT, "blob");
		// Not an object but git's own index of them: no publish carries it (nor a boundary: it stays in this view).
		await view.mkdir(`${R}/objects/info`);
		await write(view, `${R}/objects/info/packs`, "P pack-1.pack\n");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		expect(core.gitPublishes).toEqual([
			{
				leaseId: expect.any(String),
				units: [
					{ op: "write", path: OBJECT, file: expect.objectContaining({ fileSha256: hashOf("blob") }) },
					{
						op: "write",
						path: MAIN,
						file: expect.objectContaining({ fileSha256: hashOf("3333\n") }),
						expectedVersion: v(101),
					},
					{
						op: "write",
						path: MAIN_LOG,
						file: expect.objectContaining({ fileSha256: hashOf("0000 1111\n1111 3333\n") }),
						expectedVersion: v(102),
					},
				],
				published: true,
			},
		]);
		expect(core.gitLeases.size).toBe(0);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("3333\n"));
		expect(await names(view, `${R}/refs/heads`)).toEqual(["main", "topic"]);
		const listed = (await view.list(`${R}/refs/heads`, undefined)).entries.find((e) => e.name === "main");
		expect(listed?.version).toBe(core.entries.get(MAIN)?.version);
		const other = await open("second");
		expect((await other.list(`${R}/refs/heads`, undefined)).entries.find((e) => e.name === "main")?.version).toBe(
			core.entries.get(MAIN)?.version,
		);
		expect(core.entries.has(`${MAIN}.lock`)).toBe(false);
		expect(core.entries.has(`${R}/objects/info/packs`)).toBe(false);
	});

	it("saves a publish's objects first, in change sets of at most 200 units, when it would take more than one", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		for (let n = 0; n < 256; n++) {
			const folder = n.toString(16).padStart(2, "0");
			if (folder !== "ab") await view.mkdir(`${R}/objects/${folder}`);
		}
		const objects: string[] = [];
		for (let i = 0; i < 740; i++) {
			const path = `${R}/objects/${(i % 256).toString(16).padStart(2, "0")}/${i.toString(16).padStart(38, "0")}`;
			await write(view, path, `object ${i}`);
			objects.push(path);
		}
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		const before = core.commits.length;
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		const saves = core.commits.slice(before);
		expect(saves.length).toBeGreaterThan(1);
		for (const save of saves) expect(save.units.length).toBeLessThanOrEqual(200);
		expect(saves.flatMap((save) => save.units.flatMap((u) => (u.op === "write" ? [u.path] : []))).sort()).toEqual(
			[...objects].sort(),
		);
		expect(core.gitPublishes).toEqual([
			{
				leaseId: expect.any(String),
				units: [expect.objectContaining({ path: MAIN }), expect.objectContaining({ path: MAIN_LOG })],
				published: true,
			},
		]);
		for (const path of objects) expect(core.entries.get(path)?.kind).toBe("file");
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("3333\n"));
		expect(core.gitLeases.size).toBe(0);
	}, 60_000);

	it("fails a publish whose object change set the database cancels for its time, keeps the lock, and publishes at the next rename in smaller ones", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		const objects: string[] = [];
		for (let i = 0; i < 300; i++) {
			const path = `${R}/objects/ab/${i.toString(16).padStart(38, "0")}`;
			await write(view, path, `object ${i}`);
			objects.push(path);
		}
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		const commit = core.commit.bind(core);
		const asked: number[] = [];
		core.commit = async (...args) => {
			asked.push(args[3].length);
			if (args[3].length > 60) throw new ObjectStatementTimeout();
			return commit(...args);
		};
		const before = core.commits.length;

		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "UNAVAILABLE");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toBeGreaterThan(60);
		expect(core.commits).toHaveLength(before);
		expect(core.gitPublishes).toEqual([]);
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);

		const quarter = Math.floor((asked[0] as number) / 4);
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		const saves = core.commits.slice(before);
		expect(saves.length).toBeGreaterThan(1);
		for (const save of saves) expect(save.units.length).toBeLessThanOrEqual(quarter);
		expect(saves.flatMap((save) => save.units.flatMap((u) => (u.op === "write" ? [u.path] : []))).sort()).toEqual(
			[...objects].sort(),
		);
		expect(core.gitPublishes).toEqual([
			{
				leaseId: expect.any(String),
				units: [expect.objectContaining({ path: MAIN }), expect.objectContaining({ path: MAIN_LOG })],
				published: true,
			},
		]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("3333\n"));
		expect(core.gitLeases.size).toBe(0);
	}, 60_000);

	it("asks a git publish the database cancels for its time once, not three times, and publishes at the next rename", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, OBJECT, "blob");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		const gitPublish = core.gitPublish.bind(core);
		let asked = 0;
		core.gitPublish = async (...args) => {
			asked++;
			if (asked === 1) throw new ObjectStatementTimeout();
			return gitPublish(...args);
		};

		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "UNAVAILABLE");
		expect(asked).toBe(1);
		expect(core.gitPublishes).toEqual([]);
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);

		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		expect(asked).toBe(2);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("3333\n"));
		expect(core.entries.get(OBJECT)?.fileSha256).toBe(hashOf("blob"));
		expect(core.gitLeases.size).toBe(0);
	});

	it("refuses a lock another session holds, a shared file written without its lock, and session-local files", async () => {
		const { core, open } = await repo();
		const first = await open("first");
		const second = await open("second");
		await write(first, `${MAIN}.lock`, "3333\n", true);
		await refused(write(second, `${MAIN}.lock`, "4444\n", true), "EXISTS");
		await refused(write(second, MAIN, "4444\n"), "NOT_PERMITTED");
		await refused(write(second, `${R}/packed-refs`, "4444 refs/heads/main\n"), "NOT_PERMITTED");
		await write(second, "code/acme/app/notes.txt", "4444\n");
		await refused(second.rename({ from: "code/acme/app/notes.txt", to: TOPIC, noReplace: false }), "NOT_PERMITTED");
		await refused(second.unlink(TOPIC, undefined), "NOT_PERMITTED");
		await refused(write(first, `${R}/config`, "[core]\n"), "NOT_PERMITTED");
		await refused(write(first, `${R}/hooks/pre-commit`, "#!/bin/sh\n"), "NOT_PERMITTED");
		await refused(write(first, `${R}/objects/info/alternates`, "/elsewhere\n"), "NOT_PERMITTED");
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);
		expect(core.gitPublishes).toEqual([]);
	});

	it("refuses a link's new name in a git directory, under its lock or not", async () => {
		const { core, open } = await repo();
		const first = await open("first");
		await write(first, `${MAIN}.lock`, "3333\n", true);
		await refused(first.symlink(`${R}/refs/heads/main.tmp`, "main"), "NOT_PERMITTED");
		await refused(first.symlink(TOPIC, "main"), "NOT_PERMITTED");
		await refused(first.link({ from: MAIN, to: TOPIC }), "NOT_PERMITTED");
		await refused(first.symlink(`${R}/hooks/pre-commit`, "/bin/true"), "NOT_PERMITTED");
		expect(core.gitPublishes).toEqual([]);
	});

	it("lets one of a view's racing creates of a lock take it, the others EEXIST, and keeps its lease", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		const creates = await Promise.allSettled(
			["3333\n", "4444\n", "5555\n"].map((text) => write(view, `${MAIN}.lock`, text, true)),
		);
		expect(creates.filter((c) => c.status === "fulfilled")).toHaveLength(1);
		for (const c of creates) if (c.status === "rejected") expect(c.reason).toMatchObject({ code: "EXISTS" });
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);
		await refused(write(await open("second"), `${MAIN}.lock`, "6666\n", true), "EXISTS");
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		expect(core.gitPublishes.map((p) => p.published)).toEqual([true]);
		expect(core.gitLeases.size).toBe(0);
	});

	it("answers a rename over a ref that changed since its lock with BUSY, and gives the lease back at the unlink", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333\n");
		const live = core.entries.get(MAIN)!;
		core.entries.set(MAIN, { ...live, version: v(150) });
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "BUSY");
		expect(core.gitPublishes.map((p) => p.published)).toEqual([false]);
		expect(core.gitLeases.has(MAIN)).toBe(true);
		await view.unlink(`${MAIN}.lock`, undefined);
		expect(core.gitLeases.size).toBe(0);
		expect(core.gitPublishes).toHaveLength(1);
		expect(await names(view, `${R}/refs/heads`)).toEqual(["main", "topic"]);
		const log = (await view.list(`${R}/logs/refs/heads`, undefined)).entries.find((e) => e.name === "main");
		expect(log?.version).toBe(v(102));
	});

	it("publishes a log git rewrote under the ref's lock when the lock is removed", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, `${MAIN}.lock`, "", true);
		await write(view, `${MAIN_LOG}.lock`, "1111 1111\n");
		await view.rename({ from: `${MAIN_LOG}.lock`, to: MAIN_LOG, noReplace: false });
		await view.unlink(`${MAIN}.lock`, undefined);
		expect(core.gitPublishes).toEqual([
			{
				leaseId: expect.any(String),
				units: [
					{
						op: "write",
						path: MAIN_LOG,
						file: expect.objectContaining({ fileSha256: hashOf("1111 1111\n") }),
						expectedVersion: v(102),
					},
				],
				published: true,
			},
		]);
		expect(core.entries.get(MAIN_LOG)?.fileSha256).toBe(hashOf("1111 1111\n"));
		expect(core.entries.get(MAIN)?.version).toBe(v(101));
		expect(await names(view, `${R}/logs/refs/heads`)).toEqual(["main", "topic"]);
	});

	it("shows the objects a publish put in a new objects folder once the view catches up", async () => {
		const { core, service, open } = await repo();
		const view = await open("first");
		await view.mkdir(`${R}/objects/cd`);
		await write(view, OBJECT_CD, "commit");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		expect(core.entries.get(OBJECT_CD)?.fileSha256).toBe(hashOf("commit"));
		await service.poll();
		await service.settled();
		expect(await names(view, `${R}/objects`)).toEqual(["ab", "cd"]);
		const listed = (await view.list(`${R}/objects/cd`, undefined)).entries;
		expect(listed.map((e) => [e.name, e.version])).toEqual([[NAME_CD, core.entries.get(OBJECT_CD)?.version]]);
	});

	it("shows a ref published in a new ref folder once the view catches up", async () => {
		const { core, service, open } = await repo();
		const view = await open("first");
		const feature = `${R}/refs/heads/feature`;
		await view.mkdir(feature);
		await write(view, `${feature}/foo.lock`, "3333\n", true);
		await view.rename({ from: `${feature}/foo.lock`, to: `${feature}/foo`, noReplace: false });
		expect(core.entries.get(`${feature}/foo`)?.fileSha256).toBe(hashOf("3333\n"));
		await service.poll();
		await service.settled();
		const listed = (await view.list(feature, undefined)).entries;
		expect(listed.map((e) => [e.name, e.version])).toEqual([["foo", core.entries.get(`${feature}/foo`)?.version]]);
	});

	it("publishes the code host's config and hooks as plain files at its boundary, and no session's", async () => {
		const { core, open, openAs } = await repo(codeHostGrants());
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const host = await openAs(CODE_HOST);
		expect(host.codeHost).toBe(true);
		await write(host, `${R}/config`, "[core]\n\tbare = true\n");
		await host.mkdir(`${R}/hooks`);
		await write(host, `${R}/hooks/post-checkout`, "#!/bin/sh\n");
		await host.publish();
		expect(core.entries.get(`${R}/config`)?.fileSha256).toBe(hashOf("[core]\n\tbare = true\n"));
		expect(core.entries.get(`${R}/hooks/post-checkout`)?.fileSha256).toBe(hashOf("#!/bin/sh\n"));
		const session = await open("first");
		expect(session.codeHost).toBe(false);
		await refused(write(session, `${R}/config`, "[core]\n"), "NOT_PERMITTED");
		await refused(session.mkdir(`${R}/info`), "NOT_PERMITTED");
	});

	it("lets the code host write git init's HEAD and probe file as plain files its boundary publishes, and no session", async () => {
		const { core, open, openAs } = await repo(codeHostGrants());
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const host = await openAs(CODE_HOST);
		await write(host, `${R}/tXXXXXX`, "", true);
		await host.unlink(`${R}/tXXXXXX`, undefined);
		await write(host, `${R}/HEAD.lock`, "ref: refs/heads/main\n", true);
		await host.rename({ from: `${R}/HEAD.lock`, to: `${R}/HEAD`, noReplace: false });
		// A ref is still written only under its lock.
		await refused(write(host, MAIN, "4444\n"), "NOT_PERMITTED");
		await host.publish();
		expect(core.entries.get(`${R}/HEAD`)?.fileSha256).toBe(hashOf("ref: refs/heads/main\n"));
		expect(core.entries.has(`${R}/tXXXXXX`)).toBe(false);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("1111\n"));
		const session = await open("first");
		await refused(write(session, `${R}/HEAD.lock`, "ref: refs/heads/topic\n", true), "NOT_PERMITTED");
		await refused(write(session, `${R}/HEAD`, "ref: refs/heads/topic\n"), "NOT_PERMITTED");
		await refused(write(session, `${R}/tXXXXXX`, "", true), "NOT_PERMITTED");
		expect(core.gitPublishes).toEqual([]);
	});

	it("saves a new repository by a boundary before its first ref's lease publishes it, as the code host's seed does", async () => {
		const { core, openAs } = await repo(codeHostGrants());
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const host = await openAs(CODE_HOST);
		const fresh = "code/acme/fresh/repo.git";
		for (const folder of ["code/acme/fresh", fresh, `${fresh}/refs`, `${fresh}/refs/heads`, `${fresh}/refs/tags`])
			await host.mkdir(folder);
		await write(host, `${fresh}/HEAD`, "ref: refs/heads/main\n", true);
		// The core makes only the folders below a git directory for a lease's change set (446300).
		await write(host, `${fresh}/refs/heads/main.lock`, "5555\n", true);
		await host.rename({ from: `${fresh}/refs/heads/main.lock`, to: `${fresh}/refs/heads/main`, noReplace: false });
		expect(core.entries.get(fresh)?.kind).toBe("folder");
		expect(core.entries.get(`${fresh}/HEAD`)?.fileSha256).toBe(hashOf("ref: refs/heads/main\n"));
		expect(core.entries.get(`${fresh}/refs/heads/main`)?.fileSha256).toBe(hashOf("5555\n"));
		expect(core.gitPublishes.map((publish) => publish.published)).toEqual([true]);
		// The view shows the ref it published, in the folders the lease's change set made, beside its own empty
		// `refs/tags` (leased: no boundary publishes it).
		expect(await names(host, `${fresh}/refs`)).toEqual(["heads", "tags"]);
		const listed = (await host.list(`${fresh}/refs/heads`, undefined)).entries.find((e) => e.name === "main");
		expect(listed?.version).toBe(core.entries.get(`${fresh}/refs/heads/main`)?.version);
	});

	it("publishes the packed-refs git pack-refs renames into place under its lock, before the loose ref it prunes", async () => {
		const { core, openAs } = await repo(codeHostGrants());
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const host = await openAs(CODE_HOST);
		const packed = `${R}/packed-refs`;
		const lines = "1111 refs/heads/main\n2222 refs/heads/topic\n";
		// packed-refs.new is a file packed-refs' lease guards, in the code host's view too.
		await refused(write(host, `${packed}.new`, lines, true), "NOT_PERMITTED");
		await write(host, `${packed}.lock`, "", true);
		await write(host, `${packed}.new`, lines, true);
		// The rename is the publish, as a lock's onto its ref: it ends the lease, and the lock goes when git removes it.
		await host.rename({ from: `${packed}.new`, to: packed, noReplace: false });
		expect(core.entries.get(packed)?.fileSha256).toBe(hashOf(lines));
		expect(core.entries.has(`${packed}.new`)).toBe(false);
		expect(core.gitLeases.has(packed)).toBe(false);
		await refused(write(host, `${packed}.new`, lines, true), "NOT_PERMITTED");
		// The lock is git's until git removes it: another git's create of it fails as on a disk, and that git waits.
		await refused(write(host, `${packed}.lock`, "", true), "EXISTS");
		await host.unlink(`${packed}.lock`, undefined);
		expect(await names(host, R)).not.toContain("packed-refs.lock");
		await write(host, `${MAIN}.lock`, "", true);
		await host.unlink(MAIN, undefined);
		await host.unlink(`${MAIN}.lock`, undefined);
		expect(core.entries.has(MAIN)).toBe(false);
		expect(core.entries.get(packed)?.fileSha256).toBe(hashOf(lines));
		expect(core.gitPublishes.map((publish) => publish.units.map((unit) => `${unit.op} ${unit.path}`))).toEqual([
			[`write ${packed}`],
			[`delete ${MAIN}`],
		]);
		// A packed-refs that changed since the lease found it fails the rename, so git stops before it prunes a ref.
		await write(host, `${packed}.lock`, "", true);
		await write(host, `${packed}.new`, "2222 refs/heads/topic\n", true);
		const live = core.entries.get(packed)!;
		core.entries.set(packed, { ...live, version: v(150) });
		await refused(host.rename({ from: `${packed}.new`, to: packed, noReplace: false }), "BUSY");
		await host.unlink(`${packed}.new`, undefined);
		await host.unlink(`${packed}.lock`, undefined);
		expect(core.entries.get(packed)?.fileSha256).toBe(hashOf(lines));
		expect(core.gitLeases.size).toBe(0);
		expect(core.gitPublishes.map((publish) => publish.published)).toEqual([true, true, false]);
	});

	it("reads the feed before git packs refs under packed-refs' lock, so a ref another session deleted is not packed back", async () => {
		const { core, openAs } = await repo(codeHostGrants());
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const host = await openAs(CODE_HOST);
		expect(await names(host, `${R}/refs/heads`)).toEqual(["main", "topic"]);
		// Another session deleted the loose topic (`git branch -D`); the view has not read the feed since.
		core.remove(TOPIC);
		core.remove(TOPIC_LOG);
		await write(host, `${R}/packed-refs.lock`, "", true);
		expect(await names(host, `${R}/refs/heads`)).toEqual(["main"]);
		await host.unlink(`${R}/packed-refs.lock`, undefined);
		expect(core.gitLeases.size).toBe(0);
	});

	it("saves an object, or an objects folder, another session published first as it is", async () => {
		const { core, open } = await repo();
		const first = await open("first");
		const second = await open("second");
		for (const view of [first, second]) {
			await write(view, OBJECT, "blob");
			await view.mkdir(`${R}/objects/cd`);
			await write(view, OBJECT_CD, "tree");
		}
		await first.publish();
		const object = core.entries.get(OBJECT);
		expect(object?.fileSha256).toBe(hashOf("blob"));
		expect(core.entries.get(`${R}/objects/cd`)?.kind).toBe("folder");
		const answer = await second.publish();
		expect(answer.paths.map((p) => p.outcome)).toEqual(answer.paths.map(() => "saved"));
		expect(core.entries.get(OBJECT)?.fileSha256).toBe(hashOf("blob"));
		expect(core.entries.get(OBJECT_CD)?.fileSha256).toBe(hashOf("tree"));
		expect([...core.entries.keys()].filter((p) => p.startsWith(`${R}/objects`)).sort()).toEqual([
			`${R}/objects`,
			`${R}/objects/ab`,
			OBJECT,
			`${R}/objects/cd`,
			OBJECT_CD,
		]);
	});

	it("keeps git object indexes unpublished in sessions and publishes strict acceleration indexes only from the code host", async () => {
		const { core, open, openAs } = await repo(codeHostGrants());
		core.gitObjectRules = true;
		core.seed([folder(`${R}/objects/info`), folder(`${R}/objects/pack`)]);
		core.openView(CODE_HOST.viewId, CODE_HOST.pass, { kind: "code_host", machineId: null });
		const sha = "0".repeat(40);
		const first = await open("first");
		await write(first, `${R}/objects/info/packs_Ab12Cd`, "P pack-1.pack\n", true);
		await first.rename({ from: `${R}/objects/info/packs_Ab12Cd`, to: `${R}/objects/info/packs`, noReplace: false });
		await write(first, `${R}/objects/info/commit-graph.lock`, "CGPH", true);
		await first.rename({
			from: `${R}/objects/info/commit-graph.lock`,
			to: `${R}/objects/info/commit-graph`,
			noReplace: false,
		});
		await first.mkdir(`${R}/objects/info/commit-graphs`);
		await write(first, `${R}/objects/info/commit-graphs/commit-graph-chain`, `${sha}\n`);
		await write(first, `${R}/objects/info/commit-graphs/graph-${sha}.graph`, "CGPH");
		await write(first, `${R}/objects/pack/multi-pack-index.lock`, "MIDX", true);
		await first.rename({
			from: `${R}/objects/pack/multi-pack-index.lock`,
			to: `${R}/objects/pack/multi-pack-index`,
			noReplace: false,
		});
		await write(first, `${R}/objects/pack/multi-pack-index-${sha}.bitmap`, "BITM");
		await write(first, "code/acme/app/session.txt", "notes\n");
		const sessionAnswer = await first.publish();
		expect(sessionAnswer.paths.map((p) => `${p.outcome} ${p.path}`)).toEqual(["saved code/acme/app/session.txt"]);
		expect([...core.entries.keys()].filter((p) => /\/objects\/(info|pack)\//.test(p))).toEqual([]);
		const stagedRef = (content: string) => ({
			manifestSha256: hashOf(content),
			fileSha256: hashOf(content),
			bytes: Buffer.byteLength(content),
			mediaType: "application/octet-stream",
			executable: false,
		});
		const directSession = await core.commit(
			ENV,
			{ kind: "view", viewId: SESSIONS.first.viewId, pass: SESSIONS.first.pass },
			"session-direct-indexes",
			[
				{ op: "write", path: `${R}/objects/info/commit-graph`, file: stagedRef("CGPH") },
				{ op: "write", path: `${R}/objects/pack/multi-pack-index`, file: stagedRef("MIDX") },
			],
		);
		expect(directSession.units.map((u) => `${u.outcome}:${u.reason}`)).toEqual([
			"refused:git_platform_only",
			"refused:git_platform_only",
		]);
		const host = await openAs(CODE_HOST);
		await write(host, `${R}/objects/info/packs_Ab12Cd`, "P pack-1.pack\n", true);
		await host.rename({ from: `${R}/objects/info/packs_Ab12Cd`, to: `${R}/objects/info/packs`, noReplace: false });
		await write(host, `${R}/objects/info/commit-graph.lock`, "CGPH", true);
		await host.rename({
			from: `${R}/objects/info/commit-graph.lock`,
			to: `${R}/objects/info/commit-graph`,
			noReplace: false,
		});
		await host.mkdir(`${R}/objects/info/commit-graphs`);
		await write(host, `${R}/objects/info/commit-graphs/commit-graph-chain`, `${sha}\n`);
		await write(host, `${R}/objects/info/commit-graphs/graph-${sha}.graph`, "CGPH");
		await write(host, `${R}/objects/info/commit-graphs/graph-0123.graph`, "bad\n");
		await write(host, `${R}/objects/pack/multi-pack-index.lock`, "MIDX", true);
		await host.rename({
			from: `${R}/objects/pack/multi-pack-index.lock`,
			to: `${R}/objects/pack/multi-pack-index`,
			noReplace: false,
		});
		await write(host, `${R}/objects/pack/multi-pack-index-${sha}.bitmap`, "BITM");
		await write(host, `${R}/objects/pack/multi-pack-index-0123.bitmap`, "bad\n");
		await write(host, "code/acme/app/host.txt", "notes\n");
		const hostAnswer = await host.publish();
		expect(hostAnswer.paths.map((p) => `${p.outcome} ${p.path}`).sort()).toEqual([
			"saved code/acme/app/host.txt",
			`saved ${R}/objects/info/commit-graph`,
			`saved ${R}/objects/info/commit-graphs`,
			`saved ${R}/objects/info/commit-graphs/commit-graph-chain`,
			`saved ${R}/objects/info/commit-graphs/graph-${sha}.graph`,
			`saved ${R}/objects/pack/multi-pack-index`,
			`saved ${R}/objects/pack/multi-pack-index-${sha}.bitmap`,
		]);
		expect(core.entries.has(`${R}/objects/info/packs`)).toBe(false);
		expect(core.entries.has(`${R}/objects/info/commit-graphs/graph-0123.graph`)).toBe(false);
		expect(core.entries.has(`${R}/objects/pack/multi-pack-index-0123.bitmap`)).toBe(false);
		expect(await names(host, `${R}/objects/info`)).toEqual(["commit-graph", "commit-graphs", "packs"]);
		const second = await open("second");
		expect(await names(second, `${R}/objects/info`)).toEqual(["commit-graph", "commit-graphs"]);
		expect(await names(second, `${R}/objects/pack`)).toEqual(["multi-pack-index", `multi-pack-index-${sha}.bitmap`]);
		await write(second, `${R}/objects/info/sparse`, "x\n");
		expect((await second.publish()).paths).toEqual([
			expect.objectContaining({ path: `${R}/objects/info/sparse`, outcome: "refused", reason: "git_platform_only" }),
		]);
	});

	it("keeps non-owned worktree indexes and live object indexes view-local without publishing writes or deletes", async () => {
		const root = await mkdtemp(join(tmpdir(), "qorpera-folder-git-idx-"));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const core = new FakeCore();
		const ownWorker = "11111111-2222-4333-8444-555555555551";
		const otherWorker = "11111111-2222-4333-8444-555555555552";
		const mainIdx = await storeFile(root, `${R}/worktrees/main/index`, "live-main-idx", 201);
		const otherIdx = await storeFile(root, `${R}/worktrees/${otherWorker}/index`, "live-other-idx", 202);
		const ownIdx = await storeFile(root, `${R}/worktrees/${ownWorker}/index`, "live-own-idx", 203);
		const liveGraph = await storeFile(root, `${R}/objects/info/commit-graph`, "live-cgph", 204);
		core.seed([
			folder("code"),
			folder("code/acme"),
			folder("code/acme/app"),
			folder(R),
			folder(`${R}/objects`),
			folder(`${R}/objects/info`),
			liveGraph,
			folder(`${R}/worktrees`),
			folder(`${R}/worktrees/main`),
			mainIdx,
			folder(`${R}/worktrees/${otherWorker}`),
			otherIdx,
			folder(`${R}/worktrees/${ownWorker}`),
			ownIdx,
		]);
		core.openView(SESSIONS.first.viewId, SESSIONS.first.pass, {
			kind: "coding_session",
			codingMachineId: CODING_MACHINE_ID,
			workerId: ownWorker,
		});
		const objects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
		const service = new FolderService({
			core,
			objects,
			grants: codingGrants(),
			staging: new FolderStaging(core, new FakeUploads(root, core), objects),
			log: () => undefined,
		});
		service.secrets(CODING_MACHINE_ID, noSecrets());
		const handle = await service.open({ protocol: 3, environmentId: ENV, ...SESSIONS.first, role: "io" }, AT_CODING);
		cleanups.push(async () => {
			handle.release();
			service.stop();
		});

		await write(handle, `${R}/worktrees/main/index.lock`, "refreshed-main", true);
		await handle.rename({
			from: `${R}/worktrees/main/index.lock`,
			to: `${R}/worktrees/main/index`,
			noReplace: false,
		});
		await write(handle, `${R}/worktrees/${otherWorker}/index.lock`, "refreshed-other", true);
		await handle.rename({
			from: `${R}/worktrees/${otherWorker}/index.lock`,
			to: `${R}/worktrees/${otherWorker}/index`,
			noReplace: false,
		});
		await write(handle, `${R}/objects/info/commit-graph.lock`, "local-cgph", true);
		await handle.rename({
			from: `${R}/objects/info/commit-graph.lock`,
			to: `${R}/objects/info/commit-graph`,
			noReplace: false,
		});

		const boundaryOnlyNonOwned = await service.boundary(CODING_MACHINE_ID, []);
		expect(boundaryOnlyNonOwned.views[0]?.report?.paths).toEqual([]);
		expect(core.commits).toHaveLength(0);
		expect(core.entries.get(`${R}/worktrees/main/index`)?.version).toBe(mainIdx.version);
		expect(core.entries.get(`${R}/worktrees/${otherWorker}/index`)?.version).toBe(otherIdx.version);
		expect(core.entries.get(`${R}/objects/info/commit-graph`)?.version).toBe(liveGraph.version);

		await write(handle, `${R}/worktrees/${ownWorker}/index.lock`, "updated-own", true);
		await handle.rename({
			from: `${R}/worktrees/${ownWorker}/index.lock`,
			to: `${R}/worktrees/${ownWorker}/index`,
			noReplace: false,
		});
		const boundaryOwn = await service.boundary(CODING_MACHINE_ID, []);
		expect(boundaryOwn.views[0]?.report?.paths).toEqual([
			expect.objectContaining({ path: `${R}/worktrees/${ownWorker}/index`, outcome: "saved" }),
		]);
		expect(core.entries.get(`${R}/worktrees/${ownWorker}/index`)?.fileSha256).toBe(hashOf("updated-own"));
		expect(core.entries.get(`${R}/worktrees/main/index`)?.version).toBe(mainIdx.version);
		expect(core.entries.get(`${R}/worktrees/${otherWorker}/index`)?.version).toBe(otherIdx.version);
		expect(core.entries.get(`${R}/objects/info/commit-graph`)?.version).toBe(liveGraph.version);
	});

	it("keeps all worktree indexes view-local on test_machine and computer_shell_command views", async () => {
		const root = await mkdtemp(join(tmpdir(), "qorpera-folder-git-noncoding-"));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const worker = "11111111-2222-4333-8444-555555555559";
		const workerIdx = await storeFile(root, `${R}/worktrees/${worker}/index`, "live-worker-idx", 210);
		const seedEntries = [
			folder("code"),
			folder("code/acme"),
			folder("code/acme/app"),
			folder(R),
			folder(`${R}/worktrees`),
			folder(`${R}/worktrees/${worker}`),
			workerIdx,
		];

		const testCore = new FakeCore();
		testCore.seed(seedEntries);
		testCore.openView(SESSIONS.first.viewId, SESSIONS.first.pass, {
			kind: "test_machine",
			machineId: PLACEMENT,
			codingMachineId: null,
		});
		const testObjects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
		const testService = new FolderService({
			core: testCore,
			objects: testObjects,
			grants: testGrants(),
			staging: new FolderStaging(testCore, new FakeUploads(root, testCore), testObjects),
			log: () => undefined,
		});
		const testHandle = await testService.open(
			{ protocol: 3, environmentId: ENV, ...SESSIONS.first, role: "io" },
			{ cid: 81, lookup: "found", machine: TEST_MACHINE },
		);
		cleanups.push(async () => {
			testHandle.release();
			testService.stop();
		});
		await write(testHandle, `${R}/worktrees/${worker}/index.lock`, "test-refreshed", true);
		await testHandle.rename({
			from: `${R}/worktrees/${worker}/index.lock`,
			to: `${R}/worktrees/${worker}/index`,
			noReplace: false,
		});
		const testBoundary = await testService.boundary(PLACEMENT, []);
		expect(testBoundary.views[0]?.report?.paths).toEqual([]);
		expect(testCore.commits).toHaveLength(0);
		expect(testCore.entries.get(`${R}/worktrees/${worker}/index`)?.version).toBe(workerIdx.version);

		const cmdCore = new FakeCore();
		cmdCore.seed(seedEntries);
		cmdCore.openView(SESSIONS.second.viewId, SESSIONS.second.pass, {
			kind: "computer_shell_command",
			machineId: ALLOCATION,
			codingMachineId: null,
		});
		const cmdObjects = new NasObjects({ root, cacheBytes: 64 * 1024 * 1024 });
		const cmdService = new FolderService({
			core: cmdCore,
			objects: cmdObjects,
			grants: companyGrants(),
			staging: new FolderStaging(cmdCore, new FakeUploads(root, cmdCore), cmdObjects),
			log: () => undefined,
		});
		const cmdHandle = await cmdService.open(
			{ protocol: 3, environmentId: ENV, ...SESSIONS.second, role: "io" },
			{ cid: 82, lookup: "found", machine: OFFICE },
		);
		cleanups.push(async () => {
			cmdHandle.release();
			cmdService.stop();
		});
		await write(cmdHandle, `${R}/worktrees/${worker}/index.lock`, "shell-refreshed", true);
		await cmdHandle.rename({
			from: `${R}/worktrees/${worker}/index.lock`,
			to: `${R}/worktrees/${worker}/index`,
			noReplace: false,
		});
		const cmdReport = await cmdHandle.publish();
		expect(cmdReport.paths).toEqual([]);
		expect(cmdCore.commits).toHaveLength(0);
		expect(cmdCore.entries.get(`${R}/worktrees/${worker}/index`)?.version).toBe(workerIdx.version);
	});

	it("deletes a branch and its log when the lock is removed after them", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		await view.unlink(`${TOPIC}.lock`, undefined);
		expect(core.gitPublishes).toEqual([
			{
				leaseId: expect.any(String),
				units: [
					{ op: "delete", path: TOPIC, expectedVersion: v(103) },
					{ op: "delete", path: TOPIC_LOG, expectedVersion: v(104) },
				],
				published: true,
			},
		]);
		expect(core.entries.has(TOPIC)).toBe(false);
		expect(core.entries.has(TOPIC_LOG)).toBe(false);
		expect(core.gitLeases.size).toBe(0);
		expect(await names(view, `${R}/refs/heads`)).toEqual(["main"]);
		expect(await names(view, `${R}/logs/refs/heads`)).toEqual(["main"]);
	});

	it("releases the machine's reads before a branch's deletion is published", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await view.reads({ log: LOG, reads: [readOfMain(1)], lost: false });
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		expect(core.releases).toEqual([]);
		await view.unlink(`${TOPIC}.lock`, undefined);
		expect(core.releases.map((r) => r.reads.map((read) => read.path))).toEqual([[MAIN]]);
		expect(core.gitPublishes).toMatchObject([{ published: true }]);
		expect(core.entries.has(TOPIC)).toBe(false);
	});

	it("publishes no git change when the core refuses the machine's reads", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await view.reads({ log: LOG, reads: [readOfMain(1)], lost: false });
		core.releaseRefusal = "denied";
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "DENIED");
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await refused(view.unlink(`${TOPIC}.lock`, undefined), "DENIED");
		expect(core.gitPublishes).toEqual([]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("1111\n"));
		expect(core.entries.has(TOPIC)).toBe(true);
	});

	it("releases the reads of every view of a coding machine before a git change through one of them is published", async () => {
		const { core, open } = await repo(codingGrants(), true);
		const view = await open("first");
		const other = await open("second");
		const otherReads = () =>
			core.releases
				.filter((r) => r.viewId === SESSIONS.second.viewId)
				.flatMap((r) => r.reads.map((read) => read.path));
		// The other view's reads the core had when each git change reached it (a ref's update, a lease's release with units).
		const atPublish: string[][] = [];
		const publish = core.gitPublish.bind(core);
		core.gitPublish = async (...args) => {
			atPublish.push(otherReads());
			return publish(...args);
		};
		const release = core.gitLeaseRelease.bind(core);
		core.gitLeaseRelease = async (...args) => {
			if (args[3] !== null) atPublish.push(otherReads());
			return release(...args);
		};
		// git on the machine read a branch's log through the other view.
		await other.read({ path: MAIN_LOG, version: v(102), offset: 0, length: 10 });
		await write(view, `${MAIN}.lock`, "3333\n", true);
		expect(otherReads()).toEqual([]);
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		await other.read({ path: TOPIC_LOG, version: v(104), offset: 0, length: 10 });
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		await view.unlink(`${TOPIC}.lock`, undefined);
		expect(atPublish).toEqual([[MAIN_LOG], [MAIN_LOG, TOPIC_LOG]]);
		expect(core.gitPublishes).toMatchObject([{ published: true }, { published: true }]);
		expect(core.entries.has(TOPIC)).toBe(false);
	});

	it("publishes no git change through a coding machine's view when the core refuses a read of another view of it", async () => {
		const { core, open } = await repo(codingGrants(), true);
		const view = await open("first");
		const other = await open("second");
		await other.read({ path: MAIN_LOG, version: v(102), offset: 0, length: 10 });
		// The branch's log is no longer readable: the read the machine made of it through the other view is refused.
		core.hidden = (path) => path === MAIN_LOG;
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "DENIED");
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await refused(view.unlink(`${TOPIC}.lock`, undefined), "DENIED");
		expect(core.gitPublishes).toEqual([]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("1111\n"));
		expect(core.entries.has(TOPIC)).toBe(true);
	});

	it("holds a coding machine's git change, a branch's deletion too, until its executor sent the machine's secret values, but gives an unused lease back (5j-5)", async () => {
		const { core, service, open } = await repo(codingGrants(), true, null);
		const view = await open("first");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "BUSY");
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		await refused(view.unlink(`${TOPIC}.lock`, undefined), "BUSY");
		expect(core.gitPublishes).toEqual([]);
		expect(core.entries.has(TOPIC)).toBe(true);
		expect(core.entries.has(TOPIC_LOG)).toBe(true);
		expect(core.gitLeases.has(TOPIC)).toBe(true);
		// A lock git gives up publishes nothing, so its lease goes.
		await write(view, `${R}/refs/heads/other.lock`, "", true);
		expect(core.gitLeases.has(`${R}/refs/heads/other`)).toBe(true);
		await view.unlink(`${R}/refs/heads/other.lock`, undefined);
		expect(core.gitLeases.has(`${R}/refs/heads/other`)).toBe(false);
		// Once they are in, git's retries publish each.
		service.secrets(CODING_MACHINE_ID, noSecrets());
		await view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		await view.unlink(`${TOPIC}.lock`, undefined);
		expect(core.gitPublishes).toMatchObject([{ published: true }, { published: true }]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("3333\n"));
		expect(core.entries.has(TOPIC)).toBe(false);
		expect(core.entries.has(TOPIC_LOG)).toBe(false);
	});

	it("refuses a coding machine's git change whose log carries one of the member's secret values (5j-5)", async () => {
		const { core, open } = await repo(codingGrants(), true, secretsOf("test-value-0001"));
		const view = await open("first");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333 commit: test-value-0001\n");
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "NOT_PERMITTED");
		expect(core.gitPublishes).toEqual([]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("1111\n"));
		expect(core.entries.get(MAIN_LOG)?.fileSha256).toBe(hashOf("0000 1111\n"));
	});

	it("refuses a coding machine's git change whose new object carries a secret value only in what git compressed, and publishes none of it (5j-5)", async () => {
		const { core, open } = await repo(codingGrants(), true, secretsOf("test-value-0001"));
		const view = await open("first");
		const carrying = looseObject("blob", "the key is test-value-0001.\n");
		const honest = looseObject("blob", "the key is gone.\n");
		expect(carrying.data.includes("test-value-0001")).toBe(false);
		for (const object of [carrying, honest]) {
			const at = object.name.split("/")[1]!;
			if (!(await names(view, `${R}/objects`)).includes(at)) await view.mkdir(`${R}/objects/${at}`);
			await write(view, `${R}/${object.name}`, object.data);
		}
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, MAIN_LOG, "0000 1111\n1111 3333 commit: change\n");
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "NOT_PERMITTED");
		expect(core.gitPublishes).toEqual([]);
		expect(core.entries.get(MAIN)?.fileSha256).toBe(hashOf("1111\n"));
		expect(core.entries.get(MAIN_LOG)?.fileSha256).toBe(hashOf("0000 1111\n"));
		expect(core.entries.has(`${R}/${carrying.name}`)).toBe(false);
		expect(core.entries.has(`${R}/${honest.name}`)).toBe(false);
	});

	it("publishes no git change once the machine lost its read log, but still gives an unused lease back", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await view.reads({ log: LOG, reads: [readOfMain(1)], lost: true });
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await refused(view.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false }), "DENIED");
		await view.unlink(`${MAIN}.lock`, undefined);
		expect(core.gitLeases.has(MAIN)).toBe(false);
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		await refused(view.unlink(`${TOPIC}.lock`, undefined), "DENIED");
		expect(core.gitPublishes).toEqual([]);
		expect(core.releases).toEqual([]);
		expect(core.entries.has(TOPIC)).toBe(true);
	});

	it("drops the leases of a git killed midway when its view publishes final, and never publishes a lock", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, `${MAIN}.lock`, "3333\n", true);
		await write(view, "code/acme/app/notes.txt", "kept\n");
		await view.publish();
		expect(core.entries.has("code/acme/app/notes.txt")).toBe(true);
		expect(core.entries.has(`${MAIN}.lock`)).toBe(false);
		expect(core.gitLeases.has(MAIN)).toBe(true);
		expect(await view.publish(true)).toMatchObject({ closed: true });
		expect(core.gitLeases.size).toBe(0);
		expect(core.entries.has(`${MAIN}.lock`)).toBe(false);
		const other = await open("second");
		await write(other, `${MAIN}.lock`, "4444\n", true);
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.second.viewId);
	});

	it("drops a lock whose lease the core ended, with what was to land under it", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		await write(view, `${TOPIC}.lock`, "", true);
		await view.unlink(TOPIC, undefined);
		await view.unlink(TOPIC_LOG, undefined);
		// The core dropped the view's leases meanwhile.
		core.gitLeases.clear();
		await refused(view.unlink(`${TOPIC}.lock`, undefined), "BUSY");
		expect(core.entries.has(TOPIC)).toBe(true);
		expect(await names(view, `${R}/refs/heads`)).toEqual(["main", "topic"]);
		const other = await open("second");
		await write(other, `${TOPIC}.lock`, "", true);
		expect(core.gitLeases.get(TOPIC)?.viewId).toBe(SESSIONS.second.viewId);
	});

	it("drops a lease whose take was never answered when its view publishes final", async () => {
		const { core, open } = await repo();
		const view = await open("first");
		const take = core.gitLeaseTake.bind(core);
		core.gitLeaseTake = async (...args) => {
			await take(...args);
			throw new Error("The database did not answer");
		};
		await refused(write(view, `${MAIN}.lock`, "3333\n", true), "UNAVAILABLE");
		expect(core.gitLeases.get(MAIN)?.viewId).toBe(SESSIONS.first.viewId);
		expect(await view.publish(true)).toMatchObject({ closed: true });
		expect(core.gitLeases.size).toBe(0);
	});

	it("keeps the time a file showed while pending after its publish, until another version arrives", async () => {
		const { core, service, open } = await repo();
		const first = await open("first");
		const second = await open("second");
		const file = (view: ViewHandle) =>
			view.list("code/acme/app", undefined).then((l) => l.entries.find((e) => e.name === "a.txt"));
		await write(first, "code/acme/app/a.txt", "one\n");
		const pending = await file(first);
		await first.publish();
		const published = await file(first);
		expect(published?.version).toBe(core.entries.get("code/acme/app/a.txt")?.version);
		expect(published?.version).not.toBe(pending?.version);
		expect(published?.mtimeMs).toBe(pending?.mtimeMs);
		const updatedAt = Date.parse(core.entries.get("code/acme/app/a.txt")?.updatedAt ?? "");
		expect(updatedAt).not.toBe(pending?.mtimeMs);
		await service.poll();
		await service.settled();
		expect((await file(second))?.mtimeMs).toBe(updatedAt);
		await write(second, "code/acme/app/a.txt", "two\n");
		await second.publish();
		const live = core.entries.get("code/acme/app/a.txt");
		await service.poll();
		await service.settled();
		expect(await file(first)).toMatchObject({ version: live?.version, mtimeMs: Date.parse(live?.updatedAt ?? "") });
	});

	it("nudges sibling views of the same environment immediately on settle and git publish without waiting for poll", async () => {
		const { core, service, open } = await repo();
		const first = await open("first");
		const second = await open("second");

		await write(first, "code/acme/app/fresh.txt", "settled-now\n");
		await first.publish();
		await service.settled();
		const fresh = (await second.list("code/acme/app", undefined)).entries.find((e) => e.name === "fresh.txt");
		expect(fresh?.version).toBe(core.entries.get("code/acme/app/fresh.txt")?.version);

		await write(first, `${MAIN}.lock`, "9999\n", true);
		await first.rename({ from: `${MAIN}.lock`, to: MAIN, noReplace: false });
		await service.settled();
		const mainEntry = (await second.list(`${R}/refs/heads`, undefined)).entries.find((e) => e.name === "main");
		expect(mainEntry?.version).toBe(core.entries.get(MAIN)?.version);
	});
});
