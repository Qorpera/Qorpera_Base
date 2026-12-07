import {
	drawnStaffCharacter,
	STAFF_CHARACTER_BY_TEMPLATE,
	STAFF_CHARACTER_IDS,
	type StaffCharacterId,
} from "@qorpera/cloud-client/staff-characters";
import { AGENT_COLOUR_HEX } from "../cloud/agent-colours.ts";
import type { HostedStaffAgent } from "../cloud/types.ts";
import {
	type Activity,
	type Ask,
	type FigureArtwork,
	type FigureMotion,
	type Gaze,
	type Moment,
	mountFigureMotion,
} from "./figure-motion.ts";
import { phrase, t } from "./preferences.ts";
import { designPx } from "./scale.ts";

interface MotionAvatar {
	id: string;
	name: string;
	color: string;
}
interface AvatarGlobals {
	QORPERA_MOTION_MODEL: {
		avatars: MotionAvatar[];
		faces: FigureArtwork["faces"];
		avatarColor(id: string, surface: "light" | "dark", selectedColor?: string): string;
	};
	QORPERA_AVATAR_APPEARANCE: { palette: { name: string; color: string }[] } & Pick<
		FigureArtwork,
		"prepare" | "drawable"
	>;
}

function globals(): AvatarGlobals | undefined {
	const scope = window as unknown as Partial<AvatarGlobals>;
	if (!scope.QORPERA_MOTION_MODEL || !scope.QORPERA_AVATAR_APPEARANCE) {
		return undefined;
	}
	return scope as AvatarGlobals;
}

export function figureArtwork(): FigureArtwork | undefined {
	const scope = globals();
	if (
		!scope ||
		typeof scope.QORPERA_AVATAR_APPEARANCE.prepare !== "function" ||
		typeof scope.QORPERA_AVATAR_APPEARANCE.drawable !== "function" ||
		typeof scope.QORPERA_MOTION_MODEL.avatarColor !== "function"
	)
		return undefined;
	return {
		faces: scope.QORPERA_MOTION_MODEL.faces,
		prepare: scope.QORPERA_AVATAR_APPEARANCE.prepare,
		drawable: scope.QORPERA_AVATAR_APPEARANCE.drawable,
		colorOnDark: (id, shade) =>
			/^#[\da-f]{6}$/.test(shade) ? scope.QORPERA_MOTION_MODEL.avatarColor(id, "dark", shade) : shade,
	};
}

export const FIGURE_IDS = STAFF_CHARACTER_IDS;
export type FigureId = StaffCharacterId;

const FIGURE_NAMES: Record<FigureId, string> = {
	planet: phrase("planet"),
	acorn: phrase("acorn"),
	flame: phrase("flame"),
	rocket: phrase("rocket"),
	crown: phrase("crown"),
	heart: phrase("heart"),
	star: phrase("star"),
	cloud: phrase("cloud"),
	bolt: phrase("bolt"),
	mushroom: phrase("mushroom"),
	moon: phrase("moon"),
	puzzle: phrase("puzzle"),
};

export function figureName(figure: FigureId): string {
	return t(FIGURE_NAMES[figure]);
}

const FIGURE_BY_TEMPLATE: Record<string, FigureId> = { "co-founder": "crown", ...STAFF_CHARACTER_BY_TEMPLATE };
const COLOR_TOKENS: Record<string, string> = Object.fromEntries(
	Object.entries(AGENT_COLOUR_HEX).map(([colour, hex]) => [`qorpera-${colour}`, hex]),
);

export function colourNameHex(colour: string): string | undefined {
	return COLOR_TOKENS[`qorpera-${colour}`];
}

export function figureFor(agent: Pick<HostedStaffAgent, "id" | "displayName" | "appearance" | "templateId">): FigureId {
	const saved = drawnStaffCharacter(agent.appearance?.creature);
	if (saved) return saved;
	const byTemplate = agent.templateId ? FIGURE_BY_TEMPLATE[agent.templateId] : undefined;
	if (byTemplate) return byTemplate;
	const identity = agent.id || agent.displayName || "";
	let seed = 0;
	for (const character of identity) seed = (seed * 31 + character.charCodeAt(0)) >>> 0;
	return FIGURE_IDS[seed % FIGURE_IDS.length] ?? "crown";
}

export function PALETTE(): { name: string; color: string }[] {
	return globals()?.QORPERA_AVATAR_APPEARANCE.palette ?? [];
}

const COLOR_NAMES: readonly string[] = [
	phrase("Charcoal"),
	phrase("Brown"),
	phrase("Red"),
	phrase("Orange"),
	phrase("Gold"),
	phrase("Green"),
	phrase("Sky"),
	phrase("Blue"),
	phrase("Purple"),
	phrase("Pink"),
	phrase("Slate"),
];

export function colorName(name: string): string {
	return COLOR_NAMES.includes(name) ? t(name) : name;
}

function palette(): string[] {
	return PALETTE().map((entry) => entry.color);
}

export function nativeColorOf(figure: FigureId): string {
	return nativeColor(figure);
}

function nativeColor(figure: FigureId): string {
	const model = globals()?.QORPERA_MOTION_MODEL.avatars.find((item) => item.id === figure);
	return model?.color ?? "#fcb51b";
}

