// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KITS_DIR = resolve(import.meta.dirname, "../../runtime/kits");
const kitFile = (kit: string, name: string) => readFileSync(resolve(KITS_DIR, kit, name), "utf8");

const kitsSource = readFileSync(resolve(import.meta.dirname, "../../runtime/src/cloud-app-kits.ts"), "utf8");
const extractConst = (name: string) =>
	new Function(
		`return ${new RegExp(`const ${name} =\\s*([\\s\\S]*?);\\n\\n`).exec(kitsSource)?.[1] ?? '""'}`,
	)() as string;
const PAGE_SCRIPT = extractConst("KIT_OUTSIDE_QORPERA") + extractConst("KIT_LIVE_VALUES");

const page = window as unknown as Record<string, unknown>;

let frames: FrameRequestCallback[] = [];
let frameId = 0;
let frameTime = 0;

function drawFrames(count = 1, stepMs = 16) {
	for (let i = 0; i < count; i++) {
		vi.advanceTimersByTime(stepMs);
		frameTime = performance.now();
		const batch = frames.splice(0);
		for (const cb of batch) cb(frameTime);
	}
}

function setViewport(width = 1280, height = 800) {
	Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
	Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
	Object.defineProperty(HTMLElement.prototype, "clientWidth", { value: width, configurable: true });
	Object.defineProperty(HTMLElement.prototype, "clientHeight", { value: height, configurable: true });
}

interface BridgeHandle {
	now: { file: string | Error; questions: unknown[] };
	qorpera: Record<string, ReturnType<typeof vi.fn>>;
	change: () => void;
}

function makeBridge(file: string | Error): BridgeHandle {
	const now = { file, questions: [] as unknown[] };
	const notices: (() => void)[] = [];
	const qorpera = {
		read: vi.fn(async () => {
			if (now.file instanceof Error) throw now.file;
			return now.file;
		}),
		questions: vi.fn(async () => now.questions),
		answer: vi.fn(async () => undefined),
		setRow: vi.fn(async () => undefined),
		addRow: vi.fn(async () => undefined),
		onChange: vi.fn((fn: () => void) => {
			notices.push(fn);
		}),
	};
	return {
		now,
		qorpera,
		change: () => {
			for (const fn of notices) fn();
		},
	};
}

function makeDatabases(initial: Record<string, Record<string, number>>) {
	const store = new Map(Object.entries(initial));
	const listeners: { name: string; fn: (ans: unknown) => void }[] = [];
	const wrap = (row: Record<string, number>) => ({
		columns: Object.keys(row),
		rows: [row],
		more: false,
		asOf: "2026-11-15T12:00:00Z",
	});
	const watch = vi.fn((name: string, _params: Record<string, unknown>, fn: (ans: unknown) => void) => {
		listeners.push({ name, fn });
		const row = store.get(name);
		if (row) queueMicrotask(() => fn(wrap(row)));
		return () => undefined;
	});
	return {
		watch,
		set: (name: string, row: Record<string, number>) => {
			store.set(name, row);
			for (const entry of listeners) if (entry.name === name) entry.fn(wrap(row));
		},
	};
}

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function openKit(kit: string, data: unknown, extra?: Record<string, unknown>, concept = false) {
	const bridge = makeBridge(typeof data === "string" ? data : JSON.stringify(data));
	page.QORPERA_KIT = { app: "demo", kit, data: `${kit}.json`, ...(concept ? { concept: true } : {}) };
	page.qorpera = { ...bridge.qorpera, ...extra };
	new Function(kitFile(kit, "engine.js"))();
	await settle();
	return bridge;
}

async function openLiveKit(kit: string, data: object, db: ReturnType<typeof makeDatabases>) {
	const bridge = makeBridge(JSON.stringify(data));
	page.QORPERA_KIT = { app: "demo", kit, data: `${kit}.json` };
	page.qorpera = { ...bridge.qorpera, watch: db.watch };
	new Function(PAGE_SCRIPT)();
	new Function(kitFile(kit, "engine.js"))();
	await settle();
	return bridge;
}

class StubResizeObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}

