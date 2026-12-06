import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
	type CloudCodingRepository,
	folderKey,
	isUuid,
	parseCloudCodingRepository,
	SHA256_HEX_PATTERN,
} from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import {
	CODE_BUNDLE_MAXIMUM_BYTES,
	CODE_BUNDLE_NAME,
	type CodeBundleManifest,
	type CodeBundleStore,
	type CodeBundleTarget,
	type CodeBundleWriter,
	codeBundleName,
} from "./code-bundle-store.ts";
import {
	type bundleCodeArea,
	CODE_AREA_CONFIG,
	CODE_AREA_IN_QORPERA_REF,
	CODE_AREA_RESTORING,
	type CodeAreaRef,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	type checkCodeArea,
	closed,
	codeRefsSha256,
	keptRefs,
	keptRepositoryOf,
	MAX_PACK,
	MAX_READ,
	moveBase,
	type Run,
	SHA,
	SHA256,
	tail,
	withJob,
	ZERO,
} from "./code-host-jobs.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import { CodingControlBusy } from "./coding-executor.ts";

export const CODE_RESTORING_SCHEMA = "qorpera.code-restoring/v1";
export const CODE_SET_ASIDE_FOLDER = "_set-aside";
export const CODE_RESTORE_RPCS = ["qorpera_code_request_step", "qorpera_code_restore_record"] as const;

export interface CodeRestoreBundle {
	name: string;
	sha256: string;
	bytes: number;
	refsSha256: string;
	mainSha: string;
}

export interface CodeRestoringMark {
	schema: typeof CODE_RESTORING_SCHEMA;
	requestId: string;
	bundle: string;
	at: string;
	step: "closed" | "emptied";
	setAside: string | null;
	previousMainSha: string | null;
}

const AT = /^\d{8}T\d{6}Z$/;
const FIXED = /^[A-Z][A-Z0-9_]{2,80}$/;
const FAILED = "CODE_HOST_RESTORE_FAILED";
const REFS_MOVED = "CODE_HOST_RESTORE_REFS_MOVED";
const BUNDLE_FAILED = "CODE_HOST_RESTORE_BUNDLE_FAILED";
const MAX_MARK = 4096;
const MOVE_BATCH = 20;

export function codeSetAsidePath(repository: CloudCodingRepository, at: string): string {
	const { owner, name } = keptRepositoryOf(repository);
	if (typeof at !== "string" || !AT.test(at)) throw new Error("INVALID_CODE_HOST_JOB");
	return `code/${CODE_SET_ASIDE_FOLDER}/${owner}/at-${at}/${name}`;
}

function asideOf(run: Run, at: string): { aside: string; folders: [string, string, string, string] } {
	const aside = codeSetAsidePath(run.repository, at),
		target = `${run.layout.companyRoot}/${aside}`,
		time = posix.dirname(target),
		owner = posix.dirname(time);
	return { aside, folders: [posix.dirname(owner), owner, time, target] };
}

function bundleOf(value: unknown): CodeRestoreBundle {
	const { name, sha256, bytes, refsSha256, mainSha } = closed(value, [
		"name",
		"sha256",
		"bytes",
		"refsSha256",
		"mainSha",
	]);
	if (
		typeof name !== "string" ||
		!CODE_BUNDLE_NAME.test(name) ||
		typeof sha256 !== "string" ||
		!SHA256.test(sha256) ||
		!Number.isSafeInteger(bytes) ||
		(bytes as number) < 1 ||
		typeof refsSha256 !== "string" ||
		!SHA256.test(refsSha256) ||
		typeof mainSha !== "string" ||
		!SHA.test(mainSha) ||
		!name.endsWith(`-${mainSha.slice(0, 12)}`)
	)
		throw new Error("INVALID_CODE_HOST_JOB");
	return { name, sha256, bytes: bytes as number, refsSha256, mainSha };
}

function bundleNameOf(value: unknown): string {
	if (typeof value !== "string" || !CODE_BUNDLE_NAME.test(value)) throw new Error("INVALID_CODE_HOST_JOB");
	return value;
}

function sourceOf(value: unknown): AsyncIterable<Uint8Array> {
	if (typeof (value as AsyncIterable<Uint8Array>)?.[Symbol.asyncIterator] !== "function")
		throw new Error("INVALID_CODE_HOST_JOB");
	return value as AsyncIterable<Uint8Array>;
}

function fsckMsOf(options: { fsckMs?: number } | undefined): number {
	const fsckMs = options?.fsckMs ?? 1_800_000;
	if (!Number.isSafeInteger(fsckMs) || fsckMs < 1 || fsckMs > 86_400_000) throw new Error("INVALID_CODE_HOST_JOB");
	return fsckMs;
}

function provenOf(options: { proven?: boolean } | undefined): boolean {
	const proven = options?.proven ?? false;
	if (typeof proven !== "boolean") throw new Error("INVALID_CODE_HOST_JOB");
	return proven;
}

async function plain(run: Run, folders: readonly string[], files: readonly string[]): Promise<Map<string, string>> {
	const paths = [...folders, ...files],
		types = await run.types(paths),
		type = new Map<string, string>(paths.map((path, index) => [path, types[index] as string]));
	const links = paths.filter((path) => type.get(path) === "link");
	if (links.length)
		throw new CodeHostRefusal(
			"CODE_HOST_LINK",
			links.map((path) => run.relative(path)),
		);
	const wrong = [
		...folders.filter((path) => !["none", "directory"].includes(type.get(path) as string)),
		...files.filter((path) => !["none", "file"].includes(type.get(path) as string)),
	];
	if (wrong.length)
		throw new CodeHostRefusal(
			"CODE_HOST_UNEXPECTED_FILE",
			wrong.map((path) => run.relative(path)),
		);
	return type;
}

async function namesIn(run: Run, folder: string): Promise<string[]> {
	const listed = await run.command(["/usr/bin/find", folder, "-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\0"], {
		maximumOutputBytes: MAX_READ,
	});
	if (listed.status !== 0) throw new CodeHostJobFailure("CODE_HOST_INSPECT_FAILED", tail(listed.stderr));
	return listed.stdout.toString("utf8").split("\0").filter(Boolean).sort();
}

function markOf(run: Run, text: string): CodeRestoringMark {
	const unreadable = () =>
		new CodeHostRefusal("CODE_HOST_RESTORE_MARK_UNREADABLE", [`${run.area}/${CODE_AREA_RESTORING}`]);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw unreadable();
	}
	const keys = ["schema", "requestId", "bundle", "at", "step", "setAside", "previousMainSha"] as const;
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== [...keys].sort().join()
	)
		throw unreadable();
	const { schema, requestId, bundle, at, step, setAside, previousMainSha } = value as Record<
		(typeof keys)[number],
		unknown
	>;
	if (
		schema !== CODE_RESTORING_SCHEMA ||
		!isUuid(requestId) ||
		typeof bundle !== "string" ||
		!CODE_BUNDLE_NAME.test(bundle) ||
		typeof at !== "string" ||
		!AT.test(at) ||
		(step !== "closed" && step !== "emptied") ||
		!(setAside === null || (step === "emptied" && setAside === codeSetAsidePath(run.repository, at))) ||
		!(previousMainSha === null || (typeof previousMainSha === "string" && SHA.test(previousMainSha)))
	)
		throw unreadable();
	return { schema: CODE_RESTORING_SCHEMA, requestId, bundle, at, step, setAside, previousMainSha };
}

