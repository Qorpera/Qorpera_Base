import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withUnsavedWords } from "../src/coding-channel-proxy.ts";
import { type CodingFolderBoundary, codingFolderToldFiles } from "../src/coding-folder-control.ts";
import { createCodingNasStorage } from "../src/coding-storage.ts";
import { CodingFilesUnsaved, CodingUnsavedFiles } from "../src/coding-unsaved-files.ts";

const made: string[] = [];
const books: CodingUnsavedFiles[] = [];
afterEach(async () => {
	await Promise.all(books.splice(0).map((files) => files.written()));
	await Promise.all(made.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const signal = () => AbortSignal.timeout(10_000);
const WORKER = "3f0c6c1e-6b1c-4b52-9f56-2d6a3c8c1a01";
const OTHER = "3f0c6c1e-6b1c-4b52-9f56-2d6a3c8c1a02";
const A = `code/surfaces/shop/worktrees/${WORKER}/a.txt`;
const B = `code/surfaces/shop/worktrees/${WORKER}/b.txt`;

async function book(
	options: { root?: string; now?: () => number; assert?: (signal: AbortSignal) => Promise<void> } = {},
) {
	const root = options.root ?? join(await realpath(await mkdtemp(join(tmpdir(), "unsaved-"))), "folder-unsaved");
	if (!options.root) made.push(join(root, ".."));
	const reports: Record<string, unknown>[] = [];
	const files = new CodingUnsavedFiles({ root, report: (event) => reports.push(event), ...options });
	books.push(files);
	return { root, files, reports };
}
const note = (files: CodingUnsavedFiles, conflicts: string[], saved: string[] = [], worker = WORKER) =>
	files.note(worker, { conflicts, denied: [], saved, whole: true });
const member = (path: string) => ({ path, kind: "members" as const, told: false, sentBack: false });
const denies = (files: CodingUnsavedFiles, denied: string[], whole = true) =>
	files.note(WORKER, { conflicts: [], denied, saved: [], whole });

describe("files the company folder did not take from a session", () => {
	it("says each once, by its path in the company folder, and that it is not lost to a commit", async () => {
		const { files } = await book();
		expect(files.words(WORKER)).toBeUndefined();
		note(files, [A]);
		const words = files.words(WORKER);
		expect(words?.text).toBe(
			`Qorpera: a file you wrote was not saved: "/company/${A}". It had been changed since you last read it, by another session, a person or a change that landed, and the folder keeps that text. If you have committed the file, your text is in your commit. Read the file again, put both texts together, save and commit. Until then, do not commit everything that lies in the checkout: that would take your own change back.\n`,
		);
		expect(files.words(WORKER)?.text).toBe(words?.text);
		expect(files.words(OTHER)).toBeUndefined();
		words?.said();
		expect(files.words(WORKER)).toBeUndefined();
		expect(files.of(WORKER)).toEqual([{ path: A, kind: "changed", told: true, sentBack: false }]);
		note(files, [B]);
		expect(files.words(WORKER)?.text).toContain(`not saved: "/company/${B}".`);
	});

	it("names every file, in as many commands as it takes", async () => {
		const { files } = await book();
		const all = Array.from({ length: 120 }, (_, n) => `${A}${n}`);
		note(files, all);
		const said: string[] = [];
		for (let words = files.words(WORKER); words; words = files.words(WORKER)) {
			said.push(words.text);
			words.said();
		}
		expect(said).toHaveLength(3);
		expect(said[0]).toContain(`Qorpera: 50 files you wrote were not saved: "/company/${A}0", `);
		expect(said[0]).toContain("Qorpera: there are 70 more files like these. Your next command names them.\n");
		expect(said[2]).not.toContain("more files");
		expect(all.filter((path) => !said.some((text) => text.includes(`"/company/${path}"`)))).toEqual([]);
	});

	it("names with the next command what a hand-in only counted, and sends nothing back for it again", async () => {
		const { files } = await book();
		const all = Array.from({ length: 7 }, (_, n) => `${A}${n}`);
		note(files, all);
		const back = new CodingFilesUnsaved("a".repeat(40), { lost: all });
		expect(back.summary).toContain(`"/company/${A}4" and 2 more, which your next commands name was not saved`);
		files.sentBack(WORKER, all, back.named);
		expect(files.of(WORKER).every((file) => file.sentBack)).toBe(true);
		const text = files.words(WORKER)?.text ?? "";
		expect(text).toContain(`2 files you wrote were not saved: "/company/${A}5", "/company/${A}6".`);
	});

	it("says of a file outside the repositories only what is true there", async () => {
		const { files } = await book();
		note(files, ["docs/plan.md"]);
		expect(files.words(WORKER)?.text).toBe(
			'Qorpera: a file you wrote was not saved: "/company/docs/plan.md". It had been changed since you last read it, by another session, a person or a change that landed, and the folder keeps that text. Read the file again, put both texts together and save it.\n',
		);
		note(files, [A]);
		const lines = files.words(WORKER)?.text.trimEnd().split("\n") ?? [];
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("your text is in your commit");
		expect(lines[1]).not.toContain("commit");
		const { summary } = new CodingFilesUnsaved("a".repeat(40), { outside: ["docs/plan.md"] });
		expect(summary).toContain('Your text of "/company/docs/plan.md" was not saved; the company folder has theirs.');
		expect(summary).not.toContain("commit");
	});

	it("says whether it wrote every file down", async () => {
		const { files } = await book();
		const full = Array.from({ length: 200 }, (_, n) => `docs/${n}.md`);
		const paths = { denied: [], saved: [], whole: true };
		expect(files.note(WORKER, { ...paths, conflicts: full })).toBe(true);
		expect(files.note(WORKER, { ...paths, conflicts: ["docs/3.md"] })).toBe(true);
		expect(files.note(WORKER, { ...paths, conflicts: [A] })).toBe(false);
		expect(files.note(WORKER, { ...paths, conflicts: [], denied: ["CLAUDE.md"] })).toBe(false);
		expect(files.note(OTHER, { ...paths, conflicts: [], denied: ["moved", "moved/a.md"] })).toBe(true);
	});

	it("shows a name that would turn the reading round", async () => {
		const { files } = await book();
		note(files, ["docs/a\u202egnp.exe", "docs/b\u2028c"]);
		const text = files.words(WORKER)?.text ?? "";
		expect(text).toContain('"/company/docs/a\\u202egnp.exe", "/company/docs/b\\u2028c"');
		expect(text).not.toMatch(/[\u2028\u202e]/);
	});

	it("loses the sessions nobody has heard of for the longest when the record grows too big, and passes over a broken one", async () => {
		const first = await book();
		const long = "x".repeat(900);
		const workers = Array.from({ length: 30 }, () => randomUUID());
		for (const worker of workers)
			note(
				first.files,
				Array.from({ length: 200 }, (_, n) => `docs/${n}${long}`),
				[],
				worker,
			);
		await first.files.written();
		expect(first.reports).toEqual([]);
		const kept = join(first.root, "unsaved.json");
		expect((await stat(kept)).size).toBeLessThan(4 * 1024 * 1024);
		const record = JSON.parse(await readFile(kept, "utf8"));
		record.sessions.unshift({ workerId: "nobody" });
		await writeFile(kept, JSON.stringify(record), { mode: 0o600 });
		const second = await book({ root: first.root });
		await second.files.load(signal());
		expect(second.reports).toEqual([]);
		expect(second.files.of(workers[0] as string)).toEqual([]);
		expect(second.files.of(workers.at(-1) as string)).toHaveLength(200);
	});

	it("forgets a file once it was saved, and begins anew when it is refused again", async () => {
		const { files } = await book();
		note(files, [A, B]);
		note(files, [], [A]);
		expect(files.of(WORKER).map((file) => file.path)).toEqual([B]);
		files.sentBack(WORKER, [B]);
		expect(files.of(WORKER)).toEqual([{ path: B, kind: "changed", told: true, sentBack: true }]);
		note(files, [B]);
		expect(files.of(WORKER)).toEqual([{ path: B, kind: "changed", told: false, sentBack: false }]);
		files.settled(WORKER, [B]);
		expect(files.of(WORKER)).toEqual([]);
	});

	it("leaves out git's own files, and keeps no more than two hundred of one session", async () => {
		const { files } = await book();
		note(files, [`code/surfaces/shop/repo.git/worktrees/${WORKER}/logs/HEAD`, "code/surfaces/shop/repo.git"]);
		expect(files.of(WORKER)).toEqual([]);
		note(
			files,
			Array.from({ length: 250 }, (_, n) => `docs/${n}.md`),
		);
		expect(files.of(WORKER)).toHaveLength(200);
	});

	it("is read back by the next executor, with what was said, and not after thirty days", async () => {
		const first = await book({ now: () => 1_000 });
		note(first.files, [A, B]);
		first.files.words(WORKER)?.said();
		note(first.files, [A], [], OTHER);
		first.files.sentBack(OTHER, [A]);
		await first.files.written();
		expect((await stat(first.root)).mode & 0o777).toBe(0o700);
		expect(await readdir(first.root)).toEqual(["unsaved.json"]);

		const second = await book({ root: first.root, now: () => 1_000 + 29 * 86_400_000 });
		await second.files.load(signal());
		expect(second.files.of(WORKER)).toEqual([
			{ path: A, kind: "changed", told: true, sentBack: false },
			{ path: B, kind: "changed", told: true, sentBack: false },
		]);
		expect(second.files.of(OTHER)).toEqual([{ path: A, kind: "changed", told: true, sentBack: true }]);
		const third = await book({ root: first.root, now: () => 2_000 + 30 * 86_400_000 });
		await third.files.load(signal());
		expect(third.files.of(WORKER)).toEqual([]);
		expect([first.reports, second.reports, third.reports]).toEqual([[], [], []]);
	});

	it("drops a session nobody has heard of for thirty days while the executor runs on", async () => {
		let now = 1_000;
		const { files } = await book({ now: () => now });
		note(files, [A], [], OTHER);
		await files.written();
		now += 31 * 86_400_000;
		note(files, [B]);
		await files.written();
		expect([files.of(OTHER).length, files.of(WORKER).length]).toEqual([0, 1]);
	});

	it.runIf(process.platform === "linux" && !!process.geteuid?.())(
		"never makes another writer's check of the storage fail, with a storage object of its own",
		async () => {
			const root = await realpath(await mkdtemp(join(tmpdir(), "unsaved-nas-")));
			made.push(root);
			const policy = {
				schema: "qorpera.coding-nas-policy/v1" as const,
				mountPoint: root,
				rootPath: root,
				source: "10.0.0.2:/coding",
				serverAddress: "10.0.0.2",
			};
			const mountInfo = `42 1 0:44 / ${root} rw,nosuid,nodev - nfs4 10.0.0.2:/coding rw,vers=4.1,hard,proto=tcp,addr=10.0.0.2\n`;
			const readMountMetadata = async () => ({ mountInfo, fdInfo: "mnt_id:\t42\n" });
			const storage = () => createCodingNasStorage(policy, { readMountMetadata });
			const [theirs, own] = [storage(), storage()];
			const control = await theirs.prepareControl();
			const failures = async (checks: ReturnType<typeof storage>) => {
				const { files, reports } = await book({
					root: join(control, `folder-${randomUUID()}`),
					assert: (signal) => checks.assertControl(signal),
				});
				let others = 0;
				for (let n = 0; n < 40; n++) {
					note(files, [`docs/${n}.md`]);
					await theirs.assertControl().catch(() => others++);
				}
				await files.written();
				return others + reports.length;
			};
			expect(await failures(own)).toBe(0);
			expect(await failures(theirs)).toBeGreaterThan(0);
		},
	);

	it("leaves nothing of a write that failed, and sweeps what a stopped one left", async () => {
		const first = await book();
		note(first.files, [A]);
		await first.files.written();
		await writeFile(join(first.root, `.write-${randomUUID()}`), "half");
		const second = await book({ root: first.root });
		await second.files.load(signal());
		expect(await readdir(first.root)).toEqual(["unsaved.json"]);
		expect(second.files.of(WORKER)).toHaveLength(1);
		await rm(join(first.root, "unsaved.json"));
		await mkdir(join(first.root, "unsaved.json", "in the way"), { recursive: true });
		note(second.files, [B]);
		await second.files.written();
		expect(second.reports).toEqual([
			{ event: "coding-unsaved-files", step: "store", state: "failed", code: "UNAVAILABLE" },
		]);
		expect(await readdir(first.root)).toEqual(["unsaved.json"]);
	});

	it("goes on in memory when it cannot be kept or read, and says so without a path", async () => {
		const fresh = await book();
		await fresh.files.load(signal());
		expect(fresh.reports).toEqual([]);
		note(fresh.files, [A]);
		await fresh.files.written();
		await writeFile(join(fresh.root, "unsaved.json"), "{", { mode: 0o600 });
		const broken = await book({ root: fresh.root });
		await broken.files.load(signal());
		const away = await book({ root: "/proc/nowhere/folder-unsaved" });
		note(away.files, [A]);
		await away.files.written();
		expect(away.files.words(WORKER)?.text).toContain(A);
		expect([...broken.reports, ...away.reports]).toEqual([
			{ event: "coding-unsaved-files", step: "load", state: "failed", code: "UNAVAILABLE" },
			{ event: "coding-unsaved-files", step: "store", state: "failed", code: "UNAVAILABLE" },
		]);
	});

	it("says once which files main has changed, and remembers the move", async () => {
		const first = await book();
		const to = "b".repeat(40);
		first.files.moved(WORKER, [{ to, paths: [A, B] }]);
		const words = first.files.words(WORKER);
		expect(words?.text).toBe(
			`Qorpera: main has changed 2 files in your checkout since you last worked in it: "/company/${A}", "/company/${B}". Read each of them again before you write it: text you write over them unread takes the other change back.\n`,
		);
		note(first.files, [], [A]);
		denies(first.files, []);
		expect(first.files.words(WORKER)?.text).toBe(words?.text);
		words?.said();
		first.files.moved(WORKER, [{ to, paths: [A, B] }]);
		expect(first.files.words(WORKER)).toBeUndefined();
		expect(first.files.of(WORKER)).toEqual([]);
		await first.files.written();
		const second = await book({ root: first.root });
		await second.files.load(signal());
		expect([second.files.knowsMove(WORKER, to), second.files.knowsMove(OTHER, to)]).toEqual([true, false]);
		expect([second.files.moveSentBack(WORKER, to), second.files.moveSentBack(WORKER, to)]).toEqual([false, true]);
		await second.files.written();
		const third = await book({ root: first.root });
		await third.files.load(signal());
		expect(third.files.moveSentBack(WORKER, to)).toBe(true);
	});

	it("writes a refusal down though main has changed more files than it holds", async () => {
		const { files } = await book();
		const to = "b".repeat(40);
		files.moved(WORKER, [{ to, paths: Array.from({ length: 300 }, (_, n) => `${A}${n}`) }]);
		expect(files.of(WORKER)).toHaveLength(200);
		expect(files.note(WORKER, { conflicts: [B], denied: ["CLAUDE.md"], saved: [], whole: true })).toBe(true);
		expect(files.of(WORKER)).toHaveLength(200);
	});

	it("remembers where each checkout stood, also when nothing else is known of the session", async () => {
		const first = await book();
		first.files.stands(WORKER, "code/a/shop/worktrees/w", "a".repeat(40));
		first.files.stands(WORKER, "code/a/portal/worktrees/w", "b".repeat(40));
		first.files.stands(WORKER, "code/a/shop/worktrees/w", "c".repeat(40));
		first.files.stands(WORKER, "code/a/desk/worktrees/w", "d".repeat(40));
		first.files.stands(WORKER, "code/a/desk/worktrees/w", null);
		note(first.files, [A]);
		note(first.files, [], [A]);
		await first.files.written();
		const second = await book({ root: first.root });
		await second.files.load(signal());
		expect(
			["shop", "portal", "desk"].map((name) => second.files.stood(WORKER, `code/a/${name}/worktrees/w`)),
		).toEqual(["c".repeat(40), "b".repeat(40), undefined]);
	});

	it("keeps a refusal above main's change of the same file, and no more than twenty moves", async () => {
		const { files } = await book();
		note(files, [A]);
		const to = (n: number) => n.toString(16).padStart(40, "0");
		files.moved(
			WORKER,
			Array.from({ length: 25 }, (_, n) => ({ to: to(n), paths: [A] })),
		);
		expect(files.of(WORKER).map((file) => file.kind)).toEqual(["changed"]);
		expect([files.knowsMove(WORKER, to(4)), files.knowsMove(WORKER, to(5))]).toEqual([false, true]);
	});

	it("tells work that comes back which text stands where", () => {
		const head = "a".repeat(40);
		const both = new CodingFilesUnsaved(head, { committed: [A], lost: [B] }).summary;
		expect(both).toContain("Not handed in yet. Somebody else has changed files you wrote since you last read them.");
		expect(both).toContain(`Your text of "/company/${A}" is in your commit aaaaaaaaaaaa and would replace theirs`);
		expect(both).toContain(`Your text of "/company/${B}" was not saved, and it is not in your commit either`);
		expect(both).toContain("put both texts together and commit. Then hand the work in again.");
		expect(new CodingFilesUnsaved(head, { committed: [A], lost: [] }).summary).not.toContain("either");
		const main = new CodingFilesUnsaved(head, { committed: [], lost: [], missing: [A] }).summary;
		expect(main).toContain(
			`Main has changed "/company/${A}", and your commit aaaaaaaaaaaa does not hold that change`,
		);
		expect(main).not.toContain("Somebody else");
		expect(both).not.toContain("[code=");
	});

	it("says of a file for members that it was not saved and where its text belongs, once however often it is refused", async () => {
		const { files } = await book();
		denies(files, ["CLAUDE.md"]);
		const words = files.words(WORKER);
		expect(words?.text).toBe(
			'Qorpera: "/company/CLAUDE.md" was not saved: this file is for members of the company. Only your machine shows your text, so reading it again tells you nothing. Put the text in a question to a member (ask_member in a thread, coding_ask otherwise).\n',
		);
		words?.said();
		denies(files, ["CLAUDE.md"]);
		expect(files.words(WORKER)).toBeUndefined();
		denies(files, []);
		expect(files.of(WORKER)).toEqual([]);
		denies(files, ["CLAUDE.md"]);
		expect(files.words(WORKER)?.text).toBe(words?.text);
	});

	it("keeps what it said of such a file when a save was refused whole or its report may be cut", async () => {
		const { files } = await book();
		denies(files, ["CLAUDE.md"]);
		files.words(WORKER)?.said();
		denies(files, [], false);
		denies(files, ["CLAUDE.md"]);
		expect(files.of(WORKER)).toEqual([{ path: "CLAUDE.md", kind: "members", told: true, sentBack: false }]);
	});

	it("names only the top of a folder, and both kinds side by side", async () => {
		const { files } = await book();
		note(files, [A]);
		denies(files, [".claude/skills/a/SKILL.md", ".claude/settings.json", ".claude", ".claudette", "AGENTS.md"]);
		expect(files.of(WORKER).map(({ path, kind }) => `${kind} ${path}`)).toEqual([
			`changed ${A}`,
			"members-folder .claude",
			"members .claudette",
			"members AGENTS.md",
		]);
		const text = files.words(WORKER)?.text ?? "";
		expect(text.split("\n")).toHaveLength(3);
		expect(text).toContain(`a file you wrote was not saved: "/company/${A}".`);
		expect(text).toContain(
			'Qorpera: "/company/.claudette", "/company/AGENTS.md" were not saved: these files are for members',
		);
		expect(text).toContain(
			'"/company/.claude" was not saved with everything in it, because something in there is for members',
		);
	});

	it("says of a new folder that everything in it was left out, and to save the rest without it", async () => {
		const { files } = await book();
		const moved = ["moved/fine.md", "moved", "moved/CLAUDE.md"];
		denies(files, moved);
		const words = files.words(WORKER);
		expect(words?.text).toBe(
			'Qorpera: "/company/moved" was not saved with everything in it, because something in there is for members of the company. Save the rest in a new folder without that. Only your machine shows your text, so reading it again tells you nothing. Put the text in a question to a member (ask_member in a thread, coding_ask otherwise).\n',
		);
		words?.said();
		denies(files, [...moved].reverse());
		expect(files.words(WORKER)).toBeUndefined();
		await files.written();
	});

	it("is read back with its kind, and a kind it does not know is passed over", async () => {
		const first = await book();
		note(first.files, [A]);
		denies(first.files, ["CLAUDE.md", "moved", "moved/a.md"]);
		await first.files.written();
		const second = await book({ root: first.root });
		await second.files.load(signal());
		expect(second.files.of(WORKER).map((file) => file.kind)).toEqual(["changed", "members", "members-folder"]);
		const kept = join(first.root, "unsaved.json");
		await writeFile(kept, (await readFile(kept, "utf8")).replace('"kind":"changed"', '"kind":"newer"'), {
			mode: 0o600,
		});
		const third = await book({ root: first.root });
		await third.files.load(signal());
		expect(third.files.of(WORKER).map((file) => file.kind)).toEqual(["members", "members-folder"]);
	});

	it("asks to take such a file out of the work when it lies in a checkout", async () => {
		const { files } = await book();
		denies(files, ["CLAUDE.md"]);
		expect(files.words(WORKER)?.text).not.toContain("handed in");
		denies(files, ["CLAUDE.md", `code/company/desk/worktrees/${WORKER}/AGENTS.md`]);
		expect(files.words(WORKER)?.text).toContain("out of your commits: until then nothing can be handed in.");
	});

	it("gives work back for files for members without a word of somebody else's change", () => {
		const { summary } = new CodingFilesUnsaved("a".repeat(40), {
			committed: [],
			lost: [],
			members: [member("CLAUDE.md")],
		});
		expect(summary).toMatch(/^Not handed in yet\. "\/company\/CLAUDE\.md" was not saved: this file is for members/);
		expect(summary).not.toContain("Somebody else");
		expect(summary).not.toContain("checkout");
		expect(summary).toContain("it comes back only this once");
		expect(summary).not.toContain("[code=");
	});

	it("keeps room for what to do next, however long the paths are", () => {
		const long = Array.from({ length: 5 }, (_, n) => `code/surfaces/shop/worktrees/${WORKER}/${n}${"x".repeat(700)}`);
		const { summary } = new CodingFilesUnsaved("a".repeat(40), {
			committed: long,
			lost: long,
			members: long.map(member),
		});
		expect(Buffer.byteLength(summary)).toBeLessThan(4000);
		expect(summary).toContain("and 4 more, which your next commands name");
		expect(summary).toContain("hand the work in again");
	});
});

describe("the words in a command's output", () => {
	const event = (method: string, processId: string, extra: Record<string, unknown> = {}) =>
		JSON.stringify({ method, params: { processId, ...extra } });
	async function shown(lines: string[], files: CodingUnsavedFiles) {
		async function* given() {
			yield* lines;
		}
		const out: string[] = [];
		for await (const line of withUnsavedWords(given(), () => files.words(WORKER))) out.push(line);
		return out;
	}

	it("come right before a command ends, once, and with no output of one that runs on", async () => {
		const { files } = await book();
		note(files, [A]);
		const lines = [
			event("process/output", "server", { stream: "stdout", chunk: "aGk=" }),
			event("process/exited", "one", { exitCode: 0 }),
			event("process/closed", "one"),
			event("process/exited", "two", { exitCode: 0 }),
		];
		const out = await shown(lines, files);
		expect(out.filter((line) => !lines.includes(line))).toHaveLength(1);
		const { method, params } = JSON.parse(out[1] ?? "");
		expect([method, params.processId, params.stream]).toEqual(["process/output", "one", "stderr"]);
		expect(Buffer.from(params.chunk, "base64").toString()).toContain(`"/company/${A}"`);
		expect(out.filter((_, at) => at !== 1)).toEqual(lines);
		expect(files.of(WORKER)).toEqual([{ path: A, kind: "changed", told: true, sentBack: false }]);
	});

	it("wait for a line that is a command's end, whatever a command prints", async () => {
		const { files } = await book();
		note(files, [A]);
		const lines = [
			'{"note":"process/exited"}',
			'not json "process/exited"',
			event("process/output", "process/exited", { stream: "stdout", chunk: "aGk=" }),
			event("process/exited", "one").replace('"one"', "7"),
		];
		expect(await shown(lines, files)).toEqual(lines);
		expect(files.words(WORKER)).toBeDefined();
	});
});

describe("a boundary that left only such files", () => {
	const viewId = randomUUID();
	const of = (view: Record<string, unknown>, reads = "released") =>
		({
			machine: randomUUID(),
			reads,
			views: [
				{ viewId: randomUUID(), unsaved: 4 },
				{ viewId, recorded: true, ...view },
			],
		}) as CodingFolderBoundary;
	it.each([
		[of({ unsaved: 2, conflicts: 2 }), "pass"],
		[of({ unsaved: 2, conflicts: 1 }), undefined],
		[of({ unsaved: 2, denied: 2 }), "pass"],
		[of({ unsaved: 3, conflicts: 1, denied: 2 }), "pass"],
		[of({ unsaved: 3, conflicts: 1, denied: 2, deniedInCheckouts: 1 }), "blocked"],
		[of({ unsaved: 3, denied: 2, deniedInCheckouts: 2 }), undefined],
		[of({ unsaved: 2, conflicts: 2, recorded: undefined }), undefined],
		[of({ unsaved: 1 }), undefined],
		[of({ unsaved: 0 }), undefined],
		[of({ unsaved: 1, conflicts: 1, refused: "stopped" }), undefined],
		[of({ error: "BUSY" }), undefined],
		[of({ unsaved: 1, conflicts: 1 }, "unproven"), undefined],
	])("%#", (boundary, told) => {
		expect(codingFolderToldFiles(boundary, viewId)).toBe(told);
		expect(codingFolderToldFiles(boundary, undefined)).toBeUndefined();
	});
});
