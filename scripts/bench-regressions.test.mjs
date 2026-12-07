import assert from "node:assert/strict";
import test from "node:test";
import { loadBudgets, runBenchmarks } from "./bench-regressions.mjs";

test("all deterministic hot-path benchmarks complete within their regression budgets", () => {
	const budgets = loadBudgets();
	const report = runBenchmarks({ runs: 3, budgets });
	assert.equal(report.results.length, Object.keys(budgets).length);
	assert.equal(report.ok, true, report.violations.join("\n"));
});

test("budget enforcement reports violations when a benchmark exceeds its ceiling", () => {
	const budgets = loadBudgets();
	const impossible = Object.fromEntries(Object.keys(budgets).map((key) => [key, -1]));
	const report = runBenchmarks({ runs: 1, budgets: impossible });
	assert.equal(report.ok, false);
	assert.equal(report.violations.length, Object.keys(budgets).length);
});
