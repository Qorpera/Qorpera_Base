import {
	composeReconciledFolderChanges,
	mergeJsonThreeWay,
	mergeStudioTextContent,
	normalizeStudioFolderRoot,
	resolveStudioFolderPath,
	type StudioBinaryRef,
	type StudioPatchChange,
	type StudioPatchOp,
	type SurfacePreviewConflict,
	type SurfaceReconciliation,
} from "@qorpera/contracts";

export type { StudioBinaryRef, StudioPatchChange, StudioPatchOp };

export type StudioPreviewReconciliation = Pick<
	SurfaceReconciliation,
	"id" | "status" | "selectedChangeIds" | "patchManifest" | "errorDetail"
> & {
	readonly conflictPaths?: readonly string[];
};

export interface ComposeStudioPreviewOptions {
	readonly reconciliations?: readonly StudioPreviewReconciliation[];
}

export type StudioPreviewComposition =
	| {
			readonly status: "ready";
			readonly files: Readonly<Record<string, string>>;
			readonly binaries: Readonly<Record<string, StudioBinaryRef>>;
			readonly appliedChangeIds: readonly string[];
			readonly reconciled?: boolean;
	  }
	| {
			readonly status: "conflicted";
			readonly files: Readonly<Record<string, string>>;
			readonly binaries: Readonly<Record<string, StudioBinaryRef>>;
			readonly appliedChangeIds: readonly string[];
			readonly conflictReport: SurfacePreviewConflict;
	  };

const DISALLOWED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneSafeJsonValue(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(cloneSafeJsonValue);
	if (isPlainObject(value)) {
		const copy: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (DISALLOWED_JSON_KEYS.has(key)) continue;
			copy[key] = cloneSafeJsonValue(entry);
		}
		return copy;
	}
	return structuredClone(value);
}

function tryParseJsonObject(text: string, allowEmpty: boolean): Record<string, unknown> | null {
	if (allowEmpty && text.trim().length === 0) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function tryResolveStudioPath(normalizedRoot: string | null, rawPath: string): string | null {
	if (!normalizedRoot) return rawPath.trim().replace(/^\/+|\/+$/g, "");
	try {
		return resolveStudioFolderPath(normalizedRoot, rawPath);
	} catch {
		return null;
	}
}

interface JsonKeyTrieNode {
	readonly owners: Set<string>;
	readonly children: Map<string, JsonKeyTrieNode>;
}

interface JsonMergeTracking {
	readonly node: JsonKeyTrieNode | undefined;
	readonly memberSet: ReadonlySet<string>;
	readonly conflictOwners: Set<string>;
	readonly touchedPaths: string[][];
	readonly prefix: readonly string[];
}

function createJsonKeyTrieNode(): JsonKeyTrieNode {
	return { owners: new Set<string>(), children: new Map<string, JsonKeyTrieNode>() };
}

function collectExternalOwners(owners: ReadonlySet<string>, memberSet: ReadonlySet<string>, out: Set<string>): boolean {
	let found = false;
	for (const id of owners) {
		if (!memberSet.has(id)) {
			out.add(id);
			found = true;
		}
	}
	return found;
}

function collectSubtreeExternalOwners(
	node: JsonKeyTrieNode | undefined,
	memberSet: ReadonlySet<string>,
	out: Set<string>,
): boolean {
	if (!node) return false;
	let found = collectExternalOwners(node.owners, memberSet, out);
	for (const child of node.children.values()) {
		if (collectSubtreeExternalOwners(child, memberSet, out)) found = true;
	}
	return found;
}

function recordJsonKeyOwnership(
	root: JsonKeyTrieNode,
	paths: readonly (readonly string[])[],
	memberIds: readonly string[],
): void {
	for (const segments of paths) {
		let node = root;
		for (const segment of segments) {
			let child = node.children.get(segment);
			if (!child) {
				child = createJsonKeyTrieNode();
				node.children.set(segment, child);
			}
			node = child;
		}
		for (const id of memberIds) node.owners.add(id);
	}
}

function sameChangeIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const setA = new Set(a);
	if (setA.size !== b.length) return false;
	for (const id of b) {
		if (!setA.has(id)) return false;
	}
	return true;
}

