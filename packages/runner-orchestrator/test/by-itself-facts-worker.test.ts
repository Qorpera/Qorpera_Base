import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { COULD_NOT_BE_KEPT } from "../src/built-file-judge.ts";
import { readBuiltFile } from "../src/built-file-page.ts";
import type { BuiltFileReader, BuiltFileReading } from "../src/built-file-reader.ts";
import {
	BuiltFactsKeeper,
	BY_ITSELF_FACTS_RPCS,
	ByItselfFactsWorker,
	memoryLeftForAReading,
	piecesOf,
	readingOf,
} from "../src/by-itself-facts-worker.ts";
import type { CommitDifference } from "../src/code-host-differences.ts";
import { type CodeHostJob, CodeHostRefusal } from "../src/code-host-jobs.ts";

const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");
const bytes = (text: string) => new TextEncoder().encode(text);
const signal = new AbortController().signal;
const PAGE =
	'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bikes</title><link rel="stylesheet" href="/style.css"></head><body><p>Bikes for the city</p></body></html>';

const COMPANY = randomUUID();

function gate() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve: () => resolve() };
}

function store(options: { named?: boolean } = {}) {
	const kept = new Map<string, unknown[]>();
	const calls: { method: string; args: Record<string, unknown> }[] = [];
	const said: Record<string, unknown>[] = [];
	const state: { built: Record<string, unknown>; asks: unknown[]; fails: string | null } = {
		built: {},
		asks: [],
		fails: null,
	};
	const call = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
		calls.push({ method, args });
		expect(BY_ITSELF_FACTS_RPCS).toContain(method);
		if (state.fails === method) throw new Error("the line is down");
		if (method === "qorpera_by_itself_upkeep") return { companies: options.named === false ? [] : [COMPANY] };
		if (method === "qorpera_by_itself_to_read")
			return { read: options.named === false ? [] : (args.p_sha256 as string[]).filter((one) => !kept.has(one)) };
		if (method === "qorpera_by_itself_keeps") {
			const pieces = kept.get(args.p_sha256 as string) ?? [];
			pieces[(args.p_piece as number) - 1] = JSON.parse(JSON.stringify(args.p_held));
			kept.set(args.p_sha256 as string, pieces);
			return { kept: true };
		}
		if (method === "qorpera_by_itself_to_ask") return { asks: state.asks };
		if (method === "qorpera_by_itself_built") return state.built;
		if (method === "qorpera_by_itself_facts") {
			const pieces = kept.get(args.p_sha256 as string);
			return pieces ? { pieces: pieces.length, held: pieces[(args.p_piece as number) - 1] } : {};
		}
		said.push(args);
		return { taken: true };
	};
	return { kept, calls, said, state, control: { call } };
}

const plainReader: BuiltFileReader = async (files) =>
	new Map(
		files.map(({ path, sha256, content }): [string, BuiltFileReading] => [sha256, readBuiltFile(path, content)]),
	);

const site = (files: Record<string, string>) => ({
	files: Object.fromEntries(
		Object.entries(files).map(([path, text]) => [
			path,
			{ sha256: shaOf(text), bytes: text.length, content_type: "", immutable: false },
		]),
	),
	redirects: [],
	headers: [],
	spa_fallback: null,
	not_found_page: null,
});

function keeperOf(at: Pick<ReturnType<typeof store>, "control">, reader = plainReader, hasRoom = async () => true) {
	const events: Record<string, unknown>[] = [];
	const asked: string[][] = [];
	const keeper = new BuiltFactsKeeper({ control: at.control, reader, report: (event) => events.push(event), hasRoom });
	const builds = (files: Record<string, string>, over: { bytes?: number; companyId?: string } = {}) => {
		const manifest = site(files);
		return keeper.take(
			{
				buildId: randomUUID(),
				companyId: over.companyId ?? COMPANY,
				manifest: {
					...manifest,
					files: Object.fromEntries(
						Object.entries(manifest.files).map(([path, one]) => [
							path,
							{ ...one, bytes: over.bytes ?? one.bytes },
						]),
					),
				},
				read: async (paths) => {
					asked.push([...paths]);
					return new Map(paths.map((path) => [path, bytes(files[path] ?? "")]));
				},
			},
			signal,
		);
	};
	return { keeper, events, asked, builds };
}

