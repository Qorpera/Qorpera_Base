import type { CloudMachineFolderNotSaved, IdleRuleSample } from "@qorpera/contracts";
import type { WatchedDesktop } from "./company-machine-stream-process.ts";
import type { FolderCommandWindow } from "./folder-control.ts";

export interface StillNotSaved {
	paths: CloudMachineFolderNotSaved[];
	more: number;
}

export interface BootFolder {
	bootId: string;
	state: "pending" | "open" | "none";
	known: boolean;
	handed: boolean;
	view?: { viewId: string; pass: string };
	views: Set<string>;
	opens: number;
	asked: boolean;
	reason?: "old-helper" | "refused" | "closed";
	refusal?: string;
	held: boolean;
	missing?: number;
	unreadable?: boolean;
	windows: Map<string, FolderCommandWindow>;
	homes: Map<string, FolderCommandWindow>;
	homeChannels: Map<string, number>;
	notSaved: CloudMachineFolderNotSaved[];
	moreNotSaved: number;
	stillNotSaved: Map<string, StillNotSaved>;
}

export interface PointerFence {
	readonly bootId: string;
	readonly fence: string;
	readonly incarnation: string;
}

export interface PointerMover {
	readonly bootId: string;
	readonly stop: AbortController;
	pending: { x: number; y: number; fence: string; generation: number } | null;
	wake: () => void;
}

export interface GuestSampleState {
	bootId: string;
	sample: IdleRuleSample;
	busy: boolean;
}

export interface DesktopWordState {
	bootId: string;
	word: string;
	written: boolean;
	tries: number;
}

export interface StartingGuestState<TEntry> {
	since: number;
	entry: TEntry;
	wakes: number;
	failing: boolean;
	answered?: number;
}

export interface MoverFailureState {
	bootId: string;
	refused: "DESKTOP_NOT_RUNNING" | "MACHINE_BOOT_CHANGED" | "MACHINE_IMAGE_WITHOUT_SCREEN";
	at: number;
}

export interface HomeCodexState {
	bootId: string;
	sha: Promise<string>;
	waiters: number;
	controller: AbortController;
	settled: boolean;
}

export interface VerifiedHelperState {
	readonly bootId: string;
	readonly sha256: string;
	supportsHeartbeat: boolean;
}

export interface StreamEntry {
	readonly bootId: string;
	readonly stream: WatchedDesktop;
}

export interface BootEnding {
	readonly by: "restart" | "retirement";
	readonly code: string;
	readonly cause: string;
}

export interface PlacementRuntimeState<TEntry> {
	guest?: GuestSampleState;
	pageBytes?: number;
	desktopWords?: Map<string, DesktopWordState>;
	starting?: StartingGuestState<TEntry>;
	folder?: BootFolder;
	screenBusy?: "acting" | number;
	generation?: number;
	mover?: PointerMover;
	stream?: StreamEntry;
	streamStart?: number;
	moverFailed?: MoverFailureState;
	pointerUsers?: Map<string, number>;
	fenceNonce?: string;
	fenceCount?: number;
	moverEnded?: number;
	fencePublished?: PointerFence;
	fenceWrite?: Promise<void>;
	homeCodex?: HomeCodexState;
	homeSftp?: string;
	verifiedHelper?: VerifiedHelperState;
	clockSet?: boolean;
}

export class PlacementRuntimeRegistry<TEntry> {
	readonly #placements = new Map<string, PlacementRuntimeState<TEntry>>();
	readonly #endings = new Map<string, BootEnding>();
	readonly #endedAt = new Map<string, number>();

	get(placementId: string): PlacementRuntimeState<TEntry> | undefined {
		return this.#placements.get(placementId);
	}

	ensure(placementId: string): PlacementRuntimeState<TEntry> {
		let state = this.#placements.get(placementId);
		if (!state) {
			state = {};
			this.#placements.set(placementId, state);
		}
		return state;
	}