export function agentColor(
	agent: Pick<HostedStaffAgent, "id" | "displayName" | "appearance" | "templateId">,
	figure = figureFor(agent),
): string {
	const stored = (agent.appearance?.color ?? "").trim().toLowerCase();
	const resolved = (COLOR_TOKENS[stored] ?? stored).toLowerCase();
	if (!/^#[0-9a-f]{6}$/.test(resolved)) return nativeColor(figure);
	const choices = palette();
	if (choices.includes(resolved) || resolved === nativeColor(figure).toLowerCase()) return resolved;
	const channels = (hex: string) => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
	const target = channels(resolved);
	const distance = (hex: string) =>
		channels(hex).reduce((sum, value, index) => sum + (value - (target[index] ?? 0)) ** 2, 0);
	return [...choices].sort((left, right) => distance(left) - distance(right))[0] ?? nativeColor(figure);
}

const detachedWatchers = new Map<Element, () => void>();
let sharedObserver: MutationObserver | undefined;
let sharedSweepQueued = false;

function runSharedSweep(): void {
	sharedSweepQueued = false;
	for (const [node, onDetached] of [...detachedWatchers]) {
		if (node.isConnected) continue;
		detachedWatchers.delete(node);
		onDetached();
	}
	if (detachedWatchers.size === 0) {
		sharedObserver?.disconnect();
		sharedObserver = undefined;
	}
}

function scheduleSharedSweep(): void {
	if (sharedSweepQueued) return;
	sharedSweepQueued = true;
	queueMicrotask(runSharedSweep);
}

function mayAffectWatched(records: readonly MutationRecord[]): boolean {
	for (let i = 0; i < records.length; i++) {
		const removed = records[i]!.removedNodes;
		for (let j = 0; j < removed.length; j++) {
			const node = removed[j]!;
			if (node.nodeType !== Node.ELEMENT_NODE) continue;
			const el = node as Element;
			if (detachedWatchers.has(el) || el.childElementCount > 0) return true;
		}
	}
	return false;
}

export function watchDetachedNode(node: Element, onDetached: () => void): void {
	detachedWatchers.set(node, onDetached);
	if (!sharedObserver) {
		sharedObserver = new MutationObserver((records) => {
			if (mayAffectWatched(records)) scheduleSharedSweep();
		});
		sharedObserver.observe(document.documentElement, { childList: true, subtree: true });
	}
	scheduleSharedSweep();
}

export function unwatchDetachedNode(node: Element): void {
	detachedWatchers.delete(node);
	if (detachedWatchers.size === 0) {
		sharedObserver?.disconnect();
		sharedObserver = undefined;
	}
}

interface ParkedFigure {
	figure: FigureId;
	color: string | undefined;
	options: FigureOptions;
}
interface LiveFigure extends ParkedFigure {
	host: HTMLElement;
	rig: FigureMotion;
}
const liveByHost = new Map<Element, LiveFigure>();
const parked = new WeakMap<HTMLElement, ParkedFigure>();

export interface FigureOptions {
	size?: number;
	still?: boolean;
	activity?: Activity;
	identity?: string;
	className?: string;
	ask?: Ask;
	alive?: boolean;
	gaze?: Gaze;
}

export function playFigure(host: Element | null | undefined, kind: Moment): void {
	if (!host) return;
	liveByHost.get(host)?.rig.play(kind);
}

function mountFigure(host: HTMLElement, figure: FigureId, color: string | undefined, options: FigureOptions): void {
	const scope = globals();
	if (!scope) return;
	delete host.dataset.figureDisposed;
	delete host.dataset.motionUnavailable;
	host.replaceChildren();
	const rig = mountFigureMotion(
		host,
		figure,
		color ?? nativeColor(figure),
		{
			faces: scope.QORPERA_MOTION_MODEL.faces,
			prepare: scope.QORPERA_AVATAR_APPEARANCE.prepare,
			drawable: scope.QORPERA_AVATAR_APPEARANCE.drawable,
			colorOnDark: (id, shade) =>
				/^#[\da-f]{6}$/.test(shade) ? scope.QORPERA_MOTION_MODEL.avatarColor(id, "dark", shade) : shade,
		},
		options,
	);
	const entry: LiveFigure = { host, rig, figure, color, options };
	liveByHost.set(host, entry);
	watchDetachedNode(host, () => {
		if (liveByHost.get(host) !== entry) return;
		entry.rig.dispose();
		liveByHost.delete(host);
		parked.set(host, { figure: entry.figure, color: entry.color, options: entry.options });
		host.dataset.figureDisposed = "true";
	});
}

export function reviveFigures(root: ParentNode): void {
	const reviveOne = (host: HTMLElement) => {
		if (!host.isConnected) return;
		const spec = parked.get(host);
		if (!spec) return;
		parked.delete(host);
		try {
			mountFigure(host, spec.figure, spec.color, spec.options);
		} catch (error) {
			console.error("figure revive failed:", error);
		}
	};
	if (root instanceof HTMLElement && root.dataset.figureDisposed === "true") reviveOne(root);
	for (const host of root.querySelectorAll<HTMLElement>("[data-figure-disposed]")) reviveOne(host);
}

export function figureElement(figure: FigureId, color?: string, options: FigureOptions = {}): HTMLElement {
	const host = document.createElement("span");
	host.className = ["figure", options.className].filter(Boolean).join(" ");
	host.setAttribute("aria-hidden", "true");
	if (options.size) host.style.setProperty("--figure-size", designPx(options.size));
	mountFigure(host, figure, color, options);
	return host;
}

export function agentFigure(
	agent: Pick<HostedStaffAgent, "id" | "displayName" | "appearance" | "templateId"> | undefined,
	fallbackName = "",
	options: FigureOptions = {},
): HTMLElement {
	const subject = agent ?? {
		id: "",
		displayName: fallbackName,
		appearance: { color: "", shape: "" },
	};
	const figure = figureFor(subject);
	return figureElement(figure, agentColor(subject, figure), { identity: subject.id || fallbackName, ...options });
}
