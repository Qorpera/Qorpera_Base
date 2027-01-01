import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThreadCheckout } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeHostJobFailure } from "../src/code-host-jobs.ts";
import { CodeHostRepositories } from "../src/code-host-repositories.ts";
import { holdHandedIn, parseThreadClaim, parseThreadHandInsToCheck } from "../src/coding-thread-repositories.ts";
import { company, kept, thing } from "./helpers/thread-company.ts";

let world: Awaited<ReturnType<typeof company>>;
beforeEach(async () => {
	world = await company();
});
afterEach(() => world.remove());

const website = thing("website"),
	app = thing("app");

describe("a thread's things before its round", { timeout: 120_000 }, () => {
	it("checks each out on main, in one place for one worker, and finds them there again in one job", async () => {
		const [site, app1] = [await world.start("website"), await world.start("app")];
		const one = world.worker(),
			two = world.worker();
		const first = await one.checkOut([website, { ...app, subpath: "web" }]);
		expect(first).toEqual([
			{
				surfaceId: website.surfaceId,
				path: `/company/code/example/website/worktrees/${one.workerId}`,
				mainSha: site,
				headSha: site,
				behindMain: 0,
				stillHolds: null,
			},
			{
				surfaceId: app.surfaceId,
				path: `/company/code/example/app/worktrees/${one.workerId}/web`,
				mainSha: app1,
				headSha: app1,
				behindMain: 0,
				stillHolds: null,
			},
		]);
		await two.checkOut([website, app]);
		expect(await one.git("website", "symbolic-ref", "HEAD")).toBe(`refs/heads/qorpera/coding/${one.workerId}`);
		expect(await two.git("website", "symbolic-ref", "HEAD")).toBe(`refs/heads/qorpera/coding/${two.workerId}`);

		world.jobs.length = 0;
		world.commands.length = 0;
		world.flying.most = 0;
		expect(await one.checkOut([website, { ...app, subpath: "web" }])).toEqual(first);
		expect(world.jobs).toEqual(["saved"]);
		expect(world.commands.length).toBeLessThanOrEqual(2 * 7);
		expect(world.flying.most).toBe(2);
	});

	it("brings what has no work of its own up to main, and leaves and counts the rest", async () => {
		await world.start("website");
		const other = world.worker(),
			clean = world.worker(),
			dirty = world.worker(),
			own = world.worker(),
			waiting = world.worker();
		for (const each of [other, clean, dirty, own, waiting]) await each.checkOut([website]);
		await dirty.write("website", "notes.txt", "half a thought\n");
		const ownHead = await own.commit("website", "own.txt", "mine\n");
		const was = await world.main("website");
		for (const file of ["a.txt", "b.txt"]) {
			const parent = await other.git("website", "rev-parse", "HEAD");
			await world.land("website", parent, await other.commit("website", file, `${file}\n`));
		}
		const now = await world.main("website");

		const stood = { mainSha: now, headSha: now, behindMain: 0 };
		expect((await clean.checkOut([website]))[0]).toMatchObject(stood);
		expect(await clean.read("website", "b.txt")).toBe("b.txt\n");
		expect(await clean.git("website", "status", "--porcelain")).toBe("");
		expect((await dirty.checkOut([website]))[0]).toMatchObject({ mainSha: now, headSha: was, behindMain: 2 });
		expect(await dirty.read("website", "notes.txt")).toBe("half a thought\n");
		expect((await own.checkOut([website]))[0]).toMatchObject({ mainSha: now, headSha: ownHead, behindMain: 2 });
		expect((await waiting.checkOut([{ ...website, recorded: true }]))[0]).toMatchObject({
			headSha: was,
			behindMain: 2,
		});
		expect((await waiting.checkOut([website], async () => false))[0]).toMatchObject({ headSha: was, behindMain: 2 });
		expect((await waiting.checkOut([website]))[0]).toMatchObject(stood);
	});

	it("goes on from main once its own work has landed as another commit, and keeps what has not", async () => {
		await world.start("website");
		const one = world.worker(),
			both = world.worker();
		await one.checkOut([website]);
		await both.checkOut([website]);
		const from = await one.git("website", "rev-parse", "HEAD");
		await one.commit("website", "price.txt", "12\n");
		const head = await one.commit("website", "price.txt", "14\n");
		await both.git("website", "merge", "--quiet", "--ff-only", head);
		const more = await both.commit("website", "hours.txt", "9 to 5\n");
		await world.land("website", from, head);
		const now = await world.main("website");
		expect(now).not.toBe(head);
		expect((await one.checkOut([website]))[0]).toMatchObject({ mainSha: now, headSha: now, behindMain: 0 });
		expect((await both.checkOut([website]))[0]).toMatchObject({ mainSha: now, headSha: more, behindMain: 1 });
		expect(await both.read("website", "hours.txt")).toBe("9 to 5\n");
	});

	it("puts a checkout that was tidied away back where its branch was", async () => {
		await world.start("website");
		const one = world.worker();
		await one.checkOut([website]);
		const head = await one.commit("website", "own.txt", "mine\n");
		await rm(one.at("website"), { recursive: true });
		expect((await one.checkOut([website]))[0]).toMatchObject({ headSha: head, behindMain: 0 });
		expect(await one.read("website", "own.txt")).toBe("mine\n");
	});

	it("says in plain words what could not be checked out, and the others are there all the same", async () => {
		await world.start("website");
		await world.start("restoring");
		const one = world.worker();
		await writeFile(join(world.area("restoring"), "restoring.json"), "{}\n");
		const gone = thing("gone"),
			restoring = thing("restoring"),
			elsewhere = thing("elsewhere", { repository: { ...kept("elsewhere"), host: "github.com" } });
		const out = await one.checkOut([gone, restoring, elsewhere, website]);
		expect(out).toEqual([
			{
				surfaceId: gone.surfaceId,
				says: "Its repository is gone from the company's folder. Nothing was made in its place. Somebody has to restore it from its copy first.",
			},
			{
				surfaceId: restoring.surfaceId,
				says: "Its repository is being restored from its copy. Nothing was changed; a later round finds it there again.",
			},
			{
				surfaceId: elsewhere.surfaceId,
				says: "Its repository is kept on GitHub. A thread works only in repositories that Qorpera keeps.",
			},
			expect.objectContaining({ surfaceId: website.surfaceId, behindMain: 0 }),
		]);
		await expect(world.bare("gone", "rev-parse", "HEAD")).rejects.toThrow();
	});

	it("makes the first repository only for a thing that was never started", async () => {
		const one = world.worker(),
			two = world.worker();
		const fresh = thing("fresh", { started: false, title: "Fresh" });
		const [made] = (await one.checkOut([fresh])) as readonly ThreadCheckout[];
		expect(made).toMatchObject({ headSha: await world.main("fresh"), behindMain: 0 });
		expect(await one.read("fresh", "index.html")).toContain("Fresh");
		expect((await two.checkOut([fresh]))[0]).toMatchObject({ mainSha: made?.mainSha });
	});

	it("lets one that breaks in the middle cost the others nothing, and leaves nothing half made", async () => {
		for (const name of ["website", "app", "docs"]) await world.start(name);
		const things = [website, app, thing("docs"), thing("gone")];
		const one = world.worker();
		await one.checkOut([website]);
		const head = await one.commit("website", "own.txt", "mine\n");
		world.jobs.length = 0;
		world.broken.on = ({ argv }) => argv.includes("worktree") && argv.some((part) => part.includes("/app/"));
		const first = await one.checkOut(things);
		expect(world.jobs).toEqual(["saved", "thrown away", "saved"]);
		expect(first.map((each) => "says" in each)).toEqual([false, true, false, true]);
		expect(first[1]).toMatchObject({
			says: "It could not be checked out. Nothing was changed; the next round tries again. [code=CODE_HOST_WORKTREE_FAILED]",
		});
		world.jobs.length = 0;
		world.broken.on = ({ argv }) => argv.includes("for-each-ref") && argv.some((part) => part.includes("/docs/"));
		const second = await one.checkOut(things);
		expect(world.jobs).toEqual(["thrown away", "saved", "saved", "thrown away", "thrown away"]);
		expect(second.map((each) => "says" in each)).toEqual([false, false, true, true]);
		world.broken.on = undefined;
		expect((await one.checkOut(things)).map((each) => "says" in each)).toEqual([false, false, false, true]);
		expect(await one.git("website", "rev-parse", "HEAD")).toBe(head);
		await expect(world.bare("gone", "rev-parse", "HEAD")).rejects.toThrow();
	});

	it("asks no further when the company's folder itself is away", async () => {
		for (const name of ["website", "app"]) await world.start(name);
		const one = world.worker();
		let asked = 0;
		const away = new CodeHostRepositories({
			run: async () => {
				asked++;
				throw new CodeHostJobFailure("CODE_HOST_FOLDER_UNAVAILABLE");
			},
		});
		const out = await away.checkOutThings(
			one.session(),
			[website, app],
			async () => true,
			new AbortController().signal,
		);
		expect(out.map((each) => "says" in each)).toEqual([true, true]);
		expect(asked).toBe(2);
	});
});

