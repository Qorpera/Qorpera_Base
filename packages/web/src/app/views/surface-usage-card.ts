import type { SurfaceSession } from "@qorpera/contracts";
import { button, fmtTime } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { waitsOnUsage } from "../surface-usage.ts";
import type { SurfacesStore } from "../surfaces-store.ts";
import { usageCard } from "./session-execution.ts";

export function usageWaitCard(store: SurfacesStore, session: SurfaceSession): HTMLElement | undefined {
	const wait = waitsOnUsage(session) ? store.myUsageWait(session) : undefined;
	if (!wait) return undefined;
	const account = wait.continueWith?.account ?? t("your other login");
	return usageCard(
		wait.until ? t("Out of usage until {time}", { time: fmtTime(wait.until) }) : t("Out of usage"),
		wait.continueWith
			? t("Keep going with {account}", { account })
			: t("Your turn goes on by itself when it resets."),
		false,
		wait.continueWith
			? [
					button(t("Continue"), () => void store.continueWaiting(session.id), {
						small: true,
						primary: true,
						disabled: Boolean(store.state.busy[`continue:${session.id}`]),
						title: t("Use {account}", { account }),
					}),
				]
			: [],
	);
}
