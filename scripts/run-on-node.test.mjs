import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	AUTO_PARTS_MIN_WORK,
	baseCopyCompare,
	buildClearCaretakerCloseScript,
	buildClearSleepMarkerScript,
	buildCloseForSleepScript,
	buildWakeQueryScript,
	buildWakeStartScript,
	CARETAKER_CLOSE_REASON,
	CHANGED_CORES,
	CLOSED,
	CPU_SLOTS,
	candidateMachines,
	copyOptions,
	customTarget,
	DROPPED,
	describeProbes,
	diskTidyLine,
	dockerLabelScript,
	effectiveParts,
	EXTRA_MEMORY_MIB,
	EXTRA_PAUSE_SECONDS,
	EXTRA_PRESSURE,
	EXTRA_SLOTS,
	FREE_CORES,
	FRONT,
	firstTaking,
	freeGrowScript,
	GROW_MEMORY_MIB,
	growScript,
	HISTORY,
	HISTORY_DAYS,
	HISTORY_SCHEMA,
	historyScript,
	includeRules,
	isCaretakerSleeping,
	joinRecords,
	KEPT_SLOTS,
	LANE_FOLDERS,
	LANE_IDLE_DAYS,
	LOW_DISK_MIB,
	laneTidyLine,
	limitEndScript,
	MACHINES,
	OOM_KILLED,
	oomScript,
	parseArgs,
	parseSeed,
	parseStatus,
	parseWakeQueryOutput,
	pickSlot,
	probeAll,
	probeScript,
	pruneScript,
	QUEUED,
	QUICK_LIMIT_SECONDS,
	QUICK_MEMORY_MIB,
	QUICK_SLOTS,
	QUICK_WAIT_SECONDS,
	quickMemoryLine,
	RUNNERS,
	rankMachines,
	resolveGatewaySettings,
	roomyScript,
	runCommandLine,
	runOrder,
	runResult,
	runScript,
	SET_UP,
	shouldWakeStoppedMachines,
	SLOT,
	SPREAD_MS,
	secretLooking,
	vmNameForMachine,
	seedScript,
	shellQuote,
	slotsTaken,
	suiteCommand,
	TMP_IDLE_HOURS,
	tmpTidyLine,
	treeDigest,
	WIDE_SLOTS,
	wholeBlocks,
	workingTreeFiles,
	writeWhole,
} from "./run-on-node.mjs";
import { planScript, SIDE_BY_SIDE, USING } from "./run-on-node-plan.mjs";
import { statusDescription, statusState } from "./run-on-node-status.mjs";

test("suites map to their commands", () => {
	assert.deepEqual(suiteCommand("test"), ["npm", "test"]);
	assert.deepEqual(suiteCommand("hosted-db"), ["npm", "run", "test:hosted-db"]);
	assert.deepEqual(suiteCommand("npm:test:scripts"), ["npm", "run", "test:scripts"]);
	assert.deepEqual(suiteCommand("scripts/test-office-preparation-linux.mjs"), [
		"node",
		"scripts/test-office-preparation-linux.mjs",
	]);
	for (const bad of ["../x.mjs", "scripts/a/b.mjs", "scripts/x.sh", "npm:a;b", "rm -rf"])
		assert.throws(() => suiteCommand(bad), /Unknown suite/);
});

test("options, install default and extra arguments", () => {
	const hosted = parseArgs(["hosted-db"]);
	assert.equal(hosted.install, false);
	assert.deepEqual(hosted.command, ["npm", "run", "test:hosted-db"]);
	const linux = parseArgs(["--env", "QORPERA_OFFICE_TEST_IMAGE=node:24", "--sudo", "scripts/x-linux.mjs", "--", "--fast"]);
	assert.equal(linux.install, true);
	assert.equal(linux.sudo, true);
	assert.deepEqual(linux.env, [["QORPERA_OFFICE_TEST_IMAGE", "node:24"]]);
	assert.deepEqual(linux.command, ["node", "scripts/x-linux.mjs", "--fast"]);
	assert.deepEqual(parseArgs(["--no-install", "--", "docker", "run", "--rm", "hello-world"]).command, [
		"docker",
		"run",
		"--rm",
		"hello-world",
	]);
	assert.equal(parseArgs(["--install", "hosted-db"]).install, true);
	assert.equal(parseArgs(["--allow-secrets", "hosted-db"]).allowSecrets, true);
	const whole = parseArgs(["test"]);
	assert.deepEqual([whole.install, whole.build], [true, true]);
	assert.deepEqual([linux.build, hosted.build], [false, false]);
	assert.equal(parseArgs(["--build", "hosted-db"]).install, true);
	assert.equal(parseArgs(["--no-build", "test"]).build, false);
	assert.throws(() => parseArgs(["--no-install", "--build", "test"]), /--build needs --install/);
	assert.deepEqual([parseArgs(["--no-install", "test"]).install, parseArgs(["--no-install", "test"]).build], [false, false]);
	assert.throws(() => parseArgs(["--base", "--octopus", "changed"]), /Invalid --base/);
	assert.equal(parseArgs(["--base", "origin/release/runtime-v150", "changed"]).base, "origin/release/runtime-v150");
	assert.equal(parseArgs(["--tree", "pr-loop", "changed"]).tree, "pr-loop");
	assert.equal(parseArgs(["changed"]).tree, null);
	for (const bad of ["../x", "a/b", ".hidden", "", "pr-loop.lock"]) assert.throws(() => parseArgs(["--tree", bad, "changed"]), /Invalid --tree/);
	assert.throws(() => parseArgs(["hosted-db", "extra"]), /after --/);
	assert.throws(() => parseArgs(["--env", "1BAD=x", "hosted-db"]), /Invalid --env/);
	assert.throws(() => parseArgs(["--bogus", "hosted-db"]), /Unknown option/);
	assert.throws(() => parseArgs(["--"]), /Usage/);
	assert.throws(() => parseArgs([]), /Usage/);
});

test("npm suites pass their arguments to the script, not to npm", () => {
	assert.deepEqual(parseArgs(["npm:test:scripts", "--", "--test-name-pattern=foo"]).command, [
		"npm",
		"run",
		"test:scripts",
		"--",
		"--test-name-pattern=foo",
	]);
	assert.deepEqual(parseArgs(["hosted-db", "--", "--x"]).command, ["npm", "run", "test:hosted-db", "--", "--x"]);
	assert.deepEqual(parseArgs(["npm:test:scripts"]).command, ["npm", "run", "test:scripts"]);
});

