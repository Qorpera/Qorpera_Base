import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { constants, homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createOpsClient } from "../deploy/ops-gateway/qops.mjs";
import { check as checkComments, describeFindings } from "./check-comments.mjs";
import {
	ALL_STARTED,
	describePlan,
	planChanged,
	planReleaseCheck,
	planScript,
	SIDE_BY_SIDE,
	STOP,
	splitPlan,
	USING,
} from "./run-on-node-plan.mjs";
import {
	commitPushed,
	machineLabel,
	postStatus,
	repoSlug,
	statusContext,
	statusDecision,
	statusDescription,
	statusState,
} from "./run-on-node-status.mjs";

const USAGE = `Usage: node scripts/run-on-node.mjs [options] <suite> [-- args]
       node scripts/run-on-node.mjs [options] -- <command...>

Suites: changed              what the files changed against --base need (scripts/run-on-node-plan.mjs)
        release-check        fast enforced release-branch verification when only release-derived files differ from --base
        test                 npm test, the whole repository (builds the shared packages first)
        hosted-db            npm run test:hosted-db (no npm ci needed)
        npm:<script>         npm run <script>
        scripts/<file>.mjs   node scripts/<file>.mjs

Options: --install / --no-install   run npm ci --ignore-scripts first (default: yes, except hosted-db)
         --build / --no-build       then npm run build:web-sdk, which script tests import (default: only for test)
         --env NAME=VALUE           pass an environment variable (repeatable)
         --sudo                     run the command as root inside the test machine
         --keep                     keep the run directory on the test machine
         --record FILE              also write the run record as JSON to FILE
         --allow-secrets            copy untracked files that look like secrets (.env*, *.pem, keys)
         --base REF                 compare against REF for changed / release-check (default: origin/master)
         --from-release REF         previous live release commit for release-check (includes its SQL tests and skips provers on SQL-only cuts)
         --machine NAME             run on this machine only (node02, node01)
         --quick                    this run takes under 3 minutes (one test file, a lint of a few files): it takes the
                                    quick lane, so it never waits behind long runs, and it is stopped at 3 minutes
                                    (exit 124, or 137 if it would not stop), its containers removed. For a command
                                    after -- or scripts/<file>.mjs
         --front                    wait at the front of the CPU lane's queue, ahead of every run without it, and
                                    take the slot kept for such runs when it is free (pr-loop's batch runs,
                                    which test every approved head at once)
         --cores N                  changed / release-check: run the steps side by side within N cores, their tree-wide parts
                                    first and alone (default: 6; with --front, 2, what one slot gives). The run starts
                                    in one slot and takes up to 3 as they free (one such run per machine), each only
                                    while the machine has 2 GiB available. A --front run takes them ahead of the queue,
                                    the slot kept for --front runs first. Any other takes only slots 1-4, once its steps
                                    run side by side, only while no other run waits for a slot or is being copied there,
                                    and only while another of them stays free for the next run; while a run waits, it
                                    gives them back as its running steps fit in fewer. --cores 2 keeps to one slot
         --parts N                  changed / release-check: split the steps into N parts by their CPU work, each a run of its own, all
                                    at once (N at most the machines' count). Each waits on every machine and runs on the
                                    first with a slot for it, the part with the most work queued first. One exit code,
                                    status and record: the run passes only if every part passed. With one machine open,
                                    or --machine, one part
         --fail-fast                changed / release-check: stop at the first failed step: no step starts after it, the steps running
                                    side by side end, and so do the other parts' (pr-loop's batch runs, which are
                                    bisected when they fail). Without --cores, the shortest steps first
         --tree NAME               copy against the machine's shared base copy NAME, not this checkout's own,
                                    comparing file contents (for checkouts made fresh per run, such as
                                    pr-loop's merged trees)
         --no-status                do not post the result as a GitHub status on the commit
         --gateway URL              dispatch through the Qorpera Ops Gateway instead of direct SSH (does not post GitHub statuses)
         --no-gateway               force direct SSH even when OPS_GATEWAY_URL is set
         --dry-run                  print what would run and where, change nothing

Machines: node02 (tester@10.201.0.2 via company41-node-02), node01 (tester@10.201.0.3 via company41-node-01).
A run asks each how many runs it holds and takes the one with the most free slots (ties: this order). If that
machine fails before the suite starts (unreachable, copy failed), the run moves to the next one.
hosted-db -- --only <tests> and --quick take the quick lane: two slots and a queue of its own, so they never wait behind
long runs.
Of the CPU lane's 5 slots, other runs take 4: the fifth is kept for --front runs. A --front run takes the machine
with the fewest runs ahead of it: those in its slots and other --front runs.

A step of changed / release-check that runs past its time limit (15 minutes; 30 for hosted-db and each half of
runner-orchestrator) is stopped, its processes ended, and fails; the other steps run on and the run ends as failed.

A named suite run on a clean, pushed commit posts its result as the commit status qorpera-ci/<suite>
(pending while it runs), so the PR shows it as a check. Uncommitted changes or ad-hoc commands post none.

Target (environment): QORPERA_TEST_MACHINE      one other machine instead of the list (default tester@10.201.0.2)
                      QORPERA_TEST_MACHINE_JUMP its jump host (default company41-node-02; empty: connect directly)
                      QORPERA_TEST_MACHINE_KEY  default ~/.ssh/id_ed25519_qorpera_testvm
                      QORPERA_TEST_MACHINE_KNOWN_HOSTS default ~/.ssh/known_hosts_qorpera_test_machines
                      OPS_GATEWAY_URL           dispatch via Ops Gateway (https://... or loopback http://; does not post GitHub statuses; fallback QORPERA_OPS_GATEWAY_URL)
                      OPS_GATEWAY_TOKEN         scoped Ops Gateway API token (qops_...; fallback QORPERA_OPS_GATEWAY_TOKEN)`;

export const MACHINES = [
	{ name: "node02", host: "tester@10.201.0.2", jump: "company41-node-02" },
	{ name: "node01", host: "tester@10.201.0.3", jump: "company41-node-01" },
];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOME = "/home/tester";
const LOCKS = "/run/lock";
const ARRIVING = `${HOME}/arriving`;
export const HISTORY = `${HOME}/run-history`;
export const HISTORY_SCHEMA = "qorpera.run-on-node-history/v1";
export const HISTORY_DAYS = 30;
export const LANE_FOLDERS = `${HOME}/lanes`;
export const LANE_KEEP = ".keep";
export const LANE_IDLE_DAYS = 7;
export const LANE_TIDY_STAMP = `${HOME}/.lane-tidy`;
export const LANE_TIDY_EVERY_MINUTES = 60;
export const DISK_TIDY_STAMP = `${HOME}/.disk-tidy`;
export const DISK_TIDY_EVERY_MINUTES = 60;
export const TMP_FOLDER = "/tmp";
export const TMP_IDLE_HOURS = 24;
export const TMP_TIDY_STAMP = `${HOME}/.tmp-tidy`;
export const TMP_TIDY_EVERY_MINUTES = 60;
export const TREE_KEEP_COUNT = 12;
export const LOW_DISK_MIB = 15 * 1024;
export const TIDY_DISK_MIB = 25 * 1024;
export const AUTO_PARTS_MIN_WORK = 250;
export const WAKE_PROJECT = "testmachines";
const WAKE_POLL_MS = 3_000;
const WAKE_TIMEOUT_MS = 90_000;
export const CLOSED = "/etc/qorpera-test-machine-closed";
export const SET_UP = "/etc/qorpera-test-machine-versions";
const PROBE_CONNECT_S = 6;
export const PROBE_GRACE_MS = 2_000;
export const PROBE_TIMEOUT_MS = 12_000;
const SIGNAL_TURN_MS = 100;
export const RUNNERS = Array.from({ length: 16 }, (_, i) => `ci${String(i + 1).padStart(2, "0")}`);
export const CPU_SLOTS = 5;
export const KEPT_SLOTS = 1;
export const GROW_MEMORY_MIB = 2048;
export const CHANGED_CORES = 2;
export const EXTRA_SLOTS = 2;
export const EXTRA_MEMORY_MIB = 7168;
export const EXTRA_PRESSURE = 20;
export const EXTRA_PAUSE_SECONDS = 120;
export const QUICK_SLOTS = 2;
export const QUICK_LIMIT_SECONDS = 180;
export const QUICK_MEMORY_MIB = 2048;
export const QUICK_WAIT_SECONDS = 1200;
export const RUN_LABEL = "qorpera-run";
export const OOM_KILLED = "oom-killed";
const LANES = {
	cpu: { name: "CPU lane", slots: CPU_SLOTS, kept: KEPT_SLOTS, slot: "qorpera-test-machine-slot", queue: "qorpera-test-machine-queue" },
	quick: { name: "quick lane", slots: QUICK_SLOTS, kept: 0, slot: "qorpera-test-machine-quick-slot", queue: "qorpera-test-machine-quick-queue" },
};
export const FRONT = "0-";
export const WIDE_SLOTS = 3;
const WIDE = `${LOCKS}/qorpera-test-machine-wide.lock`;
export const FREE_CORES = WIDE_SLOTS * CHANGED_CORES;
const FREE_WIDE = `${LOCKS}/qorpera-test-machine-free-wide.lock`;
export const QUEUED = "== run-on-node: queued";
export const SLOT = "== run-on-node: holding slot";
export const DROPPED = 95;
export const SPREAD_MS = 15_000;
const CORES = `${LOCKS}/qorpera-test-machine-cores-`;
const SECRET =
	/(^|\/)(\.env(\.[^/]*)?|\.envrc|\.dev\.vars|\.npmrc|\.netrc|\.pgpass|\.git-credentials|\.aws\/credentials|[^/]*\.(env|pem|p12|pfx|key|tfvars)|id_[^/.]+|credentials[^/]*\.json|service-account[^/]*\.json|[^/]*\.private\.json)$/i;

