import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ThreadCheckout, ThreadSettled } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codingFolderGitEnvironment } from "../src/coding-host-utils.ts";
import { company, thing } from "./helpers/thread-company.ts";

const exec = promisify(execFile);

let world: Awaited<ReturnType<typeof company>>;
beforeEach(async () => {
	world = await company();
	await world.start("website");
});
afterEach(() => world.remove());

type Worker = ReturnType<typeof world.worker>;
const website = thing("website");
const dropped = (...heads: string[]): ThreadSettled[] => heads.map((headSha) => ({ state: "dropped", headSha }));
const undone = (...heads: string[]): ThreadSettled[] => heads.map((headSha) => ({ state: "undone", headSha }));
const landed = (...heads: string[]): ThreadSettled[] => heads.map((headSha) => ({ state: "landed", headSha }));

const begin = async (): Promise<Worker> => {
	const worker = world.worker();
	await worker.checkOut([website]);
	return worker;
};
const again = async (worker: Worker, settled: readonly ThreadSettled[], recorded = false): Promise<ThreadCheckout> =>
	(await worker.checkOut([{ ...website, settled, recorded }]))[0] as ThreadCheckout;
const beyondMain = async (head: string) =>
	(await world.bare("website", "diff", "--name-only", `main...${head}`)).split("\n").filter(Boolean);
const elsewhere = async (file: string, text: string) => {
	const other = world.worker();
	await other.checkOut([website]);
	const from = await other.git("website", "rev-parse", "HEAD");
	await world.land("website", from, await other.commit("website", file, text));
};
const has = (worker: Worker, file: string) => existsSync(join(worker.at("website"), file));

