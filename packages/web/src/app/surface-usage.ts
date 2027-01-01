import type { SurfaceSession } from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";
import { clashLine } from "./surface-clashes.ts";
import { claudeLine, waitsForClaude } from "./surface-claude.ts";
import { isRunningSession } from "./surfaces-store.ts";

export function waitsOnUsage(session: SurfaceSession): boolean {
	return isRunningSession(session) && Boolean(session.waitingOnUsage);
}

export function waitsToRun(session: SurfaceSession): boolean {
	return waitsForClaude(session) || waitsOnUsage(session);
}

export function waitLine(session: SurfaceSession): string | undefined {
	return (
		clashLine(session) ?? claudeLine(session) ?? (waitsOnUsage(session) ? t("Waiting for usage to reset") : undefined)
	);
}
