import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	ALL_STARTED,
	beside,
	describePlan,
	LONG_STEP_LIMIT_SECONDS,
	parallelCommands,
	planChanged,
	planReleaseCheck,
	planScript,
	RUNNER_ORCHESTRATOR_WAITING,
	RUNTIME_WAITING,
	SIDE_BY_SIDE,
	STEP_LIMIT_SECONDS,
	STEPS,
	STOP,
	splitPlan,
	USING,
} from "./run-on-node-plan.mjs";
import { POSTGRES_IMAGE } from "./test-hosted-db.mjs";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);

/** Step names as a sorted set: the tests check which steps run; STEPS fixes their order. */
const names = (files) => planChanged(files).steps.map((step) => step.name).sort();
const set = (list) => [...list].sort();
const ALWAYS = ["lint", "typecheck", "checks"];
const WEB = ["web-1", "web-2"];
const RUNTIME = ["runtime-1", "runtime-2"];
const BASELINE = [...ALWAYS, "cloud-client", ...RUNTIME, "scripts"];
/** runner-orchestrator's tests run in two halves, a step each. */
const RUNNER_ORCHESTRATOR = ["runner-orchestrator-1", "runner-orchestrator-2"];
/** These tests run inside run-on-node's own side-by-side runs, which set QORPERA_RUN_CORES_FILE: a script under test
 * gets only the file its test gives it. */
const env = (coresFile) => {
	const { QORPERA_RUN_CORES_FILE: _, ...rest } = process.env;
	return coresFile ? { ...rest, QORPERA_RUN_CORES_FILE: coresFile } : rest;
};
/** The most cores in use at once, from the start and end events the steps logged. */
const mostCores = (events, cores) => {
	let used = 0;
	let most = 0;
	for (const event of events) {
		const [kind, name] = event.split(" ");
		used += kind === "start" ? cores[name] : -cores[name];
		most = Math.max(most, used);
	}
	assert.equal(used, 0);
	return most;
};

test("documentation and the switched-off workflows run nothing", () => {
	const plan = planChanged(["README.md", "deploy/test-machine/README.md", "docs-audit/x.txt", ".github/workflows/web-client.yml"]);
	assert.deepEqual([plan.full, plan.steps.length], [false, 0]);
	assert.match(describePlan(plan, "origin/master").join("\n"), /nothing to run/);
	for (const embedded of ["packages/runtime/skills/identity-studio/SKILL.md", "packages/runtime/kits/model/KIT.md"]) {
		const embeddedPlan = planChanged([embedded]);
		assert.ok(embeddedPlan.steps.some((step) => step.name === "runtime-2"), embedded);
	}
});

test("a web-only change runs the always-on checks and the web client, including its release build", () => {
	const plan = planChanged(["packages/web/src/app/rail.tsx", "packages/web/test/rail.test.tsx"]);
	assert.deepEqual(plan.steps.map((step) => step.name), [...ALWAYS, ...WEB]);
	assert.equal(plan.build, true);
	const step = plan.steps.find((candidate) => candidate.name === "web-1");
	const web = [...step.commands, ...step.alone].join("\n");
	assert.match(web, /typecheck --workspace packages\/web/);
	assert.match(step.alone.join("\n"), /git init -q[^]*build\.mjs --release/);
	assert.doesNotMatch(step.commands.join("\n"), /git init|build\.mjs --release/);
	assert.match(web, /git init -q && printf '\*\\n' >>\.git\/info\/exclude && git .*commit --allow-empty -qm snapshot/);
	assert.match(web, /QORPERA_WEB_CONFIG_JSON='\{"projectUrl"[^']+' node packages\/web\/scripts\/build\.mjs --release; built=\$\?; rm -rf \.git; exit \$built/);
	assert.deepEqual(plan.steps.find((candidate) => candidate.name === "web-2").alone, []);
});

test("anything that is not web-only also runs runtime, cloud-client and every script test (the old release train)", () => {
	assert.deepEqual(names(["packages/web/src/cloud/email-drafts.ts"]), set([...BASELINE, ...WEB, "hosted-db"]));
	// A migration reaches runtime tests that read the migrations directory, and the vocabulary script test.
	assert.deepEqual(names(["supabase/migrations/20260929010000_x.sql"]), set([...BASELINE, "hosted-db", "folder-core-load"]));
	// Installer pins: runner-orchestrator sources rebuild packages whose sha256 the deploy scripts pin.
	assert.deepEqual(names(["packages/runner-orchestrator/src/lxd-provider.ts"]), set([
		...BASELINE,
		...RUNNER_ORCHESTRATOR,
		"deploy-node",
	]));
	assert.deepEqual(names(["packages/runtime/test/cloud-coding-executor.test.ts"]), set(BASELINE));
	assert.deepEqual(names(["packages/cloud-client/src/node/cloud-object-store.ts"]), set([...BASELINE, ...WEB, ...RUNNER_ORCHESTRATOR]));
	const scripts = STEPS.find((step) => step.name === "scripts").commands.join(" ");
	assert.match(scripts, /node --test scripts\/\*\.test\.mjs/);
});

test("deploy, function and SQL-input paths reach the tests that read them", () => {
	assert.deepEqual(names(["deploy/machine/desktop-look"]), set([
		...BASELINE,
		...RUNNER_ORCHESTRATOR,
		"deploy-node",
	]));
	assert.deepEqual(names(["deploy/node-agent/qorpera-node-launch.py"]), set([...BASELINE, ...RUNNER_ORCHESTRATOR, "deploy-node"]));
	for (const file of [
		"deploy/company-data/gateway/gateway.mjs",
		"deploy/sites/sites-route.mjs",
		"deploy/test-machine/guest-setup.sh",
	]) {
		assert.ok(names([file]).includes("deploy-node"), file);
		for (const half of RUNNER_ORCHESTRATOR) assert.ok(!names([file]).includes(half), `${file} ${half}`);
	}
	// Files runner-orchestrator tests read outside its package (review round 2).
	for (const file of [
		"deploy/coding-worker/qorpera-coding-executor.service",
		"packages/runtime/test/fixtures/test-ca.crt",
		"packages/runtime/test/fixtures/native-tool-authority-fixture.ts",
		"packages/runtime/src/cloud-identity-recovery-filesystems.ts",
		"packages/cloud-client/src/node/native-account-refresh.ts",
	])
		for (const half of RUNNER_ORCHESTRATOR) assert.ok(names([file]).includes(half), `${file} ${half}`);
	assert.deepEqual(names(["deploy/first-node/install.sh"]), set([...BASELINE, ...RUNNER_ORCHESTRATOR, "deploy-node", "deploy-shell"]));
	assert.deepEqual(names(["supabase/functions/mail-outbox/mail-outbox.ts"]), set([...BASELINE, ...WEB, "functions"]));
	const functions = STEPS.find((step) => step.name === "functions").commands.join(" ");
	assert.match(functions, /runner-orchestrator\/runner-orchestrator\.test\.ts/);
	assert.match(functions, /event-intake\/event-intake\.test\.ts/);
	assert.match(functions, /mail-intake\/mail-intake\.test\.ts/);
	assert.match(functions, /mail-outbox\/mail-outbox\.test\.ts/);
	assert.match(functions, /runner-control\/runner-control\.test\.ts/);
	assert.match(functions, /site-serve\/site-serve\.test\.ts/);
	assert.ok(names(["scripts/test-runtime-node-capacity-cases.mjs"]).includes("hosted-db"));
	// The folder service's shapes script and the parsers it checks against SQL.
	for (const file of [
		"scripts/test-folder-service-core-shapes.mjs",
		"packages/object-gateway/src/folder-service/core.ts",
		"packages/object-gateway/src/folder-service/view-tree.ts",
	])
		assert.ok(names([file]).includes("hosted-db"), file);
	// The folder core's acceptance script (F3-3c): the folder service's write path and the gateway parts it puts through.
	for (const file of [
		"scripts/test-folder-core-acceptance.mjs",
		"packages/object-gateway/src/folder-service/https-request.ts",
		"packages/object-gateway/src/folder-service/service.ts",
		"packages/object-gateway/src/folder-service/staging.ts",
		"packages/object-gateway/src/folder-service/mounts.ts",
		"packages/object-gateway/src/folder-service/machines.ts",
		"packages/object-gateway/src/folder-service/plan.ts",
		"packages/object-gateway/src/folder-service/pending.ts",
		"packages/object-gateway/src/folder-service/protocol.ts",
		"packages/object-gateway/src/folder-service/objects.ts",
		"packages/object-gateway/src/folder-service/search.ts",
		"packages/object-gateway/src/service.ts",
		"packages/object-gateway/src/supabase-authority.ts",
		"packages/object-gateway/src/supabase-headers.ts",
		"packages/object-gateway/src/folder-service-objects.ts",
		"packages/object-gateway/src/folder-objects.ts",
		"packages/object-gateway/src/member-folder-commits.ts",
	])
		assert.ok(names([file]).includes("hosted-db"), file);
	for (const file of ["packages/object-gateway/src/folder-service/server.ts", "packages/object-gateway/src/folder-service/cli.ts"])
		assert.ok(!names([file]).includes("hosted-db"), file);
	// The rolling update rehearsal and the packets it runs.
	for (const file of ["scripts/test-runtime-roll.mjs", "scripts/runtime-roll.mjs"]) assert.ok(names([file]).includes("hosted-db"), file);
	// The folder key script and the key it checks against the core's (a contracts change runs every step).
	for (const file of ["scripts/test-folder-key.mjs", "packages/contracts/src/folder-key.ts"])
		assert.ok(names([file]).includes("hosted-db"), file);
	assert.ok(!names(["packages/runtime/test/fixtures/native-tool-authority-fixture.ts"]).includes("hosted-db"));
	assert.equal(STEPS.find((step) => step.name === "hosted-db").build, true);
});