describe("a no that sticks", { timeout: 120_000 }, () => {
	it("takes the refused work out before the next round, and the next hand-in doesn't hold it", async () => {
		const one = await begin();
		await one.commit("website", "price.txt", "12\n");
		const no = await one.commit("website", "price.txt", "14\n");
		const more = await one.commit("website", "hours.txt", "9 to 5\n");
		expect(await one.handIn("website", more, dropped(no))).toEqual({
			outcome: "refused",
			says: expect.stringMatching(
				/^The change was not staged for preview\. The branch still holds work that was dropped or taken back: .*"price\.txt changes".* git rebase --onto main [0-9a-f]{12}\./,
			),
		});

		const out = await again(one, dropped(no));
		expect(out).toMatchObject({ mainSha: await world.main("website"), behindMain: 0, stillHolds: null });
		expect(has(one, "price.txt")).toBe(false);
		expect(await one.read("website", "hours.txt")).toBe("9 to 5\n");
		expect(await one.git("website", "status", "--porcelain")).toBe("");
		expect(await one.git("website", "rev-parse", "HEAD")).toBe(out.headSha);
		expect(await one.git("website", "log", "-1", "--format=%s")).toBe("hours.txt changes");

		const last = await one.commit("website", "phone.txt", "555\n");
		expect(await one.handIn("website", last, dropped(no))).toMatchObject({
			outcome: "staged",
			parentSha: await world.main("website"),
			affectedPaths: ["hours.txt", "phone.txt"],
		});
		expect(await one.handIn("website", more, dropped(no))).toEqual({
			outcome: "refused",
			says: expect.stringContaining("The branch has moved since"),
		});
	});

	it("goes back to main when nothing came after", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		const main = await world.main("website");
		expect(await again(one, dropped(no))).toMatchObject({ headSha: main, behindMain: 0, stillHolds: null });
		expect(has(one, "price.txt")).toBe(false);
	});

	it("moves nothing while a recorded hand-in from the branch waits, and says what is still inside", async () => {
		const one = await begin();
		const first = await one.commit("website", "a.txt", "a\n");
		const waits = await one.commit("website", "b.txt", "b\n");
		const out = await again(one, undone(first), true);
		expect(out.headSha).toBe(waits);
		expect(out.stillHolds).toContain("because a hand-in from this branch still waits for its answer");
		expect(await again(one, undone(first))).toMatchObject({ stillHolds: null });
	});

	it("finds the older of several, whatever was settled in which order", async () => {
		const one = await begin();
		const first = await one.commit("website", "a.txt", "a\n");
		const second = await one.commit("website", "b.txt", "b\n");
		await one.commit("website", "c.txt", "c\n");
		const out = await again(one, [...undone(first), ...dropped(second)]);
		expect(out.stillHolds).toBeNull();
		expect(await beyondMain(out.headSha)).toEqual(["c.txt"]);
	});

	it("keeps what was settled by hand in a merge, which a rebase would lose", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await one.commit("website", "index.html", "one\nII\nthree\n");
		await elsewhere("index.html", "one\n2\nthree\n");
		await expect(one.git("website", "merge", "--no-edit", "main")).rejects.toThrow();
		expect(await again(one, dropped(no))).toMatchObject({ stillHolds: expect.any(String) });
		expect(await one.git("website", "diff", "--name-only", "--diff-filter=U")).toBe("index.html");
		await one.write("website", "index.html", "one\n2 and II\nthree\n");
		await one.git("website", "add", "index.html");
		await one.git("website", "commit", "--quiet", "--no-edit");
		const before = await one.git("website", "rev-parse", "HEAD");

		const copy = join(world.root, "copy");
		const git = (...args: string[]) =>
			exec("/usr/bin/git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: copy });
		await exec("/usr/bin/git", ["clone", "--quiet", join(world.area("website"), "repo.git"), copy]);
		await git("checkout", "--quiet", "-b", "rebased", before);
		await expect(git("rebase", "--onto", "origin/main", no)).rejects.toThrow();

		const out = await again(one, dropped(no));
		expect(out).toMatchObject({ behindMain: 0, stillHolds: null });
		expect(await one.read("website", "index.html")).toBe("one\n2 and II\nthree\n");
		expect(await beyondMain(out.headSha)).toEqual(["index.html"]);
	});

	it("moves nothing when later work changed the refused lines, and says how to get them out", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		const head = await one.commit("website", "price.txt", "14\n");
		const out = await again(one, dropped(no));
		expect(out).toMatchObject({ headSha: head, behindMain: 0 });
		expect(out.stillHolds).toContain("so nothing was moved. Take it out with: git rebase --onto main");
		expect(await one.read("website", "price.txt")).toBe("14\n");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "refused" });
	});

	it("touches no uncommitted work, says so, and takes it out once that is committed", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await one.write("website", "half.txt", "half a thought\n");
		const out = await again(one, dropped(no));
		expect(out.headSha).toBe(no);
		expect(out.stillHolds).toContain(
			"lies in the checkout, so nothing was moved: finish it, commit it or remove it first",
		);
		const [unsaved] = await one.checkOut([{ ...website, settled: dropped(no) }], async () => false);
		expect(unsaved).toMatchObject({ stillHolds: expect.stringContaining("could not be moved just now") });
		expect(await one.read("website", "half.txt")).toBe("half a thought\n");
		await one.git("website", "add", "half.txt");
		await one.git("website", "commit", "--quiet", "-m", "Half");
		await elsewhere("far.txt", "far\n");
		await one.git("website", "merge", "--quiet", "--no-commit", "--no-ff", "main");
		expect(await again(one, dropped(no))).toMatchObject({
			stillHolds: expect.stringContaining("a merge or rebase that isn't finished"),
		});
		await one.git("website", "merge", "--abort");
		const clean = await again(one, dropped(no));
		expect(clean.stillHolds).toBeNull();
		expect(await beyondMain(clean.headSha)).toEqual(["half.txt"]);
	});

	it("knows the refused work under another name: a rebase, a new message, a cherry-pick", async () => {
		const ways: readonly [string, (worker: Worker, no: string) => Promise<unknown>][] = [
			["rebase", (worker) => worker.git("website", "rebase", "--quiet", "main")],
			["message", (worker) => worker.git("website", "commit", "--quiet", "--amend", "-m", "Something else")],
			[
				"cherry-pick",
				async (worker, no) => {
					await worker.git("website", "reset", "--quiet", "--hard", "main");
					await worker.git("website", "cherry-pick", no);
				},
			],
		];
		for (const [way, rewrite] of ways) {
			const one = await begin();
			const no = await one.commit("website", `${way}.txt`, "12\n");
			await elsewhere(`before-${way}.txt`, "x\n");
			await rewrite(one, no);
			expect(await one.git("website", "rev-parse", "HEAD"), way).not.toBe(no);
			const head = await one.commit("website", "hours.txt", `${way}\n`);
			expect(await one.handIn("website", head, dropped(no)), way).toMatchObject({ outcome: "refused" });
			const out = await again(one, dropped(no));
			expect(out.stillHolds, way).toBeNull();
			expect(await beyondMain(out.headSha), way).toEqual(["hours.txt"]);
		}
	});

	it("reports what was mixed into the refused commit, and throws nothing of it away", async () => {
		const picture = (byte: number) => Buffer.from([0, 1, 2, byte, 0, 255]);
		const ways: readonly [string, (worker: Worker) => Promise<unknown>][] = [
			[
				"amend",
				async (worker) => {
					await worker.write("website", "new.txt", "new\n");
					await worker.git("website", "add", "new.txt");
					await worker.git("website", "commit", "--quiet", "--amend", "--no-edit");
				},
			],
			[
				"picture",
				async (worker) => {
					await writeFile(join(worker.at("website"), "picture.bin"), picture(2));
					await worker.git("website", "commit", "--quiet", "-a", "--amend", "--no-edit");
				},
			],
			[
				"squash",
				async (worker) => {
					await worker.commit("website", "new.txt", "new\n");
					await worker.git("website", "-c", "sequence.editor=sed -i '2s/^pick/fixup/'", "rebase", "-i", "main");
				},
			],
		];
		for (const [way, mix] of ways) {
			const one = await begin();
			await writeFile(join(one.at("website"), "picture.bin"), picture(1));
			await one.git("website", "add", "picture.bin");
			await one.git("website", "commit", "--quiet", "-m", `The picture, ${way}`);
			const no = await one.git("website", "rev-parse", "HEAD");
			await mix(one);
			const head = await one.git("website", "rev-parse", "HEAD");
			expect(head, way).not.toBe(no);
			const out = await again(one, dropped(no));
			expect(out.headSha, way).toBe(head);
			expect(out.stillHolds, way).toContain("Take these commits out");
			expect(await one.handIn("website", head, dropped(no)), way).toMatchObject({ outcome: "refused" });
		}
	});

	it("does so on a branch that has lived long", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await exec(
			"/bin/sh",
			["-c", 'for i in $(seq 150); do git commit -q --allow-empty -m "$(printf "%0500d" "$i")" || exit 1; done'],
			{
				cwd: one.at("website"),
				env: { PATH: "/usr/bin:/bin", HOME: world.root, ...codingFolderGitEnvironment(one.workerId) },
			},
		);
		const head = await one.commit("website", "hours.txt", "9 to 5\n");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "refused" });
		const out = await again(one, dropped(no));
		expect(out.stillHolds).toBeNull();
		expect(await beyondMain(out.headSha)).toEqual(["hours.txt"]);
	});

	it("never takes new work along that lies beneath the refused commit", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await one.git("website", "reset", "--quiet", "--hard", "main");
		await one.commit("website", "beneath.txt", "new\n");
		await one.git("website", "cherry-pick", no);
		const head = await one.commit("website", "above.txt", "new\n");
		const out = await again(one, dropped(no));
		expect(out).toMatchObject({ headSha: head, stillHolds: expect.stringContaining("Take these commits out") });
		expect(await one.read("website", "beneath.txt")).toBe("new\n");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "refused" });
	});

	it("takes the same lines as a new try when they are committed anew", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await again(one, dropped(no));
		await one.write("website", "price.txt", "12\n");
		await one.git("website", "add", "price.txt");
		await one.git("website", "commit", "--quiet", "--date=2030-01-01T00:00:00Z", "-m", "price.txt changes");
		const head = await one.git("website", "rev-parse", "HEAD");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "staged" });
		expect(await again(one, dropped(no))).toMatchObject({ headSha: head, stillHolds: null });
	});

	it("lets a thread that took the work back itself go on", async () => {
		const one = await begin();
		const no = await one.commit("website", "price.txt", "12\n");
		await one.commit("website", "hours.txt", "9 to 5\n");
		await one.git("website", "revert", "--no-edit", no);
		const head = await one.git("website", "rev-parse", "HEAD");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({
			outcome: "staged",
			affectedPaths: ["hours.txt"],
		});
		expect(await again(one, dropped(no))).toMatchObject({ headSha: head, stillHolds: null });
	});
});

