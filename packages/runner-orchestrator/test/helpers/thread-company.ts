import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CloudCodingRepository, ThreadClaimedThing, ThreadSettled } from "@qorpera/contracts";
import {
	type CodeHostCommand,
	type CodeHostGcBlock,
	type CodeHostJob,
	startCodeArea,
} from "../../src/code-host-jobs.ts";
import { CodeHostRepositories } from "../../src/code-host-repositories.ts";
import { cherryPickChangeUnits, restoreSurfaceHistoryCommit } from "../../src/code-host-surfaces.ts";
import type { CodeHostJobs } from "../../src/code-host-views.ts";
import type { CodingSessionClaim } from "../../src/coding-executor.ts";
import type { CodingFolderRepositorySession, GitCodingSessionClaim } from "../../src/coding-folder-repositories.ts";
import { codingFolderGitEnvironment } from "../../src/coding-host-utils.ts";
import type { LxdCodingMachineBinding } from "../../src/coding-machine.ts";
import { localShell } from "./code-host-shell.ts";

const exec = promisify(execFile);
const GIT = "/usr/bin/git";

export const kept = (name: string): CloudCodingRepository => ({
	host: "qorpera",
	owner: "example",
	name,
	baseBranch: "main",
});
export const HOME = kept("desk");

export function thing(name: string, more: Partial<ThreadClaimedThing> = {}): ThreadClaimedThing {
	return {
		surfaceId: randomUUID(),
		slug: name,
		title: name,
		repository: kept(name),
		subpath: null,
		started: true,
		recorded: false,
		settled: [],
		...more,
	};
}

