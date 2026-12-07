import type { TraceRecorder, TraceSpan } from "@qorpera/contracts";
import { h, replace } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export type DiagnosticsFilter = "all" | "active" | "slow" | "errors";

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
	readonly #summary = h("div", { class: "diagnostics-summary" });
	readonly #filtersEl = h("div", { class: "diagnostics-filters", role: "group", "aria-label": t("Filter requests") });
	readonly #opsBody = h("tbody");
	readonly #opsSection = h("section", { class: "settings-group diagnostics-ops" });
	readonly #timelineList = h("div", { class: "diagnostics-timeline" });
	readonly #copyJsonButton: HTMLButtonElement;
	#filter: DiagnosticsFilter = "all";
	#unsubscribe: (() => void) | undefined;
	#disposed = false;
	#scheduled = false;
	#throttleTimer: ReturnType<typeof setTimeout> | undefined;
	#lastRenderAtMs = -RENDER_THROTTLE_MS;
	#copiedSpanId: string | null = null;
	#copiedJson = false;
	#copyResetTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(traces: TraceRecorder, signal?: AbortSignal) {
		this.#traces = traces;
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

		this.el = h(
			"div",
			{ class: "diagnostics-view" },
			h("h1", null, t("Diagnostics")),
			h(
				"p",
				{ class: "settings-lead" },
				t("Live browser request timings, slow operations, and request IDs for this session."),
			),
			this.#summary,
			this.#opsSection,
			timelineSection,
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

	render(): void {
		this.#lastRenderAtMs = performance.now();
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
