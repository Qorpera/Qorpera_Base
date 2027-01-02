import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	ThreadCheckout,
	ThreadCheckoutFailed,
	ThreadClaimedThing,
	ThreadHandInChecked,
	ThreadHandInToCheck,
	ThreadSettled,
} from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCodeArea } from "../src/code-host-jobs.ts";
import { CloudCodingExecutor, type CodingExecutorControl, type CodingExecutorHost } from "../src/coding-executor.ts";
import type { GitCodingSessionClaim } from "../src/coding-folder-repositories.ts";
import { company, HOME, kept, thing } from "./helpers/thread-company.ts";

type Company = Awaited<ReturnType<typeof company>>;
type Worker = ReturnType<Company["worker"]>;

interface Asked extends ThreadHandInToCheck {
	readonly workerId: string;
	checked: ThreadHandInChecked | null;
	stands: "open" | ThreadSettled["state"];
	answers: number;
}

class Threads {
	readonly world: Company;
	readonly things: readonly ThreadClaimedThing[];
	readonly asked: Asked[] = [];
	readonly checkouts: (readonly (ThreadCheckout | ThreadCheckoutFailed)[])[] = [];
	readonly calls: string[] = [];
	readonly #rounds = new Map<string, number>();
	constructor(world: Company, things: readonly ThreadClaimedThing[]) {
		this.world = world;
		this.things = things;
	}

	handIn(worker: Worker, name: string, headSha: string): Asked {
		const { surfaceId } = this.things.find((one) => one.slug === name) as ThreadClaimedThing;
		const asked: Asked = {
			handInId: randomUUID(),
			surfaceId,
			repository: kept(name),
			headSha,
			checks: true,
			workerId: worker.workerId,
			checked: null,
			settled: [],
			stands: "open",
			answers: 0,
		};
		this.asked.push(asked);
		return asked;
	}

	revise(asked: Asked, headSha: string): Asked {
		Object.assign(asked, { headSha, checked: null, answers: 0 });
		return asked;
	}

	async land(asked: Asked): Promise<void> {
		if (asked.checked?.outcome !== "staged") throw new Error("only what was staged lands");
		await this.world.land(asked.repository.name, asked.checked.parentSha, asked.checked.headSha);
		asked.stands = "landed";
	}