describe("work that was taken back after it was in", { timeout: 120_000 }, () => {
	const inAndOut = async (one: Worker, mergeBefore: boolean, mergeAfter: boolean) => {
		const from = await one.git("website", "rev-parse", "HEAD");
		const head = await one.commit("website", "price.txt", "12\n");
		const before = await world.main("website");
		await world.land("website", from, head);
		if (mergeBefore) await one.git("website", "merge", "--quiet", "--no-edit", "main");
		await world.takeBack("website", await world.main("website"), before);
		if (mergeAfter) await one.git("website", "merge", "--quiet", "--no-edit", "main");
		return head;
	};

	it("is no reason to refuse when main was merged in while it was there, nor when it was merged in again after", async () => {
		for (const [before, after] of [
			[true, true],
			[true, false],
		] as const) {
			const one = await begin();
			const head = await inAndOut(one, before, after);
			const mine = await one.commit("website", "hours.txt", `${before} ${after}\n`);
			expect(await one.git("website", "merge-base", "--is-ancestor", head, mine)).toBe("");
			expect(await one.handIn("website", mine, undone(head))).toMatchObject({
				outcome: "staged",
				affectedPaths: ["hours.txt"],
			});
			expect(await again(one, undone(head))).toMatchObject({ headSha: mine, stillHolds: null });
		}
	});

	it("is taken out when the branch would bring it back", async () => {
		for (const after of [false, true]) {
			const one = await begin();
			const head = await inAndOut(one, false, after);
			const mine = await one.commit("website", "hours.txt", `${after}\n`);
			expect(await beyondMain(mine)).toEqual(["hours.txt", "price.txt"]);
			expect(await one.handIn("website", mine, undone(head))).toMatchObject({ outcome: "refused" });
			const out = await again(one, undone(head));
			expect(out.stillHolds).toBeNull();
			expect(await beyondMain(out.headSha)).toEqual(["hours.txt"]);
		}
	});
});

