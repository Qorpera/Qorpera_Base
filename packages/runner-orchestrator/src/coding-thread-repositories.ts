import {
	type CloudCodingRepository,
	isRecord,
	parseBoundedText,
	parseCloudCodingRepository,
	parseInteger,
	parseUuid,
	THREAD_LIMITS,
	THREAD_SETTLED_STATES,
	type ThreadCheckout,
	type ThreadCheckoutFailed,
	type ThreadClaim,
	type ThreadClaimedThing,
	type ThreadHandInChecked,
	type ThreadHandInToCheck,
	type ThreadSettled,
} from "@qorpera/contracts";
import {
	addCodeWorktree,
	CODE_AREA_IN_QORPERA_REF,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	codeAreaPath,
	MAX_READ,
	PLATFORM_COMMITTER,
	type Run,
	SHA,
	tail,
	withJob,
} from "./code-host-jobs.ts";
import { ensureSurfaceStarterRepository, rebaseSessionChanges } from "./code-host-surfaces.ts";
import type { CodingFolderRepositorySession } from "./coding-folder-repositories.ts";

export const THREAD_HAND_IN_CHECK_ATTEMPTS = 2;

export interface CodingThreadRepositories {
	checkOutThings(
		session: CodingFolderRepositorySession,
		things: readonly ThreadClaimedThing[],
		saved: () => Promise<boolean>,
		signal: AbortSignal,
	): Promise<readonly (ThreadCheckout | ThreadCheckoutFailed)[]>;
	checkHandIn(
		session: CodingFolderRepositorySession,
		handIn: Pick<ThreadHandInToCheck, "headSha" | "settled">,
		signal: AbortSignal,
	): Promise<ThreadHandInChecked>;
}

const INVALID_THREAD = "Invalid coding claim";
const INVALID_HAND_INS = "Invalid thread hand-ins";
const SUBPATH = /^(?!\.{1,2}(?:\/|$))[^/\0\n\r]+(?:\/(?!\.{1,2}(?:\/|$))[^/\0\n\r]+)*$/;

function settledList(value: unknown, failure: string): readonly ThreadSettled[] {
	if (!Array.isArray(value) || value.length > THREAD_LIMITS.settled) throw new Error(failure);
	return value.map((item) => {
		const state = isRecord(item) ? THREAD_SETTLED_STATES.find((known) => known === item.state) : undefined;
		if (!isRecord(item) || !state || typeof item.headSha !== "string" || !SHA.test(item.headSha))
			throw new Error(failure);
		const ends = (given: unknown) => {
			if (given === undefined) return undefined;
			if (!Array.isArray(given) || given.length > THREAD_LIMITS.settled) throw new Error(failure);
			return given.map((end) => {
				if (typeof end !== "string" || !SHA.test(end)) throw new Error(failure);
				return end;
			});
		};
		const parts = ends(item.parts),
			back = ends(item.back);
		return { state, headSha: item.headSha, ...(parts ? { parts } : {}), ...(back ? { back } : {}) };
	});
}

function claimedThing(value: unknown): ThreadClaimedThing {
	if (
		!isRecord(value) ||
		typeof value.recorded !== "boolean" ||
		typeof value.started !== "boolean" ||
		!(value.subpath === null || (typeof value.subpath === "string" && SUBPATH.test(value.subpath)))
	)
		throw new Error(INVALID_THREAD);
	return {
		surfaceId: parseUuid(value.surfaceId, INVALID_THREAD),
		slug: parseBoundedText(value.slug, INVALID_THREAD, 400),
		title: parseBoundedText(value.title, INVALID_THREAD, 400),
		repository: parseCloudCodingRepository(value.repository),
		subpath: value.subpath,
		started: value.started,
		recorded: value.recorded,
		settled: settledList(value.settled, INVALID_THREAD),
	};
}