export function parseArgs(argv) {
	const options = {
		install: undefined,
		build: undefined,
		env: [],
		sudo: false,
		keep: false,
		record: null,
		allowSecrets: false,
		noStatus: false,
		dryRun: false,
		base: "origin/master",
		fromRelease: null,
		machine: null,
		tree: null,
		front: false,
		cores: null,
		parts: null,
		failFast: false,
		quick: false,
		gateway: null,
		noGateway: false,
	};
	let i = 0;
	for (; i < argv.length && argv[i] !== "--" && argv[i].startsWith("--"); i++) {
		const flag = argv[i];
		if (flag === "--install") options.install = true;
		else if (flag === "--no-install") options.install = false;
		else if (flag === "--build") options.build = true;
		else if (flag === "--no-build") options.build = false;
		else if (flag === "--sudo") options.sudo = true;
		else if (flag === "--keep") options.keep = true;
		else if (flag === "--allow-secrets") options.allowSecrets = true;
		else if (flag === "--no-status") options.noStatus = true;
		else if (flag === "--dry-run") options.dryRun = true;
		else if (flag === "--front") options.front = true;
		else if (flag === "--quick") options.quick = true;
		else if (flag === "--fail-fast") options.failFast = true;
		else if (flag === "--no-gateway") options.noGateway = true;
		else if (["--env", "--record", "--base", "--from-release", "--machine", "--tree", "--cores", "--parts", "--gateway"].includes(flag)) {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${flag} needs a value`);
			if (flag === "--record") options.record = value;
			else if (flag === "--gateway") {
				options.gateway = validateGatewayUrl(value, "--gateway");
			}
			else if (flag === "--cores") {
				if (!/^[1-9][0-9]?$/.test(value)) throw new Error(`Invalid --cores ${value}`);
				options.cores = Number(value);
			}
			else if (flag === "--parts") {
				if (!/^[1-9]$/.test(value) || Number(value) > MACHINES.length)
					throw new Error(`Invalid --parts ${value} (1 to ${MACHINES.length}, one part per machine)`);
				options.parts = Number(value);
			}
			else if (flag === "--tree") {
				if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) || value.endsWith(".lock")) throw new Error(`Invalid --tree ${value}`);
				options.tree = value;
			}
			else if (flag === "--machine") {
				if (!MACHINES.some((machine) => machine.name === value))
					throw new Error(`Unknown machine ${value} (${MACHINES.map((machine) => machine.name).join(", ")})`);
				options.machine = value;
			} else if (flag === "--base") {
				if (!/^[A-Za-z0-9._/@^~][A-Za-z0-9._/@^~-]*$/.test(value)) throw new Error(`Invalid --base ${value}`);
				options.base = value;
			} else if (flag === "--from-release") {
				if (!/^[A-Za-z0-9._/@^~][A-Za-z0-9._/@^~-]*$/.test(value)) throw new Error(`Invalid --from-release ${value}`);
				options.fromRelease = value;
			}
			else {
				const equals = value.indexOf("=");
				if (equals < 1 || !NAME.test(value.slice(0, equals))) throw new Error(`Invalid --env ${value}`);
				options.env.push([value.slice(0, equals), value.slice(equals + 1)]);
			}
		} else throw new Error(`Unknown option ${flag}\n\n${USAGE}`);
	}
	const rest = argv.slice(i);
	let suite = null;
	let command;
	let extra = [];
	const isPlanned = rest[0] === "changed" || rest[0] === "release-check";
	if (options.cores && !isPlanned) throw new Error("--cores is for changed or release-check");
	if (options.parts && !isPlanned) throw new Error("--parts is for changed or release-check");
	if (options.failFast && !isPlanned) throw new Error("--fail-fast is for changed or release-check");
	if (options.fromRelease && rest[0] !== "release-check") throw new Error("--from-release is for release-check");
	if (options.quick && isPlanned) throw new Error("--quick is for one short command, not for changed or release-check");
	if (rest[0] === "--") {
		command = rest.slice(1);
		if (command.length === 0) throw new Error(USAGE);
	} else {
		suite = rest[0];
		if (!suite) throw new Error(USAGE);
		if (rest[1] !== undefined && rest[1] !== "--") throw new Error(`Put suite arguments after --\n\n${USAGE}`);
		extra = rest.slice(2);
		if (suite === "changed" || suite === "release-check") {
			if (extra.length) throw new Error(`${suite} takes no suite arguments`);
			return {
				...options,
				cores: options.cores ?? (options.front ? CHANGED_CORES : FREE_CORES),
				install: options.install ?? true,
				build: options.build,
				suite,
				command: [],
				extraArgs: extra,
				quick: false,
				plain: plain(options, suite, extra),
			};
		}
		const base = suiteCommand(suite);
		command = base[0] === "npm" && extra.length ? [...base, "--", ...extra] : [...base, ...extra];
	}
	const build = options.build ?? (suite === "test" && options.install !== false);
	const install = options.install ?? (suite !== "hosted-db" || build);
	if (build && !install) throw new Error("--build needs --install");
	const only = suite === "hosted-db" && extra.some((arg) => arg === "--only" || arg.startsWith("--only="));
	const quick = only || options.quick;
	if (options.quick && suite && !only && !suite.startsWith("scripts/"))
		throw new Error(`--quick is for one short command, after -- or scripts/<file>.mjs, not for ${suite}`);
	if (quick && options.front) throw new Error(`--front is for the CPU lane; ${only ? "a hosted-db --only run" : "a --quick run"} has the quick lane`);
	return { ...options, install, build, suite, command, extraArgs: extra, quick, limit: options.quick ? QUICK_LIMIT_SECONDS : null, plain: plain(options, suite, extra) };
}

function plain(options, suite, extra) {
	return (
		suite !== null &&
		!extra.length &&
		!options.env.length &&
		!options.sudo &&
		!options.quick &&
		options.install === undefined &&
		options.build === undefined
	);
}

export function suiteCommand(suite) {
	if (suite === "test") return ["npm", "test"];
	if (suite === "hosted-db") return ["npm", "run", "test:hosted-db"];
	if (/^npm:[A-Za-z0-9:_.-]+$/.test(suite)) return ["npm", "run", suite.slice(4)];
	if (/^scripts\/[A-Za-z0-9_.-]+\.mjs$/.test(suite)) return ["node", suite];
	throw new Error(`Unknown suite ${suite}\n\n${USAGE}`);
}

export function shellQuote(value) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function includeRules(files) {
	const unsafe = files.filter((file) => /[[\]*?\\\n\r]/.test(file));
	if (unsafe.length) throw new Error(`Cannot copy file names with wildcard characters: ${unsafe.slice(0, 5).join(", ")}`);
	return files.map((file) => `+ /${file}`);
}

export function secretLooking(untracked) {
	return untracked.filter((file) => SECRET.test(file));
}

function git(root, args) {
	const result = spawnSync("git", ["--no-optional-locks", ...args], {
		cwd: root,
		encoding: "buffer",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
	return result.stdout;
}

function listed(root, args) {
	return git(root, ["ls-files", "-z", ...args])
		.toString("utf8")
		.split("\0")
		.filter(Boolean);
}

function exists(root, file) {
	try {
		const stat = lstatSync(join(root, file));
		return stat.isFile() || stat.isSymbolicLink();
	} catch {
		return false;
	}
}

export function workingTreeFiles(root) {
	const untracked = listed(root, ["--others", "--exclude-standard"]).filter((file) => exists(root, file));
	const seen = new Set(untracked);
	const files = [...untracked];
	for (const file of listed(root, ["--cached"])) {
		if (!seen.has(file) && exists(root, file)) {
			seen.add(file);
			files.push(file);
		}
	}
	files.sort();
	return { files, untracked };
}

export function treeDigest(root, files) {
	const hash = createHash("sha256");
	for (const file of files) {
		const path = join(root, file);
		const stat = lstatSync(path);
		const body = stat.isSymbolicLink()
			? `link:${readlinkSync(path)}`
			: `file:${stat.mode & 0o111 ? "x" : "-"}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
		hash.update(`${file}\0${body}\n`);
	}
	return hash.digest("hex");
}

async function treeDigestAsync(root, files) {
	const bodies = new Array(files.length);
	const concurrency = 64;
	let cursor = 0;
	const worker = async () => {
		while (cursor < files.length) {
			const index = cursor++;
			const path = join(root, files[index]);
			const stat = await lstat(path);
			bodies[index] = stat.isSymbolicLink()
				? `link:${await readlink(path)}`
				: `file:${stat.mode & 0o111 ? "x" : "-"}:${createHash("sha256").update(await readFile(path)).digest("hex")}`;
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));
	const hash = createHash("sha256");
	for (let i = 0; i < files.length; i++) {
		hash.update(`${files[i]}\0${bodies[i]}\n`);
	}
	return hash.digest("hex");
}

/** WHY: Prune runs by UTC name (rsync -a preserves old mtimes), reap hosted-db/run containers at 6h
 * and orphaned cdgateway/qext containers at 2h, trim worktree copies at 3d, and run hourly volume/tree
 * disk tidy so busy test machines cannot fill their root filesystem or /run/lock tmpfs. */
export function pruneScript() {
	return [
		"set -u",
		`mkdir -p ${HOME}/runs ${HOME}/trees`,
		"cutoff=$(date -u -d '-1 day' +%Y%m%dT%H%M%S)",
		`hcut=$(date -u -d '-${HISTORY_DAYS} days' +%Y%m%d); for f in ${HISTORY}/*.jsonl; do n=$(basename "$f" .jsonl); if [[ "$n" =~ ^[0-9]{8}$ && "$n" < "$hcut" ]]; then rm -f -- "$f"; fi; done`,
		`for d in ${HOME}/runs/*/; do n=$(basename "$d"); if [[ "$n" =~ ^[0-9]{8}T[0-9]{6}- && "\${n%%-*}" < "$cutoff" ]]; then sudo -n rm -rf -- "$d"; fi; done`,
		`for f in ${ARRIVING}/*; do n=$(basename "$f"); if [[ "$n" =~ ^[0-9]{8}T[0-9]{6}- && "\${n%%-*}" < "$cutoff" ]]; then rm -f -- "$f"; fi; done`,
		`for f in ${CORES}*; do n=\${f#${CORES}}; if [[ "$n" =~ ^[0-9]{8}T[0-9]{6}- && "\${n%%-*}" < "$cutoff" ]]; then rm -f -- "$f"; fi; done`,
		`find ${HOME}/trees -maxdepth 1 -name '*.lock' -mtime +2 2>/dev/null | while read -r l; do flock -n "$l" sudo -n rm -rf -- "\${l%.lock}" && rm -f -- "$l"; done`,
		laneTidyLine(),
		tmpTidyLine(),
		`for id in $(docker ps -aq --filter name=^qorpera-hosted-db- 2>/dev/null; docker ps -aq --filter label=${RUN_LABEL} 2>/dev/null); do c=$(docker inspect -f '{{.Created}}' "$id") && [ $(( $(date +%s) - $(date -d "$c" +%s) )) -gt 21600 ] && docker rm -f "$id" >/dev/null; done`,
		`for id in $(docker ps -aq --filter name=^cdgateway- 2>/dev/null; docker ps -aq --filter name=^qext- 2>/dev/null); do c=$(docker inspect -f '{{.Created}}' "$id") && [ $(( $(date +%s) - $(date -d "$c" +%s) )) -gt 7200 ] && docker rm -f -v "$id" >/dev/null; done`,
		diskTidyLine(),
		"true",
	].join("\n");
}

export function diskTidyLine({
	trees = `${HOME}/trees`,
	runs = `${HOME}/runs`,
	keepTrees = TREE_KEEP_COUNT,
	lowDiskMiB = TIDY_DISK_MIB,
	sudo = "sudo -n ",
	stamp = DISK_TIDY_STAMP,
	everyMinutes = DISK_TIDY_EVERY_MINUTES,
} = {}) {
	const everySeconds = everyMinutes * 60;
	const reapRuns = (age) =>
		`dead_cut=$(date -u -d '-${age}' +%Y%m%dT%H%M%S); live=$(ps -eww -o args= 2>/dev/null || true); for d in ${runs}/*/; do n=$(basename "$d"); if [[ "$n" =~ ^[0-9]{8}T[0-9]{6}- && "\${n%%-*}" < "$dead_cut" ]] && ! grep -qF "$n" <<<"$live"; then ${sudo}rm -rf -- "$d"; fi; done`;
	const capTrees = `avail=$(df -Pm / | awk 'NR==2 {print $4}'); if [ -n "$avail" ] && [ "$avail" -lt ${lowDiskMiB} ]; then ${reapRuns("30 minutes")}; docker builder prune -f --filter until=1h >/dev/null 2>&1 || true; ls -t ${trees}/*.lock 2>/dev/null | tail -n +${keepTrees + 1} | while read -r l; do flock -n "$l" ${sudo}rm -rf -- "\${l%.lock}" && rm -f -- "$l"; done; fi`;
	return `if [ ! -e ${stamp} ] || [ $(( $(date +%s) - $(stat -c %Y ${stamp} 2>/dev/null || echo 0) )) -ge ${everySeconds} ]; then touch ${stamp}; docker volume prune -f >/dev/null 2>&1 || true; ${reapRuns("2 hours")}; ${capTrees}; fi`;
}

export function laneTidyLine({
	lanes = LANE_FOLDERS,
	idleMinutes = LANE_IDLE_DAYS * 1440,
	sudo = "sudo -n ",
	stamp = LANE_TIDY_STAMP,
	everyMinutes = LANE_TIDY_EVERY_MINUTES,
} = {}) {
	const tidy = `for d in ${lanes}/*/; do d=\${d%/}; [ -d "$d" ] && [ ! -L "$d" ] || continue; ${sudo}test -e "$d/${LANE_KEEP}" 2>/dev/null && continue; recent=$(${sudo}find "$d" \\( -mmin -${idleMinutes} -o -cmin -${idleMinutes} \\) -print -quit 2>/dev/null) || continue; [ -z "$recent" ] && ${sudo}rm -rf -- "$d"; done`;
	return `if [ -z "$(find ${stamp} -mmin -${everyMinutes} 2>/dev/null)" ]; then touch ${stamp}; ${tidy}; fi`;
}

export function tmpTidyLine({
	tmp = TMP_FOLDER,
	owners = RUNNERS,
	idleMinutes = TMP_IDLE_HOURS * 60,
	sudo = "sudo -n ",
	stamp = TMP_TIDY_STAMP,
	everyMinutes = TMP_TIDY_EVERY_MINUTES,
} = {}) {
	const idle = `-mmin -${idleMinutes} -o -cmin -${idleMinutes}`;
	// WHY: files and folders only. A socket or pipe keeps its old times while a process still listens on it.
	const tidy = `${sudo}find ${tmp} -mindepth 1 -maxdepth 1 \\( -type f -o -type d \\) ! -mmin -${idleMinutes} ! -cmin -${idleMinutes} -printf '%u %p\\0' 2>/dev/null | while IFS= read -r -d '' e; do case " ${owners.join(" ")} " in *" \${e%% *} "*) ;; *) continue ;; esac; p=\${e#* }; recent=$(${sudo}find "$p" \\( ${idle} \\) -print -quit 2>/dev/null) || continue; [ -z "$recent" ] && ${sudo}rm -rf -- "$p"; done`;
	return `if [ -z "$(find ${stamp} -mmin -${everyMinutes} 2>/dev/null)" ]; then touch ${stamp}; ${tidy}; fi`;
}
export function historyScript({ run, status, lane, front = false, suite = null, copySeconds, dir = HISTORY }) {
	const label = suite === null ? "command" : /^[A-Za-z0-9:_./-]{1,80}$/.test(suite) ? suite : "other";
	const fixed = [
		`"schema":${JSON.stringify(HISTORY_SCHEMA)}`,
		`"run":${JSON.stringify(String(run))}`,
		`"lane":${JSON.stringify(lane)}`,
		`"front":${front === true}`,
		`"suite":${JSON.stringify(label)}`,
		`"copyMs":${Number.isFinite(copySeconds) ? Math.round(copySeconds * 1000) : null}`,
	].join(",");
	const number = "^(0|[1-9][0-9]{0,14})([.][0-9]{1,6})?$";
	return [
		"history_value() {",
		`\tlocal x=""; [ -r ${status} ] && x=$(tr ' ' '\\n' <${status} | grep -E "^$1=" | cut -d= -f2 | tail -n 1)`,
		`\t[[ "$x" =~ ${number} ]] && echo "$x" || echo null`,
		"}",
		"note_history() {",
		"\tlocal code=$1 host runner_=null slot_=null queued_at_=null queued_s_=null",
		'\t[[ "$code" =~ ^[0-9]{1,3}$ ]] || code=null',
		'\thost=$(hostname -s 2>/dev/null); [[ "$host" =~ ^[A-Za-z0-9.-]{1,63}$ ]] || host=unknown',
		'\t[[ "${runner:-}" =~ ^ci[0-9]{2}$ ]] && runner_="\\"$runner\\""',
		'\t[[ "${slot:-}" =~ ^[0-9]{1,3}$ ]] && slot_=$slot',
		'\t[[ "${queued:-}" =~ ^[0-9]{1,12}$ ]] && queued_at_=$queued',
		'\t[[ "${queued_s:-}" =~ ^[0-9]{1,12}$ ]] && queued_s_=$queued_s',
		`\tmkdir -p ${shellQuote(dir)} 2>/dev/null || return 0`,
		`\t{ flock -w 2 3; printf '{%s,"host":"%s","slot":%s,"runner":%s,"queuedAt":%s,"queuedSeconds":%s,"prepareMs":%s,"suiteMs":%s,"installed":%s,"oomKills":%s,"load":%s,"endedAt":%s,"exitCode":%s}\\n' ${shellQuote(fixed)} "$host" "$slot_" "$runner_" "$queued_at_" "$queued_s_" "$(history_value prepare_ms)" "$(history_value suite_ms)" "$(history_value installed)" "$(history_value oom_kills)" "$(history_value load)" "$(date +%s)" "$code" >&3; } 2>/dev/null 3>>${shellQuote(dir)}/"$(date -u +%Y%m%d).jsonl"`,
		"\treturn 0",
		"}",
	].join("\n");
}

export function baseCopyCompare(shared) {
	return shared ? ["--checksum"] : [];
}

export function seedScript(treeDir, trees = `${HOME}/trees`) {
	return `for l in $(ls -t ${trees}/*.lock 2>/dev/null); do d=\${l%.lock}; if [ "$d" != ${treeDir} ] && [ -e "$d/package.json" ]; then echo "seed=$d"; break; fi; done; true`;
}

export function parseSeed(output) {
	const seed = /^seed=(\/[A-Za-z0-9_./-]+)$/m.exec(output);
	return seed ? seed[1] : null;
}

export function copyOptions({ nearby = [], treeDir, seed = null }) {
	return [
		"--checksum",
		...nearby.map((dir) => `--copy-dest=${dir}/`),
		`--copy-dest=${treeDir}/`,
		...(seed ? [`--copy-dest=${seed}/`] : []),
		`--rsync-path=flock -s ${treeDir}.lock ${seed ? `flock -s ${seed}.lock ` : ""}rsync`,
	];
}

export function runCommandLine({ command, env = [], sudo = false, cores = null, limit = null }) {
	const settings = env.map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ");
	const line = `${limit ? `timeout --kill-after=10 ${limit} ` : ""}${command.map(shellQuote).join(" ")}`;
	return sudo
		? `sudo -n env VITEST_MAX_WORKERS="$VITEST_MAX_WORKERS"${cores ? ' QORPERA_RUN_CORES_FILE="$QORPERA_RUN_CORES_FILE"' : ""} ${settings} PATH="$PATH" ${line}`
		: `${settings ? `env ${settings} ` : ""}${line}`;
}

export function runScript({ run, runDir, treeDir, shared = false, files, copySeconds, install, build, runCommand, quick, front = false, cores = null, claim = false, limit = null, suite = null }) {
	const status = `${runDir}/.run-on-node-status`;
	const lane = quick ? LANES.quick : LANES.cpu;
	const queue = `${LOCKS}/${lane.queue}`;
	const slots = front ? lane.slots : lane.slots - lane.kept;
	const extra = lane === LANES.cpu ? EXTRA_SLOTS : 0;
	const inner = [
		`cd ${runDir} || exit 91`,
		`export VITEST_MAX_WORKERS=$(( $(nproc) / ${CPU_SLOTS} > 0 ? $(nproc) / ${CPU_SLOTS} : 1 ))`,
		...(cores ? [`export QORPERA_RUN_CORES_FILE=${CORES}${run}`] : []),
		`echo "workers=$VITEST_MAX_WORKERS" >>${status}`,
		oomScript(status),
		...(limit ? [dockerLabelScript(run)] : []),
		"t0=$(date +%s%N)",
		install
			? `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline >.run-on-node-npm-ci.log 2>&1 || { tail -50 .run-on-node-npm-ci.log; echo installed=0 >>${status}; note_oom; exit 90; }`
			: "true",
		build
			? `npm run build:web-sdk >.run-on-node-build.log 2>&1 || { tail -50 .run-on-node-build.log; echo installed=0 >>${status}; note_oom; exit 90; }`
			: "true",
		`echo "installed=1 prepare_ms=$(( ($(date +%s%N) - t0) / 1000000 ))" >>${status}`,
		`start=$(date +%s%N); ${runCommand}; code=$?; end=$(date +%s%N)`,
		`echo "suite_ms=$(( (end - start) / 1000000 ))" >>${status}`,
		...(limit ? [limitEndScript(run, limit)] : []),
		"note_oom",
		'echo "== run-on-node: exit $code after $(( (end - start) / 1000000 )) ms"',
		"exit $code",
	].join("\n");
	return [
		"set -uo pipefail",
		historyScript({ run, status, lane: lane === LANES.quick ? "quick" : "cpu", front, suite, copySeconds }),
		`flock -w 60 ${treeDir}.lock ${["rsync", "-a", "--delete", ...baseCopyCompare(shared), `${runDir}/`, `${treeDir}/`].join(" ")} || echo "== run-on-node: base copy refresh skipped"`,
		`mkdir -p ${queue}`,
		...(extra ? [roomyScript()] : []),
		// WHY: fd 7 holds an flock on the queue ticket for lifetime detection; fd 9 holds the slot lock until session exit.
		`ticket=${queue}/${front ? FRONT : ""}$(date +%s%N)-$$; exec 7>"$ticket"; flock 7; trap 'rm -f "$ticket"' EXIT`,
		`rm -f ${ARRIVING}/${run}`,
		...(claim ? [`echo "${QUEUED}"`] : []),
		'slot=""; queued=$(date +%s); shown=""',
		'while [ -z "$slot" ]; do',
		`\tfor t in ${queue}/*; do [ "$t" != "$ticket" ] && [ -e "$t" ] && flock -n "$t" true 2>/dev/null && rm -f "$t"; done`,
		'\t[ -e "$ticket" ] || { exec 7>"$ticket"; flock 7; }',
		`\tposition=$(ls ${queue} | sort | grep -n -x -F "$(basename "$ticket")" | cut -d: -f1)`,
		...(lane === LANES.quick ? [quickMemoryLine()] : []),
		'\tif [ "$position" = 1 ]; then',
		`\t\tfor candidate in $(seq ${front ? `${lane.slots} -1 1` : `1 ${slots}`}); do`,
		`\t\t\tlock="${LOCKS}/${lane.slot}$candidate.lock"; { exec 9<"$lock" || exec 9>"$lock"; } 2>/dev/null || continue`,
		'\t\t\tif flock -n 9; then slot=$candidate; break; fi',
		"\t\tdone",
		...(extra
			? [
					'\t\tif [ -z "$slot" ] && roomy; then',
					`\t\t\tfor candidate in $(seq ${lane.slots + 1} ${lane.slots + extra}); do`,
					`\t\t\t\tlock="${LOCKS}/${lane.slot}$candidate.lock"; { exec 9<"$lock" || exec 9>"$lock"; } 2>/dev/null || continue`,
					`\t\t\t\tif flock -n 9; then slot=$candidate; touch ${LOCKS}/qorpera-test-machine-extra-started; break; fi`,
					"\t\t\tdone",
					"\t\tfi",
				]
			: []),
		"\tfi",
		'\tif [ -z "$slot" ]; then',
		`\t\t[ "$position" != "$shown" ] && echo "== run-on-node: waiting for a slot in the ${lane.name} (${slots} run${slots === 1 ? "" : "s"} at a time${front || !lane.kept ? "" : `, ${lane.kept} more slot${lane.kept === 1 ? "" : "s"} kept for --front runs`}), queue position $position" && shown=$position`,
		lane === LANES.quick
			? `\t\t[ $(( $(date +%s) - queued )) -ge ${QUICK_WAIT_SECONDS} ] && { echo "== run-on-node: no quick slot with room for ${QUICK_WAIT_SECONDS / 60} minutes"; note_history 94; exit 94; }`
			: '\t\t[ $(( $(date +%s) - queued )) -ge 7200 ] && { echo "== run-on-node: no slot free for two hours"; note_history 94; exit 94; }',
		claim ? `\t\tread -r -t 2 _; [ $? -gt 128 ] || { rm -rf ${runDir}; exit ${DROPPED}; }` : "\t\tsleep 2",
		"\tfi",
		"done",
		'rm -f "$ticket"; exec 7>&-',
		...(claim ? [`echo "${SLOT} $slot"`, `read -r answer; [ "$answer" = go ] || { exec 9>&-; rm -rf ${runDir}; exit ${DROPPED}; }`] : []),
		'queued_s=$(( $(date +%s) - queued ))',
		'runner=""; waited=0',
		'while [ -z "$runner" ]; do',
		`\tfor candidate in ${RUNNERS.join(" ")}; do`,
		'\t\t{ exec 8>"/run/lock/qorpera-test-machine-$candidate.lock"; } 2>/dev/null || continue',
		'\t\tif flock -n 8; then runner=$candidate; break; fi',
		"\tdone",
		'\tif [ -z "$runner" ]; then',
		'\t\t[ "$waited" = 0 ] && echo "== run-on-node: every runner user is busy; waiting"',
		'\t\twaited=$((waited + 1)); [ "$waited" -ge 3600 ] && { echo "== run-on-node: no runner user free for an hour"; note_history 92; exit 92; }',
		"\t\tsleep 1",
		"\tfi",
		"done",
		'sudo -n pkill -KILL -u "$runner" 2>/dev/null; true',
		`echo "runner=$runner slot=$slot queued_s=$queued_s load=$(cut -d' ' -f1 /proc/loadavg) uncapped=$(pgrep -u tester -fc '^([^ ]*/)?node .*(vitest|--test)' || true)" >${status}`,
		`sudo -n chown -R "$runner:$runner" ${runDir} || { note_history 93; exit 93; }`,
		`echo "== run-on-node: $(hostname) ${run} as $runner in slot $slot of ${lane.slots + extra} in the ${lane.name}${front ? " from the front of its queue" : ""} (${files} files, copy ${copySeconds.toFixed(1)} s, queued $queued_s s)"`,
		...(cores
			? [
					`per=$(( $(nproc) / ${CPU_SLOTS} > 0 ? $(nproc) / ${CPU_SLOTS} : 1 )); cores_file=${CORES}${run}; (umask 022; echo "$per" >"$cores_file"); trap 'rm -f "$ticket" "$cores_file"' EXIT`,
					...(front
						? [
								growScript({ allStarted: `${runDir}/${ALL_STARTED}` }),
								`want=$(( (${cores} + per - 1) / per )); [ "$want" -gt ${WIDE_SLOTS} ] && want=${WIDE_SLOTS}`,
								'if [ "$want" -gt 1 ]; then',
								`\tif { exec 6>"${WIDE}"; } 2>/dev/null && flock -n 6; then echo "== run-on-node: side by side in up to $want slots of $per cores, taking the others as they free"; exec 4> >(grow)`,
								`\telse echo "== run-on-node: another --front run holds this machine's extra slots: side by side in this one slot ($per cores)"; fi`,
								"fi",
							]
						: [
								freeGrowScript({ allStarted: `${runDir}/${ALL_STARTED}`, sideBySide: `${runDir}/${SIDE_BY_SIDE}`, using: `${runDir}/${USING}` }),
								`want=$(( (${cores} + per - 1) / per )); [ "$want" -gt ${WIDE_SLOTS} ] && want=${WIDE_SLOTS}`,
								'if [ "$want" -gt 1 ]; then',
								`\tif { exec 6>"${FREE_WIDE}"; } 2>/dev/null && flock -n 6; then echo "== run-on-node: side by side in up to $want slots of $per cores: once its steps run side by side, it takes free ones of slots 1-${CPU_SLOTS - KEPT_SLOTS} while no other run waits here and another stays free, and gives them back while one waits"; exec 4> >(grow)`,
								`\telse echo "== run-on-node: another run takes this machine's free slots: side by side in this one slot ($per cores)"; fi`,
								"fi",
							]),
				]
			: []),
		`sudo -n -u "$runner" -H bash -c ${shellQuote(inner)}`,
		'code=$?; note_history "$code"; exit "$code"',
	].join("\n");
}

export function quickMemoryLine(meminfo = "/proc/meminfo") {
	return `\tavailable=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' ${shellQuote(meminfo)} 2>/dev/null); [ "\${available:-0}" -ge ${QUICK_MEMORY_MIB} ] || position="$position, under ${QUICK_MEMORY_MIB} MiB available"`;
}

export function oomScript(status, vmstat = "/proc/vmstat") {
	const read = `awk '$1 == "oom_kill" { print $2 }' ${shellQuote(vmstat)} 2>/dev/null`;
	return [
		`oom_before=$(${read})`,
		"note_oom() {",
		`\tlocal after; after=$(${read}); [ -n "$oom_before" ] && [ -n "$after" ] && [ "$after" != "$oom_before" ] || return 0`,
		`\techo "oom_kills=$(( after - oom_before ))" >>${status}`,
		'\techo "== run-on-node: the kernel killed $(( after - oom_before )) processes on this machine for lack of memory during this run, this run\'s or another\'s"',
		"}",
	].join("\n");
}

export function runResult(status, code) {
	if (code !== 0 && Number(status.oom_kills) > 0) return OOM_KILLED;
	if (status.installed === "1") return code === 0 ? "passed" : "failed";
	if (status.installed === "0") return "install-failed";
	return code === 0 && !status.runner ? "unknown" : "setup-failed";
}

export function dockerLabelScript(run, bin = ".run-on-node-bin") {
	const label = `--label ${RUN_LABEL}=${run}`;
	const shim = [
		"#!/bin/sh",
		'PATH="${PATH#*:}"',
		'case "$1" in',
		`run|create) c=$1; shift; exec docker "$c" ${label} "$@" ;;`,
		`container) case "\${2-}" in run|create) c=$2; shift 2; exec docker container "$c" ${label} "$@" ;; esac ;;`,
		"esac",
		'exec docker "$@"',
	];
	return [
		`mkdir -p ${bin}`,
		`printf '%s\\n' ${shim.map(shellQuote).join(" ")} >${bin}/docker`,
		`chmod +x ${bin}/docker`,
		`export PATH="$PWD/${bin}:$PATH"`,
	].join("\n");
}

export function limitEndScript(run, limit) {
	return [
		`if [ $(( (end - start) / 1000000000 )) -ge ${limit} ] && { [ "$code" = 124 ] || [ "$code" = 137 ]; }; then`,
		`\techo "== run-on-node: stopped at the quick lane's limit of ${limit} s: run it without --quick"`,
		`\tdocker ps -aq --filter label=${RUN_LABEL}=${run} 2>/dev/null | xargs -r docker rm -f -v >/dev/null 2>&1`,
		"fi",
	].join("\n");
}

export function roomyScript({ meminfo = "/proc/meminfo", pressure = "/proc/pressure/cpu", started = `${LOCKS}/qorpera-test-machine-extra-started` } = {}) {
	return [
		"roomy() {",
		"\tlocal available some last",
		`\tavailable=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' ${shellQuote(meminfo)} 2>/dev/null)`,
		`\tsome=$(awk '/^some/ { split($3, value, "="); print int(value[2]) }' ${shellQuote(pressure)} 2>/dev/null)`,
		`\tlast=$(stat -c %Y ${shellQuote(started)} 2>/dev/null || echo 0)`,
		`\t[ "\${available:-0}" -ge ${EXTRA_MEMORY_MIB} ] && [ "\${some:-100}" -lt ${EXTRA_PRESSURE} ] && [ $(( $(date +%s) - last )) -ge ${EXTRA_PAUSE_SECONDS} ]`,
		"}",
	].join("\n");
}

export function growScript({ locks = LOCKS, allStarted, meminfo = "/proc/meminfo" }) {
	const queue = `${locks}/${LANES.cpu.queue}`;
	return [
		"grow() {",
		// WHY: close inherited session lock fds (6 wide, 8 runner, 9 first slot) so grow never outlives or pins them.
		"\texec 6>&- 8>&- 9>&-; umask 022",
		`\theld=1; low=""; more=${queue}/${FRONT}$(date +%s%N)-$$-more; exec 7>"$more"; flock 7; trap 'rm -f "$more" "$cores_file" "$cores_file.tmp"' EXIT`,
		`\twhile [ "$held" -lt "$want" ] && [ ! -e ${shellQuote(allStarted)} ]; do`,
		`\t\tavailable=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' ${shellQuote(meminfo)} 2>/dev/null)`,
		`\t\tif [ "\${available:-0}" -lt ${GROW_MEMORY_MIB} ]; then`,
		`\t\t\t[ -n "$low" ] || { rm -f "$more"; exec 7>&-; low=1; echo "== run-on-node: \${available:-no} MiB available, under ${GROW_MEMORY_MIB}: no more slots until there is more"; }`,
		"\t\telse",
		'\t\t\t[ -z "$low" ] || { low=""; echo "== run-on-node: $available MiB available again: waiting for more slots"; }',
		`\t\t\tfor t in ${queue}/*; do [ "$t" != "$more" ] && [ -e "$t" ] && flock -n "$t" true 2>/dev/null && rm -f "$t"; done`,
		'\t\t\t[ -e "$more" ] || { exec 7>"$more"; flock 7; }',
		`\t\t\tposition=$(ls ${queue} | sort | grep -n -x -F "$(basename "$more")" | cut -d: -f1)`,
		'\t\t\tif [ "$position" = 1 ]; then',
		`\t\t\t\tfor candidate in $(seq ${CPU_SLOTS} -1 1); do`,
		`\t\t\t\t\tlock="${locks}/${LANES.cpu.slot}$candidate.lock"; { exec {fd}<"$lock" || exec {fd}>"$lock"; } 2>/dev/null || continue`,
		'\t\t\t\t\tif flock -n "$fd"; then',
		'\t\t\t\t\t\theld=$(( held + 1 )); echo $(( held * per )) >"$cores_file.tmp" && mv -f "$cores_file.tmp" "$cores_file"',
		'\t\t\t\t\t\techo "== run-on-node: slot $candidate too: $held slots, $(( held * per )) cores"',
		"\t\t\t\t\t\tbreak",
		"\t\t\t\t\telse exec {fd}>&-; fi",
		"\t\t\t\tdone",
		"\t\t\tfi",
		"\t\tfi",
		'\t\t[ "$held" -lt "$want" ] && { read -r -t 2 _; [ $? -gt 128 ] || return 0; }',
		"\tdone",
		'\trm -f "$more"; exec 7>&-',
		'\t[ "$held" -lt "$want" ] && echo "== run-on-node: every step has started: no more slots ($held of $want)"',
		"\twhile read -r _; do :; done",
		"}",
	].join("\n");
}

export function freeGrowScript({ locks = LOCKS, allStarted, sideBySide, using, meminfo = "/proc/meminfo", arriving = ARRIVING, tickSeconds = 2 }) {
	const queues = [LANES.cpu.queue, LANES.quick.queue].map((queue) => `${shellQuote(`${locks}/${queue}`)}/*`).join(" ");
	const slots = CPU_SLOTS - KEPT_SLOTS;
	return [
		"grow() {",
		"\texec 6>&- 8>&- 9>&-; umask 022",
		`\theld=1; said=""; lowered=""; gen=0; fds=(); taken=(); trap 'rm -f "$cores_file" "$cores_file.tmp"' EXIT`,
		'\tgive() { local next=$(( gen + 1 )); { echo "$(( $1 * per )) $next" >"$cores_file.tmp" && mv -f "$cores_file.tmp" "$cores_file"; } && gen=$next; }',
		"\twhile :; do",
		`\t\t${countArrivingScript(arriving, "waiting")}`,
		`\t\tfor t in ${queues}; do { flock -n 5 || waiting=$(( waiting + 1 )); } 2>/dev/null 5<"$t"; done`,
		'\t\tif [ "$waiting" -gt 0 ] && [ "$held" -gt 1 ]; then',
		'\t\t\tif [ -z "$lowered" ]; then',
		'\t\t\t\tif give $(( held - 1 )); then',
		'\t\t\t\t\tlowered=$gen',
		'\t\t\t\t\t[ "$said" = back ] || { said=back; echo "== run-on-node: another run waits for a slot here: no new step past $(( (held - 1) * per )) cores, and a slot goes back once its steps fit"; }',
		"\t\t\t\tfi",
		`\t\t\telse`,
		`\t\t\t\tneed=""; steps=""; whose=""; { read -r need steps whose <${shellQuote(using)}; } 2>/dev/null`,
		'\t\t\t\tif [[ "$need" =~ ^[0-9]+$ ]] && [ "$whose" = "$lowered" ] && { [ "$need" -le $(( (held - 1) * per * 100 )) ] || [[ "$steps" =~ ^[01]$ ]]; }; then',
		'\t\t\t\t\tlast=$(( ${#fds[@]} - 1 )); fd=${fds[last]}; exec {fd}>&-',
		'\t\t\t\t\t[ "$held" = 2 ] && kept="1 slot" || kept="$(( held - 1 )) slots"',
		'\t\t\t\t\techo "== run-on-node: slot ${taken[last]} back for a run that waits: $kept, $(( (held - 1) * per )) cores"',
		'\t\t\t\t\tfds=("${fds[@]:0:last}"); taken=("${taken[@]:0:last}"); held=$(( held - 1 )); lowered=""; said=""',
		"\t\t\t\tfi",
		"\t\t\tfi",
		'\t\telif [ -n "$lowered" ]; then',
		'\t\t\tif give "$held"; then lowered=""; fi',
		`\t\telif [ "$held" -lt "$want" ] && [ -e ${shellQuote(sideBySide)} ]; then`,
		`\t\t\tif [ -e ${shellQuote(allStarted)} ]; then`,
		'\t\t\t\t[ "$said" = started ] || { said=started; echo "== run-on-node: every step has started: no more slots ($held of $want)"; }',
		"\t\t\telse",
		`\t\t\t\tavailable=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' ${shellQuote(meminfo)} 2>/dev/null)`,
		`\t\t\t\tfree=0; for candidate in $(seq 1 ${slots}); do lock="${locks}/${LANES.cpu.slot}$candidate.lock"; if [ -e "$lock" ]; then { flock -n 5 && free=$(( free + 1 )); } 2>/dev/null 5<"$lock"; else free=$(( free + 1 )); fi; done`,
		'\t\t\t\tif [ "$waiting" -gt 0 ]; then',
		'\t\t\t\t\t[ "$said" = waits ] || { said=waits; echo "== run-on-node: another run waits for a slot here or is being copied: no more slots while one does"; }',
		`\t\t\t\telif [ "\${available:-0}" -lt ${GROW_MEMORY_MIB} ]; then`,
		`\t\t\t\t\t[ "$said" = low ] || { said=low; echo "== run-on-node: \${available:-no} MiB available, under ${GROW_MEMORY_MIB}: no more slots until there is more"; }`,
		'\t\t\t\telif [ "$free" = 1 ]; then',
		`\t\t\t\t\t[ "$said" = last ] || { said=last; echo "== run-on-node: one of slots 1-${slots} is free here: it stays free for the next run"; }`,
		'\t\t\t\telif [ "$free" -gt 1 ]; then',
		`\t\t\t\t\tfor candidate in $(seq ${slots} -1 1); do`,
		`\t\t\t\t\t\tlock="${locks}/${LANES.cpu.slot}$candidate.lock"; { exec {fd}<"$lock" || exec {fd}>"$lock"; } 2>/dev/null || continue`,
		'\t\t\t\t\t\tif flock -n "$fd"; then',
		'\t\t\t\t\t\t\theld=$(( held + 1 )); fds+=("$fd"); taken+=("$candidate"); said=""; give "$held"',
		'\t\t\t\t\t\t\techo "== run-on-node: slot $candidate too: $held slots, $(( held * per )) cores"',
		"\t\t\t\t\t\t\tbreak",
		"\t\t\t\t\t\telse exec {fd}>&-; fi",
		"\t\t\t\t\tdone",
		"\t\t\t\tfi",
		"\t\t\tfi",
		"\t\tfi",
		`\t\tread -r -t ${tickSeconds} _; [ $? -gt 128 ] || return 0`,
		"\tdone",
		"}",
	].join("\n");
}

export function slotsTaken(status) {
	const cores = Number(status.slot_cores);
	const per = Number(status.workers);
	return Number.isInteger(cores) && cores > 0 && Number.isInteger(per) && per > 0 ? { slots: Math.round(cores / per), slotCores: cores } : {};
}

export function parseStatus(text) {
	const status = {};
	for (const word of text.split(/\s+/)) {
		const equals = word.indexOf("=");
		if (equals > 0) status[word.slice(0, equals)] = word.slice(equals + 1);
	}
	return status;
}

export function customTarget(env) {
	return Boolean(env.QORPERA_TEST_MACHINE) || env.QORPERA_TEST_MACHINE_JUMP !== undefined;
}

export function candidateMachines(machine, env) {
	if (customTarget(env)) {
		if (machine) throw new Error("--machine and QORPERA_TEST_MACHINE* both choose the machine; use one");
		return [
			{
				name: "custom",
				host: env.QORPERA_TEST_MACHINE || MACHINES[0].host,
				jump: env.QORPERA_TEST_MACHINE_JUMP ?? MACHINES[0].jump,
			},
		];
	}
	return machine ? MACHINES.filter((candidate) => candidate.name === machine) : MACHINES;
}

export function countLiveQueueScript(queueDir, variable) {
	return `${variable}=0; for t in ${shellQuote(queueDir)}/*; do { flock -n 5 || ${variable}=$((${variable} + 1)); } 2>/dev/null 5<"$t"; done`;
}

export function countArrivingScript(arrivingDir, variable = "arriving") {
	return `${variable}=$(( $(find ${shellQuote(arrivingDir)} -maxdepth 1 -type f -mmin -10 2>/dev/null | wc -l) ))`;
}

export function probeScript({ locks, closed, setUp, arriving, meminfo = "/proc/meminfo", home = HOME }) {
	const count = (lane, busy, waiting) => [
		`for i in $(seq 1 ${lane.slots}); do { flock -n 5 || ${busy}=$((${busy} + 1)); } 2>/dev/null 5<${shellQuote(`${locks}/${lane.slot}`)}"$i.lock"; done`,
		countLiveQueueScript(`${locks}/${lane.queue}`, waiting),
	];
	return [
		`busy=0; waiting=0; quick_busy=0; quick_waiting=0; closed=0; setup=0; [ -e ${shellQuote(closed)} ] && closed=1; [ -e ${shellQuote(setUp)} ] && setup=1`,
		...count(LANES.cpu, "busy", "waiting"),
		`kept_busy=0; for i in $(seq ${CPU_SLOTS - KEPT_SLOTS + 1} ${CPU_SLOTS}); do { flock -n 5 || kept_busy=$((kept_busy + 1)); } 2>/dev/null 5<${shellQuote(`${locks}/${LANES.cpu.slot}`)}"$i.lock"; done`,
		...count(LANES.quick, "quick_busy", "quick_waiting"),
		`extra_busy=0; for i in $(seq ${CPU_SLOTS + 1} ${CPU_SLOTS + EXTRA_SLOTS}); do { flock -n 5 || extra_busy=$((extra_busy + 1)); } 2>/dev/null 5<${shellQuote(`${locks}/${LANES.cpu.slot}`)}"$i.lock"; done`,
		`front_waiting=0; for t in ${shellQuote(`${locks}/${LANES.cpu.queue}/${FRONT}`)}*; do { flock -n 5 || front_waiting=$((front_waiting + 1)); } 2>/dev/null 5<"$t"; done`,
		countArrivingScript(arriving, "arriving"),
		`mem_mib=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' ${shellQuote(meminfo)} 2>/dev/null)`,
		`disk_mib=$(df -Pm ${shellQuote(home)} 2>/dev/null | awk 'NR == 2 { print $4 }')`,
		'echo "busy=$busy waiting=$waiting quick_busy=$quick_busy quick_waiting=$quick_waiting arriving=$arriving front_waiting=$front_waiting kept_busy=$kept_busy extra_busy=$extra_busy mem_mib=$mem_mib disk_mib=$disk_mib closed=$closed setup=$setup cpus=$(nproc) load=$(cut -d" " -f1 /proc/loadavg)"',
	].join("\n");
}

function free(probe, quick, front = false) {
	const diskShort = lowDisk(probe) ? 100 : 0;
	if (quick) return QUICK_SLOTS - probe.quickBusy - probe.quickWaiting - (probe.memMiB != null && probe.memMiB < QUICK_MEMORY_MIB ? 100 : 0) - diskShort;
	if (front) return CPU_SLOTS - probe.busy - probe.frontWaiting - diskShort;
	return CPU_SLOTS - KEPT_SLOTS - (probe.busy - (probe.keptBusy ?? 0)) - (probe.extraBusy ?? 0) - probe.waiting - probe.arriving - diskShort;
}

function lowDisk(probe) {
	return probe.diskMiB != null && probe.diskMiB < LOW_DISK_MIB;
}

function open(probe) {
	return probe.unreachable === undefined && !probe.closed && probe.setUp;
}

export function rankMachines(probes, pinned, quick, front = false) {
	return probes
		.map((probe, index) => ({ probe, index }))
		.filter(({ probe }) => probe.unreachable === undefined && (pinned || open(probe)))
		.sort((a, b) => free(b.probe, quick, front) - free(a.probe, quick, front) || a.index - b.index)
		.map(({ probe }) => probe);
}

export function runOrder(probes, pinned, quick, front = false) {
	const answered = rankMachines(probes, pinned, quick, front).map((probe) => probe.name);
	return answered.length ? answered : probes.filter((probe) => probe.unreachable !== undefined).map((probe) => probe.name);
}

export function effectiveParts({ requestedParts, explicitMachine = false, front = false, plan, probes, ranked }) {
	if (!plan || ranked.length <= 1) return 1;
	if (requestedParts !== null) return Math.min(requestedParts, ranked.length);
	if (explicitMachine) return 1;
	const ready = probes.filter((probe) => open(probe) && !lowDisk(probe) && free(probe, false, front) > 0);
	if (ready.length < 2) return 1;
	const parallelSteps = plan.steps.filter((step) => step.commands.length > 0);
	const totalWork = parallelSteps.reduce((sum, step) => sum + (step.seconds ?? 0) * (step.cores ?? 1), 0);
	if (parallelSteps.length < 2 || totalWork < AUTO_PARTS_MIN_WORK) return 1;
	return Math.min(ready.length, ranked.length);
}

export async function probeAll(machines, ask, { graceMs, timeoutMs, quick, front = false }) {
	const stop = new AbortController();
	const timeout = setTimeout(() => stop.abort(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs);
	let grace = null;
	try {
		return await Promise.all(
			machines.map((machine) =>
				ask(machine, stop.signal).then((answer) => {
					if (!grace && open(answer) && free(answer, quick, front) > 0)
						grace = setTimeout(
							() => stop.abort(new Error(`no answer within ${graceMs / 1000} s of ${answer.name}'s`)),
							graceMs,
						);
					return answer;
				}),
			),
		);
	} finally {
		clearTimeout(timeout);
		clearTimeout(grace);
	}
}

export async function firstTaking(ranked, copy, passOver) {
	const earlier = [];
	for (const [index, machine] of ranked.entries()) {
		try {
			await copy(machine);
			return machine;
		} catch (error) {
			if (index === ranked.length - 1 || error.final) {
				if (earlier.length) error.message = `${error.message} (before: ${earlier.join("; ")})`;
				throw error;
			}
			earlier.push(`${machine.name}: ${error.message}`);
			await signalTurn();
			passOver(machine, error, ranked[index + 1]);
		}
	}
	throw new Error("No test machine to run on");
}

const OFFERS_SOON = ["gated", "starting", "queued"];

export function pickSlot(copies, busy, now) {
	const offers = copies.filter((copy) => copy.state === "slot");
	if (!offers.length) return {};
	const spread = offers.find((copy) => !busy.includes(copy.machine));
	if (spread) return { take: spread };
	const first = offers.reduce((earliest, copy) => (copy.heldAt < earliest.heldAt ? copy : earliest));
	const left = first.heldAt + SPREAD_MS - now;
	const soon = copies.some((copy) => !busy.includes(copy.machine) && OFFERS_SOON.includes(copy.state));
	return soon && left > 0 ? { wait: left } : { take: first };
}

function signalTurn() {
	return new Promise((resolveTurn) => setTimeout(resolveTurn, SIGNAL_TURN_MS));
}

export function describeProbes(probes) {
	return probes
		.map((probe) =>
			probe.unreachable === undefined
				? `${probe.name}${probe.closed ? " closed," : probe.setUp ? "" : " not set up,"} ${probe.busy}/${CPU_SLOTS} slots busy${probe.keptBusy ? ` (${probe.keptBusy} kept for --front runs)` : ""}${probe.extraBusy ? ` + ${probe.extraBusy} extra` : ""}, ${probe.waiting} waiting${probe.frontWaiting ? ` (${probe.frontWaiting} at the front)` : ""}${probe.arriving ? `, ${probe.arriving} arriving` : ""}, quick ${probe.quickBusy}/${QUICK_SLOTS}${probe.quickWaiting ? ` + ${probe.quickWaiting} waiting` : ""}${probe.memMiB != null && probe.memMiB < QUICK_MEMORY_MIB ? ` (${probe.memMiB} MiB available)` : ""}${lowDisk(probe) ? `, only ${(probe.diskMiB / 1024).toFixed(1)} GiB disk free` : ""}`
				: `${probe.name} unreachable (${probe.unreachable})`,
		)
		.join("; ");
}

export function sshArgs(machine, key) {
	const knownHosts =
		process.env.QORPERA_TEST_MACHINE_KNOWN_HOSTS || join(homedir(), ".ssh", "known_hosts_qorpera_test_machines");
	return [
		"-o",
		"BatchMode=yes",
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		"StrictHostKeyChecking=accept-new",
		"-o",
		`UserKnownHostsFile=${knownHosts}`,
		"-o",
		"ServerAliveInterval=30",
		"-o",
		"ConnectTimeout=15",
		"-i",
		key,
		// WHY: ProxyCommand instead of -J so BatchMode=yes and ConnectTimeout apply to the jump host too.
		...(machine.jump ? ["-o", `ProxyCommand=ssh -o BatchMode=yes -o ConnectTimeout=15 -W %h:%p ${machine.jump}`] : []),
	];
}

export const SLEEP_MARKER_DIR = "$HOME/.cache/qorpera-test-machine-sleep";
export const CARETAKER_CLOSE_REASON = "caretaker-sleep";

export function buildCloseForSleepScript(closed = CLOSED) {
	const qClosed = shellQuote(closed);
	return `sudo -n bash -c ${shellQuote(`set -o noclobber; printf '%s\\n' ${shellQuote(CARETAKER_CLOSE_REASON)} > ${qClosed}`)}`;
}

export function buildClearCaretakerCloseScript(closed = CLOSED) {
	const qClosed = shellQuote(closed);
	return `if [ -f ${qClosed} ] && [ "$(cat ${qClosed} 2>/dev/null)" = ${shellQuote(CARETAKER_CLOSE_REASON)} ]; then sudo -n rm -f -- ${qClosed}; fi`;
}

export function vmNameForMachine(machine) {
	if (!machine?.name || !/^[a-z0-9-]+$/.test(machine.name)) return null;
	return `qorpera-testvm-${machine.name}`;
}

export function shouldWakeStoppedMachines(probes, { explicitMachine = false, quick = false, front = false } = {}) {
	const unreachable = probes.filter((probe) => probe.unreachable).map((probe) => probe.name);
	if (!unreachable.length) return [];
	const open = runOrder(probes, explicitMachine, quick, front);
	const reachableOpen = open.filter((name) => {
		const probe = probes.find((candidate) => candidate.name === name);
		return Boolean(probe && !probe.unreachable);
	});
	if (!reachableOpen.length) return unreachable;
	const width = quick ? QUICK_SLOTS : front ? CPU_SLOTS : CPU_SLOTS - KEPT_SLOTS;
	const allSaturated = reachableOpen.every((name) => {
		const probe = probes.find((candidate) => candidate.name === name);
		if (!probe) return true;
		return quick ? probe.quickBusy >= width : probe.busy >= width;
	});
	return allSaturated ? unreachable : [];
}

export function buildWakeQueryScript(vmName) {
	const qVm = shellQuote(vmName);
	return [
		"set -u",
		`vm=${qVm}`,
		`json=$(lxc query "/1.0/instances/\${vm}?project=${WAKE_PROJECT}" 2>/dev/null) || exit 1`,
		`printf '%s' "$json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("status=" + str(d.get("status") or "")); print("last_used_at=" + str(d.get("last_used_at") or ""))'`,
		`f="${SLEEP_MARKER_DIR}/\${vm}"`,
		'marker=""; [ -f "$f" ] && marker=$(head -n 1 "$f" 2>/dev/null || true)',
		`printf 'sleep_marker=%s\\n' "$marker"`,
	].join("\n");
}

export function buildWakeStartScript(vmName) {
	const qVm = shellQuote(vmName);
	return ["set -e", `vm=${qVm}`, `lxc start "$vm" --project ${WAKE_PROJECT}`].join("\n");
}

export function buildClearSleepMarkerScript(vmName) {
	return `vm=${shellQuote(vmName)}; rm -f -- "${SLEEP_MARKER_DIR}/\${vm}"`;
}

export function parseWakeQueryOutput(stdout) {
	const kv = {};
	for (const line of String(stdout ?? "").split("\n")) {
		const eq = line.indexOf("=");
		if (eq > 0) kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
	}
	return {
		status: kv.status ? kv.status.toUpperCase() : null,
		lastUsedAt: kv.last_used_at || null,
		sleepMarker: kv.sleep_marker || null,
	};
}

export function isCaretakerSleeping(state) {
	return Boolean(
		state &&
			state.status === "STOPPED" &&
			typeof state.lastUsedAt === "string" &&
			state.lastUsedAt.length > 0 &&
			state.sleepMarker === state.lastUsedAt,
	);
}

function spawnCapture(command, args, { timeoutMs = null, inheritStdio = false } = {}) {
	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			stdio: inheritStdio ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timer = null;
		if (timeoutMs) {
			timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
			}, timeoutMs);
		}
		if (!inheritStdio) {
			child.stdout.setEncoding("utf8").on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk) => {
				stderr += chunk;
			});
		}
		child.on("error", (error) => {
			if (timer) clearTimeout(timer);
			resolvePromise({ status: null, signal: null, stdout, stderr: error.message });
		});
		child.on("close", (status, signal) => {
			if (timer) clearTimeout(timer);
			resolvePromise({ status, signal, stdout, stderr });
		});
	});
}