describe("work that is in", { timeout: 120_000 }, () => {
	it("is not handed in a second time", async () => {
		const one = await begin();
		const from = await one.git("website", "rev-parse", "HEAD");
		const head = await one.commit("website", "index.html", "one\n2\nthree\n");
		await world.land("website", from, head);
		const mine = await one.commit("website", "hours.txt", "9 to 5\n");
		expect(await one.handIn("website", mine, landed(head))).toMatchObject({
			outcome: "staged",
			parentSha: head,
			affectedPaths: ["hours.txt"],
		});
		await elsewhere("index.html", "one\nzwei\nthree\n");
		expect(await one.handIn("website", head, landed(head))).toEqual({ outcome: "unchanged" });
		const out = await again(one, landed(head));
		expect(out).toMatchObject({ behindMain: 0, stillHolds: null });
		expect(await one.read("website", "index.html")).toBe("one\nzwei\nthree\n");
		expect(await beyondMain(out.headSha)).toEqual(["hours.txt"]);
	});

	it("leaves the branch alone while a later hand-in of it waits, and never refuses", async () => {
		const one = await begin();
		const from = await one.git("website", "rev-parse", "HEAD");
		const head = await one.commit("website", "price.txt", "12\n");
		await world.land("website", from, head);
		const mine = await one.commit("website", "price.txt", "14\n");
		expect(await again(one, landed(head), true)).toMatchObject({ headSha: mine, behindMain: 1, stillHolds: null });
		expect(await one.handIn("website", mine, landed(head))).toMatchObject({ outcome: "staged", parentSha: head });
	});
});

