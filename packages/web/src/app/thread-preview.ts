import type { SurfacePreviewFrameState, ThreadHandIn } from "@qorpera/contracts";
import type { ThreadSurfaces } from "./threads.ts";
import { SurfaceDoorStage } from "./views/surface-door.ts";

const LOOK_AGAIN_MS = 4_000;
const BUILDING: ReadonlySet<string> = new Set(["composing", "reconciling", "building"]);

export class ThreadPreview {
	readonly stage: SurfaceDoorStage;
	readonly key: string;
	frame: SurfacePreviewFrameState | undefined;
	#head: string | null | undefined;
	failed = false;
	readonly #abort = new AbortController();
	readonly #surfaces: ThreadSurfaces;
	readonly #handIn: ThreadHandIn;
	readonly #changed: () => void;
	readonly #used = new Set<string>();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(surfaces: ThreadSurfaces, handIn: ThreadHandIn, changed: () => void) {
		this.#surfaces = surfaces;
		this.#handIn = handIn;
		this.#changed = changed;
		this.key = previewKey(handIn);
		this.stage = new SurfaceDoorStage(this.#abort.signal, {
			onRetry: () => void this.#show(),
			isPassUsable: (previewId, pass) => !this.#used.has(`${previewId}:${pass}`),
			onPassSent: (previewId, pass) => this.#used.add(`${previewId}:${pass}`),
			onNeedFreshPass: (previewId, stalePass) => this.#freshPass(previewId, stalePass),
		});
		void this.#show();
	}

	get handInId(): string {
		return this.#handIn.handInId;
	}

	get shown(): SurfacePreviewFrameState | undefined {
		const { frame } = this;
		return frame?.status === "ready" && frame.toggledChangeIds.includes(this.#handIn.changeId ?? "")
			? frame
			: undefined;
	}

	get shownHead(): string | null | undefined {
		return this.shown ? this.#head : undefined;
	}

	again(): void {
		void this.#show();
	}

	get others(): number {
		return Math.max(0, (this.shown?.toggledChangeIds.length ?? 1) - 1);
	}

	get building(): boolean {
		return !this.failed && (this.frame === undefined || BUILDING.has(this.frame.status));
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

	async #show(): Promise<void> {
		const { changeId, thing } = this.#handIn;
		if (!changeId) return;
		const { signal } = this.#abort;
		this.failed = false;
		try {
			const state = await this.#surfaces.setPreviewSelection(
				thing.surfaceId,
				{ toggledChangeIds: [changeId] },
				signal,
			);
			this.frame = state.primary;
		} catch {
			if (signal.aborted) return;
			this.failed = true;
		}
		await this.#look();
	}

	async #look(): Promise<void> {
		const { thing, sessionId, changeId } = this.#handIn;
		const { signal } = this.#abort;
		try {
			const workspace = await this.#surfaces.getSurfaceWorkspace(thing.surfaceId, signal);
			this.frame = workspace.previewState.primary;
			this.#head = workspace.activeSessions
				.find((session) => session.id === sessionId)
				?.changes.find((change) => change.id === changeId)?.headSha;
		} catch {
			if (signal.aborted) return;
			if (!this.frame) this.failed = true;
		}
		if (signal.aborted) return;
		this.#changed();
		clearTimeout(this.#timer);
		if (this.frame && BUILDING.has(this.frame.status))
			this.#timer = setTimeout(() => void this.#look(), LOOK_AGAIN_MS);
	}
}

export function previewKey(handIn: ThreadHandIn): string {
	return `${handIn.handInId}:${handIn.changeId}:${handIn.changedAt}`;
}