async function queryLxdVmWakeState(jump, vmName) {
	const res = await spawnCapture(
		"ssh",
		["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", jump, "bash", "-c", shellQuote(buildWakeQueryScript(vmName))],
		{ timeoutMs: 12_000 },
	);
	if (res.status !== 0) return null;
	return parseWakeQueryOutput(res.stdout);
}

async function wakeStoppedMachine(machine, key) {
	const vmName = vmNameForMachine(machine);
	if (!vmName || !machine.jump) return null;
	const state = await queryLxdVmWakeState(machine.jump, vmName);
	if (!isCaretakerSleeping(state)) return null;
	console.error(`== run-on-node: waking caretaker-slept test machine ${machine.name} (${vmName})`);
	const started = await spawnCapture(
		"ssh",
		["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", machine.jump, "bash", "-c", shellQuote(buildWakeStartScript(vmName))],
		{ timeoutMs: 30_000 },
	);
	if (started.status !== 0) return null;
	const deadline = Date.now() + WAKE_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await new Promise((resolvePromise) => setTimeout(resolvePromise, WAKE_POLL_MS));
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("wake probe timed out")), PROBE_TIMEOUT_MS);
		const probe = await probeOverSsh(machine, key, controller.signal);
		clearTimeout(timer);
		if (!probe.unreachable) {
			let result = probe;
			if (probe.closed) {
				await spawnCapture(
					"ssh",
					["-o", "ConnectTimeout=8", ...sshArgs(machine, key), machine.host, "bash", "-c", shellQuote(buildClearCaretakerCloseScript())],
					{ timeoutMs: 12_000 },
				);
				const reopenController = new AbortController();
				const reopenTimer = setTimeout(() => reopenController.abort(new Error("wake reopen probe timed out")), PROBE_TIMEOUT_MS);
				const reopened = await probeOverSsh(machine, key, reopenController.signal);
				clearTimeout(reopenTimer);
				result = reopened.unreachable ? probe : reopened;
			}
			await spawnCapture(
				"ssh",
				["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", machine.jump, "bash", "-c", shellQuote(buildClearSleepMarkerScript(vmName))],
				{ timeoutMs: 10_000 },
			);
			return result;
		}
	}
	return null;
}

