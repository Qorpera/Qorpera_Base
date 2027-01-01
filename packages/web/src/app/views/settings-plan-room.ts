import type { WebPlanRoom, WebPlanShare, WebPlanShareChoice } from "../../cloud/plan-rooms.ts";
import { h } from "../../ui/dom.ts";
import { presentationLocale, t, timeZoneOption } from "../../ui/preferences.ts";

const SHARES = [10, 20, 25, 30, 40, 50, 60, 70, 75, 80, 90, 100] as const;
const LAST_HOURS_MS = 12 * 3_600_000;
const PACES = [
	{ id: "even", early: false, byDay: false },
	{ id: "early", early: true, byDay: false },
	{ id: "day", early: false, byDay: true },
	{ id: "early-day", early: true, byDay: true },
] as const;

function paceName(id: (typeof PACES)[number]["id"]): string {
	switch (id) {
		case "even":
			return t("Even all week");
		case "early":
			return t("Most in the first half of the week");
		case "day":
			return t("Most by day");
		case "early-day":
			return t("First half of the week and by day");
	}
}

function number(value: number, digits: number): string {
	return value.toLocaleString(presentationLocale(), { maximumFractionDigits: digits });
}

function resetTime(iso: string): string {
	return new Date(iso).toLocaleString(presentationLocale(), {
		weekday: "long",
		hour: "numeric",
		minute: "2-digit",
		...timeZoneOption(),
	});
}

function reason(room: WebPlanRoom): string {
	const when = room.resetsAt ? resetTime(room.resetsAt) : "";
	switch (room.why) {
		case "ready":
			return t(
				"{left}% of the plan is left for this company until {when}, and each agent uses about {speed}% an hour.",
				{ left: number(room.leftPercent ?? 0, 0), when, speed: number(room.speedPercent ?? 0, 2) },
			);
		case "learning":
			return t("Two for now. How fast agents use this plan is known after about 40 hours of agent work.");
		case "share_used":
			return t("This company has used its share. The plan starts afresh {when}.", { when });
		case "plan_used":
			return room.resetsAt && Date.parse(room.resetsAt) - Date.parse(room.reckonedAt) <= LAST_HOURS_MS
				? t("The plan is used up. It starts afresh {when}.", { when })
				: t("The last 10% is kept free until 12 hours before the plan starts afresh {when}.", { when });
		case "model_used":
			return t("This company's model has reached its own limit on the plan.");
		case "no_reading":
			return t("The number comes with the next reading of the plan.");
	}
}

function choiceRow(name: string, note: string | null, select: HTMLElement): HTMLElement {
	return h(
		"div",
		{ class: "connection-away" },
		h("div", { class: "settings-copy" }, h("strong", null, name), note ? h("small", null, note) : null),
		select,
	);
}

export function planSumRow(plans: readonly WebPlanShare[]): HTMLElement | null {
	const open = plans.filter((plan) => plan.fills && plan.room !== null && plan.room.places !== null);
	if (open.length < 2) return null;
	return h(
		"div",
		{ class: "connection-plan-sum", role: "status" },
		h(
			"strong",
			null,
			t("{plans} plans together: room for {count} agents", {
				plans: open.length,
				count: open.reduce((sum, plan) => sum + (plan.room?.places ?? 0), 0),
			}),
		),
		h(
			"small",
			null,
			t(
				"New work this company starts by itself takes the plan that starts afresh first, and stays on it. The limit under Parallel Claude sessions holds for all plans together.",
			),
		),
	);
}

export function planRoomRows(
	plan: WebPlanShare,
	busy: boolean,
	change: (choice: WebPlanShareChoice) => void,
): HTMLElement[] {
	const { room, sharePercent } = plan;
	const others = 100 - plan.freePercent;
	const shares = [...new Set([...SHARES.filter((share) => share <= plan.freePercent), sharePercent, plan.freePercent])]
		.filter((share): share is number => share !== null && share > 0)
		.sort((a, b) => a - b);
	const share = h(
		"select",
		{
			class: "settings-select",
			"aria-label": t("This company's share of the plan"),
			disabled: busy,
			dataset: { focusKey: `plan-share:${plan.loginId}` },
			onchange: (event: Event) => {
				const value = (event.target as HTMLSelectElement).value;
				change({ sharePercent: value ? Number(value) : null, early: plan.early, byDay: plan.byDay });
			},
		},
		h("option", { value: "", selected: sharePercent === null }, t("Not set")),
		...(sharePercent === 0 ? [h("option", { value: "0", selected: true }, "0%")] : []),
		...shares.map((each) => h("option", { value: String(each), selected: each === sharePercent }, `${each}%`)),
	);
	const pace = h(
		"select",
		{
			class: "settings-select",
			"aria-label": t("Pace"),
			disabled: busy,
			dataset: { focusKey: `plan-pace:${plan.loginId}` },
			onchange: (event: Event) => {
				const chosen = PACES.find((each) => each.id === (event.target as HTMLSelectElement).value);
				if (chosen) change({ sharePercent, early: chosen.early, byDay: chosen.byDay });
			},
		},
		...PACES.map((each) =>
			h(
				"option",
				{ value: each.id, selected: each.early === plan.early && each.byDay === plan.byDay },
				paceName(each.id),
			),
		),
	);
	const title =
		room === null || room.places === null
			? t("Room is not known yet")
			: room.places === 1
				? t("Room for 1 agent")
				: t("Room for {count} agents", { count: room.places });
	return [
		...(room && sharePercent !== null
			? [
					h(
						"div",
						{ class: "connection-plan-room", role: "status", dataset: { planRoom: room.why } },
						h("strong", null, title),
						h("span", null, reason(room)),
						h(
							"small",
							null,
							plan.fills
								? t("Work this company starts by itself takes these places, and waits when none is free.")
								: t("Shown for now only: it starts and stops no work."),
						),
					),
				]
			: []),
		choiceRow(
			t("This company's share of the plan"),
			others > 0 ? t("Your other companies have {percent}% of it.", { percent: others }) : null,
			share,
		),
		...(sharePercent === null ? [] : [choiceRow(t("Pace"), t("The week is the plan's own. Day is 8 to 24."), pace)]),
	];
}