export function parseThreadClaim(value: unknown): ThreadClaim {
	if (!isRecord(value) || !Array.isArray(value.things) || value.things.length > THREAD_LIMITS.things)
		throw new Error(INVALID_THREAD);
	const things = value.things.map(claimedThing);
	if (new Set(things.map((thing) => thing.surfaceId)).size !== things.length) throw new Error(INVALID_THREAD);
	return {
		threadId: parseUuid(value.threadId, INVALID_THREAD),
		number: parseInteger(value.number, INVALID_THREAD, 1, Number.MAX_SAFE_INTEGER),
		round: parseInteger(value.round, INVALID_THREAD, 1, Number.MAX_SAFE_INTEGER),
		things,
	};
}

export function parseThreadHandInsToCheck(value: unknown): readonly ThreadHandInToCheck[] {
	if (!isRecord(value) || !Array.isArray(value.handIns)) throw new Error(INVALID_HAND_INS);
	return value.handIns.map((item) => {
		if (
			!isRecord(item) ||
			typeof item.headSha !== "string" ||
			!SHA.test(item.headSha) ||
			typeof item.checks !== "boolean"
		)
			throw new Error(INVALID_HAND_INS);
		return {
			handInId: parseUuid(item.handInId, INVALID_HAND_INS),
			surfaceId: parseUuid(item.surfaceId, INVALID_HAND_INS),
			repository: parseCloudCodingRepository(item.repository),
			headSha: item.headSha,
			checks: item.checks,
			settled: settledList(item.settled, INVALID_HAND_INS),
		};
	});
}

export function holdHandedIn(thread: ThreadClaim, open: readonly ThreadHandInToCheck[] | null): ThreadClaim {
	const held = new Set(open?.map((one) => codeAreaPath(one.repository)));
	return {
		...thread,
		things: thread.things.map((thing) => ({
			...thing,
			recorded: thing.recorded || open === null || held.has(codeAreaPath(thing.repository)),
		})),
	};
}

export function thingsNotCheckedOut({ things }: ThreadClaim): readonly ThreadCheckoutFailed[] {
	return things.map(({ surfaceId }) => ({
		surfaceId,
		says: "This coding service keeps no repositories in the company's folder, so it could not be checked out.",
	}));
}

export interface ThreadRepositoryAsk {
	readonly repository: CloudCodingRepository;
	readonly workerId: string;
	readonly recorded: boolean;
	readonly settled: readonly ThreadSettled[];
	readonly starter: { readonly title: string; readonly slug: string } | null;
	readonly saved: () => Promise<boolean>;
}

export interface ThreadRepositoryStands {
	readonly mainSha: string;
	readonly headSha: string;
	readonly behindMain: number;
	readonly stillHolds: string | null;
}

export function threadRepositoryAsks(
	things: readonly ThreadClaimedThing[],
	workerId: string,
	saved: () => Promise<boolean>,
): ReadonlyMap<string, ThreadRepositoryAsk> {
	const asks = new Map<string, ThreadRepositoryAsk>();
	for (const thing of things) {
		const area = codeAreaPath(thing.repository);
		const known = asks.get(area);
		asks.set(area, {
			repository: thing.repository,
			workerId,
			recorded: thing.recorded || known?.recorded === true,
			settled: known?.settled ?? thing.settled,
			starter: thing.started || (known && known.starter === null) ? null : { title: thing.title, slug: thing.slug },
			saved,
		});
	}
	return asks;
}

function branchOf(workerId: string): string {
	return `refs/heads/qorpera/coding/${workerId}`;
}

async function keptMain(run: Run, also: string): Promise<{ mainSha: string; alsoSha: string | null }> {
	const base = `refs/heads/${run.repository.baseBranch}`;
	const refs = await run.refsNamed([CODE_AREA_IN_QORPERA_REF, base, also]);
	if (refs(CODE_AREA_IN_QORPERA_REF) === null) throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
	const mainSha = refs(base);
	if (!mainSha) throw new CodeHostRefusal("CODE_HOST_AREA_NO_BASE", [base]);
	return { mainSha, alsoSha: refs(also) };
}