function probeOverSsh(machine, key, signal) {
	return new Promise((resolvePromise) => {
		const script = probeScript({ locks: LOCKS, closed: CLOSED, setUp: SET_UP, arriving: ARRIVING });
		const child = spawn(
			"ssh",
			["-o", `ConnectTimeout=${PROBE_CONNECT_S}`, ...sshArgs(machine, key), machine.host, "bash", "-c", shellQuote(script)],
			{ stdio: ["ignore", "pipe", "pipe"], detached: true },
		);
		let out = "";
		let err = "";
		let settled = false;
		const settle = (answer) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", stop);
			resolvePromise(answer);
		};
		const unreachable = (reason) => settle({ name: machine.name, unreachable: reason.slice(0, 200) });
		const stop = () => {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
			child.stdout.destroy();
			child.stderr.destroy();
			unreachable(String(signal.reason?.message ?? signal.reason));
		};
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		child.on("error", (error) => unreachable(error.message));
		child.on("close", (code) => {
			const answer = parseStatus(out);
			const counts = ["busy", "waiting", "quick_busy", "quick_waiting", "arriving", "front_waiting", "kept_busy", "extra_busy"].map((name) => answer[name] ?? "");
			if (code === 0 && counts.every((count) => /^\d+$/.test(count)))
				settle({
					name: machine.name,
					busy: Number(answer.busy),
					waiting: Number(answer.waiting),
					quickBusy: Number(answer.quick_busy),
					quickWaiting: Number(answer.quick_waiting),
					arriving: Number(answer.arriving),
					frontWaiting: Number(answer.front_waiting),
					keptBusy: Number(answer.kept_busy),
					extraBusy: Number(answer.extra_busy),
					closed: answer.closed === "1",
					setUp: answer.setup === "1",
					cpus: Number(answer.cpus) || null,
					memMiB: /^\d+$/.test(answer.mem_mib ?? "") ? Number(answer.mem_mib) : null,
					diskMiB: /^\d+$/.test(answer.disk_mib ?? "") ? Number(answer.disk_mib) : null,
					load: Number(answer.load) || 0,
				});
			else if (code === 0) unreachable(`unexpected answer: ${out.trim().slice(0, 120)}`);
			else unreachable(err.split("\n").map((line) => line.trim()).filter(Boolean).join(" / ") || `exit ${code}`);
		});
	});
}