function makeCanvas2dStub(canvas: HTMLCanvasElement) {
	const base: Record<string, unknown> = {
		canvas,
		measureText: (s: string) => ({ width: s.length * 8 }),
		getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
		createRadialGradient: () => ({ addColorStop() {} }),
		createLinearGradient: () => ({ addColorStop() {} }),
		globalAlpha: 1,
		fillStyle: "",
		strokeStyle: "",
		lineWidth: 1,
		font: "",
	};
	return new Proxy(base, {
		get(target, prop) {
			if (prop in target) return target[prop as string];
			return () => undefined;
		},
	});
}

const trackedWindowListeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject }[] =
	[];
const origWinAdd = window.addEventListener.bind(window);
const origDocAdd = document.addEventListener.bind(document);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
	frames = [];
	frameId = 0;
	frameTime = 0;
	setViewport(1280, 800);
	document.head.replaceChildren();
	document.body.replaceChildren();
	delete page.QORPERA_KIT;
	delete page.qorpera;
	delete page.__qorperaBoardKit;
	delete page.__qorperaObjectKit;
	delete page.__qorperaModelKit;
	delete page.Video;
	vi.stubGlobal("ResizeObserver", StubResizeObserver);
	vi.stubGlobal("CSS", { escape: (v: string) => String(v).replace(/([^\w-])/g, "\\$1") });
	Object.assign(SVGElement.prototype, {
		getTotalLength: () => 100,
		getPointAtLength: (at: number) => ({ x: at, y: 0 }),
		getBBox: () => ({ x: 0, y: 0, width: 80, height: 20 }),
	});
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
		this: HTMLCanvasElement,
		kind: string,
	) {
		return kind === "2d" ? makeCanvas2dStub(this) : null;
	} as unknown as typeof HTMLCanvasElement.prototype.getContext);
	vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
	vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
	vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
		frames.push(cb);
		return ++frameId;
	});
	vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
	vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
		trackedWindowListeners.push({ target: window, type, listener });
		origWinAdd(type, listener, options);
	});
	vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
		trackedWindowListeners.push({ target: document, type, listener });
		origDocAdd(type, listener, options);
	});
});

