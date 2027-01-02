import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { readCommitDifferences } from "../src/code-host-differences.ts";
import {
	addCodeWorktree,
	type CodeHostCommand,
	type CodeHostJob,
	CodeHostRefusal,
	startCodeArea,
} from "../src/code-host-jobs.ts";
import { localShell } from "./helpers/code-host-shell.ts";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function kept() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "code-host-differences-")));
	roots.push(root);
	const layout = { companyRoot: join(root, "folder"), scratchRoot: join(root, "scratch"), git: "/usr/bin/git" };
	for (const path of [layout.companyRoot, layout.scratchRoot]) await mkdir(path, { recursive: true });
	const log: CodeHostCommand[] = [];
	const job: CodeHostJob = { shell: localShell(log), layout, signal: new AbortController().signal };
	const repository = { host: "qorpera" as const, owner: "example", name: "shop", baseBranch: "main" };
	const { baseSha } = await startCodeArea(job, { repository });
	const workerId = randomUUID();
	await addCodeWorktree(job, { repository, workerId, baseSha });
	const worktree = join(layout.companyRoot, "code/example/shop/worktrees", workerId);
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "A",
		GIT_AUTHOR_EMAIL: "a@example.invalid",
		GIT_COMMITTER_NAME: "A",
		GIT_COMMITTER_EMAIL: "a@example.invalid",
	};
	const git = async (...args: string[]) => (await exec("/usr/bin/git", args, { cwd: worktree, env })).stdout.trim();
	const commit = async (change: () => Promise<unknown>) => {
		await change();
		await git("add", "--all");
		await git("commit", "--quiet", "-m", "work");
		return git("rev-parse", "HEAD");
	};
	const write = async (path: string, content: string) => {
		await mkdir(dirname(join(worktree, path)), { recursive: true });
		await writeFile(join(worktree, path), content);
	};
	return { job, log, repository, worktree, git, commit, write };
}

describe.skipIf(process.platform !== "linux")("the differences between two commits", () => {
	it("names every file with its kind, and gives the text of the code", async () => {
		const at = await kept();
		const first = await at.commit(async () => {
			await at.write("src/a.js", "export const a = 1;\n");
			await at.write("src/gone.js", "gone\n");
			await at.write("src/old name.js", "the same in both, long enough to be found again\n");
			await at.write("tool.sh", "echo\n");
		});
		const second = await at.commit(async () => {
			await at.write("src/a.js", "export const a = 2; // æ\n");
			await rm(join(at.worktree, "src/gone.js"));
			await at.git("mv", "src/old name.js", "src/new.js");
			await chmod(join(at.worktree, "tool.sh"), 0o755);
			await symlink("/etc/passwd", join(at.worktree, "src/link.js"));
			await at.write("notes.md", "notes\n");
		});
		const before = at.log.length;
		const found = await readCommitDifferences(at.job, {
			repository: at.repository,
			fromSha: first,
			toSha: second,
			withText: (path) => path.endsWith(".js"),
		});
		expect(found.map(({ path, status, oldMode, newMode }) => `${status} ${oldMode} ${newMode} ${path}`)).toEqual([
			"A 000000 100644 notes.md",
			"M 100644 100644 src/a.js",
			"D 100644 000000 src/gone.js",
			"A 000000 120000 src/link.js",
			"A 000000 100644 src/new.js",
			"D 100644 000000 src/old name.js",
			"M 100644 100755 tool.sh",
		]);
		const one = (path: string) => found.find((each) => each.path === path);
		expect(one("src/a.js")).toMatchObject({
			before: "export const a = 1;\n",
			after: "export const a = 2; // æ\n",
			unread: false,
		});
		expect(one("src/gone.js")).toMatchObject({ before: "gone\n", after: null, unread: false });
		expect(one("notes.md")).toMatchObject({ before: null, after: null, unread: false });
		expect(one("src/link.js")).toMatchObject({ after: null, unread: true });
		expect(
			at.log
				.slice(before)
				.some((command) =>
					/ (?:update-ref|worktree add|commit-tree|commit|gc|repack|prune) /.test(command.argv.slice(1).join(" ")),
				),
		).toBe(false);
	});

	it("says which text it did not take", async () => {
		const at = await kept();
		const first = await at.commit(() => at.write("a.js", "1\n"));
		const second = await at.commit(() => at.write("large.js", "x".repeat(17 * 1024 * 1024)));
		expect(
			await readCommitDifferences(at.job, {
				repository: at.repository,
				fromSha: first,
				toSha: second,
				withText: () => true,
			}),
		).toMatchObject([{ path: "large.js", after: null, unread: true }]);
	}, 60_000);

	it("refuses what is not a commit, and a repository that is not there", async () => {
		const at = await kept();
		const sha = await at.git("rev-parse", "HEAD");
		await expect(
			readCommitDifferences(at.job, {
				repository: at.repository,
				fromSha: "--output=/tmp/x",
				toSha: sha,
				withText: () => true,
			}),
		).rejects.toThrow("INVALID_CODE_HOST_JOB");
		await expect(
			readCommitDifferences(at.job, {
				repository: { ...at.repository, name: "other" },
				fromSha: sha,
				toSha: sha,
				withText: () => true,
			}),
		).rejects.toThrow(CodeHostRefusal);
		await expect(
			readCommitDifferences(at.job, {
				repository: at.repository,
				fromSha: "1".repeat(40),
				toSha: sha,
				withText: () => true,
			}),
		).rejects.toThrow();
	});
});