function claimSession(t, remoteScript, label, events) {
	const child = spawn("ssh", [...t.ssh, t.host, "bash", "-c", shellQuote(`exec 2>&1\n${remoteScript}`)], { stdio: ["pipe", "pipe", "pipe"] });
	let started = false;
	const slot = new RegExp(`^${SLOT} ([0-9]+)\\n$`);
	const out = wholeBlocks((text) => {
		if (started) process.stdout.write(text);
		else if (text === `${QUEUED}\n`) events.queued();
		else if (slot.test(text)) events.slot(Number(slot.exec(text)[1]));
		else {
			if (text.startsWith("== run-on-node: waiting for a slot ")) events.waiting();
			process.stdout.write(text.replace(/^== run-on-node: /, `== run-on-node: ${label}: `));
		}
	});
	const err = wholeBlocks((text) => process.stderr.write(started ? text : `${label}: ${text}`));
	child.stdin.on("error", () => {});
	child.stdout.setEncoding("utf8").on("data", (chunk) => out.push(chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk) => err.push(chunk));
	return {
		go() {
			started = true;
			child.stdin.end("go\n");
		},
		drop() {
			child.stdin.end();
		},
		done: new Promise((resolvePromise, reject) => {
			child.on("error", reject);
			child.on("close", (code, signal) => {
				out.end();
				err.end();
				resolvePromise(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1));
			});
		}),
	};
}