	async round(
		worker: Worker,
		works: (checkouts: readonly (ThreadCheckout | ThreadCheckoutFailed)[]) => Promise<void>,
		options: { cut?: AbortController; ends?: "completed" | "failed"; afterAnswer?: () => void } = {},
	): Promise<string> {
		const sequence = (this.#rounds.get(worker.workerId) ?? 0) + 1;
		this.#rounds.set(worker.workerId, sequence);
		const { world } = this;
		const mine = (surfaceId: string) =>
			this.asked.filter((one) => one.workerId === worker.workerId && one.surfaceId === surfaceId).reverse();
		const recorded = (surfaceId: string) =>
			mine(surfaceId).some((one) => one.stands === "open" && one.checked?.outcome === "staged");
		const settled = (surfaceId: string) =>
			mine(surfaceId).flatMap(({ stands, headSha }) => (stands === "open" ? [] : [{ state: stands, headSha }]));
		const claim = worker.claim(sequence);
		const turnId = randomUUID();
		let phase = "preparing",
			jobStatus: string | null = null,
			homeBase = "",
			broke: unknown;
		const control: CodingExecutorControl = {
			call: async (method, args) => {
				this.calls.push(method);
				switch (method) {
					case "qorpera_claim_coding_session":
						return {
							...claim,
							schema: "qorpera.coding-session-claim/v1",
							dispatch: { goal: "It works." },
							thread: {
								threadId: claim.agentId,
								number: 1,
								round: sequence,
								things: this.things.map((one) => ({
									...one,
									recorded: recorded(one.surfaceId),
									settled: settled(one.surfaceId),
								})),
							},
						};
					case "qorpera_heartbeat_coding_session":
						return new Date(Date.now() + 60_000).toISOString();
					case "qorpera_record_coding_progress":
						if (typeof args.p_phase === "string") phase = args.p_phase;
						if (typeof args.p_base_sha === "string") homeBase = args.p_base_sha;
						return {};
					case "qorpera_describe_coding_turn":
						return {
							schema: "qorpera.coding-turn-state/v1",
							workerId: worker.workerId,
							sequence,
							turnId,
							phase,
							workerState: "active",
							jobStatus,
							submission:
								jobStatus === "completed"
									? {
											schema: "qorpera.coding-submission/v1",
											state: "submitted",
											kind: "finish",
											summary: "Done for now.",
											operationKey: "finish",
											headSha: homeBase,
										}
									: null,
						};
					case "qorpera_thread_checked_out":
						this.checkouts.push(args.p_checkouts as readonly (ThreadCheckout | ThreadCheckoutFailed)[]);
						return { recorded: this.things.length };
					case "qorpera_begin_coding_turn":
						phase = "running";
						works(this.checkouts.at(-1) ?? []).then(
							() => {
								jobStatus = options.ends ?? "completed";
							},
							(error: unknown) => {
								broke = error;
								jobStatus = "failed";
							},
						);
						return { workerId: worker.workerId, sequence };
					case "qorpera_thread_hand_ins_to_check":
						return {
							handIns: this.asked
								.filter((one) => one.workerId === worker.workerId && !one.checked)
								.map(({ handInId, surfaceId, repository, headSha, checks }) => ({
									handInId,
									surfaceId,
									repository,
									headSha,
									checks,
									settled: settled(surfaceId),
								})),
						};
					case "qorpera_thread_hand_in_checked": {
						const one = this.asked.find((each) => each.handInId === args.p_hand_in_id) as Asked;
						one.checked ??= args.p_checked as ThreadHandInChecked;
						one.answers++;
						options.afterAnswer?.();
						return { state: one.checked.outcome === "staged" ? "waiting" : one.checked.outcome };
					}
					case "qorpera_complete_coding_turn":
						return { workerId: worker.workerId };
					default:
						throw new Error(`Unexpected call ${method}`);
				}
			},
		};
		const session = (given: typeof claim) => ({ ...worker.session(), claim: given });
		const host: CodingExecutorHost = {
			prepareWorkspace: async (given, _turn, signal) => {
				const home = given as GitCodingSessionClaim;
				const { baseSha } = await world.job((job) => startCodeArea(job, { repository: HOME }));
				await world.repositories.prepare({ ...session(home), baseSha }, signal);
				const checkouts = await world.repositories.checkOutThings(
					session(home),
					given.thread?.things ?? [],
					async () => true,
					signal,
				);
				return { vmId: randomUUID(), baseSha, checkouts };
			},
			handInsSaved: async () => undefined,
			checkHandIn: (given, handIn, _place, signal) =>
				world.repositories.checkHandIn(session({ ...given, repository: handIn.repository }), handIn, signal),
			publish: async () => ({ pullRequest: null, noChange: true }),
			endTurn: () => undefined,
			detachSession: async () => undefined,
			keep: async () => [],
			housekeep: async () => [],
			buildPreview: async () => {
				throw new Error("no preview is built here");
			},
		};
		const executor = new CloudCodingExecutor({ control, host, owner: "test", turnPollMs: 5 });
		const outcome = await executor.runOnce((options.cut ?? new AbortController()).signal);
		if (broke) throw broke;
		return outcome;
	}
}

let world: Company;
beforeEach(async () => {
	world = await company();
	await world.start("website");
	await world.start("app");
});
afterEach(() => world.remove());

const both = () => [thing("website"), thing("app")];
const held = () => {
	let go!: () => void;
	const until = new Promise<void>((resolve) => {
		go = resolve;
	});
	return { until, go };
};
const staged = (asked: Asked) => {
	expect(asked.checked).toMatchObject({ outcome: "staged", headSha: asked.headSha });
	return asked.checked as Extract<ThreadHandInChecked, { outcome: "staged" }>;
};

describe("two threads at once in the same two repositories", { timeout: 120_000 }, () => {
	it("each hands in both things, and all four land with nobody's work in another's", async () => {
		const threads = new Threads(world, both());
		const one = world.worker(),
			two = world.worker();
		const works = (worker: Worker, who: string) => async () => {
			for (const name of ["website", "app"])
				threads.handIn(worker, name, await worker.commit(name, `${who}.txt`, `${who} in ${name}\n`));
		};
		expect(await Promise.all([threads.round(one, works(one, "one")), threads.round(two, works(two, "two"))])).toEqual(
			["completed", "completed"],
		);
		expect(threads.asked).toHaveLength(4);
		for (const asked of threads.asked)
			expect(staged(asked).affectedPaths).toEqual([asked.workerId === one.workerId ? "one.txt" : "two.txt"]);
		const last = threads.calls.lastIndexOf("qorpera_thread_hand_in_checked");
		expect(threads.calls.slice(last)).toContain("qorpera_complete_coding_turn");
		for (const asked of threads.asked) await threads.land(asked);
		for (const name of ["website", "app"])
			for (const who of ["one", "two"])
				expect(await world.bare(name, "show", `main:${who}.txt`)).toBe(`${who} in ${name}`);

		await Promise.all([one, two].map((worker) => threads.round(worker, async () => undefined)));
		for (const out of threads.checkouts.slice(-2))
			expect(
				out.map((each) => ("says" in each ? each.says : [each.headSha === each.mainSha, each.behindMain])),
			).toEqual([
				[true, 0],
				[true, 0],
			]);
	});

	it("loses nothing when one is cut off in the middle, and the other goes on untouched", async () => {
		const threads = new Threads(world, both());
		const one = world.worker(),
			two = world.worker();
		const cut = new AbortController();
		const middle = held();
		let first!: Asked;
		const broken = threads.round(
			one,
			async () => {
				first = threads.handIn(one, "website", await one.commit("website", "one.txt", "one\n"));
				await one.commit("app", "kept.txt", "committed, not handed in\n");
				await one.write("app", "half.txt", "half a thought\n");
				middle.go();
				await new Promise(() => undefined);
			},
			{ cut },
		);
		let second!: Asked;
		const whole = threads.round(two, async () => {
			await middle.until;
			cut.abort(new Error("the node is gone"));
			second = threads.handIn(two, "app", await two.commit("app", "two.txt", "two\n"));
		});
		expect(await Promise.all([broken, whole])).toEqual(["recovery-required", "completed"]);
		expect(first.checked).toBeNull();
		expect(staged(second).affectedPaths).toEqual(["two.txt"]);
		await threads.land(second);

		expect(
			await threads.round(one, async (out) => {
				expect(out).toEqual([
					expect.objectContaining({ headSha: first.headSha, behindMain: 0 }),
					expect.objectContaining({ behindMain: 1 }),
				]);
				expect(await one.read("app", "half.txt")).toBe("half a thought\n");
				expect(await one.read("app", "kept.txt")).toBe("committed, not handed in\n");
				expect(existsSync(join(one.at("app"), "two.txt"))).toBe(false);
			}),
		).toBe("completed");
		expect(staged(first).affectedPaths).toEqual(["one.txt"]);
	});

	it("answers every hand-in once when it dies between two answers", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		const cut = new AbortController();
		await threads.round(
			one,
			async () => {
				for (const name of ["website", "app"])
					threads.handIn(one, name, await one.commit(name, "one.txt", "one\n"));
			},
			{ cut, afterAnswer: () => cut.abort(new Error("the node is gone")) },
		);
		expect(threads.asked.map((asked) => asked.checked?.outcome ?? null)).toEqual(["staged", null]);
		expect(threads.calls).not.toContain("qorpera_complete_coding_turn");
		await threads.round(one, async () => undefined);
		expect(threads.asked.map((asked) => asked.checked?.outcome)).toEqual(["staged", "staged"]);
		expect(threads.asked.map((asked) => asked.answers)).toEqual([1, 1]);
		const second = threads.calls.slice(threads.calls.lastIndexOf("qorpera_claim_coding_session"));
		expect(second.indexOf("qorpera_thread_hand_in_checked")).toBeLessThan(
			second.indexOf("qorpera_begin_coding_turn"),
		);
	});

	it("goes on with the rest when one thing can't be checked out, and finds its work there later", async () => {
		const threads = new Threads(world, both());
		const one = world.worker(),
			two = world.worker();
		let early!: Asked;
		await threads.round(one, async () => {
			early = threads.handIn(one, "app", await one.commit("app", "early.txt", "early\n"));
			await one.write("app", "half.txt", "half a thought\n");
		});
		staged(early);
		const mark = join(world.area("app"), "restoring.json");
		await writeFile(mark, "{}\n");
		await Promise.all(
			[one, two].map((worker) =>
				threads.round(worker, async () => {
					threads.handIn(worker, "website", await worker.commit("website", `${worker.workerId}.txt`, "site\n"));
				}),
			),
		);
		for (const out of threads.checkouts.slice(-2))
			expect(out).toEqual([
				expect.objectContaining({ behindMain: 0 }),
				{
					surfaceId: threads.things[1]?.surfaceId,
					says: expect.stringContaining("is being restored from its copy"),
				},
			]);
		for (const asked of threads.asked.slice(1)) staged(asked);
		await rm(mark);
		await threads.round(one, async (out) => {
			expect(out[1]).toMatchObject({ headSha: early.headSha, behindMain: 0 });
			expect(await one.read("app", "half.txt")).toBe("half a thought\n");
		});
	});

	it("refuses a hand-in whose repository went away during the round, in words, and still ends the round", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		expect(
			await threads.round(one, async () => {
				for (const name of ["app", "website"])
					threads.handIn(one, name, await one.commit(name, "one.txt", "one\n"));
				await writeFile(join(world.area("app"), "restoring.json"), "{}\n");
			}),
		).toBe("completed");
		expect(threads.asked[0]?.checked).toEqual({
			outcome: "refused",
			says: "The change was not staged for preview: the repository is being restored from its copy. A follow-up in a few minutes works.",
		});
		staged(threads.asked[1] as Asked);
	});