const CARRIED = "Qorpera-Carried";
const CARRIED_AT_MOST = 100;

interface OwnCommit {
	readonly sha: string;
	readonly parents: readonly string[];
	readonly written: string;
	readonly subject: string;
	readonly carried: readonly string[];
}

async function commitsBeyond(run: Run, mainSha: string, heads: readonly string[]): Promise<readonly OwnCommit[]> {
	if (!heads.length) return [];
	const out = await run.gitOk(
		run.repo,
		[
			"log",
			"--topo-order",
			`--format=%H%x00%P%x00%at %ae%x00%s%x00%(trailers:key=${CARRIED},valueonly,separator=%x2C)`,
			`^${mainSha}`,
			...heads,
			"--",
		],
		"CODE_HOST_INSPECT_FAILED",
		{ maximumOutputBytes: MAX_READ },
	);
	return out
		.toString("utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [sha = "", parents = "", written = "", subject = "", carried = ""] = line.split("\0");
			if (!SHA.test(sha)) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", "git named no commit");
			return {
				sha,
				parents: parents.split(" ").filter(Boolean),
				written,
				subject: subject.slice(0, 200),
				carried: carried.split(/[\s,]+/).filter((one) => SHA.test(one)),
			};
		});
}

async function patchesOf(run: Run, commits: readonly string[]): Promise<ReadonlyMap<string, string>> {
	if (!commits.length) return new Map();
	const out = await run.sh(
		'git=$1; repo=$2; shift 2; printf "%s\\n" "$@" | "$git" --no-replace-objects --git-dir="$repo" diff-tree --stdin --root -r -p --binary --full-index | "$git" patch-id --stable',
		[run.layout.git, run.repo, ...commits],
	);
	if (out.status !== 0) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", tail(out.stderr));
	return new Map(
		out.stdout
			.toString("latin1")
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [patch = "", sha = ""] = line.split(" ");
				return [sha, patch];
			}),
	);
}

async function isAncestor(run: Run, ancestor: string, of: string): Promise<boolean> {
	const asked = await run.git(run.repo, ["merge-base", "--is-ancestor", ancestor, of]);
	if (asked.status > 1) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", tail(asked.stderr));
	return asked.status === 0;
}

async function treeOf(run: Run, commit: string): Promise<string> {
	const tree = await run.gitOk(run.repo, ["rev-parse", "--verify", `${commit}^{tree}`], "CODE_HOST_INSPECT_FAILED");
	return tree.toString("latin1").trim();
}

async function commitOf(run: Run, tree: string, parent: string, message: readonly string[]): Promise<string> {
	const made = await run.gitOk(
		run.repo,
		[...PLATFORM_COMMITTER, "commit-tree", tree, "-p", parent, ...message.flatMap((part) => ["-m", part])],
		"CODE_HOST_REBASE_FAILED",
	);
	const sha = made.toString("latin1").trim();
	if (!SHA.test(sha)) throw new CodeHostJobFailure("CODE_HOST_REBASE_FAILED", "commit-tree made no commit");
	return sha;
}

async function mergedTree(run: Run, args: readonly string[]): Promise<string | null> {
	const merged = await run.git(run.repo, ["merge-tree", "--write-tree", "--no-messages", "--name-only", ...args], {
		maximumOutputBytes: MAX_READ,
	});
	if (merged.status === 1) return null;
	const tree = merged.stdout.toString("latin1").split("\n")[0] ?? "";
	if (merged.status !== 0 || !SHA.test(tree))
		throw new CodeHostJobFailure("CODE_HOST_REBASE_FAILED", tail(merged.stderr));
	return tree;
}

async function mainHoldsAllOf(run: Run, mainSha: string, headSha: string): Promise<boolean> {
	return (await mergedTree(run, [mainSha, headSha])) === (await treeOf(run, mainSha));
}

async function leftMainAt(run: Run, mainSha: string, sha: string): Promise<string> {
	const left = (await run.gitOk(run.repo, ["merge-base", mainSha, sha], "CODE_HOST_INSPECT_FAILED"))
		.toString("latin1")
		.trim();
	if (!SHA.test(left)) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", "git named no merge base");
	return left;
}