test("a migration, the folder load test or its fixture puts one folder-v2 company under load", () => {
	for (const file of [
		"supabase/migrations/20260928339380_company_fence_shared_readers.sql",
		"scripts/load-folder-core.mjs",
		"scripts/load-folder-core.sql",
		"supabase/tests/648_folder_core_run_fence_concurrency.test.sql",
	])
		assert.ok(names([file]).includes("folder-core-load"), file);
	assert.ok(!names(["supabase/tests/850_folder_core_vault_lock_order.test.sql"]).includes("folder-core-load"));
	assert.ok(!names(["packages/runtime/src/cloud-company-path-control.ts"]).includes("folder-core-load"));
	const load = STEPS.find((step) => step.name === "folder-core-load").commands.join(" ");
	assert.equal(load, "node scripts/load-folder-core.mjs --runs 16 --seconds 30 --big-paths 5000 --check");
});

test("the folder program runs its own step (scripts/folder-program-step.mjs, tested in its own file)", () => {
	const plan = planChanged(["crates/qorpera-folder/src/mount.rs", "crates/qorpera-folder/Cargo.lock"]);
	assert.equal(plan.full, false);
	assert.ok(names(["crates/qorpera-folder/src/mount.rs"]).includes("folder-program"));
	assert.ok(!names(["packages/object-gateway/src/cli.ts"]).includes("folder-program"));
	assert.deepEqual(STEPS.find((step) => step.name === "folder-program").commands, ["node scripts/folder-program-step.mjs"]);
	// A changed build record is checked against a build of today's source.
	assert.ok(names(["deploy/folder-service/folder-program-linux-x64.json"]).includes("folder-program"));
	assert.ok(names(["packages/object-gateway/src/folder-service/service.ts"]).includes("folder-program"));
	for (const file of ["scripts/folder-program-step.mjs", "scripts/folder-program-artifact.mjs"]) assert.ok(names([file]).includes("folder-program"), file);
});

test("the web hosting Rust crates run their own step without triggering folder-program", () => {
	const plan = planChanged(["crates/qorpera-web-router/src/server.rs", "crates/qorpera-app-host/Cargo.lock"]);
	assert.equal(plan.full, false);
	assert.ok(plan.steps.some((step) => step.name === "web-hosting-programs"));
	assert.ok(!plan.steps.some((step) => step.name === "folder-program"));
	assert.deepEqual(STEPS.find((step) => step.name === "web-hosting-programs").commands, ["node scripts/web-hosting-programs-step.mjs"]);
	for (const file of ["scripts/build-web-hosting-programs.mjs", "scripts/web-hosting-programs-step.mjs"])
		assert.ok(names([file]).includes("web-hosting-programs"), file);
});

test("shared configuration and unknown paths run every step, while contracts skips Rust and agent-exit proof", () => {
	for (const file of ["package-lock.json", "packages/runtime/package.json", "tsconfig.json"]) {
		const plan = planChanged([file]);
		assert.equal(plan.full, true, file);
		assert.deepEqual(plan.steps.map((step) => step.name), STEPS.map((step) => step.name), file);
		assert.match(plan.reason, /shared configuration/);
	}
	const contracts = planChanged(["packages/contracts/src/index.ts"]);
	assert.equal(contracts.full, false);
	assert.deepEqual(
		contracts.steps.map((step) => step.name).sort(),
		set([...BASELINE, ...WEB, "contracts", "object-gateway", ...RUNNER_ORCHESTRATOR, "functions", "deploy-node", "hosted-db"]),
	);
	assert.deepEqual(STEPS.find((step) => step.name === "contracts").commands, ["npm test --workspace packages/contracts"]);
	const unknown = planChanged(["new-top-level/tool.ts"]);
	assert.equal(unknown.full, true);
	assert.match(unknown.reason, /no rule knows: new-top-level\/tool\.ts/);
	assert.match(describePlan(unknown, "origin/master")[0], /every step/);
});

test("in parts, every step runs in exactly one part, the heaviest work first to the lightest part, in plan order, the most work first", () => {
	const groupNames = (groups) => groups.map((group) => group.steps.map((step) => step.name));
	const runtime = splitPlan(planChanged(["packages/runtime/src/cloud-identity-recovery-filesystems.ts"]).steps, 2);
	assert.deepEqual(
		runtime.map((group) => group.steps.filter((step) => RUNTIME.includes(step.name)).length),
		[1, 1],
	);
	assert.deepEqual(
		runtime.map((group) => group.steps.filter((step) => RUNNER_ORCHESTRATOR.includes(step.name)).length),
		[1, 1],
	);
	assert.deepEqual(
		runtime.flatMap((group) => group.steps.map((step) => step.name)).sort(),
		set([...BASELINE, ...RUNNER_ORCHESTRATOR]),
	);
	assert.deepEqual(runtime.map((group) => group.build), runtime.map((group) => group.steps.some((step) => step.build)));
	// The full plan in two parts: a half each, and the other steps fill the parts to about the same work, the most first.
	const full = planChanged(["package-lock.json"]).steps;
	const two = splitPlan(full, 2);
	const work = (group) => group.steps.reduce((sum, step) => sum + step.seconds * step.cores, 0);
	assert.deepEqual(two.map((group) => group.steps.filter((step) => RUNNER_ORCHESTRATOR.includes(step.name)).length), [1, 1]);
	assert.ok(work(two[0]) >= work(two[1]) && work(two[0]) - work(two[1]) < (work(two[0]) + work(two[1])) / 20, String(two.map(work)));
	assert.deepEqual(two.map((group) => group.build), two.map((group) => group.steps.some((step) => step.build)));
	assert.deepEqual(groupNames(splitPlan(full, 1)), [full.map((step) => step.name)]);
	assert.equal(splitPlan(full, 1)[0].build, true);
	for (const parts of [2, 3, 5]) {
		const groups = splitPlan(full, parts);
		assert.equal(groups.length, parts);
		assert.ok(groups.every((group) => group.steps.length > 0), String(parts));
		assert.deepEqual(groups.flatMap((group) => group.steps.map((step) => step.name)).sort(), full.map((step) => step.name).sort());
		for (const group of groups)
			assert.deepEqual(group.steps, full.filter((step) => group.steps.includes(step)), "plan order");
	}
	// Work is seconds × cores; at equal work a step goes to the part with the fewest steps, so steps without a measured
	// time spread over the parts. Fewer steps than parts make one part per step.
	const steps = [{ name: "a", seconds: 50, cores: 2 }, { name: "b", seconds: 100, build: true }, { name: "c" }, { name: "d" }, { name: "e" }];
	assert.deepEqual(groupNames(splitPlan(steps, 2)), [
		["a", "c", "e"],
		["b", "d"],
	]);
	assert.deepEqual(splitPlan(steps, 2).map((group) => group.build), [false, true]);
	assert.deepEqual(groupNames(splitPlan(steps.slice(2), 2)), [["c", "e"], ["d"]]);
	assert.deepEqual(groupNames(splitPlan(steps.slice(0, 2), 5)), [["a"], ["b"]]);
	// The part with the most work comes first, though its steps went to it later.
	assert.deepEqual(groupNames(splitPlan([{ name: "a", seconds: 100 }, { name: "b", seconds: 60 }, { name: "c", seconds: 60 }], 2)), [["b", "c"], ["a"]]);
});

test("in parts, the checks' part builds the packages too, though no other step in it needs them", () => {
	// #1133 on master 24b4cb7d5 (pr-loop's run 20261017T010302-83483-ec1fbc8f): a web change that is not web-only put
	// the web and scripts in one part and the checks in the other, which then had no build. check:connector-catalog
	// runs the runtime's TypeScript in Node, which imports @qorpera/contracts' dist: "Cannot find module".
	const files = [
		"packages/web/CHANGELOG.md",
		"packages/web/src/app/application.ts",
		"packages/web/src/app/views/conversation.ts",
		"packages/web/src/app/workspace-actions.ts",
		"packages/web/src/cloud/company-files.ts",
		"packages/web/src/cloud/message-erases.ts",
		"packages/web/src/styles/conversation.css",
		"packages/web/src/ui/danish/conversation.ts",
		"packages/web/test/conversation-ui.test.ts",
		"packages/web/test/message-erases.test.ts",
	];
	const plan = planChanged(files);
	assert.deepEqual(plan.steps.map((step) => step.name), [...ALWAYS, ...WEB, "cloud-client", ...RUNTIME, "scripts"]);
	const parts = splitPlan(plan.steps, 2);
	assert.deepEqual(
		parts.map((part) => part.steps.filter((step) => RUNTIME.includes(step.name)).length),
		[1, 1],
	);
	assert.deepEqual(parts.map((part) => part.build), parts.map((part) => part.steps.some((step) => step.build)));
	// Node imports the built packages for these steps; the other vitest steps (runtime, cloud-client and the rest) read
	// the packages' sources (vitest.base.ts), so a part of only those has no build.
	assert.deepEqual(
		STEPS.filter((step) => step.build).map((step) => step.name),
		["checks", ...WEB, "scripts", ...RUNNER_ORCHESTRATOR, "hosted-db"],
	);
	assert.match(STEPS.find((step) => step.name === "checks").alone.join("\n"), /check:connector-catalog/);
	// The part with the checks builds in 2, 3 or 5 parts: these files, a runtime change and the full plan.
	for (const changed of [files, ["packages/runtime/src/cloud-identity-recovery-filesystems.ts"], ["package-lock.json"]])
		for (const count of [2, 3, 5]) {
			const groups = splitPlan(planChanged(changed).steps, count);
			const checks = groups.find((group) => group.steps.some((step) => step.name === "checks"));
			assert.equal(checks.build, true, `${changed[0]} in ${count} parts`);
		}
});