describe("a thread's hand-ins after its round", { timeout: 120_000 }, () => {
	it("is all the branch has beyond main as it is now, also once main was merged into it", async () => {
		await world.start("website");
		const one = world.worker(),
			other = world.worker();
		await one.checkOut([website]);
		await other.checkOut([website]);
		const from = await one.git("website", "rev-parse", "HEAD");
		const head = await one.commit("website", "price.txt", "12\n14\n");
		expect(await one.handIn("website", head)).toEqual({
			outcome: "staged",
			parentSha: from,
			headSha: head,
			affectedPaths: ["price.txt"],
			diffStats: { filesChanged: 1, additions: 2, deletions: 0 },
		});
		for (let turn = 0; turn < 12; turn++) {
			const parent = await other.git("website", "rev-parse", "HEAD");
			await world.land("website", parent, await other.commit("website", "far.txt", `${turn}\n`));
		}
		expect(await one.handIn("website", head)).toMatchObject({ parentSha: from, affectedPaths: ["price.txt"] });
		await one.git("website", "merge", "--quiet", "--no-edit", "main");
		const merged = await one.git("website", "rev-parse", "HEAD");
		expect(await one.handIn("website", merged)).toMatchObject({
			outcome: "staged",
			parentSha: await world.main("website"),
			headSha: merged,
			affectedPaths: ["price.txt"],
		});
	});

	it("is unchanged when main has it already, under whatever commit, or when there is nothing in it", async () => {
		await world.start("website");
		const one = world.worker();
		await one.checkOut([website]);
		const from = await one.git("website", "rev-parse", "HEAD");
		expect(await one.handIn("website", from)).toEqual({ outcome: "unchanged" });
		await one.git("website", "commit", "--quiet", "--allow-empty", "-m", "Nothing");
		expect(await one.handIn("website", await one.git("website", "rev-parse", "HEAD"))).toEqual({
			outcome: "unchanged",
		});
		await one.commit("website", "price.txt", "12\n");
		const head = await one.commit("website", "price.txt", "14\n");
		await world.land("website", from, head);
		expect(await one.handIn("website", head)).toEqual({ outcome: "unchanged" });
	});

	it("is refused for a repository on GitHub, in words that don't ask to try again", async () => {
		const one = world.worker();
		const session = one.session({ ...kept("website"), host: "github.com" });
		expect(
			await world.repositories.checkHandIn(
				session,
				{ headSha: "a".repeat(40), settled: [] },
				new AbortController().signal,
			),
		).toEqual({
			outcome: "refused",
			says: "The change was not staged for preview. Its repository is kept on GitHub. A thread works only in repositories that Qorpera keeps.",
		});
	});

	it("is refused when the commit is not on the thread's own branch, whosever it is", async () => {
		await world.start("website");
		const one = world.worker(),
			other = world.worker();
		await one.checkOut([website]);
		await other.checkOut([website]);
		const theirs = await other.commit("website", "theirs.txt", "theirs\n");
		const notMine = "the commit handed in is not on this session's own branch";
		await expect(one.handIn("website", theirs)).rejects.toMatchObject({ summary: expect.stringContaining(notMine) });
		await expect(one.handIn("website", "1".repeat(40))).rejects.toMatchObject({
			summary: expect.stringContaining(notMine),
		});
		await one.git("website", "checkout", "--quiet", "--orphan", "alone");
		const alone = await one.commit("website", "alone.txt", "alone\n");
		await one.git("website", "checkout", "--quiet", "-B", `qorpera/coding/${one.workerId}`, alone);
		expect(await one.handIn("website", alone)).toEqual({
			outcome: "refused",
			says: expect.stringContaining("its history has nothing in common with main"),
		});
	});
});

