import type { SurfacePreviewFrameState, SurfaceWorkspace, ThreadHandIn } from "@qorpera/contracts";
import { buildsOnWords, waitingBases } from "./builds-on.ts";
import { stampOf } from "./surfaces-store.ts";
import type { ThreadSurfaces } from "./threads.ts";
import { SurfaceDoorStage } from "./views/surface-door.ts";

const LOOK_AGAIN_MS = 4_000;
const TURN_MS = 60_000;
const BUILD_MS = 10 * 60_000;
const OTHERS_MS = 20_000;
const BUILDING: ReadonlySet<string> = new Set(["composing", "reconciling", "building"]);
const TURNS = new WeakMap<ThreadSurfaces, Map<string, Promise<void>>>();

// WHY: the database keeps one choice of changes for a member and an app, and a picture that is not chosen before its build begins is thrown away. So two cards of one app ask one after the other.
async function takeTurn(surfaces: ThreadSurfaces, surfaceId: string): Promise<() => void> {
	const turns = TURNS.get(surfaces) ?? new Map<string, Promise<void>>();
	TURNS.set(surfaces, turns);
	const before = turns.get(surfaceId) ?? Promise.resolve();
	let leave = (): void => undefined;
	const mine = new Promise<void>((done) => {
		leave = done;
	});
	turns.set(
		surfaceId,
		before.then(() => mine),
	);
	await before;
	setTimeout(leave, TURN_MS + LOOK_AGAIN_MS);
	return leave;
}

export class ThreadPreview {
	readonly stage: SurfaceDoorStage;
	readonly key: string;
	frame: SurfacePreviewFrameState | undefined;
	along: readonly string[] = [];
	#head: string | null | undefined;
	#main: string | null | undefined;
	#builtOn: string | null | undefined;
	buildsOn = "";
	#toldMain: string | null | undefined;
	failed = false;
	readonly #abort = new AbortController();
	readonly #surfaces: ThreadSurfaces;
	readonly #handIn: ThreadHandIn;
	readonly #changed: () => void;
	readonly #used = new Set<string>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#asked = 0;
	#from = 0;