export function findMatchingStudioReconciliation<T extends StudioPreviewReconciliation>(
	reconciliations: readonly T[] | undefined,
	changeIds: readonly string[],
): T | null {
	if (!reconciliations || reconciliations.length === 0 || changeIds.length === 0) return null;
	const uniqueIds = [...new Set(changeIds)];
	for (const rec of reconciliations) {
		if (sameChangeIdSet(rec.selectedChangeIds, uniqueIds)) return rec;
	}
	return null;
}

function mergeJsonRecord(
	base: Record<string, unknown>,
	patch: Readonly<Record<string, unknown>>,
	tracking?: JsonMergeTracking,
): { readonly merged: Record<string, unknown>; readonly hasConflict: boolean } {
	const merged: Record<string, unknown> = { ...base };
	let hasConflict = false;
	for (const [key, value] of Object.entries(patch)) {
		if (DISALLOWED_JSON_KEYS.has(key)) continue;
		const childNode = tracking?.node?.children.get(key);
		if (value === null) {
			if (tracking) {
				if (collectSubtreeExternalOwners(childNode, tracking.memberSet, tracking.conflictOwners)) {
					hasConflict = true;
				} else {
					tracking.touchedPaths.push([...tracking.prefix, key]);
				}
			}
			delete merged[key];
		} else if (isPlainObject(value) && Object.hasOwn(merged, key) && isPlainObject(merged[key])) {
			if (
				tracking &&
				childNode &&
				collectExternalOwners(childNode.owners, tracking.memberSet, tracking.conflictOwners)
			) {
				hasConflict = true;
				continue;
			}
			const nested = mergeJsonRecord(
				merged[key] as Record<string, unknown>,
				value,
				tracking
					? {
							node: childNode,
							memberSet: tracking.memberSet,
							conflictOwners: tracking.conflictOwners,
							touchedPaths: tracking.touchedPaths,
							prefix: [...tracking.prefix, key],
						}
					: undefined,
			);
			merged[key] = nested.merged;
			if (nested.hasConflict) hasConflict = true;
		} else {
			if (tracking) {
				if (collectSubtreeExternalOwners(childNode, tracking.memberSet, tracking.conflictOwners)) {
					hasConflict = true;
				} else {
					tracking.touchedPaths.push([...tracking.prefix, key]);
				}
			}
			merged[key] = cloneSafeJsonValue(value);
		}
	}
	return { merged, hasConflict };
}

function resolveChangeBaseFile(
	change: StudioPatchChange,
	path: string,
	rawPath: string,
	baseFiles: Readonly<Record<string, string>>,
): string | null {
	if (change.baseFiles) {
		if (Object.hasOwn(change.baseFiles, path)) return change.baseFiles[path] ?? null;
		if (Object.hasOwn(change.baseFiles, rawPath)) return change.baseFiles[rawPath] ?? null;
	}
	return Object.hasOwn(baseFiles, path) ? (baseFiles[path] ?? null) : null;
}

export interface LineageChangeDescriptor {
	readonly id: string;
	readonly status?: string;
	readonly affectedPaths: readonly string[];
	readonly previewBaseChangeIds?: readonly string[];
}

export interface LineageReconciliationTarget {
	readonly kind: "chain" | "missing_base";
	readonly changeIds: readonly string[];
	readonly conflictPaths: readonly string[];
}

function normalizeLineagePath(rawPath: string, normalizedRoot: string | null): string {
	const cleaned = rawPath.trim().replace(/^\/+|\/+$/g, "");
	if (!cleaned) return "";
	if (normalizedRoot && cleaned.startsWith(`${normalizedRoot}/`)) {
		return cleaned.slice(normalizedRoot.length + 1);
	}
	return cleaned;
}

