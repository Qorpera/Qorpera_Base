import type { composeStudioPreview } from "@qorpera/cloud-client/surface-studio-patches";
import type { StudioPatchChange, StudioPatchOp } from "@qorpera/contracts";
import { t } from "../../ui/preferences.ts";
import { repairReason } from "../surface-claude.ts";
import {
	isOpenChange,
	normalizeStudioPatchOps,
	type SurfacesStore,
	type SurfaceUpdatePhase,
} from "../surfaces-store.ts";

export interface PendingRetryTarget {
	readonly changeIds: readonly string[];
	readonly paths: readonly string[];
}

export interface StudioReconciliationStatus {
	readonly reconcilingPreview: boolean;
	readonly reconciliationFailed: boolean;
	readonly retryTarget: PendingRetryTarget | null;
	readonly reason?: string | undefined;
}

const normalizedOpsCache = new WeakMap<readonly StudioPatchOp[], Map<string, readonly StudioPatchOp[]>>();

export function memoizedNormalizeStudioPatchOps(
	ops: readonly StudioPatchOp[],
	folderRoot: string | null | undefined,
): readonly StudioPatchOp[] {
	const rootKey = folderRoot ?? "";
	let byRoot = normalizedOpsCache.get(ops);
	if (!byRoot) {
		byRoot = new Map();
		normalizedOpsCache.set(ops, byRoot);
	}
	const cached = byRoot.get(rootKey);
	if (cached) return cached;
	const normalized = normalizeStudioPatchOps(ops, folderRoot);
	byRoot.set(rootKey, normalized);
	return normalized;
}

export function collectOrderedStudioChanges(
	store: SurfacesStore,
	surfaceId: string,
	folderRoot: string | null | undefined,
	patches: Readonly<Record<string, readonly StudioPatchOp[]>> | undefined,
): StudioPatchChange[] {
	const state = store.state;
	if (state.mode === "live") return [];
	const ordered: StudioPatchChange[] = [];
	for (const session of store.activePreviewSessions(surfaceId)) {
		for (const change of session.changes) {
			if (change.kind !== "folder_patch" || !isOpenChange(change) || !store.isChangeShown(change.id)) continue;
			const ops = patches?.[change.id] ?? state.studioPatches[change.id];
			if (ops?.length) {
				ordered.push({
					changeId: change.id,
					ops: memoizedNormalizeStudioPatchOps(ops, folderRoot),
					...(change.baseFiles ? { baseFiles: change.baseFiles } : {}),
					...(change.previewBaseChangeIds?.length ? { previewBaseChangeIds: change.previewBaseChangeIds } : {}),
				});
			}
		}
	}
	return ordered;
}

export function sameDeps(prev: readonly unknown[] | undefined, next: readonly unknown[]): boolean {
	if (!prev || prev.length !== next.length) return false;
	for (let i = 0; i < next.length; i++) {
		if (!Object.is(prev[i], next[i])) return false;
	}
	return true;
}

export function sameOrderedChanges(
	prev: readonly StudioPatchChange[] | undefined,
	next: readonly StudioPatchChange[],
): boolean {
	if (!prev || prev.length !== next.length) return false;
	for (let i = 0; i < next.length; i++) {
		if (
			prev[i]!.changeId !== next[i]!.changeId ||
			prev[i]!.ops !== next[i]!.ops ||
			prev[i]!.baseFiles !== next[i]!.baseFiles ||
			prev[i]!.previewBaseChangeIds !== next[i]!.previewBaseChangeIds
		) {
			return false;
		}
	}
	return true;
}

export class MemoizedRecordMerge<T> {
	#local: Readonly<Record<string, T>> | undefined;
	#store: Readonly<Record<string, T>> | undefined;
	#merged: Readonly<Record<string, T>> | undefined;

	merge(local: Readonly<Record<string, T>>, store: Readonly<Record<string, T>>): Readonly<Record<string, T>> {
		if (this.#local === local && this.#store === store && this.#merged) return this.#merged;
		this.#local = local;
		this.#store = store;
		this.#merged = { ...local, ...store };
		return this.#merged;
	}
}

export function updatingLabel(phase: SurfaceUpdatePhase): string {
	if (phase === "publishing") return t("Publishing…");
	if (phase === "merging") return t("Applying…");
	return t("Updating…");
}

export function resolveStudioReconciliation(
	store: SurfacesStore,
	surfaceId: string,
	composition: ReturnType<typeof composeStudioPreview>,
	ordered: readonly StudioPatchChange[],
): StudioReconciliationStatus {
	if (composition.status === "conflicted") {
		const conflictIds = composition.conflictReport.changeIds;
		const conflictPaths = composition.conflictReport.paths;
		const existingRec = store.reconciliationFor(surfaceId, conflictIds);
		const reqState = store.reconciliationRequestState(surfaceId, conflictIds);
		if (reqState === "pending" || existingRec?.status === "queued" || existingRec?.status === "running") {
			return { reconcilingPreview: true, reconciliationFailed: false, retryTarget: null };
		}
		if (existingRec?.status === "failed" || existingRec?.status === "ready" || reqState === "failed") {
			return {
				reconcilingPreview: false,
				reconciliationFailed: true,
				retryTarget: { changeIds: conflictIds, paths: conflictPaths },
				reason: repairReason(existingRec?.errorDetail),
			};
		}
		if (!existingRec && store.canEnsureReconciliation(surfaceId)) {
			void store.ensureReconciliation(surfaceId, conflictIds, conflictPaths);
			return { reconcilingPreview: true, reconciliationFailed: false, retryTarget: null };
		}
		return { reconcilingPreview: false, reconciliationFailed: false, retryTarget: null };
	}
	const selectedIds = ordered.map((item) => item.changeId);
	const lineageTarget = store.lineageReconciliationTarget(surfaceId, selectedIds);
	if (lineageTarget) {
		const existingRec = store.reconciliationFor(surfaceId, lineageTarget.changeIds);
		const reqState = store.reconciliationRequestState(surfaceId, lineageTarget.changeIds);
		if (reqState === "pending" || existingRec?.status === "queued" || existingRec?.status === "running") {
			return { reconcilingPreview: true, reconciliationFailed: false, retryTarget: null };
		}
		if (existingRec?.status === "failed" || (!existingRec && reqState === "failed")) {
			return {
				reconcilingPreview: false,
				reconciliationFailed: true,
				retryTarget: { changeIds: lineageTarget.changeIds, paths: lineageTarget.conflictPaths },
				reason: repairReason(existingRec?.errorDetail),
			};
		}
		if (!existingRec && reqState === undefined) {
			if (store.canEnsureReconciliation(surfaceId)) {
				void store.ensureReconciliation(surfaceId, lineageTarget.changeIds, lineageTarget.conflictPaths);
				return { reconcilingPreview: true, reconciliationFailed: false, retryTarget: null };
			}
			return { reconcilingPreview: false, reconciliationFailed: false, retryTarget: null };
		}
		return { reconcilingPreview: false, reconciliationFailed: false, retryTarget: null };
	}
	const activeRec = store.activeReconciliationFor(surfaceId, selectedIds);
	return {
		reconcilingPreview: activeRec?.status === "queued" || activeRec?.status === "running",
		reconciliationFailed: false,
		retryTarget: null,
	};
}

export function bytesToBlobPart(bytes: Uint8Array): BlobPart {
	if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes.buffer;
	}
	return bytes.slice();
}