async function lookAt(run: Run): Promise<{ there: boolean; mark: CodeRestoringMark | null }> {
	const file = `${run.code}/${CODE_AREA_RESTORING}`,
		type = await plain(run, [`${run.layout.companyRoot}/code`, posix.dirname(run.code), run.code], [file]);
	const there = type.get(run.code) === "directory";
	if (type.get(file) !== "file") return { there, mark: null };
	const read = await run.sh('exec head -c "$2" -- "$1"', [file, String(MAX_MARK + 1)], {
		maximumOutputBytes: MAX_MARK + 1,
	});
	if (read.status !== 0) throw new CodeHostJobFailure("CODE_HOST_READ_FAILED", tail(read.stderr));
	return { there, mark: markOf(run, read.stdout.length > MAX_MARK ? "" : read.stdout.toString("utf8")) };
}

async function writeMark(run: Run, mark: CodeRestoringMark): Promise<void> {
	const wrote = await run.sh(
		'umask 022; rm -f -- "$1.lock" && printf %s "$2" >"$1.lock" && exec mv -fT -- "$1.lock" "$1"',
		[`${run.code}/${CODE_AREA_RESTORING}`, `${JSON.stringify(mark)}\n`],
	);
	if (wrote.status !== 0) throw new CodeHostJobFailure("CODE_HOST_WRITE_FAILED", tail(wrote.stderr));
}

function markFor(run: Run, mark: CodeRestoringMark | null, bundle: string): CodeRestoringMark {
	if (!mark) throw new CodeHostRefusal("CODE_HOST_RESTORE_NOT_CLOSED", [run.area]);
	if (mark.bundle !== bundle) throw new CodeHostRefusal("CODE_HOST_RESTORE_OTHER_BUNDLE", [mark.bundle]);
	return mark;
}

const FSCK = `out=$1 seconds=$2; shift 2
timeout -k 10 "$seconds" "$@" >"$out" 2>&1
status=$?
head -c 2000 -- "$out" >&2
exit "$status"`;

interface Proven {
	proof: string;
	refs: CodeAreaRef[];
	packs: string[];
}

async function prove(
	run: Run,
	bundle: CodeRestoreBundle,
	source: AsyncIterable<Uint8Array>,
	fsckMs: number,
	proven = false,
): Promise<Proven> {
	const file = `${run.directory}/restore.bundle`,
		proof = `${run.directory}/proof.git`,
		base = `refs/heads/${run.repository.baseBranch}`;
	const room = await run.sh('exec stat -f -c "%a %S" -- "$1"', [run.directory]),
		[, blocks, size] = /^(\d+) (\d+)\n$/.exec(room.stdout.toString("latin1")) ?? [],
		free = Number(blocks) * Number(size);
	if (room.status !== 0 || !Number.isFinite(free)) throw new CodeHostJobFailure(FAILED, tail(room.stderr));
	if (free < 3 * bundle.bytes)
		throw new CodeHostRefusal("CODE_HOST_RESTORE_NO_SPACE", [
			`${3 * bundle.bytes} bytes needed`,
			`${free} bytes free`,
		]);
	const hash = createHash("sha256");
	let taken = 0,
		failure: { error: unknown } | undefined;
	const counted = (async function* () {
		try {
			for await (const chunk of source) {
				const left = bundle.bytes + 1 - taken;
				if (left <= 0) return;
				const piece = chunk.length > left ? chunk.subarray(0, left) : chunk;
				hash.update(piece);
				taken += piece.length;
				yield piece;
			}
		} catch (error) {
			failure = { error };
			throw error;
		}
	})();
	const put = await run.sh('umask 077; set -C; exec cat >"$1"', [file], { stdin: counted });
	if (failure) throw failure.error;
	if (put.status !== 0) throw new CodeHostJobFailure("CODE_HOST_RESTORE_BUNDLE_UNREADABLE", tail(put.stderr));
	const measured = await run.sh('sha256sum <"$1" && exec wc -c <"$1"', [file]),
		[, sha256, bytes] = /^([0-9a-f]{64}) [ *]-\n *(\d+)\n$/.exec(measured.stdout.toString("latin1")) ?? [];
	if (measured.status !== 0 || !sha256)
		throw new CodeHostJobFailure("CODE_HOST_RESTORE_BUNDLE_UNREADABLE", tail(measured.stderr));
	if (
		taken !== bundle.bytes ||
		hash.digest("hex") !== bundle.sha256 ||
		Number(bytes) !== bundle.bytes ||
		sha256 !== bundle.sha256
	)
		throw new CodeHostRefusal("CODE_HOST_RESTORE_BUNDLE_DIFFERS", [bundle.name]);
	await run.gitOk(proof, ["init", "--quiet", "--bare", "--template=", "--ref-format=files", proof], BUNDLE_FAILED);
	await run.gitOk(proof, ["bundle", "verify", "--quiet", file], BUNDLE_FAILED);
	await run.gitOk(
		proof,
		["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", file, "+refs/*:refs/*"],
		BUNDLE_FAILED,
	);
	const listed = await run.refs(proof),
		refs = listed.map(({ name, sha }) => ({ name, sha }));
	if (
		listed.some((ref) => ref.symref || !/^refs\/[^\s\0]+$/.test(ref.name)) ||
		codeRefsSha256(refs) !== bundle.refsSha256
	)
		throw new CodeHostRefusal("CODE_HOST_RESTORE_BUNDLE_REFS_DIFFER", [bundle.name]);
	const commit = (ref: string) => listed.find((entry) => entry.name === ref && entry.type === "commit")?.sha;
	if (commit(CODE_AREA_IN_QORPERA_REF) === undefined || commit(base) === undefined)
		throw new CodeHostRefusal("CODE_HOST_RESTORE_BUNDLE_NOT_KEPT", [bundle.name]);
	if (commit(base) !== bundle.mainSha)
		throw new CodeHostRefusal("CODE_HOST_RESTORE_BUNDLE_MAIN_DIFFERS", [bundle.name]);
	const spelled = new Map<string, string>(),
		clash = new Set<string>();
	for (const { name } of refs) {
		const parts = name.split("/");
		for (let depth = 1; depth <= parts.length; depth += 1) {
			const path = parts.slice(0, depth).join("/"),
				kind = depth === parts.length ? "ref" : "folder",
				key = path.split("/").map(folderKey).join("/"),
				other = spelled.get(key);
			if (other === undefined) spelled.set(key, `${kind} ${path}`);
			else if (other !== `${kind} ${path}`) clash.add(name);
		}
	}
	if (clash.size) throw new CodeHostRefusal("CODE_HOST_RESTORE_REFS_DIFFER_BY_CASE", [...clash]);
	if (!proven) {
		const checked = await run.sh(FSCK, [
			`${run.directory}/fsck.out`,
			String(fsckMs / 1000),
			run.layout.git,
			"--no-replace-objects",
			`--git-dir=${proof}`,
			"fsck",
			"--full",
			"--no-dangling",
			"--no-progress",
		]);
		if (checked.status === 124 || checked.status === 137)
			throw new CodeHostJobFailure("CODE_HOST_RESTORE_BUNDLE_FSCK_TIMEOUT");
		if (checked.status !== 0) throw new CodeHostJobFailure("CODE_HOST_RESTORE_BUNDLE_DAMAGED", tail(checked.stderr));
	}
	await run.checkNames(proof, bundle.mainSha);
	await run.gitOk(proof, ["-c", "pack.threads=1", "repack", "-a", "-d", "-q"], BUNDLE_FAILED);
	const found = await run.command([
		"/usr/bin/find",
		`${proof}/objects/pack`,
		"-maxdepth",
		"1",
		"-type",
		"f",
		"-name",
		"pack-*.pack",
		"-printf",
		"%s %p\\n",
	]);
	if (found.status !== 0) throw new CodeHostJobFailure(BUNDLE_FAILED, tail(found.stderr));
	const packs = found.stdout
		.toString("utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const space = line.indexOf(" ");
			return { size: Number(line.slice(0, space)), path: line.slice(space + 1) };
		});
	const large = packs.filter((pack) => !(pack.size < MAX_PACK));
	if (large.length)
		throw new CodeHostRefusal(
			"CODE_HOST_PACK_TOO_LARGE",
			large.map((pack) => `${pack.size} bytes`),
		);
	if (packs.length === 0) throw new CodeHostJobFailure(BUNDLE_FAILED, "the bundle's repository has no pack");
	return { proof, refs, packs: packs.map((pack) => pack.path).sort() };
}