export function detectLineageReconciliationTarget(
	allOpenChanges: readonly LineageChangeDescriptor[],
	selectedChangeIds: readonly string[],
	folderRoot?: string | null,
): LineageReconciliationTarget | null {
	if (selectedChangeIds.length === 0 || allOpenChanges.length === 0) return null;
	const normalizedRoot = folderRoot?.trim().replace(/^\/+|\/+$/g, "") || null;
	const selectedSet = new Set(selectedChangeIds);
	const openById = new Map<string, LineageChangeDescriptor>();
	for (const change of allOpenChanges) openById.set(change.id, change);

	const selectedChanges: LineageChangeDescriptor[] = [];
	const pathsById = new Map<string, Set<string>>();
	const changesByPath = new Map<string, string[]>();
	for (const change of allOpenChanges) {
		if (!selectedSet.has(change.id)) continue;
		selectedChanges.push(change);
		const normalized = new Set<string>();
		for (const p of change.affectedPaths) {
			const clean = normalizeLineagePath(p, normalizedRoot);
			if (!clean || normalized.has(clean)) continue;
			normalized.add(clean);
			let list = changesByPath.get(clean);
			if (!list) {
				list = [];
				changesByPath.set(clean, list);
			}
			list.push(change.id);
		}
		pathsById.set(change.id, normalized);
	}
	if (selectedChanges.length === 0) return null;

	const ancestorCache = new Map<string, Set<string>>();
	const ancestorsOf = (changeId: string): Set<string> => {
		const cached = ancestorCache.get(changeId);
		if (cached) return cached;
		const visited = new Set<string>();
		const stack = [...(openById.get(changeId)?.previewBaseChangeIds ?? [])];
		while (stack.length > 0) {
			const current = stack.pop()!;
			if (current === changeId || visited.has(current) || !openById.has(current)) continue;
			visited.add(current);
			const cachedCurrent = ancestorCache.get(current);
			if (cachedCurrent) {
				for (const anc of cachedCurrent) {
					if (anc !== changeId) visited.add(anc);
				}
				continue;
			}
			for (const parent of openById.get(current)?.previewBaseChangeIds ?? []) {
				if (!visited.has(parent)) stack.push(parent);
			}
		}
		ancestorCache.set(changeId, visited);
		return visited;
	};

	const hasOverlapPath = (aId: string, bId: string): boolean => {
		const a = pathsById.get(aId);
		const b = pathsById.get(bId);
		if (!a || !b || a.size === 0 || b.size === 0) return false;
		const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
		for (const path of smaller) {
			if (larger.has(path)) return true;
		}
		return false;
	};

	const selectedAncestorsById = new Map<string, Set<string>>();
	const dependentsByBase = new Map<string, string[]>();
	for (const change of selectedChanges) {
		const selectedAncs = new Set<string>();
		for (const anc of ancestorsOf(change.id)) {
			if (!selectedSet.has(anc)) continue;
			selectedAncs.add(anc);
			let deps = dependentsByBase.get(anc);
			if (!deps) {
				deps = [];
				dependentsByBase.set(anc, deps);
			}
			deps.push(change.id);
		}
		selectedAncestorsById.set(change.id, selectedAncs);
	}

	const matchedNodes = new Set<string>();
	const chainOverlapPaths = new Set<string>();
	for (const [baseId, deps] of dependentsByBase) {
		const basePaths = pathsById.get(baseId);
		if (!basePaths || basePaths.size === 0) continue;
		const sharedByModifier = new Map<string, string[]>();
		for (const path of basePaths) {
			const sharing = changesByPath.get(path);
			if (!sharing || sharing.length < 2) continue;
			for (const otherId of sharing) {
				if (otherId === baseId) continue;
				let shared = sharedByModifier.get(otherId);
				if (!shared) {
					shared = [];
					sharedByModifier.set(otherId, shared);
				}
				shared.push(path);
			}
		}
		for (const [modifierId, shared] of sharedByModifier) {
			const modifierSelectedAncestors = selectedAncestorsById.get(modifierId)!;
			let matchedDependent = false;
			for (const depId of deps) {
				if (depId === modifierId) continue;
				if (selectedAncestorsById.get(depId)!.has(modifierId)) continue;
				if (modifierSelectedAncestors.has(depId) && hasOverlapPath(modifierId, depId)) continue;
				matchedDependent = true;
				matchedNodes.add(depId);
			}
			if (matchedDependent) {
				matchedNodes.add(baseId);
				matchedNodes.add(modifierId);
				for (const path of shared) chainOverlapPaths.add(path);
			}
		}
	}

	if (matchedNodes.size > 0) {
		const chainMemberSet = new Set<string>();
		for (const id of matchedNodes) {
			chainMemberSet.add(id);
			for (const anc of selectedAncestorsById.get(id) ?? []) chainMemberSet.add(anc);
		}
		if (chainMemberSet.size >= 3) {
			return {
				kind: "chain",
				changeIds: selectedChanges.filter((c) => chainMemberSet.has(c.id)).map((c) => c.id),
				conflictPaths: [...chainOverlapPaths].sort(),
			};
		}
	}

	const missingBaseTargets = new Set<string>();
	const missingBasePaths = new Set<string>();
	for (const change of selectedChanges) {
		const baseIds = change.previewBaseChangeIds ?? [];
		if (baseIds.length === 0) continue;
		const hasMissingOpenBase = baseIds.some((baseId) => openById.has(baseId) && !selectedSet.has(baseId));
		if (!hasMissingOpenBase) continue;
		missingBaseTargets.add(change.id);
		for (const anc of selectedAncestorsById.get(change.id) ?? []) missingBaseTargets.add(anc);
		for (const path of pathsById.get(change.id) ?? []) missingBasePaths.add(path);
	}

	if (missingBaseTargets.size > 0) {
		return {
			kind: "missing_base",
			changeIds: selectedChanges.filter((c) => missingBaseTargets.has(c.id)).map((c) => c.id),
			conflictPaths: [...missingBasePaths].sort(),
		};
	}

	return null;
}