afterEach(() => {
	for (const { target, type, listener } of trackedWindowListeners.splice(0)) {
		target.removeEventListener(type, listener);
	}
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("F02: object engine idle sleep", () => {
	it("stops requesting RAF frames once a static 2D object settles and wakes on interaction", async () => {
		const media = document.createElement("div");
		media.id = "kit-media";
		media.hidden = true;
		media.innerHTML = '<img data-kit-src="sheet.webp" src="data:image/webp;base64,AA==" alt="">';
		document.body.append(media);
		await openKit("object", {
			lang: "en",
			title: "Lamp",
			turntable: { picture: "sheet.webp", frames: 12, columns: 4, frameWidth: 200, frameHeight: 200 },
			parts: [{ id: "shade", name: "Shade", at: [0.5, 0.3], note: "Spun brass" }],
		});
		document.querySelector<HTMLButtonElement>(".ok-label")?.click();
		drawFrames(40, 50);
		expect(frames).toHaveLength(0);
		const obj = document.querySelector<HTMLElement>(".ok-object");
		expect(obj).not.toBeNull();
		obj?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		expect(frames.length).toBeGreaterThan(0);
		drawFrames(40, 50);
		expect(frames).toHaveLength(0);
	});
});

describe("F03 & F05: model engine compiled DAG break-even and slider drag release", () => {
	it("finds break-even when yT[0] is NaN and flushes live updates immediately on window pointerup", async () => {
		const db = makeDatabases({ "shop/price": { p: 100 } });
		const data = {
			lang: "en",
			title: "Unit economics",
			groups: [
				{
					name: "Inputs",
					inputs: [
						{ id: "x", name: "Volume", value: 10, min: 0, max: 50, step: 1 },
						{
							id: "fixed",
							name: "Fixed",
							value: { query: "shop/price", column: "p" },
							min: 10,
							max: 500,
							step: 10,
						},
					],
				},
			],
			computed: [{ id: "profit", name: "Profit", formula: "5 - fixed / x" }],
			headline: { id: "profit", label: "Profit" },
			curve: { x: "x", y: "profit", label: "Break-even" },
		};
		await openLiveKit("model", data, db);
		drawFrames(20);
		expect(document.querySelector(".mk-cv-bel")?.textContent).toContain("20");

		const range = document.querySelector<HTMLInputElement>('input[type="range"]');
		expect(range).not.toBeNull();
		range?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		db.set("shop/price", { p: 150 });
		drawFrames(2);
		await settle();
		expect(document.querySelector(".mk-cv-bel")?.textContent).toContain("20");

		window.dispatchEvent(new Event("pointerup"));
		await settle();
		drawFrames(20);
		expect(document.querySelector(".mk-cv-bel")?.textContent).toContain("30");
	});
});

describe("F04: flow engine caps, side-strict totals, and shared IDs", () => {
	it("separates >6 sources and >6 destinations into distinct Other bars without double-heighting", async () => {
		const from = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, name: `Src ${i}`, value: (8 - i) * 100 }));
		const to = Array.from({ length: 8 }, (_, i) => ({ id: `d${i}`, name: `Dst ${i}`, value: (8 - i) * 100 }));
		const links = from.map((s, i) => ({ from: s.id, to: to[i]!.id, value: s.value }));
		await openKit("flow", { lang: "en", title: "Split", from, to, links });
		const others = [...document.querySelectorAll(".fk-lab")].filter(
			(el) => el.querySelector(".fk-name")?.textContent === "Other",
		);
		expect(others).toHaveLength(2);
		expect(others[0]?.querySelector(".fk-amt")?.textContent).toBe("600");
		expect(others[1]?.querySelector(".fk-amt")?.textContent).toBe("600");
	});

	it("keeps per-side totals separate when source and destination share an ID and recomputes totals after link cap", async () => {
		const from = [
			{ id: "ops", name: "Ops in" },
			{ id: "sales", name: "Sales" },
			{ id: "s3", name: "S3" },
			{ id: "s4", name: "S4" },
			{ id: "s5", name: "S5" },
			{ id: "s6", name: "S6" },
		];
		const to = [
			{ id: "ops", name: "Ops out" },
			{ id: "d2", name: "D2" },
			{ id: "d3", name: "D3" },
			{ id: "d4", name: "D4" },
			{ id: "d5", name: "D5" },
		];
		const links: { from: string; to: string; value: number }[] = [];
		for (const [fi, f] of from.entries()) {
			for (const [ti, t] of to.entries()) {
				links.push({ from: f.id, to: t.id, value: (fi + 1) * 100 + ti * 10 });
			}
		}
		await openKit("flow", { lang: "en", title: "Capped", from, to, links });
		expect(document.querySelectorAll(".fk-band")).toHaveLength(24);
		const labels = [...document.querySelectorAll(".fk-lab")];
		for (const lab of labels) {
			expect(lab.getAttribute("data-k")).not.toContain("undefined");
		}
		const opsIn = labels.find((el) => el.querySelector(".fk-name")?.textContent === "Ops in");
		const opsOut = labels.find((el) => el.querySelector(".fk-name")?.textContent === "Ops out");
		expect(opsIn).toBeUndefined();
		expect(opsOut?.querySelector(".fk-amt")?.textContent).not.toBe("0");
	});
});