	entries(): IterableIterator<[string, PlacementRuntimeState<TEntry>]> {
		return this.#placements.entries();
	}

	currentBoot(placementId: string): string | undefined {
		const state = this.#placements.get(placementId);
		return state?.guest?.bootId ?? state?.folder?.bootId;
	}

	hasStarting(): boolean {
		for (const state of this.#placements.values()) {
			if (state.starting !== undefined) return true;
		}
		return false;
	}

	startingEntries(): Array<[string, StartingGuestState<TEntry>]> {
		const list: Array<[string, StartingGuestState<TEntry>]> = [];
		for (const [placementId, state] of this.#placements) {
			if (state.starting !== undefined) list.push([placementId, state.starting]);
		}
		return list;
	}

	liveStreamCount(exceptPlacementId?: string): number {
		let live = 0;
		for (const [placementId, state] of this.#placements) {
			if (placementId !== exceptPlacementId && state.stream && !state.stream.stream.ended) live++;
		}
		return live;
	}

	evictIdleStreams(exceptPlacementId: string, maxLive: number): number {
		let live = this.liveStreamCount(exceptPlacementId);
		if (live < maxLive) return live;
		for (const [placementId, state] of this.#placements) {
			if (live < maxLive) break;
			if (
				placementId !== exceptPlacementId &&
				state.stream &&
				!state.stream.stream.ended &&
				state.stream.stream.idle === true
			) {
				const stale = state.stream;
				state.stream = undefined;
				stale.stream.close?.();
				live--;
			}
		}
		return live;
	}

	pruneExpiredStreamStarts(now: number): void {
		for (const state of this.#placements.values()) {
			if (state.streamStart !== undefined && state.streamStart <= now) state.streamStart = undefined;
		}
	}

	getEnding(placementId: string, bootId: string): BootEnding | undefined {
		return this.#endings.get(`${placementId}/${bootId}`);
	}

	hasEnding(placementId: string, bootId: string): boolean {
		return this.#endings.has(`${placementId}/${bootId}`);
	}

	setEnding(placementId: string, bootId: string, ending: BootEnding): void {
		this.#endings.set(`${placementId}/${bootId}`, ending);
	}

	getEndedAt(placementId: string): number | undefined {
		return this.#endedAt.get(placementId);
	}

	setEndedAt(placementId: string, sequence: number): void {
		this.#endedAt.set(placementId, sequence);
	}

	cleanup(placementId: string, options: { readonly dropEndings?: boolean } = {}): void {
		const state = this.#placements.get(placementId);
		if (state) {
			this.#placements.delete(placementId);
			state.mover?.stop.abort();
			state.stream?.stream.close?.();
			state.homeCodex?.controller.abort();
		}
		if (options.dropEndings) {
			this.#endedAt.delete(placementId);
			const prefix = `${placementId}/`;
			for (const key of this.#endings.keys()) {
				if (key.startsWith(prefix)) this.#endings.delete(key);
			}
		}
	}

	pruneDisappeared(listedIds: ReadonlySet<string>, activeIds: ReadonlySet<string>): void {
		const candidateIds = new Set<string>();
		for (const placementId of this.#placements.keys()) candidateIds.add(placementId);
		for (const placementId of this.#endedAt.keys()) candidateIds.add(placementId);
		for (const key of this.#endings.keys()) {
			const slash = key.indexOf("/");
			if (slash > 0) candidateIds.add(key.slice(0, slash));
		}
		for (const placementId of candidateIds) {
			if (!listedIds.has(placementId) && !activeIds.has(placementId)) {
				this.cleanup(placementId, { dropEndings: true });
			}
		}
	}

	counts(): { readonly placements: number; readonly endings: number; readonly endedAt: number } {
		return {
			placements: this.#placements.size,
			endings: this.#endings.size,
			endedAt: this.#endedAt.size,
		};
	}
}