describe("what the database says of a thread", { timeout: 120_000 }, () => {
	const claim = { threadId: website.surfaceId, number: 1, round: 2, things: [website, app] };
	const handIn = {
		handInId: app.surfaceId,
		surfaceId: website.surfaceId,
		repository: kept("website"),
		headSha: "a".repeat(40),
		checks: true,
		settled: [],
	};
	it("is taken as it is, and only when it is whole", () => {
		expect(parseThreadClaim(claim)).toEqual(claim);
		expect(parseThreadHandInsToCheck({ handIns: [handIn] })).toEqual([handIn]);
		expect(parseThreadHandInsToCheck({ handIns: [] })).toEqual([]);
		const parts = Array.from({ length: 200 }, (_, at) => at.toString(16).padStart(40, "0"));
		const ends = { parts, back: ["c".repeat(40)] };
		const bundle = {
			...claim,
			things: [{ ...website, settled: [{ state: "dropped", headSha: "a".repeat(40), ...ends }] }],
		};
		expect(parseThreadClaim(bundle)).toEqual(bundle);
		for (const wrong of [
			{ ...claim, things: Array.from({ length: 9 }, (_, at) => thing(`t${at}`)) },
			{ ...claim, things: [website, website] },
			{ ...claim, round: 0 },
			...["../out", "/abs", "a//b", "a/..", "."].map((subpath) => ({ ...claim, things: [{ ...website, subpath }] })),
			{ ...claim, things: [{ ...website, started: undefined }] },
			{ ...claim, things: [{ ...website, recorded: undefined }] },
			{ ...claim, things: [{ ...website, settled: undefined }] },
			{ ...claim, things: [{ ...website, settled: [{ state: "waiting", headSha: "a".repeat(40) }] }] },
			{ ...claim, things: [{ ...website, settled: [{ state: "landed", headSha: "main" }] }] },
			{
				...claim,
				things: [{ ...website, settled: [{ state: "dropped", headSha: "a".repeat(40), parts: ["main"] }] }],
			},
			{ ...claim, things: [{ ...website, settled: [{ state: "dropped", headSha: "a".repeat(40), back: "main" }] }] },
		])
			expect(() => parseThreadClaim(wrong)).toThrow();
		for (const wrong of [
			{ ...handIn, checks: undefined },
			{ ...handIn, settled: undefined },
			{ ...handIn, headSha: "main" },
			{ ...handIn, handInId: "1" },
		])
			expect(() => parseThreadHandInsToCheck({ handIns: [wrong] })).toThrow();
	});

	it("is held where a hand-in is open, for every thing of that repository, and everywhere when that is not known", () => {
		const both = { ...claim, things: [website, { ...thing("website"), subpath: "web" }, app] };
		const held = (open: Parameters<typeof holdHandedIn>[1]) =>
			holdHandedIn(both, open).things.map((each) => each.recorded);
		expect(held([])).toEqual([false, false, false]);
		expect(held(parseThreadHandInsToCheck({ handIns: [handIn] }))).toEqual([true, true, false]);
		expect(held(null)).toEqual([true, true, true]);
	});
});