describe("F06: board and object KIT.load/onLive wiring, per-axis scale, video null-check, mount logging", () => {
	it("updates board and object from live KIT.onLive bindings", async () => {
		const db = makeDatabases({ "shop/metric": { score: 42 } });
		await openLiveKit(
			"board",
			{
				lang: "en",
				title: "Scores",
				mode: "scale",
				axis: [{ id: "a", label: "Score", min: 0, max: 100 }],
				items: [{ id: "one", name: "Alpha", axis: "a", value: { query: "shop/metric", column: "score" } }],
			},
			db,
		);
		drawFrames(100);
		expect(document.body.textContent).toContain("42");
		db.set("shop/metric", { score: 88 });
		drawFrames(5);
		await settle();
		drawFrames(100);
		expect(document.body.textContent).toContain("88");

		document.body.replaceChildren();
		const objDb = makeDatabases({ "shop/spec": { weight: 310 } });
		await openLiveKit(
			"object",
			{
				lang: "en",
				title: "Lamp",
				parts: [
					{ id: "base", name: "Base", at: [0.5, 0.5], value: { query: "shop/spec", column: "weight" }, unit: "g" },
				],
			},
			objDb,
		);
		document.querySelector<HTMLButtonElement>(".ok-node")?.click();
		expect(document.body.textContent).toContain("310");
		objDb.set("shop/spec", { weight: 425 });
		drawFrames(5);
		await settle();
		expect(document.body.textContent).toContain("425");
	});

	it("computes per-axis fallback min/max independently on board scale and falls back safely on missing video", async () => {
		await openKit("board", {
			lang: "en",
			title: "Dual",
			mode: "scale",
			axis: [
				{ id: "small", label: "Small" },
				{ id: "big", label: "Big" },
			],
			items: [
				{ id: "a", name: "Low Small", axis: "small", value: 10 },
				{ id: "b", name: "High Small", axis: "small", value: 20 },
				{ id: "c", name: "Low Big", axis: "big", value: 1000 },
				{ id: "d", name: "High Big", axis: "big", value: 2000 },
			],
		});
		const dots = [...document.querySelectorAll<HTMLElement>(".bk-dot")];
		expect(dots).toHaveLength(4);
		const highSmallLeft = Number.parseFloat(dots[1]?.style.left ?? "0");
		const highBigLeft = Number.parseFloat(dots[3]?.style.left ?? "0");
		expect(highSmallLeft).toBeGreaterThan(800);
		expect(highBigLeft).toBeGreaterThan(800);

		delete page.__qorperaBoardKit;
		document.body.replaceChildren();
		await openKit("board", {
			lang: "en",
			title: "World",
			mode: "choose",
			items: [{ id: "c1", name: "Option", poster: "missing.mp4" }],
		});
		document.querySelector<HTMLButtonElement>(".bk-panel")?.click();
		expect(document.querySelector(".bk-world .bk-ph")).not.toBeNull();
	});

	it("logs unexpected mount errors instead of swallowing them silently", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor() {
					throw new Error("boom-mount");
				}
			},
		);
		await openKit("board", {
			lang: "en",
			title: "Broken",
			mode: "scale",
			axis: [{ id: "a", label: "A", min: 0, max: 10 }],
			items: [{ id: "i1", name: "One", axis: "a", value: 5 }],
		});
		expect(errSpy).toHaveBeenCalled();
	});
});

describe("F07: monotonic loads, lastText dedup, and stack leaving hold", () => {
	it("holds stack stamp animation during onChange and cancels leave timer on manual navigation", async () => {
		const q1 = {
			id: "q1",
			agent: "Mads",
			title: "Card 1",
			body: "",
			options: [{ label: "Yes", value: "yes", description: "" }],
			multiSelect: false,
		};
		const q2 = {
			id: "q2",
			agent: "Mads",
			title: "Card 2",
			body: "",
			options: [{ label: "Yes", value: "yes", description: "" }],
			multiSelect: false,
		};
		const q3 = {
			id: "q3",
			agent: "Mads",
			title: "Card 3",
			body: "",
			options: [{ label: "Yes", value: "yes", description: "" }],
			multiSelect: false,
		};
		const bridge = await openKit("stack", {
			lang: "en",
			title: "Queue",
			cards: [
				{ id: "c1", title: "Card 1" },
				{ id: "c2", title: "Card 2" },
				{ id: "c3", title: "Card 3" },
			],
		});
		bridge.now.questions = [q1, q2, q3];
		bridge.change();
		await settle(10000);
		expect(document.querySelector(".st-card h2")?.textContent).toBe("Card 1");

		document.querySelector<HTMLButtonElement>(".st-acts .st-b")?.click();
		await settle(200);
		expect(document.querySelector(".st-stamp")?.textContent).toBe("Yes");

		bridge.now.questions = [q2, q3];
		bridge.change();
		await settle(200);
		expect(document.querySelector(".st-stamp")?.textContent).toBe("Yes");
		expect(document.querySelector(".st-card h2")?.textContent).toBe("Card 1");

		await settle(900);
		expect(document.querySelector(".st-card h2")?.textContent).toBe("Card 2");

		document.querySelector<HTMLButtonElement>(".st-acts .st-b")?.click();
		await settle(200);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		expect(document.querySelector(".st-card h2")?.textContent).toBe("Card 3");
		await settle(1500);
		expect(document.querySelector(".st-card h2")?.textContent).toBe("Card 3");
	});

	it("deduplicates unchanged path.json reloads and rejects stale out-of-order curve reads", async () => {
		const pathBridge = await openKit("path", {
			lang: "en",
			title: "Funnel",
			steps: [
				{ id: "a", name: "Aware" },
				{ id: "b", name: "Buy" },
			],
			lanes: [{ id: "l1", name: "Users", steps: { a: { state: "known" }, b: { state: "unknown" } } }],
			marks: [{ step: "a", name: "Proof" }],
		});
		const nodeBefore = document.querySelector(".pk-node");
		pathBridge.change();
		await settle(10000);
		expect(document.querySelector(".pk-node")).toBe(nodeBefore);

		document.body.replaceChildren();
		const resolvers: ((txt: string) => void)[] = [];
		const read = vi.fn(() => new Promise<string>((r) => resolvers.push(r)));
		const triggerLive: (() => void)[] = [];
		page.QORPERA_KIT = {
			app: "demo",
			kit: "curve",
			data: "curve.json",
			load: () => read(),
			onLive: (cb: () => void) => {
				triggerLive.push(cb);
			},
		};
		page.qorpera = { read, onChange: vi.fn() };
		new Function(kitFile("curve", "engine.js"))();
		triggerLive[0]?.();
		expect(resolvers).toHaveLength(2);
		resolvers[1]?.(
			JSON.stringify({
				lang: "en",
				title: "New",
				points: [
					{ label: "Jan", value: 10 },
					{ label: "Feb", value: 200 },
				],
			}),
		);
		await settle();
		drawFrames(100);
		expect(document.querySelector(".ck-n")?.textContent).toBe("200");
		resolvers[0]?.(
			JSON.stringify({
				lang: "en",
				title: "Old",
				points: [
					{ label: "Jan", value: 10 },
					{ label: "Feb", value: 50 },
				],
			}),
		);
		await settle();
		drawFrames(100);
		expect(document.querySelector(".ck-n")?.textContent).toBe("200");
	});
});