export async function verifyCodeBundle(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; bundle: CodeRestoreBundle },
	source: AsyncIterable<Uint8Array>,
	options: { fsckMs?: number } = {},
): Promise<{ mainSha: string; refsSha256: string; refs: number }> {
	const input = closed(value, ["repository", "bundle"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleOf(input.bundle),
		bytes = sourceOf(source),
		fsckMs = fsckMsOf(options);
	return withJob(job, repository, async (run) => {
		const proven = await prove(run, bundle, bytes, fsckMs);
		return { mainSha: bundle.mainSha, refsSha256: bundle.refsSha256, refs: proven.refs.length };
	});
}

export interface CodeAreaClosed {
	state: "closed" | "present";
	at: string;
	step: "closed" | "emptied";
	setAside: string | null;
	previousMainSha: string | null;
}

export async function closeCodeArea(
	job: CodeHostJob,
	value: {
		repository: CloudCodingRepository;
		requestId: string;
		bundle: CodeRestoreBundle;
		at: string;
		fresh: boolean;
	},
	source: AsyncIterable<Uint8Array>,
	options: { fsckMs?: number; proven?: boolean } = {},
): Promise<CodeAreaClosed> {
	const input = closed(value, ["repository", "requestId", "bundle", "at", "fresh"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleOf(input.bundle),
		bytes = sourceOf(source),
		fsckMs = fsckMsOf(options),
		proven = provenOf(options),
		{ requestId, at, fresh } = input;
	if (!isUuid(requestId) || typeof at !== "string" || !AT.test(at) || typeof fresh !== "boolean")
		throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		await prove(run, bundle, bytes, fsckMs, proven);
		const { there, mark } = await lookAt(run);
		if (mark) {
			if (mark.bundle !== bundle.name) {
				if (mark.step === "emptied" && (await namesIn(run, run.code)).length > 1)
					throw new CodeHostRefusal("CODE_HOST_RESTORE_OTHER_BUNDLE", [mark.bundle]);
				await writeMark(run, { ...mark, bundle: bundle.name });
			}
			const { step, setAside, previousMainSha } = mark;
			return { state: "present", at: mark.at, step, setAside, previousMainSha };
		}
		if (fresh) {
			const whole = there && (await run.prepare()).seeded;
			if (!whole || codeRefsSha256((await keptRefs(run)).refs) !== bundle.refsSha256)
				throw new CodeHostRefusal(REFS_MOVED, [run.area]);
		}
		let previousMainSha: string | null = null;
		const ref = `${run.repo}/refs/heads/${repository.baseBranch}`;
		if (there) {
			const folders = [run.repo, `${run.repo}/refs`, `${run.repo}/refs/heads`],
				types = await run.types([...folders, ref]);
			if (types.slice(0, 3).every((type) => type === "directory") && types[3] === "file") {
				const read = await run.sh('exec head -c 41 -- "$1"', [ref], { maximumOutputBytes: 41 }),
					line = read.stdout.toString("latin1");
				if (read.status === 0 && /^[0-9a-f]{40}\n$/.test(line)) previousMainSha = line.trim();
			}
		} else {
			const made = await run.sh('umask 022; exec mkdir -p -- "$1"', [run.code]);
			if (made.status !== 0) throw new CodeHostJobFailure(FAILED, tail(made.stderr));
		}
		await writeMark(run, {
			schema: CODE_RESTORING_SCHEMA,
			requestId,
			bundle: bundle.name,
			at,
			step: "closed",
			setAside: null,
			previousMainSha,
		});
		return { state: "closed", at, step: "closed", setAside: null, previousMainSha };
	});
}

export async function readCodeAreaMark(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository },
): Promise<{ there: boolean; mark: CodeRestoringMark | null }> {
	const input = closed(value, ["repository"]);
	const repository = keptRepositoryOf(input.repository);
	return withJob(job, repository, (run) => lookAt(run));
}

const MOVE = `from=$1 to=$2; shift 2
for n do
	if [ -e "$to/$n" ] || [ -L "$to/$n" ]; then exit 3; fi
	mv --no-copy -T -- "$from/$n" "$to/$n" || exit 1
	printf '%s\\0' "$n"
done`;

export interface CodeAreaSetAside {
	state: "moved" | "set-aside" | "absent";
	movedTo: string | null;
	moved: number;
}

export async function setAsideCodeArea(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; bundle: string },
): Promise<CodeAreaSetAside> {
	const input = closed(value, ["repository", "bundle"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleNameOf(input.bundle);
	return withJob(job, repository, async (run) => {
		const mark = markFor(run, (await lookAt(run)).mark, bundle);
		if (mark.step === "emptied")
			return { state: mark.setAside ? "set-aside" : "absent", movedTo: mark.setAside, moved: 0 };
		const { aside, folders } = asideOf(run, mark.at),
			target = folders[3];
		const type = await plain(run, folders, []),
			held = (await namesIn(run, run.code)).filter((name) => name !== CODE_AREA_RESTORING),
			there = type.get(target) === "directory" ? await namesIn(run, target) : [];
		if (held.length === 0) {
			const setAside = there.length ? aside : null;
			await writeMark(run, { ...mark, step: "emptied", setAside });
			return { state: setAside ? "set-aside" : "absent", movedTo: setAside, moved: 0 };
		}
		const taken = new Set(there.map(folderKey)),
			inTheWay = held.filter((name) => taken.has(folderKey(name)));
		if (inTheWay.length)
			throw new CodeHostRefusal(
				"CODE_HOST_RESTORE_SET_ASIDE_IN_THE_WAY",
				inTheWay.map((name) => `${aside}/${name}`),
			);
		if ((await run.sh("exec mv --no-copy --version >/dev/null 2>&1", [])).status !== 0)
			throw new CodeHostRefusal("CODE_HOST_RESTORE_NO_SAFE_MOVE", [run.area]);
		const made = await run.sh('umask 022; exec mkdir -p -- "$1"', [target]);
		if (made.status !== 0) throw new CodeHostJobFailure("CODE_HOST_RESTORE_MOVE_FAILED", tail(made.stderr));
		let moved = 0;
		for (let index = 0; index < held.length; index += MOVE_BATCH) {
			const part = held.slice(index, index + MOVE_BATCH),
				result = await run.sh(MOVE, [run.code, target, ...part], { maximumOutputBytes: MAX_READ });
			moved += result.stdout.toString("utf8").split("\0").filter(Boolean).length;
			if (result.status !== 0)
				throw new CodeHostJobFailure(
					"CODE_HOST_RESTORE_MOVE_FAILED",
					result.status === 3 ? "a name is already in the set-aside folder" : tail(result.stderr),
				);
		}
		return { state: "moved", movedTo: aside, moved };
	});
}

export async function restoreCodeArea(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; bundle: CodeRestoreBundle },
	source: AsyncIterable<Uint8Array>,
	options: { fsckMs?: number; proven?: boolean } = {},
): Promise<{ mainSha: string; refsSha256: string; refs: number }> {
	const input = closed(value, ["repository", "bundle"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleOf(input.bundle),
		bytes = sourceOf(source),
		fsckMs = fsckMsOf(options),
		proven = provenOf(options),
		base = `refs/heads/${repository.baseBranch}`;
	return withJob(job, repository, async (run) => {
		const mark = markFor(run, (await lookAt(run)).mark, bundle.name);
		if (mark.step !== "emptied") throw new CodeHostRefusal("CODE_HOST_RESTORE_NOT_SET_ASIDE", [run.area]);
		const strange = (await namesIn(run, run.code)).filter(
			(name) => ![CODE_AREA_RESTORING, "repo.git", "main"].includes(name),
		);
		if (strange.length)
			throw new CodeHostRefusal(
				"CODE_HOST_RESTORE_PLACE_CHANGED",
				strange.map((name) => `${run.area}/${name}`),
			);
		const fetched = await prove(run, bundle, bytes, fsckMs, proven);
		const area = await run.prepare(undefined, { restoring: true });
		if (!area.seeded)
			await run.gitOk(
				run.repo,
				[
					"init",
					"--quiet",
					"--bare",
					"--template=",
					"--ref-format=files",
					`--initial-branch=${repository.baseBranch}`,
					run.repo,
				],
				FAILED,
			);
		await run.keep(`${run.repo}/config`, CODE_AREA_CONFIG);
		await run.keep(`${run.repo}/HEAD`, `ref: ${base}\n`);
		const wanted = new Map(fetched.refs.map((ref) => [ref.name, ref.sha])),
			made = await run.refs(run.repo),
			other = made.filter((ref) => ref.symref || wanted.get(ref.name) !== ref.sha);
		if (other.length)
			throw new CodeHostRefusal(
				"CODE_HOST_RESTORE_PLACE_CHANGED",
				other.map((ref) => ref.name),
			);
		for (const pack of fetched.packs) {
			const indexed = await run.sh('f=$1; shift; exec "$@" <"$f"', [
				pack,
				run.layout.git,
				"--no-replace-objects",
				`--git-dir=${run.repo}`,
				"index-pack",
				"--stdin",
			]);
			if (indexed.status !== 0) throw new CodeHostJobFailure(FAILED, tail(indexed.stderr));
		}
		const here = new Set(made.map((ref) => ref.name)),
			create = fetched.refs.filter((ref) => ref.name !== base && !here.has(ref.name));
		if (create.length) {
			const lines = ["start", ...create.map((ref) => `create ${ref.name} ${ref.sha}`), "prepare", "commit", ""];
			const created = await run.git(run.repo, ["update-ref", "--no-deref", "--stdin"], {
				stdin: Buffer.from(lines.join("\n"), "utf8"),
			});
			if (created.status !== 0) throw new CodeHostJobFailure("CODE_HOST_RESTORE_REFS_FAILED", tail(created.stderr));
		}
		const main = area.main === "none" ? "none" : area.seeded && area.main === "present" ? "present" : "partial";
		await moveBase(run, main, base, bundle.mainSha, here.has(base) ? bundle.mainSha : ZERO);
		const built = await keptRefs(run);
		if (built.mainSha !== bundle.mainSha || codeRefsSha256(built.refs) !== bundle.refsSha256)
			throw new CodeHostJobFailure(FAILED, "the repository built is not the bundle's");
		return { mainSha: built.mainSha, refsSha256: bundle.refsSha256, refs: built.refs.length };
	});
}

async function held(run: Run, commits: readonly string[]): Promise<Set<string>> {
	const asked = [...new Set(commits)],
		found = new Set<string>();
	if (asked.length === 0) return found;
	const out = await run.gitOk(run.repo, ["cat-file", "--batch-check"], FAILED, {
		stdin: Buffer.from(asked.map((commit) => `${commit}\n`).join("")),
		maximumOutputBytes: MAX_READ,
	});
	const lines = out.toString("latin1").split("\n");
	if (lines.pop() !== "" || lines.length !== asked.length) throw new CodeHostJobFailure(FAILED, "cat-file");
	lines.forEach((line, index) => {
		const [name, type] = line.split(" ");
		if (name !== asked[index]) throw new CodeHostJobFailure(FAILED, "cat-file");
		if (type === "commit") found.add(name);
	});
	return found;
}

export interface CodeAreaOpening {
	mainSha: string;
	stranded: string[];
	previousMainSha: string | null;
}

export interface CodeAreaOpened extends CodeAreaOpening {
	state: "opened" | "open";
}

export async function openCodeArea(
	job: CodeHostJob,
	value: {
		repository: CloudCodingRepository;
		bundle: CodeRestoreBundle;
		sessions: readonly { workerId: string; baseSha: string }[];
	},
	record: (place: CodeAreaOpening) => Promise<void>,
): Promise<CodeAreaOpened> {
	const input = closed(value, ["repository", "bundle", "sessions"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleOf(input.bundle),
		{ sessions } = input;
	if (
		typeof record !== "function" ||
		!Array.isArray(sessions) ||
		sessions.length > 1000 ||
		!sessions.every(
			(session) => isUuid(session?.workerId) && typeof session.baseSha === "string" && SHA.test(session.baseSha),
		)
	)
		throw new Error("INVALID_CODE_HOST_JOB");
	const notBuilt = (run: Run, what: string) => new CodeHostRefusal("CODE_HOST_RESTORE_NOT_BUILT", [run.area, what]);
	return withJob(job, repository, async (run) => {
		const { mark } = await lookAt(run);
		let branches: Set<string>;
		if (mark) {
			if (markFor(run, mark, bundle.name).step !== "emptied")
				throw new CodeHostRefusal("CODE_HOST_RESTORE_NOT_SET_ASIDE", [run.area]);
			const names = await namesIn(run, run.code);
			if (names.join() !== [CODE_AREA_RESTORING, "main", "repo.git"].sort().join())
				throw notBuilt(run, "the place does not hold repo.git and main alone");
			const area = await run.prepare(undefined, { restoring: true });
			if (!area.seeded || area.main !== "present") throw notBuilt(run, "repo.git or main is half there");
			const built = await keptRefs(run);
			if (built.mainSha !== bundle.mainSha || codeRefsSha256(built.refs) !== bundle.refsSha256)
				throw notBuilt(run, "the refs are not the bundle's");
			if (!(await run.read(`${run.repo}/worktrees/main/HEAD`))?.equals(Buffer.from(`${bundle.mainSha}\n`)))
				throw notBuilt(run, "main is not at the default branch");
			branches = new Set(built.refs.map((ref) => ref.name));
		} else {
			const area = await run.prepare();
			if (!area.seeded) throw notBuilt(run, "no repository is there");
			branches = new Set((await keptRefs(run)).refs.map((ref) => ref.name));
			if (!(await run.isCommit(run.repo, bundle.mainSha))) throw notBuilt(run, "the bundle's commit is not there");
		}
		const here = await held(
			run,
			sessions.map((session: { baseSha: string }) => session.baseSha),
		);
		const stranded = (sessions as { workerId: string; baseSha: string }[])
			.filter(
				(session) => !branches.has(`refs/heads/qorpera/coding/${session.workerId}`) && !here.has(session.baseSha),
			)
			.map((session) => session.workerId);
		const place: CodeAreaOpening = {
			mainSha: bundle.mainSha,
			stranded,
			previousMainSha: mark?.previousMainSha ?? null,
		};
		if (mark) {
			await record({ ...place, stranded: [...stranded] });
			const removed = await run.command(["/usr/bin/rm", "-f", "--", `${run.code}/${CODE_AREA_RESTORING}`]);
			if (removed.status !== 0) throw new CodeHostJobFailure(FAILED, tail(removed.stderr));
		}
		return { state: mark ? "opened" : "open", ...place };
	});
}

export async function reopenCodeArea(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; bundle: string },
): Promise<{ state: "reopened" | "open" }> {
	const input = closed(value, ["repository", "bundle"]);
	const repository = keptRepositoryOf(input.repository),
		bundle = bundleNameOf(input.bundle);
	return withJob(job, repository, async (run) => {
		const { mark } = await lookAt(run);
		if (!mark) return { state: "open" };
		const { aside, folders } = asideOf(run, markFor(run, mark, bundle).at),
			target = folders[3],
			type = await plain(run, folders, []);
		if (mark.step !== "closed" || (type.get(target) === "directory" && (await namesIn(run, target)).length > 0))
			throw new CodeHostRefusal("CODE_HOST_RESTORE_HALF_SET_ASIDE", [aside]);
		const removed = await run.sh('rm -f -- "$1/$2" || exit 1; rmdir -- "$1" 2>/dev/null; exit 0', [
			run.code,
			CODE_AREA_RESTORING,
		]);
		if (removed.status !== 0) throw new CodeHostJobFailure(FAILED, tail(removed.stderr));
		return { state: "reopened" };
	});
}

export async function discardSetAside(
	job: CodeHostJob,
	value: { repository: CloudCodingRepository; path: string },
): Promise<{ removed: boolean }> {
	const input = closed(value, ["repository", "path"]);
	const repository = keptRepositoryOf(input.repository),
		{ path } = input,
		at = typeof path === "string" ? (/\/at-(\d{8}T\d{6}Z)\/[^/]+$/.exec(path)?.[1] ?? "") : "";
	if (!AT.test(at) || path !== codeSetAsidePath(repository, at)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if ((await lookAt(run)).mark?.at === at) throw new CodeHostRefusal("CODE_HOST_RESTORE_IN_PROGRESS", [run.area]);
		const { folders } = asideOf(run, at),
			[root, owner, time, target] = folders,
			type = await plain(run, folders, []);
		if (type.get(target) !== "directory") return { removed: false };
		const removed = await run.command(["/usr/bin/rm", "-rf", "--", target]);
		if (removed.status !== 0) throw new CodeHostJobFailure("CODE_HOST_RESTORE_DISCARD_FAILED", tail(removed.stderr));
		await run.sh('for d do rmdir -- "$d" 2>/dev/null || exit 0; done', [time, owner, root]);
		return { removed: true };
	});
}

export interface CodeRestoreRequest {
	requestId: string;
	token: string;
	companyId: string;
	environmentId: string;
	owner: string;
	name: string;
	kind: "restore";
	mode: "verify" | "restore" | "discard";
	bundle: string | null;
	damaged: "keep" | "remove" | null;
	progress: Record<string, unknown> | null;
	path: string | null;
	sessions: readonly { workerId: string; baseSha: string }[];
}

export type CodeRestoreOutcome = { schema: "qorpera.code-request-outcome/v1" } & (
	| { state: "done"; result: "verified"; mainSha: string; refsSha256: string; refs: number }
	| {
			state: "done";
			result: "restored";
			bundle: string;
			mainSha: string;
			previousMainSha: string | null;
			refsSha256: string;
			refs: number;
			stranded: string[];
			movedTo: string | null;
	  }
	| { state: "done"; result: "discarded" }
	| { state: "busy" }
	| { state: "failed"; code: string }
);

export interface CodeRestoreOptions {
	control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	hosts: Pick<CodeHostJobs, "run">;
	bundles: CodeBundleStore;
	check: typeof checkCodeArea;
	bundle: typeof bundleCodeArea;
	owner: string;
	machineIdSha256: string;
	report?: (event: Record<string, unknown>) => void;
	now?: () => number;
	bundleMaximumBytes?: number;
	fsckMs?: number;
}

const OUTCOME = "qorpera.code-request-outcome/v1";
const CALL_MS = 10_000;
const YIELDED = "CODE_HOST_JOB_YIELDED";
type RestoreStep = "verify" | "fresh" | "close" | "set-aside" | "build" | "open" | "discard";
const REOPENED = "reopened";
const MOVING: ReadonlySet<RestoreStep> = new Set(["set-aside", "build", "open"]);
const STEP: Readonly<Record<RestoreStep, string>> = {
	verify: "VERIFY_FAILED",
	fresh: "FRESH_BUNDLE_FAILED",
	close: "CLOSE_FAILED",
	"set-aside": "SET_ASIDE_FAILED",
	build: "BUILD_FAILED",
	open: "OPEN_FAILED",
	discard: "DISCARD_FAILED",
};

export const CODE_RESTORE_WORDS: Readonly<Record<string, string>> = Object.freeze({
	PLACE_AS_BEFORE: "The repository's place is as it was before the request: nothing was moved, and it is open.",
	PLACE_CLOSED:
		"The repository's place is closed (restoring.json is in it). Ask again with the same bundle: the restore goes on from what the place holds.",
	RESTORE_REQUEST_INVALID: "The request names no bundle, path or choice this executor can act on.",
	RESTORE_LEASE_LOST: "Another claim has the request, or this executor no longer holds the company.",
	RESTORE_SET_ASIDE_NOT_KEPT:
		"The folder did not keep the move of the old place: after a job moved it, the next job still found it there.",
	CODE_BUNDLE_MISSING: "No stored bundle has that name for this repository.",
	AREA_ABSENT: "There is no repository at the place to take a fresh bundle of. Ask with a stored bundle's name.",
	RESTORE_BOUNDARY_UNKNOWN:
		"The change record does not know the commit that was restored: which of its earlier changes main still holds could not be told, and their states were left as they were. Compare changes/index.md with main by hand.",
});

class RestoreStopped extends Error {
	readonly stop: "busy" | "lost";
	constructor(stop: "busy" | "lost") {
		super(`CODE_RESTORE_STOPPED:${stop}`);
		this.stop = stop;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codeOf(error: unknown): string {
	if ((error instanceof CodeHostJobFailure || error instanceof CodeHostRefusal) && FIXED.test(error.code))
		return error.code;
	return error instanceof Error && FIXED.test(error.message) ? error.message : "UNCLASSIFIED";
}

interface RestoreRun {
	request: CodeRestoreRequest;
	repository: CloudCodingRepository;
	target: CodeBundleTarget;
	named: Record<string, unknown>;
	step: RestoreStep;
	progress: Record<string, unknown>;
	held: boolean;
	unheard?: boolean;
	stage: "open" | "closed" | "emptied";
	bundle?: string | undefined;
	previousMainSha: string | null;
	freshAt?: number;
}

export class CodeRestore {
	readonly #control: CodeRestoreOptions["control"];
	readonly #hosts: Pick<CodeHostJobs, "run">;
	readonly #bundles: CodeBundleStore;
	readonly #check: typeof checkCodeArea;
	readonly #bundle: typeof bundleCodeArea;
	readonly #owner: string;
	readonly #machineIdSha256: string;
	readonly #report: (event: Record<string, unknown>) => void;
	readonly #now: () => number;
	readonly #bundleMaximumBytes: number;
	readonly #fsck: { fsckMs?: number };

	constructor(options: CodeRestoreOptions) {
		const bundleMaximumBytes = options.bundleMaximumBytes ?? CODE_BUNDLE_MAXIMUM_BYTES;
		if (
			typeof options.owner !== "string" ||
			!options.owner ||
			typeof options.machineIdSha256 !== "string" ||
			!SHA256_HEX_PATTERN.test(options.machineIdSha256) ||
			typeof options.check !== "function" ||
			typeof options.bundle !== "function" ||
			!Number.isSafeInteger(bundleMaximumBytes) ||
			bundleMaximumBytes < 1 ||
			(options.fsckMs !== undefined && (!Number.isSafeInteger(options.fsckMs) || options.fsckMs < 1))
		)
			throw new Error("INVALID_CODE_RESTORE");
		this.#control = options.control;
		this.#hosts = options.hosts;
		this.#bundles = options.bundles;
		this.#check = options.check;
		this.#bundle = options.bundle;
		this.#owner = options.owner;
		this.#machineIdSha256 = options.machineIdSha256;
		const report = options.report;
		this.#report = (event) => {
			try {
				report?.(event);
			} catch {
				return;
			}
		};
		this.#now = options.now ?? Date.now;
		this.#bundleMaximumBytes = bundleMaximumBytes;
		this.#fsck = options.fsckMs === undefined ? {} : { fsckMs: options.fsckMs };
	}

	async run(request: CodeRestoreRequest, signal: AbortSignal): Promise<CodeRestoreOutcome> {
		const started = this.#now();
		let outcome: CodeRestoreOutcome, run: RestoreRun | undefined;
		try {
			run = this.#runOf(request);
			const { mode } = run.request;
			outcome =
				mode === "verify"
					? await this.#verify(run, signal)
					: mode === "discard"
						? await this.#discard(run, signal)
						: await this.#restore(run, signal);
		} catch (error) {
			outcome = run
				? await this.#ended(run, error, signal)
				: { schema: OUTCOME, state: "failed", code: "RESTORE_REQUEST_INVALID" };
			if (!run) this.#report({ event: "code-restore-error", step: "request", requestId: request?.requestId, error });
		}
		this.#report({
			event: "code-restore",
			step: "ended",
			...(run?.named ?? { requestId: request?.requestId }),
			state: outcome.state,
			...("result" in outcome ? { result: outcome.result } : {}),
			...("code" in outcome ? { code: outcome.code, words: wordsOf(outcome.code) } : {}),
			ms: this.#now() - started,
		});
		return outcome;
	}

	#runOf(request: CodeRestoreRequest): RestoreRun {
		if (!isRecord(request)) throw new Error("RESTORE_REQUEST_INVALID");
		const { requestId, token, companyId, environmentId, mode, bundle, damaged, path, progress, sessions } = request;
		const stored = typeof bundle === "string" && CODE_BUNDLE_NAME.test(bundle);
		if (
			![requestId, token, companyId, environmentId].every((id) => isUuid(id)) ||
			request.kind !== "restore" ||
			!(mode === "verify"
				? stored
				: mode === "restore"
					? (stored || bundle === "fresh") && (damaged === "keep" || damaged === "remove")
					: mode === "discard" && typeof path === "string") ||
			!(progress === null || isRecord(progress)) ||
			!Array.isArray(sessions)
		)
			throw new Error("RESTORE_REQUEST_INVALID");
		let repository: CloudCodingRepository;
		try {
			repository = parseCloudCodingRepository({
				host: "qorpera",
				owner: request.owner,
				name: request.name,
				baseBranch: "main",
			});
		} catch {
			throw new Error("RESTORE_REQUEST_INVALID");
		}
		const saved: Record<string, unknown> = {};
		for (const key of ["bundle", "at", "setAside", "built"])
			if (progress && key in progress) saved[key] = progress[key];
		return {
			request,
			repository,
			target: { companyId, owner: repository.owner, name: repository.name },
			named: {
				requestId,
				mode,
				companyId,
				environmentId,
				repository: `${repository.owner}/${repository.name}`,
			},
			step: mode === "verify" ? "verify" : mode === "discard" ? "discard" : "close",
			progress: saved,
			held: mode === "restore" && progress?.held === true,
			stage: "open",
			previousMainSha: null,
		};
	}

	async #verify(run: RestoreRun, signal: AbortSignal): Promise<CodeRestoreOutcome> {
		const name = run.request.bundle as string;
		run.progress.bundle = name;
		const proved = await this.#job(run, signal, async (job) => {
			const stored = await this.#stored(run, name, job.signal);
			return await verifyCodeBundle(
				job,
				{ repository: run.repository, bundle: stored.bundle },
				stored.pieces,
				this.#fsck,
			);
		});
		return {
			schema: OUTCOME,
			state: "done",
			result: "verified",
			mainSha: proved.mainSha,
			refsSha256: proved.refsSha256,
			refs: proved.refs,
		};
	}

	async #discard(run: RestoreRun, signal: AbortSignal): Promise<CodeRestoreOutcome> {
		const path = run.request.path as string;
		const discarded = await this.#job(run, signal, (job) =>
			discardSetAside(job, { repository: run.repository, path }),
		);
		this.#report({ event: "code-restore", step: "discarded", ...run.named, path, removed: discarded.removed });
		return { schema: OUTCOME, state: "done", result: "discarded" };
	}

	async #restore(run: RestoreRun, signal: AbortSignal): Promise<CodeRestoreOutcome> {
		const { request, repository, progress } = run;
		let name: string;
		if (request.bundle !== "fresh") {
			name = request.bundle as string;
			if (run.held && progress.built !== true && !("setAside" in progress)) await this.#look(run, signal);
		} else name = (await this.#earlier(run, signal)) ?? (await this.#fresh(run, signal));
		progress.bundle = name;
		let setAside: string | null;
		if (progress.built === true || "setAside" in progress) {
			run.stage = "emptied";
			setAside = typeof progress.setAside === "string" ? progress.setAside : null;
		} else {
			let shut: CodeAreaClosed | undefined;
			for (let again = false; !shut; again = true) {
				const bundle = name;
				run.step = "close";
				try {
					shut = await this.#job(run, signal, async (job) => {
						const stored = await this.#stored(run, bundle, job.signal);
						run.bundle = bundle;
						run.stage = "closed";
						const at = `${new Date(this.#now()).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
						return await closeCodeArea(
							job,
							{
								repository,
								requestId: request.requestId,
								bundle: stored.bundle,
								at,
								fresh: request.bundle === "fresh",
							},
							stored.pieces,
							this.#fsck,
						);
					});
				} catch (error) {
					if (!(error instanceof CodeHostRefusal) || error.code !== REFS_MOVED) throw error;
					run.stage = "open";
					run.bundle = undefined;
					this.#report({ event: "code-restore", step: "refs-moved", ...run.named, bundle });
					if (run.held) await this.#opened(run, signal);
					if (again) throw new RestoreStopped("busy");
					name = await this.#fresh(run, signal);
					progress.bundle = name;
				}
			}
			progress.at = shut.at;
			run.previousMainSha ??= shut.previousMainSha;
			this.#report({
				event: "code-restore",
				step: "closed",
				...run.named,
				bundle: name,
				at: shut.at,
				state: shut.state,
			});
			setAside = shut.setAside;
			if (shut.step === "closed") {
				run.step = "set-aside";
				for (let moves = 0; ; ) {
					const aside = await this.#job(run, signal, (job) => setAsideCodeArea(job, { repository, bundle: name }));
					if (aside.state !== "moved") {
						setAside = aside.movedTo;
						break;
					}
					moves += 1;
					if (moves > 1) throw new Error("RESTORE_SET_ASIDE_NOT_KEPT");
				}
			}
			run.stage = "emptied";
			progress.setAside = setAside;
			this.#report({ event: "code-restore", step: "set-aside", ...run.named, movedTo: setAside });
		}
		if (progress.built !== true) {
			run.step = "build";
			const built = await this.#job(run, signal, async (job) => {
				const stored = await this.#stored(run, name, job.signal);
				return await restoreCodeArea(job, { repository, bundle: stored.bundle }, stored.pieces, this.#fsck);
			});
			progress.built = true;
			this.#report({ event: "code-restore", step: "built", ...run.named, mainSha: built.mainSha, refs: built.refs });
		}
		run.step = "open";
		const manifest = await this.#bundles.find(run.target, name, signal);
		if (!manifest) throw new Error("CODE_BUNDLE_MISSING");
		let recorded = false,
			opened: CodeAreaOpened;
		try {
			opened = await this.#job(run, signal, (job) =>
				openCodeArea(
					job,
					{ repository, bundle: bundleFacts(name, manifest), sessions: request.sessions.slice(0, 1000) },
					async (place) => {
						await this.#record(run, name, place, job.signal);
						recorded = true;
					},
				),
			);
		} catch (error) {
			if (!recorded || error instanceof RestoreStopped) throw error;
			this.#report({ event: "code-restore-error", step: "open", ...run.named, place: "PLACE_CLOSED", error });
			throw new RestoreStopped("busy");
		}
		this.#report({ event: "code-restore", step: "opened", ...run.named, state: opened.state });
		run.held = false;
		let movedTo = setAside;
		if (request.damaged === "remove" && setAside !== null) {
			run.step = "discard";
			try {
				const path = setAside;
				await this.#job(run, signal, (job) => discardSetAside(job, { repository, path }));
				movedTo = null;
			} catch (error) {
				this.#report({ event: "code-restore-error", step: "discard", ...run.named, error });
			}
		}
		return {
			schema: OUTCOME,
			state: "done",
			result: "restored",
			bundle: name,
			mainSha: opened.mainSha,
			previousMainSha: run.previousMainSha ?? opened.previousMainSha,
			refsSha256: manifest.refsSha256,
			refs: manifest.refsCount,
			stranded: opened.stranded.slice(0, 200),
			movedTo,
		};
	}

	async #earlier(run: RestoreRun, signal: AbortSignal): Promise<string | null> {
		const { request, progress } = run,
			name = progress.bundle;
		if (typeof name === "string" && CODE_BUNDLE_NAME.test(name)) {
			if (progress.built === true || "setAside" in progress) return name;
		} else if (!run.held) return null;
		const mark = await this.#look(run, signal);
		return mark?.requestId === request.requestId && mark.bundle === name ? name : null;
	}

	async #look(run: RestoreRun, signal: AbortSignal): Promise<CodeRestoringMark | null> {
		const { request, repository } = run;
		run.step = request.bundle === "fresh" ? "fresh" : "close";
		const { mark } = await this.#job(run, signal, (job) => readCodeAreaMark(job, { repository }));
		if (!mark && run.held) await this.#opened(run, signal);
		return mark;
	}

	async #opened(run: RestoreRun, signal: AbortSignal): Promise<void> {
		let answer: "go" | "busy" | "lost";
		try {
			answer = await this.#step(run, signal, REOPENED);
		} catch (error) {
			run.unheard = true;
			this.#report({ event: "code-restore-error", step: REOPENED, ...run.named, error });
			throw new RestoreStopped("busy");
		}
		if (answer !== "go") {
			run.unheard = true;
			throw new RestoreStopped(answer);
		}
		run.held = false;
	}

	async #fresh(run: RestoreRun, signal: AbortSignal): Promise<string> {
		const { repository } = run;
		run.step = "fresh";
		const checked = await this.#job(run, signal, (job) => this.#check(job, { repository }));
		if (isRecord(checked) && checked.state === "absent") throw new Error("AREA_ABSENT");
		if (
			!isRecord(checked) ||
			checked.state !== "present" ||
			typeof checked.mainSha !== "string" ||
			!SHA.test(checked.mainSha) ||
			typeof checked.refsSha256 !== "string" ||
			!SHA256.test(checked.refsSha256) ||
			!Number.isSafeInteger(checked.objects?.sizeKiB)
		)
			throw new Error("CODE_RESTORE_ANSWER_INVALID");
		const maximumBytes = this.#bundleMaximumBytes;
		let writer: CodeBundleWriter | undefined;
		try {
			const begun = await this.#bundles.begin(
				run.target,
				{ expectedBytes: Math.min(checked.objects.sizeKiB * 1024, maximumBytes), maximumBytes },
				signal,
			);
			writer = begun;
			const made = await this.#job(run, signal, (job) =>
				this.#bundle(
					job,
					{ repository, refsSha256: checked.refsSha256 },
					{ write: (chunk) => begun.write(chunk, job.signal) },
					{ maximumBytes },
				),
			);
			if (made?.refsSha256 !== checked.refsSha256) throw new Error("CODE_RESTORE_ANSWER_INVALID");
			const at = Math.max(this.#now(), (run.freshAt ?? Number.NEGATIVE_INFINITY) + 1000);
			run.freshAt = at;
			const createdAt = new Date(at).toISOString(),
				name = codeBundleName(createdAt, checked.mainSha);
			await begun.commit(
				name,
				{
					environmentId: run.request.environmentId,
					createdAt,
					gitVersion: made.gitVersion,
					mainSha: checked.mainSha,
					refsSha256: made.refsSha256,
					refs: made.refs,
					sha256: made.sha256,
					bytes: made.bytes,
					executorOwner: this.#owner,
				},
				signal,
			);
			run.previousMainSha = checked.mainSha;
			this.#report({ event: "code-restore", step: "fresh", ...run.named, bundle: name, bytes: made.bytes });
			return name;
		} catch (error) {
			await writer
				?.abort()
				.catch((failure: unknown) =>
					this.#report({ event: "code-restore-error", step: "fresh", ...run.named, error: failure }),
				);
			throw error;
		}
	}

	async #stored(run: RestoreRun, name: string, signal: AbortSignal) {
		const { manifest, pieces } = await this.#bundles.read(run.target, name, signal);
		return { bundle: bundleFacts(name, manifest), pieces };
	}

	async #job<T>(run: RestoreRun, signal: AbortSignal, steps: (job: CodeHostJob) => Promise<T>): Promise<T> {
		return await this.#hosts.run(
			run.request.companyId,
			run.request.environmentId,
			signal,
			async (job) => {
				const answer = await this.#step(run, job.signal);
				if (answer !== "go") throw new RestoreStopped(answer);
				if (run.step === "close" || run.step === "set-aside") {
					run.held = true;
					run.unheard = false;
				}
				return await steps(job);
			},
			{ yields: !(run.held || MOVING.has(run.step)) },
		);
	}

	async #step(
		run: RestoreRun,
		signal: AbortSignal,
		step: RestoreStep | typeof REOPENED = run.step,
	): Promise<"go" | "busy" | "lost"> {
		const answer = await withTimeoutScope(signal, CALL_MS, (callSignal) =>
			this.#control.call(
				CODE_RESTORE_RPCS[0],
				{
					p_owner: this.#owner,
					p_machine_id_sha256: this.#machineIdSha256,
					p_request_id: run.request.requestId,
					p_token: run.request.token,
					p_progress: { ...run.progress, step },
				},
				callSignal,
			),
		);
		if (
			isRecord(answer) &&
			answer.schema === "qorpera.code-request-step/v1" &&
			(answer.state === "go" || answer.state === "busy" || answer.state === "lost")
		)
			return answer.state;
		throw new Error("CODE_RESTORE_STEP_UNCONFIRMED");
	}

	async #record(run: RestoreRun, bundle: string, place: CodeAreaOpening, signal: AbortSignal): Promise<void> {
		let failure: unknown;
		for (let tried = 0; tried < 2; tried += 1) {
			let answer: unknown;
			try {
				answer = await withTimeoutScope(signal, CALL_MS, (callSignal) =>
					this.#control.call(
						CODE_RESTORE_RPCS[1],
						{
							p_owner: this.#owner,
							p_machine_id_sha256: this.#machineIdSha256,
							p_request_id: run.request.requestId,
							p_token: run.request.token,
							p_restored: {
								schema: "qorpera.code-restore-record/v1",
								bundle,
								mainSha: place.mainSha,
								previousMainSha: run.previousMainSha ?? place.previousMainSha,
							},
						},
						callSignal,
					),
				);
			} catch (error) {
				failure = error;
				continue;
			}
			if (isRecord(answer) && answer.schema === "qorpera.code-restore-recorded/v1") {
				if (answer.state === "lost") throw new RestoreStopped("lost");
				const { change, boundary, keptThrough, lost, back } = answer;
				if (
					answer.state === "recorded" &&
					Number.isSafeInteger(change) &&
					(boundary === "found" || boundary === "unknown")
				) {
					this.#report({
						event: "code-restore",
						step: "recorded",
						...run.named,
						change,
						boundary,
						keptThrough,
						lost,
						back,
					});
					if (boundary === "unknown")
						this.#report({
							event: "code-restore-error",
							step: "record",
							...run.named,
							change,
							words: CODE_RESTORE_WORDS.RESTORE_BOUNDARY_UNKNOWN,
							error: new Error("RESTORE_BOUNDARY_UNKNOWN"),
						});
					return;
				}
			}
			failure = new Error("CODE_RESTORE_RECORD_UNCONFIRMED");
		}
		this.#report({
			event: "code-restore-error",
			step: "record",
			...run.named,
			place: "PLACE_CLOSED",
			error: failure,
		});
		throw new RestoreStopped("busy");
	}

	async #ended(run: RestoreRun, error: unknown, signal: AbortSignal): Promise<CodeRestoreOutcome> {
		const stop =
			error instanceof RestoreStopped
				? error.stop
				: (error instanceof CodeHostJobFailure && error.code === YIELDED) ||
						error instanceof CodingControlBusy ||
						signal.aborted
					? "busy"
					: undefined;
		let place: string | undefined,
			open = false;
		if (run.stage === "closed") {
			open = stop !== "lost" && (await this.#reopen(run, signal));
			place = open ? "PLACE_AS_BEFORE" : "PLACE_CLOSED";
		} else if (run.stage === "emptied") place = "PLACE_CLOSED";
		else if (run.held && !run.unheard && stop !== "lost") open = await this.#unmarked(run, signal);
		if (open && run.held) await this.#opened(run, signal).catch(() => undefined);
		if (stop === "busy") {
			this.#report({ event: "code-restore", step: "put-off", ...run.named, at: run.step, place: place ?? null });
			return { schema: OUTCOME, state: "busy" };
		}
		this.#report({ event: "code-restore-error", step: run.step, ...run.named, place: place ?? null, error });
		const reason = stop === "lost" ? "RESTORE_LEASE_LOST" : `${STEP[run.step]}:${codeOf(error)}`,
			code = place ? `${reason}:${place}` : reason;
		return { schema: OUTCOME, state: "failed", code: /^[A-Z0-9_:]{1,120}$/.test(code) ? code : STEP[run.step] };
	}

	async #unmarked(run: RestoreRun, signal: AbortSignal): Promise<boolean> {
		if (signal.aborted) return false;
		try {
			const { mark } = await this.#hosts.run(run.request.companyId, run.request.environmentId, signal, (job) =>
				readCodeAreaMark(job, { repository: run.repository }),
			);
			return mark === null;
		} catch (error) {
			this.#report({ event: "code-restore-error", step: "look", ...run.named, error });
			return false;
		}
	}

	async #reopen(run: RestoreRun, signal: AbortSignal): Promise<boolean> {
		const bundle = run.bundle;
		if (bundle === undefined || signal.aborted) return false;
		try {
			const reopened = await this.#hosts.run(run.request.companyId, run.request.environmentId, signal, (job) =>
				reopenCodeArea(job, { repository: run.repository, bundle }),
			);
			this.#report({ event: "code-restore", step: "reopened", ...run.named, state: reopened.state });
			return true;
		} catch (error) {
			this.#report({ event: "code-restore-error", step: "reopen", ...run.named, error });
			return false;
		}
	}
}

function bundleFacts(name: string, manifest: CodeBundleManifest): CodeRestoreBundle {
	const { sha256, bytes, refsSha256, mainSha } = manifest;
	return { name, sha256, bytes, refsSha256, mainSha };
}

function wordsOf(code: string): string {
	return code
		.split(":")
		.flatMap((part) => (CODE_RESTORE_WORDS[part] ? [CODE_RESTORE_WORDS[part]] : []))
		.join(" ");
}