export async function company() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "coding-threads-")));
	const folder = join(root, "folder"),
		scratchRoot = join(root, "scratch");
	await mkdir(folder);
	await mkdir(scratchRoot);
	const commands: CodeHostCommand[] = [];
	const shell = localShell(commands);
	const jobs: string[] = [];
	const broken: { on: ((command: CodeHostCommand) => boolean) | undefined } = { on: undefined };
	const flying = { now: 0, most: 0 };
	let line: Promise<unknown> = Promise.resolve();
	const unused = async (): Promise<never> => {
		throw new Error("CODE_HOST_GC_UNUSED");
	};
	const gc: CodeHostGcBlock = { begin: unused, end: unused };
	const run: CodeHostJobs["run"] = async (_company, _environment, signal, job) => {
		const mine = line.then(async () => {
			signal.throwIfAborted();
			const before = join(root, "before");
			const undoes = broken.on !== undefined;
			if (undoes) await cp(folder, before, { recursive: true, verbatimSymlinks: true });
			try {
				const answer = await job(
					{
						shell: {
							run: async (command, checked) => {
								flying.most = Math.max(flying.most, ++flying.now);
								try {
									if (!broken.on?.(command)) return await shell.run(command, checked);
									return { status: 128, stdout: Buffer.alloc(0), stderr: "fatal: it broke\n" };
								} finally {
									flying.now--;
								}
							},
						},
						layout: { companyRoot: folder, scratchRoot, git: GIT },
						signal,
					},
					gc,
				);
				jobs.push("saved");
				return answer;
			} catch (error) {
				jobs.push("thrown away");
				if (undoes) {
					await rm(folder, { recursive: true, force: true });
					await rename(before, folder);
				}
				throw error;
			} finally {
				await rm(before, { recursive: true, force: true });
			}
		});
		line = mine.catch(() => undefined);
		return await mine;
	};
	const job = <T>(steps: (job: CodeHostJob) => Promise<T>) =>
		run("", "", new AbortController().signal, (given) => steps(given));
	const events: Record<string, unknown>[] = [];
	const repositories = new CodeHostRepositories({ run }, { report: (event) => events.push(event) });
	const area = (name: string) => join(folder, "code/example", name);
	const bare = async (name: string, ...args: string[]) =>
		(await exec(GIT, [`--git-dir=${join(area(name), "repo.git")}`, ...args])).stdout.trim();
	const main = (name: string) => bare(name, "rev-parse", "refs/heads/main");

	const land = (name: string, parentSha: string, headSha: string, title = "Somebody else's change") =>
		job((given) =>
			cherryPickChangeUnits(given, {
				repository: kept(name),
				changes: [{ changeId: randomUUID(), parentSha, headSha, title }],
			}),
		);

	const takeBack = (name: string, fromSha: string, targetSha: string) =>
		job((given) => restoreSurfaceHistoryCommit(given, { repository: kept(name), fromSha, targetSha }));

	const worker = (sequence = 1) => {
		const workerId = randomUUID();
		const at = (name: string) => join(area(name), "worktrees", workerId);
		const git = async (name: string, ...args: string[]) =>
			(
				await exec(GIT, args, {
					cwd: at(name),
					env: { PATH: "/usr/bin:/bin", HOME: root, ...codingFolderGitEnvironment(workerId) },
				})
			).stdout.trim();
		const write = async (name: string, file: string, text: string) => {
			await mkdir(dirname(join(at(name), file)), { recursive: true });
			await writeFile(join(at(name), file), text);
		};
		const commit = async (name: string, file: string, text: string) => {
			await write(name, file, text);
			await git(name, "add", "--", file);
			await git(name, "commit", "--quiet", "-m", `${file} changes`);
			return await git(name, "rev-parse", "HEAD");
		};
		const claim = (turn = sequence): GitCodingSessionClaim =>
			({
				workerId,
				leaseToken: randomUUID(),
				leaseUntil: new Date(Date.now() + 60_000).toISOString(),
				sequence: turn,
				profileId: "11111111-1111-4111-8111-111111111111",
				environmentId: "33333333-3333-4333-8333-333333333333",
				agentId: "55555555-5555-4555-8555-555555555555",
				ownerUserId: "66666666-6666-4666-8666-666666666666",
				harness: "claude-code",
				model: null,
				repository: HOME,
				branch: `qorpera/coding/${workerId}`,
				baseSha: null,
				harnessSessionRef: null,
				pullRequest: null,
				title: "A thread",
				goal: "It works.",
				definitionOfDone: "",
				context: "",
				followUp: null,
			}) satisfies CodingSessionClaim;
		const session = (repository = HOME, baseSha = "0".repeat(40)): CodingFolderRepositorySession => ({
			claim: { ...claim(), repository },
			machine: { machineId: "machine" } as LxdCodingMachineBinding,
			uid: 1000,
			baseSha,
			journalRoot: root,
			assertAuthorized: async (signal) => signal.throwIfAborted(),
			withRepositoryToken: async () => {
				throw new Error("no token is lent");
			},
		});
		const checkOut = (things: readonly ThreadClaimedThing[], saved: () => Promise<boolean> = async () => true) =>
			repositories.checkOutThings(session(), things, saved, new AbortController().signal);
		const handIn = (name: string, headSha: string, settled: readonly ThreadSettled[] = []) =>
			repositories.checkHandIn(session(kept(name)), { headSha, settled }, new AbortController().signal);
		const read = (name: string, file: string) => readFile(join(at(name), file), "utf8");
		return { workerId, at, git, write, commit, claim, session, checkOut, handIn, read };
	};

	const start = async (
		name: string,
		files: Readonly<Record<string, string>> = { "index.html": "one\ntwo\nthree\n" },
	) => {
		const { baseSha } = await job((given) => startCodeArea(given, { repository: kept(name) }));
		const builder = worker();
		await builder.checkOut([thing(name)]);
		let headSha = baseSha;
		for (const [file, text] of Object.entries(files)) headSha = await builder.commit(name, file, text);
		await land(name, baseSha, headSha, "The first files");
		return await main(name);
	};

	return {
		root,
		folder,
		area,
		bare,
		main,
		land,
		takeBack,
		job,
		jobs,
		commands,
		events,
		broken,
		flying,
		repositories,
		worker,
		start,
		remove: () => rm(root, { recursive: true, force: true }),
	};
}