describe("landed and refused work on one branch", { timeout: 120_000 }, () => {
	it("refuses nothing for what has landed once the thread took out what was dropped on top of it", async () => {
		const ways: readonly [string, (worker: Worker, no: string) => Promise<unknown>][] = [
			["revert", (worker, no) => worker.git("website", "revert", "--no-edit", no)],
			["drop", (worker, no) => worker.git("website", "rebase", "--quiet", "--onto", `${no}~1`, no)],
		];
		for (const [way, takeOut] of ways) {
			const one = await begin();
			const from = await one.git("website", "rev-parse", "HEAD");
			const first = await one.commit("website", `${way}-first.txt`, "1\n");
			await world.land("website", from, first);
			const no = await one.commit("website", `${way}-no.txt`, "no\n");
			const before = await one.commit("website", `${way}-kept.txt`, "2\n");
			const settled = [...dropped(no), ...landed(first)];
			expect(await one.handIn("website", before, settled), way).toEqual({
				outcome: "refused",
				says: expect.not.stringContaining(first.slice(0, 9)),
			});
			await takeOut(one, no);
			const head = await one.git("website", "rev-parse", "HEAD");
			expect(await one.handIn("website", head, settled), way).toMatchObject({
				outcome: "staged",
				parentSha: first,
				affectedPaths: [`${way}-kept.txt`],
			});
			const out = await again(one, settled);
			expect(out.stillHolds, way).toBeNull();
			expect(await beyondMain(out.headSha), way).toEqual([`${way}-kept.txt`]);
		}
	});

	it("gives what two hand-ins share to the one that landed, whichever was made first", async () => {
		for (const [older, newer] of [
			["no", "yes"],
			["yes", "no"],
		] as const) {
			const one = await begin();
			const at = async (file: string, date: string) => {
				await one.write("website", file, `${file}\n`);
				await one.git("website", "add", file);
				await exec("/usr/bin/git", ["commit", "--quiet", "-m", file], {
					cwd: one.at("website"),
					env: {
						PATH: "/usr/bin:/bin",
						HOME: world.root,
						...codingFolderGitEnvironment(one.workerId),
						GIT_AUTHOR_DATE: date,
						GIT_COMMITTER_DATE: date,
					},
				});
				return await one.git("website", "rev-parse", "HEAD");
			};
			const from = await one.git("website", "rev-parse", "HEAD");
			const shared = await at(`${older}-shared.txt`, "2030-01-01T00:00:00Z");
			const heads = { [older]: await at(`${older}-older.txt`, "2030-01-02T00:00:00Z"), [newer]: "" };
			await one.git("website", "reset", "--quiet", "--hard", shared);
			heads[newer] = await at(`${older}-newer.txt`, "2030-01-03T00:00:00Z");
			const { yes, no } = heads as { yes: string; no: string };
			await one.git("website", "reset", "--quiet", "--hard", yes);
			await world.land("website", from, yes);
			const head = await one.commit("website", `${older}-mine.txt`, "mine\n");
			for (const settled of [
				[...landed(yes), ...dropped(no)],
				[...dropped(no), ...landed(yes)],
			])
				expect(await one.handIn("website", head, settled), older).toMatchObject({
					outcome: "staged",
					parentSha: yes,
					affectedPaths: [`${older}-mine.txt`],
				});
			await one.git("website", "merge", "--quiet", "--no-edit", no);
			const both = await one.git("website", "rev-parse", "HEAD");
			expect(await one.handIn("website", both, [...landed(yes), ...dropped(no)]), older).toMatchObject({
				outcome: "refused",
			});
		}
	});

	it("refuses what was taken back although later work on top of it has landed", async () => {
		const one = await begin();
		const from = await one.git("website", "rev-parse", "HEAD");
		const before = await world.main("website");
		const first = await one.commit("website", "first.txt", "1\n");
		await world.land("website", from, first);
		const after = await world.main("website");
		const second = await one.commit("website", "second.txt", "2\n");
		await world.land("website", first, second);
		await world.takeBack("website", after, before);
		const settled = [...landed(second), ...undone(first)];
		const mine = await one.commit("website", "mine.txt", "3\n");
		const refused = await one.handIn("website", mine, settled);
		expect(refused).toEqual({ outcome: "refused", says: expect.stringContaining("first.txt changes") });
		expect(refused).toEqual({ outcome: "refused", says: expect.not.stringContaining("second.txt changes") });

		await one.git("website", "revert", "--no-edit", first);
		const head = await one.git("website", "rev-parse", "HEAD");
		const checked = await one.handIn("website", head, settled);
		expect(checked).toMatchObject({ outcome: "staged", parentSha: second });
		await world.land("website", second, head);
		expect(await world.bare("website", "ls-tree", "--name-only", "main")).toBe("index.html\nmine.txt\nsecond.txt");
	});

	it("refuses nothing for work that was taken back and that the branch has only from main", async () => {
		const one = await begin();
		const from = await one.git("website", "rev-parse", "HEAD");
		const before = await world.main("website");
		const first = await one.commit("website", "first.txt", "1\n");
		await world.land("website", from, first);
		const after = await world.main("website");
		await one.git("website", "merge", "--quiet", "--no-edit", "main");
		const merged = await one.git("website", "rev-parse", "HEAD");
		const second = await one.commit("website", "second.txt", "2\n");
		await world.land("website", merged, second);
		await world.takeBack("website", after, before);
		const mine = await one.commit("website", "mine.txt", "3\n");
		const settled = [...landed(second), ...undone(first)];
		expect(await one.handIn("website", mine, settled)).toMatchObject({
			outcome: "staged",
			parentSha: second,
			affectedPaths: ["mine.txt"],
		});
		await world.land("website", second, mine);
		expect(await world.bare("website", "ls-tree", "--name-only", "main")).toBe("index.html\nmine.txt\nsecond.txt");
	});

	it("still finds the rest when main has come to hold a part of the refused work by itself", async () => {
		const one = await begin();
		await one.commit("website", "a.txt", "a\n");
		const no = await one.commit("website", "b.txt", "b\n");
		await elsewhere("a.txt", "a\n");
		await one.git("website", "merge", "--quiet", "--no-edit", "main");
		const head = await one.commit("website", "hours.txt", "9 to 5\n");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "refused" });
		const out = await again(one, dropped(no));
		expect(await beyondMain(out.headSha)).toEqual(["hours.txt"]);
	});

	it("finds a refused file under a new name", async () => {
		const one = await begin();
		const no = await one.commit("website", "a.txt", "one\ntwo\nthree\nfour\n");
		await one.git("website", "mv", "a.txt", "b.txt");
		await one.git("website", "commit", "--quiet", "-m", "Another name");
		const head = await one.git("website", "rev-parse", "HEAD");
		expect(await one.handIn("website", head, dropped(no))).toMatchObject({ outcome: "refused" });
		expect(await again(one, dropped(no))).toMatchObject({ headSha: head, stillHolds: expect.any(String) });
	});
});

