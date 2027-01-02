import type { CompanySessionsView } from "../cloud/company-sessions.ts";
import type { RealtimeResource } from "../cloud/realtime.ts";
import { SteadyRead, type SteadyState } from "./steady-read.ts";

const HINTS: ReadonlySet<RealtimeResource> = new Set([
	"surfaces",
	"activity",
	"sessions",
	"staff",
	"company-file",
	"threads",
]);

export type CompanySessionsState = SteadyState<CompanySessionsView>;

const kept = new WeakMap<object, CompanySessions>();

export class CompanySessions extends SteadyRead<CompanySessionsView> {
	constructor(read: (signal: AbortSignal) => Promise<CompanySessionsView>, signal: AbortSignal) {
		super(read, signal, { everyMs: 60_000, betweenMs: 20_000 });
	}

	hint(resource: RealtimeResource): void {
		if (HINTS.has(resource)) this.soon();
	}
}

export function attachCompanySessions(owner: object, sessions: CompanySessions): void {
	kept.set(owner, sessions);
}

export function companySessionsOf(owner: object): CompanySessions | undefined {
	return kept.get(owner);
}