test("every step runs, a failing command fails its step, and the exit code says so", () => {
	const script = planScript([
		{ name: "first", commands: ["false", "true"] },
		{ name: "second", commands: ["true"] },
	]);
	// The script writes the failed step names into .run-on-node-status in its working directory.
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8" });
		assert.equal(result.status, 1);
		assert.match(result.stdout, /first FAILED/);
		assert.match(result.stdout, /second passed/);
		assert.match(result.stdout, /failed: first/);
		assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=first\n");
		assert.equal(spawnSync("bash", ["-c", planScript([{ name: "ok", commands: ["true"] }])], { cwd }).status, 0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("one step at a time, a step runs its alone commands after its others", () => {
	const script = planScript([{ name: "web", commands: ["echo one"], alone: ["echo two"] }]);
	const result = spawnSync("bash", ["-c", script], { cwd: tmpdir(), encoding: "utf8" });
	assert.equal(result.status, 0);
	assert.match(result.stdout, /^== changed: web\none\ntwo\n== changed: web passed in \d+ s\n== changed: all steps passed\n$/);
	// Every planned step has the fields planScript reads.
	for (const step of planChanged(["package-lock.json"]).steps) {
		assert.ok(Array.isArray(step.commands) && Array.isArray(step.alone), step.name);
		assert.ok(step.commands.length + step.alone.length > 0, step.name);
		assert.ok(step.cores > 0 && step.seconds >= 0, step.name);
		assert.equal(step.width, STEPS.find((known) => known.name === step.name).width ?? null, step.name);
	}
	// The tree-wide checks run alone, so nothing else writes while they read every file.
	for (const name of ["lint", "typecheck", "checks"])
		assert.deepEqual(STEPS.find((step) => step.name === name).commands, [], name);
});

test("side by side: alone parts first and alone, then the rest longest first within the cores, each step's output whole", () => {
	// Each rest part logs its start and end; the alone parts fail if any rest part has started.
	const rest = (name, more) => `echo "start ${name}" >>events; ${more}; s=$?; echo "end ${name}" >>events; exit $s`;
	const steps = [
		{ name: "lint", commands: [], alone: ["echo lint-ran", "[ ! -e events ]"] },
		{ name: "web", commands: [rest("web", "echo web-rest")], alone: ["echo web-alone", "[ ! -e events ]"], cores: 2 },
		{ name: "short", commands: [rest("short", "echo short-done")], seconds: 1 },
		{ name: "long", commands: [rest("long", "sleep 2; echo long-done")], seconds: 100 },
		{ name: "bad", commands: [rest("bad", "sleep 1; echo bad-out; false")], seconds: 50 },
		{ name: "half", commands: [rest("half", "true")], alone: ["false"] },
	];
	const script = planScript(steps, { cores: 2 });
	// The longest first (long, bad, short), then plan order.
	assert.match(script, /^pending="3 4 2 1 5";/m);
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: env() });
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stdout, /== changed: lint\nlint-ran\n== changed: lint passed in \d+ s\n/);
		// web's alone part ran in the first phase, its rest in the second; one block.
		assert.match(result.stdout, /== changed: web\nweb-alone\nweb-rest\n== changed: web passed in \d+ s\n/);
		assert.match(result.stdout, /== changed: bad\nbad-out\n== changed: bad FAILED after \d+ s\n/);
		assert.match(result.stdout, /== changed: long\nlong-done\n== changed: long passed in \d+ s\n/);
		// A failed alone part fails its step; its rest still runs.
		assert.match(result.stdout, /== changed: half\n== changed: half FAILED after \d+ s\n/);
		assert.match(result.stdout, /side by side within 2 cores: at most \d+ tasks of the runner user/);
		assert.equal(result.stdout.match(/^== changed: [a-z]+$/gm).length, steps.length);
		assert.deepEqual(readFileSync(join(cwd, ".run-on-node-status"), "utf8").trim().split("=")[1].split(",").sort(), ["bad", "half"]);
		// Never more than 2 cores at once, yet two at once (long beside bad); web's 2 cores alone.
		const events = readFileSync(join(cwd, "events"), "utf8").trim().split("\n");
		assert.equal(mostCores(events, { web: 2, short: 1, long: 1, bad: 1, half: 1 }), 2);
		assert.equal(events.length, 10);
		// Only a run-on-node run, which reads its slots' cores, marks when every step has started, when its steps start side
		// by side, and the most cores its slots gave (the status file holds the failed steps only).
		assert.equal(existsSync(join(cwd, ALL_STARTED)), false);
		assert.equal(existsSync(join(cwd, SIDE_BY_SIDE)), false);
		assert.equal(existsSync(join(cwd, USING)), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("side by side within the cores the run's slots give it, read again as they grow", () => {
	const rest = (name, more) => `echo "start ${name}" >>events; ${more}; s=$?; echo "end ${name}" >>events; exit $s`;
	// The longest step starts alone in one slot's core, then a second slot frees (the file says 4).
	// Halfway through, it notes what the run says its running steps need (USING): its own core and b, c and d's.
	const grow = `echo "4 7" >"$QORPERA_RUN_CORES_FILE.tmp" && mv -f "$QORPERA_RUN_CORES_FILE.tmp" "$QORPERA_RUN_CORES_FILE"; sleep 2.5; cp ${USING} using-seen; sleep 0.5`;
	// The side-by-side mark comes after the alone parts, before the rest.
	const steps = [
		{ name: "first", commands: [rest("first", `[ -e ${SIDE_BY_SIDE} ] && ${grow}`)], alone: [`[ ! -e ${SIDE_BY_SIDE} ]`], seconds: 100 },
		// b notes it at once: the run tells it as soon as it starts steps, not only after some end.
		...["b", "c", "d", "e"].map((name, i) => ({ name, commands: [rest(name, name === "b" ? `sleep 0.3; cp ${USING} using-early; sleep 3.7` : "sleep 4")], seconds: 50 - i })),
	];
	const cores = { first: 1, b: 1, c: 1, d: 1, e: 1 };
	const script = planScript(steps, { cores: 6 });
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		writeFileSync(join(cwd, "cores"), "1\n");
		const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: env(join(cwd, "cores")) });
		assert.equal(result.status, 0, result.stdout);
		assert.match(result.stdout, /side by side within 6 cores \(at most 4 from its slots\): at most \d+ tasks/);
		const events = readFileSync(join(cwd, "events"), "utf8").trim().split("\n");
		// first alone, then 3 more beside it within the 4 cores, never the 6 asked.
		assert.equal(events[0], "start first");
		assert.equal(events[1].startsWith("start "), true);
		assert.equal(mostCores(events, cores), 4);
		assert.equal(existsSync(join(cwd, ALL_STARTED)), true);
		assert.equal(existsSync(join(cwd, SIDE_BY_SIDE)), true);
		// What its running steps need, in hundredths, how many run, and the generation of the budget they run under (7, the
		// one the grown cores file named; 0 before, where the file held a bare number): four steps of one core halfway, none
		// at the end.
		assert.deepEqual(
			["using-early", "using-seen", USING].map((file) => readFileSync(join(cwd, file), "utf8")),
			["400 4 7\n", "400 4 7\n", "0 0 7\n"],
		);
		// The most cores its slots gave, for the run's record: 4, though it asked for 6.
		assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "slot_cores=4\n");
		// A cores file it cannot read keeps the budget at one core: the steps run one at a time.
		rmSync(join(cwd, "events"));
		rmSync(join(cwd, ALL_STARTED));
		rmSync(join(cwd, SIDE_BY_SIDE));
		rmSync(join(cwd, ".run-on-node-status"));
		const quick = steps.map((step) => ({ ...step, commands: [rest(step.name, "true")] }));
		const missing = spawnSync("bash", ["-c", planScript(quick, { cores: 6 })], { cwd, encoding: "utf8", env: env(join(cwd, "none")) });
		assert.equal(missing.status, 0, missing.stdout);
		assert.match(missing.stdout, /\(at most 1 from its slots\)/);
		assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "slot_cores=0\n");
		assert.equal(mostCores(readFileSync(join(cwd, "events"), "utf8").trim().split("\n"), cores), 1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("side by side: a worker killed, or one that cannot write its result, fails its step and the run still ends", () => {
	const steps = [
		{ name: "fine", commands: ["sleep 2", "echo fine-done"] },
		// Its rest's subshell kills the worker above it (field 4 of /proc/<pid>/stat is the parent).
		{ name: "killed", commands: ['read -r _ _ _ worker _ </proc/$BASHPID/stat', 'kill -9 "$worker"'] },
		// Its result cannot be written: the scheduler's temporary name for it (step 2) is a directory.
		{ name: "lost", commands: ['mkdir "$out/2.end.tmp"', "echo lost-ran"] },
	];
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		// Before workers were reaped, this run never ended.
		const result = spawnSync("bash", ["-c", planScript(steps, { cores: 3 })], { cwd, encoding: "utf8", env: env(), timeout: 30_000 });
		assert.equal(result.signal, null, result.stdout);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stdout, /== changed: fine\nfine-done\n== changed: fine passed in \d+ s\n/);
		assert.match(result.stdout, /== changed: killed\n== changed: killed: its worker ended \(exit 137\) without a result\n== changed: killed FAILED after \d+ s\n/);
		assert.match(result.stdout, /== changed: lost\nlost-ran\n== changed: lost: its worker ended \(exit 1\) without a result\n== changed: lost FAILED after \d+ s\n/);
		assert.deepEqual(readFileSync(join(cwd, ".run-on-node-status"), "utf8").trim().split("=")[1].split(",").sort(), ["killed", "lost"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

/** Whether the process is gone: no longer in /proc, or a zombie nobody has reaped yet. */
function gone(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
	} catch {
		return true;
	}
}

test("fail-fast, one step at a time: the shortest first, and no step starts after a failure or once the stop file is there", () => {
	const steps = [
		{ name: "long", commands: ["echo long-ran"], seconds: 100 },
		{ name: "bad", commands: ["echo bad-ran", "false"], seconds: 5 },
		{ name: "short", commands: ["echo short-ran"], seconds: 1 },
		{ name: "after", commands: ["echo after-ran"], seconds: 50 },
	];
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	const status = join(cwd, ".run-on-node-status");
	try {
		const run = (list) => spawnSync("bash", ["-c", planScript(list, { failFast: true })], { cwd, encoding: "utf8" });
		const failed = run(steps);
		assert.equal(failed.status, 1, failed.stdout);
		assert.match(
			failed.stdout,
			/^== changed: short\nshort-ran\n== changed: short passed in \d+ s\n== changed: bad\nbad-ran\n== changed: bad FAILED after \d+ s\n== changed: failed: bad\n== changed: stopped \(--fail-fast\): after long\n$/,
		);
		assert.equal(readFileSync(status, "utf8"), "failed_steps=bad\nstopped_steps=after,long\n");
		// Another part failed: no step starts.
		rmSync(status);
		const fine = steps.filter((step) => step.name !== "bad");
		writeFileSync(join(cwd, STOP), "");
		const stopped = run(fine);
		assert.equal(stopped.status, 1, stopped.stdout);
		assert.equal(stopped.stdout, "== changed: stopped (--fail-fast): short after long\n");
		assert.equal(readFileSync(status, "utf8"), "failed_steps=\nstopped_steps=short,after,long\n");
		rmSync(status);
		rmSync(join(cwd, STOP));
		const passed = run(fine);
		assert.equal(passed.status, 0, passed.stdout);
		assert.match(passed.stdout, /short-ran\n[^]*after-ran\n[^]*long-ran\n[^]*== changed: all steps passed\n$/);
		assert.equal(existsSync(status), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("fail-fast side by side: a failure ends the running steps' whole process trees and their containers, and starts no more", () => {
	const bin = mkdtempSync(join(tmpdir(), "plan-docker-"));
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		// A stand-in docker lists, until removed: a container named after the stopped step's grandchild, one named after
		// another process, one binding a path in the run's directory and one binding a directory whose name only starts
		// like it. It logs what it is asked to remove. (bash starts in the physical directory.)
		standInDocker(bin, cwd);
		const steps = [
			// A child that starts a grandchild, both waiting; the step waits for the child.
			{ name: "slow", commands: ["sh -c 'sleep 60 & echo $! >grandchild.pid; wait' & echo $! >child.pid; wait"], seconds: 100 },
			{ name: "bad", commands: ["until [ -e grandchild.pid ]; do sleep 0.1; done; echo bad-out; false"], seconds: 50 },
			// No room for it beside the other two (2 cores).
			{ name: "later", commands: ["echo later-ran"], seconds: 1 },
		];
		const started = Date.now();
		const result = spawnSync("bash", ["-c", planScript(steps, { cores: 2, failFast: true })], {
			cwd,
			encoding: "utf8",
			env: { ...env(), PATH: `${bin}:${process.env.PATH}` },
			timeout: 30_000,
		});
		assert.equal(result.status, 1, result.stdout);
		// Long before the 60 s sleep would end.
		assert.ok(Date.now() - started < 20_000, String(Date.now() - started));
		assert.match(result.stdout, /== changed: bad\nbad-out\n== changed: bad FAILED after \d+ s\n== changed: slow stopped after \d+ s \(--fail-fast\)\n/);
		assert.doesNotMatch(result.stdout, /later-ran|== changed: (slow|later)\n/);
		assert.match(result.stdout, /== changed: failed: bad\n== changed: stopped \(--fail-fast\): slow later\n$/);
		assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=bad\nstopped_steps=slow,later\n");
		for (const file of ["child.pid", "grandchild.pid"]) assert.ok(gone(Number(readFileSync(join(cwd, file), "utf8"))), file);
		// Once: the second look, after the trees are gone, finds none of the run's left.
		assert.equal(readFileSync(join(cwd, "docker.log"), "utf8"), "rm -f -v c1 c3\n");
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

const dockerUsable = process.platform === "linux" && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

test("fail-fast side by side on docker: the containers of the stopped steps end with them, and no other", { skip: dockerUsable ? false : "needs Linux with Docker" }, () => {
	// In the repository, which is the run's directory when a run's step runs this test: the containers bind paths in
	// it, so a run that stops that step removes them too.
	const cwd = mkdtempSync(join(repositoryRoot, ".plan-script-"));
	const other = mkdtempSync(join(repositoryRoot, ".plan-other-"));
	const label = `qorpera.plan-test=${process.pid}-${Date.now()}`;
	const listed = () => spawnSync("docker", ["ps", "-aq", "--filter", `label=${label}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
	const container = (args, command) => `docker run --rm --label ${label} --network none ${args} --entrypoint sh ${POSTGRES_IMAGE} -c '${command}'`;
	try {
		// Another run's: it binds a directory beside this run's, and outlives this run.
		const kept = spawnSync("bash", ["-c", container(`--detach -v ${other}:/w:ro`, "sleep 600")], { encoding: "utf8" });
		assert.equal(kept.status, 0, kept.stderr);
		const steps = [
			// folder-program's shape: attached, the run's directory bound, a shell as PID 1 that ignores the TERM the
			// client passes on.
			{ name: "program", commands: [`${container('-v "$PWD:/w:ro"', "sleep 600")} & echo $! >client.pid; wait`], seconds: 100 },
			// hosted-db's: detached, named after the process that started it.
			{ name: "db", commands: [`${container("--detach --name qorpera-hosted-db-$BASHPID-0123abcd", "sleep 600")} && sleep 600`], seconds: 90 },
			// Fails once the three containers run.
			{ name: "bad", commands: [`for _ in $(seq 600); do n=$(docker ps -q --filter label=${label} | wc -l); [ "$n" = 3 ] && break; sleep 0.1; done; echo "up: $n"; false`], seconds: 50 },
		];
		const started = Date.now();
		const result = spawnSync("bash", ["-c", planScript(steps, { cores: 3, failFast: true })], { cwd, encoding: "utf8", env: env(), timeout: 120_000 });
		assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
		assert.match(result.stdout, /== changed: bad\nup: 3\n== changed: bad FAILED after \d+ s\n/);
		assert.match(result.stdout, /== changed: failed: bad\n== changed: stopped \(--fail-fast\): program db\n$/);
		// Long before the 600 s sleeps would end.
		assert.ok(Date.now() - started < 60_000, String(Date.now() - started));
		assert.ok(gone(Number(readFileSync(join(cwd, "client.pid"), "utf8"))), "the docker client");
		assert.deepEqual(listed(), [kept.stdout.trim().slice(0, 12)]);
	} finally {
		const left = listed();
		if (left.length) spawnSync("docker", ["rm", "-f", "-v", ...left], { stdio: "ignore" });
		rmSync(cwd, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });
	}
});

test("fail-fast side by side: an alone part that fails stops the rest at once, and so does the stop file", () => {
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	const status = join(cwd, ".run-on-node-status");
	try {
		const run = (steps) => spawnSync("bash", ["-c", planScript(steps, { cores: 2, failFast: true })], { cwd, encoding: "utf8", env: env(), timeout: 30_000 });
		const alone = [
			{ name: "lint", commands: [], alone: ["echo lint-out", "false"] },
			{ name: "typecheck", commands: [], alone: ["echo typecheck-ran"] },
			{ name: "web", commands: ["echo web-rest"], alone: ["echo web-alone"] },
		];
		const lint = run(alone);
		assert.equal(lint.status, 1, lint.stdout);
		assert.match(lint.stdout, /^== changed: lint\nlint-out\n== changed: lint FAILED after \d+ s\n/);
		assert.doesNotMatch(lint.stdout, /typecheck-ran|web-alone|web-rest/);
		assert.match(lint.stdout, /== changed: failed: lint\n== changed: stopped \(--fail-fast\): typecheck web\n$/);
		assert.equal(readFileSync(status, "utf8"), "failed_steps=lint\nstopped_steps=typecheck,web\n");
		rmSync(status);
		// A step with a rest whose alone part failed fails without running its rest.
		const half = run([{ name: "half", commands: ["echo half-rest"], alone: ["false"] }, ...alone.slice(1)]);
		assert.equal(half.status, 1, half.stdout);
		assert.match(half.stdout, /^== changed: half\n== changed: half FAILED after \d+ s\n/);
		assert.doesNotMatch(half.stdout, /half-rest|typecheck-ran|web-alone|web-rest/);
		assert.equal(readFileSync(status, "utf8"), "failed_steps=half\nstopped_steps=typecheck,web\n");
		rmSync(status);
		// The stop file another part's failure leaves, here made by the running step itself: it stops, and the step
		// waiting for room (2 cores) never starts.
		const stopped = run([
			{ name: "slow", commands: [`touch ${STOP}; sleep 60`], seconds: 100 },
			{ name: "later", commands: ["echo later-ran"], seconds: 1, cores: 2 },
		]);
		assert.equal(stopped.status, 1, stopped.stdout);
		assert.match(stopped.stdout, /^== changed: slow stopped after \d+ s \(--fail-fast\)\n/);
		assert.doesNotMatch(stopped.stdout, /later-ran|failed:/);
		assert.match(stopped.stdout, /== changed: stopped \(--fail-fast\): slow later\n$/);
		assert.equal(readFileSync(status, "utf8"), "failed_steps=\nstopped_steps=slow,later\n");
		rmSync(status);
		// The stop file there from the start: not even an alone part runs.
		const none = run(alone.slice(1));
		assert.equal(none.status, 1, none.stdout);
		assert.doesNotMatch(none.stdout, /typecheck-ran|web-alone|web-rest|failed:/);
		assert.match(none.stdout, /== changed: stopped \(--fail-fast\): typecheck web\n$/);
		assert.equal(readFileSync(status, "utf8"), "failed_steps=\nstopped_steps=typecheck,web\n");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

const SLOWEST_LOGGED_PASS_SECONDS = {
	lint: 12,
	typecheck: 20,
	checks: 20,
	"web-1": 73,
	"web-2": 69,
	contracts: 4,
	"cloud-client": 27,
	"runtime-1": 61,
	"runtime-2": 72,
	scripts: 242,
	"object-gateway": 80,
	"runner-orchestrator-1": 400,
	"runner-orchestrator-2": 507,
	"folder-program": 132,
	"web-hosting-programs": 90,
	functions: 7,
	"deploy-node": 206,
	"deploy-shell": 1,
	"hosted-db": 454,
	"folder-core-load": 166,
};
const AGENT_EXIT_PROOF_OWN_LIMIT_SECONDS = 540;

test("every step has a time limit of at least three times its slowest logged pass, and of at least a quarter of an hour", () => {
	assert.equal(STEP_LIMIT_SECONDS, 15 * 60);
	assert.equal(LONG_STEP_LIMIT_SECONDS, 30 * 60);
	const full = planChanged(["package-lock.json"]).steps;
	assert.deepEqual(full.map((step) => step.name), STEPS.map((step) => step.name));
	const release = planReleaseCheck(["scripts/generate-cloud-runtime-bundle.mjs"]).steps;
	assert.deepEqual(release.slice(-2).map((step) => step.name), ["hosted-db-release", "release-provers"]);
	const everyStep = [...full, ...release];
	for (const name of Object.keys(SLOWEST_LOGGED_PASS_SECONDS)) assert.ok(full.some((step) => step.name === name), name);
	for (const step of everyStep) {
		assert.ok(Number.isInteger(step.limitSeconds) && step.limitSeconds >= STEP_LIMIT_SECONDS, step.name);
		assert.ok(step.limitSeconds >= 3 * (SLOWEST_LOGGED_PASS_SECONDS[step.name] ?? 0), step.name);
	}
	const limitOf = (name) => everyStep.find((step) => step.name === name).limitSeconds;
	assert.ok(limitOf("deploy-agent-exit-proof") > AGENT_EXIT_PROOF_OWN_LIMIT_SECONDS);
	assert.deepEqual(
		everyStep.filter((step) => step.limitSeconds !== STEP_LIMIT_SECONDS).map((step) => [step.name, step.limitSeconds]),
		["runner-orchestrator-1", "runner-orchestrator-2", "hosted-db"].map((name) => [name, LONG_STEP_LIMIT_SECONDS]),
	);
	assert.match(planScript(full, { cores: 6 }), new RegExp(`^limits=\\(${full.map((step) => step.limitSeconds).join(" ")}\\)$`, "m"));
});

const bash = (script, options) =>
	execFileAsync("bash", ["-c", script], { encoding: "utf8", timeout: 120_000, ...options }).then(
		(ended) => ({ status: 0, ...ended }),
		(error) => ({ status: error.code, stdout: error.stdout, stderr: error.stderr }),
	);

function standInDocker(bin, cwd) {
	const here = realpathSync(cwd);
	const inspect = {
		c1: `/qorpera-hosted-db-$(cat '${cwd}/grandchild.pid')-0123abcd`,
		c2: "/qorpera-hosted-db-1-0123abcd",
		c3: `/eager_turing /var/lib/docker/volumes/v/_data ${here}/crates/qorpera-folder`,
		c4: `/other ${here}-other`,
	};
	writeFileSync(
		join(bin, "docker"),
		[
			"#!/bin/sh",
			'case "$1" in',
			`ps) for c in c1 c2 c3 c4; do grep -qx "$c" '${cwd}/removed' 2>/dev/null || echo "$c"; done ;;`,
			`inspect) shift 3; for c in "$@"; do case "$c" in ${Object.entries(inspect).map(([id, rest]) => `${id}) echo "${id} ${rest}" ;;`).join(" ")} esac; done ;;`,
			`rm) echo "$*" >>'${cwd}/docker.log'; shift 3; for c in "$@"; do echo "$c" >>'${cwd}/removed'; done ;;`,
			"esac",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
}

describe("a step's time limit", { concurrency: true }, () => {
	const STUCK_ALONE = "echo lint-out; sleep 600 & echo $! >child.pid; wait";
	const AFTER_LINT = [
		{ name: "typecheck", commands: [], alone: ["echo typecheck-ran"], readOnlyAlone: true },
		{ name: "web", commands: ["echo web-rest"], alone: ["echo web-alone"] },
	];
	const LINT_STOPPED = /^== changed: lint\nlint-out\n== changed: lint: stopped after \d+ s for taking too long \(its limit is 1 s\)\n== changed: lint FAILED after \d+ s\n/m;
	const inRunDirectory = async (check) => {
		const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
		try {
			await check(cwd);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	};

	test("side by side: a step that never ends is stopped past its limit and fails by name, one that ends just inside its limit passes, and the other steps end as they would", () =>
		inRunDirectory(async (cwd) => {
			const steps = [
				{ name: "stuck", commands: ["sh -c 'sleep 600 & echo $! >grandchild.pid; wait' & echo $! >child.pid; echo stuck-out; wait"], limitSeconds: 2, seconds: 100 },
				{ name: "inside", commands: ["from=$(date +%s); until [ $(( $(date +%s) - from )) -ge 5 ]; do sleep 0.05; done; echo inside-done"], limitSeconds: 6, seconds: 90 },
				{ name: "bad", commands: ["echo bad-out", "false"], seconds: 80 },
				{ name: "both", commands: ["echo both-rest"], alone: ["echo both-alone"], seconds: 70 },
				{ name: "waits", commands: ["echo waits-ran"], cores: 3, seconds: 1 },
			];
			const started = Date.now();
			const result = await bash(planScript(steps, { cores: 4 }), { cwd, env: env() });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			assert.ok(Date.now() - started < 30_000, String(Date.now() - started));
			const stopped = /== changed: stuck\nstuck-out\n== changed: stuck: stopped after (\d+) s for taking too long \(its limit is 2 s\)\n== changed: stuck FAILED after \1 s\n/.exec(result.stdout);
			assert.ok(stopped && Number(stopped[1]) > 2 && Number(stopped[1]) <= 5, result.stdout);
			for (const file of ["child.pid", "grandchild.pid"]) assert.ok(gone(Number(readFileSync(join(cwd, file), "utf8"))), file);
			assert.match(result.stdout, /== changed: inside\ninside-done\n== changed: inside passed in \d+ s\n/);
			assert.match(result.stdout, /== changed: bad\nbad-out\n== changed: bad FAILED after \d+ s\n/);
			assert.match(result.stdout, /== changed: both\nboth-alone\nboth-rest\n== changed: both passed in \d+ s\n/);
			assert.match(result.stdout, /== changed: waits\nwaits-ran\n== changed: waits passed in \d+ s\n/);
			assert.ok(result.stdout.indexOf("== changed: waits\n") > result.stdout.indexOf("== changed: stuck FAILED"), result.stdout);
			assert.equal(result.stdout.match(/^== changed: [a-z]+$/gm).length, steps.length);
			assert.match(result.stdout, /== changed: failed: bad stuck\n$/);
			assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=bad,stuck\n");
		}));

	for (const readOnlyAlone of [false, true])
		test(`side by side: an alone part that never ends is stopped past its step's limit, ${readOnlyAlone ? "beside the other read-only ones" : "alone"}, and the run goes on`, () =>
			inRunDirectory(async (cwd) => {
				const steps = [{ name: "lint", commands: [], alone: [STUCK_ALONE], readOnlyAlone, limitSeconds: 1 }, ...AFTER_LINT];
				const result = await bash(planScript(steps, { cores: 2 }), { cwd, env: env() });
				assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
				assert.match(result.stdout, LINT_STOPPED);
				assert.ok(gone(Number(readFileSync(join(cwd, "child.pid"), "utf8"))));
				assert.match(result.stdout, /== changed: typecheck\ntypecheck-ran\n== changed: typecheck passed in \d+ s\n/);
				assert.match(result.stdout, /== changed: web\nweb-alone\nweb-rest\n== changed: web passed in \d+ s\n/);
				assert.match(result.stdout, /== changed: failed: lint\n$/);
				assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=lint\n");
			}));

	test("side by side: a step whose alone part was stopped past its limit is reported once and never starts its rest", () =>
		inRunDirectory(async (cwd) => {
			const steps = [
				{ name: "web", commands: ["touch rest-started; echo web-rest"], alone: ["echo web-alone; sleep 600 & echo $! >child.pid; wait"], limitSeconds: 1, seconds: 100 },
				{ name: "other", commands: ["echo other-ran"], alone: ["echo other-alone"], seconds: 50 },
			];
			const script = planScript(steps, { cores: 2 });
			assert.match(script, /^pending="0 1";/m);
			const result = await bash(script, { cwd, env: env() });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			assert.match(result.stdout, /^== changed: web\nweb-alone\n== changed: web: stopped after \d+ s for taking too long \(its limit is 1 s\)\n== changed: web FAILED after \d+ s\n/);
			assert.equal(result.stdout.match(/stopped after/g).length, 1, result.stdout);
			assert.equal(result.stdout.match(/^== changed: web$/gm).length, 1, result.stdout);
			assert.doesNotMatch(result.stdout, /web-rest/);
			assert.equal(existsSync(join(cwd, "rest-started")), false);
			assert.ok(gone(Number(readFileSync(join(cwd, "child.pid"), "utf8"))));
			assert.match(result.stdout, /== changed: other\nother-alone\nother-ran\n== changed: other passed in \d+ s\n/);
			assert.match(result.stdout, /== changed: failed: web\n$/);
			assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=web\n");
		}));

	test("side by side: a step's limit covers its alone part and its rest together", () =>
		inRunDirectory(async (cwd) => {
			const steps = [{ name: "half", commands: ["echo half-rest; sleep 600"], alone: ["sleep 2.2"], limitSeconds: 3 }];
			const result = await bash(planScript(steps, { cores: 2 }), { cwd, env: env() });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			const total = /== changed: half\nhalf-rest\n== changed: half: stopped after (\d+) s for taking too long \(its limit is 3 s\)\n== changed: half FAILED after \1 s\n/.exec(result.stdout);
			assert.ok(total && Number(total[1]) > 3 && Number(total[1]) <= 5, result.stdout);
		}));

	test("fail-fast side by side: an alone part stopped past its step's limit is a failure, so no other step starts", () =>
		inRunDirectory(async (cwd) => {
			const steps = [{ name: "lint", commands: [], alone: [STUCK_ALONE], limitSeconds: 1 }, ...AFTER_LINT];
			const result = await bash(planScript(steps, { cores: 2, failFast: true }), { cwd, env: env() });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			assert.match(result.stdout, LINT_STOPPED);
			assert.doesNotMatch(result.stdout, /typecheck-ran|web-alone|web-rest/);
			assert.match(result.stdout, /== changed: failed: lint\n== changed: stopped \(--fail-fast\): typecheck web\n$/);
			assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=lint\nstopped_steps=typecheck,web\n");
		}));

	test("one step at a time: a step that never ends is stopped past its limit and fails by name, and the next step runs", () =>
		inRunDirectory(async (cwd) => {
			const steps = [
				{ name: "stuck", commands: ["echo stuck-out; sleep 600 & echo $! >child.pid; wait"], limitSeconds: 1 },
				{ name: "next", commands: ["echo next-ran"], alone: ["echo next-alone"] },
			];
			const result = await bash(planScript(steps), { cwd });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			assert.match(
				result.stdout,
				/^== changed: stuck\nstuck-out\n== changed: stuck: stopped after \d+ s for taking too long \(its limit is 1 s\)\n== changed: stuck FAILED after \d+ s\n== changed: next\nnext-ran\nnext-alone\n== changed: next passed in \d+ s\n== changed: failed: stuck\n$/,
			);
			assert.ok(gone(Number(readFileSync(join(cwd, "child.pid"), "utf8"))));
			assert.equal(readFileSync(join(cwd, ".run-on-node-status"), "utf8"), "failed_steps=stuck\n");
		}));

	test("side by side: a step stopped past its limit loses the containers named after its processes at once, and those that bind the run's directory only once every step has ended", () =>
		inRunDirectory(async (cwd) => {
			const bin = mkdtempSync(join(tmpdir(), "plan-docker-"));
			try {
				standInDocker(bin, cwd);
				const withStandIn = { cwd, env: { ...env(), PATH: `${bin}:${process.env.PATH}` } };
				const steps = [
					{ name: "stuck", commands: ["sh -c 'sleep 600 & echo $! >grandchild.pid; wait' & wait"], limitSeconds: 1, seconds: 100 },
					{ name: "beside", commands: ["until [ -e removed ]; do sleep 0.1; done; sleep 1; echo \"removed while it ran: $(tr '\\n' ' ' <removed)\""], seconds: 50 },
				];
				const result = await bash(planScript(steps, { cores: 2 }), withStandIn);
				assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
				assert.match(result.stdout, /== changed: stuck\n== changed: stuck: stopped after \d+ s for taking too long \(its limit is 1 s\)\n== changed: stuck FAILED after \d+ s\n/);
				assert.match(result.stdout, /== changed: beside\nremoved while it ran: c1 \n== changed: beside passed in \d+ s\n/);
				assert.equal(readFileSync(join(cwd, "docker.log"), "utf8"), "rm -f -v c1\nrm -f -v c3\n");
				rmSync(join(cwd, "docker.log"));
				rmSync(join(cwd, "removed"));
				const healthy = await bash(planScript([{ name: "fine", commands: ["echo fine-ran"] }], { cores: 2 }), withStandIn);
				assert.equal(healthy.status, 0, `${healthy.stdout}\n${healthy.stderr}`);
				assert.equal(existsSync(join(cwd, "docker.log")), false);
			} finally {
				rmSync(bin, { recursive: true, force: true });
			}
		}));

	test("side by side on docker: the containers of a step stopped past its limit end, and a step still running keeps its own", { skip: dockerUsable ? false : "needs Linux with Docker" }, async () => {
		const cwd = mkdtempSync(join(repositoryRoot, ".plan-script-"));
		const label = `qorpera.plan-test=${process.pid}-${Date.now()}-limit`;
		const listed = () => spawnSync("docker", ["ps", "-aq", "--filter", `label=${label}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
		const container = (args, command) => `docker run --rm --label ${label} --network none ${args} --entrypoint sh ${POSTGRES_IMAGE} -c '${command}'`;
		try {
			const steps = [
				{ name: "program", commands: [`${container('-v "$PWD:/w:ro"', "sleep 600")} & echo $! >client.pid; wait`], limitSeconds: 4, seconds: 100 },
				{ name: "db", commands: [`${container("--detach --name qorpera-hosted-db-$BASHPID-0123abcd", "sleep 600")} && sleep 600`], limitSeconds: 4, seconds: 90 },
				{ name: "healthy", commands: [container('-v "$PWD:/w:ro"', "sleep 9; echo healthy-done")], seconds: 80 },
			];
			const started = Date.now();
			const result = await bash(planScript(steps, { cores: 3 }), { cwd, env: env() });
			assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
			assert.ok(Date.now() - started < 60_000, String(Date.now() - started));
			for (const name of ["program", "db"])
				assert.match(result.stdout, new RegExp(`== changed: ${name}: stopped after \\d+ s for taking too long \\(its limit is 4 s\\)\\n== changed: ${name} FAILED after \\d+ s\\n`));
			assert.match(result.stdout, /== changed: healthy\nhealthy-done\n== changed: healthy passed in \d+ s\n/);
			assert.match(result.stdout, /== changed: failed: (program db|db program)\n$/);
			assert.ok(gone(Number(readFileSync(join(cwd, "client.pid"), "utf8"))), "the docker client");
			assert.deepEqual(listed(), []);
		} finally {
			const left = listed();
			if (left.length) spawnSync("docker", ["rm", "-f", "-v", ...left], { stdio: "ignore" });
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

test("side by side: a step's node --test and Go programs fan out within its width, or its cores rounded up; one at a time as before", () => {
	// A stand-in node prints how it was called.
	const bin = mkdtempSync(join(tmpdir(), "plan-node-"));
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		writeFileSync(join(bin, "node"), '#!/bin/sh\necho "node $* GOMAXPROCS=${GOMAXPROCS-unset}"\n', { mode: 0o755 });
		const steps = [
			{
				name: "wide",
				commands: [
					"node --test a.test.mjs b.test.mjs",
					"(cd / && node --test c.test.mjs)",
					"node tool.mjs --test",
					"sh -c 'node --test d.test.mjs'",
				],
				cores: 2.6,
			},
			{ name: "thin", commands: ["node --test e.test.mjs"], cores: 0.25 },
			{ name: "waits", commands: ["node --test f.test.mjs"], cores: 1.5, width: 4 },
		];
		const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
		delete env.GOMAXPROCS;
		const side = spawnSync("bash", ["-c", planScript(steps, { cores: 4 })], { cwd, encoding: "utf8", env });
		assert.equal(side.status, 0, side.stdout);
		// A node --test the step's shell runs, in a subshell too; not another node command, nor one a script starts.
		assert.match(
			side.stdout,
			/== changed: wide\nnode --test --test-concurrency=3 a\.test\.mjs b\.test\.mjs GOMAXPROCS=3\nnode --test --test-concurrency=3 c\.test\.mjs GOMAXPROCS=3\nnode tool\.mjs --test GOMAXPROCS=3\nnode --test d\.test\.mjs GOMAXPROCS=3\n== changed: wide passed/,
		);
		assert.match(side.stdout, /== changed: thin\nnode --test --test-concurrency=1 e\.test\.mjs GOMAXPROCS=1\n== changed: thin passed/);
		// A step that mostly waits runs more files at once than its cores.
		assert.match(side.stdout, /== changed: waits\nnode --test --test-concurrency=4 f\.test\.mjs GOMAXPROCS=4\n== changed: waits passed/);
		const one = spawnSync("bash", ["-c", planScript(steps)], { cwd, encoding: "utf8", env });
		assert.equal(one.status, 0, one.stdout);
		assert.match(one.stdout, /== changed: wide\nnode --test a\.test\.mjs b\.test\.mjs GOMAXPROCS=unset\n/);
		assert.doesNotMatch(one.stdout, /--test-concurrency|GOMAXPROCS=[0-9]/);
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("side by side: a step with workers runs its vitests with that many, unless the run set its own; one at a time as before", () => {
	// A stand-in node prints the vitest workers it was given.
	const bin = mkdtempSync(join(tmpdir(), "plan-node-"));
	const cwd = mkdtempSync(join(tmpdir(), "plan-script-"));
	try {
		writeFileSync(join(bin, "node"), '#!/bin/sh\necho "node $* workers=${VITEST_MAX_WORKERS-unset}"\n', { mode: 0o755 });
		const steps = [
			{ name: "busy", commands: ["node a.mjs", "(cd / && node b.mjs)"], cores: 3, workers: 4 },
			{ name: "plain", commands: ["node c.mjs"], cores: 1 },
		];
		const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, VITEST_MAX_WORKERS: "2" };
		const side = spawnSync("bash", ["-c", planScript(steps, { cores: 4 })], { cwd, encoding: "utf8", env });
		assert.equal(side.status, 0, side.stdout);
		assert.match(side.stdout, /== changed: busy\nnode a\.mjs workers=4\nnode b\.mjs workers=4\n== changed: busy passed/);
		assert.match(side.stdout, /== changed: plain\nnode c\.mjs workers=2\n== changed: plain passed/);
		// A VITEST_MAX_WORKERS the run was given (run-on-node --env) wins.
		const given = spawnSync("bash", ["-c", planScript(steps, { cores: 4, stepWorkers: false })], { cwd, encoding: "utf8", env: { ...env, VITEST_MAX_WORKERS: "3" } });
		assert.equal(given.status, 0, given.stdout);
		assert.match(given.stdout, /== changed: busy\nnode a\.mjs workers=3\nnode b\.mjs workers=3\n== changed: busy passed/);
		const one = spawnSync("bash", ["-c", planScript(steps)], { cwd, encoding: "utf8", env });
		assert.equal(one.status, 0, one.stdout);
		assert.match(one.stdout, /== changed: busy\nnode a\.mjs workers=2\nnode b\.mjs workers=2\n/);
		assert.doesNotMatch(one.stdout, /workers=4/);
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
	const ro = planChanged(["packages/runner-orchestrator/src/cli.ts"]).steps.filter((step) => RUNNER_ORCHESTRATOR.includes(step.name));
	assert.deepEqual(ro.map((step) => [step.name, step.cores, step.workers]), RUNNER_ORCHESTRATOR.map((name) => [name, 2, 4]));
	const webSteps = planChanged(["packages/web/src/x.ts"]).steps.filter((step) => WEB.includes(step.name));
	assert.deepEqual(webSteps.map((step) => [step.name, step.cores, step.workers]), WEB.map((name) => [name, 1.5, 4]));
});

test("deploy-shell fails when any script, not only the last, has a syntax error", () => {
	const root = mkdtempSync(join(tmpdir(), "deploy-shell-"));
	try {
		mkdirSync(join(root, "deploy/a"), { recursive: true });
		writeFileSync(join(root, "deploy/a/broken.sh"), "if then fi\n");
		writeFileSync(join(root, "deploy/z-fine.sh"), "true\n");
		const step = STEPS.find((candidate) => candidate.name === "deploy-shell");
		const result = spawnSync("bash", ["-c", planScript([step])], { cwd: root, encoding: "utf8" });
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stdout, /deploy-shell FAILED/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Every file under `directory`, by its path from `root`, outside node_modules and .git (vitest's default exclude). */
function filesUnder(root, directory = root) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules" || entry.name === ".git") return [];
		const path = join(directory, entry.name);
		return entry.isDirectory() ? filesUnder(root, path) : [relative(root, path)];
	});
}

// Each package whose files that mostly wait run beside the rest of it, by the steps that run them (runner-orchestrator's
// in two halves), with the files that then run on their own, each in a vitest of its own.
for (const [name, stepNames, waiting, alone] of [
	["runner-orchestrator", RUNNER_ORCHESTRATOR, RUNNER_ORCHESTRATOR_WAITING, []],
	["runtime", RUNTIME, RUNTIME_WAITING, ["test/cloud-coding-command-guest.test.ts"]],
]) {
	test(`${name}'s vitest runs together run every test file of the package exactly once`, () => {
		const root = join(repositoryRoot, "packages", name);
		for (const file of [...waiting, ...alone]) {
			assert.ok(existsSync(join(root, file)), file);
			// A plain path, so --exclude's glob matches only that file.
			assert.match(file, /^[a-z0-9/._-]+$/);
		}
		// vitest's default include, which the package's configuration keeps.
		const files = filesUnder(root).filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file));
		assert.ok(files.length > waiting.length + alone.length);
		// These steps, and no other, run the package's vitest.
		const vitests = (step) => [...step.commands, ...step.alone].join("\n").includes(`cd packages/${name} && node ../../node_modules/vitest/`);
		assert.deepEqual(STEPS.filter((step) => vitests({ alone: [], ...step })).map((step) => step.name), stepNames);
		const aloneRuns = [];
		const shares = stepNames.map((stepName, k) => {
			const step = STEPS.find((candidate) => candidate.name === stepName);
			const shard = stepNames.length > 1 ? ` --shard=${k + 1}/${stepNames.length}` : "";
			const sharded = [];
			for (const [, args] of step.commands.join("\n").matchAll(/vitest\/dist\/cli\.js --run([^)]*)\)/g)) {
				const trimmed = args.trim();
				if (alone.includes(trimmed)) {
					assert.equal(k, 0, `${stepName}: alone file ${trimmed} must only run in first half`);
					aloneRuns.push(trimmed);
					continue;
				}
				assert.ok(args.endsWith(shard), `${stepName}: ${args}`);
				const unsharded = args.slice(0, args.length - shard.length);
				assert.doesNotMatch(unsharded, /--shard/);
				sharded.push(unsharded.trim());
			}
			return sharded;
		});
		for (const share of shares) assert.deepEqual(share, shares[0]);
		const runs = [...shares[0], ...aloneRuns];
		// The rest, the files that mostly wait, and each file that runs alone.
		assert.equal(runs.length, 2 + alone.length);
		const rest = runs.find((args) => args.startsWith("--exclude "));
		const excluded = [...rest.matchAll(/--exclude (\S+)/g)].map(([, file]) => file);
		assert.equal(rest, excluded.map((file) => `--exclude ${file}`).join(" "));
		assert.deepEqual(set(excluded), set([...waiting, ...alone]));
		const filtered = runs.filter((args) => args !== rest).map((args) => args.split(" "));
		assert.deepEqual(filtered.map(set), [set(waiting), ...alone.map((file) => [file])]);
		for (const file of files) {
			// --exclude drops the file at that exact path; a filter keeps every file whose path contains it, in lower case.
			const inRest = !excluded.includes(file);
			const inFiltered = filtered.filter((filters) => filters.some((filter) => file.toLowerCase().includes(filter.toLowerCase())));
			assert.equal(Number(inRest) + inFiltered.length, 1, file);
		}
	});

	test(`${name} fails before running anything when a file it runs beside the rest is missing`, () => {
		for (const stepName of stepNames) {
			const step = STEPS.find((candidate) => candidate.name === stepName);
			assert.equal(spawnSync("bash", ["-c", step.commands[0]], { cwd: repositoryRoot }).status, 0);
			const root = mkdtempSync(join(tmpdir(), `${stepName}-waiting-`));
			try {
				mkdirSync(join(root, `packages/${name}/test`), { recursive: true });
				for (const file of waiting.slice(1)) writeFileSync(join(root, `packages/${name}`, file), "");
				const result = spawnSync("bash", ["-c", planScript([step])], { cwd: root, encoding: "utf8" });
				assert.equal(result.status, 1, result.stdout);
				assert.ok(result.stdout.includes(`== ${name}: ${waiting[0]} is missing`), result.stdout);
				assert.ok(result.stdout.includes(`== changed: ${stepName} FAILED`), result.stdout);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});
}

test("beside runs two commands at once, prints the second's output after the first's, and fails when either fails", () => {
	const cwd = mkdtempSync(join(tmpdir(), "plan-beside-"));
	try {
		const run = (first, second) =>
			spawnSync("bash", ["-c", `set -u\n${beside(first, second, "second")}`], {
				cwd,
				encoding: "utf8",
				env: { ...process.env, TMPDIR: cwd },
				timeout: 20_000,
			});
		// Each waits for the other's file, so both end only when they run at the same time.
		const together = run(
			"touch first; until [ -e second ]; do sleep 0.01; done; echo first ran",
			"touch second; until [ -e first ]; do sleep 0.01; done; echo second ran",
		);
		assert.equal(together.status, 0, together.stdout);
		assert.equal(together.stdout, "first ran\n== second (ran beside)\nsecond ran\n");
		// The second's output file is removed.
		assert.deepEqual(readdirSync(cwd).sort(), ["first", "second"]);
		const firstFails = run("echo first ran; false", "echo second ran");
		assert.equal(firstFails.status, 1);
		assert.equal(firstFails.stdout, "first ran\n== second (ran beside)\nsecond ran\n");
		const secondFails = run("echo first ran", "echo second ran; exit 3");
		assert.equal(secondFails.status, 1);
		assert.equal(secondFails.stdout, "first ran\n== second (ran beside)\nsecond ran\n");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("deploy-node and deploy-agent-exit-proof run every Node test file under deploy/ once, then Python's tests", () => {
	const [node, python, ...rest] = STEPS.find((candidate) => candidate.name === "deploy-node").commands;
	const [proof, ...proofRest] = STEPS.find((candidate) => candidate.name === "deploy-agent-exit-proof").commands;
	assert.deepEqual(rest, []);
	assert.deepEqual(proofRest, []);
	assert.match(node, /^node --test [^;&|]+$/);
	assert.match(proof, /^node --test [^;&|]+$/);
	const named = [...node.slice("node --test ".length).split(" "), ...proof.slice("node --test ".length).split(" ")];
	const files = filesUnder(repositoryRoot, join(repositoryRoot, "deploy")).filter((file) => file.endsWith(".test.mjs"));
	assert.ok(files.includes("deploy/agent-exit/qorpera-agent-exit-proof.test.mjs"));
	assert.equal(new Set(named).size, named.length, named.join(" "));
	assert.deepEqual(set(named), set(files));
	assert.equal(python, "python3 -m unittest discover -s deploy/node-agent -p 'test_*.py'");
	const step = planChanged(["deploy/node-agent/qorpera-node-launch.py"]).steps.find((candidate) => candidate.name === "deploy-node");
	assert.equal(step.cores, 1.5);
	assert.match(planScript([step], { cores: 6 }), /\nrest_0\(\) \( export GOMAXPROCS=6; node\(\) .* command node --test --test-concurrency=6 "\$@"/);
	assert.ok(names(["deploy/agent-exit/qorpera-agent-exit.mjs"]).includes("deploy-agent-exit-proof"));
	assert.ok(!names(["deploy/node-agent/qorpera-node-launch.py"]).includes("deploy-agent-exit-proof"));
});

test("a new pin of Claude Code, and a change to how its boxes start, run the proof that it takes no instructions it finds", () => {
	const step = "claude-instructions-proof";
	for (const file of [
		"deploy/first-node/native-claude/linux-x64-artifact.json",
		"deploy/claude-box/test/instructions-proof.sh",
		"deploy/claude-box/test/instructions-proof.ts",
		"deploy/claude-box/test/pin.sh",
		"packages/runtime/src/cloud-claude-box.ts",
		"packages/runtime/src/cloud-claude-conversation-box.ts",
	])
		assert.ok(names([file]).includes(step), file);
	assert.ok(!names(["packages/runtime/src/cloud-claude-worker.ts"]).includes(step));
	assert.match(STEPS.find(({ name }) => name === step).commands.join(), /instructions-proof\.sh$/);
});

test("parallelCommands and concurrent readOnlyAlone steps run in parallel and preserve ordered output", () => {
	const cwd = mkdtempSync(join(tmpdir(), "plan-parallel-alone-"));
	try {
		const cmd = parallelCommands([
			"touch a; until [ -e b ]; do sleep 0.01; done; echo first",
			"touch b; until [ -e a ]; do sleep 0.01; done; echo second",
		]);
		const res = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", timeout: 10_000 });
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout, "first\nsecond\n");

		const roSteps = [
			{ name: "lint", commands: [], alone: ["touch r1; until [ -e r2 ]; do sleep 0.01; done; echo lint-ok"], readOnlyAlone: true },
			{ name: "typecheck", commands: [], alone: ["touch r2; until [ -e r1 ]; do sleep 0.01; done; echo tc-ok"], readOnlyAlone: true },
			{ name: "web-1", commands: ["echo web-rest"], alone: ["[ -e r1 ] && [ -e r2 ] && echo web-alone"] },
		];
		const out = spawnSync("bash", ["-c", planScript(roSteps, { cores: 4 })], { cwd, encoding: "utf8", env: env(), timeout: 10_000 });
		assert.equal(out.status, 0, out.stdout);
		assert.match(out.stdout, /== changed: lint\nlint-ok\n== changed: lint passed/);
		assert.match(out.stdout, /== changed: typecheck\ntc-ok\n== changed: typecheck passed/);
		assert.match(out.stdout, /== changed: web-1\nweb-alone\nweb-rest\n== changed: web-1 passed/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("concurrent readOnlyAlone workers fail closed when killed or unable to write their result", () => {
	const cwd = mkdtempSync(join(tmpdir(), "plan-ro-killed-"));
	try {
		const steps = [
			{ name: "lint", commands: [], alone: ["echo lint-ok"], readOnlyAlone: true },
			{
				name: "typecheck",
				commands: [],
				alone: ["sh -c 'kill -9 $(ps -o ppid= -p $PPID)'", "true"],
				readOnlyAlone: true,
			},
			{
				name: "checks",
				commands: [],
				alone: ['mkdir "$out/2.end.tmp"', "echo checks-ran"],
				readOnlyAlone: true,
			},
		];
		const out = spawnSync("bash", ["-c", planScript(steps, { cores: 4 })], {
			cwd,
			encoding: "utf8",
			env: env(),
			timeout: 15_000,
		});
		assert.equal(out.signal, null, out.stdout);
		assert.equal(out.status, 1, out.stdout);
		assert.match(out.stdout, /== changed: lint\nlint-ok\n== changed: lint passed in \d+ s\n/);
		assert.match(
			out.stdout,
			/== changed: typecheck\n== changed: typecheck: its worker ended \(exit 137\) without a result\n== changed: typecheck FAILED after \d+ s\n/,
		);
		assert.match(
			out.stdout,
			/== changed: checks\nchecks-ran\n== changed: checks: its worker ended \(exit 1\) without a result\n== changed: checks FAILED after \d+ s\n/,
		);
		assert.deepEqual(
			readFileSync(join(cwd, ".run-on-node-status"), "utf8").trim().split("=")[1].split(",").sort(),
			["checks", "typecheck"],
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("planReleaseCheck runs the fast enforced release subset when only derived files differ from master and falls back otherwise", () => {
	const derived = [
		"scripts/generate-cloud-runtime-bundle.mjs",
		"packages/runtime/src/cloud-runtime-bundle.generated.ts",
		"deploy/first-node/native-codex/runtime-bundle-manifest.json",
		"deploy/first-node/native-codex/guest-package-manifest.json",
		"supabase/migrations/20260929027099_runtime_bundle_activation_v270.sql",
		"packages/runtime/CHANGELOG.md",
	];
	const fast = planReleaseCheck(
		derived,
		[
			"packages/runtime/src/cloud-native-company-context.ts",
			"supabase/migrations/20260930822000_thread_run_wakes.sql",
			"supabase/tests/1311_thread_run_wakes.test.sql",
			"supabase/tests/1248_deleted.test.sql",
		],
		{
			existingFiles: [
				"packages/runtime/src/cloud-native-company-context.ts",
				"supabase/migrations/20260930822000_thread_run_wakes.sql",
				"supabase/tests/1311_thread_run_wakes.test.sql",
			],
		},
	);
	assert.equal(fast.derivedOnly, true);
	assert.deepEqual(
		fast.steps.map((step) => step.name),
		["lint", "typecheck", "checks", "scripts", "hosted-db-release", "release-provers"],
	);
	assert.ok(
		fast.steps
			.find((step) => step.name === "checks")
			.alone.includes("QORPERA_ENFORCE_RUNTIME_BUNDLE=1 npm run check:runtime-bundle:release-train"),
	);
	assert.match(fast.steps.find((step) => step.name === "scripts").commands[0], /^QORPERA_ENFORCE_RUNTIME_BUNDLE=1 /);
	assert.deepEqual(fast.steps.find((step) => step.name === "hosted-db-release").commands, [
		"node scripts/test-hosted-db.mjs --only 001_,838_,1311_",
	]);
	assert.deepEqual(fast.steps.find((step) => step.name === "release-provers").commands, [
		'QORPERA_CODEX_FENCE_BINARY="${QORPERA_CODEX_FENCE_BINARY:-/opt/qorpera-codex-fence/codex}" node scripts/prove-home-channel.mjs',
		'QORPERA_CODEX_FENCE_BINARY="${QORPERA_CODEX_FENCE_BINARY:-/opt/qorpera-codex-fence/codex}" node scripts/prove-hire-team.mjs',
	]);

	const withActivationScript = planReleaseCheck(
		[...derived, "scripts/test-runtime-bundle-activation.mjs"],
		["supabase/migrations/20260930822000_thread_run_wakes.sql"],
	);
	assert.deepEqual(withActivationScript.steps.find((step) => step.name === "hosted-db-release").commands, [
		"node scripts/test-hosted-db.mjs --only 001_,838_",
		"node scripts/test-runtime-bundle-activation.mjs",
	]);

	const sqlOnly = planReleaseCheck(derived, [
		"supabase/migrations/20260930822000_thread_run_wakes.sql",
		"supabase/tests/1311_thread_run_wakes.test.sql",
	]);
	assert.deepEqual(
		sqlOnly.steps.map((step) => step.name),
		["lint", "typecheck", "checks", "scripts", "hosted-db-release"],
	);

	const fallback = planReleaseCheck([
		...derived,
		"packages/runtime/src/cloud-native-company-context.ts",
		"packages/web/src/app/views/thread.ts",
	]);
	assert.equal(fallback.derivedOnly, false);
	assert.ok(fallback.steps.some((step) => step.name === "runtime-1"));
	assert.ok(fallback.steps.some((step) => step.name === "runtime-2"));
	assert.ok(fallback.steps.some((step) => step.name === "runner-orchestrator-1"));
	assert.ok(
		fallback.steps
			.find((step) => step.name === "checks")
			.alone.includes("QORPERA_ENFORCE_RUNTIME_BUNDLE=1 npm run check:runtime-bundle:release-train"),
	);
	assert.match(fallback.steps.find((step) => step.name === "scripts").commands[0], /^QORPERA_ENFORCE_RUNTIME_BUNDLE=1 /);
	assert.ok(
		fallback.steps
			.find((step) => step.name === "web-1")
			.alone.some((command) => command.includes("QORPERA_ENFORCE_RUNTIME_BUNDLE=1 node packages/web/scripts/build.mjs --release")),
	);

	for (const asset of [
		"packages/runtime/skills/identity-studio/SKILL.md",
		"packages/runtime/kits/model/KIT.md",
	]) {
		const embeddedFallback = planReleaseCheck([...derived, asset]);
		assert.equal(embeddedFallback.derivedOnly, false, asset);
		assert.ok(embeddedFallback.steps.some((step) => step.name === "runtime-1"), asset);
		assert.ok(embeddedFallback.steps.some((step) => step.name === "runtime-2"), asset);
	}

	const embeddedPlusSql = planReleaseCheck(derived, [
		"packages/runtime/skills/identity-studio/SKILL.md",
		"supabase/migrations/20260930822000_thread_run_wakes.sql",
		"supabase/tests/1311_thread_run_wakes.test.sql",
	]);
	assert.equal(embeddedPlusSql.derivedOnly, true);
	assert.ok(embeddedPlusSql.steps.some((step) => step.name === "release-provers"));
});