test("each run takes a free runner user and installs and runs as that user", () => {
	assert.equal(RUNNERS.length, 16);
	assert.deepEqual([RUNNERS[0], RUNNERS[15]], ["ci01", "ci16"]);
	const script = runScript({
		run: "R",
		runDir: "/home/tester/runs/R",
		treeDir: "/home/tester/trees/T",
		files: 3,
		copySeconds: 1.25,
		install: true,
		build: true,
		runCommand: "npm test -- --x 'a b'",
	});
	assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
	// The slot lock stays on fd 8 of the session, so it is held until the run ends.
	assert.match(script, /exec 8>"\/run\/lock\/qorpera-test-machine-\$candidate\.lock"/);
	assert.match(script, /flock -n 8; then runner=\$candidate/);
	assert.match(script, /for candidate in ci01 ci02 .* ci16; do/);
	assert.match(script, /sudo -n chown -R "\$runner:\$runner" \/home\/tester\/runs\/R \|\| \{ note_history 93; exit 93; \}/);
	assert.match(script, /sudo -n -u "\$runner" -H bash -c '/);
	const inner = script.slice(script.indexOf("bash -c '"));
	assert.ok(inner.indexOf("npm ci") < inner.indexOf("build:web-sdk") && inner.indexOf("build:web-sdk") < inner.indexOf("npm test"));
	assert.doesNotMatch(runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" }), /npm ci|build:web-sdk/);
});

test("the CPU lane has five slots, four without --front, taken in arrival order, with two vitest workers each", () => {
	assert.equal(CPU_SLOTS, 5);
	assert.equal(KEPT_SLOTS, 1);
	const script = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" });
	// The queue ticket sorts by arrival and stays locked by its waiting run (fd 7); only the first ticket
	// may take a slot; a ticket nobody holds belongs to a dead run and is dropped, whatever its pid became.
	assert.match(script, /ticket=\/run\/lock\/qorpera-test-machine-queue\/\$\(date \+%s%N\)-\$\$; exec 7>"\$ticket"; flock 7;/);
	assert.match(script, /if \[ "\$position" = 1 \]; then/);
	assert.match(script, /flock -n "\$t" true 2>\/dev\/null && rm -f "\$t"/);
	assert.doesNotMatch(script, /kill -0/);
	// A lock file that cannot be opened skips that candidate instead of reusing the previous descriptor. A slot's file
	// is opened for reading first: the kept slot's is root's and read-only.
	assert.match(
		script,
		/lock="\/run\/lock\/qorpera-test-machine-slot\$candidate\.lock"; \{ exec 9<"\$lock" \|\| exec 9>"\$lock"; \} 2>\/dev\/null \|\| continue/,
	);
	assert.match(script, /\{ exec 8>"\/run\/lock\/qorpera-test-machine-\$candidate\.lock"; \} 2>\/dev\/null \|\| continue/);
	// A killed run's leftovers under the runner user are ended once its lock is held.
	assert.match(script, /sudo -n pkill -KILL -u "\$runner"/);
	// Without --front, slots 1-4: the fifth is kept for --front runs.
	assert.match(script, /for candidate in \$\(seq 1 4\); do/);
	assert.match(script, /waiting for a slot in the CPU lane \(4 runs at a time, 1 more slot kept for --front runs\), queue position \$position/);
	assert.match(script, /in slot \$slot of 7 in the CPU lane \(/);
	// The slot is taken before the runner user, and both stay locked for the session (fds 9 and 8).
	assert.ok(script.indexOf("qorpera-test-machine-slot") < script.indexOf("qorpera-test-machine-$candidate"));
	// vCPUs / 5 workers per run (2 on 10 or 12 vCPUs), at least 1.
	assert.match(script, /export VITEST_MAX_WORKERS=\$\(\( \$\(nproc\) \/ 5 > 0 \? \$\(nproc\) \/ 5 : 1 \)\)/);
	for (const [cpus, workers] of [[6, 1], [10, 2], [12, 2], [2, 1]])
		assert.equal(spawnSync("bash", ["-c", `echo $(( ${cpus} / 5 > 0 ? ${cpus} / 5 : 1 ))`], { encoding: "utf8" }).stdout.trim(), String(workers));
	assert.match(parseArgs(["--sudo", "--", "npm", "test"]).command.join(" "), /npm test/);
});

test("a hosted-db run narrowed with --only takes the quick lane", () => {
	assert.equal(QUICK_SLOTS, 2);
	assert.equal(parseArgs(["hosted-db", "--", "--only", "001"]).quick, true);
	assert.equal(parseArgs(["hosted-db", "--", "--only=001"]).quick, true);
	assert.equal(parseArgs(["--machine", "node01", "hosted-db", "--", "--scripts", "--only", "001,002"]).quick, true);
	assert.equal(parseArgs(["hosted-db"]).quick, false);
	assert.equal(parseArgs(["hosted-db", "--", "--scripts"]).quick, false);
	assert.equal(parseArgs(["changed"]).quick, false);
	assert.equal(parseArgs(["test"]).quick, false);
	assert.equal(parseArgs(["npm:test:scripts", "--", "--only", "001"]).quick, false);
	assert.equal(parseArgs(["--", "npm", "run", "test:hosted-db", "--", "--only", "001"]).quick, false);
});

test("--quick takes the quick lane with a time limit, for one short command", () => {
	const options = parseArgs(["--quick", "--", "node", "--test", "scripts/x.test.mjs"]);
	assert.deepEqual([options.quick, options.limit, options.plain], [true, QUICK_LIMIT_SECONDS, false]);
	assert.equal(parseArgs(["--quick", "scripts/x.mjs"]).quick, true);
	// A suite named with --quick does not speak for the suite on the commit: it may have been stopped at the limit.
	assert.equal(parseArgs(["--quick", "scripts/x.mjs"]).plain, false);
	// It passes the CPU lane's queue, so it is for one short command, not a whole suite.
	for (const suite of ["hosted-db", "test", "npm:test:scripts"]) assert.throws(() => parseArgs(["--quick", suite]), /--quick is for one short command, after -- or scripts/);
	assert.throws(() => parseArgs(["--quick", "hosted-db", "--", "--scripts"]), /--quick is for one short command/);
	assert.equal(parseArgs(["--quick", "hosted-db", "--", "--only", "001"]).limit, QUICK_LIMIT_SECONDS);
	assert.equal(parseArgs(["hosted-db", "--", "--only", "001"]).limit, null);
	assert.equal(parseArgs(["--", "true"]).limit, null);
	assert.throws(() => parseArgs(["--quick", "changed"]), /--quick is for one short command, not for changed/);
	assert.throws(() => parseArgs(["--quick", "--front", "--", "true"]), /--front is for the CPU lane; a --quick run has the quick lane/);
	assert.equal(runCommandLine({ command: ["true"], limit: 180 }), "timeout --kill-after=10 180 true");
	assert.equal(runCommandLine({ command: ["true"] }), "true");
	// A real stop, with the run's own line: exit 124 at the limit, and the suite's own exit otherwise.
	const inner = (limit, command) => {
		const script = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: runCommandLine({ command, limit }), quick: true, limit });
		// What the session runs as the runner user, from the command on (its status file is not there: that line only complains).
		const from = script.indexOf("start=$(date +%s%N);");
		const body = script.slice(from, script.lastIndexOf("exit $code") + "exit $code".length).replaceAll(`'\\''`, "'");
		return spawnSync("bash", ["-c", body], { encoding: "utf8" });
	};
	const stopped = inner(1, ["sleep", "30"]);
	assert.equal(stopped.status, 124);
	assert.match(stopped.stdout, /stopped at the quick lane's limit of 1 s: run it without --quick/);
	const failed = inner(30, ["bash", "-c", "exit 3"]);
	assert.equal(failed.status, 3);
	assert.doesNotMatch(failed.stdout, /quick lane's limit/);
	// A command's own inner timeout, well before the limit, is its own.
	const own = inner(30, ["bash", "-c", "exit 124"]);
	assert.equal(own.status, 124);
	assert.doesNotMatch(own.stdout, /quick lane's limit/);
});

test("a --quick run's containers carry its name, and a run the limit stopped has them removed", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const real = join(temporary, "real");
		const calls = join(temporary, "calls");
		mkdirSync(real);
		// A stand-in for docker: it logs its arguments, and answers ps with one container.
		writeFileSync(join(real, "docker"), `#!/bin/sh\necho "$*" >>${calls}\n[ "$1" = ps ] && echo c0ffee\nexit 0\n`, { mode: 0o755 });
		const bash = (script) => {
			const result = spawnSync("bash", ["-c", script], { cwd: temporary, encoding: "utf8", env: { PATH: `${real}:${process.env.PATH}` } });
			assert.equal(result.status, 0, result.stderr);
			return result.stdout;
		};
		const logged = () => readFileSync(calls, "utf8").trim().split("\n");
		bash(`${dockerLabelScript("RUN-1")}\ndocker run -d --name a img sleep 1\ndocker create b\ndocker container run c\ndocker container create d\ndocker ps -q\ndocker exec a true\ndocker\ndocker container ls`);
		assert.deepEqual(logged(), [
			"run --label qorpera-run=RUN-1 -d --name a img sleep 1",
			"create --label qorpera-run=RUN-1 b",
			"container run --label qorpera-run=RUN-1 c",
			"container create --label qorpera-run=RUN-1 d",
			"ps -q",
			"exec a true",
			"",
			"container ls",
		]);
		// Another step that puts its own directory first on the PATH still reaches docker through the label.
		rmSync(calls);
		bash(`${dockerLabelScript("RUN-1")}\nmkdir -p other\nPATH="$PWD/other:$PATH" docker run e`);
		assert.deepEqual(logged(), ["run --label qorpera-run=RUN-1 --label qorpera-run=RUN-1 e"]);
		// Only a run that lasted the limit and ended in timeout's exit codes.
		const end = (seconds, code) => {
			rmSync(calls, { force: true });
			writeFileSync(calls, "");
			return bash(`start=0; end=${seconds}000000000; code=${code}\n${limitEndScript("RUN-1", 180)}`);
		};
		for (const code of [124, 137]) {
			assert.match(end(180, code), /stopped at the quick lane's limit of 180 s/);
			assert.deepEqual(logged(), ["ps -aq --filter label=qorpera-run=RUN-1", "rm -f -v c0ffee"]);
		}
		for (const [seconds, code] of [[179, 124], [180, 1], [180, 0]]) {
			assert.equal(end(seconds, code), "");
			assert.deepEqual(logged(), [""]);
		}
		// A run killed before it could clean up is pruned with the other old containers.
		assert.match(pruneScript(), /docker ps -aq --filter label=qorpera-run 2>\/dev\/null\); do c=/);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("a run that failed while the kernel killed for lack of memory is the machine's failure, not the change's", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const vmstat = join(temporary, "vmstat");
		const status = join(temporary, "status");
		const run = (kills) => {
			writeFileSync(vmstat, "oom_kill_other 9\noom_kill 5\n");
			writeFileSync(status, "");
			const result = spawnSync("bash", ["-c", `${oomScript(status, vmstat)}\nprintf 'oom_kill ${5 + kills}\\n' >${vmstat}\nnote_oom`], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			return { out: result.stdout, status: parseStatus(readFileSync(status, "utf8")) };
		};
		assert.deepEqual(run(0), { out: "", status: {} });
		const killed = run(2);
		assert.equal(killed.status.oom_kills, "2");
		assert.match(killed.out, /the kernel killed 2 processes on this machine for lack of memory during this run/);
		// What it cannot read is no finding.
		const unread = spawnSync("bash", ["-c", `${oomScript(status, join(temporary, "none"))}\nnote_oom`], { encoding: "utf8" });
		assert.equal(unread.status, 0);

		const installed = { installed: "1", runner: "ci01" };
		assert.equal(runResult(installed, 0), "passed");
		assert.equal(runResult(installed, 1), "failed");
		assert.equal(runResult({ installed: "0", runner: "ci01" }, 90), "install-failed");
		assert.equal(runResult({ runner: "ci01" }, 91), "setup-failed");
		assert.equal(runResult({}, 0), "unknown");
		assert.equal(runResult({ ...installed, oom_kills: "1" }, 137), OOM_KILLED);
		assert.equal(runResult({ installed: "0", runner: "ci01", oom_kills: "1" }, 90), OOM_KILLED);
		// A pass stands: the killed process was another run's.
		assert.equal(runResult({ ...installed, oom_kills: "1" }, 0), "passed");
		// It posts as the harness's, and pr-loop bisects only "failed".
		assert.equal(statusState(OOM_KILLED), "error");
		assert.match(statusDescription({ result: OOM_KILLED, machine: "node01", elapsedSeconds: 60, runner: "ci01" }), /^oom-killed on node 1 in 1m00s \(ci01\): the harness, not the suite$/);
		// In a run in parts it goes ahead of a part's own failure.
		const part = (result) => ({ machine: "node01", run: "R", runner: "ci01", result, exitCode: 1, failedSteps: [] });
		assert.equal(joinRecords([part("failed"), part(OOM_KILLED)], { order: [] }).result, OOM_KILLED);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("the first in the quick lane's queue takes no slot while the machine is short of memory", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const meminfo = join(temporary, "meminfo");
		const position = (mib) => {
			if (mib === null) rmSync(meminfo, { force: true });
			else writeFileSync(meminfo, `MemTotal: 16293124 kB\nMemAvailable: ${mib * 1024} kB\n`);
			return spawnSync("bash", ["-c", `position=1\n${quickMemoryLine(meminfo)}\necho "$position"`], { encoding: "utf8" }).stdout.trim();
		};
		assert.equal(position(QUICK_MEMORY_MIB), "1");
		assert.equal(position(QUICK_MEMORY_MIB - 1), `1, under ${QUICK_MEMORY_MIB} MiB available`);
		assert.equal(position(null), `1, under ${QUICK_MEMORY_MIB} MiB available`);
		const base = { run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
		const quick = runScript({ ...base, quick: true });
		assert.ok(quick.includes(quickMemoryLine()));
		assert.ok(quick.indexOf(quickMemoryLine()) < quick.indexOf('if [ "$position" = 1 ]; then'));
		assert.ok(!runScript(base).includes(quickMemoryLine()));
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("a rebuilt test machine must hold the pinned Codex", () => {
	const setup = readFileSync(new URL("../deploy/test-machine/guest-setup.sh", import.meta.url), "utf8");
	// WHY: The guest manifest stays on the previous release until the release branch checks it against this artifact.
	const pin = JSON.parse(readFileSync(new URL("../deploy/first-node/native-codex/linux-x64-artifact.json", import.meta.url), "utf8"));
	assert.equal(setup.match(/^CODEX_SHA256=([a-f0-9]{64})$/m)?.[1], pin.artifact.sha256);
	// The check stops the script before it writes the versions file, without which the machine counts as not set up.
	assert.ok(setup.indexOf('echo "${CODEX_SHA256}  /opt/qorpera-codex-fence/codex" | sha256sum -c -') > 0);
	assert.ok(setup.indexOf("sha256sum -c - || {") < setup.indexOf("| tee /etc/qorpera-test-machine-versions"));
	assert.match(setup, /^set -euo pipefail$/m);
});

test("a quick run queues for the quick slots only, a normal run for the CPU slots only, with the same logic", () => {
	const base = { run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	const quick = runScript({ ...base, quick: true });
	const cpu = runScript({ ...base, quick: false });
	assert.equal(spawnSync("bash", ["-n", "-c", quick]).status, 0);
	assert.match(quick, /ticket=\/run\/lock\/qorpera-test-machine-quick-queue\/\$\(date \+%s%N\)-\$\$; exec 7>"\$ticket"; flock 7;/);
	assert.match(quick, /for t in \/run\/lock\/qorpera-test-machine-quick-queue\/\*; do/);
	assert.match(quick, /position=\$\(ls \/run\/lock\/qorpera-test-machine-quick-queue \| sort/);
	assert.match(
		quick,
		/lock="\/run\/lock\/qorpera-test-machine-quick-slot\$candidate\.lock"; \{ exec 9<"\$lock" \|\| exec 9>"\$lock"; \} 2>\/dev\/null \|\| continue/,
	);
	assert.match(quick, /for candidate in \$\(seq 1 2\); do/);
	assert.match(quick, /waiting for a slot in the quick lane \(2 runs at a time\), queue position \$position/);
	assert.match(quick, /in slot \$slot of 2 in the quick lane \(/);
	assert.doesNotMatch(quick, /qorpera-test-machine-(queue|slot)|CPU lane/);
	assert.match(cpu, /ticket=\/run\/lock\/qorpera-test-machine-queue\//);
	assert.match(cpu, /lock="\/run\/lock\/qorpera-test-machine-slot\$candidate\.lock"/);
	assert.doesNotMatch(cpu, /quick/);
	// Only the lane's names and slot counts differ; the runner user and everything after the slot are shared.
	const neutral = (script, lane, slots) =>
		script
			// The extra slots are the CPU lane's only.
			.replace(`${roomyScript()}\n`, "")
			// The memory floor and the shorter wait are the quick lane's only.
			.replace(`${quickMemoryLine()}\n`, "")
			.replace(/-ge (1200|7200) \] && \{ echo "== run-on-node: no [^"]*"; note_history 94; exit 94; \}/, "WAIT")
			.replace(/"lane":"(quick|cpu)"/, "LANE")
			.replace(/\t\tif \[ -z "\$slot" \] && roomy; then\n[\s\S]*?\n\t\tfi\n/, "")
			.replaceAll(`qorpera-test-machine-${lane}queue`, "QUEUE")
			.replaceAll(`qorpera-test-machine-${lane}slot`, "SLOT")
			.replaceAll(`seq 1 ${slots}`, "seq 1 N")
			.replace(/in the (quick|CPU) lane \([^)]*\)/, "LANE")
			.replace(/of \d+ in the (quick|CPU) lane/, "LANE");
	assert.equal(neutral(quick, "quick-", QUICK_SLOTS), neutral(cpu, "", CPU_SLOTS - KEPT_SLOTS));
	for (const script of [quick, cpu]) {
		assert.match(script, /flock -n "\$t" true 2>\/dev\/null && rm -f "\$t"/);
		assert.match(script, /if \[ "\$position" = 1 \]; then/);
	}
	assert.match(cpu, /-ge 7200 \] && \{ echo "== run-on-node: no slot free for two hours"; note_history 94; exit 94; \}/);
	// A quick run gives up sooner: it is short, so a long wait means no room.
	assert.equal(QUICK_WAIT_SECONDS, 1200);
	assert.match(quick, /-ge 1200 \] && \{ echo "== run-on-node: no quick slot with room for 20 minutes"; note_history 94; exit 94; \}/);
});

test("past the CPU lane's slots, the first run in the queue takes an extra one only while the machine has room", () => {
	const base = { run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	const cpu = runScript(base);
	assert.equal(spawnSync("bash", ["-n", "-c", cpu]).status, 0);
	// After the lane's own slots, for the run the queue has come to, and only slots 6 and 7.
	const first = cpu.indexOf('if [ "$position" = 1 ]; then');
	const own = cpu.indexOf(`for candidate in $(seq 1 ${CPU_SLOTS - KEPT_SLOTS}); do`);
	const extra = cpu.indexOf('if [ -z "$slot" ] && roomy; then');
	const after = cpu.indexOf('if [ -z "$slot" ]; then', first);
	assert.ok(first < own && own < extra && extra < after);
	assert.equal(EXTRA_SLOTS, 2);
	assert.match(cpu, /for candidate in \$\(seq 6 7\); do\n\t+lock="\/run\/lock\/qorpera-test-machine-slot\$candidate\.lock"/);
	assert.match(cpu, /slot=\$candidate; touch \/run\/lock\/qorpera-test-machine-extra-started; break;/);
	assert.doesNotMatch(runScript({ ...base, quick: true }), /roomy|extra-started/);
	// A --front run may take one too, after every slot of its own.
	assert.match(runScript({ ...base, front: true }), /if \[ -z "\$slot" \] && roomy; then/);

	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const meminfo = join(temporary, "meminfo");
		const pressure = join(temporary, "pressure");
		const started = join(temporary, "started");
		const roomy = () => spawnSync("bash", ["-c", `${roomyScript({ meminfo, pressure, started })}\nroomy`]).status === 0;
		const write = (mib, some) => {
			writeFileSync(meminfo, `MemTotal:       16293124 kB\nMemAvailable:   ${mib * 1024} kB\n`);
			writeFileSync(pressure, `some avg10=99.00 avg60=${some}.50 avg300=31.51 total=28129063948\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
		};
		write(EXTRA_MEMORY_MIB, EXTRA_PRESSURE - 1);
		assert.equal(roomy(), true);
		write(EXTRA_MEMORY_MIB - 1, EXTRA_PRESSURE - 1);
		assert.equal(roomy(), false, "too little memory");
		write(EXTRA_MEMORY_MIB, EXTRA_PRESSURE);
		assert.equal(roomy(), false, "too much pressure");
		write(EXTRA_MEMORY_MIB, EXTRA_PRESSURE - 1);
		writeFileSync(started, "");
		assert.equal(roomy(), false, "one started just now");
		const long = new Date(Date.now() - (EXTRA_PAUSE_SECONDS + 5) * 1000);
		utimesSync(started, long, long);
		assert.equal(roomy(), true);
		// What it cannot read means no room.
		rmSync(pressure);
		assert.equal(roomy(), false, "no pressure file");
		write(EXTRA_MEMORY_MIB, EXTRA_PRESSURE - 1);
		rmSync(meminfo);
		assert.equal(roomy(), false, "no meminfo");
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("--cores runs changed's steps side by side and is only for changed", () => {
	// Side by side within three slots' cores, which a run without --front takes only while they are free (freeGrowScript),
	// unless the run says otherwise; --cores 2 keeps to one slot.
	assert.equal(parseArgs(["changed"]).cores, FREE_CORES);
	assert.equal(FREE_CORES, 6);
	assert.equal(parseArgs(["--cores", "2", "changed"]).cores, 2);
	// A --front run without --cores keeps to what one slot gives, as before.
	assert.equal(parseArgs(["--front", "changed"]).cores, CHANGED_CORES);
	assert.equal(CHANGED_CORES, 2);
	// pr-loop's batch runs (tools/pr-loop/loop.mjs runOnNodeArgs) parse as before.
	const batch = parseArgs(["--no-status", "--record", "r.json", "--tree", "pr-loop", "--front", "--cores", "6", "--parts", "2", "--fail-fast", "--base", "origin/master", "changed"]);
	assert.deepEqual([batch.front, batch.cores, batch.parts, batch.failFast, batch.tree], [true, 6, 2, true, "pr-loop"]);
	assert.equal(parseArgs(["--cores", "1", "changed"]).cores, 1);
	assert.equal(parseArgs(["hosted-db"]).cores, null);
	const options = parseArgs(["--front", "--cores", "6", "changed"]);
	assert.deepEqual([options.cores, options.front, options.plain], [6, true, true]);
	for (const value of ["0", "x", "1.5", "100", "-2"]) assert.throws(() => parseArgs(["--cores", value, "changed"]), /Invalid --cores/, value);
	assert.throws(() => parseArgs(["--cores"]), /--cores needs a value/);
	assert.throws(() => parseArgs(["--cores", "4", "test"]), /--cores is for changed/);
	assert.throws(() => parseArgs(["--cores", "4", "--", "true"]), /--cores is for changed/);
});

test("--parts splits changed over the machines, at most one part each, and is only for changed", () => {
	assert.equal(parseArgs(["changed"]).parts, null);
	const options = parseArgs(["--front", "--cores", "6", "--parts", "2", "changed"]);
	assert.deepEqual([options.parts, options.cores, options.front, options.plain], [2, 6, true, true]);
	assert.equal(parseArgs(["--parts", "1", "changed"]).parts, 1);
	for (const value of ["0", "x", "1.5", String(MACHINES.length + 1), "-2", "10"])
		assert.throws(() => parseArgs(["--parts", value, "changed"]), /Invalid --parts/, value);
	assert.throws(() => parseArgs(["--parts"]), /--parts needs a value/);
	assert.throws(() => parseArgs(["--parts", "2", "test"]), /--parts is for changed/);
	assert.throws(() => parseArgs(["--parts", "2", "--", "true"]), /--parts is for changed/);
});

test("--fail-fast is only for changed, and a fail-fast run still speaks for the suite", () => {
	assert.equal(parseArgs(["changed"]).failFast, false);
	const options = parseArgs(["--front", "--cores", "6", "--parts", "2", "--fail-fast", "changed"]);
	assert.deepEqual([options.failFast, options.parts, options.plain], [true, 2, true]);
	assert.throws(() => parseArgs(["--fail-fast", "test"]), /--fail-fast is for changed/);
	assert.throws(() => parseArgs(["--fail-fast", "--", "true"]), /--fail-fast is for changed/);
});

test("a run in parts passes only when every part passed; a part that ran no steps never lets another's result stand for it", () => {
	const order = ["lint", "hosted-db", "runtime", "scripts", "runner-orchestrator"];
	const part = (k, result, extra = {}) => ({
		machine: k === 1 ? "node02" : "node01",
		run: `20261016T030000-1-ab-p${k}`,
		runner: `ci0${k}`,
		exitCode: result === "passed" ? 0 : 1,
		result,
		...extra,
	});
	const common = { order, source: { head: "abc" }, lane: "cpu", changed: { steps: order }, elapsedSeconds: 301 };
	const passed = joinRecords([part(1, "passed"), part(2, "passed")], common);
	assert.deepEqual(
		{ ...passed, parts: passed.parts.map((one) => one.run) },
		{
			schema: "qorpera.run-on-node/v1",
			machine: "node02+node01",
			run: "20261016T030000-1-ab-p1+20261016T030000-1-ab-p2",
			runner: "ci01+ci02",
			source: { head: "abc" },
			lane: "cpu",
			changed: { steps: order },
			elapsedSeconds: 301,
			exitCode: 0,
			result: "passed",
			parts: ["20261016T030000-1-ab-p1", "20261016T030000-1-ab-p2"],
		},
	);
	// One part's machine died or its session was cut (ssh 255, no status read back): the run fails as the harness's,
	// whether the other part passed or failed a step, and names no failed step.
	const died = part(2, "setup-failed", { exitCode: 255, runner: null });
	const diedBeside = (other) => {
		const run = joinRecords([other, died], common);
		return [run.result, run.exitCode, run.failedSteps, run.runner];
	};
	assert.deepEqual(diedBeside(part(1, "passed")), ["setup-failed", 255, undefined, "ci01+none"]);
	const failedBeside = diedBeside(part(1, "failed", { failedSteps: ["hosted-db"] }));
	assert.deepEqual(failedBeside, ["setup-failed", 255, undefined, "ci01+none"]);
	assert.deepEqual(joinRecords([part(1, "install-failed", { exitCode: 90 }), part(2, "passed")], common).result, "install-failed");
	// The part that went worst gives the run its result and exit code, in either order of the parts: the harness's own
	// failure (a queue that timed out; no result read back) before npm ci or the build, and that before a failed step.
	const bothOrders = (a, b) => {
		const runs = [joinRecords([a, b], common), joinRecords([b, a], common)];
		return runs.map((run) => [run.result, run.exitCode, run.failedSteps]);
	};
	const install = part(1, "install-failed", { exitCode: 90 });
	const timedOut = part(2, "setup-failed", { exitCode: 94, runner: null });
	const noResult = part(2, "unknown", { exitCode: 0, runner: null });
	const failedStep = part(2, "failed", { failedSteps: ["hosted-db"] });
	const twice = (result, exitCode) => [
		[result, exitCode, undefined],
		[result, exitCode, undefined],
	];
	assert.deepEqual(bothOrders(install, timedOut), twice("setup-failed", 94));
	assert.deepEqual(bothOrders(install, died), twice("setup-failed", 255));
	assert.deepEqual(bothOrders(failedStep, died), twice("setup-failed", 255));
	assert.deepEqual(bothOrders(noResult, timedOut), twice("setup-failed", 94));
	assert.deepEqual(bothOrders(install, noResult), twice("unknown", 1));
	assert.deepEqual(bothOrders(install, failedStep), twice("install-failed", 90));
	// A part with no result (exit 0, no runner) is no pass, and the run exits non-zero.
	const unknown = joinRecords([part(1, "passed"), part(2, "unknown", { exitCode: 0, runner: null })], common);
	assert.deepEqual([unknown.result, unknown.exitCode], ["unknown", 1]);
	// One part failed a step: that step. Both did: every failed step, in plan order.
	const one = joinRecords([part(1, "passed"), part(2, "failed", { failedSteps: ["hosted-db"] })], common);
	assert.deepEqual([one.result, one.exitCode, one.failedSteps], ["failed", 1, ["hosted-db"]]);
	const both = joinRecords([part(1, "failed", { failedSteps: ["runner-orchestrator"] }), part(2, "failed", { failedSteps: ["scripts", "lint"] })], common);
	assert.deepEqual([both.result, both.failedSteps], ["failed", ["lint", "scripts", "runner-orchestrator"]]);
	// A failed part that names no step was cut off mid-way: the run names none either, as a single run cut off does, so
	// no list of known reds can pass it.
	const cut = joinRecords([part(1, "failed", { failedSteps: ["hosted-db"] }), part(2, "failed", { exitCode: 255 })], common);
	assert.deepEqual([cut.result, cut.exitCode, cut.failedSteps], ["failed", 1, undefined]);
	// --fail-fast: a part the other's failure stopped names the steps it stopped; both lists in plan order.
	const stopped = joinRecords(
		[part(1, "failed", { stoppedSteps: ["runner-orchestrator"] }), part(2, "failed", { failedSteps: ["hosted-db"], stoppedSteps: ["scripts", "runtime"] })],
		{ ...common, failFast: true },
	);
	assert.deepEqual(
		[stopped.result, stopped.exitCode, stopped.failedSteps, stopped.stoppedSteps, stopped.failFast],
		["failed", 1, ["hosted-db"], ["runtime", "scripts", "runner-orchestrator"], true],
	);
	assert.equal(joinRecords([part(1, "failed", { stoppedSteps: ["runtime"] }), part(2, "failed", { exitCode: 255 })], common).stoppedSteps, undefined);
	assert.equal(one.stoppedSteps, undefined);
	// Each part's own record is kept; with no runner in any part, none.
	assert.deepEqual(one.parts.map((record) => record.result), ["passed", "failed"]);
	assert.equal(joinRecords([part(1, "setup-failed", { runner: null }), part(2, "setup-failed", { runner: null })], common).runner, null);
});

test("a run in parts prints each part's output a whole step at a time, so steps of two parts never interleave", () => {
	const writes = [];
	const out = wholeBlocks((text) => writes.push(text));
	out.push("== run-on-node: in slot 1 of 5\n== changed: li");
	out.push("nt\nchecked 10 files\n");
	assert.deepEqual(writes, ["== run-on-node: in slot 1 of 5\n"]);
	out.push("== changed: lint passed in 2 s\n== changed: runtime\n ✓ one\n");
	assert.deepEqual(writes.splice(0), ["== run-on-node: in slot 1 of 5\n", "== changed: lint\nchecked 10 files\n== changed: lint passed in 2 s\n"]);
	// Another step's end, or a line that only mentions this one's, stays in the block; the end may follow output
	// that had no newline.
	out.push("== changed: lint passed in 1 s\nit said == changed: runtime FAILED after 3 s, twice\nlast words== changed: runtime FAILED after 40 s\nafter");
	assert.deepEqual(writes.splice(0), [
		"== changed: runtime\n ✓ one\n== changed: lint passed in 1 s\nit said == changed: runtime FAILED after 3 s, twice\nlast words== changed: runtime FAILED after 40 s\n",
	]);
	// The plan's own lines are not steps.
	out.push("\n== changed: side by side within 6 cores: at most 1 tasks\n== changed: scripts\n ✓ two\n");
	assert.deepEqual(writes.splice(0), ["after\n", "== changed: side by side within 6 cores: at most 1 tasks\n"]);
	// What is left at the end (a step cut off, a last line without its newline) is handed on.
	out.push("cut");
	out.end();
	assert.deepEqual(writes.splice(0), ["== changed: scripts\n ✓ two\ncut"]);
	out.end();
	assert.deepEqual(writes, []);
});

test("a --cores run takes up to three slots, one such run per machine: a --front one ahead of the queue, any other only free ones", () => {
	assert.equal(WIDE_SLOTS, 3);
	const run = "20261016T001500-1-ab";
	const base = { run, runDir: `/home/tester/runs/${run}`, treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	const wide = runScript({ ...base, front: true, cores: 6 });
	const narrow = runScript({ ...base, cores: 6 });
	for (const script of [wide, narrow]) {
		assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
		// The steps read the run's cores file (planScript): one slot's cores at first, removed when the session ends.
		assert.match(script, /\nexport QORPERA_RUN_CORES_FILE=\/run\/lock\/qorpera-test-machine-cores-20261016T001500-1-ab\n/);
		assert.match(
			script,
			/\nper=\$\(\( \$\(nproc\) \/ 5 > 0 \? \$\(nproc\) \/ 5 : 1 \)\); cores_file=\/run\/lock\/qorpera-test-machine-cores-20261016T001500-1-ab; \(umask 022; echo "\$per" >"\$cores_file"\); trap 'rm -f "\$ticket" "\$cores_file"' EXIT\n/,
		);
		// Before the command, after the slot and the runner user.
		assert.ok(script.indexOf("cores_file=") > script.indexOf("in slot $slot of 7"));
		assert.ok(script.indexOf("cores_file=") < script.indexOf('sudo -n -u "$runner"'));
		assert.doesNotMatch(script, /kill -0/);
	}
	// A front run takes the machine's wide lock, without waiting, and grows ahead of the queue (growScript), as before: none
	// of the free slots' rule is in its session.
	const allStarted = `/home/tester/runs/${run}/.run-on-node-all-started`;
	const sideBySide = `/home/tester/runs/${run}/.run-on-node-side-by-side`;
	const using = `/home/tester/runs/${run}/.run-on-node-using`;
	assert.match(
		wide,
		/\n\tif \{ exec 6>"\/run\/lock\/qorpera-test-machine-wide\.lock"; \} 2>\/dev\/null && flock -n 6; then echo "== run-on-node: side by side in up to \$want slots of \$per cores, taking the others as they free"; exec 4> >\(grow\)\n\telse echo "== run-on-node: another --front run holds this machine's extra slots: side by side in this one slot \(\$per cores\)"; fi\n/,
	);
	assert.ok(wide.includes(growScript({ allStarted })));
	assert.ok(!wide.includes(freeGrowScript({ allStarted, sideBySide, using })));
	assert.doesNotMatch(wide, /free-wide|side-by-side|run-on-node-using|free ones/);
	// Any other takes a lock of its own, without waiting, so it never keeps a --front run from the wide one, and takes free
	// slots only (freeGrowScript).
	assert.match(
		narrow,
		/\n\tif \{ exec 6>"\/run\/lock\/qorpera-test-machine-free-wide\.lock"; \} 2>\/dev\/null && flock -n 6; then echo "== run-on-node: side by side in up to \$want slots of \$per cores: once its steps run side by side, it takes free ones of slots 1-4 while no other run waits here and another stays free, and gives them back while one waits"; exec 4> >\(grow\)\n\telse echo "== run-on-node: another run takes this machine's free slots: side by side in this one slot \(\$per cores\)"; fi\n/,
	);
	assert.ok(narrow.includes(freeGrowScript({ allStarted, sideBySide, using })));
	assert.ok(!narrow.includes(growScript({ allStarted })));
	assert.doesNotMatch(narrow, /qorpera-test-machine-wide\.lock|-more/);
	// It counts and tries slots 1-4 only: never the kept slot 5, nor the extra ones (6, 7).
	const freeGrow = freeGrowScript({ allStarted, sideBySide, using });
	assert.match(freeGrow, /\n\t\t\t\t\tfor candidate in \$\(seq 4 -1 1\); do\n/);
	assert.match(freeGrow, /\n\t\t\t\tfree=0; for candidate in \$\(seq 1 4\); do /);
	assert.equal(freeGrow.match(/for candidate in/g).length, 2);
	// Without --cores nothing of it.
	for (const script of [runScript({ ...base, front: true }), runScript(base)]) assert.doesNotMatch(script, /cores|grow|wide|want=/);
	// The slots it wants, with --front or without: the cores asked over one slot's (vCPUs / 5), rounded up, at most WIDE_SLOTS.
	for (const front of [true, false])
		for (const [asked, cpus, slots] of [[6, 10, 3], [4, 10, 2], [3, 10, 2], [2, 10, 1], [1, 10, 1], [16, 12, 3], [6, 6, 3]]) {
			const lines = runScript({ ...base, front, cores: asked }).split("\n");
			const per = lines.find((line) => line.startsWith("per=")).split(";")[0].replaceAll("$(nproc)", String(cpus));
			const want = lines.find((line) => line.startsWith("want="));
			assert.equal(spawnSync("bash", ["-c", `${per}; ${want}; echo $want`], { encoding: "utf8" }).stdout.trim(), String(slots), `${asked} of ${cpus}`);
		}
	// A killed run's cores file is pruned by the time in its name, like the copy markers.
	assert.match(
		pruneScript(),
		/\nfor f in \/run\/lock\/qorpera-test-machine-cores-\*; do n=\$\{f#\/run\/lock\/qorpera-test-machine-cores-\}; if \[\[ "\$n" =~ \^\[0-9\]\{8\}T\[0-9\]\{6\}- && "\$\{n%%-\*\}" < "\$cutoff" \]\]; then rm -f -- "\$f"; fi; done\n/,
	);
});

test("--sudo hands the command the vitest workers and a --cores run's cores file, which sudo would drop", () => {
	const command = ["bash", "-c", 'echo "$VITEST_MAX_WORKERS ${QORPERA_RUN_CORES_FILE-none} $X"'];
	// A stand-in for sudo's env_reset: the command sees only what its line names.
	const run = (line) =>
		spawnSync("bash", ["-c", `sudo() { [ "$1" = -n ] && shift; env -i "$@"; }; export VITEST_MAX_WORKERS=2 QORPERA_RUN_CORES_FILE=/run/lock/c X=lost; ${line}`], {
			encoding: "utf8",
		}).stdout.trim();
	const sudoCores = { ...parseArgs(["--sudo", "--env", "X=a b", "--cores", "6", "changed"]), command };
	assert.equal(run(runCommandLine(sudoCores)), "2 /run/lock/c a b");
	assert.equal(run(runCommandLine({ ...parseArgs(["--sudo", "--env", "X=a b", "hosted-db"]), command })), "2 none a b");
	assert.equal(run(runCommandLine({ ...parseArgs(["--env", "X=a b", "--cores", "6", "changed"]), command })), "2 /run/lock/c a b");
	assert.equal(runCommandLine({ command: ["npm", "test"] }), "npm test");
});

test("a --front run waits ahead of every other run in the CPU lane, front runs among themselves by arrival", () => {
	assert.equal(parseArgs(["changed"]).front, false);
	assert.equal(parseArgs(["--front", "--tree", "pr-loop", "--no-status", "changed"]).front, true);
	assert.equal(parseArgs(["--front", "hosted-db"]).front, true);
	assert.throws(() => parseArgs(["--front", "hosted-db", "--", "--only", "001"]), /--front is for the CPU lane/);
	const base = { run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	const front = runScript({ ...base, front: true });
	const normal = runScript(base);
	assert.equal(spawnSync("bash", ["-n", "-c", front]).status, 0);
	assert.equal(FRONT, "0-");
	assert.match(front, /ticket=\/run\/lock\/qorpera-test-machine-queue\/0-\$\(date \+%s%N\)-\$\$; exec 7>"\$ticket"; flock 7;/);
	assert.match(front, /in slot \$slot of 7 in the CPU lane from the front of its queue \(/);
	assert.doesNotMatch(normal.replace("kept for --front runs", "").replace('"front":false', ""), /queue\/0-|front/);
	// It tries every slot, the kept one first; any other run only those before it.
	assert.match(front, /for candidate in \$\(seq 5 -1 1\); do/);
	assert.match(front, /waiting for a slot in the CPU lane \(5 runs at a time\), queue position \$position/);
	// Only the ticket's name, the slots it tries and the lines that say so differ: the same slot wait, the same position-1 rule.
	assert.equal(
		front
			.replace("queue/0-$(date", "queue/$(date")
			.replace(" from the front of its queue", "")
			.replace("seq 5 -1 1", "seq 1 4")
			.replace("(5 runs at a time)", "(4 runs at a time, 1 more slot kept for --front runs)")
			// Its run history line says it came from the front.
			.replace('"front":true', '"front":false'),
		normal,
	);
	// The wait's own order (ls | sort, then the ticket's line): front tickets first, in any collation, then the rest.
	const dir = mkdtempSync(join(tmpdir(), "run-on-node-queue-"));
	try {
		for (const name of ["1760650000000000000-900", "0-1760650000000000002-12", "1760640000000000000-31", "0-1760650000000000001-7777"])
			writeFileSync(join(dir, name), "");
		for (const locale of ["C", "C.UTF-8", "en_US.UTF-8"]) {
			const sorted = spawnSync("bash", ["-c", `ls ${shellQuote(dir)} | sort`], { encoding: "utf8", env: { ...process.env, LC_ALL: locale } });
			assert.deepEqual(
				sorted.stdout.trim().split("\n"),
				["0-1760650000000000001-7777", "0-1760650000000000002-12", "1760640000000000000-31", "1760650000000000000-900"],
				locale,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a front run goes to the machine with the fewest runs in its slots and front runs waiting, however long its queue", () => {
	const idle = (name) => ({ name, busy: 0, waiting: 0, quickBusy: 0, quickWaiting: 0, arriving: 0, frontWaiting: 0, closed: false, setUp: true, cpus: 10, load: 0.1 });
	const names = (probes, front) => rankMachines(probes, false, false, front).map((probe) => probe.name);
	// The first batch's probe (15 Oct, 23:18Z): node02 had a free slot behind 12 waiting runs.
	const probes = [{ ...idle("node02"), busy: 4, waiting: 12, quickBusy: 1 }, { ...idle("node01"), busy: 5, waiting: 6 }];
	assert.deepEqual(runOrder(probes, false, false, true), ["node02", "node01"]);
	assert.deepEqual(runOrder(probes, false, false), ["node01", "node02"]);
	// Front runs already waiting count against a machine; copies still arriving queue behind the front run.
	assert.deepEqual(names([{ ...idle("node02"), busy: 4, waiting: 2, frontWaiting: 2 }, { ...idle("node01"), busy: 5, waiting: 9, arriving: 3 }], true), [
		"node01",
		"node02",
	]);
	assert.deepEqual(names([{ ...idle("node02"), busy: 5 }, { ...idle("node01"), busy: 5 }], true), ["node02", "node01"]);
	assert.deepEqual(names([{ ...idle("node02"), busy: 5 }, { ...idle("node01"), closed: true }], true), ["node02"]);
	assert.equal(
		describeProbes([{ ...idle("node02"), busy: 5, waiting: 3, frontWaiting: 1 }]),
		"node02 5/5 slots busy, 3 waiting (1 at the front), quick 0/2",
	);
	// The kept slot counts for front runs only: four busy runs, one of them in the kept slot, leave a run without
	// --front one slot on node02 and none on node01; a front run one on each.
	const kept = [
		{ ...idle("node01"), busy: 4 },
		{ ...idle("node02"), busy: 4, keptBusy: 1 },
	];
	assert.deepEqual(runOrder(kept, false, false), ["node02", "node01"]);
	assert.deepEqual(names(kept, true), ["node01", "node02"]);
	// A machine whose four other slots are busy has none for a run without --front, however free the kept one.
	assert.deepEqual(names([{ ...idle("node02"), busy: 4 }, { ...idle("node01"), busy: 4, keptBusy: 1, waiting: 0 }], false), ["node01", "node02"]);
	assert.equal(describeProbes([kept[1]]), "node02 4/5 slots busy (1 kept for --front runs), 0 waiting, quick 0/2");
});

test("one test machine per node, each with its own address and so its own host key", () => {
	assert.deepEqual(
		MACHINES.map((machine) => machine.name),
		["node02", "node01"],
	);
	for (const field of ["name", "host", "jump"])
		assert.equal(new Set(MACHINES.map((machine) => machine[field])).size, MACHINES.length, field);
	// Every node's bridge is testmach0 10.201.0.0/24 (the guest guard's subnet); .1 is the node itself.
	for (const machine of MACHINES) assert.match(machine.host, /^tester@10\.201\.0\.([2-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-4])$/);
});

test("--machine picks one machine; QORPERA_TEST_MACHINE* replaces the list", () => {
	assert.equal(parseArgs(["--machine", "node01", "hosted-db"]).machine, "node01");
	assert.equal(parseArgs(["--machine", "node02", "changed"]).machine, "node02");
	assert.equal(parseArgs(["hosted-db"]).machine, null);
	assert.throws(() => parseArgs(["--machine", "node03", "hosted-db"]), /Unknown machine node03 \(node02, node01\)/);
	assert.throws(() => parseArgs(["--machine"]), /--machine needs a value/);
	assert.deepEqual(candidateMachines(null, {}), MACHINES);
	assert.deepEqual(candidateMachines("node01", {}), [MACHINES[1]]);
	assert.deepEqual(candidateMachines(null, { QORPERA_TEST_MACHINE: "me@192.0.2.9" }), [
		{ name: "custom", host: "me@192.0.2.9", jump: "company41-node-02" },
	]);
	assert.deepEqual(candidateMachines(null, { QORPERA_TEST_MACHINE_JUMP: "" }), [
		{ name: "custom", host: "tester@10.201.0.2", jump: "" },
	]);
	assert.throws(() => candidateMachines("node01", { QORPERA_TEST_MACHINE: "me@192.0.2.9" }), /use one/);
	assert.equal(customTarget({}), false);
	assert.equal(customTarget({ QORPERA_TEST_MACHINE: "" }), false);
	assert.equal(customTarget({ QORPERA_TEST_MACHINE_JUMP: "" }), true);
});

test("a run goes to the machine with the most free slots; ties keep list order; silent machines drop out", () => {
	const idle = (name) => ({ name, busy: 0, waiting: 0, quickBusy: 0, quickWaiting: 0, arriving: 0, closed: false, setUp: true, cpus: 10, load: 0.1 });
	const names = (probes, pinned = false, quick = false) => rankMachines(probes, pinned, quick).map((probe) => probe.name);
	assert.deepEqual(names([idle("node02"), idle("node01")]), ["node02", "node01"]);
	assert.deepEqual(names([{ ...idle("node02"), busy: 2 }, { ...idle("node01"), busy: 1 }]), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), busy: 1 }, { ...idle("node01"), busy: 1 }]), ["node02", "node01"]);
	// Both full: the shorter queue.
	assert.deepEqual(names([{ ...idle("node02"), busy: 5, waiting: 4 }, { ...idle("node01"), busy: 5, waiting: 1 }]), [
		"node01",
		"node02",
	]);
	// Waiting runs, and runs still being copied, take the next free slots first.
	assert.deepEqual(names([{ ...idle("node02"), busy: 1, waiting: 2 }, { ...idle("node01"), busy: 2 }]), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), arriving: 2 }, { ...idle("node01"), busy: 1 }]), ["node01", "node02"]);
	// A free slot beats a queue, whatever the load.
	assert.deepEqual(names([{ ...idle("node02"), busy: 5, waiting: 1, load: 0.5 }, { ...idle("node01"), busy: 2, load: 9 }]), [
		"node01",
		"node02",
	]);
	assert.deepEqual(names([idle("node02"), { name: "node01", unreachable: "connect failed: No route to host" }]), ["node02"]);
	assert.deepEqual(names([{ name: "node02", unreachable: "a" }, { name: "node01", unreachable: "b" }]), []);
	// A closed machine takes no automatic runs, however free; a run that names it still goes there.
	assert.deepEqual(names([{ ...idle("node02"), busy: 4, waiting: 5 }, { ...idle("node01"), closed: true }]), ["node02"]);
	assert.deepEqual(names([{ ...idle("node01"), closed: true }], true), ["node01"]);
	assert.deepEqual(names([{ ...idle("node01"), closed: true }]), []);
	// So does a machine whose setup has not finished.
	assert.deepEqual(names([{ ...idle("node02"), busy: 4 }, { ...idle("node01"), setUp: false }]), ["node02"]);
	assert.deepEqual(names([{ ...idle("node01"), setUp: false }], true), ["node01"]);
	assert.equal(
		describeProbes([{ ...idle("node02"), busy: 5, waiting: 2 }, { name: "node01", unreachable: "no answer in 12 s" }]),
		"node02 5/5 slots busy, 2 waiting, quick 0/2; node01 unreachable (no answer in 12 s)",
	);
	assert.equal(
		describeProbes([{ ...idle("node01"), closed: true, busy: 1, arriving: 2, quickBusy: 1, quickWaiting: 2 }]),
		"node01 closed, 1/5 slots busy, 0 waiting, 2 arriving, quick 1/2 + 2 waiting",
	);
	assert.equal(
		describeProbes([{ ...idle("node01"), busy: 4, extraBusy: 2 }]),
		"node01 4/5 slots busy + 2 extra, 0 waiting, quick 0/2",
	);
	assert.equal(describeProbes([{ ...idle("node01"), setUp: false }]), "node01 not set up, 0/5 slots busy, 0 waiting, quick 0/2");
});

test("a quick run goes to the machine with the free quick slot, however full its CPU slots", () => {
	const idle = (name) => ({ name, busy: 0, waiting: 0, quickBusy: 0, quickWaiting: 0, arriving: 0, closed: false, setUp: true, cpus: 10, load: 0.1 });
	const names = (probes, quick) => rankMachines(probes, false, quick).map((probe) => probe.name);
	const probes = [{ ...idle("node02"), quickBusy: 1 }, { ...idle("node01"), busy: 5, waiting: 4, arriving: 1 }];
	assert.deepEqual(names(probes, true), ["node01", "node02"]);
	assert.deepEqual(runOrder(probes, false, true), ["node01", "node02"]);
	// A machine with runs in its extra slots has less room than one without.
	assert.deepEqual(names([{ ...idle("node02"), busy: 4, extraBusy: 1 }, { ...idle("node01"), busy: 4 }], false), ["node01", "node02"]);
	// Any other run ranks by the CPU lane, as before.
	assert.deepEqual(names(probes, false), ["node02", "node01"]);
	assert.deepEqual(runOrder(probes, false, false), ["node02", "node01"]);
	// A quick run waiting in a quick queue counts against it; arriving copies count against the CPU lane only.
	assert.deepEqual(names([{ ...idle("node02"), quickBusy: 1, quickWaiting: 1 }, { ...idle("node01"), quickBusy: 1 }], true), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), arriving: 3 }, idle("node01")], true), ["node02", "node01"]);
	// A machine short of memory, where a quick run would wait, comes after one with room, however full its quick lane.
	const low = [{ ...idle("node02"), memMiB: QUICK_MEMORY_MIB - 1 }, { ...idle("node01"), quickBusy: 2, quickWaiting: 3, memMiB: 9000 }];
	assert.deepEqual(names(low, true), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), memMiB: QUICK_MEMORY_MIB }, { ...idle("node01"), memMiB: 9000 }], true), ["node02", "node01"]);
	// Memory it could not read counts as before; both short, the quick lane decides.
	assert.deepEqual(names([{ ...idle("node02"), memMiB: null, quickBusy: 1 }, idle("node01")], true), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), memMiB: 10, quickBusy: 1 }, { ...idle("node01"), memMiB: 10 }], true), ["node01", "node02"]);
	// The CPU lane's choice is not about it.
	assert.deepEqual(names(low, false), ["node02", "node01"]);
	assert.equal(describeProbes([{ ...idle("node02"), memMiB: 1500 }]), "node02 0/5 slots busy, 0 waiting, quick 0/2 (1500 MiB available)");
	// Closed machines stay out of a quick run's choice too.
	assert.deepEqual(names([{ ...idle("node02"), closed: true }, { ...idle("node01"), quickBusy: 1 }], true), ["node01"]);
});

test("machines that did not answer are tried only when no answering machine is open; closed ones never unless named", () => {
	const idle = (name) => ({ name, busy: 0, waiting: 0, arriving: 0, closed: false, setUp: true, cpus: 10, load: 0.1 });
	const silent = (name) => ({ name, unreachable: "Connection timed out during banner exchange" });
	// An open machine that answered takes the run, even a full one: its failure is then the run's real error.
	assert.deepEqual(runOrder([silent("node02"), { ...idle("node01"), busy: 4, waiting: 2 }], false), ["node01"]);
	assert.deepEqual(runOrder([idle("node02"), idle("node01")], false), ["node02", "node01"]);
	// A slow probe alone does not fail a run: the copy's own connection decides.
	assert.deepEqual(runOrder([silent("node02"), silent("node01")], false), ["node02", "node01"]);
	assert.deepEqual(runOrder([{ ...idle("node02"), closed: true }, silent("node01")], false), ["node01"]);
	assert.deepEqual(runOrder([{ ...idle("node02"), closed: true }], false), []);
	assert.deepEqual(runOrder([{ ...idle("node02"), closed: true }], true), ["node02"]);
	assert.deepEqual(runOrder([{ ...idle("node02"), setUp: false }, silent("node01")], false), ["node01"]);
});

test("probes: a free machine gives the others a short grace; otherwise every probe gets the full time", async () => {
	const machines = [{ name: "node02" }, { name: "node01" }];
	// Answers after `ms`, or never; settles as unreachable when told to stop, as the SSH probe does.
	const asker = (answers) => (machine, signal) =>
		new Promise((resolvePromise) => {
			const answer = answers[machine.name];
			if (answer) setTimeout(() => resolvePromise({ name: machine.name, ...answer.value }), answer.ms);
			signal.addEventListener("abort", () => resolvePromise({ name: machine.name, unreachable: signal.reason.message }));
		});
	const timing = { graceMs: 150, timeoutMs: 1500 };
	const free = { busy: 1, waiting: 0, arriving: 0, closed: false, setUp: true };
	const full = { busy: 4, waiting: 4, arriving: 0, closed: false, setUp: true };

	let started = Date.now();
	let probes = await probeAll(machines, asker({ node02: { ms: 10, value: free } }), timing);
	const graceElapsed = Date.now() - started;
	assert.deepEqual(probes[1], { name: "node01", unreachable: "no answer within 0.15 s of node02's" });
	assert.ok(graceElapsed >= 150 && graceElapsed < 1000, String(graceElapsed));

	started = Date.now();
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: full } }), timing);
	assert.deepEqual(probes[1], { name: "node01", unreachable: "no answer in 1.5 s" });
	assert.ok(Date.now() - started >= 1400);

	// Both answer inside the grace: nothing is cut short.
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: free }, node01: { ms: 40, value: full } }), timing);
	assert.deepEqual(probes.map((probe) => probe.unreachable), [undefined, undefined]);
	// A closed machine's answer starts no grace, nor does one that is not set up.
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...free, closed: true } } }), timing);
	assert.equal(probes[1].unreachable, "no answer in 1.5 s");
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...free, setUp: false } } }), timing);
	assert.equal(probes[1].unreachable, "no answer in 1.5 s");
	// A quick run's grace starts at a free quick slot, whatever the CPU slots.
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...full, quickBusy: 0, quickWaiting: 0 } } }), { ...timing, quick: true });
	assert.equal(probes[1].unreachable, "no answer within 0.15 s of node02's");
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...free, quickBusy: 2, quickWaiting: 0 } } }), { ...timing, quick: true });
	assert.equal(probes[1].unreachable, "no answer in 1.5 s");
	// A front run's grace starts at a slot free ahead of the queue, however long the queue.
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...full, busy: 3, frontWaiting: 0 } } }), { ...timing, front: true });
	assert.equal(probes[1].unreachable, "no answer within 0.15 s of node02's");
	probes = await probeAll(machines, asker({ node02: { ms: 10, value: { ...full, busy: 4, frontWaiting: 1 } } }), { ...timing, front: true });
	assert.equal(probes[1].unreachable, "no answer in 1.5 s");
});

test("a machine that fails before the suite starts passes the run to the next; the last failure stands", async () => {
	const ranked = [{ name: "node01" }, { name: "node02" }];
	const passed = [];
	const passOver = (machine, error, next) => passed.push(`${machine.name}: ${error.message} -> ${next.name}`);
	const tried = [];
	const copy = (failing, final = false) => (machine) => {
		tried.push(machine.name);
		if (failing.includes(machine.name)) throw Object.assign(new Error(`${machine.name} refused`), { final });
	};
	assert.equal(await firstTaking(ranked, copy([]), passOver), ranked[0]);
	assert.deepEqual([tried.splice(0), passed.splice(0)], [["node01"], []]);
	assert.equal(await firstTaking(ranked, copy(["node01"]), passOver), ranked[1]);
	assert.deepEqual([tried.splice(0), passed.splice(0)], [["node01", "node02"], ["node01: node01 refused -> node02"]]);
	// The error names every machine's failure, the first one included.
	await assert.rejects(firstTaking(ranked, copy(["node01", "node02"]), passOver), {
		message: "node02 refused (before: node01: node01 refused)",
	});
	assert.deepEqual([tried.splice(0), passed.splice(0)], [["node01", "node02"], ["node01: node01 refused -> node02"]]);
	await assert.rejects(firstTaking([], copy([]), passOver), /No test machine/);
	// A copy a signal ended is final: the run stops instead of starting a suite on the next machine.
	await assert.rejects(firstTaking(ranked, copy(["node01"], true), passOver), /node01 refused/);
	assert.deepEqual([tried.splice(0), passed.splice(0)], [["node01"], []]);
	// Before moving on, timers and signals get their turn (a pending interrupt exits first).
	let turned = false;
	setTimeout(() => {
		turned = true;
	}, 0);
	await firstTaking(ranked, copy(["node01"]), () => assert.equal(turned, true));
});

test("the probe reads the locks the run script takes and counts runs still being copied", () => {
	const probe = probeScript({ locks: "/run/lock", closed: CLOSED, setUp: SET_UP, arriving: "/home/tester/arriving" });
	assert.equal(CLOSED, "/etc/qorpera-test-machine-closed");
	// guest-setup.sh writes this file last.
	assert.equal(SET_UP, "/etc/qorpera-test-machine-versions");
	assert.match(readFileSync(new URL("../deploy/test-machine/guest-setup.sh", import.meta.url), "utf8"), /\| tee \/etc\/qorpera-test-machine-versions\n$/);
	assert.equal(spawnSync("bash", ["-n", "-c", probe]).status, 0);
	const script = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" });
	assert.match(script, /lock="\/run\/lock\/qorpera-test-machine-slot\$candidate\.lock"; \{ exec 9<"\$lock" \|\| exec 9>"\$lock"; \}/);
	assert.match(probe, /5<\/run\/lock\/qorpera-test-machine-slot"\$i\.lock"/);
	// The kept slot, which is counted in busy too, is counted again on its own.
	assert.match(
		probe,
		/kept_busy=0; for i in \$\(seq 5 5\); do \{ flock -n 5 \|\| kept_busy=\$\(\(kept_busy \+ 1\)\); \} 2>\/dev\/null 5<\/run\/lock\/qorpera-test-machine-slot"\$i\.lock"; done/,
	);
	assert.match(probe, / front_waiting=\$front_waiting kept_busy=\$kept_busy extra_busy=\$extra_busy mem_mib=\$mem_mib disk_mib=\$disk_mib closed=/);
	// guest-setup.sh makes the kept slot's lock file root's and read-only, now and at every boot.
	const setup = readFileSync(new URL("../deploy/test-machine/guest-setup.sh", import.meta.url), "utf8");
	assert.match(setup, /^kept=\/run\/lock\/qorpera-test-machine-slot5\.lock$/m);
	assert.match(setup, /^echo "f \$kept 0644 root root -" >\/etc\/tmpfiles\.d\/qorpera-test-machine\.conf$/m);
	assert.match(setup, /chown root:root "\$kept"; chmod 0644 "\$kept"/);
	assert.match(script, /ticket=\/run\/lock\/qorpera-test-machine-queue\//);
	assert.match(probe, /for t in \/run\/lock\/qorpera-test-machine-queue\/\*; do/);
	assert.match(probe, /for i in \$\(seq 1 5\); do \{ flock -n 5 \|\| busy=\$\(\(busy \+ 1\)\); \}/);
	assert.match(probe, /\[ -e \/etc\/qorpera-test-machine-closed \] && closed=1; \[ -e \/etc\/qorpera-test-machine-versions \] && setup=1/);
	// The quick lane's slots and queue, which a quick run's script takes, are counted apart.
	const quick = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true", quick: true });
	assert.match(quick, /lock="\/run\/lock\/qorpera-test-machine-quick-slot\$candidate\.lock"; \{ exec 9<"\$lock" \|\| exec 9>"\$lock"; \}/);
	assert.match(probe, /for i in \$\(seq 1 2\); do \{ flock -n 5 \|\| quick_busy=\$\(\(quick_busy \+ 1\)\); \} 2>\/dev\/null 5<\/run\/lock\/qorpera-test-machine-quick-slot"\$i\.lock"; done/);
	assert.match(quick, /ticket=\/run\/lock\/qorpera-test-machine-quick-queue\//);
	assert.match(probe, /for t in \/run\/lock\/qorpera-test-machine-quick-queue\/\*; do \{ flock -n 5 \|\| quick_waiting=\$\(\(quick_waiting \+ 1\)\); \}/);
	assert.match(probe, /echo "busy=\$busy waiting=\$waiting quick_busy=\$quick_busy quick_waiting=\$quick_waiting arriving=/);
	// A front run's ticket, which only a front run's script takes, is counted again on its own.
	const front = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true", front: true });
	assert.match(front, /ticket=\/run\/lock\/qorpera-test-machine-queue\/0-/);
	assert.match(probe, /for t in \/run\/lock\/qorpera-test-machine-queue\/0-\*; do \{ flock -n 5 \|\| front_waiting=\$\(\(front_waiting \+ 1\)\); \} 2>\/dev\/null 5<"\$t"; done/);
	assert.match(probe, / arriving=\$arriving front_waiting=\$front_waiting /);
	// The copy marker: made by the run's first SSH call, dropped once it holds a queue ticket, pruned by name.
	// Arithmetic expansion drops the padding BSD wc adds.
	assert.match(probe, /arriving=\$\(\( \$\(find \/home\/tester\/arriving -maxdepth 1 -type f -mmin -10 2>\/dev\/null \| wc -l\) \)\)/);
	assert.ok(script.indexOf("flock 7;") < script.indexOf("rm -f /home/tester/arriving/R"));
	assert.ok(script.indexOf("rm -f /home/tester/arriving/R") < script.indexOf("while [ -z \"$slot\" ]"));
	assert.match(pruneScript(), /for f in \/home\/tester\/arriving\/\*; do n=\$\(basename "\$f"\); if \[\[ "\$n" =~ \^\[0-9\]\{8\}T/);
	// Read-only: locks are opened for reading, never created, and tried without waiting.
	assert.doesNotMatch(probe, /\d>"|>>|touch|mkdir|rm /);
	assert.match(probe, /flock -n 5/);
});

const flockNoFork = /--no-fork/.test(spawnSync("flock", ["--help"], { encoding: "utf8" }).stdout ?? "");
test(
	"the probe counts held slots, live queue tickets and fresh copy markers only, and creates no file",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "run-on-node-locks-"));
		const paths = (root) => ({ locks: root, closed: join(root, "closed"), setUp: join(root, "versions"), arriving: join(root, "arriving"), home: root });
		const ask = (root) => parseStatus(spawnSync("bash", ["-c", probeScript(paths(root))], { encoding: "utf8" }).stdout);
		const holders = [];
		// --no-fork: the shell that reports the lock is the process that holds it, and killing it frees it.
		const hold = (file) =>
			new Promise((resolvePromise, reject) => {
				const child = spawn("flock", ["--nonblock", "--no-fork", file, "sh", "-c", "echo held; exec sleep 60"], {
					stdio: ["ignore", "pipe", "inherit"],
				});
				holders.push(child);
				child.stdout.once("data", () => resolvePromise());
				child.once("exit", (code) => reject(new Error(`lock holder for ${file} exited ${code}`)));
			});
		try {
			mkdirSync(join(dir, "qorpera-test-machine-queue"));
			mkdirSync(join(dir, "qorpera-test-machine-quick-queue"));
			mkdirSync(join(dir, "arriving"));
			writeFileSync(join(dir, "versions"), "os=test\n");
			await hold(join(dir, "qorpera-test-machine-slot1.lock"));
			writeFileSync(join(dir, "qorpera-test-machine-slot3.lock"), "");
			await hold(join(dir, "qorpera-test-machine-queue", "1-live"));
			writeFileSync(join(dir, "qorpera-test-machine-queue", "2-dead"), "");
			await hold(join(dir, "qorpera-test-machine-quick-slot1.lock"));
			await hold(join(dir, "qorpera-test-machine-quick-queue", "1-live"));
			await hold(join(dir, "qorpera-test-machine-quick-queue", "2-live"));
			writeFileSync(join(dir, "qorpera-test-machine-quick-queue", "3-dead"), "");
			writeFileSync(join(dir, "arriving", "20261003T060000-1-a"), "");
			const stale = join(dir, "arriving", "20261003T050000-2-b");
			writeFileSync(stale, "");
			utimesSync(stale, new Date(Date.now() - 20 * 60_000), new Date(Date.now() - 20 * 60_000));
			const listing = () =>
				[dir, join(dir, "qorpera-test-machine-queue"), join(dir, "qorpera-test-machine-quick-queue"), join(dir, "arriving")].map((d) =>
					readdirSync(d).sort(),
				);
			const before = listing();
			const result = spawnSync("bash", ["-c", probeScript(paths(dir))], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			const answer = parseStatus(result.stdout);
			assert.deepEqual([answer.busy, answer.waiting, answer.arriving, answer.closed, answer.setup], ["1", "1", "1", "0", "1"]);
			assert.deepEqual([answer.quick_busy, answer.quick_waiting], ["1", "2"]);
			assert.deepEqual([answer.front_waiting, answer.kept_busy], ["0", "0"]);
			assert.match(answer.cpus, /^[1-9][0-9]*$/);
			assert.match(answer.mem_mib, /^[0-9]+$/);
			assert.match(answer.disk_mib, /^[0-9]+$/);
			// Slot 2 was never made, and nothing else appeared or went: not the kept slot's file either.
			assert.deepEqual(listing(), before);
			// A run in the kept slot counts as busy and as kept.
			await hold(join(dir, "qorpera-test-machine-slot5.lock"));
			const kept = ask(dir);
			assert.deepEqual([kept.busy, kept.kept_busy], ["2", "1"]);
			// A live front ticket counts as waiting and as front; a dead one as neither.
			await hold(join(dir, "qorpera-test-machine-queue", "0-1760650000000000001-7"));
			writeFileSync(join(dir, "qorpera-test-machine-queue", "0-1760650000000000002-8"), "");
			const front = ask(dir);
			assert.deepEqual([front.waiting, front.front_waiting], ["2", "1"]);
			writeFileSync(join(dir, "closed"), "resize to 12 vCPU\n");
			assert.equal(ask(dir).closed, "1");
			const empty = mkdtempSync(join(tmpdir(), "run-on-node-locks-"));
			try {
				// A machine whose setup has not finished says so.
				const fresh = ask(empty);
				assert.deepEqual([fresh.busy, fresh.waiting, fresh.arriving, fresh.closed, fresh.setup], ["0", "0", "0", "0", "0"]);
				// Set up, and no run has used it yet: no lock files, no queue or copy folder.
				writeFileSync(join(empty, "versions"), "os=test\n");
				const ready = ask(empty);
				assert.deepEqual([ready.busy, ready.waiting, ready.arriving, ready.closed, ready.setup], ["0", "0", "0", "0", "1"]);
				assert.deepEqual([ready.quick_busy, ready.quick_waiting, ready.kept_busy], ["0", "0", "0"]);
				assert.deepEqual(readdirSync(empty), ["versions"]);
			} finally {
				rmSync(empty, { recursive: true, force: true });
			}
		} finally {
			for (const child of holders) child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test(
	"a wide run takes more slots as they free, after earlier front runs and before the rest, and frees them with its session",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		const locks = mkdtempSync(join(tmpdir(), "run-on-node-grow-"));
		const queue = join(locks, "qorpera-test-machine-queue");
		const slot = (n) => join(locks, `qorpera-test-machine-slot${n}.lock`);
		const cores = join(locks, "cores");
		const allStarted = join(locks, "all-started");
		// The machine's available memory as grow reads it, replaced whole so it never reads half a file.
		const meminfo = join(locks, "meminfo");
		const memory = (mib) => {
			writeFileSync(`${meminfo}.tmp`, `MemTotal:       16303428 kB\nMemFree:          812344 kB\nMemAvailable:   ${String(mib * 1024).padStart(8)} kB\n`);
			renameSync(`${meminfo}.tmp`, meminfo);
		};
		const holders = new Map();
		const sessions = [];
		const hold = (file) =>
			new Promise((resolvePromise, reject) => {
				const child = spawn("flock", ["--nonblock", "--no-fork", file, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "inherit"] });
				holders.set(file, child);
				child.stdout.once("data", () => resolvePromise());
				child.once("exit", (code) => reject(new Error(`lock holder for ${file} exited ${code}`)));
			});
		const release = async (file) => {
			const child = holders.get(file);
			holders.delete(file);
			const exited = new Promise((resolvePromise) => child.once("exit", resolvePromise));
			child.kill("SIGKILL");
			await exited;
		};
		const free = (file) => spawnSync("flock", ["--nonblock", file, "true"]).status === 0;
		const tickets = () => readdirSync(queue).filter((name) => name.endsWith("-more"));
		const until = async (what, check) => {
			for (const end = Date.now() + 15_000; !check(); await sleep(100)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		};
		// A session as runScript leaves it for grow: its first slot locked on fd 9, one slot's cores in the file.
		const session = (want) => {
			const child = spawn(
				"bash",
				[
					"-c",
					[
						"set -uo pipefail",
						`exec 9>${shellQuote(slot(1))}; flock -n 9 || exit 3`,
						`per=2; want=${want}; cores_file=${shellQuote(cores)}; echo "$per" >"$cores_file"`,
						growScript({ locks, allStarted, meminfo }),
						"exec 4> >(grow)",
						"echo started",
						// The session lasts until the test ends its stdin.
						"read -r _",
					].join("\n"),
				],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			const state = { out: "", child };
			sessions.push(child);
			child.stdout.on("data", (data) => {
				state.out += data;
			});
			// grow shares the session's stdout, so it ends when grow too has exited.
			state.ended = new Promise((resolvePromise) => child.stdout.once("end", resolvePromise));
			return state;
		};
		try {
			mkdirSync(queue);
			memory(8192);
			for (const n of [2, 3, 4, 5]) await hold(slot(n));
			// An earlier front run and an owner's run wait; a dead ticket sorts first.
			const earlier = join(queue, `${FRONT}1000000000000000000-1`);
			const owner = join(queue, "1760650000000000000-2");
			const dead = join(queue, `${FRONT}0999999999999999999-3`);
			await hold(earlier);
			await hold(owner);
			writeFileSync(dead, "");
			const first = session(3);
			await until("the session", () => first.out.includes("started"));
			await until("grow's own front ticket", () => tickets().length === 1);
			await until("the dead ticket dropped", () => !existsSync(dead));
			// Slot 3 frees, but the earlier front run is ahead.
			await release(slot(3));
			await sleep(3_000);
			assert.doesNotMatch(first.out, /too/);
			assert.equal(readFileSync(cores, "utf8"), "2\n");
			// Once it has gone, grow is first: it takes slot 3, ahead of the owner's run, never its own slot 1.
			await release(earlier);
			await until("slot 3", () => first.out.includes("== run-on-node: slot 3 too: 2 slots, 4 cores\n"));
			assert.equal(readFileSync(cores, "utf8"), "4\n");
			assert.equal(free(slot(3)), false);
			assert.doesNotMatch(first.out, /slot 1 too/);
			assert.equal(tickets().length, 1);
			// The session ends while grow still waits for a third slot: what it took is free, its ticket and the file gone.
			first.child.stdin.end();
			await first.ended;
			assert.deepEqual([free(slot(1)), free(slot(3)), tickets(), existsSync(cores), existsSync(owner)], [true, true, [], false, true]);
			// Two slots free at once: it takes both, the higher first, one a turn, stops waiting, and holds them until its
			// session ends.
			await release(slot(2));
			const second = session(3);
			await until("slots 3 and 2", () => second.out.includes("slot 2 too: 3 slots, 6 cores\n"));
			assert.match(second.out, /== run-on-node: slot 3 too: 2 slots, 4 cores\n== run-on-node: slot 2 too: 3 slots, 6 cores\n/);
			assert.equal(readFileSync(cores, "utf8"), "6\n");
			await until("its ticket gone", () => tickets().length === 0);
			assert.deepEqual([free(slot(2)), free(slot(3))], [false, false]);
			second.child.stdin.end();
			await second.ended;
			assert.deepEqual([free(slot(2)), free(slot(3)), existsSync(cores)], [true, true, false]);
			// Once every step has started it takes no more: a slot that frees then stays free.
			for (const n of [2, 3]) await hold(slot(n));
			const third = session(3);
			await until("grow's own front ticket", () => tickets().length === 1);
			writeFileSync(allStarted, "");
			await until("the stop", () => third.out.includes("== run-on-node: every step has started: no more slots (1 of 3)\n"));
			assert.deepEqual(tickets(), []);
			await release(slot(3));
			await sleep(3_000);
			assert.doesNotMatch(third.out, /too/);
			assert.equal(free(slot(3)), true);
			assert.equal(readFileSync(cores, "utf8"), "2\n");
			third.child.stdin.end();
			await third.ended;
			// Under GROW_MEMORY_MIB available it takes no slot and leaves the queue, so the runs behind it need not wait
			// for it; with enough again it rejoins and takes the free slot.
			assert.equal(GROW_MEMORY_MIB, 2048);
			rmSync(allStarted);
			memory(2047);
			const fourth = session(3);
			await until("the low-memory stop", () => fourth.out.includes("== run-on-node: 2047 MiB available, under 2048: no more slots until there is more\n"));
			assert.deepEqual(tickets(), []);
			await sleep(3_000);
			assert.doesNotMatch(fourth.out, /too/);
			assert.equal(fourth.out.split("under 2048").length, 2);
			assert.deepEqual([free(slot(3)), readFileSync(cores, "utf8"), existsSync(owner)], [true, "2\n", true]);
			memory(2048);
			await until("slot 3", () => fourth.out.includes("== run-on-node: slot 3 too: 2 slots, 4 cores\n"));
			assert.match(fourth.out, /== run-on-node: 2048 MiB available again: waiting for more slots\n== run-on-node: slot 3 too/);
			assert.equal(readFileSync(cores, "utf8"), "4\n");
			// Still one short of three: it waits for one more, with its ticket back.
			assert.equal(tickets().length, 1);
			fourth.child.stdin.end();
			await fourth.ended;
			assert.deepEqual([free(slot(3)), tickets(), existsSync(cores)], [true, [], false]);
			// Two slots free at once, and under GROW_MEMORY_MIB once it has taken the first: it reads the memory again
			// before each slot, so it takes no second.
			await release(slot(2));
			const fifth = session(3);
			await until("slot 3", () => fifth.out.includes("== run-on-node: slot 3 too: 2 slots, 4 cores\n"));
			memory(2047);
			await until("the low-memory stop", () => fifth.out.includes("== run-on-node: 2047 MiB available, under 2048: no more slots until there is more\n"));
			assert.doesNotMatch(fifth.out, /slot 2 too/);
			assert.deepEqual([free(slot(2)), readFileSync(cores, "utf8"), tickets()], [true, "4\n", []]);
			fifth.child.stdin.end();
			await fifth.ended;
			assert.deepEqual([free(slot(2)), free(slot(3)), tickets(), existsSync(cores)], [true, true, [], false]);
		} finally {
			for (const child of [...holders.values(), ...sessions]) child.kill("SIGKILL");
			rmSync(locks, { recursive: true, force: true });
		}
	},
);

test(
	"a run without --front takes free slots only: once its steps run side by side, never the kept slot, never while another run waits",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		const locks = mkdtempSync(join(tmpdir(), "run-on-node-free-"));
		const queue = join(locks, "qorpera-test-machine-queue");
		const quickQueue = join(locks, "qorpera-test-machine-quick-queue");
		const arriving = join(locks, "arriving");
		const slot = (n) => join(locks, `qorpera-test-machine-slot${n}.lock`);
		const cores = join(locks, "cores");
		const allStarted = join(locks, "all-started");
		const sideBySide = join(locks, "side-by-side");
		const using = join(locks, "using");
		const meminfo = join(locks, "meminfo");
		const memory = (mib) => {
			writeFileSync(`${meminfo}.tmp`, `MemTotal:       16303428 kB\nMemFree:          812344 kB\nMemAvailable:   ${String(mib * 1024).padStart(8)} kB\n`);
			renameSync(`${meminfo}.tmp`, meminfo);
		};
		const holders = new Map();
		const sessions = [];
		const hold = (file) =>
			new Promise((resolvePromise, reject) => {
				const child = spawn("flock", ["--nonblock", "--no-fork", file, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "inherit"] });
				holders.set(file, child);
				child.stdout.once("data", () => resolvePromise());
				child.once("exit", (code) => reject(new Error(`lock holder for ${file} exited ${code}`)));
			});
		const release = async (file) => {
			const child = holders.get(file);
			holders.delete(file);
			const exited = new Promise((resolvePromise) => child.once("exit", resolvePromise));
			child.kill("SIGKILL");
			await exited;
		};
		const free = (file) => spawnSync("flock", ["--nonblock", file, "true"]).status === 0;
		// WHY: a live session's grow locks each free slot for the instant of its probe, every turn, so a free slot can be
		// found locked just then. A slot it took stays locked however long this waits.
		const freeBetweenProbes = (file) => spawnSync("flock", ["--timeout", "5", file, "true"]).status === 0;
		const until = async (what, check) => {
			for (const end = Date.now() + 15_000; !check(); await sleep(25)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		};
		// A session as runScript leaves it for grow: its first slot locked on fd 9, one slot's cores in the file.
		const session = (want) => {
			const child = spawn(
				"bash",
				[
					"-c",
					[
						"set -uo pipefail",
						`exec 9>${shellQuote(slot(1))}; flock -n 9 || exit 3`,
						`per=2; want=${want}; cores_file=${shellQuote(cores)}; echo "$per" >"$cores_file"`,
						freeGrowScript({ locks, allStarted, sideBySide, using, meminfo, arriving, tickSeconds: 0.1 }),
						"exec 4> >(grow)",
						"echo started",
						"read -r _",
					].join("\n"),
				],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			const state = { out: "", child };
			sessions.push(child);
			child.stdout.on("data", (data) => {
				state.out += data;
			});
			state.ended = new Promise((resolvePromise) => child.stdout.once("end", resolvePromise));
			return state;
		};
		const end = async (state) => {
			state.child.stdin.end();
			await state.ended;
		};
		// The cores a budget gives and the generation grow wrote it under; the session's own first write is a bare number.
		const budget = () => readFileSync(cores, "utf8").trim().split(" ")[0];
		const generation = () => readFileSync(cores, "utf8").trim().split(" ")[1] ?? "0";
		const waits = "== run-on-node: another run waits for a slot here or is being copied: no more slots while one does\n";
		const last = "== run-on-node: one of slots 1-4 is free here: it stays free for the next run\n";
		try {
			mkdirSync(queue);
			mkdirSync(quickQueue);
			mkdirSync(arriving);
			memory(8192);
			// Before its steps run side by side (one at a time), it takes nothing; then one free slot a turn, the higher
			// first, without a queue ticket, and keeps them until its session ends. On an idle machine it reaches three.
			const first = session(3);
			await until("the session", () => first.out.includes("started"));
			await sleep(350);
			assert.doesNotMatch(first.out, /too/);
			writeFileSync(sideBySide, "");
			await until("slots 4 and 3", () => first.out.includes("slot 3 too: 3 slots, 6 cores\n"));
			assert.match(first.out, /== run-on-node: slot 4 too: 2 slots, 4 cores\n== run-on-node: slot 3 too: 3 slots, 6 cores\n/);
			assert.equal(budget(), "6");
			assert.deepEqual([free(slot(4)), free(slot(3)), free(slot(2)), readdirSync(queue)], [false, false, true, []]);
			await end(first);
			assert.deepEqual([free(slot(1)), free(slot(3)), free(slot(4)), existsSync(cores)], [true, true, true, false]);
			// Slots 2-4 busy: the kept slot (5) and the extra ones (6, 7) are free, and it takes none of them, nor opens their files.
			for (const n of [2, 3, 4]) await hold(slot(n));
			const second = session(3);
			await until("the session", () => second.out.includes("started"));
			await sleep(350);
			assert.doesNotMatch(second.out, /too/);
			assert.deepEqual([5, 6, 7].map((n) => existsSync(slot(n))), [false, false, false]);
			assert.equal(budget(), "2");
			// A run waits in the queue: slots 3 and 2 free, and it takes neither, saying so once.
			const owner = join(queue, "1760650000000000000-2");
			await hold(owner);
			await until("the wait", () => second.out.includes(waits));
			await release(slot(3));
			await release(slot(2));
			await sleep(350);
			assert.doesNotMatch(second.out, /too/);
			assert.deepEqual([freeBetweenProbes(slot(3)), freeBetweenProbes(slot(2))], [true, true]);
			// A ticket nobody holds is a run that died, not one that waits: once the live one has gone, it takes slot 3, and
			// leaves slot 2, the last free one, for the next run that comes, saying so once.
			writeFileSync(join(queue, "1760640000000000000-3"), "");
			await release(owner);
			await until("slot 3", () => second.out.includes("== run-on-node: slot 3 too: 2 slots, 4 cores\n"));
			await until("the last free slot", () => second.out.includes(last));
			await sleep(350);
			assert.equal(second.out, `started\n${waits}== run-on-node: slot 3 too: 2 slots, 4 cores\n${last}`);
			assert.deepEqual([freeBetweenProbes(slot(2)), budget()], [true, "4"]);
			await end(second);
			// A --front run's growing ticket, a quick run's and a copy under way each count as a run that waits; a copy's marker
			// older than 10 minutes does not. Slots 2 and 3 free: once none waits, it takes slot 3.
			const stale = join(arriving, "20261113T080000-1-old");
			writeFileSync(stale, "");
			utimesSync(stale, new Date(Date.now() - 20 * 60_000), new Date(Date.now() - 20 * 60_000));
			const others = [
				["a --front run's growing ticket", join(queue, `${FRONT}1760650000000000001-4-more`), true],
				["a quick run's ticket", join(quickQueue, "1760650000000000002-5"), true],
				["a copy under way", join(arriving, "20261113T080500-6-new"), false],
			];
			for (const [what, file, ticket] of others) {
				if (ticket) await hold(file);
				else writeFileSync(file, "");
				const third = session(2);
				writeFileSync(sideBySide, "");
				await until(`the wait for ${what}`, () => third.out.includes(waits));
				await sleep(300);
				assert.doesNotMatch(third.out, /too/, what);
				if (ticket) await release(file);
				else rmSync(file);
				await until(`slot 3 after ${what}`, () => third.out.includes("slot 3 too: 2 slots, 4 cores\n"));
				await end(third);
			}
			// Under GROW_MEMORY_MIB available it takes none; with enough again it does.
			memory(2047);
			const fourth = session(2);
			await until("the low-memory stop", () => fourth.out.includes("== run-on-node: 2047 MiB available, under 2048: no more slots until there is more\n"));
			await sleep(300);
			assert.doesNotMatch(fourth.out, /too/);
			memory(2048);
			await until("slot 3", () => fourth.out.includes("under 2048: no more slots until there is more\n== run-on-node: slot 3 too: 2 slots, 4 cores\n"));
			await end(fourth);
			// Once every step has started it takes no more.
			writeFileSync(allStarted, "");
			const fifth = session(3);
			await until("the stop", () => fifth.out.includes("== run-on-node: every step has started: no more slots (1 of 3)\n"));
			await sleep(300);
			assert.deepEqual([fifth.out.includes("too"), free(slot(3)), budget()], [false, true, "2"]);
			await end(fifth);
			assert.deepEqual([free(slot(1)), free(slot(3)), existsSync(cores)], [true, true, false]);
			// One other run in slot 4 and none waiting: it takes one more and leaves the last free slot.
			rmSync(allStarted);
			const sixth = session(3);
			await until("slot 3 and the last free slot", () => sixth.out.includes(last));
			// Its first turn may come before the session's own line.
			assert.equal(sixth.out.replace("started\n", ""), `== run-on-node: slot 3 too: 2 slots, 4 cores\n${last}`);
			assert.deepEqual([freeBetweenProbes(slot(2)), budget()], [true, "4"]);
			await end(sixth);
			// While a run waits, it gives its extra slots back, the last taken first: one slot's cores less at once, so its steps
			// start nothing past them, and the slot on a later turn, once its running steps fit in the slots it keeps.
			await release(slot(4));
			// What planScript publishes: the cores its running steps need, how many run, and the generation of the cores-file
			// budget it read them under (a bare number counts as generation 0).
			const answer = (need, steps, whose = generation()) => writeFileSync(using, `${need} ${steps} ${whose}\n`);
			answer(300, 1, 0);
			const seventh = session(3);
			const three = "== run-on-node: slot 3 too: 3 slots, 6 cores\n";
			await until("three slots", () => seventh.out.includes(three));
			const owner2 = join(queue, "1760650000000000009-9");
			await hold(owner2);
			const lower = (n) => `== run-on-node: another run waits for a slot here: no new step past ${n} cores, and a slot goes back once its steps fit\n`;
			await until("the lower budget", () => seventh.out.includes(lower(4)));
			// Its steps need 300 hundredths, which fit in two slots; but the line it published names the generation before the
			// lowered budget, so that is no answer for this one and the slot stays.
			assert.deepEqual([budget(), free(slot(3))], ["4", false]);
			await sleep(450);
			assert.deepEqual([seventh.out.includes("back for"), free(slot(3))], [false, false]);
			// It answers for the lowered budget's own generation: now the slot goes back, on a later turn.
			answer(300, 1);
			await until("slot 3 back", () => seventh.out.includes("== run-on-node: slot 3 back for a run that waits: 2 slots, 4 cores\n"));
			assert.equal(free(slot(3)), true);
			// A run still waits: one slot's cores less again, but two steps needing 250 do not fit in one slot, so slot 4 stays.
			await until("the lower budget again", () => seventh.out.includes(lower(2)));
			answer(250, 2);
			await sleep(450);
			assert.deepEqual([budget(), free(slot(4)), seventh.out.includes("slot 4 back")], ["2", false, false]);
			// The waiting run goes before the steps fit: the cores go back up to its two slots', while another run holds slot 2
			// and so slot 3 stays free for the next; once slot 2 frees too, it takes slot 3 again.
			await hold(slot(2));
			await release(owner2);
			await until("the cores back up", () => budget() === "4");
			await until("the last free slot", () => seventh.out.endsWith(last));
			await release(slot(2));
			await until("slot 3 again", () => seventh.out.split(three).length === 3);
			assert.equal(
				seventh.out.replace("started\n", ""),
				`== run-on-node: slot 4 too: 2 slots, 4 cores\n${three}${lower(4)}== run-on-node: slot 3 back for a run that waits: 2 slots, 4 cores\n${lower(2)}${last}${three}`,
			);
			assert.equal(budget(), "6");
			// Steps whose needs it cannot read never let a slot go.
			rmSync(using);
			await hold(owner2);
			await until("the lower budget once more", () => seventh.out.split(lower(4)).length === 3);
			await sleep(450);
			assert.deepEqual([budget(), free(slot(3)), free(slot(4))], ["4", false, false]);
			// One step runs alone, needing more than two slots give: it fits all the same (planScript always lets one step
			// run, as a run in one slot does), so both slots go back, the last taken first, each after its own lowering and
			// the answer for it.
			answer(500, 1);
			await until("slot 3 back for the step alone", () => seventh.out.split("slot 3 back for a run that waits").length === 3);
			await until("the lowering for the last extra slot", () => seventh.out.split(lower(2)).length === 3);
			answer(500, 1);
			await until("slot 4 back", () => seventh.out.includes("== run-on-node: slot 4 back for a run that waits: 1 slot, 2 cores\n"));
			assert.match(seventh.out, /== run-on-node: slot 3 back for a run that waits: 2 slots, 4 cores\n[^]*== run-on-node: slot 4 back/);
			assert.deepEqual([budget(), freeBetweenProbes(slot(3)), freeBetweenProbes(slot(4))], ["2", true, true]);
			// Two steps that need more than one slot gives are not one alone: from three slots, none goes back.
			await end(seventh);
			assert.deepEqual([free(slot(3)), free(slot(4)), existsSync(cores)], [true, true, false]);
			await release(owner2);
			answer(500, 2, 0);
			const eighth = session(3);
			await until("three slots", () => eighth.out.includes(three));
			await hold(owner2);
			await until("the lower budget", () => eighth.out.includes(lower(4)));
			answer(500, 2);
			await sleep(450);
			assert.deepEqual([eighth.out.includes("back for"), budget(), free(slot(3))], [false, "4", false]);
			await end(eighth);
			assert.deepEqual([free(slot(3)), free(slot(4)), existsSync(cores)], [true, true, false]);
			// A budget it cannot write is not lowered: with nowhere to put the file, it says nothing, keeps its slots and the
			// cores they give, and no answer can free one; once it can write again, the lowering and the slot follow.
			await release(owner2);
			answer(300, 1, 0);
			const ninth = session(3);
			await until("three slots", () => ninth.out.includes(three));
			chmodSync(locks, 0o555);
			try {
				await hold(owner2);
				await sleep(450);
				assert.deepEqual([ninth.out.includes("no new step past"), ninth.out.includes("back for"), budget()], [false, false, "6"]);
				answer(300, 1);
				await sleep(450);
				assert.deepEqual([ninth.out.includes("back for"), free(slot(3))], [false, false]);
			} finally {
				chmodSync(locks, 0o755);
			}
			await until("the lowering once it can write", () => ninth.out.includes(lower(4)));
			answer(300, 1);
			await until("slot 3 back", () => ninth.out.includes("== run-on-node: slot 3 back for a run that waits: 2 slots, 4 cores\n"));
			await end(ninth);
		} finally {
			for (const child of [...holders.values(), ...sessions]) child.kill("SIGKILL");
			rmSync(locks, { recursive: true, force: true });
		}
	},
);

test(
	"a slot goes back only once the run's own steps have answered for the lowered budget, with the real scheduler paused across it",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		// The hole this pins: while planScript holds a budget it has read but not yet answered for, the line it published
		// earlier can say less than what it is about to start. A give-back that trusted that line would free a slot while the
		// scheduler goes on starting steps up to the older, higher budget, leaving more cores running than the run holds.
		const dir = mkdtempSync(join(tmpdir(), "run-on-node-ack-"));
		const locks = join(dir, "locks");
		const run = join(dir, "run");
		const queue = join(locks, "qorpera-test-machine-queue");
		const slot = (n) => join(locks, `qorpera-test-machine-slot${n}.lock`);
		const cores = join(locks, "cores");
		const meminfo = join(locks, "meminfo");
		const children = [];
		const free = (file) => spawnSync("flock", ["--nonblock", file, "true"]).status === 0;
		const until = async (what, check) => {
			for (const end = Date.now() + 20_000; !check(); await sleep(100)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		};
		const started = () => (existsSync(join(run, "started")) ? readFileSync(join(run, "started"), "utf8").trim().split("\n") : []);
		const using = () => (existsSync(join(run, USING)) ? readFileSync(join(run, USING), "utf8").trim() : "");
		try {
			for (const made of [locks, run, queue, join(locks, "qorpera-test-machine-quick-queue"), join(locks, "arriving")]) mkdirSync(made, { recursive: true });
			writeFileSync(meminfo, "MemTotal:       16303428 kB\nMemAvailable:    8388608 kB\n");
			// One slot of 3 cores, as a session leaves it: a bare number, which counts as generation 0.
			writeFileSync(cores, "3\n");
			// Two steps of 3 cores each: within one slot's 3 the scheduler can start only the first, so what it publishes
			// stands still until the cores file says more. Its own shell is the scheduler; its steps are its children.
			const steps = ["first", "second"].map((name, i) => ({ name, commands: [`echo ${name} >>started; sleep 120`], cores: 3, seconds: 100 - i }));
			// Each in its own process group: its steps, and grow's own shell, go with it at the end.
			const scheduler = spawn("bash", ["-c", planScript(steps, { cores: 6 })], {
				cwd: run,
				detached: true,
				env: { ...process.env, QORPERA_RUN_CORES_FILE: cores },
				stdio: ["ignore", "ignore", "inherit"],
			});
			children.push(scheduler);
			await until("the first step and its answer", () => started().includes("first") && using() === "300 1 0");
			assert.equal(existsSync(join(run, SIDE_BY_SIDE)), true);
			// Frozen here: it holds generation 0's budget and will not read another until it runs again.
			scheduler.kill("SIGSTOP");
			const session = spawn(
				"bash",
				[
					"-c",
					[
						"set -uo pipefail",
						`exec 9>${shellQuote(slot(1))}; flock -n 9 || exit 3`,
						`per=3; want=2; cores_file=${shellQuote(cores)}`,
						freeGrowScript({ locks, allStarted: join(run, ".run-on-node-all-started"), sideBySide: join(run, SIDE_BY_SIDE), using: join(run, USING), meminfo, arriving: join(locks, "arriving") }),
						"exec 4> >(grow)",
						"echo started",
						"read -r _",
					].join("\n"),
				],
				{ detached: true, stdio: ["pipe", "pipe", "inherit"] },
			);
			children.push(session);
			let out = "";
			session.stdout.on("data", (data) => {
				out += data;
			});
			// It takes slot 4 (slots 2 and 3 stay free), so the run holds 2 slots of 3 cores, generation 1.
			await until("the second slot", () => out.includes("== run-on-node: slot 4 too: 2 slots, 6 cores\n"));
			assert.equal(readFileSync(cores, "utf8").trim(), "6 1");
			assert.equal(using(), "300 1 0", "the frozen scheduler has answered for generation 0 only");
			// A run waits: the budget goes back to one slot's 3 cores, under generation 2.
			const waiter = spawn("flock", ["--nonblock", "--no-fork", join(queue, "1760650000000000000-1"), "sh", "-c", "echo held; exec sleep 120"], {
				detached: true,
				stdio: ["ignore", "pipe", "inherit"],
			});
			children.push(waiter);
			await new Promise((ready) => waiter.stdout.once("data", ready));
			await until("the lowered budget", () => out.includes("no new step past 3 cores"));
			assert.equal(readFileSync(cores, "utf8").trim(), "3 2");
			// The frozen scheduler's line still names generation 0, and its 300 hundredths would fit in the one slot it keeps:
			// a give-back that read the cores alone would free slot 4 here. It does not, however long it waits.
			await sleep(6_500);
			assert.deepEqual([out.includes("back for"), free(slot(4)), using()], [false, false, "300 1 0"]);
			// Running again, it reads the lowered budget and answers for generation 2; it starts no second step under it.
			scheduler.kill("SIGCONT");
			await until("the answer for the lowered budget", () => using() === "300 1 2");
			await until("slot 4 back", () => out.includes("== run-on-node: slot 4 back for a run that waits: 1 slot, 3 cores\n"));
			assert.deepEqual([free(slot(4)), started()], [true, ["first"]]);
			// Only then, and only that slot: the run keeps the slot it came with.
			assert.equal(free(slot(1)), false);
			assert.equal(out.replace("started\n", ""), `== run-on-node: slot 4 too: 2 slots, 6 cores\n== run-on-node: another run waits for a slot here: no new step past 3 cores, and a slot goes back once its steps fit\n== run-on-node: slot 4 back for a run that waits: 1 slot, 3 cores\n`);
		} finally {
			for (const child of children)
				for (const signal of ["SIGCONT", "SIGKILL"])
					try {
						process.kill(-child.pid, signal);
					} catch {
						// Already gone, or never started.
					}
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("a changed run's record says how many slots it held at most and the cores they gave", () => {
	assert.deepEqual(slotsTaken({ slot_cores: "6", workers: "2" }), { slots: 3, slotCores: 6 });
	assert.deepEqual(slotsTaken({ slot_cores: "2", workers: "2" }), { slots: 1, slotCores: 2 });
	// Nothing to say: no steps reached, no cores file read, or a status file without the slot's workers.
	for (const status of [{}, { workers: "2" }, { slot_cores: "0", workers: "2" }, { slot_cores: "6" }, { slot_cores: "x", workers: "2" }])
		assert.deepEqual(slotsTaken(status), {}, JSON.stringify(status));
});

test(
	"only a front run takes the kept slot, and first; a slot's lock file is opened for reading, so a read-only one still locks",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "run-on-node-kept-"));
		const slot = (n) => join(dir, `qorpera-test-machine-slot${n}.lock`);
		const holders = new Map();
		const hold = (file) =>
			new Promise((resolvePromise, reject) => {
				const child = spawn("flock", ["--nonblock", "--no-fork", file, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "inherit"] });
				holders.set(file, child);
				child.stdout.once("data", () => resolvePromise());
				child.once("exit", (code) => reject(new Error(`lock holder for ${file} exited ${code}`)));
			});
		// The lines of a run's script that try the slots, on this directory's lock files: they print the slot taken.
		const tries = (front) => {
			const script = runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true", front });
			const start = script.indexOf("\t\tfor candidate in $(seq");
			const lines = script.slice(start, script.indexOf("\t\tdone\n", start) + "\t\tdone".length).replaceAll("/run/lock/", `${dir}/`);
			assert.match(lines, /flock -n 9; then slot=\$candidate; break; fi/);
			return () => {
				const result = spawnSync("bash", ["-c", `slot=""\n${lines}\necho "$slot"`], { encoding: "utf8" });
				assert.equal(result.status, 0, result.stderr);
				return result.stdout.trim();
			};
		};
		const front = tries(true);
		const normal = tries(false);
		try {
			// The kept slot's file as guest-setup.sh leaves it, not writable by the runs (root's 0644; here 0444).
			writeFileSync(slot(5), "");
			chmodSync(slot(5), 0o444);
			assert.deepEqual([front(), normal(), existsSync(slot(1))], ["5", "1", true]);
			// With the kept slot busy, a front run takes the highest free one, making its file.
			await hold(slot(5));
			assert.deepEqual([front(), existsSync(slot(4))], ["4", true]);
			// Every other slot busy: a run without --front takes none, however free the kept one.
			for (const n of [1, 2, 3, 4]) await hold(slot(n));
			assert.deepEqual([front(), normal()], ["", ""]);
			const kept = holders.get(slot(5));
			const exited = new Promise((resolvePromise) => kept.once("exit", resolvePromise));
			kept.kill("SIGKILL");
			await exited;
			assert.deepEqual([front(), normal()], ["5", ""]);
			// A client from before the change opens a slot's file for writing, which a user other than root cannot here.
			if (process.getuid?.() !== 0) assert.notEqual(spawnSync("bash", ["-c", `exec 9>${shellQuote(slot(5))}`]).status, 0);
		} finally {
			for (const child of holders.values()) child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("a part's session on each machine says when it is queued and when it holds a slot, and starts only when told", () => {
	const base = { run: "R", runDir: "/home/tester/runs/R", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	const claim = runScript({ ...base, claim: true });
	const plain = runScript(base);
	assert.ok(claim.indexOf(`echo "${QUEUED}"`) > claim.indexOf("rm -f /home/tester/arriving/R"));
	assert.ok(claim.indexOf(`echo "${QUEUED}"`) < claim.indexOf('while [ -z "$slot" ]'));
	assert.match(claim, /\t\tread -r -t 2 _; \[ \$\? -gt 128 \] \|\| \{ rm -rf \/home\/tester\/runs\/R; exit 95; \}\n/);
	assert.match(
		claim,
		/rm -f "\$ticket"; exec 7>&-\necho "== run-on-node: holding slot \$slot"\nread -r answer; \[ "\$answer" = go \] \|\| \{ exec 9>&-; rm -rf \/home\/tester\/runs\/R; exit 95; \}\nqueued_s=/,
	);
	assert.equal(DROPPED, 95);
	// Any other run waits as before and says neither.
	assert.match(plain, /\t\tsleep 2\n/);
	assert.ok(!plain.includes(QUEUED) && !plain.includes(SLOT) && !plain.includes("read -r"));
	assert.equal(plain, claim.replace(`echo "${QUEUED}"\n`, "").replace(/\t\tread -r -t 2 .*\n/, "\t\tsleep 2\n").replace(/echo "== run-on-node: holding slot.*\nread -r answer.*\n/, ""));
});

test(
	"a part's session takes a slot only to offer it: it starts on go, and leaves the queue or frees the slot when its input ends",
	{ skip: flockNoFork ? false : "no util-linux flock(1) here; the test machines have it" },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "run-on-node-claim-"));
		const queue = join(dir, "qorpera-test-machine-queue");
		const slot = (n) => join(dir, `qorpera-test-machine-slot${n}.lock`);
		const runDir = join(dir, "run");
		const holders = new Map();
		const sessions = [];
		const hold = (file) =>
			new Promise((resolvePromise, reject) => {
				const child = spawn("flock", ["--nonblock", "--no-fork", file, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "inherit"] });
				holders.set(file, child);
				child.stdout.once("data", () => resolvePromise());
				child.once("exit", (code) => reject(new Error(`lock holder for ${file} exited ${code}`)));
			});
		const release = async (file) => {
			const child = holders.get(file);
			holders.delete(file);
			const exited = new Promise((resolvePromise) => child.once("exit", resolvePromise));
			child.kill("SIGKILL");
			await exited;
		};
		const free = (file) => spawnSync("flock", ["--nonblock", file, "true"]).status === 0;
		const tickets = () => (existsSync(queue) ? readdirSync(queue) : []);
		const until = async (what, check) => {
			for (const end = Date.now() + 15_000; !check(); await sleep(100)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		};
		// The session's lines from its queue to its answer, on this directory's locks; once started, it holds its slot.
		const script = runScript({ run: "R", runDir, treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true", claim: true });
		const lines = script
			.slice(script.indexOf("mkdir -p /run/lock/"), script.indexOf("queued_s="))
			.replaceAll("/run/lock/", `${dir}/`)
			.replaceAll("/home/tester/arriving/", `${dir}/arriving-`)
			// No room for an extra slot, whatever this machine has.
			.replaceAll("/proc/meminfo", `${dir}/no-meminfo`);
		const session = () => {
			mkdirSync(runDir, { recursive: true });
			writeFileSync(join(dir, "arriving-R"), "");
			const child = spawn("bash", ["-c", `set -uo pipefail\n${lines}echo "started in $slot"\nexec sleep 60`], { stdio: ["pipe", "pipe", "inherit"] });
			sessions.push(child);
			const state = { out: "", child };
			child.stdout.on("data", (data) => {
				state.out += data;
			});
			state.ended = new Promise((resolvePromise) => child.once("exit", (code) => resolvePromise(code)));
			return state;
		};
		try {
			// A free slot: queued (the copy no longer counts as arriving), then the slot, then nothing until go.
			const first = session();
			await until("its slot", () => first.out.includes(`${SLOT} 1\n`));
			assert.equal(first.out, `${QUEUED}\n${SLOT} 1\n`);
			assert.deepEqual([existsSync(join(dir, "arriving-R")), tickets(), free(slot(1))], [false, [], false]);
			await sleep(500);
			assert.doesNotMatch(first.out, /started/);
			first.child.stdin.end("go\n");
			await until("the start", () => first.out.includes("started in 1\n"));
			assert.equal(free(slot(1)), false);
			first.child.kill("SIGKILL");
			await first.ended;
			// Its input ends while it holds the slot: it frees the slot, removes its run directory and leaves.
			const second = session();
			await until("its slot", () => second.out.includes(`${SLOT} 1\n`));
			second.child.stdin.end();
			assert.equal(await second.ended, DROPPED);
			assert.deepEqual([free(slot(1)), existsSync(runDir), tickets(), second.out.includes("started")], [true, false, [], false]);
			// Every slot it may take busy: it waits, and offers the first that frees.
			for (const n of [1, 2, 3, 4]) await hold(slot(n));
			const third = session();
			await until("its wait", () => third.out.includes("== run-on-node: waiting for a slot in the CPU lane"));
			assert.ok(third.out.startsWith(`${QUEUED}\n`));
			assert.equal(tickets().length, 1);
			await release(slot(2));
			await until("slot 2", () => third.out.includes(`${SLOT} 2\n`));
			third.child.stdin.end("no\n");
			assert.equal(await third.ended, DROPPED);
			assert.deepEqual([free(slot(2)), existsSync(runDir), tickets()], [true, false, []]);
			// Its input ends while it waits: it leaves the queue within one wait, with its run directory.
			await hold(slot(2));
			const fourth = session();
			await until("its wait", () => fourth.out.includes("== run-on-node: waiting for a slot in the CPU lane"));
			const left = Date.now();
			fourth.child.stdin.end();
			assert.equal(await fourth.ended, DROPPED);
			assert.ok(Date.now() - left < 3_000, `left after ${Date.now() - left} ms`);
			assert.deepEqual([tickets(), existsSync(runDir), fourth.out.includes(SLOT)], [[], false, false]);
		} finally {
			for (const child of [...holders.values(), ...sessions]) child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("a part starts in the first slot offered on a machine none of its run's other parts uses; elsewhere it waits a little", () => {
	const copy = (machine, state, heldAt) => ({ machine, state, ...(heldAt === undefined ? {} : { heldAt }) });
	// No slot offered yet.
	assert.deepEqual(pickSlot([copy("node02", "waiting"), copy("node01", "queued")], [], 0), {});
	// A slot on a machine no other part runs on is taken at once, whatever else may come.
	const spread = copy("node01", "slot", 100);
	assert.equal(pickSlot([copy("node02", "starting"), spread], ["node02"], 100).take, spread);
	assert.equal(pickSlot([copy("node02", "slot", 50), spread], ["node02"], 100).take, spread);
	// On a machine another part uses, while its session elsewhere may still offer one: it waits SPREAD_MS at most.
	const busy = copy("node02", "slot", 1_000);
	for (const state of ["gated", "starting", "queued"])
		assert.deepEqual(pickSlot([busy, copy("node01", state)], ["node02"], 4_000), { wait: SPREAD_MS - 3_000 }, state);
	assert.equal(pickSlot([busy, copy("node01", "queued")], ["node02"], 1_000 + SPREAD_MS).take, busy);
	// Taken at once when no session elsewhere may offer one soon: it waits for a slot there, ended, or left.
	for (const state of ["waiting", "ended", "dropped", "skipped"]) assert.equal(pickSlot([busy, copy("node01", state)], ["node02"], 1_000).take, busy, state);
	assert.equal(pickSlot([busy], ["node02"], 1_000).take, busy);
	// Two slots on busy machines: the one offered first.
	const earlier = copy("node01", "slot", 500);
	assert.equal(pickSlot([busy, earlier], ["node01", "node02"], 1_000).take, earlier);
	assert.equal(SPREAD_MS, 15_000);
});

test("a run's session leaves one line in the machine's run history: times, slot and exit code, never its command", () => {
	const dir = mkdtempSync(join(tmpdir(), "run-on-node-history-"));
	try {
		const history = join(dir, "history");
		const status = join(dir, "status");
		writeFileSync(status, "runner=ci03 slot=2 queued_s=12 load=1.25 uncapped=0\nworkers=2\ninstalled=1 prepare_ms=4100\nsuite_ms=530200\n");
		const line = (options, vars, code) => {
			const script = historyScript({ status, dir: history, copySeconds: 2.345, ...options });
			const result = spawnSync("bash", ["-c", `set -uo pipefail\n${script}\n${vars}\nnote_history ${code}; echo "after $?"`], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout, "after 0\n", "writing the history never fails the session");
			const files = readdirSync(history);
			assert.equal(files.length, 1);
			assert.match(files[0], /^[0-9]{8}\.jsonl$/);
			const lines = readFileSync(join(history, files[0]), "utf8").trim().split("\n");
			const text = lines.at(-1);
			assert.ok(text.startsWith(`{"schema":"${HISTORY_SCHEMA}",`), text);
			return { text, json: JSON.parse(text), lines: lines.length };
		};
		const before = Math.floor(Date.now() / 1000);
		const ran = line(
			{ run: "20261108T001806-80753-f97ed2ea-p1", lane: "cpu", front: true, suite: "changed" },
			"runner=ci03; slot=2; queued=1794091250; queued_s=12",
			0,
		);
		const { endedAt, host, ...rest } = ran.json;
		assert.deepEqual(rest, {
			schema: HISTORY_SCHEMA,
			run: "20261108T001806-80753-f97ed2ea-p1",
			lane: "cpu",
			front: true,
			suite: "changed",
			copyMs: 2345,
			slot: 2,
			runner: "ci03",
			queuedAt: 1794091250,
			queuedSeconds: 12,
			prepareMs: 4100,
			suiteMs: 530200,
			installed: 1,
			oomKills: null,
			load: 1.25,
			exitCode: 0,
		});
		assert.ok(endedAt >= before && endedAt <= before + 60, `ended at ${endedAt}`);
		assert.match(host, /^([A-Za-z0-9.-]{1,63})$/);
		// A command after -- is kept as `command`, never its words; an odd suite name as `other`. A run that gave up waiting
		// has no slot, runner or status file yet, and says so.
		rmSync(status);
		const gaveUp = line({ run: "R2", lane: "quick", suite: null }, "slot=; queued=1794091250", 94);
		assert.equal(gaveUp.lines, 2);
		assert.deepEqual([gaveUp.json.suite, gaveUp.json.lane, gaveUp.json.slot, gaveUp.json.runner, gaveUp.json.suiteMs, gaveUp.json.exitCode], [
			"command",
			"quick",
			null,
			null,
			null,
			94,
		]);
		const odd = line({ run: "R3", lane: "cpu", suite: "scripts/x.mjs; rm -rf /" }, "runner='ci03\"'; slot=x", 1);
		assert.deepEqual([odd.json.suite, odd.json.runner, odd.json.slot, odd.json.exitCode], ["other", null, null, 1]);
		assert.doesNotMatch(readFileSync(join(history, readdirSync(history)[0]), "utf8"), /rm -rf|ci03""|\\"/);
		// A history it cannot write leaves the run alone.
		const blocked = spawnSync("bash", ["-c", `${historyScript({ run: "R", status, lane: "cpu", copySeconds: 0, dir: "/proc/no-such-dir" })}\nnote_history 0; echo "after $?"`], {
			encoding: "utf8",
		});
		assert.deepEqual([blocked.status, blocked.stdout, blocked.stderr], [0, "after 0\n", ""]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// GNU date: the test machines' (-d and %N, which the session scripts use).
const gnuDate = /^[0-9]{9}$/.test(spawnSync("date", ["-u", "-d", "-1 day", "+%N"], { encoding: "utf8" }).stdout?.trim() ?? "");

test("every run's session writes its history line when it ends or gives up, and keeps the run's exit code", { skip: gnuDate ? false : "no GNU date here; the test machines have it" }, () => {
	const base = { run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" };
	for (const options of [{}, { quick: true }, { front: true, cores: 6 }, { claim: true }]) {
		const script = runScript({ ...base, ...options });
		assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
		assert.ok(script.indexOf("note_history() {") < script.indexOf("ticket="), "defined before the queue");
		assert.match(script, new RegExp(`mkdir -p ${HISTORY} 2>/dev/null`));
		assert.match(script, /\nsudo -n -u "\$runner" -H bash -c '[\s\S]*'\ncode=\$\?; note_history "\$code"; exit "\$code"$/);
		assert.match(script, /note_history 94; exit 94; \}/);
		assert.match(script, /no runner user free for an hour"; note_history 92; exit 92; \}/);
		assert.match(script, /\|\| \{ note_history 93; exit 93; \}/);
	}
	// The session's last lines, with the runner user's sudo replaced by a plain call: the run's exit code stands, and the
	// line carries its suite time.
	const dir = mkdtempSync(join(tmpdir(), "run-on-node-history-end-"));
	try {
		const runDir = join(dir, "run");
		mkdirSync(runDir);
		for (const [command, code] of [
			["true", 0],
			["(exit 3)", 3],
		]) {
			const script = runScript({ ...base, run: `R${code}`, runDir, runCommand: command, suite: "hosted-db", quick: true }).replaceAll(HISTORY, join(dir, "h"));
			const definitions = script.slice(script.indexOf("history_value() {"), script.indexOf("\treturn 0\n}", script.indexOf("note_history() {")) + "\treturn 0\n}".length);
			const tail = script.slice(script.indexOf('sudo -n -u "$runner"'));
			const body = `set -uo pipefail\nsudo() { while [ "$1" != bash ]; do shift; done; "$@"; }\n${definitions}\nrunner=ci01; slot=1; queued=$(date +%s); queued_s=0\necho "runner=$runner slot=1" >${runDir}/.run-on-node-status\n${tail}`;
			const result = spawnSync("bash", ["-c", body], { encoding: "utf8" });
			assert.equal(result.status, code, result.stderr);
			const [file] = readdirSync(join(dir, "h"));
			const last = JSON.parse(readFileSync(join(dir, "h", file), "utf8").trim().split("\n").at(-1));
			assert.deepEqual([last.run, last.suite, last.lane, last.runner, last.exitCode, last.installed], [`R${code}`, "hosted-db", "quick", "ci01", code, 1]);
			assert.ok(Number.isInteger(last.suiteMs) && last.suiteMs >= 0);
		}
		// The runner user cannot be handed the run's directory: the harness's 93, and its line says so.
		const script = runScript({ ...base, run: "R93", runDir, suite: "test" }).replaceAll(HISTORY, join(dir, "h"));
		const definitions = script.slice(script.indexOf("history_value() {"), script.indexOf("\treturn 0\n}", script.indexOf("note_history() {")) + "\treturn 0\n}".length);
		const chown = script.split("\n").find((line) => line.startsWith("sudo -n chown -R"));
		const result = spawnSync("bash", ["-c", `set -uo pipefail\nsudo() { return 1; }\n${definitions}\nrunner=ci02; slot=2; queued=$(date +%s); queued_s=5\n${chown}\necho unreachable`], {
			encoding: "utf8",
		});
		assert.deepEqual([result.status, result.stdout], [93, ""], result.stderr);
		const [file] = readdirSync(join(dir, "h"));
		const last = JSON.parse(readFileSync(join(dir, "h", file), "utf8").trim().split("\n").at(-1));
		assert.deepEqual([last.run, last.runner, last.slot, last.queuedSeconds, last.exitCode], ["R93", "ci02", 2, 5, 93]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test(
	"cleanup removes run history days older than 30 days by the date in their name",
	{ skip: gnuDate ? false : "no GNU date here; the test machines have it" },
	() => {
		assert.equal(HISTORY_DAYS, 30);
		const line = pruneScript()
			.split("\n")
			.find((each) => each.startsWith("hcut="));
		assert.ok(line);
		const dir = mkdtempSync(join(tmpdir(), "run-on-node-history-prune-"));
		try {
			const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
			const names = [`${day(40)}.jsonl`, `${day(31)}.jsonl`, `${day(29)}.jsonl`, `${day(0)}.jsonl`, "notes.txt"];
			for (const name of names) writeFileSync(join(dir, name), "{}\n");
			const result = spawnSync("bash", ["-c", line.replaceAll(HISTORY, dir)], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(readdirSync(dir).sort(), [names[2], names[3], "notes.txt"].sort());
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("the status file reads back runner, install and times", () => {
	assert.deepEqual(parseStatus("runner=ci03\ninstalled=1 prepare_ms=1200\nsuite_ms=900\n"), {
		runner: "ci03",
		installed: "1",
		prepare_ms: "1200",
		suite_ms: "900",
	});
	assert.deepEqual(parseStatus("runner=ci03\ninstalled=0\n"), { runner: "ci03", installed: "0" });
	assert.deepEqual(parseStatus(""), {});
});

test("the --record file is written whole: a new file renamed over the old one, never rewritten in place, no temp left", () => {
	const dir = mkdtempSync(join(tmpdir(), "run-on-node-record-"));
	try {
		const record = join(dir, "record.json");
		writeWhole(record, "first\n");
		assert.equal(readFileSync(record, "utf8"), "first\n");
		// A reader holding the old file keeps it whole: the new record is another file, renamed over the path.
		const old = join(dir, "old.json");
		linkSync(record, old);
		writeWhole(record, "second\n");
		assert.equal(readFileSync(record, "utf8"), "second\n");
		assert.equal(readFileSync(old, "utf8"), "first\n");
		assert.deepEqual(readdirSync(dir).sort(), ["old.json", "record.json"]);
		// A write that cannot land throws and leaves no temp file: here the path is a folder.
		const folder = join(dir, "folder");
		mkdirSync(folder);
		assert.throws(() => writeWhole(folder, "third\n"));
		assert.deepEqual(readdirSync(dir).sort(), ["folder", "old.json", "record.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("shell quoting survives a round trip through bash", () => {
	for (const value of ["plain", "a b", "it's", "$HOME", "`x`", 'q"uote', "*", ""]) {
		const result = spawnSync("bash", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" });
		assert.equal(result.stdout, value);
	}
});

test("include rules are anchored and refuse wildcard names", () => {
	assert.deepEqual(includeRules(["a/b.txt", ".github/x.yml"]), ["+ /a/b.txt", "+ /.github/x.yml"]);
	assert.throws(() => includeRules(["routes/[id].ts"]), /wildcard/);
	assert.throws(() => includeRules(["a\nb"]), /wildcard/);
});

test("untracked files that look like secrets are named", () => {
	assert.deepEqual(
		secretLooking([
			".env.local",
			"apps/x/.env",
			"certs/server.pem",
			"deploy/id_ed25519",
			"passwords.private.json",
			".npmrc",
			".envrc",
			"home/.aws/credentials",
			"infra/prod.tfvars",
			"config/staging.env",
			"src/cloud-secret-broker.ts",
			"src/id_utils.ts",
			"scripts/new-test.mjs",
		]),
		[
			".env.local",
			"apps/x/.env",
			"certs/server.pem",
			"deploy/id_ed25519",
			"passwords.private.json",
			".npmrc",
			".envrc",
			"home/.aws/credentials",
			"infra/prod.tfvars",
			"config/staging.env",
		],
	);
});

test("cleanup prunes runs by the UTC time in their name, never by mtime", () => {
	const script = pruneScript()
		.split("\n")
		.filter((line) => line !== laneTidyLine() && line !== tmpTidyLine())
		.join("\n");
	assert.match(script, /date -u -d '-1 day' \+%Y%m%dT%H%M%S/);
	assert.match(script, /\$\{n%%-\*\}" < "\$cutoff"/);
	assert.doesNotMatch(script, /-mmin|-mtime \+1\b/);
	assert.match(script, /sudo -n rm -rf/);
	assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
});

test("cleanup removes worktree copies unused for 3 days, only when no run holds their lock", () => {
	const script = pruneScript();
	assert.match(script, /find \/home\/tester\/trees -maxdepth 1 -name '\*\.lock' -mtime \+2 /);
	assert.match(script, /flock -n "\$l" sudo -n rm -rf -- "\$\{l%\.lock\}"/);
});

function files(root) {
	const out = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else out.push(relative(root, path));
		}
	};
	walk(root);
	return out.sort();
}

test("a shared base copy compares contents: another checkout's same-size, same-mtime file is never reused", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const when = new Date("2026-10-14T21:00:00Z");
		const checkout = (name, bytes) => {
			mkdirSync(join(temporary, name));
			writeFileSync(join(temporary, name, "f.ts"), bytes);
			utimesSync(join(temporary, name, "f.ts"), when, when);
			return join(temporary, name);
		};
		const first = checkout("first", "aaaa\n");
		const second = checkout("second", "bbbb\n");
		const treeDir = join(temporary, "tree");
		const refresh = (runDir, shared) => {
			const line = runScript({ run: "R", runDir, treeDir, shared, files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" })
				.split("\n")
				.find((l) => l.includes("base copy refresh"));
			const result = spawnSync("bash", ["-c", line]);
			assert.equal(result.status, 0, result.stderr?.toString());
		};
		// As copyTree does, without the remote side's locks.
		const upload = (root, runDir) => {
			const options = copyOptions({ treeDir }).filter((option) => !option.startsWith("--rsync-path="));
			const rsync = spawnSync("rsync", ["-a", ...options, `${root}/`, `${runDir}/`]);
			assert.equal(rsync.status, 0, rsync.stderr?.toString());
		};
		mkdirSync(treeDir);
		refresh(first, true);
		assert.equal(readFileSync(join(treeDir, "f.ts"), "utf8"), "aaaa\n");

		upload(second, join(temporary, "run"));
		assert.equal(readFileSync(join(temporary, "run/f.ts"), "utf8"), "bbbb\n");
		refresh(join(temporary, "run"), true);
		assert.equal(readFileSync(join(treeDir, "f.ts"), "utf8"), "bbbb\n");

		// Why: rsync's quick check alone takes the base copy's bytes for the other checkout's file.
		const quick = spawnSync("rsync", ["-a", `--copy-dest=${treeDir}/`, `${first}/`, `${join(temporary, "quick")}/`]);
		assert.equal(quick.status, 0, quick.stderr?.toString());
		assert.equal(readFileSync(join(temporary, "quick/f.ts"), "utf8"), "bbbb\n");
		// Every copy compares contents, so it has the checkout's own bytes. Only the refresh of a checkout's own base copy
		// on the machine keeps the quick check: it holds only that checkout's earlier files.
		upload(first, join(temporary, "copied"));
		assert.equal(readFileSync(join(temporary, "copied/f.ts"), "utf8"), "aaaa\n");
		assert.deepEqual(baseCopyCompare(false), []);
		assert.doesNotMatch(runScript({ run: "R", runDir: "/r", treeDir: "/t", files: 1, copySeconds: 0, install: false, build: false, runCommand: "true" }), /--checksum/);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("a first copy takes what it can from the base copy of the checkout that ran last, and only equal files", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const trees = join(temporary, "trees");
		mkdirSync(trees);
		const seedOf = (treeDir) => {
			const result = spawnSync("bash", ["-c", seedScript(treeDir, trees)], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			return parseSeed(result.stdout);
		};
		const own = join(trees, "own");
		// No other base copy yet, and one that was never refreshed does not count.
		assert.equal(seedOf(own), null);
		const tree = (name, age) => {
			mkdirSync(join(trees, name));
			const lock = join(trees, `${name}.lock`);
			writeFileSync(lock, "");
			const when = new Date(Date.now() - age * 1000);
			utimesSync(lock, when, when);
			return join(trees, name);
		};
		const empty = tree("empty", 0);
		assert.equal(seedOf(own), null);
		// The newest by its lock file, never the checkout's own.
		const old = tree("old", 100);
		writeFileSync(join(old, "package.json"), "{}\n");
		const recent = tree("recent", 50);
		writeFileSync(join(recent, "package.json"), "{}\n");
		assert.equal(seedOf(own), recent);
		assert.equal(seedOf(recent), old);
		assert.equal(seedOf(empty), recent);
		assert.equal(parseSeed(`noise\nseed=${recent}\n`), recent);
		// Only a plain path reaches rsync's remote command line.
		assert.equal(parseSeed("seed=/home/x; rm -rf /\n"), null);

		// Looked for in the run's other parts, then its own base copy, then the seed. Every base copy is read under a shared lock.
		assert.deepEqual(copyOptions({ nearby: ["/runs/p1"], treeDir: "/t/own", seed: "/t/recent" }), [
			"--checksum",
			"--copy-dest=/runs/p1/",
			"--copy-dest=/t/own/",
			"--copy-dest=/t/recent/",
			"--rsync-path=flock -s /t/own.lock flock -s /t/recent.lock rsync",
		]);
		assert.deepEqual(copyOptions({ treeDir: "/t/own" }), ["--checksum", "--copy-dest=/t/own/", "--rsync-path=flock -s /t/own.lock rsync"]);

		// A real copy: an equal file comes from the seed, whatever its time; a same-size, same-time file with other bytes
		// does not; a file the seed lacks is sent.
		const source = join(temporary, "source");
		mkdirSync(source);
		const when = new Date("2026-10-14T21:00:00Z");
		writeFileSync(join(source, "equal.ts"), "same\n");
		writeFileSync(join(source, "other.ts"), "mine\n");
		writeFileSync(join(source, "new.ts"), "new\n");
		utimesSync(join(source, "other.ts"), when, when);
		writeFileSync(join(recent, "equal.ts"), "same\n");
		writeFileSync(join(recent, "other.ts"), "them\n");
		utimesSync(join(recent, "other.ts"), when, when);
		const run = join(temporary, "run");
		const options = copyOptions({ treeDir: own, seed: recent }).filter((option) => !option.startsWith("--rsync-path="));
		const rsync = spawnSync("rsync", ["-a", "--stats", ...options, `${source}/`, `${run}/`], { encoding: "utf8" });
		assert.equal(rsync.status, 0, rsync.stderr);
		assert.equal(readFileSync(join(run, "equal.ts"), "utf8"), "same\n");
		assert.equal(readFileSync(join(run, "other.ts"), "utf8"), "mine\n");
		assert.equal(readFileSync(join(run, "new.ts"), "utf8"), "new\n");
		// Two of the three files were sent: the equal one was copied on the machine.
		assert.match(rsync.stdout, /Number of regular files transferred: 2\b/);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("the copied tree is exactly what git sees, and the digest covers untracked contents", () => {
	const temporary = mkdtempSync(join(tmpdir(), "run-on-node-test-"));
	try {
		const repo = join(temporary, "repo");
		const git = (...args) => assert.equal(spawnSync("git", args, { cwd: repo }).status, 0, args.join(" "));
		mkdirSync(join(repo, "src/deep"), { recursive: true });
		mkdirSync(join(repo, "node_modules/pkg"), { recursive: true });
		git("init", "-q");
		writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.log\n");
		writeFileSync(join(repo, "src/deep/tracked.ts"), "one\n");
		writeFileSync(join(repo, "src/deleted.ts"), "gone soon\n");
		writeFileSync(join(repo, "node_modules/pkg/index.js"), "ignored\n");
		git("add", ".");
		git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "base");
		writeFileSync(join(repo, "src/deep/tracked.ts"), "two\n");
		writeFileSync(join(repo, "src/new-untracked.ts"), "new\n");
		writeFileSync(join(repo, "debug.log"), "ignored\n");
		rmSync(join(repo, "src/deleted.ts"));
		symlinkSync("deep/tracked.ts", join(repo, "src/link.ts"));

		const listed = workingTreeFiles(repo);
		assert.deepEqual(listed.files, [".gitignore", "src/deep/tracked.ts", "src/link.ts", "src/new-untracked.ts"]);
		assert.deepEqual(listed.untracked.sort(), ["src/link.ts", "src/new-untracked.ts"]);

		const before = treeDigest(repo, listed.files);
		writeFileSync(join(repo, "src/new-untracked.ts"), "changed\n");
		assert.notEqual(treeDigest(repo, listed.files), before);

		const rules = join(temporary, "rules");
		writeFileSync(rules, `${includeRules(listed.files).join("\n")}\n+ */\n- *\n`);
		const destination = join(temporary, "copy");
		const rsync = spawnSync("rsync", ["-a", "--prune-empty-dirs", `--filter=merge ${rules}`, `${repo}/`, `${destination}/`]);
		assert.equal(rsync.status, 0, rsync.stderr?.toString());
		assert.deepEqual(files(destination), listed.files);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("cleanup removes lane folders nothing was written in for 7 days, by the real path", () => {
	assert.equal(LANE_FOLDERS, "/home/tester/lanes");
	assert.equal(LANE_IDLE_DAYS, 7);
	const line = laneTidyLine();
	assert.ok(pruneScript().split("\n").includes(line));
	assert.match(line, /^if \[ -z "\$\(find \/home\/tester\/\.lane-tidy -mmin -60 2>\/dev\/null\)" \]; then touch \/home\/tester\/\.lane-tidy; /);
	assert.match(line, /sudo -n test -e "\$d\/\.keep" 2>\/dev\/null && continue;/);
	assert.match(line, /sudo -n find "\$d" \\\( -mmin -10080 -o -cmin -10080 \\\) -print -quit/);
	assert.match(line, /sudo -n rm -rf -- "\$d"; done; fi$/);
	assert.equal(spawnSync("bash", ["-n", "-c", line]).status, 0);
});

const gnuFind = /GNU findutils/.test(spawnSync("find", ["--version"], { encoding: "utf8" }).stdout ?? "");
test("a stale lane goes; a kept, linked, fresh or unreadable one stays", { skip: gnuFind ? false : "no GNU find here; the test machines have it" }, () => {
	const root = mkdtempSync(join(tmpdir(), "run-on-node-lanes-"));
	try {
		const lanes = join(root, "lanes");
		const outside = join(root, "outside");
		mkdirSync(join(lanes, "stale", "deep"), { recursive: true });
		writeFileSync(join(lanes, "stale", "deep", "model.bin"), "x");
		mkdirSync(join(lanes, "kept"));
		writeFileSync(join(lanes, "kept", ".keep"), "");
		writeFileSync(join(lanes, "kept", "data"), "x");
		mkdirSync(outside);
		writeFileSync(join(outside, "precious"), "x");
		symlinkSync(outside, join(lanes, "linked"));
		writeFileSync(join(lanes, "notes.txt"), "x");
		const stamp = join(root, "stamp");
		const tidy = (options) => {
			rmSync(stamp, { force: true });
			const result = spawnSync("bash", ["-c", laneTidyLine({ lanes, sudo: "", stamp, ...options })], { encoding: "utf8" });
			assert.equal(result.stderr, "");
		};
		tidy({ idleMinutes: 60 });
		assert.deepEqual(readdirSync(lanes).sort(), ["kept", "linked", "notes.txt", "stale"]);
		tidy({ idleMinutes: 0, sudo: "/nonexistent/sudo " });
		assert.deepEqual(readdirSync(lanes).sort(), ["kept", "linked", "notes.txt", "stale"]);
		tidy({ idleMinutes: 0 });
		assert.deepEqual(readdirSync(lanes).sort(), ["kept", "linked", "notes.txt"]);
		assert.deepEqual(readdirSync(outside), ["precious"]);
		assert.deepEqual(readdirSync(join(lanes, "kept")).sort(), [".keep", "data"]);
		mkdirSync(join(lanes, "again"));
		writeFileSync(join(lanes, "again", "file"), "x");
		writeFileSync(stamp, "");
		spawnSync("bash", ["-c", laneTidyLine({ lanes, sudo: "", stamp, idleMinutes: 0 })]);
		assert.ok(existsSync(join(lanes, "again")));
		tidy({ idleMinutes: 0, sudo: "env " });
		assert.equal(existsSync(join(lanes, "again")), false);
		rmSync(lanes, { recursive: true });
		tidy({ idleMinutes: 0 });
		assert.equal(existsSync(lanes), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cleanup removes what runner users left in /tmp once nothing in it changed for a day", () => {
	assert.equal(TMP_IDLE_HOURS, 24);
	const line = tmpTidyLine();
	assert.ok(pruneScript().split("\n").includes(line));
	assert.match(line, /^if \[ -z "\$\(find \/home\/tester\/\.tmp-tidy -mmin -60 2>\/dev\/null\)" \]; then touch \/home\/tester\/\.tmp-tidy; /);
	assert.match(line, /sudo -n find \/tmp -mindepth 1 -maxdepth 1 \\\( -type f -o -type d \\\) ! -mmin -1440 ! -cmin -1440 -printf '%u %p\\0' 2>\/dev\/null \| while /);
	assert.match(line, /case " ci01 ci02 [ci0-9 ]+ ci16 " in \*" \$\{e%% \*\} "\*\) ;; \*\) continue ;; esac; p=\$\{e#\* \};/);
	assert.match(line, /recent=\$\(sudo -n find "\$p" \\\( -mmin -1440 -o -cmin -1440 \\\) -print -quit 2>\/dev\/null\) \|\| continue;/);
	assert.match(line, /\[ -z "\$recent" \] && sudo -n rm -rf -- "\$p"; done; fi$/);
	assert.equal(spawnSync("bash", ["-n", "-c", line]).status, 0);
});

test("a runner's stale temp file or folder goes; a fresh one, another owner's, a pipe and one that cannot be read stay", { skip: gnuFind ? false : "no GNU find here; the test machines have it" }, () => {
	const root = mkdtempSync(join(tmpdir(), "run-on-node-tmp-"));
	try {
		const tmp = join(root, "tmp");
		mkdirSync(join(tmp, "left by a run", "client"), { recursive: true });
		writeFileSync(join(tmp, "left by a run", "client", "cache.bin"), "x");
		writeFileSync(join(tmp, "left.log"), "x");
		writeFileSync(join(root, "precious"), "x");
		const stamp = join(root, "stamp");
		const me = userInfo().username;
		const tidy = (options) => {
			rmSync(stamp, { force: true });
			const line = tmpTidyLine({ tmp, owners: [`${me}-other`, me], sudo: "", stamp, ...options });
			const result = spawnSync("bash", ["-c", line], { encoding: "utf8" });
			assert.equal(result.stderr, "");
		};
		tidy({ idleMinutes: 60 });
		assert.deepEqual(readdirSync(tmp).sort(), ["left by a run", "left.log"]);
		tidy({ idleMinutes: 0, owners: [`${me}-other`, `other-${me}`] });
		assert.deepEqual(readdirSync(tmp).sort(), ["left by a run", "left.log"]);
		tidy({ idleMinutes: 0, sudo: "/nonexistent/sudo " });
		assert.deepEqual(readdirSync(tmp).sort(), ["left by a run", "left.log"]);
		assert.equal(spawnSync("mkfifo", [join(tmp, "pipe")]).status, 0);
		mkdirSync(join(tmp, "locked", "inner"), { recursive: true });
		chmodSync(join(tmp, "locked", "inner"), 0o000);
		const kept = process.getuid() === 0 ? ["pipe"] : ["locked", "pipe"];
		tidy({ idleMinutes: 0 });
		assert.deepEqual(readdirSync(tmp).sort(), kept);
		assert.deepEqual(readdirSync(root).sort(), ["precious", "stamp", "tmp"]);
		rmSync(join(tmp, "pipe"));
		if (kept.includes("locked")) {
			chmodSync(join(tmp, "locked", "inner"), 0o755);
			tidy({ idleMinutes: 0 });
			assert.deepEqual(readdirSync(tmp), []);
		}
		writeFileSync(join(tmp, "new.log"), "x");
		spawnSync("bash", ["-c", tmpTidyLine({ tmp, owners: [me], idleMinutes: 0, sudo: "", stamp })]);
		assert.deepEqual(readdirSync(tmp), ["new.log"]);
	} finally {
		if (existsSync(join(root, "tmp", "locked", "inner"))) chmodSync(join(root, "tmp", "locked", "inner"), 0o755);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a machine short of disk ranks after every machine with room, in every lane, and the probe line says so", () => {
	assert.equal(LOW_DISK_MIB, 15 * 1024);
	const idle = (name) => ({ name, busy: 0, waiting: 0, quickBusy: 0, quickWaiting: 0, arriving: 0, frontWaiting: 0, closed: false, setUp: true, cpus: 10, load: 0.1 });
	const names = (probes, quick, front) => rankMachines(probes, false, quick, front).map((probe) => probe.name);
	const short = [{ ...idle("node02"), diskMiB: LOW_DISK_MIB - 1 }, { ...idle("node01"), busy: 5, waiting: 6, quickBusy: 2, quickWaiting: 4, diskMiB: 70_000 }];
	assert.deepEqual(names(short, false, false), ["node01", "node02"]);
	assert.deepEqual(names(short, true, false), ["node01", "node02"]);
	assert.deepEqual(names(short, false, true), ["node01", "node02"]);
	assert.deepEqual(names([{ ...idle("node02"), diskMiB: LOW_DISK_MIB }, { ...idle("node01"), diskMiB: 70_000 }], false, false), ["node02", "node01"]);
	assert.deepEqual(names([{ ...idle("node02"), diskMiB: null }, { ...idle("node01"), busy: 1 }], false, false), ["node02", "node01"]);
	assert.deepEqual(rankMachines(short, true, false).map((probe) => probe.name), ["node01", "node02"]);
	assert.equal(describeProbes([{ ...idle("node02"), diskMiB: 5600 }]), "node02 0/5 slots busy, 0 waiting, quick 0/2, only 5.5 GiB disk free");
	assert.equal(describeProbes([{ ...idle("node02"), diskMiB: 70_000 }]), "node02 0/5 slots busy, 0 waiting, quick 0/2");
});

test("release-check parses --from-release and rejects invalid combinations", () => {
	const parsed = parseArgs(["--from-release", "bd48f5e9e", "release-check"]);
	assert.equal(parsed.suite, "release-check");
	assert.equal(parsed.fromRelease, "bd48f5e9e");
	assert.equal(parsed.base, "origin/master");
	assert.throws(() => parseArgs(["--from-release", "bd48f5e9e", "changed"]), /--from-release is for release-check/);
	assert.throws(() => parseArgs(["--quick", "release-check"]), /--quick is for one short command, not for changed/);
});

test("pruneScript reaps orphaned cdgateway/qext containers and diskTidyLine parses cleanly", () => {
	const script = pruneScript();
	assert.equal(spawnSync("bash", ["-n", "-c", script]).status, 0);
	assert.match(script, /--filter name=\^cdgateway-/);
	assert.match(script, /--filter name=\^qext-/);
	assert.match(script, /docker volume prune -f/);
	const tidy = diskTidyLine();
	assert.match(tidy, /date -u -d '-2 hours' \+%Y%m%dT%H%M%S/);
	assert.match(tidy, /date -u -d '-30 minutes' \+%Y%m%dT%H%M%S/);
	assert.match(tidy, /docker builder prune -f --filter until=1h/);
	assert.equal(spawnSync("bash", ["-n", "-c", tidy]).status, 0);
});

test("effectiveParts defaults large changed plans to 2 parts across healthy open machines while honoring overrides", () => {
	const idle = (name, extra = {}) => ({
		name,
		busy: 0,
		waiting: 0,
		quickBusy: 0,
		quickWaiting: 0,
		arriving: 0,
		frontWaiting: 0,
		keptBusy: 0,
		extraBusy: 0,
		closed: false,
		setUp: true,
		cpus: 10,
		diskMiB: 50_000,
		load: 0.1,
		...extra,
	});
	const probes = [idle("node02"), idle("node01")];
	const ranked = [{ name: "node02" }, { name: "node01" }];
	const bigPlan = {
		steps: [
			{ name: "lint", commands: [], alone: ["true"], seconds: 0, cores: 1 },
			{ name: "hosted-db", commands: ["true"], seconds: 100, cores: 2 },
			{ name: "runtime-1", commands: ["true"], seconds: AUTO_PARTS_MIN_WORK, cores: 1 },
		],
	};
	const smallPlan = {
		steps: [
			{ name: "web-1", commands: ["true"], seconds: 35, cores: 1.5 },
			{ name: "web-2", commands: ["true"], seconds: 35, cores: 1.5 },
		],
	};
	assert.equal(effectiveParts({ requestedParts: null, explicitMachine: false, plan: bigPlan, probes, ranked }), 2);
	assert.equal(effectiveParts({ requestedParts: 1, explicitMachine: false, plan: bigPlan, probes, ranked }), 1);
	assert.equal(effectiveParts({ requestedParts: null, explicitMachine: true, plan: bigPlan, probes, ranked }), 1);
	assert.equal(effectiveParts({ requestedParts: null, explicitMachine: false, plan: smallPlan, probes, ranked }), 1);
	assert.equal(effectiveParts({ requestedParts: 2, explicitMachine: false, plan: smallPlan, probes, ranked }), 2);
	assert.equal(
		effectiveParts({
			requestedParts: null,
			explicitMachine: false,
			plan: bigPlan,
			probes: [idle("node02", { diskMiB: LOW_DISK_MIB - 1 }), idle("node01")],
			ranked,
		}),
		1,
	);
	assert.equal(
		effectiveParts({
			requestedParts: null,
			explicitMachine: false,
			plan: bigPlan,
			probes: [idle("node02", { busy: 4 }), idle("node01")],
			ranked,
		}),
		1,
	);
	assert.equal(effectiveParts({ requestedParts: null, explicitMachine: false, plan: null, probes, ranked }), 1);
});

test("vmNameForMachine and shouldWakeStoppedMachines identify wakeable sleeping VMs only when needed", () => {
	assert.equal(vmNameForMachine({ name: "node02" }), "qorpera-testvm-node02");
	assert.equal(vmNameForMachine({ name: "bad name!" }), null);
	const idle = (name, extra = {}) => ({
		name,
		busy: 0,
		waiting: 0,
		quickBusy: 0,
		quickWaiting: 0,
		arriving: 0,
		frontWaiting: 0,
		closed: false,
		setUp: true,
		cpus: 10,
		load: 0.1,
		...extra,
	});
	const down = (name) => ({ name, unreachable: "connect failed" });
	assert.deepEqual(shouldWakeStoppedMachines([idle("node01"), down("node02")]), []);
	assert.deepEqual(shouldWakeStoppedMachines([idle("node01", { busy: 4 }), down("node02")]), ["node02"]);
	assert.deepEqual(shouldWakeStoppedMachines([down("node01"), down("node02")]), ["node01", "node02"]);
	assert.deepEqual(shouldWakeStoppedMachines([down("node02")], { explicitMachine: true }), ["node02"]);
});

test("auto-wake only wakes caretaker-slept VMs with matching jump-host marker and never manually stopped VMs", () => {
	const queryScript = buildWakeQueryScript("qorpera-testvm-node02");
	const startScript = buildWakeStartScript("qorpera-testvm-node02");
	const clearMarkerScript = buildClearSleepMarkerScript("qorpera-testvm-node02");
	assert.equal(spawnSync("bash", ["-n", "-c", queryScript]).status, 0);
	assert.equal(spawnSync("bash", ["-n", "-c", startScript]).status, 0);
	assert.equal(spawnSync("bash", ["-n", "-c", clearMarkerScript]).status, 0);
	assert.doesNotMatch(queryScript, /lxc config set/);
	assert.doesNotMatch(startScript, /lxc config set/);
	assert.doesNotMatch(startScript, /rm -f/);

	const caretakerSlept = parseWakeQueryOutput(
		"status=Stopped\nlast_used_at=2026-11-22T18:00:00Z\nsleep_marker=2026-11-22T18:00:00Z\n",
	);
	assert.equal(isCaretakerSleeping(caretakerSlept), true);

	const manuallyStopped = parseWakeQueryOutput("status=Stopped\nlast_used_at=2026-11-22T18:00:00Z\nsleep_marker=\n");
	assert.equal(isCaretakerSleeping(manuallyStopped), false);

	const operatorRestartedThenStopped = parseWakeQueryOutput(
		"status=Stopped\nlast_used_at=2026-11-22T19:00:00Z\nsleep_marker=2026-11-22T18:00:00Z\n",
	);
	assert.equal(isCaretakerSleeping(operatorRestartedThenStopped), false);

	const running = parseWakeQueryOutput("status=Running\nlast_used_at=2026-11-22T18:00:00Z\nsleep_marker=2026-11-22T18:00:00Z\n");
	assert.equal(isCaretakerSleeping(running), false);

	const closeScript = buildCloseForSleepScript();
	const clearScript = buildClearCaretakerCloseScript();
	assert.equal(spawnSync("bash", ["-n", "-c", closeScript]).status, 0);
	assert.equal(spawnSync("bash", ["-n", "-c", clearScript]).status, 0);
	assert.match(closeScript, /noclobber/);
	assert.match(clearScript, new RegExp(CARETAKER_CLOSE_REASON));
});

test("gateway flags and environment resolution control ops-gateway dispatch", () => {
	const explicit = parseArgs(["--gateway", "https://ops.qorpera.com/", "hosted-db", "--", "--only", "810"]);
	assert.equal(explicit.gateway, "https://ops.qorpera.com");
	assert.equal(explicit.noGateway, false);
	assert.deepEqual(explicit.extraArgs, ["--only", "810"]);
	assert.deepEqual(resolveGatewaySettings(explicit, { QORPERA_OPS_GATEWAY_TOKEN: "tok" }), {
		url: "https://ops.qorpera.com",
		token: "tok",
	});

	const disabled = parseArgs(["--no-gateway", "changed"]);
	assert.equal(disabled.noGateway, true);
	assert.equal(
		resolveGatewaySettings(disabled, {
			QORPERA_OPS_GATEWAY_URL: "https://ops.qorpera.com",
			QORPERA_OPS_GATEWAY_TOKEN: "tok",
		}),
		null,
	);

	const fromEnv = parseArgs(["changed"]);
	assert.deepEqual(
		resolveGatewaySettings(fromEnv, {
			OPS_GATEWAY_URL: "https://ops.qorpera.com",
			OPS_GATEWAY_TOKEN: "tok1",
		}),
		{ url: "https://ops.qorpera.com", token: "tok1" },
	);
	assert.deepEqual(
		resolveGatewaySettings(fromEnv, {
			QORPERA_OPS_GATEWAY_URL: "https://ops.qorpera.com",
			QORPERA_OPS_GATEWAY_TOKEN: "tok2",
		}),
		{ url: "https://ops.qorpera.com", token: "tok2" },
	);
	assert.equal(resolveGatewaySettings(fromEnv, {}), null);
	assert.throws(() => parseArgs(["--gateway", "ftp://bad.example", "changed"]), /Invalid --gateway/);
	assert.throws(() => parseArgs(["--gateway", "http://ops.qorpera.com", "changed"]), /https required/);
	assert.equal(parseArgs(["--gateway", "http://127.0.0.1:8890", "changed"]).gateway, "http://127.0.0.1:8890");
	assert.throws(
		() => resolveGatewaySettings(fromEnv, { OPS_GATEWAY_URL: "http://ops.qorpera.com", OPS_GATEWAY_TOKEN: "tok" }),
		/https required/,
	);
});