async function built(
	at: Pick<ReturnType<typeof store>, "control">,
	files: Record<string, string>,
	reader = plainReader,
) {
	const { keeper, events, asked, builds } = keeperOf(at, reader);
	await keeper.upkeep(signal);
	await builds(files);
	await keeper.settled();
	return { events, asked };
}

describe("what is kept of a built page", () => {
	it("reads each file once, and no picture", async () => {
		const at = store();
		const files = { "index.html": PAGE, "style.css": "p{color:#123}", "bike.png": "picture", "again.html": PAGE };
		const { keeper, asked, builds } = keeperOf(at);
		await keeper.upkeep(signal);
		await builds(files);
		await keeper.settled();
		expect([...at.kept.keys()].sort()).toEqual([shaOf(PAGE), shaOf("p{color:#123}")].sort());
		await builds({ ...files, "style.css": "p{color:#456}" });
		await keeper.settled();
		await builds(files);
		await keeper.settled();
		expect(asked).toEqual([["index.html", "style.css"], ["style.css"]]);
		expect(at.calls.filter((call) => call.method === "qorpera_by_itself_to_read")).toHaveLength(3);
		at.kept.delete(shaOf(PAGE));
		for (let build = 0; build < 2; build += 1) {
			await builds(files);
			await keeper.settled();
		}
		expect(asked[2]).toEqual(["index.html"]);
		expect(at.kept.has(shaOf(PAGE))).toBe(true);
	});

	it("does not ask, or read, for a company that is not named", async () => {
		const at = store({ named: false });
		const { keeper, asked, events, builds } = keeperOf(at);
		await builds({ "index.html": PAGE });
		await keeper.upkeep(signal);
		await builds({ "index.html": PAGE });
		const named = keeperOf(store());
		await named.keeper.upkeep(signal);
		await named.builds({ "index.html": PAGE }, { companyId: randomUUID() });
		expect([asked, named.asked, events, named.events]).toEqual([[], [], [], []]);
		expect(at.calls.map((call) => call.method)).toEqual(["qorpera_by_itself_upkeep"]);
	});

	it("after a new start takes everything once, and reads only what is missing", async () => {
		const at = store();
		await built(at, { "a.js": "a(1)" });
		const read: string[][] = [];
		const { keeper, asked, builds } = keeperOf(at, (files, stop) => {
			read.push(files.map((one) => one.path));
			return plainReader(files, stop);
		});
		await keeper.upkeep(signal);
		for (let build = 0; build < 2; build += 1) {
			await builds({ "a.js": "a(1)", "b.js": "a(2)" });
			await keeper.settled();
		}
		expect(asked).toEqual([["a.js", "b.js"]]);
		expect(read).toEqual([["b.js"]]);
	});

	it("lets the machine go only when it has the files", async () => {
		const given = gate();
		const { keeper } = keeperOf(store());
		await keeper.upkeep(signal);
		let gone = false;
		const taken = keeper
			.take(
				{
					buildId: randomUUID(),
					companyId: COMPANY,
					manifest: site({ "a.js": "a(1)" }),
					read: () => given.promise.then(() => new Map([["a.js", bytes("a(1)")]])),
				},
				signal,
			)
			.then(() => {
				gone = true;
			});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(gone).toBe(false);
		given.resolve();
		await taken;
		await keeper.settled();
	});

	it("forgets a company that is no longer named", async () => {
		const options = { named: true };
		const at = store(options);
		const { keeper, asked, builds } = keeperOf(at);
		await keeper.upkeep(signal);
		options.named = false;
		await keeper.upkeep(signal);
		await builds({ "index.html": PAGE });
		expect(asked).toEqual([]);
	});

	it("lets the build go on while the database takes its time", async () => {
		const at = store();
		let answer: () => void = () => undefined;
		const slow = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const call: typeof at.control.call = async (method, args) => {
			if (method === "qorpera_by_itself_to_read") await slow;
			return await at.control.call(method, args);
		};
		const { keeper, builds } = keeperOf({ control: { call } });
		await keeper.upkeep(signal);
		await builds({ "index.html": PAGE });
		expect(at.kept.size).toBe(0);
		answer();
		await keeper.settled();
		expect(at.kept.size).toBe(1);
	});

	it("takes no more than it can hold, and says so", async () => {
		const at = store();
		const waiting = gate();
		const { keeper, events, asked, builds } = keeperOf(at, async (files, stop) => {
			await waiting.promise;
			return plainReader(files, stop);
		});
		await keeper.upkeep(signal);
		for (let build = 0; build < 6; build += 1) await builds({ "a.js": `a(${build})` });
		expect(asked).toHaveLength(4);
		expect(events).toMatchObject([
			{ event: "by-itself-facts-full", waiting: 4 },
			{ event: "by-itself-facts-full", waiting: 4 },
		]);
		waiting.resolve();
		await keeper.settled();
		await builds({ "a.js": "a(9)" }, { bytes: 5_000_000 });
		await keeper.settled();
		expect(at.kept.size).toBe(5);
	});

	it("counts what waits by its size", async () => {
		const waiting = gate();
		const { keeper, events, asked, builds } = keeperOf(store(), async () => {
			await waiting.promise;
			return new Map();
		});
		await keeper.upkeep(signal);
		const large = (name: string) =>
			Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`${index}.js`, `${name}(${index})`]));
		await builds(large("a"), { bytes: 5_000_000 });
		await builds(large("b"), { bytes: 5_000_000 });
		expect([asked.length, events.length]).toEqual([1, 1]);
		waiting.resolve();
		await keeper.settled();
	});

	it("does not begin to read when the executor has little memory left", async () => {
		const at = store();
		const { keeper, events, builds } = keeperOf(at, plainReader, async () => false);
		await keeper.upkeep(signal);
		await builds({ "a.js": "a(1)" });
		await keeper.settled();
		expect(at.kept.size).toBe(0);
		expect(events).toMatchObject([{ event: "by-itself-facts-full", memory: true }]);
	});

	it("knows how much memory is left from the limit it runs under", async () => {
		const gigabyte = 1_073_741_824;
		const machine = (max: string, current: number, cached: number) => async (path: string) => {
			if (path === "/proc/self/cgroup") return "0::/system.slice/executor.service\n";
			if (path === "/sys/fs/cgroup/system.slice/executor.service/memory.max") return `${max}\n`;
			if (path === "/sys/fs/cgroup/system.slice/executor.service/memory.current") return `${current}\n`;
			if (path === "/sys/fs/cgroup/system.slice/executor.service/memory.stat")
				return `anon 1\ninactive_file ${cached}\n`;
			throw new Error(path);
		};
		const four = String(4 * gigabyte);
		expect(await memoryLeftForAReading(machine(four, 2 * gigabyte, 0))).toBe(true);
		expect(await memoryLeftForAReading(machine(four, 3 * gigabyte, 0))).toBe(false);
		expect(await memoryLeftForAReading(machine(four, 3 * gigabyte, gigabyte))).toBe(true);
		expect(await memoryLeftForAReading(machine("max", 90 * gigabyte, 0))).toBe(true);
		expect(await memoryLeftForAReading(async () => Promise.reject(new Error("no such file")))).toBe(true);
	});

	it("keeps nothing more once the company has all it may have", async () => {
		const at = store();
		const call: typeof at.control.call = async (method, args) =>
			method === "qorpera_by_itself_keeps" ? { kept: false } : at.control.call(method, args);
		const { keeper, asked, builds } = keeperOf({ control: { call } });
		await keeper.upkeep(signal);
		for (let build = 0; build < 2; build += 1) {
			await builds({ "a.js": "a(1)" });
			await keeper.settled();
		}
		expect(asked).toEqual([["a.js"], ["a.js"]]);
	});

	it("never stands in the way of the build", async () => {
		for (const fails of ["qorpera_by_itself_to_read", "qorpera_by_itself_keeps"]) {
			const at = store();
			at.state.fails = fails;
			expect((await built(at, { "index.html": PAGE })).events).toHaveLength(1);
		}
		const at = store();
		const broken: BuiltFileReader = async () => {
			throw new Error("no sandbox");
		};
		expect((await built(at, { "index.html": PAGE }, broken)).events).toMatchObject([
			{ event: "by-itself-facts-error", step: "keep" },
		]);
		expect(at.kept.size).toBe(0);
	});

	it("says of a file that is too large that nobody has read it", async () => {
		const at = store();
		const { keeper } = keeperOf(at);
		await keeper.upkeep(signal);
		const manifest = site({ "index.html": PAGE, "app.js": "a" });
		await keeper.take(
			{
				buildId: randomUUID(),
				companyId: COMPANY,
				manifest: {
					...manifest,
					files: {
						...manifest.files,
						"app.js": { sha256: shaOf("a"), bytes: 6_000_001, content_type: "", immutable: false },
					},
				},
				read: async () => new Map([["index.html", bytes(PAGE)]]),
			},
			signal,
		);
		await keeper.settled();
		expect(at.kept.get(shaOf("a"))).toEqual([{ unread: "The file is too large to read" }]);
	});

	it("leaves a file for the next build when this one has no room for it", async () => {
		const at = store();
		const large = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`${index}.js`, `a(${index})`]));
		const { keeper, builds } = keeperOf(at);
		await keeper.upkeep(signal);
		await builds(large, { bytes: 4_000_000 });
		await keeper.settled();
		expect(at.kept.size).toBe(8);
		expect(at.kept.has(shaOf("a(8)"))).toBe(false);
		await builds(large, { bytes: 4_000_000 });
		await keeper.settled();
		expect(at.kept.size).toBe(9);
		expect(JSON.stringify([...at.kept.values()])).not.toContain("unread");
	});

	it("reads on behind a file that ended the reader", async () => {
		const at = store();
		const rounds: string[][] = [];
		const fragile: BuiltFileReader = async (files, stop) => {
			rounds.push(files.map((one) => one.path));
			const index = files.findIndex((one) => one.path.startsWith("bad"));
			if (index < 0) return plainReader(files, stop);
			return new Map([
				...(await plainReader(files.slice(0, index), stop)),
				[files[index]?.sha256 ?? "", { unread: "too much" }],
			]);
		};
		await built(at, { "a.js": "a(1)", "bad1.js": "a(2)", "bad2.js": "a(3)", "b.js": "a(4)" }, fragile);
		expect(rounds).toEqual([["a.js", "bad1.js", "bad2.js", "b.js"], ["bad2.js", "b.js"], ["b.js"]]);
		expect([...at.kept.keys()]).toEqual(["a(1)", "a(2)", "a(3)", "a(4)"].map(shaOf));
		expect(at.kept.get(shaOf("a(4)"))?.[0]).toHaveProperty("facts");
	});

	it("keeps nothing that a database refuses", () => {
		const half = `Kun 5 kr ${"a".repeat(80)}${"\ud83d\ude00".repeat(20)}`;
		const files: [string, string][] = [
			["a.js", String.raw`draw("kr 5\0asm")`],
			["b.js", `draw(${JSON.stringify(half)})`],
			["c.js", String.raw`draw("kr 5 \ud83d x")`],
			["d.js", String.raw`draw({className:"a\0b \ud83d"})`],
			["e.css", String.raw`.a\1 b{display:none}`],
			["f.json", String.raw`{"a\u0000":"5 kr","\ud83d":"6 kr"}`],
		];
		for (const [path, text] of files) {
			const said: string[] = [];
			JSON.parse(JSON.stringify(piecesOf(readBuiltFile(path, bytes(text)))), (key, value) => {
				said.push(key, ...(typeof value === "string" ? [value] : []));
				return value;
			});
			expect(
				said.filter((one) => /[\p{Cc}\p{Cs}]/u.test(one)),
				path,
			).toEqual([]);
			expect(said.length, path).toBeGreaterThan(6);
		}
	});

	it("says so when what it read could not be kept, and goes on with the next file", async () => {
		const at = store();
		const call: typeof at.control.call = async (method, args) => {
			if (method === "qorpera_by_itself_keeps" && JSON.stringify(args.p_held).includes("first"))
				throw new Error("the database refuses it");
			return await at.control.call(method, args);
		};
		const { events } = await built(
			{ ...at, control: { call } },
			{ "a.js": 'draw("The first of 2")', "b.js": 'draw("The 2nd of 2")' },
		);
		expect(at.kept.get(shaOf('draw("The first of 2")'))).toEqual([{ unread: COULD_NOT_BE_KEPT }]);
		expect(at.kept.get(shaOf('draw("The 2nd of 2")'))?.[0]).toHaveProperty("facts");
		expect(events).toMatchObject([
			{ event: "by-itself-facts-error", step: "keep", sha256: shaOf('draw("The first of 2")') },
		]);
	});

	it("puts a long list together again from its pieces", () => {
		const reading = {
			facts: Object.fromEntries(
				Array.from({ length: 14_000 }, (_, index) => [
					`+a_number:${index}`,
					[index, `number "${index}" \u00e6`] as const,
				]),
			),
			classes: { card: 2, "md:wide": 1 },
			hiding: ["folded"],
			loads: ["a.js", "b.js"],
			loose: true,
		};
		const pieces = piecesOf(reading);
		expect(pieces.length).toBeGreaterThan(2);
		for (const piece of pieces) expect(Buffer.byteLength(JSON.stringify(piece))).toBeLessThan(393_216);
		expect(readingOf(JSON.parse(JSON.stringify(pieces)))).toEqual(reading);
		expect(
			piecesOf({
				facts: Object.fromEntries(
					Array.from({ length: 50_000 }, (_, index) => [
						`+a_number:${index}${"x".repeat(200)}`,
						[1, "y".repeat(90)] as const,
					]),
				),
				classes: {},
				hiding: [],
				loads: [],
				loose: false,
			}),
		).toEqual([{ unread: "More facts than can be compared" }]);
		expect(readingOf(piecesOf({ facts: {}, classes: {}, hiding: [], loads: [], loose: false }))).toEqual({
			facts: {},
			classes: {},
			hiding: [],
			loads: [],
			loose: false,
		});
		expect(() => readingOf([{ facts: { a: "1" } }])).toThrow("BY_ITSELF_FACTS_INVALID");
	});
});