function applyReconciledSubset(
	orderedChanges: readonly StudioPatchChange[],
	reconciliations: readonly StudioPreviewReconciliation[] | undefined,
	normalizedRoot: string | null,
): {
	readonly changes: readonly { readonly change: StudioPatchChange; readonly memberIds: readonly string[] }[];
	readonly usedReconciliation: boolean;
} {
	if (!reconciliations || reconciliations.length === 0 || orderedChanges.length === 0) {
		return {
			changes: orderedChanges.map((change) => ({ change, memberIds: [change.changeId] })),
			usedReconciliation: false,
		};
	}
	const activeSet = new Set(orderedChanges.map((change) => change.changeId));
	const previewBasesById = new Map<string, readonly string[]>();
	for (const change of orderedChanges) {
		if (change.previewBaseChangeIds && change.previewBaseChangeIds.length > 0) {
			previewBasesById.set(change.changeId, change.previewBaseChangeIds);
		}
	}
	const readyMatches = reconciliations
		.filter((rec) => {
			if (
				rec.status !== "ready" ||
				!Array.isArray(rec.patchManifest) ||
				rec.patchManifest.length === 0 ||
				rec.selectedChangeIds.length === 0 ||
				!rec.selectedChangeIds.every((id) => activeSet.has(id))
			) {
				return false;
			}
			const coveredSet = new Set(rec.selectedChangeIds);
			for (const id of rec.selectedChangeIds) {
				const bases = previewBasesById.get(id);
				if (bases?.some((baseId) => activeSet.has(baseId) && !coveredSet.has(baseId))) {
					return false;
				}
			}
			return true;
		})
		.sort((a, b) => b.selectedChangeIds.length - a.selectedChangeIds.length);

	const remainingById = new Map<string, StudioPatchChange | null>(
		orderedChanges.map((change) => [change.changeId, change]),
	);
	const claimedReconciledPaths = new Set<string>();
	const reconciledAtIndex = new Map<
		number,
		{
			readonly id: string;
			readonly coveredOrderedIds: readonly string[];
			readonly reconciledOps: readonly StudioPatchOp[];
		}[]
	>();
	let appliedCount = 0;

	for (const chosen of readyMatches) {
		if (!chosen.patchManifest) continue;
		const covered = new Set(chosen.selectedChangeIds);
		let lastCoveredIndex = -1;
		const coveredOrderedIds: string[] = [];
		const coveredRemainingChanges: StudioPatchChange[] = [];
		for (let index = 0; index < orderedChanges.length; index += 1) {
			const item = orderedChanges[index]!;
			if (!covered.has(item.changeId)) continue;
			lastCoveredIndex = index;
			coveredOrderedIds.push(item.changeId);
			const remaining = remainingById.get(item.changeId);
			if (remaining) coveredRemainingChanges.push(remaining);
		}
		if (lastCoveredIndex < 0 || coveredRemainingChanges.length === 0) continue;

		const composed = composeReconciledFolderChanges(coveredRemainingChanges, chosen.patchManifest, {
			folderRoot: normalizedRoot,
			conflictPaths: chosen.conflictPaths,
		});
		if (!composed.ok) continue;

		const reconciledPaths = new Set<string>();
		let invalidPath = false;
		for (const op of composed.reconciledOps) {
			const resolved = tryResolveStudioPath(normalizedRoot, op.path);
			if (resolved === null) {
				invalidPath = true;
				break;
			}
			reconciledPaths.add(resolved);
		}
		if (invalidPath || [...reconciledPaths].some((path) => claimedReconciledPaths.has(path))) continue;

		const coveredRemainingPaths = new Set<string>();
		for (const change of coveredRemainingChanges) {
			for (const op of change.ops) {
				const resolved = tryResolveStudioPath(normalizedRoot, op.path);
				if (resolved !== null) coveredRemainingPaths.add(resolved);
			}
		}
		if (![...reconciledPaths].some((path) => coveredRemainingPaths.has(path))) continue;

		const preservedById = new Map(composed.preservedChanges.map((item) => [item.changeId, item]));
		for (const change of coveredRemainingChanges) {
			remainingById.set(change.changeId, preservedById.get(change.changeId) ?? null);
		}
		for (const path of reconciledPaths) claimedReconciledPaths.add(path);
		const atIndex = reconciledAtIndex.get(lastCoveredIndex) ?? [];
		atIndex.push({
			id: chosen.id,
			coveredOrderedIds,
			reconciledOps: composed.reconciledOps,
		});
		reconciledAtIndex.set(lastCoveredIndex, atIndex);
		appliedCount += 1;
	}

	if (appliedCount > 0) {
		const out: { readonly change: StudioPatchChange; readonly memberIds: readonly string[] }[] = [];
		for (let index = 0; index < orderedChanges.length; index += 1) {
			const item = orderedChanges[index]!;
			const remaining = remainingById.get(item.changeId);
			if (remaining) {
				out.push({ change: remaining, memberIds: [item.changeId] });
			}
			const reconciled = reconciledAtIndex.get(index);
			if (reconciled) {
				for (const entry of reconciled) {
					out.push({
						change: { changeId: `reconciled:${entry.id}`, ops: entry.reconciledOps },
						memberIds: entry.coveredOrderedIds,
					});
				}
			}
		}
		return { changes: out, usedReconciliation: true };
	}

	return {
		changes: orderedChanges.map((change) => ({ change, memberIds: [change.changeId] })),
		usedReconciliation: false,
	};
}

