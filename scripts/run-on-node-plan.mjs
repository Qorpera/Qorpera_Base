import { classifyReleaseDiff, isReleaseDerivedOnly } from "./release-prep-plan.mjs";
import { isEmbeddedRuntimeAssetPath } from "./runtime-assets-plugin.mjs";
import { HOSTED_DB_SCRIPTS } from "./test-hosted-db.mjs";

const FUNCTION_TESTS = [
	"supabase/functions/native-provider-login/native-provider-login.test.ts",
	"supabase/functions/member-company-gateway/member-company-gateway.test.ts",
	"supabase/functions/computer-billing/computer-billing.test.ts",
	"supabase/functions/chatgpt-plan-callback/chatgpt-plan-callback.test.ts",
	"supabase/functions/runner-orchestrator/runner-orchestrator.test.ts",
	"supabase/functions/event-intake/event-intake.test.ts",
	"supabase/functions/website-letter/website-letter.test.ts",
	"supabase/functions/mail-intake/mail-intake.test.ts",
	"supabase/functions/mail-outbox/mail-outbox.test.ts",
	"supabase/functions/login-mail/login-mail.test.ts",
	"supabase/functions/runner-control/runner-control.test.ts",
	"supabase/functions/artifact-gc-worker/artifact-gc-worker.test.ts",
	"supabase/functions/site-serve/site-serve.test.ts",
	"supabase/functions/_shared/profile-invitation-email.test.ts",
	"supabase/functions/_shared/http-guards.test.ts",
	"supabase/functions/_shared/trace.test.ts",
	"supabase/functions/runner-broker/runner-broker.test.ts",
	"supabase/functions/phone-call-dispatch/phone-call-dispatch.test.ts",
	"supabase/functions/phone-call-webhook/phone-call-webhook.test.ts",
];
const WEB_RELEASE_CONFIG = JSON.stringify({
	projectUrl: "https://project.example.invalid",
	publishableKey: "sb_publishable_fixture123",
	objectGatewayUrl: "https://objects.example.invalid",
	officeViewerOrigin: "wss://viewer.example.invalid:8443",
	nativeProviderLoginUrl: "https://project.example.invalid/functions/v1/native-provider-login/",
});
export const RUST_IMAGE =
	"rust:1.95.0-slim-bookworm@sha256:d7482085ff5b415f84dba5647ae71606650bdef00db7aeb69f4b3d170c3e4082";
export const NODE_IMAGE = "node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0";
export const STEP_LIMIT_SECONDS = 15 * 60;
export const LONG_STEP_LIMIT_SECONDS = 30 * 60;
const vitest = (workspace, args = "") => `(cd packages/${workspace} && node ../../node_modules/vitest/dist/cli.js --run${args})`;
const regex = (path) => new RegExp(`^${path.replaceAll(".", "\\.")}$`);

export const beside = (first, second, label) =>
	`out=$(mktemp) && { ( ${second} ) >"$out" 2>&1 & pid=$!; ${first}; a=$?; wait $pid; b=$?; echo "== ${label} (ran beside)"; cat "$out"; rm -f "$out"; [ $a = 0 ] && [ $b = 0 ]; }`;

export function parallelCommands(commands) {
	if (commands.length <= 1) return commands.join(" && ");
	return [
		'pdir=$(mktemp -d); trap \'rm -rf "$pdir"\' EXIT; pids=()',
		...commands.map((command, index) => `( ${command} ) >"$pdir/${index}.log" 2>&1 & pids[${index}]=$!`),
		"rc=0",
		...commands.map((_, index) => `wait "\${pids[${index}]}" || rc=1; cat "$pdir/${index}.log"`),
		"exit $rc",
	].join("; ");
}

const besideTheRest = (workspace, waiting, exclude = [], shard = null) => {
	const share = shard ? ` --shard=${shard}` : "";
	return [
		`(cd packages/${workspace} && for file in ${waiting.join(" ")}; do [ -f "$file" ] || { echo "== ${workspace}: $file is missing"; exit 1; }; done)`,
		beside(
			vitest(workspace, `${[...exclude, ...waiting].map((file) => ` --exclude ${file}`).join("")}${share}`),
			vitest(workspace, `${waiting.map((file) => ` ${file}`).join("")}${share}`),
			`${workspace}: the files that mostly wait${shard ? `, shard ${shard}` : ""}`,
		),
	];
};

export const RUNNER_ORCHESTRATOR_WAITING = [
	"test/company-machine-stream-process.test.ts",
	"test/company-machine-stream-process-stress.test.ts",
	"test/company-machine-host.test.ts",
	"test/lxd-login-gateway.test.ts",
	"test/orchestrator-wake.test.ts",
	"test/coding-executor-host.test.ts",
	"test/lxd-provider-concurrency.test.ts",
	"test/orchestrator.test.ts",
];

export const RUNTIME_WAITING = [
	"test/cloud-native-company-runtime.test.ts",
	"test/cloud-codex-tool-session.test.ts",
	"test/cloud-coding-guest-agent.test.ts",
	"test/cloud-claude-box-start.test.ts",
	"test/shared-vault-secrets.test.ts",
	"test/cloud-native-transport.test.ts",
];
const RUNTIME_GUEST = "test/cloud-coding-command-guest.test.ts";