async function onTheMainItHolds(run: Run, leftMain: string, sha: string): Promise<string | null> {
	if (await isAncestor(run, leftMain, sha)) return sha;
	// WHY: main was merged in after this commit, perhaps by hand. Measured from the commit alone, main's own changes would
	// count as later work and clash with themselves, so the start holds that main as well.
	const tree = await mergedTree(run, [leftMain, sha]);
	return tree && (await commitOf(run, tree, leftMain, ["What was settled, on the main it was merged with"]));
}

async function withoutSettled(
	run: Run,
	input: { readonly leftMain: string; readonly upTo: string; readonly headSha: string; readonly onto: string },
): Promise<string | null> {
	const from = await onTheMainItHolds(run, input.leftMain, input.upTo);
	return from && (await mergedTree(run, [`--merge-base=${from}`, input.onto, input.headSha]));
}

interface SettledOwner {
	readonly headSha: string;
	readonly refused: boolean;
	readonly back: boolean;
	below: string | null;
}

// WHY: a commit belongs to the innermost settled hand-in that holds it. Work that landed stays landed when something on
// top of it or beside it is dropped, and work that was taken back stays so when something on top of it has landed.
function ownersOf(commits: readonly OwnCommit[], settled: readonly ThreadSettled[]): ReadonlyMap<string, SettledOwner> {
	const bySha = new Map(commits.map((one) => [one.sha, one]));
	const down = (head: string, goesOn: (sha: string) => boolean): ReadonlySet<string> => {
		const seen = new Set<string>();
		for (const next = [head]; next.length; ) {
			const one = bySha.get(next.pop() as string);
			if (!one || seen.has(one.sha)) continue;
			seen.add(one.sha);
			if (goesOn(one.sha)) next.push(...one.parents);
		}
		return seen;
	};
	const heads = new Map<string, SettledOwner>();
	const ends = (at: string, refused: boolean, back: boolean) => {
		if (!heads.has(at)) heads.set(at, { headSha: at, refused, back, below: null });
	};
	for (const { headSha, state, parts, back } of settled) {
		const refused = state !== "landed";
		for (const at of parts ?? []) ends(at, refused, false);
		for (const at of back ?? []) ends(at, false, true);
		ends(headSha, refused, false);
	}
	const owners = new Map<string, SettledOwner>();
	for (const { sha } of [...commits].reverse()) {
		const head = heads.get(sha);
		if (head) for (const one of down(sha, (at) => !owners.has(at))) if (!owners.has(one)) owners.set(one, head);
	}
	for (const head of heads.values()) {
		if (head.refused || head.back) continue;
		const inside = down(head.headSha, () => true);
		for (const sha of inside) {
			const owner = owners.get(sha);
			if (owner?.refused && !inside.has(owner.headSha)) owners.set(sha, head);
		}
	}
	for (const head of heads.values()) {
		if (!owners.has(head.headSha)) owners.set(head.headSha, head);
		down(head.headSha, (sha) => {
			if (owners.get(sha) === head) return true;
			head.below ??= sha;
			return false;
		});
	}
	return owners;
}

async function holdsRefused(
	run: Run,
	input: { readonly mainSha: string; readonly leftMain: string; readonly headSha: string },
	{ headSha: refused, below }: SettledOwner,
): Promise<boolean> {
	if (!(await run.isCommit(run.repo, refused))) return true;
	const leftMain = await leftMainAt(run, input.mainSha, refused);
	const start = below ? await onTheMainItHolds(run, leftMain, below) : leftMain;
	if (start === null) return true;
	const without = await mergedTree(run, [`--merge-base=${refused}`, input.headSha, start]);
	if (without === (await treeOf(run, input.headSha))) return false;
	const again = await mergedTree(run, [`--merge-base=${start}`, input.leftMain, refused]);
	return again !== (await treeOf(run, input.leftMain));
}