describe("the platform's own answer about one commit", () => {
	const ask = {
		verdictId: randomUUID(),
		profileId: randomUUID(),
		surfaceId: randomUUID(),
		repositoryKey: "example/shop",
		repositorySubpath: null,
		changeId: randomUUID(),
		headSha: "b".repeat(40),
		parentSha: "a".repeat(40),
	};
	const source: CommitDifference[] = [
		{
			path: "index.html",
			status: "M",
			oldMode: "100644",
			newMode: "100644",
			before: null,
			after: null,
			unread: false,
		},
	];

	async function judged(
		before: string,
		after: string,
		over: {
			built?: Record<string, unknown>;
			source?: readonly CommitDifference[] | Error;
			keep?: readonly string[];
			kept?: Record<string, unknown[]>;
			asks?: unknown[];
		} = {},
	) {
		const at = store();
		for (const text of over.keep ?? [before, after]) await built(at, { "index.html": text });
		for (const [sha256, pieces] of Object.entries(over.kept ?? {})) at.kept.set(sha256, pieces);
		at.state.asks = over.asks ?? [ask];
		at.state.built = {
			before: { "index.html": shaOf(before) },
			after: { "index.html": shaOf(after) },
			styles: { "index.html": shaOf(after) },
			served: [],
			same: {},
			steered: false,
			environmentId: randomUUID(),
			builtSecondsAgo: 3_600,
			...over.built,
		};
		const events: Record<string, unknown>[] = [];
		const ranges: unknown[] = [];
		const worker = new ByItselfFactsWorker({
			control: at.control,
			hosts: {
				run: async (_profile, _environment, _signal, work) => work({} as CodeHostJob, signal as never),
			} as ConstructorParameters<typeof ByItselfFactsWorker>[0]["hosts"],
			report: (event) => events.push(event),
			readDifferences: async (_job, input) => {
				ranges.push([input.fromSha, input.toSha, input.repository.name]);
				if (over.source instanceof Error) throw over.source;
				return over.source ?? source;
			},
		});
		const passed = await worker.pass(signal);
		return {
			passed,
			events,
			ranges,
			answers: at.said.map((one) => one.p_answer as { says: string; why: string[]; saw?: string; by: string }),
			said: at.said,
		};
	}

	it("finds nothing in a heading that is put better", async () => {
		const { passed, answers, said, ranges } = await judged(PAGE, PAGE.replace("Bikes for the city", "City bikes"));
		expect(passed).toEqual({ answered: 1, left: 0 });
		expect(answers).toEqual([{ says: "nothing_found", why: [], by: "by-itself-facts built-files/1" }]);
		expect(said[0]).toMatchObject({ p_verdict_id: ask.verdictId, p_part: "facts", p_head_sha: ask.headSha });
		expect(ranges).toEqual([["a".repeat(40), "b".repeat(40), "shop"]]);
	});

	it("says of what could not be kept that it could not be kept", async () => {
		const after = PAGE.replace("city", "town");
		const at = await judged(PAGE, after, { keep: [PAGE], kept: { [shaOf(after)]: [{ unread: COULD_NOT_BE_KEPT }] } });
		expect(at.answers).toMatchObject([
			{
				says: "waits",
				why: ["could_not_be_kept"],
				saw: "could_not_be_kept: index.html: What was read could not be kept",
			},
		]);
	});

	it("leaves a loose script aside that nothing loads, and compares it when it does not know", async () => {
		const loose = [
			'import { a } from "./a.js";\na("Bikes");',
			'import { a } from "./a.js";\na("City bikes");',
		] as const;
		const kept = Object.fromEntries(
			loose.map((text) => [shaOf(text), piecesOf(readBuiltFile("src/b.js", bytes(text)))]),
		);
		const files = { before: { "src/b.js": shaOf(loose[0]) }, after: { "src/b.js": shaOf(loose[1]) } };
		const same = { "index.html": shaOf(PAGE) };
		const aside = await judged(PAGE, PAGE, { kept, built: { ...files, same } });
		expect(aside.answers).toMatchObject([
			{ says: "nothing_found", why: [], saw: "not loaded, not compared: src/b.js" },
		]);
		for (const over of [{ same: null }, { same, steered: true }, { same, steered: undefined }])
			expect(
				(await judged(PAGE, PAGE, { kept, built: { ...files, ...over } })).answers,
				JSON.stringify(over),
			).toMatchObject([{ why: ["which_code_runs"] }]);
		const unknown = { ...same, "about.html": "e".repeat(64) };
		expect((await judged(PAGE, PAGE, { kept, built: { ...files, same: unknown } })).answers).toMatchObject([
			{ why: ["which_code_runs"] },
		]);
		expect(
			(await judged(PAGE, PAGE, { kept, built: { ...files, same: unknown, builtSecondsAgo: 120 } })).passed,
		).toEqual({ answered: 0, left: 1 });
		const silent = { ...kept, [shaOf(PAGE)]: [{ facts: {}, classes: {}, hiding: [] }] };
		expect((await judged(PAGE, PAGE, { kept: silent, built: { ...files, same } })).answers).toMatchObject([
			{ why: ["which_code_runs"] },
		]);
	});

	it("says what it found and where", async () => {
		const { answers } = await judged(
			PAGE,
			PAGE.replace("Bikes for the city", 'Bikes from <a href="https://bikes.example">us</a>'),
		);
		expect(answers[0]).toMatchObject({
			says: "waits",
			why: ["outside_address"],
			saw: "outside_address: https://bikes.example",
		});
	});

	it("waits for what nobody has read, but gives the reader its time first", async () => {
		const after = PAGE.replace("city", "town");
		expect((await judged(PAGE, after, { keep: [PAGE] })).answers).toMatchObject([
			{ says: "waits", why: ["not_read"] },
		]);
		const young = await judged(PAGE, after, { keep: [PAGE], built: { builtSecondsAgo: 120 } });
		expect(young.passed).toEqual({ answered: 0, left: 1 });
		expect(young.answers).toEqual([]);
	});

	it("waits where there is nothing to compare", async () => {
		expect((await judged(PAGE, PAGE, { built: { after: null, styles: {} } })).answers[0]?.why).toEqual(["not_built"]);
		expect((await judged(PAGE, PAGE, { built: { before: null } })).answers[0]?.why).toEqual([
			"nothing_live_to_compare",
		]);
		expect((await judged(PAGE, PAGE, { built: { tooMany: true } })).answers[0]?.why).toEqual(["too_many_files"]);
	});

	it("waits when the source cannot be read, and comes back when the machine is busy", async () => {
		const after = PAGE.replace("city", "town");
		expect(
			(await judged(PAGE, after, { source: new CodeHostRefusal("CODE_HOST_NOT_SEEDED", []) })).answers[0]?.why,
		).toEqual(["cannot_read_the_source"]);
		expect((await judged(PAGE, after, { asks: [{ ...ask, parentSha: null }] })).answers[0]?.why).toEqual([
			"cannot_read_the_source",
		]);
		expect((await judged(PAGE, after, { asks: [{ ...ask, repositoryKey: "no key" }] })).answers[0]?.why).toEqual([
			"cannot_read_the_source",
		]);
		const busy = await judged(PAGE, after, { source: new Error("busy") });
		expect(busy.passed).toEqual({ answered: 0, left: 1 });
		expect(busy.events).toMatchObject([{ event: "by-itself-facts-error", step: "judge" }]);
	});

	it("goes on with the next one when one cannot be judged", async () => {
		const { passed, answers } = await judged(PAGE, PAGE.replace("city", "town"), { asks: [{ nonsense: true }, ask] });
		expect(passed).toEqual({ answered: 1, left: 1 });
		expect(answers).toHaveLength(1);
	});
});