const QUIET = [/\.md$/, /^docs-audit\//, /^LICENSE$/, /^\.github\//];
const WHOLE = [
	/^package(-lock)?\.json$/,
	/^packages\/[^/]+\/package\.json$/,
	/^vitest\.base\.ts$/,
	/^tsconfig[^/]*\.json$/,
	/^biome\.json$/,
	/^test\.sh$/,
];
const WEB_ONLY = (file) =>
	/^packages\/web\//.test(file) &&
	!/^packages\/web\/(src\/cloud\/|tsconfig\.json$|public\/assets\/avatars\/)/.test(file);
const ANY = [/./];
const NOT_WEB_ONLY = Symbol("not web-only");

export const STEPS = [
	{
		name: "lint",
		why: "biome over the repository (npm run check)",
		paths: ANY,
		commands: [],
		alone: ["npx biome check --error-on-warnings ."],
		readOnlyAlone: true,
	},
	{
		name: "typecheck",
		why: "root tsgo (root-typecheck.yml ran on every PR)",
		paths: ANY,
		commands: [],
		alone: ["npx tsgo --noEmit"],
		readOnlyAlone: true,
	},
	{
		name: "checks",
		why: "pinned dependencies, imports, cloud boundaries, wire helper copies, migration custom settings, connector catalog, runtime bundle",
		paths: ANY,
		build: true,
		commands: [],
		alone: [
			"npm run check:pinned-deps",
			"npm run check:ts-imports",
			"npm run check:cloud-boundaries",
			"npm run check:wire-helpers",
			"npm run check:migration-settings",
			"npm run check:connector-catalog",
			"npm run check:contracts",
			"npm run check:runtime-bundle:release-train",
		],
		readOnlyAlone: true,
		parallelAlone: true,
	},
	...[1, 2].map((half) => ({
		name: `web-${half}`,
		why: `the web client and what it consumes (web-client.yml): half ${half} of web tests`,
		seconds: 40,
		paths: [
			/^packages\/web\//,
			/^packages\/cloud-client\//,
			/^packages\/contracts\//,
			/^supabase\/functions\//,
			/^scripts\/web-deployment/,
		],
		build: true,
		cores: 1.5,
		workers: 4,
		commands: [
			...(half === 1 ? ["npm run typecheck --workspace packages/web"] : []),
			vitest("web", ` --shard=${half}/2`),
			...(half === 1 ? [`node --test ${FUNCTION_TESTS.slice(0, 3).join(" ")} scripts/web-deployment.test.mjs`] : []),
		],
		alone:
			half === 1
				? [
						"git init -q && printf '*\\n' >>.git/info/exclude && git -c user.name=run-on-node -c user.email=run-on-node@invalid commit --allow-empty -qm snapshot",
						`QORPERA_WEB_CONFIG_JSON='${WEB_RELEASE_CONFIG}' node packages/web/scripts/build.mjs --release; built=$?; rm -rf .git; exit $built`,
					]
				: [],
	})),
	{
		name: "contracts",
		why: "packages/contracts",
		paths: [/^packages\/contracts\//],
		commands: ["npm test --workspace packages/contracts"],
	},
	{
		name: "cloud-client",
		why: "every change that is not web-only (runtime-release-train.yml)",
		paths: NOT_WEB_ONLY,
		commands: [vitest("cloud-client")],
	},
	...[1, 2].map((half) => ({
		name: `runtime-${half}`,
		why: `every change that is not web-only (runtime-release-train.yml): half ${half} of runtime tests; the files that mostly wait run beside the rest${half === 1 ? ", then the coding command supervisor" : ""}`,
		seconds: 58,
		paths: NOT_WEB_ONLY,
		cores: 1.5,
		workers: 4,
		commands: [
			...besideTheRest("runtime", RUNTIME_WAITING, [RUNTIME_GUEST], `${half}/2`),
			...(half === 1 ? [vitest("runtime", ` ${RUNTIME_GUEST}`)] : []),
		],
	})),
	{
		name: "scripts",
		why: "every change that is not web-only: all script tests, packaging and pins included (runtime-release-train.yml, step2-lxd.yml)",
		seconds: 55,
		paths: NOT_WEB_ONLY,
		build: true,
		cores: 1.5,
		width: 6,
		commands: ["node --test scripts/*.test.mjs"],
	},
	{
		name: "object-gateway",
		why: "packages/object-gateway",
		seconds: 35,
		paths: [/^packages\/object-gateway\//, /^packages\/contracts\//],
		cores: 1,
		workers: 4,
		commands: [vitest("object-gateway")],
	},
	...[1, 2].map((half) => ({
		name: `runner-orchestrator-${half}`,
		why: `packages/runner-orchestrator (half ${half} of its test files) and what its tests read: deploy files, runtime and cloud-client sources, runtime fixtures (step2-lxd.yml); the files that mostly wait run beside the rest`,
		seconds: 52,
		limitSeconds: LONG_STEP_LIMIT_SECONDS,
		build: true,
		paths: [
			/^packages\/runner-orchestrator\//,
			/^deploy\/(agent-exit|cloud-secret-broker|code-host|coding-machine|coding-worker|first-node|folder-service|machine|node-agent|shared-execution|web-hosting)\//,
			/^packages\/runtime\/src\//,
			/^packages\/runtime\/test\/fixtures\//,
			/^packages\/cloud-client\/src\//,
			/^packages\/contracts\//,
		],
		cores: 2,
		workers: 4,
		commands: besideTheRest("runner-orchestrator", RUNNER_ORCHESTRATOR_WAITING, [], `${half}/2`),
	})),
	{
		name: "folder-program",
		why: "crates/qorpera-folder and the folder service: unit and FUSE tests in the pinned Rust image and, beside them, the release build, its check against the build record and the built program against the service in Node (root and /dev/fuse in containers; vsock is proven live)",
		seconds: 70,
		paths: [
			/^crates\/qorpera-folder\//,
			/^packages\/object-gateway\/(src\/folder-service\/|test\/folder-)/,
			/^deploy\/folder-service\/folder-program-linux-x64\.json$/,
			/^scripts\/folder-program-(artifact|step)\.mjs$/,
		],
		cores: 1.5,
		commands: ["node scripts/folder-program-step.mjs"],
	},
	{
		name: "web-hosting-programs",
		why: "crates/qorpera-web-router and crates/qorpera-app-host: unit and integration tests in the pinned Rust image",
		seconds: 30,
		paths: [
			/^crates\/qorpera-web-router\//,
			/^crates\/qorpera-app-host\//,
			/^scripts\/(build-web-hosting-programs|web-hosting-programs-step)\.mjs$/,
		],
		cores: 1,
		commands: ["node scripts/web-hosting-programs-step.mjs"],
	},
	{
		name: "functions",
		why: "Supabase functions (web-client.yml, step2-lxd.yml)",
		paths: [/^supabase\/functions\//, /^packages\/contracts\//],
		commands: [`node --test ${FUNCTION_TESTS.join(" ")}`],
	},
	{
		name: "deploy-node",
		why: "node agent, parity and tidy-up (step2-lxd.yml), and the P3 proof driver's own check",
		seconds: 40,
		paths: [/^deploy\//, /^packages\/runner-orchestrator\/src\//, /^packages\/contracts\//],
		cores: 1.5,
		width: 6,
		commands: [
			"node --test deploy/node-tidy/qorpera-node-tidy.test.mjs deploy/node-parity/qorpera-node-parity.test.mjs deploy/node-agent/qorpera-node-agent.test.mjs deploy/guest-guard/qorpera-guest-guard.test.mjs deploy/agent-exit/qorpera-agent-exit.test.mjs deploy/coding-worker/test/p3-driver.test.mjs deploy/coding-worker/test/p3-c1v.test.mjs deploy/sites/sites-route.test.mjs deploy/sites/envoy-front-sites.test.mjs deploy/sites/app-relay/relay.test.mjs deploy/company-data/gateway/sql-text.test.mjs deploy/company-data/gateway/gateway.test.mjs deploy/company-data/gateway/gateway-runs.test.mjs deploy/company-data/gateway/gateway-rows-and-edits.test.mjs deploy/company-data/gateway/gateway-resilience.test.mjs deploy/company-data/gateway/snapshot.test.mjs deploy/company-data/gateway/external-doors.test.mjs deploy/company-data/gateway/trace.test.mjs deploy/company-data/kit/kit.test.mjs deploy/screens-door/qorpera-screens-door.test.mjs deploy/ops-gateway/ops-gateway.test.mjs",
			"python3 -m unittest discover -s deploy/node-agent -p 'test_*.py'",
		],
	},
	{
		name: "deploy-agent-exit-proof",
		why: "privileged root container proof for deploy/agent-exit",
		seconds: 45,
		paths: [/^deploy\/agent-exit\//],
		cores: 1.5,
		width: 1,
		commands: ["node --test deploy/agent-exit/qorpera-agent-exit-proof.test.mjs"],
	},
	{
		name: "claude-instructions-proof",
		why: "the pinned Claude Code takes no instructions from the folders it works in",
		seconds: 20,
		paths: [
			/^deploy\/first-node\/native-claude\//,
			/^deploy\/claude-box\/test\/(instructions-proof\.(sh|ts)|pin\.sh)$/,
			/^packages\/runtime\/src\/cloud-claude-(conversation-)?box\.ts$/,
		],
		cores: 1,
		width: 1,
		commands: ["bash deploy/claude-box/test/instructions-proof.sh"],
	},
	{
		name: "deploy-shell",
		why: "every deployment shell script parses (step2-lxd.yml)",
		paths: [/^deploy\/.*\.sh$/],
		commands: ["find deploy -name '*.sh' -print0 | xargs -0 -n1 bash -n"],
	},
	{
		name: "hosted-db",
		why: "migrations, SQL tests and the PostgreSQL scripts with their inputs (hosted-db.yml)",
		seconds: 85,
		limitSeconds: LONG_STEP_LIMIT_SECONDS,
		paths: [
			/^supabase\/(?!functions\/)/,
			/^scripts\/test-hosted-db/,
			/^scripts\/test-runtime-[a-z-]+-cases\.mjs$/,
			/^scripts\/fixtures\/email-draft-e2e/,
			/^packages\/runtime\/src\/cloud-(secret|connector)-/,
			/^packages\/web\/src\/cloud\/email-drafts\.ts$/,
			/^packages\/contracts\//,
			/^packages\/object-gateway\/src\/folder-service\/(core|view-tree|https-request|service|staging|mounts|machines|plan|pending|protocol|objects|search)\.ts$/,
			/^packages\/object-gateway\/src\/(connection-files|company-folder-creation|platform-folder-writer|object-store|native-objects|dependency|service|supabase-authority|supabase-headers|folder-service-objects|folder-objects|member-folder-commits)\.ts$/,
			/^packages\/cloud-client\/src\/company-state-files\.ts$/,
			/^scripts\/runtime-roll\.mjs$/,
			/^deploy\/agent-exit\/undo-\d{14}\.sql$/,
			...HOSTED_DB_SCRIPTS.map(regex),
		],
		build: true,
		cores: 3,
		commands: ["node --test scripts/test-hosted-db.test.mjs", "node scripts/test-hosted-db.mjs --scripts"],
	},
	{
		name: "folder-core-load",
		why: "one folder-v2 company under pooled load with the production role timeouts on a real disk: its runs' fences, reads, writes, releases and subtree deletes, a stop, narrowing, wakes, GC and rank-0 writers; fails on a deadlock, a leak, a lost parent or bytes, an unexpected failure or a call over the result fence",
		seconds: 65,
		paths: [
			/^supabase\/migrations\//,
			/^supabase\/tests\/648_folder_core_run_fence_concurrency\.test\.sql$/,
			/^scripts\/load-folder-core\./,
		],
		cores: 1.5,
		commands: ["node scripts/load-folder-core.mjs --runs 16 --seconds 30 --big-paths 5000 --check"],
	},
];

function starts(step, file) {
	if (step.paths === NOT_WEB_ONLY) return !WEB_ONLY(file);
	return step.paths.some((pattern) => pattern.test(file));
}

export function planChanged(files) {
	const steps = new Map();
	const whole = [];
	const unmapped = [];
	for (const file of [...new Set(files)].sort()) {
		if (!isEmbeddedRuntimeAssetPath(file) && QUIET.some((pattern) => pattern.test(file))) continue;
		if (WHOLE.some((pattern) => pattern.test(file))) {
			whole.push(file);
			continue;
		}
		const matching = STEPS.filter((step) => starts(step, file));
		if (!matching.some((step) => step.paths !== ANY && step.paths !== NOT_WEB_ONLY) && !knownRoot(file))
			unmapped.push(file);
		for (const step of matching) steps.set(step.name, [...(steps.get(step.name) ?? []), file]);
	}
	if (whole.length || unmapped.length)
		return {
			full: true,
			reason: whole.length
				? `shared configuration or packages every package reads: ${sample(whole)}`
				: `no rule knows: ${sample(unmapped)}`,
			steps: STEPS.map((step) => ({ ...planned(step), files: [] })),
			build: true,
		};
	const chosen = STEPS.filter((step) => steps.has(step.name)).map((step) => ({
		...planned(step),
		files: steps.get(step.name),
	}));
	return { full: false, reason: null, steps: chosen, build: STEPS.some((step) => step.build && steps.has(step.name)) };
}

function enforceRuntimeBundleOnStep(step) {
	if (step.name === "checks") {
		return {
			...step,
			alone: step.alone.map((command) =>
				command === "npm run check:runtime-bundle:release-train"
					? "QORPERA_ENFORCE_RUNTIME_BUNDLE=1 npm run check:runtime-bundle:release-train"
					: command,
			),
		};
	}
	if (step.name === "scripts") {
		return {
			...step,
			commands: step.commands.map((command) =>
				command.startsWith("QORPERA_ENFORCE_RUNTIME_BUNDLE=1 ") ? command : `QORPERA_ENFORCE_RUNTIME_BUNDLE=1 ${command}`,
			),
		};
	}
	if (step.name === "web-1") {
		return {
			...step,
			alone: step.alone.map((command) =>
				command.includes("node packages/web/scripts/build.mjs --release") && !command.includes("QORPERA_ENFORCE_RUNTIME_BUNDLE=1")
					? command.replace(
							"node packages/web/scripts/build.mjs --release",
							"QORPERA_ENFORCE_RUNTIME_BUNDLE=1 node packages/web/scripts/build.mjs --release",
						)
					: command,
			),
		};
	}
	return step;
}

export function planReleaseCheck(changedFromMaster, releaseDiffFiles = null, options = {}) {
	const unique = [...new Set(changedFromMaster)].filter(Boolean).sort();
	if (!unique.length) return { full: false, derivedOnly: true, reason: null, steps: [], build: false };
	if (!isReleaseDerivedOnly(unique)) {
		const fallback = planChanged(unique);
		return {
			...fallback,
			steps: fallback.steps.map(enforceRuntimeBundleOnStep),
			derivedOnly: false,
		};
	}
	const classification = releaseDiffFiles
		? classifyReleaseDiff(releaseDiffFiles, { existingFiles: options.existingFiles })
		: null;
	const byName = (name) => STEPS.find((step) => step.name === name);
	const enforcedChecks = enforceRuntimeBundleOnStep({ ...planned(byName("checks")), files: unique });
	const enforcedScripts = enforceRuntimeBundleOnStep({ ...planned(byName("scripts")), files: unique });
	const dbTestPrefixes = [...new Set(["001", "838", ...(classification?.sqlTests ?? [])])].map((num) => `${num}_`);
	const dbCommands = [`node scripts/test-hosted-db.mjs --only ${dbTestPrefixes.join(",")}`];
	if (unique.includes("scripts/test-runtime-bundle-activation.mjs")) {
		dbCommands.push("node scripts/test-runtime-bundle-activation.mjs");
	}
	const steps = [
		{ ...planned(byName("lint")), files: unique },
		{ ...planned(byName("typecheck")), files: unique },
		enforcedChecks,
		enforcedScripts,
		{
			name: "hosted-db-release",
			why: "replay every migration including the activation and run core plus release SQL tests",
			commands: dbCommands,
			alone: [],
			cores: 2,
			seconds: 35,
			limitSeconds: STEP_LIMIT_SECONDS,
			workers: null,
			width: 2,
			build: false,
			files: unique,
		},
	];
	if (!classification?.sqlOnly && !classification?.noRelease) {
		steps.push({
			name: "release-provers",
			why: "the two runtime provers not already covered by changed",
			commands: [
				'QORPERA_CODEX_FENCE_BINARY="${QORPERA_CODEX_FENCE_BINARY:-/opt/qorpera-codex-fence/codex}" node scripts/prove-home-channel.mjs',
				'QORPERA_CODEX_FENCE_BINARY="${QORPERA_CODEX_FENCE_BINARY:-/opt/qorpera-codex-fence/codex}" node scripts/prove-hire-team.mjs',
			],
			alone: [],
			cores: 1,
			seconds: 30,
			limitSeconds: STEP_LIMIT_SECONDS,
			workers: null,
			width: 1,
			build: true,
			files: unique,
		});
	}
	return {
		full: false,
		derivedOnly: true,
		reason: null,
		steps,
		build: true,
	};
}

function planned(step) {
	return {
		name: step.name,
		why: step.why,
		commands: step.commands,
		alone: step.alone ?? [],
		readOnlyAlone: step.readOnlyAlone ?? false,
		parallelAlone: step.parallelAlone ?? false,
		cores: step.cores ?? 1,
		seconds: step.seconds ?? 0,
		limitSeconds: step.limitSeconds ?? STEP_LIMIT_SECONDS,
		workers: step.workers ?? null,
		width: step.width ?? null,
		build: step.build ?? false,
	};
}

export function splitPlan(steps, parts) {
	const work = (step) => (step.seconds ?? 0) * (step.cores ?? 1);
	const family = (step) => /^(.*)-\d+$/.exec(step.name)?.[1] ?? null;
	const groups = Array.from({ length: Math.min(parts, steps.length) }, () => ({
		indexes: [],
		work: 0,
		families: new Set(),
	}));
	const heaviest = steps.map((_, i) => i).sort((a, b) => work(steps[b]) - work(steps[a]) || a - b);
	for (const i of heaviest) {
		const fam = family(steps[i]);
		const candidates = fam ? groups.filter((group) => !group.families.has(fam)) : groups;
		const pool = candidates.length > 0 ? candidates : groups;
		const lightest = pool.reduce((best, group) =>
			group.work < best.work || (group.work === best.work && group.indexes.length < best.indexes.length) ? group : best,
		);
		lightest.indexes.push(i);
		lightest.work += work(steps[i]);
		if (fam) lightest.families.add(fam);
	}
	return groups
		.sort((a, b) => b.work - a.work)
		.map(({ indexes }) => {
			const chosen = indexes.sort((a, b) => a - b).map((i) => steps[i]);
			return { steps: chosen, build: chosen.some((step) => step.build) };
		});
}

function knownRoot(file) {
	return /^(packages\/(runtime|cloud-client|object-gateway|runner-orchestrator)\/|crates\/qorpera-(folder|web-router|app-host)\/|scripts\/|deploy\/|supabase\/)/.test(
		file,
	);
}

function sample(files) {
	return files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
}

function narrow(step, stepWorkers) {
	const width = step.width ?? Math.max(1, Math.ceil(step.cores ?? 1));
	return `export GOMAXPROCS=${width}; ${step.workers && stepWorkers ? `export VITEST_MAX_WORKERS=${step.workers}; ` : ""}node() { if [ "\${1-}" = --test ]; then shift; command node --test --test-concurrency=${width} "$@"; else command node "$@"; fi; }`;
}

export const ALL_STARTED = ".run-on-node-all-started";

export const SIDE_BY_SIDE = ".run-on-node-side-by-side";

export const USING = ".run-on-node-using";

export const STOP = ".run-on-node-stop";

const DESCENDANTS =
	'BEGIN { n = split(tree, t, " "); for (k = 1; k <= n; k++) seen[t[k]] = 1 } { pid[NR] = $1; parent[NR] = $2 } END { do { grown = 0; for (j = 1; j <= NR; j++) if (!(pid[j] in seen) && (parent[j] in seen)) { seen[pid[j]] = 1; grown = 1 } } while (grown); for (p in seen) printf "%s ", p }';

const OWNED =
	'BEGIN { n = split(tree, t, " "); for (k = 1; k <= n; k++) mine[t[k]] = 1 } { name = substr($2, 2); split(name, p, "-"); hit = index(name, "qorpera-hosted-db-") == 1 && (p[4] in mine); for (k = 3; binds == "run" && k <= NF; k++) if ($k == here || $k == real || index($k, here "/") == 1 || index($k, real "/") == 1) hit = 1; if (hit) print $1 }';

const UNSWEPT = "unswept";

const ENDS_TREES = [
	// A worker is alive while /proc shows it running (not a zombie) as this shell's child, so its pid handed out
	// again to another process does not count.
	'alive() { local _pid _comm state parent; { read -r _pid _comm state parent _ <"/proc/$1/stat"; } 2>/dev/null && [ "$state" != Z ] && [ "$parent" = "$BASHPID" ]; }',
	// Docker runs a step's containers outside its process tree: a killed docker client leaves its container
	// running, and a shell as a container's PID 1 ignores the TERM the client passes on.
	`drop_containers() { docker ps -aq 2>/dev/null | xargs -r docker inspect --format '{{.Id}} {{.Name}}{{range .Mounts}} {{.Source}}{{end}}' 2>/dev/null | awk -v tree="$1" -v binds="$2" -v here="$PWD" -v real="$(pwd -P)" '${OWNED}' | xargs -r docker rm -f -v >/dev/null 2>&1; }`,
	"end_trees() {",
	'\tlocal binds=$1 tree more; shift; tree="$*"',
	`\t[ "$binds" = run ] || : >"$out/${UNSWEPT}"`,
	"\tfor _ in 1 2 3 4 5 6 7 8; do",
	"\t\tkill -STOP $tree 2>/dev/null",
	`\t\tmore=$(ps -e -o pid= -o ppid= | awk -v tree="$tree" '${DESCENDANTS}')`,
	'\t\t[ "$(wc -w <<<"$more")" = "$(wc -w <<<"$tree")" ] && break; tree=$more',
	"\tdone",
	"\tkill -TERM $tree 2>/dev/null; kill -CONT $tree 2>/dev/null",
	'\tdrop_containers "$tree" "$binds"',
	`\tfor _ in $(seq 20); do ps -o stat= -p "$(echo $tree | tr ' ' ,)" | grep -qv '^Z' || break; sleep 0.5; done`,
	'\tkill -KILL $tree 2>/dev/null; wait "$@" 2>/dev/null',
	'\tdrop_containers "$tree" "$binds"',
	"}",
	"within() {",
	'\tlocal from=$SECONDS nap=0.05; late=""',
	'\twhile alive "$1"; do',
	'\t\t[ $(( SECONDS - from )) -le "$2" ] || { late=$(( SECONDS - from )); end_trees "$3" "$1"; return 1; }',
	'\t\tsleep "$nap"; nap=0.2',
	"\tdone",
	'\twait "$1"',
	"}",
	'slow() { echo "== changed: $1: stopped after $2 s for taking too long (its limit is $3 s)"; }',
];

export function planScript(steps, { cores = null, stepWorkers = true, failFast = false } = {}) {
	const halted = `{ [ -n "$failed" ] || [ -e ${STOP} ]; }`;
	const fail = failFast
		? [
				`if [ -n "$failed$stopped" ]; then [ -n "$failed" ] && echo "== changed: failed:$failed"; [ -n "$stopped" ] && echo "== changed: stopped (--fail-fast):$stopped"; { echo "failed_steps=$(echo $failed | tr ' ' ,)"; echo "stopped_steps=$(echo $stopped | tr ' ' ,)"; } >>.run-on-node-status; exit 1; fi`,
				'echo "== changed: all steps passed"',
			]
		: [
				'if [ -n "$failed" ]; then echo "== changed: failed:$failed"; echo "failed_steps=$(echo $failed | tr \' \' ,)" >>.run-on-node-status; exit 1; fi',
				'echo "== changed: all steps passed"',
			];
	const order = failFast ? [...steps].sort((a, b) => (a.seconds ?? 0) - (b.seconds ?? 0)) : steps;
	const limitOf = (step) => step.limitSeconds ?? STEP_LIMIT_SECONDS;
	if (!cores)
		return [
			"set -u",
			"failed=''",
			...(failFast ? ["stopped=''"] : []),
			...ENDS_TREES,
			...order.flatMap((step) => {
				const alonePart = step.alone?.length ? (step.parallelAlone ? [parallelCommands(step.alone)] : step.alone) : [];
				const run = [
					`echo "== changed: ${step.name}"`,
					"started=$(date +%s)",
					`( ${[...step.commands, ...alonePart].join(" && ")} ) & if within $! ${limitOf(step)} run; then echo "== changed: ${step.name} passed in $(( $(date +%s) - started )) s"; else [ -z "$late" ] || slow ${step.name} "$late" ${limitOf(step)}; echo "== changed: ${step.name} FAILED after $(( $(date +%s) - started )) s"; failed="$failed ${step.name}"; fi`,
				];
				return failFast ? [`if ${halted}; then stopped="$stopped ${step.name}"; else`, ...run, "fi"] : run;
			}),
			...fail,
		].join("\n");
	const limit = Math.round(cores * 100);
	const indexed = steps.map((step, i) => ({ step, i }));
	const rest = indexed
		.filter(({ step }) => step.commands.length)
		.sort((a, b) => (b.step.seconds ?? 0) - (a.step.seconds ?? 0) || a.i - b.i)
		.map(({ i }) => i);
	const aloneEntries = indexed.filter(({ step }) => step.alone?.length);
	const readOnlyEntries = !failFast ? aloneEntries.filter(({ step }) => step.readOnlyAlone && !step.commands.length) : [];
	const concurrentReadOnly = readOnlyEntries.length > 1 ? readOnlyEntries : [];
	const serialAloneEntries = concurrentReadOnly.length
		? aloneEntries.filter((entry) => !concurrentReadOnly.includes(entry))
		: aloneEntries;
	return [
		"set -u",
		"failed=''",
		...(failFast ? ["stopped=''"] : []),
		'out=$(mktemp -d); trap \'rm -rf "$out"\' EXIT',
		`names=(${steps.map((step) => step.name).join(" ")})`,
		`need=(${steps.map((step) => Math.round((step.cores ?? 1) * 100)).join(" ")})`,
		`limits=(${steps.map(limitOf).join(" ")})`,
		`code=(${steps.map(() => 1).join(" ")})`,
		`alone_failed=(${steps.map(() => 0).join(" ")})`,
		`seconds=(${steps.map(() => 0).join(" ")})`,
		`began=(${steps.map(() => 0).join(" ")})`,
		...indexed.flatMap(({ step, i }) => [
			...(step.alone?.length ? [`alone_${i}() { ${step.parallelAlone ? parallelCommands(step.alone) : step.alone.join(" && ")}; }`] : []),
			...(step.commands.length ? [`rest_${i}() ( ${narrow(step, stepWorkers)}; ${step.commands.join(" && ")} )`] : []),
		]),
		'report() { echo "== changed: ${names[$1]}"; [ -e "$out/$1.log" ] && cat "$out/$1.log"; if [ "${code[$1]}" = 0 ]; then echo "== changed: ${names[$1]} passed in ${seconds[$1]} s"; else echo "== changed: ${names[$1]} FAILED after ${seconds[$1]} s"; failed="$failed ${names[$1]}"; fi; }',
		'read_result() { local i=$1 w=$2 c="" s=""; [ -e "$out/$i.end" ] && read -r c s <"$out/$i.end"; if [[ $c =~ ^[0-9]+$ && $s =~ ^[0-9]+$ ]]; then seconds[i]=$(( seconds[i] + s )); if [ "${alone_failed[i]}" = 0 ]; then code[i]=$c; else code[i]=1; fi; else echo "== changed: ${names[i]}: its worker ended (exit $w) without a result" >>"$out/$i.log"; seconds[i]=$(( seconds[i] + $(date +%s) - began[i] )); code[i]=$(( w != 0 ? w : 1 )); fi; }',
		...ENDS_TREES,
		'run_alone() { local from ac; from=$(date +%s); "alone_$1" >"$out/$1.log" 2>&1 & within $! "${limits[$1]}" "$2"; ac=$?; seconds[$1]=$(( $(date +%s) - from )); [ -z "$late" ] || { slow "${names[$1]}" "$late" "${limits[$1]}" >>"$out/$1.log"; over[$1]=1; }; if [ "$ac" != 0 ]; then alone_failed[$1]=1; fi; code[$1]=$ac; }',
		...concurrentReadOnly.map(
			({ i }) => `( run_alone ${i} ""; echo "\${code[${i}]} \${seconds[${i}]}" >"$out/${i}.end.tmp" && mv "$out/${i}.end.tmp" "$out/${i}.end" ) & ro_pid_${i}=$!; began[${i}]=$(date +%s)`,
		),
		...concurrentReadOnly.map(({ i }) => `wait "$ro_pid_${i}"; read_result ${i} $?; report ${i}`),
		...serialAloneEntries.map(({ step, i }) => {
			const run = `run_alone ${i} run`;
			if (!failFast) return `${run}; ${step.commands.length ? `[ -z "\${over[${i}]-}" ] || ` : ""}report ${i}`;
			return step.commands.length
				? `if ! ${halted}; then ${run}; [ "\${alone_failed[${i}]}" = 0 ] || report ${i}; fi`
				: `if ${halted}; then stopped="$stopped ${step.name}"; else ${run}; report ${i}; fi`;
		}),
		'start() { ( s=$(date +%s); "rest_$1" >>"$out/$1.log" 2>&1; c=$?; echo "$c $(( $(date +%s) - s ))" >"$out/$1.end.tmp" && mv "$out/$1.end.tmp" "$out/$1.end" ) & pid[$1]=$!; began[$1]=$(date +%s); }',
		...(failFast
			? [
					"stop() {",
					'\tlocal i tree=""',
					'\tfor i in $running; do tree="$tree ${pid[i]}"; done',
					'\tif [ -n "${tree// }" ]; then',
					"\t\tend_trees run $tree",
					'\t\tfor i in $running; do echo "== changed: ${names[i]} stopped after $(( seconds[i] + $(date +%s) - began[i] )) s (--fail-fast)"; stopped="$stopped ${names[i]}"; done',
					"\tfi",
					'\tfor i in $pending; do [ "${alone_failed[i]}" = 0 ] && stopped="$stopped ${names[i]}"; done',
					'\trunning=""; pending=""',
					"}",
				]
			: []),
		`pending="${rest.join(" ")}"; running=""; used=0; tick=0; tasks=0; least=""`,
		'left=""; for i in $pending; do [ -n "${over[i]-}" ] || left="$left $i"; done; pending=$left',
		`budget=${limit}; [ -n "\${QORPERA_RUN_CORES_FILE:-}" ] && budget=100; top=0; most=0; told=""; at=0`,
		`tell() { local steps=($running) now; now="$used \${#steps[@]} $at"; [ -n "\${QORPERA_RUN_CORES_FILE:-}" ] && [ "$now" != "$told" ] && { echo "$now" >${USING}.tmp && mv -f ${USING}.tmp ${USING}; told=$now; }; }`,
		`[ -n "\${QORPERA_RUN_CORES_FILE:-}" ] && : >${SIDE_BY_SIDE}`,
		'while [ -n "${pending// }${running// }" ]; do',
		...(failFast ? [`\tif ${halted}; then stop; break; fi`] : []),
		`\thave=""; whose=""; [ -n "\${QORPERA_RUN_CORES_FILE:-}" ] && { read -r have whose <"$QORPERA_RUN_CORES_FILE"; } 2>/dev/null; [[ "$have" =~ ^[1-9][0-9]?$ ]] && { budget=$(( have * 100 < ${limit} ? have * 100 : ${limit} )); [ "$have" -gt "$most" ] && most=$have; at=0; [[ "$whose" =~ ^[0-9]{1,9}$ ]] && at=$whose; }; [ "$budget" -gt "$top" ] && top=$budget`,
		'\tleft=""',
		"\tfor i in $pending; do",
		'\t\tif [ -z "${running// }" ] || [ $(( used + need[i] )) -le "$budget" ]; then start "$i"; running="$running $i"; used=$(( used + need[i] )); else left="$left $i"; fi',
		"\tdone",
		`\tpending=$left; tell; [ -z "\${pending// }" ] && [ -n "\${QORPERA_RUN_CORES_FILE:-}" ] && [ ! -e ${ALL_STARTED} ] && : >${ALL_STARTED}`,
		"\tsleep 1; tick=$(( tick + 1 ))",
		"\tif [ $(( tick % 5 )) = 1 ]; then",
		'\t\tn=$(ps -L -u "$(id -u)" --no-headers 2>/dev/null | wc -l); [ "$n" -gt "$tasks" ] && tasks=$n',
		"\t\tm=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo); [ -z \"$least\" ] || [ \"$m\" -lt \"$least\" ] && least=$m",
		"\tfi",
		'\tstill=""; clock=$(date +%s)',
		"\tfor i in $running; do",
		'\t\tif [ -e "$out/$i.end" ] || ! alive "${pid[i]}"; then',
		'\t\t\twait "${pid[i]}"; read_result "$i" $?; report "$i"; used=$(( used - need[i] ))',
		'\t\telif [ $(( seconds[i] + clock - began[i] )) -gt "${limits[i]}" ]; then',
		'\t\t\tseconds[i]=$(( seconds[i] + clock - began[i] )); code[i]=1; end_trees "" "${pid[i]}"',
		'\t\t\tslow "${names[i]}" "${seconds[i]}" "${limits[i]}" >>"$out/$i.log"; report "$i"; used=$(( used - need[i] ))',
		'\t\telse still="$still $i"; fi',
		"\tdone",
		"\trunning=$still; tell",
		"done",
		"wait",
		`[ ! -e "$out/${UNSWEPT}" ] || drop_containers "" run`,
		`echo "== changed: side by side within ${cores} cores\${QORPERA_RUN_CORES_FILE:+ (at most $(( top / 100 )) from its slots)}: at most $tasks tasks of the runner user, at least \${least:-?} MiB available"`,
		'[ -n "${QORPERA_RUN_CORES_FILE:-}" ] && echo "slot_cores=$most" >>.run-on-node-status',
		...fail,
	].join("\n");
}

export function describePlan(plan, base) {
	if (plan.full) return [`== changed (against ${base}): every step, because ${plan.reason}`];
	if (!plan.steps.length) return [`== changed (against ${base}): nothing to run (documentation only)`];
	return [
		`== changed (against ${base}): ${plan.steps.map((step) => step.name).join(", ")}`,
		...plan.steps.map((step) => `   ${step.name}: ${step.why}; ${sample(step.files)}`),
	];
}