interface Settled {
	readonly leftMain: string;
	readonly refused: readonly OwnCommit[];
	readonly later: readonly OwnCommit[];
	readonly upTo: string | null;
	readonly landed: string | null;
}

async function settledIn(
	run: Run,
	input: {
		readonly mainSha: string;
		readonly leftMain: string;
		readonly headSha: string;
		readonly settled: readonly ThreadSettled[];
	},
): Promise<Settled> {
	const { mainSha, leftMain, headSha, settled } = input;
	const nothing = { leftMain, refused: [], later: [], upTo: null, landed: null };
	if (!settled.length) return nothing;
	const there = await run.areCommits(
		run.repo,
		settled.map((one) => one.headSha),
	);
	const own = await commitsBeyond(run, mainSha, [headSha]);
	const settledOnes = await commitsBeyond(
		run,
		mainSha,
		settled.filter((_, at) => there[at]).map((one) => one.headSha),
	);
	const owners = ownersOf(settledOnes, settled);

	const mine = new Set(own.map((one) => one.sha));
	const rewritten = own
		.filter((one) => one.parents.length < 2 && !owners.has(one.sha))
		.flatMap((one) =>
			settledOnes
				.filter((was) => was.written === one.written && !mine.has(was.sha))
				.map((was) => ({ one, was, owner: owners.get(was.sha) })),
		);
	const patches = await patchesOf(run, [...new Set(rewritten.flatMap(({ one, was }) => [one.sha, was.sha]))]);
	const out = new Set<string>(),
		mixed = new Set<string>();
	const from = new Map<string, Set<SettledOwner>>();
	const isFrom = (sha: string, owner: SettledOwner | undefined) => {
		if (owner?.refused) from.set(sha, (from.get(sha) ?? new Set()).add(owner));
	};
	const settledBy = (sha: string) => {
		const owner = owners.get(sha);
		return owner?.back ? undefined : owner;
	};
	for (const { sha, carried } of own) {
		const parts = owners.has(sha) ? [settledBy(sha)] : carried.map(settledBy);
		if (parts.length && parts.every(Boolean)) out.add(sha);
		else if (parts.some((part) => part?.refused)) mixed.add(sha);
		for (const part of parts) isFrom(sha, part);
	}
	for (const { one, was, owner } of rewritten) {
		const patch = patches.get(one.sha);
		const same = patch !== undefined && patch === patches.get(was.sha);
		if (!owner || owner.back || (!same && !(owner.refused && one.subject === was.subject))) continue;
		(same ? out : mixed).add(one.sha);
		isFrom(one.sha, owner);
	}
	if (!out.size && !mixed.size) return nothing;

	const newest = own.find((one) => out.has(one.sha));
	const bySha = new Map(own.map((one) => [one.sha, one]));
	const below = new Set<string>();
	for (const next = newest ? [newest.sha] : []; next.length; ) {
		const one = bySha.get(next.pop() as string);
		if (!one || below.has(one.sha)) continue;
		below.add(one.sha);
		// WHY: what may come back goes off the branch with the refused work that stands on it, and comes back on its own.
		if (owners.get(one.sha)?.back) out.add(one.sha);
		next.push(...one.parents);
	}
	const whole = !mixed.size && below.size === out.size && [...out].every((sha) => below.has(sha));
	const upTo = whole && newest ? newest.sha : null;
	const landedHeads = new Set(settled.filter((one) => one.state === "landed").map((one) => one.headSha));
	const landed = own.find((one) => landedHeads.has(one.sha))?.sha ?? null;
	// WHY: history alone can't say it. Work that was taken back on main, or on the branch itself, leaves its commits
	// there and nothing of it beyond main.
	if (
		upTo &&
		(await withoutSettled(run, { leftMain, upTo, headSha, onto: leftMain })) === (await treeOf(run, headSha))
	)
		return { ...nothing, landed };
	const held = new Set<SettledOwner>();
	for (const owner of new Set([...from.values()].flatMap((owners) => [...owners])))
		if (await holdsRefused(run, { mainSha, leftMain, headSha }, owner)) held.add(owner);
	return {
		leftMain,
		refused: own.filter((one) => [...(from.get(one.sha) ?? [])].some((owner) => held.has(owner))),
		later: own.filter((one) => !out.has(one.sha)),
		upTo,
		landed,
	};
}