describe("F08: explainer trailing chapters, RAF guard, and UI diffing", () => {
	it("clamps trailing chapters after last scene, prevents duplicate RAF loops, and avoids rewriting playBtn DOM", () => {
		document.body.innerHTML = '<div id="video"></div>';
		const root = document.getElementById("video");
		expect(root).not.toBeNull();
		new Function(kitFile("explainer", "engine.js"))();
		const VideoCtor = page.Video as new (
			el: HTMLElement,
			opts: { title: string },
		) => {
			part: (t: string) => void;
			scene: (fn: (s: { say: (caption: string) => void }) => void) => void;
			start: () => void;
			play: () => void;
			chapters: { sceneIndex: number }[];
		};
		const V = new VideoCtor(root!, { title: "Demo" });
		V.part("Intro");
		V.scene((s) => {
			s.say("Hello world.");
		});
		V.part("Trailing");
		expect(() => V.start()).not.toThrow();
		expect(V.chapters[1]?.sceneIndex).toBe(0);

		const playBtn = document.querySelector<HTMLButtonElement>(".vp-btn");
		const bigBtn = document.querySelector<HTMLButtonElement>(".vp-big");
		expect(playBtn).not.toBeNull();
		expect(bigBtn).not.toBeNull();
		frames = [];
		bigBtn?.click();
		bigBtn?.click();
		const svgBefore = playBtn?.firstElementChild;
		expect(frames).toHaveLength(1);
		drawFrames(3, 100);
		expect(frames).toHaveLength(1);
		expect(playBtn?.firstElementChild).toBe(svgBefore);
	});
});