	it("leaves a running worker alone when something else lands, and takes both changes along", async () => {
		const threads = new Threads(world, both());
		const one = world.worker(),
			two = world.worker();
		let theirs!: Asked;
		await threads.round(two, async () => {
			theirs = threads.handIn(two, "website", await two.commit("website", "index.html", "one\n2\nthree\n"));
		});
		let mine!: Asked;
		await threads.round(one, async () => {
			await one.commit("website", "one.txt", "one\n");
			await one.write("website", "half.txt", "half a thought\n");
			const before = await one.git("website", "rev-parse", "HEAD");
			await threads.land(theirs);
			expect(await one.git("website", "rev-parse", "HEAD")).toBe(before);
			expect(await one.read("website", "half.txt")).toBe("half a thought\n");
			expect(await one.read("website", "index.html")).toBe("one\ntwo\nthree\n");
			mine = threads.handIn(one, "website", await one.commit("website", "two.txt", "two\n"));
		});
		const was = staged(mine);
		expect(was.affectedPaths).toEqual(["one.txt", "two.txt"]);
		expect(was.parentSha).not.toBe(await world.main("website"));

		let again!: Asked;
		await threads.round(one, async (out) => {
			expect(out[0]).toMatchObject({ headSha: mine.headSha, behindMain: 1 });
			await one.write("website", "index.html", "one\nII\nthree\n");
			await one.git("website", "commit", "--quiet", "-am", "The same line");
			await expect(one.git("website", "merge", "--no-edit", "main")).rejects.toThrow();
			expect(await one.git("website", "diff", "--name-only", "--diff-filter=U")).toBe("index.html");
			await one.write("website", "index.html", "one\n2 and II\nthree\n");
			await one.git("website", "add", "index.html");
			await one.git("website", "commit", "--quiet", "--no-edit");
			again = threads.handIn(one, "website", await one.git("website", "rev-parse", "HEAD"));
		});
		expect(staged(again)).toMatchObject({
			parentSha: await world.main("website"),
			affectedPaths: ["index.html", "one.txt", "two.txt"],
		});
		await threads.land(again);
		expect(await world.bare("website", "show", "main:index.html")).toBe("one\n2 and II\nthree");
		expect(await one.read("website", "half.txt")).toBe("half a thought\n");
	});