	constructor(surfaces: ThreadSurfaces, handIn: ThreadHandIn, changed: () => void) {
		this.#surfaces = surfaces;
		this.#handIn = handIn;
		this.#changed = changed;
		this.key = previewKey(handIn);
		this.stage = new SurfaceDoorStage(this.#abort.signal, {
			onRetry: () => this.again(),
			isPassUsable: (previewId, pass) => !this.#used.has(`${previewId}:${pass}`),
			onPassSent: (previewId, pass) => this.#used.add(`${previewId}:${pass}`),
			onNeedFreshPass: (previewId, stalePass) => this.#freshPass(previewId, stalePass),
		});
		this.#begin();
		void this.#show();
	}

	get handInId(): string {
		return this.#handIn.handInId;
	}

	get shown(): SurfacePreviewFrameState | undefined {
		return this.frame?.status === "ready" ? this.frame : undefined;
	}

	get looked(): Looked | undefined {
		return this.shown ? { head: this.#head, main: this.#builtOn } : undefined;
	}

	get building(): boolean {
		return !this.failed && !this.buildsOn && (this.frame === undefined || BUILDING.has(this.frame.status));
	}

	get comes(): boolean {
		return this.building && !this.shown && Date.now() - this.#from < BUILD_MS;
	}

	#begin(): void {
		this.#from = Date.now();
	}

	lookAtOthers(): void {
		if (this.buildsOn) void this.#show();
	}

	again(): void {
		this.#begin();
		this.frame = undefined;
		this.#changed();
		void this.#show();
	}

	mainIs(head: string | null | undefined): boolean {
		if (!head || head === this.#toldMain) return false;
		const first = this.#toldMain === undefined;
		this.#toldMain = head;
		if (first || !this.#main || head === this.#main) return false;
		this.#begin();
		this.frame = undefined;
		void this.#show();
		return true;
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#abort.abort();
	}

	async #freshPass(previewId: string, stalePass?: string): Promise<boolean> {
		if (stalePass) this.#used.add(`${previewId}:${stalePass}`);
		try {
			const grant = await this.#surfaces.mintPreviewPass(previewId, this.#abort.signal);
			if (this.#abort.signal.aborted || this.frame?.previewId !== previewId) return false;
			this.frame = { ...this.frame, doorActionUrl: grant.doorActionUrl, memberPass: grant.memberPass };
			this.#changed();
			return true;
		} catch {
			return false;
		}
	}

	#isThis(frame: SurfacePreviewFrameState): boolean {
		return frame.toggledChangeIds.length === 1 && frame.toggledChangeIds[0] === this.#handIn.changeId;
	}

	async #show(): Promise<void> {
		const { changeId, thing } = this.#handIn;
		if (!changeId) return;
		const { signal } = this.#abort;
		const asked = ++this.#asked;
		clearTimeout(this.#timer);
		this.failed = false;
		const leave = await takeTurn(this.#surfaces, thing.surfaceId);
		try {
			if (signal.aborted || asked !== this.#asked) return;
			if (await this.#standsOnOthers()) return;
			try {
				const { primary } = await this.#surfaces.setPreviewSelection(
					thing.surfaceId,
					{ toggledChangeIds: [changeId] },
					signal,
				);
				this.frame = this.#isThis(primary) ? primary : undefined;
				this.failed = !this.frame;
			} catch {
				if (signal.aborted) return;
				this.failed = true;
			}
			const until = Date.now() + TURN_MS;
			do await this.#look();
			while (
				this.frame?.status === "composing" &&
				!signal.aborted &&
				asked === this.#asked &&
				Date.now() < until &&
				(await this.#pause())
			);
		} finally {
			leave();
		}
		if (asked === this.#asked) this.#lookLater();
	}

	async #standsOnOthers(): Promise<boolean> {
		const { changeId, thing } = this.#handIn;
		const { signal } = this.#abort;
		try {
			const workspace = await this.#surfaces.getSurfaceWorkspace(thing.surfaceId, signal);
			const before = this.buildsOn;
			this.buildsOn = buildsOnWords(waitingBases(workspace, changeId ?? ""));
			if (before && !this.buildsOn) this.#begin();
			this.#read(workspace);
		} catch {
			if (signal.aborted) return true;
		}
		if (!this.buildsOn) return false;
		this.#changed();
		this.#timer = setTimeout(() => void this.#show(), OTHERS_MS);
		return true;
	}

	#pause(): Promise<boolean> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(true), LOOK_AGAIN_MS);
			this.#abort.signal.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve(false);
				},
				{ once: true },
			);
		});
	}

	#lookLater(): void {
		clearTimeout(this.#timer);
		if (this.#abort.signal.aborted || !this.frame || !BUILDING.has(this.frame.status)) return;
		this.#timer = setTimeout(() => void this.#follow(), LOOK_AGAIN_MS);
	}

	async #follow(): Promise<void> {
		if (await this.#look()) this.#lookLater();
		else if (!this.#abort.signal.aborted) void this.#show();
	}

	async #look(): Promise<boolean> {
		const { thing } = this.#handIn;
		const { signal } = this.#abort;
		let mine = false;
		try {
			const workspace = await this.#surfaces.getSurfaceWorkspace(thing.surfaceId, signal);
			const { primary } = workspace.previewState;
			mine = this.#isThis(primary);
			if (mine) {
				this.frame = primary;
				this.failed = false;
				this.#builtOn = mainOf(workspace);
			}
			this.#read(workspace);
		} catch {
			if (signal.aborted) return false;
			mine = true;
			if (!this.frame) this.failed = true;
		}
		if (!signal.aborted) this.#changed();
		return mine;
	}

	#read({ surface, activeSessions, recentHistory }: SurfaceWorkspace): void {
		const { sessionId, changeId } = this.#handIn;
		this.#main = surface.liveHeadSha;
		const shown = activeSessions
			.find((session) => session.id === sessionId)
			?.changes.find((change) => change.id === changeId);
		this.#head = shown && stampOf(shown);
		this.along = [
			...new Map(
				[...activeSessions, ...recentHistory].flatMap((session) =>
					session.changes
						.filter((change) => change.status === "merged" && !change.publishedAt && change.id !== changeId)
						.map((change) => [change.id, change.title] as const),
				),
			).values(),
		];
	}
}

export interface Looked {
	readonly head: string | null | undefined;
	readonly main: string | null | undefined;
}

export function mainOf({
	surface,
	previewState,
}: Pick<SurfaceWorkspace, "surface" | "previewState">): string | null | undefined {
	return previewState.website?.commitSha ?? surface.liveHeadSha;
}

export function previewKey(handIn: ThreadHandIn): string {
	return `${handIn.handInId}:${handIn.changeId}:${handIn.changedAt}`;
}