describe("F10 & F11: ring, path, map, curve, and shelf optimizations and layout fixes", () => {
	it("clamps Jan 31 month steps in ring spanOf, updates hand in-place on tick, and removes phantom header offset", async () => {
		vi.setSystemTime(new Date("2026-02-15T10:00:00Z"));
		await openKit("ring", {
			lang: "en",
			title: "Year from Jan 31",
			span: "year",
			start: "2026-01-31",
			marks: [{ name: "Check", at: "2026-02-20" }],
		});
		const ticks = [...document.querySelectorAll(".rk-tick")].map((el) => el.textContent);
		expect(ticks).toHaveLength(12);
		expect(ticks[1]).toBe("Feb");
		expect(ticks.filter((t) => t === "Mar")).toHaveLength(1);

		const svgBefore = document.querySelector(".rk-stage svg");
		const dotXBefore = document.querySelector(".rk-hand-dot")?.getAttribute("cx");
		await settle(60000 * 60 * 6);
		expect(document.querySelector(".rk-stage svg")).toBe(svgBefore);
		expect(document.querySelector(".rk-hand-dot")?.getAttribute("cx")).not.toBe(dotXBefore);

		const sizeNormal = document.querySelector<HTMLElement>(".rk-stage")?.style.width;
		document.body.replaceChildren();
		await openKit(
			"ring",
			{
				lang: "en",
				title: "Year from Jan 31",
				span: "year",
				start: "2026-01-31",
			},
			undefined,
			true,
		);
		expect(document.querySelector<HTMLElement>(".rk-stage")?.style.width).toBe(sizeNormal);
	});

	it("removes SMIL animate from path hatch pattern, preserves map figure node on working toggle, and cancels curve countTo on scrub", async () => {
		await openKit("path", {
			lang: "en",
			title: "Fog",
			steps: [
				{ id: "a", name: "Start" },
				{ id: "b", name: "Unknown" },
			],
			lanes: [{ id: "l1", name: "Team", steps: { a: { state: "known" }, b: { state: "unknown" } } }],
		});
		expect(document.querySelector("#pk-hatch animate")).toBeNull();

		document.body.replaceChildren();
		const readingState = {
			reading: {
				sentence: "Building.",
				line: "",
				attention: "t1",
				things: [
					{
						key: "t1",
						name: "Thing",
						shape: "box",
						full: 50,
						state: "Active",
						agents: [{ name: "Ada", figure: "", working: true }],
						waits: [],
					},
				],
				changes: [],
				notes: [],
			},
			team: [{ name: "Ada", figure: "", working: true }],
			standing: { stopped: false, since: null, why: null, member: null, resetsAt: null },
		};
		const mapBridge = await openKit(
			"map",
			{ lang: "en", top: "reading" },
			{ reading: vi.fn(async () => readingState) },
		);
		const figBefore = document.querySelector(".mp-canvas .mp-fig");
		expect(figBefore?.querySelector(".mp-dot")).not.toBeNull();
		readingState.reading.things[0]!.agents[0]!.working = false;
		readingState.team[0]!.working = false;
		mapBridge.change();
		await settle(10000);
		expect(document.querySelector(".mp-canvas .mp-fig")).toBe(figBefore);
		expect(figBefore?.querySelector(".mp-dot")).toBeNull();

		document.body.replaceChildren();
		await openKit("curve", {
			lang: "en",
			title: "Trend",
			points: [
				{ label: "Jan", value: 10 },
				{ label: "Feb", value: 100 },
				{ label: "Mar", value: 500 },
			],
		});
		const pastStroke = document.querySelector<SVGPathElement>(".ck-past");
		expect(pastStroke?.getAttribute("pathLength")).toBe("1");
		expect(pastStroke?.style.strokeDasharray).toBe("");
		const plot = document.querySelector<HTMLElement>(".ck-plot");
		plot?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
		expect(document.querySelector(".ck-n")?.textContent).toBe("10");
		drawFrames(20);
		expect(document.querySelector(".ck-n")?.textContent).toBe("10");
	});

	it("opens shelf sheet without duplicate RAF class add and without phantom 70px header subtraction", async () => {
		const data = {
			lang: "en",
			title: "Stock",
			things: [{ id: "a", name: "Lamp", value: 12, max: 20 }],
		};
		await openKit("shelf", data, undefined, false);
		const sceneNormal = document.querySelector<HTMLElement>(".sh-shelf")?.style.getPropertyValue("--sh-scene");
		const rafBefore = frames.length;
		document.querySelector<HTMLButtonElement>(".sh-thing")?.click();
		expect(document.querySelector(".sh-sheet.is-open")).not.toBeNull();
		expect(frames.length).toBe(rafBefore);

		document.body.replaceChildren();
		await openKit("shelf", data, undefined, true);
		const sceneBare = document.querySelector<HTMLElement>(".sh-shelf")?.style.getPropertyValue("--sh-scene");
		expect(sceneNormal).toBe(sceneBare);
	});
});