interface TextUndoEntry {
	readonly existed: boolean;
	readonly value: string | undefined;
	readonly hadPending: boolean;
	readonly pendingDoc: Record<string, unknown> | undefined;
}

interface BinaryUndoEntry {
	readonly existed: boolean;
	readonly value: StudioBinaryRef | undefined;
}

// WHY: Composes non-code Studio folder_patch ChangeUnits deterministically in memory for sub-10ms live toggling without git builds.
export function composeStudioPreview(
	baseFiles: Readonly<Record<string, string>>,
	orderedChanges: readonly StudioPatchChange[],
	folderRoot?: string | null,
	baseBinaries: Readonly<Record<string, StudioBinaryRef>> = {},
	options?: ComposeStudioPreviewOptions,
): StudioPreviewComposition {
	let normalizedRoot: string | null = null;
	let invalidRoot = false;
	if (folderRoot !== undefined && folderRoot !== null && folderRoot.trim().length > 0) {
		try {
			normalizedRoot = normalizeStudioFolderRoot(folderRoot);
		} catch {
			invalidRoot = true;
		}
	}

	const { changes: effectiveChanges, usedReconciliation } = applyReconciledSubset(
		orderedChanges,
		options?.reconciliations,
		normalizedRoot,
	);

	const working: Record<string, string> = { ...baseFiles };
	const binaries: Record<string, StudioBinaryRef> = { ...baseBinaries };
	const pendingJsonDocs = new Map<string, Record<string, unknown>>();
	const touchedWholeFiles = new Map<string, Set<string>>();
	const jsonKeyTrees = new Map<string, JsonKeyTrieNode>();
	const jsonKeyOwners = new Map<string, Set<string>>();
	const appliedChangeIds: string[] = [];

	const addOwners = (map: Map<string, Set<string>>, path: string, ids: readonly string[]) => {
		let set = map.get(path);
		if (!set) {
			set = new Set<string>();
			map.set(path, set);
		}
		for (const id of ids) set.add(id);
	};

	const materializeAllPendingJson = () => {
		for (const [path, doc] of pendingJsonDocs) {
			working[path] = `${JSON.stringify(doc, null, 2)}\n`;
		}
		pendingJsonDocs.clear();
	};

	for (const { change, memberIds } of effectiveChanges) {
		const textUndo = new Map<string, TextUndoEntry>();
		const binaryUndo = new Map<string, BinaryUndoEntry>();
		const conflictPaths: string[] = [];
		const conflictOwners = new Set<string>();
		const memberSet = new Set(memberIds);

		const recordTextUndo = (path: string) => {
			if (textUndo.has(path)) return;
			const existed = Object.hasOwn(working, path);
			const hadPending = pendingJsonDocs.has(path);
			textUndo.set(path, {
				existed,
				value: existed ? working[path] : undefined,
				hadPending,
				pendingDoc: hadPending ? pendingJsonDocs.get(path) : undefined,
			});
		};

		const recordBinaryUndo = (path: string) => {
			if (binaryUndo.has(path)) return;
			const existed = Object.hasOwn(binaries, path);
			binaryUndo.set(path, {
				existed,
				value: existed ? binaries[path] : undefined,
			});
		};

		const currentTextOf = (path: string): string | null => {
			const pending = pendingJsonDocs.get(path);
			if (pending !== undefined) {
				recordTextUndo(path);
				pendingJsonDocs.delete(path);
				const serialized = `${JSON.stringify(pending, null, 2)}\n`;
				working[path] = serialized;
				return serialized;
			}
			return Object.hasOwn(working, path) ? (working[path] ?? null) : null;
		};

		for (const op of change.ops) {
			let path: string;
			if (invalidRoot) {
				conflictPaths.push(op.path);
				continue;
			}
			if (normalizedRoot) {
				const resolved = tryResolveStudioPath(normalizedRoot, op.path);
				if (resolved === null) {
					conflictPaths.push(op.path);
					continue;
				}
				path = resolved;
			} else {
				path = op.path;
			}

			if (op.op === "write_file") {
				const priorOwners = touchedWholeFiles.get(path);
				const otherWhole = priorOwners ? [...priorOwners].filter((id) => !memberSet.has(id)) : [];
				if (otherWhole.length > 0) {
					conflictPaths.push(path);
					for (const owner of otherWhole) conflictOwners.add(owner);
					continue;
				}
				const priorJsonOwners = jsonKeyOwners.get(path);
				const otherJson = priorJsonOwners ? [...priorJsonOwners].filter((id) => !memberSet.has(id)) : [];
				if (otherJson.length > 0) {
					conflictPaths.push(path);
					for (const owner of otherJson) conflictOwners.add(owner);
					continue;
				}
				addOwners(touchedWholeFiles, path, memberIds);
				recordTextUndo(path);
				recordBinaryUndo(path);
				delete working[path];
				pendingJsonDocs.delete(path);
				binaries[path] = op.file;
				continue;
			}

			if (op.op === "write_text" || op.op === "delete") {
				const priorOwners = touchedWholeFiles.get(path);
				const otherWhole = priorOwners ? [...priorOwners].filter((id) => !memberSet.has(id)) : [];
				const priorJsonOwners = jsonKeyOwners.get(path);
				const otherJson = priorJsonOwners ? [...priorJsonOwners].filter((id) => !memberSet.has(id)) : [];
				const baseText = resolveChangeBaseFile(change, path, op.path, baseFiles);
				const hasBinaryNow = Object.hasOwn(binaries, path);
				const nextText = op.op === "write_text" ? op.content : null;

				if (otherWhole.length > 0 || otherJson.length > 0) {
					if (hasBinaryNow) {
						conflictPaths.push(path);
						for (const owner of [...otherWhole, ...otherJson]) conflictOwners.add(owner);
						continue;
					}
					const currentText = currentTextOf(path);
					const merged = mergeStudioTextContent(path, baseText, currentText, nextText);
					if (!merged.ok) {
						conflictPaths.push(path);
						for (const owner of [...otherWhole, ...otherJson]) conflictOwners.add(owner);
						continue;
					}
					addOwners(touchedWholeFiles, path, memberIds);
					recordTextUndo(path);
					recordBinaryUndo(path);
					delete binaries[path];
					pendingJsonDocs.delete(path);
					if (merged.content === null) delete working[path];
					else working[path] = merged.content;
					continue;
				}

				const hasExplicitBase =
					change.baseFiles !== undefined &&
					change.baseFiles !== null &&
					(Object.hasOwn(change.baseFiles, path) || Object.hasOwn(change.baseFiles, op.path));
				if (hasExplicitBase && !hasBinaryNow) {
					const currentText = currentTextOf(path);
					if (baseText !== currentText) {
						const merged = mergeStudioTextContent(path, baseText, currentText, nextText);
						if (!merged.ok) {
							conflictPaths.push(path);
							continue;
						}
						addOwners(touchedWholeFiles, path, memberIds);
						recordTextUndo(path);
						recordBinaryUndo(path);
						delete binaries[path];
						pendingJsonDocs.delete(path);
						if (merged.content === null) delete working[path];
						else working[path] = merged.content;
						continue;
					}
				}

				addOwners(touchedWholeFiles, path, memberIds);
				recordTextUndo(path);
				recordBinaryUndo(path);
				delete working[path];
				pendingJsonDocs.delete(path);
				delete binaries[path];
				if (op.op === "write_text") working[path] = op.content;
				continue;
			}

			const priorOwners = touchedWholeFiles.get(path);
			const otherWhole = priorOwners ? [...priorOwners].filter((id) => !memberSet.has(id)) : [];
			if (Object.hasOwn(binaries, path)) {
				conflictPaths.push(path);
				for (const owner of otherWhole) conflictOwners.add(owner);
				continue;
			}
			if (otherWhole.length > 0) {
				const baseText = resolveChangeBaseFile(change, path, op.path, baseFiles);
				const currentText = currentTextOf(path);
				if (baseText !== null && currentText !== null) {
					const parsedBase = tryParseJsonObject(baseText, true);
					if (parsedBase !== null) {
						const theirsText = `${JSON.stringify(mergeJsonRecord(parsedBase, op.patch).merged, null, 2)}\n`;
						const merged = mergeJsonThreeWay(baseText, currentText, theirsText);
						if (merged.ok) {
							addOwners(jsonKeyOwners, path, memberIds);
							recordTextUndo(path);
							pendingJsonDocs.delete(path);
							working[path] = merged.content;
							continue;
						}
					}
				}
				conflictPaths.push(path);
				for (const owner of otherWhole) conflictOwners.add(owner);
				continue;
			}

			let currentObj: Record<string, unknown>;
			const pendingDoc = pendingJsonDocs.get(path);
			if (pendingDoc !== undefined) {
				currentObj = pendingDoc;
			} else if (Object.hasOwn(working, path)) {
				const parsed = tryParseJsonObject(working[path]!, false);
				if (parsed === null) {
					conflictPaths.push(path);
					for (const owner of jsonKeyOwners.get(path) ?? []) {
						if (!memberSet.has(owner)) conflictOwners.add(owner);
					}
					continue;
				}
				currentObj = parsed;
			} else {
				currentObj = {};
			}

			let trie = jsonKeyTrees.get(path);
			const touchedPaths: string[][] = [];
			const opConflictOwners = new Set<string>();
			const { merged, hasConflict } = mergeJsonRecord(currentObj, op.patch, {
				node: trie,
				memberSet,
				conflictOwners: opConflictOwners,
				touchedPaths,
				prefix: [],
			});
			if (hasConflict) {
				conflictPaths.push(path);
				for (const owner of opConflictOwners) conflictOwners.add(owner);
				continue;
			}
			if (!trie) {
				trie = createJsonKeyTrieNode();
				jsonKeyTrees.set(path, trie);
			}
			recordJsonKeyOwnership(trie, touchedPaths, memberIds);
			addOwners(jsonKeyOwners, path, memberIds);
			recordTextUndo(path);
			pendingJsonDocs.set(path, merged);
		}

		if (conflictPaths.length > 0) {
			for (const [path, entry] of textUndo) {
				if (entry.existed) working[path] = entry.value!;
				else delete working[path];
				if (entry.hadPending) pendingJsonDocs.set(path, entry.pendingDoc!);
				else pendingJsonDocs.delete(path);
			}
			for (const [path, entry] of binaryUndo) {
				if (entry.existed) binaries[path] = entry.value!;
				else delete binaries[path];
			}
			materializeAllPendingJson();
			const conflictIds = [...new Set([...conflictOwners, ...memberIds])];
			const allInvolved =
				conflictIds.length >= 2 || conflictOwners.size > 0
					? conflictIds
					: [...new Set([...appliedChangeIds, ...memberIds])];
			return {
				status: "conflicted",
				files: working,
				binaries,
				appliedChangeIds,
				conflictReport: {
					changeIds: allInvolved,
					paths: [...new Set(conflictPaths)],
				},
			};
		}
		for (const id of memberIds) {
			if (!appliedChangeIds.includes(id)) appliedChangeIds.push(id);
		}
	}

	materializeAllPendingJson();
	return {
		status: "ready",
		files: working,
		binaries,
		appliedChangeIds,
		...(usedReconciliation ? { reconciled: true } : {}),
	};
}