function sshRun(t, remoteScript) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn("ssh", [...t.ssh, t.host, "bash", "-c", shellQuote(remoteScript)], { stdio: "inherit" });
		child.on("error", reject);
		child.on("close", (code, signal) => resolvePromise(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)));
	});
}

function sshAside(t, remoteScript) {
	return new Promise((resolvePromise) => {
		const child = spawn("ssh", [...t.ssh, t.host, "bash", "-c", shellQuote(remoteScript)], { stdio: "ignore" });
		child.on("error", () => resolvePromise());
		child.on("close", () => resolvePromise());
	});
}

export function wholeBlocks(write) {
	let partial = "";
	let block = null;
	const line = (text) => {
		if (block) {
			block.text += text;
			if (block.end.test(text)) {
				write(block.text);
				block = null;
			}
			return;
		}
		const start = /^== changed: ([a-z0-9-]+)\n$/.exec(text);
		if (start) block = { text, end: new RegExp(`== changed: ${start[1]} (passed in|FAILED after) [0-9]+ s\\n$`) };
		else write(text);
	};
	return {
		push(chunk) {
			partial += chunk;
			for (let end = partial.indexOf("\n"); end >= 0; end = partial.indexOf("\n")) {
				line(partial.slice(0, end + 1));
				partial = partial.slice(end + 1);
			}
		},
		end() {
			const rest = `${block?.text ?? ""}${partial}`;
			block = null;
			partial = "";
			if (rest) write(rest);
		},
	};
}