async function laterWorkOnMain(
	run: Run,
	mainSha: string,
	headSha: string,
	{ leftMain, upTo, later }: Settled,
): Promise<string | null> {
	if (!upTo) return null;
	if (upTo === headSha) return mainSha;
	const tree = await withoutSettled(run, { leftMain, upTo, headSha, onto: mainSha });
	if (tree === null) return null;
	if (tree === (await treeOf(run, mainSha))) return mainSha;
	const written = later.filter((one) => one.parents.length < 2);
	const list = written.slice(0, 50).map((one) => `- ${one.subject}`);
	const message = written.length === 1 ? [written[0]?.subject ?? ""] : ["Later work, put on main", list.join("\n")];
	const carried = [...new Set([headSha, ...later.flatMap((one) => [one.sha, ...one.carried])])];
	return await commitOf(run, tree, mainSha, [
		...message.filter(Boolean),
		carried
			.slice(0, CARRIED_AT_MOST)
			.map((sha) => `${CARRIED}: ${sha}`)
			.join("\n"),
	]);
}

function stillHolds(baseBranch: string, { refused, upTo }: Settled, why: string): string {
	const shown = refused.slice(0, 3).map((one) => `${one.sha.slice(0, 9)} ${JSON.stringify(one.subject.slice(0, 80))}`);
	const more = refused.length - shown.length;
	const wayOut = upTo
		? `Take it out with: git rebase --onto ${baseBranch} ${upTo.slice(0, 12)}`
		: `Take these commits out with git rebase --onto ${baseBranch}, and keep the others`;
	return `The branch still holds work that was dropped or taken back: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. ${why}${wayOut}. It can't be handed in with that inside. If it is wanted after all, commit it anew.`;
}

type Look =
	| { readonly state: "missing" }
	| { readonly state: "absent"; readonly mainSha: string }
	| {
			readonly state: "present";
			readonly mainSha: string;
			readonly headSha: string;
			readonly behindMain: number;
			readonly goesTo: string | null;
			readonly settled: Settled | null;
	  };

async function look(job: CodeHostJob, ask: ThreadRepositoryAsk): Promise<Look> {
	const { repository, workerId } = ask;
	return await withJob(job, repository, async (run) => {
		const area = await run.prepare(workerId);
		if (!area.seeded) return { state: "missing" };
		const { mainSha, alsoSha: headSha } = await keptMain(run, branchOf(workerId));
		const { tree, admin, locked } = area.worktree ?? {};
		if (!headSha || tree !== "directory" || admin !== "directory" || locked !== "file")
			return { state: "absent", mainSha };
		const treePath = `${run.code}/worktrees/${workerId}`,
			adminPath = `${run.repo}/worktrees/${workerId}`;
		const [link, back] = await run.readMany([`${treePath}/.git`, `${adminPath}/gitdir`]);
		if (!link?.equals(Buffer.from(`gitdir: ${adminPath}\n`)) || !back?.equals(Buffer.from(`${treePath}/.git\n`)))
			return { state: "absent", mainSha };
		const present = { state: "present" as const, mainSha, headSha };
		if (headSha === mainSha) return { ...present, behindMain: 0, goesTo: null, settled: null };
		const counts = /^(\d+)\t(\d+)\n$/.exec(
			(
				await run.gitOk(
					run.repo,
					["rev-list", "--left-right", "--count", `${mainSha}...${headSha}`],
					"CODE_HOST_INSPECT_FAILED",
				)
			).toString("latin1"),
		);
		if (!counts) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", "git did not count the commits");
		const behindMain = Number(counts[1]),
			own = Number(counts[2]);
		if (own === 0 || (behindMain > 0 && (await mainHoldsAllOf(run, mainSha, headSha))))
			return { ...present, behindMain, goesTo: ask.recorded ? null : mainSha, settled: null };
		const left = ask.settled.length ? await run.git(run.repo, ["merge-base", mainSha, headSha]) : null;
		const leftMain = left?.stdout.toString("latin1").trim() ?? "";
		if (left?.status !== 0 || !SHA.test(leftMain)) return { ...present, behindMain, goesTo: null, settled: null };
		const settled = await settledIn(run, { mainSha, leftMain, headSha, settled: ask.settled });
		const goesTo = ask.recorded ? null : await laterWorkOnMain(run, mainSha, headSha, settled);
		return { ...present, behindMain, goesTo, settled };
	});
}

