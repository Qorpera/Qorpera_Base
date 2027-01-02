import type { CompanySessionsView, CompanyWork, StillWhy } from "../cloud/company-sessions.ts";
import { companySessionsOf } from "./company-sessions.ts";
import { nowTone } from "./thread-words.ts";
import { threadsOf } from "./threads.ts";

const HOLDS_EVERY_AGENT: ReadonlySet<StillWhy> = new Set([
	"paused",
	"no_hours",
	"plans_used_up",
	"refused",
	"signed_out",
	"none",
	"nobody",
	"off",
	"used_up",
	"needs_sign_in",
	"unattended",
]);

export function companyNow(company: object): CompanySessionsView | undefined {
	const view = companySessionsOf(company)?.state.view;
	const threads = threadsOf(company)?.state.view;
	if (!view || !threads?.on) return view;
	// WHY: an agent's own line comes with its thread, which is the newer of the two. What the company's facts say of the same work would contradict it or stand there twice.
	const own = ({ threadId }: CompanyWork) => !threadId;
	const working = view.working.filter(own);
	const busy =
		working.length + view.workingElsewhere > 0 || threads.threads.some(({ now }) => nowTone(now) === "working");
	return {
		...view,
		working,
		waiting: view.waiting.filter(own),
		still: !busy && view.still && HOLDS_EVERY_AGENT.has(view.still.why) ? view.still : null,
	};
}
