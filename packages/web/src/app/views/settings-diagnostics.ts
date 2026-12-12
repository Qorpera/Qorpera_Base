import type { SwarmDiagnosticsReport, TraceRecorder, TraceSpan } from "@qorpera/contracts";
import { h, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export type DiagnosticsFilter = "all" | "active" | "slow" | "errors";
export type DiagnosticsTab = "browser" | "swarm";

export interface SwarmDiagnosticsPort {
	readonly load: (days: number, signal?: AbortSignal) => Promise<SwarmDiagnosticsReport>;
	readonly dismissLesson?: (lessonId: string, signal?: AbortSignal) => Promise<void>;
}

const SLOW_THRESHOLD_MS = 500;
const RENDER_THROTTLE_MS = 120;

function formatMs(ms: number | null): string {
	if (ms === null) return t("In progress");
	return t("{ms} ms", { ms: String(Math.round(ms)) });
}

function shortTraceId(traceId: string): string {
	return traceId.length > 12 ? traceId.slice(0, 12) : traceId;
}

function copyText(text: string): void {
	try {
		void navigator.clipboard?.writeText(text);
	} catch {
		return;
	}
}

export class DiagnosticsView {
	readonly el: HTMLElement;
	readonly #traces: TraceRecorder;
	readonly #swarm: SwarmDiagnosticsPort | undefined;
	readonly #tabsBar = h("div", { class: "diagnostics-mode-tabs", role: "tablist", hidden: true });
	readonly #browserPanel = h("div", { class: "diagnostics-browser-panel" });
	readonly #swarmPanel = h("div", { class: "diagnostics-swarm-panel", hidden: true });
	readonly #summary = h("div", { class: "diagnostics-summary" });
	readonly #filtersEl = h("div", { class: "diagnostics-filters", role: "group", "aria-label": t("Filter requests") });
	readonly #opsBody = h("tbody");
	readonly #opsSection = h("section", { class: "settings-group diagnostics-ops" });
	readonly #timelineList = h("div", { class: "diagnostics-timeline" });
	readonly #copyJsonButton: HTMLButtonElement;
	#tab: DiagnosticsTab = "browser";
	#swarmDays = 7;
	#swarmReport: SwarmDiagnosticsReport | null = null;
	#swarmLoading = false;
	#swarmError: string | null = null;
	#expandedRunId: string | null = null;
	#filter: DiagnosticsFilter = "all";
	#unsubscribe: (() => void) | undefined;
	#disposed = false;
	#scheduled = false;
	#throttleTimer: ReturnType<typeof setTimeout> | undefined;
	#lastRenderAtMs = -RENDER_THROTTLE_MS;
	#copiedSpanId: string | null = null;
	#copiedJson = false;
	#copyResetTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #signal: AbortSignal | undefined;

	constructor(traces: TraceRecorder, signal?: AbortSignal, swarm?: SwarmDiagnosticsPort) {
		this.#traces = traces;
		this.#signal = signal;
		this.#swarm = swarm;
		this.#copyJsonButton = h(
			"button",
			{
				type: "button",
				class: "btn btn-sm",
				onclick: () => this.#copyDiagnosticBundle(),
			},
			t("Copy JSON"),
		);
		const clearButton = h(
			"button",
			{
				type: "button",
				class: "btn btn-sm",
				onclick: () => {
					this.#traces.clear();
					this.render();
				},
			},
			t("Clear traces"),
		);

		this.#opsSection.append(
			h("h2", null, t("Slowest operations")),
			h(
				"div",
				{ class: "diagnostics-table-wrap" },
				h(
					"table",
					{ class: "diagnostics-table" },
					h(
						"thead",
						null,
						h(
							"tr",
							null,
							h("th", null, t("Operation")),
							h("th", null, t("Calls")),
							h("th", null, t("P50 latency")),
							h("th", null, t("P95 latency")),
							h("th", null, t("Max")),
							h("th", null, t("Errors")),
						),
					),
					this.#opsBody,
				),
			),
		);

		const timelineSection = h(
			"section",
			{ class: "settings-group diagnostics-timeline-section" },
			h(
				"div",
				{ class: "diagnostics-bar" },
				h("h2", null, t("Live request timeline")),
				h("div", { class: "diagnostics-actions" }, this.#copyJsonButton, clearButton),
			),
			this.#filtersEl,
			this.#timelineList,
		);

		this.#browserPanel.append(this.#summary, this.#opsSection, timelineSection);

		this.el = h(
			"div",
			{ class: "diagnostics-view" },
			h("h1", null, t("Diagnostics")),
			h(
				"p",
				{ class: "settings-lead" },
				t("Live browser request timings, slow operations, and request IDs for this session."),
			),
			this.#tabsBar,
			this.#browserPanel,
			this.#swarmPanel,
		);

		this.render();
		this.#unsubscribe = this.#traces.subscribe(() => this.#scheduleRender());
		if (signal) {
			if (signal.aborted) this.dispose();
			else signal.addEventListener("abort", () => this.dispose(), { once: true });
		}
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearTimeout(this.#copyResetTimer);
		clearTimeout(this.#throttleTimer);
		this.#throttleTimer = undefined;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
	}

	#scheduleRender(): void {
		if (this.#disposed || this.#scheduled) return;
		this.#scheduled = true;
		const elapsed = performance.now() - this.#lastRenderAtMs;
		if (elapsed >= RENDER_THROTTLE_MS) {
			queueMicrotask(() => {
				this.#scheduled = false;
				if (!this.#disposed) this.render();
			});
			return;
		}
		const waitMs = Math.max(16, Math.ceil(RENDER_THROTTLE_MS - elapsed));
		this.#throttleTimer = setTimeout(() => {
			this.#throttleTimer = undefined;
			this.#scheduled = false;
			if (!this.#disposed) this.render();
		}, waitMs);
	}

	#setFilter(next: DiagnosticsFilter): void {
		if (this.#filter === next) return;
		this.#filter = next;
		this.render();
	}

	#copyDiagnosticBundle(): void {
		const payload = {
			schema: "qorpera.web-diagnostics/v1",
			capturedAt: new Date().toISOString(),
			stats: this.#traces.stats(SLOW_THRESHOLD_MS),
			operations: this.#traces.operations(12),
			spans: this.#traces.snapshot().slice(0, 100),
		};
		copyText(JSON.stringify(payload, null, 2));
		this.#copiedJson = true;
		this.#copyJsonButton.textContent = t("Copied");
		clearTimeout(this.#copyResetTimer);
		this.#copyResetTimer = setTimeout(() => {
			this.#copiedJson = false;
			if (!this.#disposed) this.#copyJsonButton.textContent = t("Copy JSON");
		}, 1500);
	}

	#filterSpans(spans: readonly TraceSpan[]): TraceSpan[] {
		if (this.#filter === "active") return spans.filter((span) => span.status === "active");
		if (this.#filter === "slow") {
			return spans.filter((span) => span.durationMs !== null && span.durationMs >= SLOW_THRESHOLD_MS);
		}
		if (this.#filter === "errors") return spans.filter((span) => span.status === "error");
		return [...spans];
	}

	setTab(next: DiagnosticsTab): void {
		if (next === "swarm" && !this.#swarm) return;
		if (this.#tab === next) return;
		this.#tab = next;
		this.render();
		if (next === "swarm" && !this.#swarmReport && !this.#swarmLoading) {
			void this.refreshSwarm();
		}
	}

	async refreshSwarm(days = this.#swarmDays): Promise<void> {
		if (!this.#swarm || this.#disposed) return;
		this.#swarmDays = days;
		this.#swarmLoading = true;
		this.#swarmError = null;
		this.render();
		try {
			const report = await this.#swarm.load(days, this.#signal);
			if (this.#disposed) return;
			this.#swarmReport = report;
		} catch (error) {
			if (this.#disposed) return;
			this.#swarmError = error instanceof Error ? error.message : t("Could not load swarm diagnostics.");
		} finally {
			this.#swarmLoading = false;
			if (!this.#disposed) this.render();
		}
	}

	async #dismissLesson(lessonId: string): Promise<void> {
		if (!this.#swarm?.dismissLesson || this.#disposed) return;
		try {
			await this.#swarm.dismissLesson(lessonId, this.#signal);
			if (this.#disposed) return;
			if (this.#swarmReport) {
				this.#swarmReport = {
					...this.#swarmReport,
					lessons: this.#swarmReport.lessons.filter((lesson) => lesson.id !== lessonId),
				};
			}
			this.render();
		} catch (error) {
			if (this.#disposed) return;
			this.#swarmError = error instanceof Error ? error.message : t("Could not dismiss lesson.");
			this.render();
		}
	}

	#renderSwarmPanel(): void {
		if (!this.#swarm) return;
		const controls = h(
			"div",
			{ class: "diagnostics-bar diagnostics-swarm-bar" },
			h(
				"div",
				{ class: "diagnostics-filters", role: "group" },
				...[7, 21, 30].map((days) =>
					h(
						"button",
						{
							type: "button",
							class: `diagnostics-filter${this.#swarmDays === days ? " is-active" : ""}`,
							"data-swarm-days": String(days),
							"aria-pressed": String(this.#swarmDays === days),
							onclick: () => void this.refreshSwarm(days),
						},
						t("{days} days", { days: String(days) }),
					),
				),
			),
			h(
				"button",
				{
					type: "button",
					class: "btn btn-sm",
					"data-act": "swarm-refresh",
					disabled: this.#swarmLoading,
					onclick: () => void this.refreshSwarm(this.#swarmDays),
				},
				t("Refresh"),
			),
		);

		if (this.#swarmError) {
			replace(this.#swarmPanel, controls, h("p", { class: "diagnostics-row-error" }, this.#swarmError));
			return;
		}
		if (!this.#swarmReport) {
			replace(
				this.#swarmPanel,
				controls,
				h(
					"p",
					{ class: "muted small diagnostics-empty" },
					this.#swarmLoading ? t("Loading swarm runtime…") : t("No swarm telemetry yet."),
				),
			);
			return;
		}

		const report = this.#swarmReport;
		const s = report.summary;
		const metricCard = (label: string, value: string, tone?: "error" | "warn" | "live"): HTMLElement =>
			h(
				"div",
				{ class: `diagnostics-kpi${tone ? ` is-${tone}` : ""}` },
				h("span", { class: "diagnostics-kpi-label" }, label),
				h("strong", { class: "diagnostics-kpi-value" }, value),
			);

		const kpis = h(
			"div",
			{ class: "diagnostics-summary" },
			metricCard(t("Agent runs"), String(s.totalRuns)),
			metricCard(t("Failure rate"), `${s.failureRatePct}%`, s.failureRatePct >= 10 ? "error" : undefined),
			metricCard(t("Discard rate"), `${s.discardRatePct}%`, s.discardRatePct >= 40 ? "warn" : undefined),
			metricCard(
				t("Subagent adoption"),
				`${s.subagentAdoptionPct}%`,
				s.subagentAdoptionPct > 0 ? "live" : undefined,
			),
			metricCard(t("Token spend"), `$${s.totalCostUsd.toFixed(2)}`),
			metricCard(
				t("Active swarm"),
				t("{coding} coding · {missions} missions", {
					coding: String(s.activeCodingSessions),
					missions: String(s.activeMissions + s.readyMissions),
				}),
				s.activeCodingSessions > 0 || s.activeMissions > 0 ? "live" : undefined,
			),
		);

		const harnessSection =
			report.byHarness.length > 0
				? h(
						"section",
						{ class: "settings-group diagnostics-swarm-harnesses" },
						h("h2", null, t("By harness")),
						h(
							"div",
							{ class: "diagnostics-table-wrap" },
							h(
								"table",
								{ class: "diagnostics-table" },
								h(
									"thead",
									null,
									h(
										"tr",
										null,
										h("th", null, t("Harness")),
										h("th", null, t("Runs")),
										h("th", null, t("Failed")),
										h("th", null, t("Subagents")),
										h("th", null, t("Avg duration")),
										h("th", null, t("Spend")),
									),
								),
								h(
									"tbody",
									null,
									...report.byHarness.map((row) =>
										h(
											"tr",
											null,
											h("td", null, row.harness),
											h("td", null, String(row.runs)),
											h("td", { class: row.failedRuns > 0 ? "is-error" : "" }, String(row.failedRuns)),
											h("td", null, String(row.subagentCalls)),
											h("td", null, formatMs(row.avgDurationMs)),
											h("td", null, `$${row.costUsd.toFixed(2)}`),
										),
									),
								),
							),
						),
					)
				: null;

		const surfaceSection =
			report.bySurface.length > 0
				? h(
						"section",
						{ class: "settings-group diagnostics-swarm-surfaces" },
						h("h2", null, t("By Surface")),
						h(
							"div",
							{ class: "diagnostics-table-wrap" },
							h(
								"table",
								{ class: "diagnostics-table" },
								h(
									"thead",
									null,
									h(
										"tr",
										null,
										h("th", null, t("Surface")),
										h("th", null, t("Sessions")),
										h("th", null, t("Failed")),
										h("th", null, t("Resolved")),
										h("th", null, t("Discarded")),
										h("th", null, t("Discard rate")),
									),
								),
								h(
									"tbody",
									null,
									...report.bySurface.map((row) =>
										h(
											"tr",
											null,
											h("td", null, row.surfaceTitle),
											h("td", null, String(row.sessions)),
											h(
												"td",
												{ class: row.failedSessions > 0 ? "is-error" : "" },
												String(row.failedSessions),
											),
											h("td", null, String(row.resolvedChanges)),
											h("td", null, String(row.discardedChanges)),
											h(
												"td",
												{ class: row.discardRatePct >= 40 ? "is-warn" : "" },
												`${row.discardRatePct}%`,
											),
										),
									),
								),
							),
						),
					)
				: null;

		const categoriesSection =
			report.discardCategories.length > 0
				? h(
						"section",
						{ class: "settings-group diagnostics-swarm-discards" },
						h("h2", null, t("Discard reasons")),
						h(
							"div",
							{ class: "diagnostics-discard-chips" },
							...report.discardCategories.map((cat) =>
								h("span", { class: "diagnostics-pill" }, `${cat.category}: ${cat.count}`),
							),
						),
					)
				: null;

		const lessonsSection =
			report.lessons.length > 0
				? h(
						"section",
						{ class: "settings-group diagnostics-swarm-lessons" },
						h("h2", null, t("Distilled lessons")),
						h(
							"div",
							{ class: "diagnostics-lessons-list" },
							...report.lessons.map((lesson) =>
								h(
									"div",
									{ class: "diagnostics-lesson-row", "data-lesson-id": lesson.id },
									h(
										"div",
										{ class: "diagnostics-lesson-copy" },
										h("span", { class: "diagnostics-pill" }, lesson.surfaceTitle ?? t("Company-wide")),
										lesson.category ? h("span", { class: "diagnostics-pill" }, lesson.category) : null,
										h("span", { class: "diagnostics-lesson-text" }, lesson.lesson),
									),
									this.#swarm?.dismissLesson
										? h(
												"button",
												{
													type: "button",
													class: "btn btn-sm",
													"data-act": "dismiss-lesson",
													"data-lesson-id": lesson.id,
													onclick: () => void this.#dismissLesson(lesson.id),
												},
												t("Dismiss"),
											)
										: null,
								),
							),
						),
					)
				: null;

		const runsSection = h(
			"section",
			{ class: "settings-group diagnostics-swarm-runs" },
			h("h2", null, t("Recent run traces")),
			report.recentRuns.length === 0
				? h("p", { class: "muted small diagnostics-empty" }, t("No agent runs recorded in this window."))
				: h(
						"div",
						{ class: "diagnostics-timeline" },
						...report.recentRuns.map((run) => {
							const expanded = this.#expandedRunId === run.runId;
							const tone = run.outcome === "failed" ? "error" : run.outcome === "succeeded" ? "ok" : "warn";
							return h(
								"div",
								{
									class: `diagnostics-row is-${tone}`,
									"data-run-id": run.runId,
								},
								h(
									"button",
									{
										type: "button",
										class: "diagnostics-row-head diagnostics-run-toggle",
										"aria-expanded": String(expanded),
										onclick: () => {
											this.#expandedRunId = expanded ? null : run.runId;
											this.render();
										},
									},
									h("span", { class: `diagnostics-dot is-${tone}` }),
									h("span", { class: "diagnostics-row-name" }, `${run.harness} · ${run.runKind}`),
									run.model ? h("span", { class: "diagnostics-pill" }, run.model) : null,
									h("span", { class: "diagnostics-pill" }, run.outcome),
									run.subagentCalls > 0
										? h(
												"span",
												{ class: "diagnostics-pill is-timing" },
												t("{count} subagents (depth {depth})", {
													count: String(run.subagentCalls),
													depth: String(run.maxSubagentDepth),
												}),
											)
										: null,
									h("span", { class: "diagnostics-row-dur" }, formatMs(run.durationMs)),
								),
								expanded
									? h(
											"div",
											{ class: "diagnostics-run-detail" },
											h(
												"p",
												{ class: "small muted" },
												t("Tokens: {in} in ({cached} cached) · {out} out · {tools} tool calls · {cost}", {
													in: String(run.inputTokens),
													cached: String(run.cachedInputTokens),
													out: String(run.outputTokens),
													tools: String(run.toolCalls),
													cost: `$${run.costUsd.toFixed(4)}`,
												}),
											),
											run.errorCode ? h("p", { class: "diagnostics-row-error" }, run.errorCode) : null,
											run.stepHighlights.length > 0
												? h(
														"pre",
														{ class: "diagnostics-step-json" },
														JSON.stringify(run.stepHighlights.slice(0, 12), null, 2),
													)
												: null,
										)
									: null,
							);
						}),
					),
		);

		replace(
			this.#swarmPanel,
			controls,
			kpis,
			harnessSection,
			surfaceSection,
			categoriesSection,
			lessonsSection,
			runsSection,
		);
	}

	render(): void {
		this.#lastRenderAtMs = performance.now();
		this.#tabsBar.hidden = !this.#swarm;
		if (this.#swarm) {
			replace(
				this.#tabsBar,
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: `diagnostics-filter${this.#tab === "browser" ? " is-active" : ""}`,
						"data-diag-tab": "browser",
						"aria-selected": String(this.#tab === "browser"),
						onclick: () => this.setTab("browser"),
					},
					t("Browser requests"),
				),
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: `diagnostics-filter${this.#tab === "swarm" ? " is-active" : ""}`,
						"data-diag-tab": "swarm",
						"aria-selected": String(this.#tab === "swarm"),
						onclick: () => this.setTab("swarm"),
					},
					t("Swarm runtime"),
				),
			);
		}
		this.#browserPanel.hidden = this.#tab !== "browser";
		this.#swarmPanel.hidden = this.#tab !== "swarm";
		if (this.#tab === "swarm") {
			this.#renderSwarmPanel();
			return;
		}
		const allSpans = this.#traces.snapshot();
		const stats = this.#traces.stats(SLOW_THRESHOLD_MS);
		const ops = this.#traces.operations(8);

		const metricCard = (label: string, value: string, tone?: "error" | "warn" | "live"): HTMLElement =>
			h(
				"div",
				{ class: `diagnostics-kpi${tone ? ` is-${tone}` : ""}` },
				h("span", { class: "diagnostics-kpi-label" }, label),
				h("strong", { class: "diagnostics-kpi-value" }, value),
			);

		replace(
			this.#summary,
			metricCard(t("Requests"), String(stats.count)),
			metricCard(t("Active"), String(stats.activeCount), stats.activeCount > 0 ? "live" : undefined),
			metricCard(t("Errors"), String(stats.errorCount), stats.errorCount > 0 ? "error" : undefined),
			metricCard(t("Slow"), String(stats.slowCount), stats.slowCount > 0 ? "warn" : undefined),
			metricCard(t("P50 latency"), formatMs(stats.p50Ms)),
			metricCard(t("P95 latency"), formatMs(stats.p95Ms), stats.p95Ms >= SLOW_THRESHOLD_MS ? "warn" : undefined),
		);

		const filterSpecs: readonly { readonly id: DiagnosticsFilter; readonly label: string; readonly count: number }[] =
			[
				{ id: "all", label: t("All"), count: stats.count },
				{ id: "active", label: t("Active"), count: stats.activeCount },
				{ id: "slow", label: t("Slow"), count: stats.slowCount },
				{ id: "errors", label: t("Errors"), count: stats.errorCount },
			];
		replace(
			this.#filtersEl,
			...filterSpecs.map((spec) =>
				h(
					"button",
					{
						type: "button",
						class: `diagnostics-filter${this.#filter === spec.id ? " is-active" : ""}`,
						"aria-pressed": String(this.#filter === spec.id),
						"data-filter": spec.id,
						onclick: () => this.#setFilter(spec.id),
					},
					spec.label,
					h("span", { class: "diagnostics-filter-count" }, String(spec.count)),
				),
			),
		);

		this.#opsSection.hidden = ops.length === 0;
		replace(
			this.#opsBody,
			...ops.map((op) =>
				h(
					"tr",
					null,
					h("td", { class: "diagnostics-op-name" }, op.name),
					h("td", null, String(op.count)),
					h("td", null, formatMs(op.p50Ms)),
					h("td", { class: op.p95Ms >= SLOW_THRESHOLD_MS ? "is-warn" : "" }, formatMs(op.p95Ms)),
					h("td", null, formatMs(op.maxMs)),
					h("td", { class: op.errorCount > 0 ? "is-error" : "" }, String(op.errorCount)),
				),
			),
		);

		const visible = this.#filterSpans(allSpans).slice(0, 60);
		if (visible.length === 0) {
			replace(
				this.#timelineList,
				h("p", { class: "muted small diagnostics-empty" }, t("No matching requests recorded yet.")),
			);
			return;
		}
		const maxDur = Math.max(100, ...visible.map((span) => (span.durationMs !== null ? span.durationMs : 0)));
		replace(
			this.#timelineList,
			...visible.map((span) => {
				const pct =
					span.durationMs !== null ? Math.min(100, Math.max(4, Math.round((span.durationMs / maxDur) * 100))) : 25;
				const isSlow = span.durationMs !== null && span.durationMs >= SLOW_THRESHOLD_MS;
				const statusTone =
					span.status === "error" ? "error" : span.status === "active" ? "active" : isSlow ? "warn" : "ok";
				const meta: HTMLElement[] = [];
				if (span.statusCode !== undefined) {
					meta.push(h("span", { class: "diagnostics-pill" }, String(span.statusCode)));
				}
				if (span.stage) {
					meta.push(h("span", { class: "diagnostics-pill" }, span.stage));
				}
				if (span.retries && span.retries > 0) {
					meta.push(
						h(
							"span",
							{ class: "diagnostics-pill is-warn" },
							t("Retries: {count}", { count: String(span.retries) }),
						),
					);
				}
				if (span.serverTiming && span.serverTiming.length > 0) {
					for (const metric of span.serverTiming.slice(0, 3)) {
						const label =
							metric.durationMs !== undefined
								? `${metric.name} ${Math.round(metric.durationMs)}ms`
								: metric.name;
						meta.push(h("span", { class: "diagnostics-pill is-timing" }, label));
					}
				}
				const copied = this.#copiedSpanId === span.id;
				const serverTraceId =
					typeof span.attributes?.serverTraceId === "string" && span.attributes.serverTraceId.length > 0
						? span.attributes.serverTraceId
						: undefined;
				const displayId = serverTraceId ?? span.traceId;
				const copyBtn = h(
					"button",
					{
						type: "button",
						class: "diagnostics-copy-id",
						"aria-label": serverTraceId
							? t("Copy server trace ID {id}", { id: displayId })
							: t("Copy request ID {id}", { id: displayId }),
						title: displayId,
						onclick: () => {
							copyText(displayId);
							this.#copiedSpanId = span.id;
							this.render();
							clearTimeout(this.#copyResetTimer);
							this.#copyResetTimer = setTimeout(() => {
								this.#copiedSpanId = null;
								if (!this.#disposed) this.render();
							}, 1500);
						},
					},
					copied ? t("Copied") : shortTraceId(displayId),
				);
				return h(
					"div",
					{ class: `diagnostics-row is-${statusTone}`, "data-trace-id": displayId },
					h(
						"div",
						{ class: "diagnostics-row-head" },
						h("span", { class: `diagnostics-dot is-${statusTone}`, "aria-label": t("Status") }),
						h("span", { class: "diagnostics-row-name" }, span.name),
						...meta,
						h("span", { class: "diagnostics-row-dur" }, formatMs(span.durationMs)),
						copyBtn,
					),
					h(
						"div",
						{ class: "diagnostics-bar-track" },
						h("div", { class: `diagnostics-bar-fill is-${statusTone}`, style: `width:${pct}%` }),
					),
					...(span.error ? [h("p", { class: "diagnostics-row-error" }, span.error)] : []),
				);
			}),
		);
		this.#copyJsonButton.textContent = this.#copiedJson ? t("Copied") : t("Copy JSON");
	}
}