async function stand(
	job: CodeHostJob,
	ask: ThreadRepositoryAsk,
	found: Extract<Look, { state: "present" }>,
): Promise<ThreadRepositoryStands> {
	const { mainSha, headSha, behindMain, goesTo, settled } = found;
	const stays = (why: string) => ({
		mainSha,
		headSha,
		behindMain,
		stillHolds: settled?.refused.length ? stillHolds(ask.repository.baseBranch, settled, why) : null,
	});
	if (goesTo === null)
		return stays(
			ask.recorded
				? "Nothing was moved, because a hand-in from this branch still waits for its answer. "
				: "It can't be told apart from later work on the same lines, so nothing was moved. ",
		);
	const notNow = "The checkout could not be moved just now; the next round tries again. ";
	if (!(await ask.saved())) return stays(notNow);
	const moved = await rebaseSessionChanges(job, {
		repository: ask.repository,
		workerId: ask.workerId,
		ontoSha: goesTo,
		remainingChanges: [],
		updateBranchRef: true,
		allowedBranchTips: [headSha],
	});
	if (moved.status !== "clean")
		return stays(
			moved.status === "deferred" && moved.reason === "worktree_dirty"
				? "Uncommitted work, or a merge or rebase that isn't finished, lies in the checkout, so nothing was moved: finish it, commit it or remove it first. "
				: notNow,
		);
	if (moved.worktreeSynced === false)
		throw new CodeHostJobFailure("CODE_HOST_REBASE_FAILED", "the worktree did not follow its branch");
	return { mainSha, headSha: moved.branchHeadSha, behindMain: 0, stillHolds: null };
}

export async function standThreadWorktree(
	job: CodeHostJob,
	ask: ThreadRepositoryAsk,
): Promise<ThreadRepositoryStands | null> {
	const found = await look(job, ask);
	if (found.state === "present") return await stand(job, ask, found);
	if (found.state === "missing" && !ask.starter)
		throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [codeAreaPath(ask.repository)]);
	return null;
}

export async function makeThreadWorktree(job: CodeHostJob, ask: ThreadRepositoryAsk): Promise<ThreadRepositoryStands> {
	let found = await look(job, ask);
	if (found.state === "missing") {
		if (!ask.starter) throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [codeAreaPath(ask.repository)]);
		const { mainSha } = await ensureSurfaceStarterRepository(job, { repository: ask.repository, ...ask.starter });
		found = { state: "absent", mainSha };
	}
	if (found.state === "absent") {
		const added = await addCodeWorktree(job, {
			repository: ask.repository,
			workerId: ask.workerId,
			baseSha: found.mainSha,
			preferCurrentBase: true,
		});
		if (!added.headSha)
			throw new CodeHostRefusal("CODE_HOST_WORKTREE_NO_BRANCH", [
				`${codeAreaPath(ask.repository)}/worktrees/${ask.workerId}`,
			]);
		found = await look(job, ask);
	}
	if (found.state !== "present")
		throw new CodeHostJobFailure("CODE_HOST_WORKTREE_FAILED", "the worktree is not there");
	return await stand(job, ask, found);
}

