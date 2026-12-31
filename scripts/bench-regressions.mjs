import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readStatement } from "../deploy/company-data/gateway/sql-text.mjs";
import { validateRpcArgs } from "../packages/contracts/src/rpc-catalog.generated.ts";
import { s } from "../packages/contracts/src/schema.ts";
import {
	createChildTraceContext,
	createTraceContext,
	formatServerTiming,
	formatTraceparent,
	parseTraceparent,
	TraceRecorder,
} from "../packages/contracts/src/trace.ts";
import { parseServeAnswer } from "../supabase/functions/site-serve/site-serve.ts";
import { planSqlTestBatches } from "./test-hosted-db.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUDGETS_PATH = join(root, "scripts", "bench-budgets.json");

function median(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

function cpuMs() {
	const { user, system } = process.cpuUsage();
	return (user + system) / 1000;
}

function measure(fn, runs = 5) {
	fn();
	const samples = [];
	for (let i = 0; i < runs; i++) {
		const start = cpuMs();
		fn();
		samples.push(Math.round((cpuMs() - start) * 100) / 100);
	}
	return {
		medianMs: median(samples),
		minMs: Math.min(...samples),
		maxMs: Math.max(...samples),
		samples,
	};
}

export function buildBenchmarks() {
	const fixtureFiles = {
		"300_base.test.sql": `begin;\nselect 'hello''world';\n${"select 1;\n".repeat(40)}-- END FIXTURE\nrollback;\n`,
	};
	const fixtureNames = ["300_base.test.sql"];
	for (let i = 301; i <= 500; i++) {
		const name = `${i}_case.test.sql`;
		fixtureNames.push(name);
		fixtureFiles[name] = `-- @fixture 300_base.test.sql until "-- END FIXTURE"\nselect ${i}, $$body_${i}$$;\nrollback;\n`;
	}

	const rawPayload = Buffer.alloc(1024 * 1024, 0x61);
	const b64Payload = rawPayload.toString("base64");
	const serveInput = {
		state: "file",
		path: "bundle.bin",
		contentType: "application/octet-stream",
		bytes: rawPayload.byteLength,
		sha256: "a".repeat(64),
		offset: 0,
		content: b64Payload,
	};

	const sampleQuery = [
		"-- Fetch active invoices for :company_id",
		"select id, total_cents, status, $tag$literal$$inner$tag$ as note",
		"from billing.invoices",
		"where company_id = :company_id and status = :status and created_at >= :since",
		"order by created_at desc limit :limit;",
	].join("\n");

	const rootTrace = createTraceContext(true);
	const rootHeader = formatTraceparent(rootTrace);

	const payloadSchema = s.closedObject({
		id: s.uuid(),
		digest: s.sha256(),
		status: s.enum(["queued", "running", "done"]),
		retries: s.int({ min: 0, max: 10 }),
		tags: s.array(s.string({ minLength: 1, maxLength: 32 }), { maxLength: 8 }),
	});
	const validPayload = {
		id: "123e4567-e89b-42d3-a456-426614174000",
		digest: "b".repeat(64),
		status: "running",
		retries: 2,
		tags: ["runtime", "trace"],
	};

	return [
		{
			name: "sql_batch_planner",
			description: "planSqlTestBatches over 200 @fixture SQL tests",
			run: () => {
				const plan = planSqlTestBatches(fixtureNames, (name) => fixtureFiles[name]);
				if (plan.length < 2) throw new Error("unexpected batch plan");
			},
		},
		{
			name: "base64_payload_validation",
			description: "parseServeAnswer over 1 MiB base64 file x10",
			run: () => {
				for (let i = 0; i < 10; i++) {
					parseServeAnswer(serveInput, null, { length: rawPayload.byteLength });
				}
			},
		},
		{
			name: "company_data_sql_scanner",
			description: "readStatement SQL scanner x1,000 queries",
			run: () => {
				for (let i = 0; i < 1000; i++) {
					const res = readStatement(sampleQuery);
					if (!res.ok) throw new Error("unexpected sql parse failure");
				}
			},
		},
		{
			name: "trace_context_roundtrip",
			description: "W3C parseTraceparent + child + format + Server-Timing x2,000",
			run: () => {
				for (let i = 0; i < 2000; i++) {
					const parsed = parseTraceparent(rootHeader);
					const child = createChildTraceContext(parsed);
					formatTraceparent(child);
					formatServerTiming([{ name: "edge", durationMs: 12.4 }]);
				}
			},
		},
		{
			name: "trace_recorder_hot_path",
			description: "TraceRecorder start/end x2,000 + stats/operations summary",
			run: () => {
				const rec = new TraceRecorder(200);
				for (let i = 0; i < 2000; i++) {
					const span = rec.startSpan({ service: "bench", name: i % 4 === 0 ? "op:a" : "op:b" });
					span.end({ status: "ok", statusCode: 200 });
				}
				rec.stats();
				rec.operations();
			},
		},
		{
			name: "schema_dsl_validation",
			description: "s.closedObject nested wire validation x5,000",
			run: () => {
				for (let i = 0; i < 5000; i++) {
					payloadSchema.parse(validPayload);
				}
			},
		},
		{
			name: "rpc_catalog_lookup_validation",
			description: "validateRpcArgs against 3,027-RPC live catalog x10,000",
			run: () => {
				for (let i = 0; i < 10000; i++) {
					const res = validateRpcArgs("qorpera_accept_profile_invitation", {
						p_invitation_id: "123e4567-e89b-42d3-a456-426614174000",
					});
					if (!res.ok) throw new Error(res.reason);
				}
			},
		},
	];
}

export function loadBudgets(path = BUDGETS_PATH) {
	return JSON.parse(readFileSync(path, "utf8")).budgetsMs;
}

export function runBenchmarks({ runs = 5, budgets = loadBudgets() } = {}) {
	const results = [];
	const violations = [];
	for (const bench of buildBenchmarks()) {
		const timing = measure(bench.run, runs);
		const budgetMs = budgets[bench.name];
		const ok = typeof budgetMs !== "number" || timing.medianMs <= budgetMs;
		if (!ok) {
			violations.push(`${bench.name}: median ${timing.medianMs}ms exceeds budget ${budgetMs}ms`);
		}
		results.push({
			name: bench.name,
			description: bench.description,
			medianMs: timing.medianMs,
			minMs: timing.minMs,
			maxMs: timing.maxMs,
			budgetMs: budgetMs ?? null,
			ok,
		});
	}
	return { ok: violations.length === 0, results, violations };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const check = process.argv.includes("--check");
	const asJson = process.argv.includes("--json");
	const report = runBenchmarks();
	if (asJson) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		for (const row of report.results) {
			const status = row.ok ? "PASS" : "FAIL";
			const budget = row.budgetMs === null ? "-" : `${row.budgetMs}ms`;
			process.stdout.write(
				`${status}  ${row.name.padEnd(32)} median=${String(row.medianMs).padStart(7)}ms  budget=${budget.padStart(6)}  (${row.description})\n`,
			);
		}
	}
	if (check && !report.ok) {
		for (const v of report.violations) console.error(`Budget regression: ${v}`);
		process.exitCode = 1;
	}
}