	it("keeps what a person said no to out of the next hand-in, also when the no comes in the middle of a round", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		let price!: Asked;
		await threads.round(one, async () => {
			price = threads.handIn(one, "website", await one.commit("website", "price.txt", "12\n"));
			threads.handIn(one, "app", await one.commit("app", "one.txt", "one\n"));
		});
		staged(price);

		let early!: Asked;
		await threads.round(one, async () => {
			await one.commit("website", "hours.txt", "9 to 5\n");
			price.stands = "dropped";
			early = threads.handIn(one, "website", await one.git("website", "rev-parse", "HEAD"));
		});
		expect(early.checked).toMatchObject({
			outcome: "refused",
			says: expect.stringContaining("git rebase --onto main"),
		});

		await threads.round(one, async (out) => {
			expect(out).toEqual([
				expect.objectContaining({ behindMain: 0, stillHolds: null }),
				expect.objectContaining({ headSha: threads.asked[1]?.headSha, stillHolds: null }),
			]);
			expect(existsSync(join(one.at("website"), "price.txt"))).toBe(false);
			threads.revise(early, await one.commit("website", "phone.txt", "555\n"));
		});
		expect(staged(early).affectedPaths).toEqual(["hours.txt", "phone.txt"]);
		await threads.land(early);
		expect(await world.bare("website", "ls-tree", "--name-only", "main")).toBe("hours.txt\nindex.html\nphone.txt");
	});

	it("lands one thing, hands in the next on top of it and revises that, while another thread lands in between", async () => {
		const threads = new Threads(world, both());
		const one = world.worker(),
			two = world.worker();
		let first!: Asked, next!: Asked, theirs!: Asked;
		await threads.round(one, async () => {
			first = threads.handIn(one, "website", await one.commit("website", "first.txt", "1\n"));
		});
		await threads.round(one, async () => {
			await threads.land(first);
			next = threads.handIn(one, "website", await one.commit("website", "next.txt", "2\n"));
		});
		expect(staged(next)).toMatchObject({ parentSha: first.headSha, affectedPaths: ["next.txt"] });

		await threads.round(two, async () => {
			theirs = threads.handIn(two, "website", await two.commit("website", "theirs.txt", "3\n"));
		});
		await threads.land(theirs);

		const waiting = next.headSha;
		await threads.round(one, async (out) => {
			expect(out[0]).toMatchObject({ headSha: waiting, behindMain: 2, stillHolds: null });
			threads.revise(next, await one.commit("website", "next.txt", "two\n"));
		});
		expect(staged(next)).toMatchObject({ parentSha: first.headSha, affectedPaths: ["next.txt"] });
		await threads.land(next);

		await threads.round(one, async (out) => {
			const main = await world.main("website");
			expect(out[0]).toMatchObject({ mainSha: main, headSha: main, behindMain: 0, stillHolds: null });
			for (const [file, text] of [
				["first.txt", "1\n"],
				["next.txt", "two\n"],
				["theirs.txt", "3\n"],
			] as const)
				expect(await one.read("website", file)).toBe(text);
			next = threads.handIn(one, "website", await one.commit("website", "last.txt", "4\n"));
		});
		expect(staged(next).affectedPaths).toEqual(["last.txt"]);
	});

	it("lets a thread get out by itself when what its waiting hand-in stands on is taken back", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		let first!: Asked, waits!: Asked;
		await threads.round(one, async () => {
			first = threads.handIn(one, "website", await one.commit("website", "first.txt", "1\n"));
		});
		const before = await world.main("website");
		await threads.round(one, async () => {
			await threads.land(first);
			waits = threads.handIn(one, "website", await one.commit("website", "next.txt", "2\n"));
		});
		expect(staged(waits).parentSha).toBe(first.headSha);
		await world.takeBack("website", await world.main("website"), before);
		first.stands = "undone";

		await threads.round(one, async (out) => {
			expect(out[0]).toMatchObject({
				headSha: waits.headSha,
				stillHolds: expect.stringContaining("a hand-in from this branch still waits for its answer"),
			});
			threads.revise(waits, await one.commit("website", "next.txt", "two\n"));
		});
		const says = waits.checked?.outcome === "refused" ? waits.checked.says : "";
		const command = /git (rebase --onto main [0-9a-f]+)/.exec(says)?.[1] as string;
		await threads.round(one, async () => {
			await one.git("website", ...command.split(" "));
			threads.revise(waits, await one.git("website", "rev-parse", "HEAD"));
		});
		expect(staged(waits)).toMatchObject({ parentSha: await world.main("website"), affectedPaths: ["next.txt"] });
	});

	it("checks a hand-in that a dead process left open on the branch it was made on, and moves the branch after", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		let first!: Asked, open!: Asked;
		await threads.round(one, async () => {
			first = threads.handIn(one, "website", await one.commit("website", "first.txt", "1\n"));
			threads.handIn(one, "app", await one.commit("app", "no.txt", "no\n"));
		});
		const cut = new AbortController();
		await threads.round(
			one,
			async () => {
				await threads.land(first);
				Object.assign(threads.asked[1] as Asked, { stands: "dropped" });
				open = threads.handIn(one, "website", await one.commit("website", "next.txt", "2\n"));
				cut.abort(new Error("the node is gone"));
			},
			{ cut },
		);
		expect(open.checked).toBeNull();

		await threads.round(one, async (out) => {
			expect(out[0]).toMatchObject({ headSha: open.headSha, stillHolds: null });
			expect(staged(open)).toMatchObject({ parentSha: first.headSha, affectedPaths: ["next.txt"] });
			expect(out[1]).toMatchObject({ headSha: await world.main("app"), behindMain: 0 });
		});
		await threads.land(open);
		await threads.round(one, async (out) => {
			expect(out[0]).toMatchObject({ headSha: await world.main("website"), behindMain: 0 });
		});
	});

	it("answers what was handed in before a run that failed", async () => {
		const threads = new Threads(world, both());
		const one = world.worker();
		expect(
			await threads.round(
				one,
				async () => {
					threads.handIn(one, "website", await one.commit("website", "one.txt", "one\n"));
				},
				{ ends: "failed" },
			),
		).toBe("failed");
		staged(threads.asked[0] as Asked);
	});
});
