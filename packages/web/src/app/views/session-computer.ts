import type {
	MemberAgentComputerStart,
	MemberSessionComputerTarget,
} from "@qorpera/cloud-client/cloud-member-company-computer";
import type { WebCompanyComputer } from "../../cloud/computer.ts";
import type { HostedStaffAgent } from "../../cloud/types.ts";
import { h } from "../../ui/dom.ts";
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
	if (answer.reason === "SITE_UNAVAILABLE") throw new Error("SITE_UNAVAILABLE");
	return { kind: "refused", reason: answer.reason };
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
