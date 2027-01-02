import type { CloudCodingRepository } from "@qorpera/contracts";
import {
	CODE_AREA_IN_QORPERA_REF,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	keptRepositoryOf,
	MAX_READ,
	SHA,
	withJob,
	ZERO,
} from "./code-host-jobs.ts";
import { readObjects } from "./code-host-sites.ts";

export interface CommitDifference {
	readonly path: string;
	readonly status: string;
	readonly oldMode: string;
	readonly newMode: string;
	readonly before: string | null;
	readonly after: string | null;
	readonly unread: boolean;
}

export interface CommitDifferencesInput {
	readonly repository: CloudCodingRepository;
	readonly fromSha: string;
	readonly toSha: string;
	readonly withText: (path: string) => boolean;
}

const FAILED = "CODE_HOST_DIFFERENCES_FAILED";
const TEXT_FILES_MAX = 500;
const TEXT_BYTES_MAX = 16 * 1024 * 1024;

export async function readCommitDifferences(
	job: CodeHostJob,
	input: CommitDifferencesInput,
): Promise<readonly CommitDifference[]> {
	const repository = keptRepositoryOf(input.repository);
	if (!SHA.test(input.fromSha) || !SHA.test(input.toSha)) throw new Error("INVALID_CODE_HOST_JOB");
	return withJob(job, repository, async (run) => {
		if (job.preparedKeptArea !== run.area) {
			if (!(await run.prepare(undefined, { readOnly: true })).seeded)
				throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
			if ((await run.ref(CODE_AREA_IN_QORPERA_REF)) === null)
				throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
		}
		const raw = await run.gitOk(
			run.repo,
			[
				"diff-tree",
				"-r",
				"--raw",
				"--no-abbrev",
				"--no-renames",
				"--no-commit-id",
				"-z",
				input.fromSha,
				input.toSha,
			],
			FAILED,
			{ maximumOutputBytes: MAX_READ },
		);
		const fields = raw.toString("utf8").split("\0");
		const found: { path: string; status: string; oldMode: string; newMode: string; ids: [string, string] }[] = [];
		for (let index = 0; index + 1 < fields.length; index += 2) {
			const line = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])$/.exec(fields[index] ?? "");
			if (!line) throw new CodeHostJobFailure(FAILED, "the difference is not git's");
			found.push({
				path: fields[index + 1] ?? "",
				status: line[5] ?? "",
				oldMode: line[1] ?? "",
				newMode: line[2] ?? "",
				ids: [line[3] ?? ZERO, line[4] ?? ZERO],
			});
		}
		const isText = (mode: string) => mode === "100644" || mode === "100755";
		const asked = found.filter(
			(one) =>
				input.withText(one.path) &&
				isText(one.oldMode === "000000" ? one.newMode : one.oldMode) &&
				isText(one.newMode === "000000" ? one.oldMode : one.newMode),
		);
		const ids = [...new Set(asked.slice(0, TEXT_FILES_MAX).flatMap((one) => one.ids.filter((id) => id !== ZERO)))];
		const sizes = new Map<string, number>();
		if (ids.length > 0) {
			const said = await run.gitOk(run.repo, ["cat-file", "--batch-check"], FAILED, {
				stdin: Buffer.from(ids.map((id) => `${id}\n`).join("")),
			});
			for (const line of said.toString("latin1").split("\n")) {
				const size = /^([0-9a-f]{40}) blob (\d{1,12})$/.exec(line);
				if (size) sizes.set(size[1] as string, Number(size[2]));
			}
		}
		let room = TEXT_BYTES_MAX;
		const taken = ids.filter((id) => {
			const size = sizes.get(id);
			if (size === undefined || size > room) return false;
			room -= size;
			return true;
		});
		const blobs =
			taken.length > 0
				? await readObjects(run, "blob", taken, TEXT_BYTES_MAX + taken.length * 64, (id) => id)
				: new Map<string, Buffer>();
		const textOf = (id: string) => (id === ZERO ? null : (blobs.get(id)?.toString("utf8") ?? null));
		return found.map(({ path, status, oldMode, newMode, ids: [earlier, later] }) => {
			const unread = input.withText(path) && [earlier, later].some((id) => id !== ZERO && !blobs.has(id));
			return { path, status, oldMode, newMode, before: textOf(earlier), after: textOf(later), unread };
		});
	});
}