describe("several things in one hand-in, and a no that lets one of them come back", { timeout: 120_000 }, () => {
	const names = ["price.txt", "hours.txt", "phone.txt"] as const;
	const bundle = async (mayComeBack: number | null = 1) => {
		const one = await begin();
		const ends: string[] = [];
		for (const name of names) ends.push(await one.commit("website", name, `${name}\n`));
		const [first, second, last] = ends as [string, string, string];
		const settled: ThreadSettled[] = [
			{
				state: "dropped",
				headSha: last,
				parts: ends.filter((_, at) => at !== mayComeBack),
				back: ends.filter((_, at) => at === mayComeBack),
			},
		];
		return { one, ends: [first, second, last] as const, settled };
	};
	const files = (worker: Worker) => names.filter((file) => has(worker, file));
	const head = (worker: Worker) => worker.git("website", "rev-parse", "HEAD");

	it("lets that one pass alone, and refuses each of the others alone and the whole of them", async () => {
		for (const mayComeBack of [0, 1, 2]) {
			const { one, ends, settled } = await bundle(mayComeBack);
			expect(await one.handIn("website", ends[2], settled), "the whole").toMatchObject({ outcome: "refused" });
			expect(await again(one, settled)).toMatchObject({ stillHolds: null, behindMain: 0 });
			expect(files(one)).toEqual(mayComeBack === 2 ? ["phone.txt"] : []);
			for (const at of [0, 1, 2]) {
				await one.git("website", "reset", "--quiet", "--hard", "main");
				await one.git("website", "cherry-pick", ends[at] as string);
				const alone = await head(one);
				const answer = await one.handIn("website", alone, settled);
				if (at !== mayComeBack) {
					expect(answer, `${at} of ${mayComeBack}`).toMatchObject({
						outcome: "refused",
						says: expect.stringContaining(`${names[at]} changes`),
					});
					continue;
				}
				expect(answer, `${at} of ${mayComeBack}`).toMatchObject({
					outcome: "staged",
					parentSha: await world.main("website"),
					affectedPaths: [names[at]],
				});
				expect(await again(one, settled)).toMatchObject({ headSha: alone, stillHolds: null });
				expect(files(one)).toEqual([names[at]]);
			}
			await one.git("website", "reset", "--quiet", "--hard", "main");
			await one.git("website", "cherry-pick", ...ends);
			expect(await one.handIn("website", await head(one), settled), "the whole again").toMatchObject({
				outcome: "refused",
			});
		}
	});

	it("keeps later work, and what may come back where it stands on what may not", async () => {
		const { one, settled } = await bundle();
		await one.commit("website", "later.txt", "later\n");
		expect(await beyondMain((await again(one, settled)).headSha)).toEqual(["later.txt"]);

		const other = await bundle();
		await other.one.git("website", "reset", "--quiet", "--hard", other.ends[1]);
		await other.one.commit("website", "later.txt", "later too\n");
		const out = await again(other.one, other.settled);
		expect(out.stillHolds).toBeNull();
		expect(await beyondMain(out.headSha)).toEqual(["hours.txt", "later.txt"]);
		expect(await other.one.handIn("website", out.headSha, other.settled)).toMatchObject({ outcome: "staged" });
	});

	it("refuses what came back once it got a no of its own, and all of them when nobody said otherwise", async () => {
		const { one, ends, settled } = await bundle();
		await again(one, settled);
		await one.git("website", "cherry-pick", ends[1]);
		const alone = await head(one);
		const now = [...dropped(alone), ...settled];
		const more = await one.commit("website", "later.txt", "later\n");
		expect(await one.handIn("website", more, now)).toMatchObject({
			outcome: "refused",
			says: expect.stringContaining("hours.txt changes"),
		});
		expect(await beyondMain((await again(one, now)).headSha)).toEqual(["later.txt"]);
		const none = await bundle(null);
		await none.one.git("website", "reset", "--quiet", "--hard", "main");
		await none.one.git("website", "cherry-pick", none.ends[1]);
		const without = none.settled.map(({ state, headSha }) => ({ state, headSha }));
		for (const given of [none.settled, without])
			expect(await none.one.handIn("website", await head(none.one), given)).toMatchObject({ outcome: "refused" });
	});
});

describe("work that was moved and is settled only then", { timeout: 120_000 }, () => {
	it("is still known, so a no to it sticks as well", async () => {
		const one = await begin();
		const first = await one.commit("website", "a.txt", "a\n");
		const waits = await one.commit("website", "b.txt", "b\n");
		const moved = await again(one, undone(first));
		expect(await beyondMain(moved.headSha)).toEqual(["b.txt"]);
		const mine = await one.commit("website", "c.txt", "c\n");
		const settled = [...dropped(waits), ...undone(first)];
		expect(await one.handIn("website", mine, settled)).toMatchObject({ outcome: "refused" });
		const out = await again(one, settled);
		expect(out.stillHolds).toBeNull();
		expect(await beyondMain(out.headSha)).toEqual(["c.txt"]);
	});
});
