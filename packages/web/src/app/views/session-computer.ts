import type {
	MemberAgentComputerStart,
	MemberSessionComputerRefusal,
	MemberSessionComputerTarget,
} from "@qorpera/cloud-client/cloud-member-company-computer";
import type { WebCompanyComputer } from "../../cloud/computer.ts";
import type { SessionSiteOpenRefusal } from "../../cloud/machine-screens.ts";
import type { HostedStaffAgent } from "../../cloud/types.ts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { ComputerPanel, type ComputerPanelOptions } from "./computer.ts";

export interface SessionComputerViewOptions {
	readonly computer: WebCompanyComputer;
	readonly sessionId: string;
	readonly agent: HostedStaffAgent;
	readonly target: () => MemberSessionComputerTarget;
	readonly signal?: AbortSignal;
	readonly onClose?: () => void;
	readonly panel?: Omit<ComputerPanelOptions, "key" | "machines" | "startComputer">;
}

export interface SessionComputerView {
	readonly el: HTMLElement;
	readonly panel: ComputerPanel;
	refresh(): void;
	dispose(): void;
}

export function sessionComputerKey(sessionId: string): string {
	return `session:${sessionId}`;
}

export async function startSessionComputerForPanel(
	computer: Pick<WebCompanyComputer, "startSessionComputer">,
	sessionId: string,
	target: MemberSessionComputerTarget,
	signal: AbortSignal,
): Promise<MemberAgentComputerStart> {
	const answer = await computer.startSessionComputer(sessionId, target, signal);
	if (answer.kind !== "refused")
		return { kind: answer.kind, machineId: answer.machineId, name: answer.name, state: answer.state };
	if (answer.reason === "SITE_UNAVAILABLE" || answer.reason === "SESSION_COMPUTERS_FULL")
		throw new Error(answer.reason);
	return { kind: "refused", reason: answer.reason };
}

export function sessionComputerRefusalText(reason: MemberSessionComputerRefusal | SessionSiteOpenRefusal): string {
	switch (reason) {
		case "SESSION_COMPUTERS_FULL":
			return t("This company already has 3 test computers. Stop one in another session first.");
		case "SITE_UNAVAILABLE":
			return t("This app has no website to open on a computer.");
		case "SITE_NOT_LIVE":
			return t("The app is not live yet.");
		case "PREVIEW_NOT_READY":
			return t("This session's version is still being built. Try again in a moment.");
		case "SESSION_COMPUTER_GONE":
			return t("This computer no longer belongs to the session.");
		case "SITE_UNREACHABLE":
			return t("The computer cannot reach the app right now.");
		case "SITE_PRIVATE_ON_CUSTOM_DOMAIN":
			return t(
				"The live app is private on its own domain, so it cannot open on a computer. Try this session's version.",
			);
		case "START_TOO_SOON":
			return t("A computer was started for this session a moment ago. Try again in a minute.");
		case "MACHINES_UNAVAILABLE":
			return t("No server can run a computer right now. Try again later.");
		case "MACHINE_TOO_LARGE":
			return t("No server is large enough for a computer with a screen.");
		default:
			return t("The computer could not be started. Try again.");
	}
}

export function mountSessionComputer(options: SessionComputerViewOptions): SessionComputerView {
	const stop = new AbortController();
	const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
	const panel = new ComputerPanel(
		options.agent,
		options.computer,
		signal,
		{
			...options.panel,
			key: sessionComputerKey(options.sessionId),
			machines: async (read) => (await options.computer.sessionComputer(options.sessionId, read)).machines,
			startComputer: (read) =>
				startSessionComputerForPanel(options.computer, options.sessionId, options.target(), read),
		},
		{ asked: true },
	);
	const el = h("div", { class: "session-computer" });
	panel.attach(el, () => options.onClose?.());
	return {
		el,
		panel,
		refresh: () => panel.ask(),
		dispose: () => {
			panel.dispose();
			stop.abort();
		},
	};
}