export async function threadHandInStands(
	job: CodeHostJob,
	input: {
		readonly repository: CloudCodingRepository;
		readonly workerId: string;
		readonly headSha: string;
		readonly settled: readonly ThreadSettled[];
	},
): Promise<{ readonly parentSha: string } | Exclude<ThreadHandInChecked, { outcome: "staged" }>> {
	const { repository, workerId, headSha } = input;
	return await withJob(job, repository, async (run) => {
		if (!(await run.prepare()).seeded) throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
		const branch = branchOf(workerId);
		const { mainSha, alsoSha: tip } = await keptMain(run, branch);
		if (!(await run.isCommit(run.repo, headSha))) throw new CodeHostRefusal("CODE_HOST_EXPORT_MOVED", [branch]);
		const left = await run.git(run.repo, ["merge-base", mainSha, headSha]);
		if (left.status === 1) return { outcome: "refused", says: threadHandInUnrelated(repository.baseBranch) };
		const leftMain = left.stdout.toString("latin1").trim();
		if (left.status !== 0 || !SHA.test(leftMain))
			throw new CodeHostJobFailure("CODE_HOST_EXPORT_FAILED", tail(left.stderr));
		if (leftMain === headSha || (await mainHoldsAllOf(run, mainSha, headSha))) return { outcome: "unchanged" };
		const settled = await settledIn(run, { mainSha, leftMain, headSha, settled: input.settled });
		if (settled.refused.length) {
			const moved = tip !== null && tip !== headSha && !(await isAncestor(run, headSha, tip));
			return {
				outcome: "refused",
				says: `The change was not staged for preview. ${
					moved
						? "It holds work that was dropped or taken back. The branch has moved since: look at what it holds now and hand in its latest commit."
						: stillHolds(repository.baseBranch, settled, "")
				}`,
			};
		}
		return {
			parentSha: settled.landed && (await isAncestor(run, leftMain, settled.landed)) ? settled.landed : leftMain,
		};
	});
}

export function threadHandInUnrelated(baseBranch: string): string {
	return `The change was not staged for preview: its history has nothing in common with ${baseBranch}. Put the work on a branch that starts from ${baseBranch}, commit and hand it in again.`;
}

export function threadCheckoutRefused(error: CodeHostRefusal | CodeHostJobFailure): string {
	const where =
		error instanceof CodeHostRefusal && error.paths.length
			? `: ${error.paths
					.slice(0, 5)
					.map((path) => JSON.stringify(path.slice(0, 200)))
					.join(", ")}${error.paths.length > 5 ? ` and ${error.paths.length - 5} more` : ""}`
			: "";
	switch (error.code) {
		case "CODE_HOST_RESTORE_IN_PROGRESS":
			return "Its repository is being restored from its copy. Nothing was changed; a later round finds it there again.";
		case "CODE_HOST_NOT_SEEDED":
			return "Its repository is gone from the company's folder. Nothing was made in its place. Somebody has to restore it from its copy first.";
		case "CODE_HOST_AREA_FROM_GITHUB":
			return "Its repository is kept on GitHub. A thread works only in repositories that Qorpera keeps.";
		case "CODE_HOST_FILE_TOO_LARGE":
			return `Its repository holds files larger than 256 MiB, which a checkout here does not take${where}.`;
		case "CODE_HOST_NAMES_DIFFER_BY_CASE":
		case "CODE_HOST_NAMES_NOT_UTF8":
		case "CODE_HOST_NAMES_NOT_NFC":
		case "CODE_HOST_NAMES_FOLDER_REFUSES":
			return `Its repository holds file or folder names the company's folder does not take${where}.`;
		case "CODE_HOST_WORKTREE_CHANGED":
		case "CODE_HOST_WORKTREE_INCOMPLETE":
		case "CODE_HOST_WORKTREE_NO_BRANCH":
			return `The thread's own checkout of it is damaged${where}. Nothing was changed there, and work that is in it is still there.`;
		default:
			return `It could not be checked out. Nothing was changed; the next round tries again. [code=${error.code}]`;
	}
}
