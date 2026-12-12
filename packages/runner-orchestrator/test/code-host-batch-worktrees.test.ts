import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	addCodeWorktree,
	addCodeWorktrees,
	type CodeHostCommand,
	type CodeHostJob,
	type CodeHostShell,
	startCodeArea,
} from "../src/code-host-jobs.ts";
import { localShell } from "./helpers/code-host-shell.ts";

const GIT = "/usr/bin/git";
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function portableShell(log: CodeHostCommand[]): CodeHostShell {
	const inner = localShell(log);
	return {
		run(command, signal) {
			let argv = [...command.argv];
			const bin = argv[0];
			if (bin?.startsWith("/usr/bin/") && !existsSync(bin)) {
				const alt = `/bin/${bin.slice("/usr/bin/".length)}`;
				if (existsSync(alt)) argv[0] = alt;
			}
			if (process.platform === "darwin") {
				if (argv[0] === GIT && argv.includes("--ref-format=files")) {
					argv = argv.filter((arg) => arg !== "--ref-format=files");
				}
				if (
					(argv[0] === "/bin/sh" || argv[0] === "/usr/bin/sh") &&
					argv[1] === "-c" &&
					typeof argv[2] === "string"
				) {
					argv[2] = argv[2].replaceAll("mv -fT ", "mv -f ");
				}
			}
			return inner.run({ ...command, argv }, signal);
		},
	};
}

async function createRepoFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "batch-wt-")));
	roots.push(root);
	const companyRoot = join(root, "folder");
	const scratchRoot = join(root, "scratch");
	await mkdir(companyRoot, { recursive: true });
	await mkdir(scratchRoot, { recursive: true });
	const log: CodeHostCommand[] = [];
	const job: CodeHostJob = {
		shell: portableShell(log),
		layout: { companyRoot, scratchRoot, git: GIT },
		signal: new AbortController().signal,
	};
	const repository = { host: "qorpera" as const, owner: "surfaces", name: "app", baseBranch: "main" };
	const started = await startCodeArea(job, { repository });
	return { job, repository, baseSha: started.baseSha, log };
}

describe.skipIf(process.platform === "win32")("Phase 3 batched code worktrees and concurrent lock", () => {
	it("attaches 8 worktrees in one batched call with single ls-tree check and idempotent replay", async () => {
		const { job, repository, baseSha, log } = await createRepoFixture();
		log.length = 0;
		const workerIds = Array.from({ length: 8 }, () => randomUUID());

		const batch = await addCodeWorktrees(job, {
			repository,
			entries: workerIds.map((workerId) => ({ workerId, baseSha })),
		});
		expect(batch.results).toHaveLength(8);
		expect(batch.results.every((r) => r.state === "added" && r.headSha === baseSha)).toBe(true);

		const lsTreeCalls = log.filter((cmd) => cmd.argv.includes("ls-tree"));
		expect(lsTreeCalls).toHaveLength(1);

		const replay = await addCodeWorktrees(job, {
			repository,
			entries: workerIds.slice(0, 3).map((workerId) => ({ workerId, baseSha })),
		});
		expect(replay.results.every((r) => r.state === "present" && r.headSha === baseSha)).toBe(true);
	});

	it("handles 8 concurrent addCodeWorktree calls on the same repository without commondir race", async () => {
		const { job, repository, baseSha } = await createRepoFixture();
		const workerIds = Array.from({ length: 8 }, () => randomUUID());
		const added = await Promise.all(
			workerIds.map((workerId) => addCodeWorktree(job, { repository, workerId, baseSha })),
		);
		expect(added).toHaveLength(8);
		expect(added.every((r) => r.state === "added" && r.headSha === baseSha)).toBe(true);
	});
});
