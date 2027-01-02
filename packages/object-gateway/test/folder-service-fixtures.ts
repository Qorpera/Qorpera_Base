/** Shared by the folder service's tests: a company in memory (the folder core) and its bytes on a stand-in for the
 * storage server's share. */
import { createHash, createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { companyStatePath } from "@qorpera/cloud-client/company-state-files";
import {
	COMMAND_ENDED,
	type CommitActor,
	type CommitAnswer,
	type CommitOutcome,
	type CommitProblem,
	type ConflictCopy,
	type CoreEntry,
	type CoreReceipt,
	CoreRefusal,
	type FeedChange,
	type FeedEvent,
	type FolderActor,
	type FolderCore,
	type GitPublish,
	type MachineDataPass,
	MEMBER_HELD_READS,
	NO_SUCH_DATABASE,
	type ReleaseAnswer,
	type ReleasedRead,
	type UploadSeal,
	type ViewRenewal,
} from "../src/folder-service/core.ts";
import {
	type GitUnit,
	gitObject,
	gitObjectPath,
	gitPlace,
	gitPublishedObject,
	gitReflog,
} from "../src/folder-service/git.ts";
import type { MachineRef } from "../src/folder-service/machines.ts";
import { MountGrants, parseOperatorMounts } from "../src/folder-service/mounts.ts";
import {
	type CommitUnit,
	MAX_COMMIT_STRUCTURED_BYTES,
	MAX_COMMIT_STRUCTURED_FILES,
	MAX_COMMIT_UNITS,
	MAX_NEW_FOLDER_ENTRIES,
	type NewFolderEntry,
} from "../src/folder-service/plan.ts";
import type { BridgeInfo } from "../src/folder-service/protocol.ts";
import { SecretSet, type SecretValue } from "../src/folder-service/secret-scan.ts";
import type { FolderUploads, Upload } from "../src/folder-service/staging.ts";
import type { CreditedUnit } from "../src/folder-service/windows.ts";

export const ENV = "11111111-2222-4333-8444-555555555555";
export const PROFILE = "9ec79fc8-a1a7-4eb6-a764-4bc704d4103f";
export const MEMBER = "66666666-7777-4888-8999-000000000000";
export const MACHINE: MachineRef = {
	project: "qn25b2",
	name: "qorpera-exec-node02",
	physicalId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
};
export const CID = 42;
/** What the bridge says for the configured machine. */
export const BRIDGE: BridgeInfo = { cid: CID, lookup: "found", machine: MACHINE };
/** The core's version ids are uuids; tests number them. */
export const v = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
export const PASS = "operator-pass-0123456789-abcdefghijklmnopq";
export const hashOf = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
/** Stores a file's bytes the way the gateway does (a v2 manifest and its chunks) and returns its core entry. */
export async function storeFile(
	root: string,
	path: string,
	content: string | Uint8Array,
	version: number,
	chunkBytes = 4,
	options: { executable?: boolean; mediaType?: string } = {},
): Promise<CoreEntry> {
	const bytes = Buffer.from(content);
	const chunks: { sha256: string; bytes: number }[] = [];
	await mkdir(join(root, PROFILE), { recursive: true });
	for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
		const chunk = bytes.subarray(offset, offset + chunkBytes);
		chunks.push({ sha256: hashOf(chunk), bytes: chunk.byteLength });
		await writeFile(join(root, PROFILE, hashOf(chunk)), chunk);
	}
	const mediaType = options.mediaType ?? "text/plain";
	const executable = options.executable ?? false;
	const manifest = JSON.stringify({
		schema: "qorpera.cloud-file-manifest/v2",
		fileSha256: hashOf(bytes),
		bytes: bytes.byteLength,
		mediaType,
		executable,
		chunks,
	});
	await writeFile(join(root, PROFILE, hashOf(manifest)), manifest);
	return {
		path,
		kind: "file",
		version: v(version),
		manifestSha256: hashOf(manifest),
		fileSha256: hashOf(bytes),
		bytes: bytes.byteLength,
		mediaType,
		executable,
		updatedAt: "2026-10-01T12:00:00.000Z",
	};
}

export function folder(path: string, version = 1): CoreEntry {
	return { path, kind: "folder", version: v(version), updatedAt: "2026-10-01T12:00:00.000Z" };
}

/** A link's core entry (20260930380000): its target, and nothing of a file's. */
export function link(path: string, target: string, version = 1): CoreEntry {
	return { path, kind: "symlink", version: v(version), target, updatedAt: "2026-10-01T12:00:00.000Z" };
}

/** Why the core refuses a session's write, link or folder under a code area's `repo.git/objects` (446200's
 * `qorpera_folder_git_refusal`), or null where it takes one. */
function gitObjectRefusal(u: CommitUnit): string | null {
	if (u.op === "move") return null;
	const place = gitPlace(u.path);
	if (place.kind !== "git" || !gitObject(place.rest)) return null;
	if (/^objects\/pack\/[^/]*\.keep$/.test(place.rest)) return "git_keep_file";
	const folder = /^objects(\/[0-9a-f]{2}|\/pack)?$/.test(place.rest);
	if (u.op === "delete") return folder || gitPublishedObject(u.path) ? "git_object_delete" : "git_platform_only";
	const taken = u.op === "write" ? gitPublishedObject(u.path) : u.op !== "symlink" && folder;
	return taken ? null : "git_platform_only";
}

/** The folder core, in memory: one company, a journal of change sets and access changes, and a visibility rule for
 * the member. Pages are two entries long so paging is exercised. */
export class FakeCore implements FolderCore {
	seq = 0;
	readonly entries = new Map<string, CoreEntry>();
	readonly journal: FeedEvent[] = [];
	hidden: (path: string) => boolean = () => false;
	deny = false;
	listCalls = 0;
	profileCalls = 0;
	/** Core views, as C1b-3a keeps them: id to pass and state, the view's kind and the machine allocation it was opened
	 * on (null for a run box: 20260930104000), what each renewal said was unsaved since, and for a shell command's view
	 * (20260930183000) whether its command has ended. A coding session's names its coding machine, and a coding or code
	 * host view the service that serves it (F3 5a `served_by`). */
	readonly views = new Map<
		string,
		{
			pass: string;
			state: "open" | "closed";
			renewals: number;
			environmentId: string;
			kind: string;
			machineId: string | null;
			codingMachineId: string | null;
			workerId?: string | null;
			servedBy: string | null;
			unsaved: (string | null)[];
			ended: boolean;
		}
	>();
	/** Every clean stop the core heard (F3 5a `qorpera_folder_service_stopped`), by service. */
	readonly stopped: string[] = [];
	renewalFails = false;
	/** The database's clock, for leases. */
	now: () => number = Date.now;
	/** When set, listings wait for it (a slow first listing). */
	listGate: Promise<void> | undefined;
	/** The read receipt an agent's listing gives each path (a run box view acts as an agent); the feed gives none. */
	receipts: ((path: string) => CoreReceipt | undefined) | undefined;

