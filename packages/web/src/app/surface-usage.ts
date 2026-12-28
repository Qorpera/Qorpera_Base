import type { SurfaceSession } from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";
import { claudeLine, waitsForClaude } from "./surface-claude.ts";
import { isRunningSession } from "./surfaces-store.ts";

export function waitsOnUsage(session: SurfaceSession): boolean {
	return isRunningSession(session) && Boolean(session.waitingOnUsage);
}

export function waitsToRun(session: SurfaceSession): boolean {
	return waitsForClaude(session) || waitsOnUsage(session);
}

export function waitLine(session: SurfaceSession): string | undefined {
	return claudeLine(session) ?? (waitsOnUsage(session) ? t("Waiting for usage to reset") : undefined);
}