export function writeWhole(path, text) {
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	try {
		writeFileSync(temp, text);
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

const WORST_FIRST = ["setup-failed", "unknown", OOM_KILLED, "install-failed", "failed"];

export function joinRecords(records, { order, ...common }) {
	const notPassed = records.filter((record) => record.result !== "passed");
	const rank = (record) => WORST_FIRST.indexOf(record.result);
	const worst = notPassed.reduce((found, record) => (found && rank(found) <= rank(record) ? found : record), null);
	const result = worst ? worst.result : "passed";
	const every = (key) => [...new Set(records.flatMap((record) => record[key] ?? []))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
	const failedSteps = every("failedSteps");
	const stoppedSteps = every("stoppedSteps");
	const named = result === "failed" && notPassed.every((record) => record.failedSteps?.length || record.stoppedSteps?.length);
	return {
		schema: "qorpera.run-on-node/v1",
		machine: records.map((record) => record.machine).join("+"),
		run: records.map((record) => record.run).join("+"),
		runner: records.some((record) => record.runner) ? records.map((record) => record.runner ?? "none").join("+") : null,
		...common,
		exitCode: worst ? worst.exitCode || 1 : 0,
		result,
		...(named ? { failedSteps } : {}),
		...(named && stoppedSteps.length ? { stoppedSteps } : {}),
		parts: records,
	};
}

function endedBySignal(result) {
	return Boolean(result.signal) || /Killed by signal/.test(String(result.stderr ?? ""));
}

async function sshCaptureAsync(t, remoteScript, { timeoutMs = null } = {}) {
	const result = await spawnCapture("ssh", [...t.ssh, t.host, "bash", "-c", shellQuote(remoteScript)], { timeoutMs });
	if (result.status !== 0)
		throw Object.assign(new Error(`Test machine unreachable or refused: ${(result.stderr || "").trim()}`), {
			final: endedBySignal(result),
		});
	return result.stdout;
}

const VERSIONS = `python3 -c 'import json,os,subprocess as s,platform as p
def r(c):
 try: return s.run(c,capture_output=True,text=True,timeout=10).stdout.strip()
 except Exception: return None
print(json.dumps({"machine":p.node(),"kernel":p.release(),"os":r(["sh","-c",". /etc/os-release; echo $PRETTY_NAME"]),"node":r(["node","--version"]),"npm":r(["npm","--version"]),"docker":r(["docker","version","--format","{{.Server.Version}}"]),"git":r(["git","--version"]),"cpus":r(["nproc"]),"kvm":os.path.exists("/dev/kvm")}))'`;

export function changedFiles(root, base, untracked) {
	const mergeBase = git(root, ["merge-base", base, "HEAD"]).toString().trim();
	const tracked = git(root, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", mergeBase])
		.toString("utf8")
		.split("\0")
		.filter(Boolean);
	return { mergeBase, files: [...new Set([...tracked, ...untracked])].sort() };
}

function validateGatewayUrl(value, label) {
	let parsedUrl;
	try {
		parsedUrl = new URL(value);
	} catch {
		throw new Error(`Invalid ${label} ${value}`);
	}
	const isLoopback = parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost" || parsedUrl.hostname === "::1";
	if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && isLoopback)) {
		throw new Error(`Invalid ${label} ${value} (https required except loopback)`);
	}
	return parsedUrl.origin;
}

export function resolveGatewaySettings(options, env = process.env) {
	if (options.noGateway) return null;
	const rawUrl = options.gateway || env.OPS_GATEWAY_URL || env.QORPERA_OPS_GATEWAY_URL || "";
	if (!rawUrl) return null;
	const url = options.gateway ? rawUrl : validateGatewayUrl(rawUrl, "OPS_GATEWAY_URL");
	return { url, token: env.OPS_GATEWAY_TOKEN || env.QORPERA_OPS_GATEWAY_TOKEN || "" };
}

export function buildGatewayTestPayload({ root, options, source, untracked }) {
	if (options.sudo) {
		throw new Error("--sudo is not supported through the ops gateway");
	}
	let gatewaySource;
	const isPushedClean =
		!source.dirty &&
		(() => {
			try {
				return git(root, ["branch", "-r", "--contains", source.head]).toString("utf8").trim().length > 0;
			} catch {
				return false;
			}
		})();
	if (isPushedClean) {
		gatewaySource = { kind: "git", ref: source.head };
	} else {
		let baseRef = source.head;
		try {
			baseRef = git(root, ["merge-base", options.base, "HEAD"]).toString("utf8").trim() || source.head;
		} catch {}
		const diffTracked = git(root, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", baseRef])
			.toString("utf8")
			.split("\0")
			.filter(Boolean);
		const changedPaths = [...new Set([...diffTracked, ...untracked])].sort();
		const files = [];
		const deleted = [];
		for (const relPath of changedPaths) {
			const abs = join(root, relPath);
			if (!exists(root, relPath)) {
				deleted.push(relPath);
				continue;
			}
			const stat = lstatSync(abs);
			if (stat.isSymbolicLink()) {
				throw new Error(`Symbolic links are not supported in gateway patches: ${relPath}`);
			}
			files.push({
				path: relPath,
				contentBase64: readFileSync(abs).toString("base64"),
				executable: Boolean(stat.mode & 0o111),
			});
		}
		gatewaySource = { kind: "patch", baseRef, files, deleted };
	}
	return {
		...(options.suite ? { suite: options.suite } : { command: options.command }),
		source: gatewaySource,
		options: {
			base: options.base,
			fromRelease: options.fromRelease,
			machine: options.machine,
			quick: options.quick,
			front: options.front,
			failFast: options.failFast,
			install: options.install,
			build: options.build,
			cores: options.cores,
			parts: options.parts,
			extraArgs: options.extraArgs ?? [],
			env: options.env,
		},
	};
}

export async function runViaGateway({
	gateway,
	root,
	options,
	source,
	untracked,
	fetchImpl = fetch,
	stdout = process.stdout,
	stderr = process.stderr,
}) {
	const payload = buildGatewayTestPayload({ root, options, source, untracked });
	if (options.dryRun) {
		stdout.write(
			`${JSON.stringify(
				{
					mode: "gateway",
					gatewayUrl: gateway.url,
					suite: payload.suite ?? null,
					command: payload.command ?? null,
					source:
						payload.source.kind === "git"
							? payload.source
							: {
									kind: "patch",
									baseRef: payload.source.baseRef,
									filesCount: payload.source.files.length,
									deletedCount: payload.source.deleted.length,
								},
					options: payload.options,
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}
	const client = createOpsClient({ url: gateway.url, token: gateway.token, fetchImpl });
	const started = await client.startTestRun(payload);
	stderr.write(`== run-on-node: gateway test run ${started.id} (${gateway.url})\n`);
	let cancelling = false;
	const onSignal = (sig, code) => () => {
		if (cancelling) return;
		cancelling = true;
		stderr.write(`== run-on-node: cancelling gateway run ${started.id} (${sig})\n`);
		void client.cancelTestRun(started.id).finally(() => process.exit(code));
	};
	const sigint = onSignal("SIGINT", 130);
	const sigterm = onSignal("SIGTERM", 143);
	process.once("SIGINT", sigint);
	process.once("SIGTERM", sigterm);
	let finalRecord = null;
	try {
		await client.streamTestRun(started.id, (event, raw) => {
			if (event === "chunk") {
				stdout.write(JSON.parse(raw).text);
			} else if (event === "done") {
				finalRecord = JSON.parse(raw);
			}
		});
	} finally {
		process.off("SIGINT", sigint);
		process.off("SIGTERM", sigterm);
	}
	if (!finalRecord) finalRecord = await client.getTestRun(started.id);
	if (options.record) {
		writeWhole(options.record, `${JSON.stringify(finalRecord.resultRecord ?? finalRecord, null, 2)}\n`);
	}
	return finalRecord.exitCode ?? (finalRecord.status === "passed" ? 0 : 1);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString().trim();
	const gateway = resolveGatewaySettings(options, process.env);
	const machines = candidateMachines(options.machine, process.env);
	const key = process.env.QORPERA_TEST_MACHINE_KEY || join(homedir(), ".ssh", "id_ed25519_qorpera_testvm");
	const { files, untracked } = workingTreeFiles(root);
	const secrets = secretLooking(untracked);
	if (secrets.length && !options.allowSecrets)
		throw new Error(`Untracked files that look like secrets would be copied (use --allow-secrets): ${secrets.join(", ")}`);
	const source = {
		head: git(root, ["rev-parse", "HEAD"]).toString().trim(),
		dirty: git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).length > 0,
		files: files.length,
		untracked: untracked.length,
		treeSha256: null,
	};
	const github = githubStatus(root, options, source);
	let changedPlan = null;
	let plan = null;
	const build = options.build;
	const stepWorkers = !options.env.some(([name]) => name === "VITEST_MAX_WORKERS");
	if (options.suite === "changed" || options.suite === "release-check") {
		const { mergeBase, files: changed } = changedFiles(root, options.base, untracked);
		const releaseFiles = options.fromRelease ? changedFiles(root, options.fromRelease, untracked).files : null;
		plan =
			options.suite === "release-check"
				? planReleaseCheck(changed, releaseFiles, { existingFiles: files })
				: planChanged(changed);
		for (const line of describePlan(plan, `${options.base} ${mergeBase.slice(0, 9)}, ${changed.length} files`)) console.log(line);
		changedPlan = { base: options.base, mergeBase, files: changed.length, full: plan.full, steps: plan.steps.map((step) => step.name) };
		const comments = checkComments({ base: options.base, cwd: root }).findings;
		if (comments.length) {
			for (const line of describeFindings(comments)) console.error(line);
			github.post("failure", `${comments.length} new or edited comment(s) break the comment rule`);
			return 1;
		}
		if (!plan.steps.length) {
			if (changed.length) github.post("success", "nothing to run: documentation only");
			else console.error("== run-on-node: no change against master: nothing posted (run the test suite to check this commit)");
			return 0;
		}
		options.command = ["bash", "-c", planScript(plan.steps, { cores: options.cores, stepWorkers, failFast: options.failFast })];
		options.build = options.build ?? plan.build;
		if (options.build && !options.install) throw new Error("--build needs --install");
	}
	if (gateway) {
		if (options.suite && !options.noStatus) {
			console.log("== run-on-node: gateway mode does not post GitHub commit statuses");
		}
		return runViaGateway({ gateway, root, options, source, untracked });
	}
	const tree = options.tree ? `named-${options.tree}` : createHash("sha256").update(`${hostname()}:${root}`).digest("hex").slice(0, 16);
	const run = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${process.pid}-${randomBytes(4).toString("hex")}`;
	const runDir = `${HOME}/runs/${run}`;
	const treeDir = `${HOME}/trees/${tree}`;
	const runCommand = runCommandLine(options);
	if (!options.dryRun && !existsSync(key)) throw new Error(`Missing test machine key ${key}`);
	const rulesText = `${includeRules(files).join("\n")}\n+ */\n- *\n`;
	const probeStarted = Date.now();
	const [probes, treeSha256] = await Promise.all([
		probeAll(machines, (machine, signal) => probeOverSsh(machine, key, signal), {
			graceMs: PROBE_GRACE_MS,
			timeoutMs: PROBE_TIMEOUT_MS,
			quick: options.quick,
			front: options.front,
		}),
		treeDigestAsync(root, files),
	]);
	source.treeSha256 = treeSha256;
	const explicitMachine = Boolean(options.machine) || customTarget(process.env);
	if (!options.dryRun) {
		const wakeCandidates = shouldWakeStoppedMachines(probes, {
			explicitMachine,
			quick: options.quick,
			front: options.front,
		});
		if (wakeCandidates.length) {
			const woke = await Promise.all(
				wakeCandidates.map(async (name) => {
					const machine = machines.find((candidate) => candidate.name === name);
					return machine ? wakeStoppedMachine(machine, key) : null;
				}),
			);
			for (const probe of woke) {
				if (!probe) continue;
				const idx = probes.findIndex((candidate) => candidate.name === probe.name);
				if (idx >= 0) probes[idx] = probe;
			}
		}
	}
	const probeSeconds = (Date.now() - probeStarted) / 1000;
	const ranked = runOrder(probes, explicitMachine, options.quick, options.front).map((name) => {
		const machine = machines.find((candidate) => candidate.name === name);
		return { ...machine, ssh: sshArgs(machine, key) };
	});
	const chosenParts = effectiveParts({
		requestedParts: options.parts,
		explicitMachine,
		front: options.front,
		plan,
		probes,
		ranked,
	});
	const split = plan && chosenParts > 1 ? splitPlan(plan.steps, chosenParts) : [];
	const parts = (
		split.length > 1
			? split.map((group, k) => ({
					run: `${run}-p${k + 1}`,
					order: [...ranked.slice(k), ...ranked.slice(0, k)],
					command: ["bash", "-c", planScript(group.steps, { cores: options.cores, stepWorkers, failFast: options.failFast })],
					build: build ?? group.build,
					changed: { ...changedPlan, steps: group.steps.map((step) => step.name) },
				}))
			: [{ run, order: ranked, command: options.command, build: options.build, changed: changedPlan }]
	).map((part) => ({ ...part, runDir: `${HOME}/runs/${part.run}`, runCommand: runCommandLine({ ...options, command: part.command }), passedOver: [] }));
	if (options.dryRun) {
		console.log(
			JSON.stringify(
				{
					machine: ranked[0]?.name ?? null,
					target: ranked[0]?.host ?? null,
					via: ranked[0]?.jump || null,
					machines: probes,
					probeSeconds,
					runDir,
					treeDir,
					install: options.install,
					runCommand,
					...(parts.length > 1
						? { parts: parts.map((part) => ({ machines: part.order.map((machine) => machine.name), run: part.run, steps: part.changed.steps, build: part.build })) }
						: {}),
					source,
					githubStatus: github.plan,
				},
				null,
				2,
			),
		);
		return 0;
	}
	if (untracked.length) console.error(`== run-on-node: copying ${untracked.length} untracked file(s) too`);
	console.error(`== run-on-node: ${describeProbes(probes)}`);
	const width = options.quick ? QUICK_SLOTS : options.front ? CPU_SLOTS : CPU_SLOTS - KEPT_SLOTS;
	const pending = (machines) =>
		`running on ${machines.map((machine) => machineLabel(machine.name)).join(" + ")} (waits while ${width} run${width === 1 ? " is" : "s are"} busy)`;

	try {
		if (!ranked.length) throw new Error(`No open test machine: ${describeProbes(probes)}`);
		if (parts.length > 1)
			console.error(
				`== run-on-node: in ${parts.length} parts at once, each on the first machine with a slot for it: ${parts.map((part, k) => `part ${k + 1}: ${part.changed.steps.join(", ")}`).join("; ")}`,
			);
		else if (options.parts > 1) console.error(`== run-on-node: in one part: ${ranked.length > 1 ? "the plan has one step" : "one machine to run on"}`);
		github.post("pending", pending(parts.map((part) => part.order[0])));
		return await execute();
	} catch (error) {
		github.post("error", `harness error: ${String(error.message).slice(0, 110)}`);
		throw error;
	}

	async function copyTree(part, t, nearby = [], prunedHosts = new Set()) {
		const copy = { t, machine: t.name, copyStarted: Date.now() };
		const shouldPrune = !prunedHosts.has(t.name);
		if (nearby.length > 0) {
			const sourceDir = nearby[0];
			const script = [
				`mkdir -p ${ARRIVING} && touch ${ARRIVING}/${part.run}`,
				...(shouldPrune ? [pruneScript()] : []),
				// WHY: cp -a --reflink=auto avoids a second network rsync while giving independent inodes for per-runner chown.
				`mkdir -p ${part.runDir} && cp -a --reflink=auto ${sourceDir}/. ${part.runDir}/`,
			].join("\n");
			try {
				await sshCaptureAsync(t, script);
				prunedHosts.add(t.name);
				copy.pruned = Date.now();
				copy.synced = copy.pruned;
				return copy;
			} catch (error) {
				try {
					await sshCaptureAsync(t, `rm -f ${ARRIVING}/${part.run}; sudo -n rm -rf -- ${part.runDir}`);
				} catch {}
				throw error;
			}
		}
		const prepScript = [
			`mkdir -p ${ARRIVING} && touch ${ARRIVING}/${part.run}`,
			...(shouldPrune ? [pruneScript()] : []),
			`mkdir -p ${part.runDir} ${treeDir}`,
			`touch ${treeDir}.lock`,
			seedScript(treeDir),
		].join("\n");
		const seed = parseSeed(await sshCaptureAsync(t, prepScript));
		prunedHosts.add(t.name);
		copy.pruned = Date.now();
		const rulesDir = mkdtempSync(join(tmpdir(), "run-on-node-"));
		const rules = join(rulesDir, "rules");
		writeFileSync(rules, rulesText);
		const rsync = await spawnCapture(
			"rsync",
			[
				"-a",
				"--prune-empty-dirs",
				`--filter=merge ${rules}`,
				...copyOptions({ nearby, treeDir, seed }),
				"-e",
				["ssh", ...t.ssh].map(shellQuote).join(" "),
				`${root}/`,
				`${t.host}:${part.runDir}/`,
			],
			{ inheritStdio: true },
		);
		rmSync(rulesDir, { recursive: true, force: true });
		if (rsync.status !== 0) {
			try {
				await sshCaptureAsync(t, `rm -f ${ARRIVING}/${part.run}`);
			} catch {}
			throw Object.assign(new Error(`Copying the working tree failed (rsync ${rsync.signal ?? `exit ${rsync.status}`})`), {
				final: Boolean(rsync.signal) || [20, 23, 24].includes(rsync.status),
			});
		}
		copy.synced = Date.now();
		return copy;
	}

	async function copyEverywhere(part, k, prunedHosts) {
		const failures = [];
		for (const t of part.order) {
			const nearby = parts
				.slice(0, k)
				.filter((earlier) => earlier.copies.some((copy) => copy.machine === t.name))
				.map((earlier) => earlier.runDir);
			try {
				part.copies.push(await copyTree(part, t, nearby, prunedHosts));
			} catch (error) {
				if (error.final) throw error;
				failures.push(`${t.name}: ${error.message}`);
				part.passedOver.push(t.name);
				console.error(`== run-on-node: part ${k + 1}: ${t.name} failed before the suite started (${error.message})`);
				await signalTurn();
			}
		}
		if (!part.copies.length) throw new Error(`Copying part ${k + 1} failed on every machine (${failures.join("; ")})`);
	}

	async function execute() {
		const started = Date.now();
		const prunedHosts = new Set();
		try {
			for (const [k, part] of parts.entries()) {
				part.copies = [];
				if (parts.length > 1) await copyEverywhere(part, k, prunedHosts);
				else
					await firstTaking(
						part.order,
						async (t) => part.copies.push(await copyTree(part, t, [], prunedHosts)),
						(machine, error, next) => {
							part.passedOver.push(machine.name);
							console.error(`== run-on-node: ${machine.name} failed before the suite started (${error.message}); trying ${next.name}`);
							github.post("pending", pending([next]));
						},
					);
			}
		} catch (error) {
			await Promise.all(
				parts.flatMap((part) =>
					(part.copies ?? []).map(async (copy) => {
						try {
							await sshCaptureAsync(copy.t, `rm -f ${ARRIVING}/${part.run}; sudo -n rm -rf -- ${part.runDir}`);
						} catch {}
					}),
				),
			);
			throw error;
		}
		await signalTurn();
		if (
			github.plan.posted &&
			(git(root, ["rev-parse", "HEAD"]).toString().trim() !== source.head ||
				git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).length > 0)
		)
			github.abandon("the working tree changed while it was copied: this run is not the commit's");

		if (parts.length === 1) {
			[parts[0].chosen] = parts[0].copies;
			return finish(await runPart(parts[0], started));
		}
		const tidying = claimParts();
		const outcomes = await Promise.allSettled(parts.map((part) => runPart(part, started)));
		await Promise.all([...tidying, ...parts.flatMap((part) => part.copies.filter((copy) => copy.session).map((copy) => copy.session.done.catch(() => {})))]);
		const rejected = outcomes.find((outcome) => outcome.status === "rejected");
		if (rejected) throw rejected.reason;
		return finish(
			joinRecords(
				outcomes.map((outcome) => outcome.value),
				{
					order: changedPlan.steps,
					machines: probes,
					probeSeconds,
					source,
					lane: "cpu",
					...(options.front ? { front: true } : {}),
					...(options.cores ? { cores: options.cores } : {}),
					...(options.failFast ? { failFast: true } : {}),
					changed: changedPlan,
					startedAt: new Date(started).toISOString(),
					elapsedSeconds: (Date.now() - started) / 1000,
				},
			),
		);
	}

	function finish(record) {
		record.githubStatus = github.post(statusState(record.result), statusDescription(record));
		console.log(`== run-on-node record ${JSON.stringify(record)}`);
		if (options.record) {
			try {
				writeWhole(resolve(options.record), `${JSON.stringify(record, null, 2)}\n`);
			} catch (error) {
				console.error(`run-on-node: could not write ${options.record}: ${error.message}`);
			}
		}
		return record.exitCode;
	}

	function partScript(part, copy, claim) {
		return runScript({
			run: part.run,
			runDir: part.runDir,
			treeDir,
			shared: Boolean(options.tree),
			files: files.length,
			copySeconds: (copy.synced - copy.copyStarted) / 1000,
			install: options.install,
			build: part.build,
			runCommand: part.runCommand,
			quick: options.quick,
			front: options.front,
			cores: options.cores,
			claim,
			limit: options.limit,
			suite: options.suite,
		});
	}

	function claimParts() {
		const tidying = [];
		const behind = new Map();
		let timer = null;
		const busyMachines = () => parts.filter((part) => part.chosen && !part.ended).map((part) => part.chosen.machine);
		const settle = () => {
			clearTimeout(timer);
			timer = null;
			let wait = Number.POSITIVE_INFINITY;
			for (let again = true; again; ) {
				again = false;
				wait = Number.POSITIVE_INFINITY;
				for (const [k, part] of parts.entries()) {
					if (part.chosen) continue;
					const pick = pickSlot(part.copies, busyMachines(), Date.now());
					if (pick.take) {
						choose(k, part, pick.take);
						again = true;
					} else if (pick.wait) wait = Math.min(wait, pick.wait);
				}
			}
			if (wait < Number.POSITIVE_INFINITY) timer = setTimeout(settle, wait);
		};
		const choose = (k, part, copy) => {
			part.chosen = copy;
			copy.state = "running";
			copy.session.go();
			const left = [];
			for (const other of part.copies) {
				if (other === copy || other.state === "ended") continue;
				if (other.state === "gated") {
					other.state = "skipped";
					other.gate.resolve();
					tidying.push(sshAside(other.t, `rm -f ${ARRIVING}/${part.run}; sudo -n rm -rf -- ${part.runDir}`));
				} else {
					other.state = "dropped";
					other.session.drop();
				}
				left.push(other.machine);
			}
			console.error(`== run-on-node: part ${k + 1} starts in slot ${copy.slot} on ${copy.machine}${left.length ? `; it leaves ${left.join(", ")}` : ""}`);
		};
		const ended = (k, part, copy, code) => {
			copy.gate.resolve();
			if (part.chosen === copy) {
				part.ended = true;
				part.resolveClaim(code);
			} else if (copy.state !== "dropped") {
				copy.state = "ended";
				const left = part.copies.filter((other) => !["ended", "skipped", "dropped"].includes(other.state));
				if (!part.chosen && left.length) {
					part.passedOver.push(copy.machine);
					console.error(
						`== run-on-node: part ${k + 1}: its session on ${copy.machine} ended before the part started (exit ${code}); it waits on ${left.map((other) => other.machine).join(", ")}`,
					);
					tidying.push(sshAside(copy.t, `rm -f ${ARRIVING}/${part.run}; sudo -n rm -rf -- ${part.runDir}`));
				} else if (!part.chosen) {
					part.chosen = copy;
					part.ended = true;
					part.resolveClaim(code);
				}
			}
			settle();
		};
		const start = (k, part, copy) => {
			if (copy.state !== "gated") return;
			copy.state = "starting";
			const label = `part ${k + 1} on ${copy.machine}`;
			copy.session = claimSession(copy.t, partScript(part, copy, true), label, {
				queued() {
					copy.gate.resolve();
					if (copy.state === "starting") copy.state = "queued";
				},
				waiting() {
					if (!["starting", "queued"].includes(copy.state)) return;
					copy.state = "waiting";
					settle();
				},
				slot(n) {
					if (copy.state === "dropped") return;
					Object.assign(copy, { state: "slot", slot: n, heldAt: Date.now() });
					settle();
				},
			});
			copy.session.done
				.catch((error) => {
					console.error(`run-on-node: ${label}: ${error.message}`);
					return 255;
				})
				.then((code) => ended(k, part, copy, code));
		};
		for (const [k, part] of parts.entries()) {
			const claim = Promise.withResolvers();
			Object.assign(part, { claimed: claim.promise, resolveClaim: claim.resolve });
			for (const copy of part.copies) {
				const ahead = behind.get(copy.machine) ?? Promise.resolve();
				Object.assign(copy, { state: "gated", gate: Promise.withResolvers() });
				behind.set(copy.machine, copy.gate.promise);
				ahead.then(() => start(k, part, copy));
			}
		}
		return tidying;
	}

	async function runPart(part, started) {
		const code = parts.length > 1 ? await part.claimed : await sshRun(part.chosen.t, partScript(part, part.chosen, false));
		const { chosen } = part;
		const { t } = chosen;
		const finished = Date.now();
		part.ended = true;
		if (options.failFast && code !== 0) {
			const stopCalls = [];
			for (const [k, other] of parts.entries()) {
				if (other.ended) continue;
				console.error(`== run-on-node: part ${parts.indexOf(part) + 1} failed: stopping part ${k + 1} (--fail-fast)`);
				const waiting = other.copies.filter((each) => !["dropped", "skipped", "ended"].includes(each.state));
				for (const each of other.chosen ? [other.chosen] : waiting) {
					stopCalls.push(
						sshCaptureAsync(each.t, `sudo -n touch ${other.runDir}/${STOP} 2>/dev/null || [ ! -d ${other.runDir} ]`).catch(
							(error) => {
								console.error(`run-on-node: could not stop part ${k + 1} on ${each.machine}: ${error.message}`);
							},
						),
					);
				}
			}
			await Promise.all(stopCalls);
		}
		const sep = `__QORPERA_POST_${randomBytes(6).toString("hex")}__`;
		const postScript = [
			`printf '%s\\n' ${sep}_STATUS`,
			`cat ${part.runDir}/.run-on-node-status 2>/dev/null || true`,
			`printf '\\n%s\\n' ${sep}_VERSIONS`,
			VERSIONS,
			...(options.keep
				? []
				: [
						`printf '\\n%s\\n' ${sep}_CLEANUP`,
						`sudo -n rm -rf -- ${part.runDir} 2>&1 || printf '%s=%s\\n' ${sep}_CLEANUP_ERR "$?"`,
					]),
		].join("\n");
		let status = {};
		let environment;
		try {
			const postOut = await sshCaptureAsync(t, postScript);
			const statusIdx = postOut.indexOf(`${sep}_STATUS\n`);
			const versionsIdx = postOut.indexOf(`${sep}_VERSIONS\n`);
			const cleanupIdx = options.keep ? -1 : postOut.indexOf(`${sep}_CLEANUP\n`);
			if (statusIdx >= 0 && versionsIdx > statusIdx) {
				status = parseStatus(postOut.slice(statusIdx + `${sep}_STATUS\n`.length, versionsIdx));
			}
			const versionsText =
				versionsIdx >= 0
					? postOut.slice(versionsIdx + `${sep}_VERSIONS\n`.length, cleanupIdx >= 0 ? cleanupIdx : undefined).trim()
					: "";
			try {
				environment = JSON.parse(versionsText);
			} catch (error) {
				environment = { unavailable: String(error.message) };
			}
			if (!options.keep && cleanupIdx >= 0) {
				const cleanupOut = postOut.slice(cleanupIdx + `${sep}_CLEANUP\n`.length).trim();
				if (cleanupOut.includes(`${sep}_CLEANUP_ERR=`)) {
					console.error(`run-on-node: cleanup of ${part.runDir} failed (pruned after a day): ${cleanupOut}`);
				}
			}
		} catch (error) {
			environment = { unavailable: String(error.message) };
			if (!options.keep) {
				console.error(`run-on-node: cleanup of ${part.runDir} failed (pruned after a day): ${error.message}`);
			}
		}
		return {
			schema: "qorpera.run-on-node/v1",
			machine: t.name,
			host: t.host,
			via: t.jump || null,
			machines: probes,
			probeSeconds,
			...(part.passedOver.length ? { passedOver: part.passedOver } : {}),
			environment,
			source,
			command: part.command,
			sudo: options.sudo,
			install: options.install,
			build: part.build,
			run: options.keep ? part.runDir : part.run,
			runner: status.runner ?? null,
			lane: options.quick ? "quick" : "cpu",
			...(options.limit ? { limitSeconds: options.limit } : {}),
			...(options.front ? { front: true } : {}),
			...(options.cores ? { cores: options.cores } : {}),
			...slotsTaken(status),
			...(options.failFast ? { failFast: true } : {}),
			cpuSlot: status.slot ? Number(status.slot) : null,
			queuedSeconds: status.queued_s ? Number(status.queued_s) : null,
			vitestMaxWorkers: Number(options.env.findLast(([name]) => name === "VITEST_MAX_WORKERS")?.[1] ?? status.workers ?? Number.NaN) || null,
			loadAtStart: status.load ? Number(status.load) : null,
			uncappedTestProcesses: status.uncapped ? Number(status.uncapped) : null,
			...(part.changed ? { changed: part.changed } : {}),
			startedAt: new Date(started).toISOString(),
			copySeconds: (chosen.synced - chosen.copyStarted) / 1000,
			pruneSeconds: (chosen.pruned - chosen.copyStarted) / 1000,
			rsyncSeconds: (chosen.synced - chosen.pruned) / 1000,
			prepareSeconds: status.prepare_ms ? Number(status.prepare_ms) / 1000 : null,
			suiteSeconds: status.suite_ms ? Number(status.suite_ms) / 1000 : null,
			elapsedSeconds: (finished - started) / 1000,
			exitCode: code,
			result: runResult(status, code),
			...(status.oom_kills ? { oomKills: Number(status.oom_kills) } : {}),
			...(status.failed_steps ? { failedSteps: status.failed_steps.split(",").filter(Boolean) } : {}),
			...(status.stopped_steps ? { stoppedSteps: status.stopped_steps.split(",").filter(Boolean) } : {}),
		};
	}
}

function githubStatus(root, options, source) {
	let slug = null;
	try {
		slug = repoSlug(git(root, ["remote", "get-url", "origin"]).toString());
	} catch {}
	const context = statusContext(options.suite);
	let decision = statusDecision({
		suite: options.suite,
		dirty: source.dirty,
		disabled: options.noStatus,
		slug,
		plain: options.plain,
		base: options.base,
	});
	if (decision.post && customTarget(process.env))
		decision = { post: false, reason: "QORPERA_TEST_MACHINE* points the run at another machine" };
	if (decision.post) {
		const pushed = commitPushed(slug, source.head);
		const onBranch = git(root, ["branch", "-r", "--contains", source.head]).toString().trim().length > 0;
		if (pushed.error) decision = { post: false, reason: `gh cannot reach GitHub (${pushed.error})` };
		else if (!pushed.ok || !onBranch) decision = { post: false, reason: `HEAD ${source.head.slice(0, 9)} is on no pushed branch: push it first` };
	}
	const plan = { context, sha: source.head, posted: decision.post, reason: decision.reason };
	if (!decision.post && !options.dryRun && options.suite) console.error(`== run-on-node: no GitHub status (${decision.reason})`);
	let abandoned = null;
	let pending = false;
	const send = (state, description) => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const posted = postStatus({ slug, sha: source.head, state, context, description });
			if (posted.ok) {
				console.error(`== run-on-node: ${context} ${state} on ${source.head.slice(0, 9)}: ${description}`);
				return true;
			}
			if (attempt) console.error(`run-on-node: could not post the GitHub status: ${posted.error}`);
		}
		return false;
	};
	const interrupted = (signal, code) => () => {
		if (pending) send("error", `interrupted (${signal}) before a result`);
		process.exit(code);
	};
	return {
		plan,
		abandon(reason) {
			abandoned = reason;
			if (decision.post && !options.dryRun) send("error", reason.slice(0, 140));
		},
		post(state, description) {
			if (!decision.post || options.dryRun || abandoned) return { ...plan, ...(abandoned ? { posted: false, reason: abandoned } : {}) };
			const text =
				options.suite === "changed" || options.suite === "release-check" ? `${description} vs master` : description;
			const ok = send(state, text.length > 140 ? `${text.slice(0, 139)}…` : text);
			if (state === "pending" && ok && !pending) {
				pending = true;
				process.once("SIGINT", interrupted("SIGINT", 130));
				process.once("SIGTERM", interrupted("SIGTERM", 143));
				process.once("SIGHUP", interrupted("SIGHUP", 129));
			} else if (state !== "pending") pending = false;
			return { ...plan, state, description: text, posted: ok };
		},
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().then(
		(code) => process.exit(code),
		(error) => {
			console.error(`run-on-node: ${error.message}`);
			process.exit(2);
		},
	);
}