	/** A run box, unless `kind` says otherwise. */
	openView(
		viewId: string,
		pass: string,
		options: {
			environmentId?: string;
			kind?: string;
			machineId?: string | null;
			codingMachineId?: string | null;
			workerId?: string | null;
		} = {},
	): void {
		this.views.set(viewId, {
			pass,
			state: "open",
			renewals: 0,
			environmentId: options.environmentId ?? ENV,
			kind: options.kind ?? "run_box",
			machineId: options.machineId ?? null,
			codingMachineId: options.codingMachineId ?? null,
			...(options.workerId !== undefined ? { workerId: options.workerId } : {}),
			servedBy: null,
			unsaved: [],
			ended: false,
		});
	}

	/** Whose read set a view's releases reach and its commits are checked against: a coding session's is its machine's
	 * (F3 5a), every other view's its own. */
	readSetOf(viewId: string): string {
		const coding = this.views.get(viewId)?.codingMachineId;
		return coding ? `machine:${coding}` : viewId;
	}

	/** The office's report ends a shell command's view's command: the view still renews, and saves only its final. */
	endCommand(viewId: string): void {
		const view = this.views.get(viewId);
		if (view?.kind !== "computer_shell_command") throw new Error("Not a command's view");
		view.ended = true;
	}

	/** A view actor reads only in its own company folder, with its own pass, and only while its view is open
	 * (view_resolve: 42501). */
	#check(actor: FolderActor, environmentId: string) {
		if (actor.kind !== "view") return undefined;
		const view = this.views.get(actor.viewId);
		if (!view || view.pass !== actor.pass || view.environmentId !== environmentId) throw new CoreRefusal("denied");
		if (view.state !== "open") throw new CoreRefusal("denied", "Folder view has ended");
		return view;
	}
	/** Events per feed page (0: all in one page), and the feed call (counted from `feedCalls`) that fails. */
	feedPage = 0;
	feedCalls = 0;
	failFeedAt: number | undefined;
	/** The next feed calls that fail. */
	feedFailures = 0;
	/** Called with each feed call's position before it is answered: it may throw (the call fails) or hold it. */
	feedHook: ((afterSeq: number) => Promise<void> | undefined) | undefined;
	/** When set, the storage profile of an upload waits for it, and so does a commit. */
	uploadProfileGate: Promise<void> | undefined;
	commitGate: Promise<void> | undefined;
	/** Called before each commit is asked, with how many were asked before it: it may hold it. */
	commitHook: ((asked: number) => Promise<void> | undefined) | undefined;

	seed(entries: CoreEntry[]): void {
		for (const e of entries) this.entries.set(e.path, e);
	}

	write(entry: CoreEntry): void {
		this.seq++;
		this.entries.set(entry.path, entry);
		this.journal.push({ seq: this.seq, kind: "change_set", changes: [{ ...entry, op: "write" }] });
	}

	remove(path: string): void {
		this.seq++;
		const old = this.entries.get(path)!;
		this.entries.delete(path);
		this.journal.push({ seq: this.seq, kind: "change_set", changes: [{ ...old, op: "delete" }] });
	}

	/** One change set of several changes, in the order given (the core's feed orders them by version). */
	commitChanges(changes: FeedChange[]): void {
		this.seq++;
		for (const change of changes) {
			if (change.op === "delete" || change.op === "move_out") this.entries.delete(change.path);
			else {
				const { op: _op, ...entry } = change;
				this.entries.set(change.path, entry);
			}
		}
		this.journal.push({ seq: this.seq, kind: "change_set", changes });
	}

	authority(hidden: (path: string) => boolean): void {
		this.seq++;
		this.hidden = hidden;
		this.journal.push({ seq: this.seq, kind: "authority" });
	}

	#visible(actor: FolderActor): CoreEntry[] {
		return [...this.entries.values()]
			.filter((e) => actor.kind === "platform" || !this.hidden(e.path))
			.sort((a, b) => (a.path < b.path ? -1 : 1));
	}

	async list(environmentId: string, actor: FolderActor, after: string | null) {
		this.listCalls++;
		await this.listGate;
		// A view in another company folder is refused as the real core does (view_resolve: 42501).
		this.#check(actor, environmentId);
		if (environmentId !== ENV) throw new CoreRefusal("invalid");
		if (this.deny) throw new CoreRefusal("denied");
		const receipts = actor.kind === "view" ? this.receipts : undefined;
		const all = this.#visible(actor).map((e) => {
			const authority = receipts?.(e.path);
			return authority ? { ...e, authority } : e;
		});
		const start = after === null ? 0 : all.findIndex((e) => e.path === after) + 1;
		const page = all.slice(start, start + 2);
		return { asOfSeq: this.seq, entries: page, next: start + 2 < all.length ? page[page.length - 1]!.path : null };
	}

	async feed(environmentId: string, actor: FolderActor, afterSeq: number) {
		this.#check(actor, environmentId);
		if (environmentId !== ENV) throw new CoreRefusal("invalid");
		if (this.deny) throw new CoreRefusal("denied");
		this.feedCalls++;
		if (this.failFeedAt === this.feedCalls) throw new Error("The core did not answer this page");
		if (this.feedFailures > 0) {
			this.feedFailures--;
			throw new Error("The core did not answer this page");
		}
		await this.feedHook?.(afterSeq);
		const events = this.journal
			.filter((e) => e.seq > afterSeq)
			.map((e) =>
				e.kind === "change_set"
					? { ...e, changes: e.changes.filter((c) => actor.kind === "platform" || !this.hidden(c.path)) }
					: e,
			)
			.filter((e) => e.kind === "authority" || e.changes.length > 0);
		const page = this.feedPage > 0 ? events.slice(0, this.feedPage) : events;
		const more = page.length < events.length;
		return {
			asOfSeq: this.seq,
			resync: afterSeq > this.seq,
			events: page,
			next: { afterSeq: more ? page[page.length - 1]!.seq : this.seq, cursor: null },
			more,
		};
	}

	async clocks(environmentIds: readonly string[]) {
		return new Map(environmentIds.filter((id) => id === ENV).map((id) => [id, this.seq]));
	}

	async objectProfile(environmentId: string, actor: FolderActor) {
		this.profileCalls++;
		if (environmentId !== ENV) throw new CoreRefusal("invalid");
		this.#check(actor, environmentId);
		return PROFILE;
	}

	// ---- Staging and the commit (F3 step 3), as C1D §3 and core §3 decide them, in memory --------------------------

	/** Objects on the share the catalog knows, by hash: their sizes. */
	readonly catalog = new Map<string, number>();
	readonly intents = new Map<string, { manifest: string; objects: Map<string, number>; put: Set<string> }>();
	/** Opt-in possession check from folder_core_bytes: a view needs its own live seal or an already-readable file. */
	checkViewPossession = false;
	readonly sealedIntents = new Map<string, { viewId: string; manifestSha256: string }>();
	/** Every commit asked, in order (a replay included), and whether it was a command view's final. */
	readonly commits: { key: string; units: readonly CommitUnit[]; final: boolean }[] = [];
	readonly #answers = new Map<string, { request: string; answer: CommitAnswer }>();
	#nextVersion = 1000;
	/** A path's units the core refuses (no write authority there). */
	refuse: (path: string) => boolean = () => false;
	/** A path's units a structured rule refuses, with the problem it names (C6: an agent's page or table layout). */
	rule: (path: string) => CommitProblem | undefined = () => undefined;
	/** Commands that have ended (F3 6a-2): a test machine's unit credited to one of them is refused. */
	readonly endedCommands = new Set<string>();
	/** A path's units the core parks for review, applying nothing (P40: an agent's change that needs a member's). */
	park: (path: string) => boolean = () => false;
	/** Opt-in: the core's rule for what a view other than the code host's (the platform's) writes under a code area's
	 * `repo.git/objects` (446200): a pack's `.keep` is refused (`git_keep_file`), and a file there that is no object, a
	 * link, or a folder but `objects/xx` and `objects/pack` is the platform's (`git_platform_only`), and an object or
	 * one of those folders is never removed (`git_object_delete`). */
	gitObjectRules = false;
	/** Whether a conflicting write, link or new folder keeps its files and links on the receipt (P17 keeps them only
	 * when their bytes would have passed); the copies kept, by commit. */
	copyConflicts = true;
	readonly copies = new Map<string, ConflictCopy[]>();
	/** Intents the core let lapse (their renewal is refused), the next renewals that do not get through, and every
	 * renewal asked. */
	readonly lapsed = new Set<string>();
	renewFailures = 0;
	readonly renewals: string[] = [];
	/** The next commits get no answer: `lost` applies them first (the reply was lost, and so may a replay's be), `down`
	 * does not. */
	commitFailures: { mode: "lost" | "down"; count: number } = { mode: "down", count: 0 };
	/** When set, the core refuses every commit not asked before whole, and why (the pause: `stopped`; a change set over
	 * its 1000 units: `invalid`; and the like). */
	commitRefusal: CoreRefusal["reason"] | undefined;

	async openUpload(environmentId: string, actor: FolderActor, manifest: string) {
		this.#check(actor, environmentId);
		const m = JSON.parse(manifest) as { chunks: { sha256: string; bytes: number }[] };
		const objects = new Map<string, number>([[hashOf(manifest), Buffer.byteLength(manifest)]]);
		for (const c of m.chunks) objects.set(c.sha256, c.bytes);
		const intentId = v(this.#nextVersion++);
		this.intents.set(intentId, { manifest, objects, put: new Set() });
		return { intentId, present: [...objects.keys()].filter((h) => this.catalog.get(h) === objects.get(h)) };
	}

	async uploadProfile(environmentId: string, actor: FolderActor, intentId: string) {
		await this.uploadProfileGate;
		this.#check(actor, environmentId);
		if (!this.intents.has(intentId)) throw new CoreRefusal("denied");
		return PROFILE;
	}

	async sealUpload(environmentId: string, actor: FolderActor, intentId: string): Promise<UploadSeal> {
		this.#check(actor, environmentId);
		const intent = this.intents.get(intentId);
		if (!intent) throw new CoreRefusal("denied");
		const missing = [...intent.objects].filter(([h, b]) => this.catalog.get(h) !== b).map(([h]) => h);
		if (missing.length > 0) return { state: "incomplete", missing };
		const m = JSON.parse(intent.manifest) as {
			fileSha256: string;
			bytes: number;
			mediaType: string;
			executable: boolean;
		};
		if (actor.kind === "view")
			this.sealedIntents.set(intentId, { viewId: actor.viewId, manifestSha256: hashOf(intent.manifest) });
		return {
			state: "sealed",
			file: {
				manifestSha256: hashOf(intent.manifest),
				fileSha256: m.fileSha256,
				bytes: m.bytes,
				mediaType: m.mediaType,
				executable: m.executable,
			},
		};
	}

	async renewUpload(environmentId: string, actor: FolderActor, intentId: string) {
		this.#check(actor, environmentId);
		this.renewals.push(intentId);
		if (this.renewFailures > 0) {
			this.renewFailures--;
			throw new Error("The database did not answer");
		}
		if (this.lapsed.has(intentId) || !this.intents.has(intentId)) throw new CoreRefusal("denied");
		return new Date(this.now() + 15 * 60_000).toISOString();
	}

	/** The core's unit rules (core §3), each unit whole or not at all, applied in order; the saved ones are one change
	 * set on the journal. A key asked again with the same units (and the same `final`) answers the same, its view
	 * closed or not, given its pass; with others, 22023. A command view's final (20260930183000) closes it, saved or
	 * not, and may be empty; once its command has ended, the view saves nothing else (42501). A test machine's final
	 * closes its view the same way (F3 6a). */
	async commit(environmentId: string, actor: CommitActor, key: string, units: readonly unknown[]) {
		await this.commitGate;
		await this.commitHook?.(this.commits.length);
		const final = "final" in actor;
		const request = JSON.stringify({ final, units });
		this.commits.push({ key, units: units as CommitUnit[], final });
		if (actor.kind === "view") {
			const view = this.views.get(actor.viewId);
			if (!view || view.pass !== actor.pass || view.environmentId !== environmentId) throw new CoreRefusal("denied");
		}
		const earlier = this.#answers.get(key);
		if (earlier) {
			if (earlier.request !== request) throw new CoreRefusal("invalid");
			return this.#answered(earlier.answer);
		}
		const view = this.#check(actor, environmentId);
		if (final && view?.kind !== "computer_shell_command" && view?.kind !== "test_machine")
			throw new CoreRefusal("invalid");
		if (units.length === 0 && !final) throw new CoreRefusal("invalid");
		if (units.length > MAX_COMMIT_UNITS) throw new CoreRefusal("invalid", "Change set is invalid");
		let structuredFiles = 0;
		let structuredBytes = 0;
		for (const u of units as CommitUnit[]) {
			if (u.op === "new_folder" && u.contents.length > MAX_NEW_FOLDER_ENTRIES)
				throw new CoreRefusal("invalid", "Change set is invalid");
			if (u.op === "write" && u.structured?.length) {
				structuredFiles += u.structured.length;
				structuredBytes += u.file.bytes;
			} else if (u.op === "new_folder" && u.structured?.length) {
				structuredFiles += u.structured.length;
				for (const c of u.contents)
					if (c.file && companyStatePath(`${u.path}/${c.path}`)) structuredBytes += c.file.bytes;
			}
		}
		if (structuredFiles > MAX_COMMIT_STRUCTURED_FILES || structuredBytes > MAX_COMMIT_STRUCTURED_BYTES)
			throw new CoreRefusal("invalid", "Change set is invalid");
		if (view?.kind === "computer_shell_command" && view.ended && !final)
			throw new CoreRefusal("denied", COMMAND_ENDED);
		// The view's read set is checked again before its save (20260928469330): a read it no longer sees refuses it. A
		// coding view's is its machine's (F3 5a).
		const readSet = actor.kind === "view" ? this.readSets.get(this.readSetOf(actor.viewId)) : undefined;
		if ([...(readSet?.keys() ?? [])].some((p) => this.hidden(p)))
			throw new CoreRefusal("denied", "A read is no longer readable");
		if (this.commitRefusal) throw new CoreRefusal(this.commitRefusal);
		if (this.commitFailures.count > 0 && this.commitFailures.mode === "down") {
			this.commitFailures.count--;
			throw new Error("The database did not answer");
		}
		const commitId = v(this.#nextVersion++);
		const kept: ConflictCopy[] = [];
		const changes: FeedChange[] = [];
		const now = "2026-10-05T12:00:00.000Z";
		const parentOk = (path: string) => {
			const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
			return parent === "" || this.entries.get(parent)?.kind === "folder";
		};
		const subtree = (path: string) => [...this.entries.keys()].filter((p) => p === path || p.startsWith(`${path}/`));
		const outcomes: CommitOutcome[] = (units as CommitUnit[]).map((u, i) => {
			const unit = i + 1;
			const no = (outcome: CommitOutcome["outcome"], reason: string): CommitOutcome => ({
				unit,
				outcome,
				reason,
				version: null,
			});
			const path = u.op === "move" ? u.to : u.path;
			if (this.checkViewPossession && actor.kind === "view") {
				const files =
					u.op === "write"
						? [u.file]
						: u.op === "new_folder"
							? u.contents.flatMap((entry) => (entry.file ? [entry.file] : []))
							: [];
				if (
					files.some(
						(file) =>
							![...this.sealedIntents].some(
								([id, seal]) =>
									seal.viewId === actor.viewId &&
									seal.manifestSha256 === file.manifestSha256 &&
									!this.lapsed.has(id),
							) &&
							![...this.entries.values()].some(
								(entry) =>
									entry.kind === "file" &&
									entry.manifestSha256 === file.manifestSha256 &&
									!this.hidden(entry.path),
							),
					)
				)
					return no("refused", "bytes_unverified");
			}
			const credits = (u as CreditedUnit).credits ?? [];
			if (credits.some((id) => this.endedCommands.has(id))) return no("refused", "command_ended");
			const inside = u.op === "new_folder" ? u.contents.map((c) => `${u.path}/${c.path}`) : [];
			if (this.refuse(path) || (u.op === "move" && this.refuse(u.from)) || inside.some((p) => this.refuse(p)))
				return no("denied", "denied");
			const problem = this.rule(path);
			if (problem) return { ...no("refused", "structured_rule"), problem };
			const git = this.gitObjectRules && view && view.kind !== "code_host" ? gitObjectRefusal(u) : null;
			if (git) return no("refused", git);
			if (this.park(path)) return no("waiting_for_review", "parked");
			// The receipt keeps a conflicting unit's files and links (20260930380000), each with its place in the unit.
			const conflict = (reason: string): CommitOutcome => {
				const made: NewFolderEntry[] =
					u.op === "write"
						? [{ path: u.path, kind: "file", file: u.file }]
						: u.op === "symlink"
							? [{ path: u.path, kind: "symlink", target: u.target }]
							: u.op === "new_folder"
								? u.contents.map((c) => ({ ...c, path: `${u.path}/${c.path}` }))
								: [];
				if (this.copyConflicts)
					for (const [i, c] of made.filter((e) => e.kind !== "folder").entries())
						kept.push(
							c.file
								? { unit, file: i + 1, path: c.path, kind: "file", manifestSha256: c.file.manifestSha256 }
								: { unit, file: i + 1, path: c.path, kind: "symlink", target: c.target! },
						);
				return no("conflict", reason);
			};
			switch (u.op) {
				case "write":
				case "symlink": {
					// A write or a link replaces the file or link at the version it names (a link's write makes it a file).
					const e = this.entries.get(u.path);
					// An object is its content (5b): one another session published first is saved as it is.
					if (u.op === "write" && u.expectedVersion === undefined && e?.kind === "file" && gitObjectPath(u.path))
						return e.fileSha256 === u.file.fileSha256
							? { unit, outcome: "saved", reason: null, version: e.version }
							: no("refused", "git_object_delete");
					if (u.expectedVersion !== undefined ? e?.kind === "folder" || e?.version !== u.expectedVersion : e)
						return conflict(u.expectedVersion !== undefined ? "version_changed" : "exists");
					if (u.op === "symlink") {
						if (!parentOk(u.path)) return no("refused", "parent_missing");
						const entry: CoreEntry = {
							path: u.path,
							kind: "symlink",
							version: v(this.#nextVersion++),
							target: u.target,
							updatedAt: now,
						};
						this.entries.set(u.path, entry);
						changes.push({ ...entry, op: "write" });
						return { unit, outcome: "saved", reason: null, version: entry.version };
					}
					if (!parentOk(u.path)) return no("refused", "parent_missing");
					const entry: CoreEntry = {
						path: u.path,
						kind: "file",
						version: v(this.#nextVersion++),
						...u.file,
						updatedAt: now,
					};
					this.entries.set(u.path, entry);
					changes.push({ ...entry, op: "write" });
					return { unit, outcome: "saved", reason: null, version: entry.version };
				}
				case "mkdir":
				case "new_folder": {
					const there = this.entries.get(u.path);
					if (u.op === "mkdir" && there?.kind === "folder" && gitObjectPath(u.path))
						return { unit, outcome: "saved", reason: null, version: there.version };
					if (this.entries.has(u.path))
						return u.op === "new_folder" ? conflict("exists") : no("conflict", "exists");
					if (!parentOk(u.path)) return no("refused", "parent_missing");
					const entry: CoreEntry = {
						path: u.path,
						kind: "folder",
						version: v(this.#nextVersion++),
						updatedAt: now,
					};
					this.entries.set(u.path, entry);
					changes.push({ ...entry, op: "mkdir" });
					if (u.op === "new_folder")
						for (const c of u.contents) {
							const at = { path: `${u.path}/${c.path}`, version: v(this.#nextVersion++), updatedAt: now };
							const inner: CoreEntry =
								c.kind === "folder"
									? { ...at, kind: "folder" }
									: c.kind === "symlink"
										? { ...at, kind: "symlink", target: c.target! }
										: { ...at, kind: "file", ...c.file! };
							this.entries.set(inner.path, inner);
							changes.push({ ...inner, op: c.kind === "folder" ? "mkdir" : "write" });
						}
					return { unit, outcome: "saved", reason: null, version: entry.version };
				}
				case "delete": {
					const e = this.entries.get(u.path);
					if (!e || e.version !== u.expectedVersion) return no("conflict", e ? "version_changed" : "missing");
					for (const p of subtree(u.path)) {
						const gone = this.entries.get(p)!;
						this.entries.delete(p);
						changes.push({ path: p, kind: gone.kind, version: gone.version, op: "delete" });
					}
					return { unit, outcome: "saved", reason: null, version: null };
				}
				case "move": {
					const e = this.entries.get(u.from);
					if (!e || e.version !== u.expectedVersion) return no("conflict", e ? "version_changed" : "missing");
					if (this.entries.has(u.to)) return no("conflict", "exists");
					if (!parentOk(u.to)) return no("refused", "parent_missing");
					let version: string | null = null;
					for (const p of subtree(u.from)) {
						const old = this.entries.get(p)!;
						this.entries.delete(p);
						changes.push({ path: p, kind: old.kind, version: old.version, op: "move_out" });
						const moved: CoreEntry = {
							...old,
							path: u.to + p.slice(u.from.length),
							version: v(this.#nextVersion++),
						};
						this.entries.set(moved.path, moved);
						changes.push({ ...moved, op: "move_in", priorVersion: old.version });
						if (p === u.from) version = moved.version;
					}
					return { unit, outcome: "saved", reason: null, version };
				}
			}
			throw new Error("Unknown unit");
		});
		let seq: number | null = null;
		if (changes.length > 0) {
			seq = ++this.seq;
			this.journal.push({ seq, kind: "change_set", changes });
		}
		if (final && view) view.state = "closed";
		const answer: CommitAnswer = { commitId, seq, units: outcomes };
		this.copies.set(commitId, kept);
		this.#answers.set(key, { request, answer });
		return this.#answered(answer);
	}

	/** A commit's answer, unless the next one is lost. */
	#answered(answer: CommitAnswer): CommitAnswer {
		if (this.commitFailures.count > 0 && this.commitFailures.mode === "lost") {
			this.commitFailures.count--;
			throw new Error("The answer was lost");
		}
		return answer;
	}

	async conflictCopies(environmentId: string, commitId: string): Promise<readonly ConflictCopy[]> {
		if (environmentId !== ENV) throw new CoreRefusal("invalid");
		return this.copies.get(commitId) ?? [];
	}

	// ---- Releases (F3 4c), as core §6 and 20260928259230 decide them, in memory ----------------------------------------

	/** Every release asked, in order (a replay included), and the reads each view's read set holds, by view: a path's
	 * last read. */
	readonly releases: { viewId: string; releaseId: string; reads: readonly ReleasedRead[] }[] = [];
	readonly readSets = new Map<string, Map<string, ReleasedRead>>();
	readonly #releaseAnswers = new Map<string, string>();
	/** Views a member holds: they record no reads (22023). */
	readonly memberHeld = new Set<string>();
	/** The next releases get no answer: `lost` files them first (the reply was lost), `down` does not. */
	releaseFailures: { mode: "lost" | "down"; count: number } = { mode: "down", count: 0 };
	/** When set, the core refuses every release not asked before, and why (the pause, the run check, and the like). */
	releaseRefusal: CoreRefusal["reason"] | undefined;
	/** When set, every release waits for it before it is heard. */
	releaseGate: Promise<void> | undefined;
	/** When set, called as each release is asked, by the view it is asked under; the release is heard once what it
	 * returns has settled. */
	releaseHook: ((viewId: string) => Promise<void> | undefined) | undefined;

	/** A release id used once per view: the same reads replay (the view's pass checked, open or not), others are refused
	 * (22023). A read of a path the view does not see now is refused whole (42501, as `qorpera_folder_release_pairs`
	 * re-resolves a receipt that names nothing). */
	async releaseReads(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		releaseId: string,
		reads: readonly ReleasedRead[],
	): Promise<ReleaseAnswer> {
		await this.releaseGate;
		await this.releaseHook?.(actor.viewId);
		this.releases.push({ viewId: actor.viewId, releaseId, reads });
		if (reads.length > 10_000 || reads.some((r) => r.path === "")) throw new CoreRefusal("invalid");
		const view = this.views.get(actor.viewId);
		if (!view || view.pass !== actor.pass || view.environmentId !== environmentId) throw new CoreRefusal("denied");
		const request = JSON.stringify(reads);
		const key = `${actor.viewId}:${releaseId}`;
		const earlier = this.#releaseAnswers.get(key);
		if (earlier !== undefined) {
			if (earlier !== request) throw new CoreRefusal("invalid", "Release id was used for other reads");
			return this.#released({ releaseId, replay: true });
		}
		this.#check(actor, environmentId);
		if (this.memberHeld.has(actor.viewId)) throw new CoreRefusal("invalid", MEMBER_HELD_READS);
		if (this.releaseRefusal) throw new CoreRefusal(this.releaseRefusal);
		if (this.releaseFailures.count > 0 && this.releaseFailures.mode === "down") {
			this.releaseFailures.count--;
			throw new Error("The database did not answer");
		}
		if (reads.some((r) => this.hidden(r.path)))
			throw new CoreRefusal("unreadable", "A released read is no longer readable");
		// A code host's view records nothing (F3 5a): its machine reaches no model.
		if (view.kind !== "code_host") {
			const set = this.readSets.get(this.readSetOf(actor.viewId)) ?? new Map<string, ReleasedRead>();
			for (const read of reads) set.set(read.path, read);
			this.readSets.set(this.readSetOf(actor.viewId), set);
		}
		this.#releaseAnswers.set(key, request);
		return this.#released({ releaseId, replay: false });
	}

	/** A release's answer, unless the next one is lost. */
	#released(answer: ReleaseAnswer): ReleaseAnswer {
		if (this.releaseFailures.count > 0 && this.releaseFailures.mode === "lost") {
			this.releaseFailures.count--;
			throw new Error("The answer was lost");
		}
		return answer;
	}

	// ---- Git leases (5b, core §6's lock protocol), in memory ------------------------------------------------------------

	/** The leases held, by file: the view holding it and the lease. A held lease does not show in listings here. */
	readonly gitLeases = new Map<string, { viewId: string; leaseId: string }>();
	/** Files whose lease is refused, with the reason. */
	readonly gitRefusals = new Map<string, string>();
	/** Every git publish and every release with units, in order. */
	readonly gitPublishes: { leaseId: string; units: readonly GitUnit[]; published: boolean }[] = [];
	#nextLease = 1;

	async gitLeaseTake(environmentId: string, actor: Extract<FolderActor, { kind: "view" }>, path: string) {
		this.#check(actor, environmentId);
		const reason = this.gitRefusals.get(path);
		if (reason) return { state: "refused", reason } as const;
		// The view's own lease answers held again; another's, busy.
		const held = this.gitLeases.get(path);
		if (held && held.viewId !== actor.viewId)
			return { state: "busy", leaseUntil: "2026-10-05T12:02:00.000Z", reason: null } as const;
		const leaseId = held?.leaseId ?? v(this.#nextLease++);
		this.gitLeases.set(path, { viewId: actor.viewId, leaseId });
		const place = gitPlace(path);
		const live = (p: string) => this.entries.get(p)?.version ?? null;
		return {
			state: "held",
			leaseId,
			path,
			versions: {
				file: live(path),
				reflog: live(gitReflog(path)),
				packedRefs: place.kind === "git" ? live(`${place.area}/repo.git/packed-refs`) : null,
			},
		} as const;
	}

	async gitLeaseRelease(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		units: readonly unknown[] | null,
	) {
		if (units === null) {
			// Released, held or not (it may have ended already).
			this.#check(actor, environmentId);
			const held = [...this.gitLeases].find(([, l]) => l.leaseId === leaseId && l.viewId === actor.viewId);
			if (held) this.gitLeases.delete(held[0]);
			return null;
		}
		const path = this.#leased(environmentId, actor, leaseId);
		const answer = this.#gitApply(leaseId, units as GitUnit[]);
		this.gitLeases.delete(path);
		return answer;
	}

	async gitLeasesDrop(environmentId: string, actor: Extract<FolderActor, { kind: "view" }>) {
		this.#check(actor, environmentId);
		const dropped = [...this.gitLeases].filter(([, lease]) => lease.viewId === actor.viewId).map(([path]) => path);
		for (const path of dropped) this.gitLeases.delete(path);
		return dropped;
	}

	async gitPublish(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		_operationKey: string,
		units: readonly unknown[],
	) {
		const path = this.#leased(environmentId, actor, leaseId);
		const answer = this.#gitApply(leaseId, units as GitUnit[]);
		if (answer.published) this.gitLeases.delete(path);
		return answer;
	}

	/** The file `leaseId` leases for the view: refused (42501) when the view does not hold it (it ended, or is another's). */
	#leased(environmentId: string, actor: Extract<FolderActor, { kind: "view" }>, leaseId: string): string {
		this.#check(actor, environmentId);
		const held = [...this.gitLeases].find(([, l]) => l.leaseId === leaseId && l.viewId === actor.viewId);
		if (!held) throw new CoreRefusal("denied", "Folder git lease is unavailable");
		return held[0];
	}

	/** One git change set: its objects land (one already there is saved as it is), and the ref and its log land at the
	 * versions the lease found or not at all (one written with none, onto nothing). The missing folders below the git
	 * directory are made, and count against its 1000 units; a git directory not in the folder lands nothing (446300). */
	#gitApply(leaseId: string, units: readonly GitUnit[]): GitPublish {
		const folders = new Set<string>();
		for (const u of units) {
			const segments = u.path.split("/");
			for (let n = 5; n < segments.length; n++) folders.add(segments.slice(0, n).join("/"));
		}
		if (units.length + folders.size > 1000) throw new CoreRefusal("invalid", "Change set is invalid");
		const live = (path: string) => this.entries.get(path)?.version ?? null;
		const commitId = v(this.#nextVersion++);
		const changed = (u: GitUnit) => !gitObjectPath(u.path) && live(u.path) !== (u.expectedVersion ?? null);
		const missing = units.some((u) => !this.entries.has(u.path.split("/").slice(0, 4).join("/")));
		const stale = missing || units.some(changed);
		this.gitPublishes.push({ leaseId, units, published: !stale });
		const now = "2026-10-05T12:00:00.000Z";
		const changes: FeedChange[] = [];
		const outcomes = units.map((u, i): CommitOutcome => {
			const saved = (version: string | null): CommitOutcome => ({
				unit: i + 1,
				outcome: "saved",
				reason: null,
				version,
			});
			if (missing) return { unit: i + 1, outcome: "conflict", reason: "parent_missing", version: null };
			if (stale && !gitObjectPath(u.path))
				return { unit: i + 1, outcome: "conflict", reason: "version_changed", version: null };
			const old = this.entries.get(u.path);
			if (u.op === "delete") {
				this.entries.delete(u.path);
				changes.push({ path: u.path, kind: "file", version: old!.version, op: "delete" });
				return saved(null);
			}
			if (old && u.expectedVersion === undefined) return saved(old.version);
			const segments = u.path.split("/");
			for (let n = 5; n < segments.length; n++) {
				const parent = segments.slice(0, n).join("/");
				if (this.entries.has(parent)) continue;
				const folder: CoreEntry = { path: parent, kind: "folder", version: v(this.#nextVersion++), updatedAt: now };
				this.entries.set(parent, folder);
				changes.push({ ...folder, op: "mkdir" });
			}
			const entry: CoreEntry = {
				path: u.path,
				kind: "file",
				version: v(this.#nextVersion++),
				...u.file,
				updatedAt: now,
			};
			this.entries.set(u.path, entry);
			changes.push({ ...entry, op: "write" });
			return saved(entry.version);
		});
		let seq: number | null = null;
		if (changes.length > 0) {
			seq = ++this.seq;
			this.journal.push({ seq, kind: "change_set", changes });
		}
		return { commitId, seq, published: !stale, units: outcomes };
	}

	/** A coding or code host view's renewal names its service (22023 without one): the first sets `served_by`, and
	 * another service's while it is set closes the view (`service_crashed`, F3 5a). */
	async renewView(viewId: string, pass: string, unsavedSince: string | null, service: string): Promise<ViewRenewal> {
		const view = this.views.get(viewId);
		if (!view || view.pass !== pass) throw new CoreRefusal("denied");
		if (this.renewalFails) throw new Error("The database did not answer");
		const served = view.kind === "coding_session" || view.kind === "code_host";
		if (served && !service) throw new CoreRefusal("invalid");
		view.renewals++;
		view.unsaved.push(unsavedSince);
		if (view.state === "open" && served) {
			if (view.servedBy !== null && view.servedBy !== service) {
				view.state = "closed";
				return { state: "closed", reason: "service_crashed" };
			}
			view.servedBy = service;
		}
		return view.state === "open"
			? {
					state: "open",
					leaseUntil: new Date(this.now() + 120_000).toISOString(),
					kind: view.kind,
					machineId: view.machineId,
					companyId: PROFILE,
					codingMachineId: view.codingMachineId,
					...(view.workerId !== undefined ? { workerId: view.workerId } : {}),
				}
			: { state: "closed", reason: "ended" };
	}

	readonly dataPasses: { viewId: string; database: string | null; pass: string }[] = [];
	dataPassFailure: Error | undefined;
	dataPassGate: Promise<void> | undefined;

	async machineDataPass(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		database: string | null,
	): Promise<MachineDataPass> {
		await this.dataPassGate;
		const view = this.#check(actor, environmentId);
		if (this.dataPassFailure) throw this.dataPassFailure;
		if (view?.kind !== "test_machine" && view?.kind !== "coding_session")
			throw new CoreRefusal("invalid", "A machine's data pass is for a company machine's view");
		const files = this.#visible(actor).filter((e) => e.kind === "file");
		const names = files.flatMap((e) => /^data\/([a-z][a-z0-9_]{0,39})\/database\.toml$/.exec(e.path)?.[1] ?? []);
		const entries = names
			.filter((name) => database === null || name === database)
			.flatMap((name) => [
				...files.filter((e) => e.path === `data/${name}/database.toml`),
				...["tables", "queries", "actions"].flatMap((part) =>
					files.filter(
						(e) =>
							e.path.startsWith(`data/${name}/${part}/`) &&
							!e.path.includes("/", `data/${name}/${part}/`.length),
					),
				),
			])
			.map((e) => {
				const authority = this.receipts?.(e.path);
				return { path: e.path, version: e.version, ...(authority ? { authority } : {}) };
			});
		if (database !== null && entries.length === 0) throw new CoreRefusal("invalid", NO_SUCH_DATABASE);
		const pass = `${String(this.dataPasses.length + 1).padStart(4, "0")}-data-pass-`.padEnd(43, "x");
		this.dataPasses.push({ viewId: actor.viewId, database, pass });
		return { pass, entries };
	}

	async serviceStopped(service: string): Promise<number> {
		this.stopped.push(service);
		let cleared = 0;
		for (const view of this.views.values())
			if (view.servedBy === service) {
				view.servedBy = null;
				cleared++;
			}
		return cleared;
	}
}

/** The execution host's machine, which may present run box views. */
export const EXEC_HOST: MachineRef = {
	project: "qn25b2",
	name: "qorpera-exec-node02",
	physicalId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
};

export function grants(): MountGrants {
	return new MountGrants(
		parseOperatorMounts([
			{
				id: "proof",
				environmentId: ENV,
				actor: { kind: "member", userId: MEMBER },
				machine: MACHINE,
				passSha256: hashOf(PASS),
			},
		]),
		[EXEC_HOST],
	);
}

/** The node's office project, where its company machines run (F3 4a). */
export const OFFICE_PROJECT = "qn25b2-office";
/** A company machine's allocation, and the machine the node made for it, named after it (`lxd-office-guest.ts`). */
export const ALLOCATION = "c0ffee00-1111-4222-8333-444455556666";
export const OFFICE: MachineRef = {
	project: OFFICE_PROJECT,
	name: `qorpera-office-${ALLOCATION.replaceAll("-", "")}`,
	physicalId: "cccccccc-dddd-4eee-8fff-000000000000",
};

/** No operator mount: the execution host presents run boxes, and the office project's machines their desktops. */
export function companyGrants(): MountGrants {
	return new MountGrants([], [EXEC_HOST], [OFFICE_PROJECT]);
}

/** The company's grants, serving its code host's `code_host` view too, from any machine (5c's grants serve it from
 * the code host's project), with shell command boundaries. */
export function codeHostGrants(): MountGrants {
	const grants = companyGrants();
	const coreAccess = grants.coreAccess.bind(grants);
	grants.coreAccess = (identity) =>
		identity.kind === "code_host" ? { write: true, command: true, admits: () => true } : coreAccess(identity);
	return grants;
}

/** The node's coding machine project (F3 5c), a coding machine, and the machine the node made for it, named after it. */
export const CODING_PROJECT = "qn25b2-coding";
export const CODING_MACHINE_ID = "c0de0000-1111-4222-8333-444455556666";
export const CODING: MachineRef = {
	project: CODING_PROJECT,
	name: `qorpera-coding-machine-${CODING_MACHINE_ID.replaceAll("-", "")}`,
	physicalId: "dddddddd-eeee-4fff-8000-111111111111",
};
/** The company's code host, alone in its own project (F3 5b). */
export const CODE_HOST: MachineRef = {
	project: `qorpera-codehost-${PROFILE.replaceAll("-", "")}`,
	name: "qorpera-codehost",
	physicalId: "eeeeeeee-ffff-4000-8111-222222222222",
};

/** As `companyGrants`, and the coding project's machines present their own coding sessions' views. */
export function codingGrants(): MountGrants {
	return new MountGrants([], [EXEC_HOST], [OFFICE_PROJECT], [CODING_PROJECT]);
}

/** A coding machine's secret values when its member has none (5j-5): what its executor sends before the machine's views
 * save anything. */
export function noSecrets(): SecretSet {
	return new SecretSet(Buffer.alloc(32), []);
}

/** The key a test's coding machine's secret values are hashed under. */
export const SECRET_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));

/** A value's keyed hashes as the coding executor makes them (secret-scan.ts), written apart from the scan's code; the
 * vectors in secret-scan.test.ts pin them. */
export function secretHashes(key: Buffer, value: string): SecretValue {
	const kw = createHmac("sha256", key).update("qorpera-secret-window/v1").digest();
	const kv = createHmac("sha256", key).update("qorpera-secret-value/v1").digest();
	const c = Array.from({ length: 8 }, (_, i) => kw.readUInt32BE(4 * i));
	const bytes = Buffer.from(value);
	let h = Math.imul(bytes.readUInt32BE(0) ^ (c[0] as number), (c[1] as number) | 1);
	h ^= h >>> 15;
	h = Math.imul(h ^ bytes.readUInt32BE(4) ^ (c[2] as number), (c[3] as number) | 1);
	h ^= h >>> 13;
	h = Math.imul(h ^ (c[4] as number), (c[5] as number) | 1);
	h ^= h >>> 16;
	h = Math.imul(h ^ (c[6] as number), (c[7] as number) | 1);
	return {
		length: bytes.byteLength,
		start: h >>> 12,
		whole: createHmac("sha256", kv).update(bytes).digest().toString("base64url", 0, 16),
	};
}

/** A coding machine's secret values, as its executor sends them: the hashes of `values` under `SECRET_KEY`. */
export function secretsOf(...values: string[]): SecretSet {
	return new SecretSet(
		SECRET_KEY,
		values.map((value) => secretHashes(SECRET_KEY, value)),
	);
}

/** A loose git object as git stores it (sha1): its path under a repository, `objects/xx/<38 hex>`, and its bytes, the
 * deflated "<type> <size>\0" and content. */
export function looseObject(
	type: "blob" | "tree" | "commit" | "tag",
	content: Buffer | string,
): {
	name: string;
	data: Buffer;
} {
	const body = typeof content === "string" ? Buffer.from(content) : content;
	const whole = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
	const oid = createHash("sha1").update(whole).digest("hex");
	return { name: `objects/${oid.slice(0, 2)}/${oid.slice(2)}`, data: deflateSync(whole) };
}

/** The node's test machine project (F3 6b), a test machine's placement, and the instance the node made for it, named
 * after it (`lxdCompanyMachineName`). */
export const TEST_PROJECT = "qn25b2-machines";
export const PLACEMENT = "7e570000-1111-4222-8333-444455556666";
export const TEST_MACHINE: MachineRef = {
	project: TEST_PROJECT,
	name: `qorpera-machine-${PLACEMENT.replaceAll("-", "")}`,
	physicalId: "ffffffff-0000-4111-8222-333333333333",
};

/** As `codingGrants`, and the test machine project's instances present their own test machines' views. */
export function testGrants(): MountGrants {
	return new MountGrants([], [EXEC_HOST], [OFFICE_PROJECT], [CODING_PROJECT], [TEST_PROJECT]);
}

/** The object gateway's route for the folder service, onto the stand-in share: each put checked against its hash,
 * stored, and catalogued. */
export class FakeUploads implements FolderUploads {
	readonly #root: string;
	readonly #core: FakeCore;
	readonly puts: string[] = [];
	/** The next puts fail (the gateway refused or was unreachable). */
	failures = 0;
	/** When set, a put's end waits for it. */
	endGate: Promise<void> | undefined;

	constructor(root: string, core: FakeCore) {
		this.#root = root;
		this.#core = core;
	}

	start(_environmentId: string, _actor: FolderActor, intentId: string, sha256: string, bytes: number): Upload {
		const parts: Buffer[] = [];
		return {
			write: async (part) => {
				parts.push(part);
			},
			end: async () => {
				await this.endGate;
				if (this.failures > 0) {
					this.failures--;
					throw new Error("The gateway did not store it");
				}
				const body = Buffer.concat(parts);
				if (body.byteLength !== bytes || hashOf(body) !== sha256) throw new Error("Not the object it names");
				if (this.#core.intents.get(intentId)?.objects.get(sha256) !== bytes) throw new Error("Not in the intent");
				await mkdir(join(this.#root, PROFILE), { recursive: true });
				await writeFile(join(this.#root, PROFILE, sha256), body);
				this.#core.catalog.set(sha256, bytes);
				this.#core.intents.get(intentId)!.put.add(sha256);
				this.puts.push(sha256);
			},
			abort: () => undefined,
		};
	}
}

/** A writable operator mount of the member (or the platform), optionally publishing after a quiet period. */
export function writableGrants(quietMs?: number, platform = false): MountGrants {
	return new MountGrants(
		parseOperatorMounts([
			{
				id: "proof",
				environmentId: ENV,
				actor: platform ? { kind: "platform" } : { kind: "member", userId: MEMBER },
				machine: MACHINE,
				passSha256: hashOf(PASS),
				write: true,
				...(quietMs === undefined ? {} : { quietMs }),
			},
		]),
		[EXEC_HOST],
	);
}
