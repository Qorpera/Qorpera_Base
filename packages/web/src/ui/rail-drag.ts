import { easing, reducedMotion } from "./motion.ts";
import { uiScale } from "./scale.ts";

export interface RailDrop {
	itemId: string;
	kind: RailDragKind;
	zone: string;
	order: string[];
}

export type RailDragKind = "agent" | "room" | "member" | "surface";

export interface RailDragHooks {
	canDrag(itemId: string): boolean;
	accepts(zone: string, itemId: string): boolean;
	drop(drop: RailDrop): void;
	end(): void;
}

export const RAIL_ITEM = "[data-agent-id], [data-room-id], [data-member-id], [data-surface-id]";
export const railItemId = (element: HTMLElement) =>
	element.dataset.agentId ?? element.dataset.roomId ?? element.dataset.memberId ?? element.dataset.surfaceId;

function escapeAttrValue(value: string): string {
	return typeof CSS !== "undefined" && typeof CSS.escape === "function"
		? CSS.escape(value)
		: value.replace(/["\\]/g, "\\$&");
}

const itemSelector = (itemId: string) => {
	const escaped = escapeAttrValue(itemId);
	return `[data-agent-id="${escaped}"], [data-room-id="${escaped}"], [data-member-id="${escaped}"], [data-surface-id="${escaped}"]`;
};

const LEAVES =
	".rail-row, .rail-pin, .rail-section-title, .rail-hidden-toggle, .rail-drop-slot, .rail-empty, .rail-surface-item, .rail-surface-proposed";

const THRESHOLD = 6;
const EDGE = 40;
const PIN_REACH = 10;
const GLIDE_MS = 260;
const SETTLE_MS = 220;

interface ZoneItemBox {
	readonly item: HTMLElement;
	readonly rect: DOMRect;
}

interface GeometryCache {
	listRect?: DOMRect;
	pinnedEl?: HTMLElement | null;
	pinnedRect?: DOMRect;
	belowPinnedRect?: DOMRect;
	readonly zoneItems: Map<HTMLElement, readonly ZoneItemBox[]>;
}

interface Active {
	itemId: string;
	kind: RailDragKind;
	pointerId: number;
	start: { x: number; y: number };
	offset: { x: number; y: number };
	source: HTMLElement;
	size?: DOMRect;
	ghost?: HTMLElement;
	gap?: HTMLElement;
	home?: { zone: HTMLElement | undefined; index: number };
	zone?: HTMLElement;
	index?: number;
	lastX: number;
	lastY: number;
	geometry: GeometryCache;
}

function layoutRect(element: HTMLElement): DOMRect {
	const rect = element.getBoundingClientRect();
	const moved = getComputedStyle(element).translate;
	if (!moved || moved === "none") return rect;
	const [x = 0, y = 0] = moved.split(/\s+/).map((part) => Number.parseFloat(part) || 0);
	return new DOMRect(rect.left - x, rect.top - y, rect.width, rect.height);
}

export class RailDrag {
	readonly #list: HTMLElement;
	readonly #hooks: () => RailDragHooks;
	readonly #signal: AbortSignal;
	#active: Active | undefined;
	#frame = 0;
	readonly #glides = new Map<Element, Animation>();

	constructor(list: HTMLElement, hooks: () => RailDragHooks, signal: AbortSignal) {
		this.#list = list;
		this.#hooks = hooks;
		this.#signal = signal;
		list.addEventListener(
			"dragstart",
			(event) => {
				if ((event.target as Element).closest?.(`${RAIL_ITEM}, [data-cofounder-id]`)) event.preventDefault();
			},
			{ signal },
		);
		list.addEventListener("pointerdown", (event) => this.#press(event), { signal });
		list.addEventListener("scroll", () => this.#invalidateGeometry(), { signal, passive: true, capture: true });
		window.addEventListener("resize", () => this.#invalidateGeometry(), { signal, passive: true });
		document.addEventListener("pointermove", (event) => this.#move(event), { signal });
		document.addEventListener("pointerup", (event) => this.#release(event), { signal });
		document.addEventListener("pointercancel", () => this.cancel(), { signal });
		document.addEventListener(
			"keydown",
			(event) => {
				if (event.key === "Escape" && this.dragging) {
					event.preventDefault();
					event.stopPropagation();
					this.cancel();
				}
			},
			{ capture: true, signal },
		);
		window.addEventListener("blur", () => this.cancel(), { signal });
		signal.addEventListener("abort", () => this.cancel(), { once: true });
	}

	get dragging(): string | undefined {
		return this.#active?.ghost ? this.#active.itemId : undefined;
	}

	cancel(): void {
		const active = this.#active;
		if (!active) return;
		this.#active = undefined;
		if (!active.ghost) return;
		this.#land(active, active.source, () => active.gap?.remove(), this.#signal.aborted);
		this.#hooks().end();
	}

	#invalidateGeometry(): void {
		const geometry = this.#active?.geometry;
		if (!geometry) return;
		geometry.listRect = undefined;
		geometry.pinnedEl = undefined;
		geometry.pinnedRect = undefined;
		geometry.belowPinnedRect = undefined;
		geometry.zoneItems.clear();
	}

	#compact(): boolean {
		return this.#list.closest(".rail-compact") !== null;
	}

	#press(event: PointerEvent): void {
		if (event.button !== 0 || event.pointerType === "touch" || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		const source = (event.target as Element).closest<HTMLElement>(RAIL_ITEM);
		const itemId = source ? railItemId(source) : undefined;
		if (!source || !itemId || !this.#list.contains(source) || !this.#hooks().canDrag(itemId)) return;
		const rect = source.getBoundingClientRect();
		this.#active = {
			itemId,
			kind: source.dataset.memberId
				? "member"
				: source.dataset.roomId
					? "room"
					: source.dataset.surfaceId
						? "surface"
						: "agent",
			pointerId: event.pointerId,
			start: { x: event.clientX, y: event.clientY },
			offset: { x: event.clientX - rect.left, y: event.clientY - rect.top },
			source,
			lastX: event.clientX,
			lastY: event.clientY,
			geometry: { zoneItems: new Map() },
		};
	}

	#begin(active: Active): void {
		if (!active.source.isConnected) {
			const source = this.#list.querySelector<HTMLElement>(itemSelector(active.itemId));
			if (!source || !this.#hooks().canDrag(active.itemId)) {
				this.#active = undefined;
				return;
			}
			active.source = source;
		}
		const rect = active.source.getBoundingClientRect();
		const ghost = active.source.cloneNode(true) as HTMLElement;
		ghost.classList.add("rail-drag-ghost");
		ghost.classList.toggle("compact", this.#compact());
		ghost.classList.remove("active", "menu-open", "is-drag-source", "is-drag-landing");
		ghost.removeAttribute("href");
		ghost.removeAttribute("id");
		ghost.setAttribute("aria-hidden", "true");
		ghost.style.width = `${rect.width}px`;
		ghost.style.height = `${rect.height}px`;
		active.size = rect;
		const drawn = active.source.querySelectorAll("canvas");
		ghost.querySelectorAll("canvas").forEach((canvas, index) => {
			const from = drawn[index];
			if (from?.width && from.height) canvas.getContext("2d")?.drawImage(from, 0, 0);
		});
		document.body.append(ghost);
		active.ghost = ghost;
		const zone = active.source.closest<HTMLElement>("[data-drop-zone]") ?? undefined;
		const gap = document.createElement("div");
		gap.className = "rail-drop-gap";
		gap.setAttribute("aria-hidden", "true");
		active.gap = gap;
		this.#shape(active, zone);
		active.source.before(gap);
		active.source.classList.add("is-drag-source");
		const index = zone ? this.#items(zone, active).indexOf(gap) : -1;
		active.home = { zone, index };
		active.zone = zone;
		active.index = index < 0 ? undefined : index;
		zone?.classList.add("is-drop-target");
		this.#list.classList.add("rail-dragging");
		this.#list.dataset.dragging = active.kind;
		document.documentElement.classList.add("rail-drag-active");
		getSelection()?.removeAllRanges();
		this.#invalidateGeometry();
		this.#scrollLoop();
	}

	#items(zone: HTMLElement, active: Active): HTMLElement[] {
		return [...zone.querySelectorAll<HTMLElement>(`${RAIL_ITEM}, .rail-drop-gap`)].filter(
			(item) => item !== active.source && item.parentElement?.closest(`${RAIL_ITEM}, [data-drop-zone]`) === zone,
		);
	}

	#zoneItemBoxes(zone: HTMLElement, active: Active): readonly ZoneItemBox[] {
		const cached = active.geometry.zoneItems.get(zone);
		if (cached) return cached;
		const items = this.#items(zone, active).filter((item) => item !== active.gap);
		const boxes = items.map((item) => ({ item, rect: layoutRect(item) }));
		active.geometry.zoneItems.set(zone, boxes);
		return boxes;
	}

	#shape(active: Active, zone: HTMLElement | undefined): void {
		const gap = active.gap!;
		const card = zone?.dataset.dropZone === "pinned";
		gap.classList.toggle("is-pin", card);
		const like = card ? ".rail-pin" : active.kind === "surface" ? ".rail-surface-item" : ".rail-row";
		const sample = active.source.matches(like)
			? undefined
			: ((zone ?? this.#list).querySelector<HTMLElement>(`${like}:not(.is-drag-source)`) ??
				this.#list.querySelector<HTMLElement>(`${like}:not(.is-drag-source)`));
		const rect = sample ? sample.getBoundingClientRect() : active.source.matches(like) ? active.size : undefined;
		gap.style.width = card && rect?.width ? `${rect.width}px` : "";
		gap.style.height = rect?.height ? `${rect.height}px` : "";
	}

	#move(event: PointerEvent): void {
		const active = this.#active;
		if (!active || event.pointerId !== active.pointerId) return;
		if (!active.ghost) {
			if (Math.hypot(event.clientX - active.start.x, event.clientY - active.start.y) < THRESHOLD * uiScale()) return;
			this.#begin(active);
			if (!active.ghost) return;
		}
		event.preventDefault();
		active.lastX = event.clientX;
		active.lastY = event.clientY;
		active.ghost!.style.transform = `translate(${event.clientX - active.offset.x}px, ${event.clientY - active.offset.y}px)`;
		this.#target(event.clientX, event.clientY);
	}

	#target(x: number, y: number): void {
		const active = this.#active!;
		active.geometry.listRect ??= this.#list.getBoundingClientRect();
		const listRect = active.geometry.listRect;
		const inside = x >= listRect.left && x <= listRect.right && y >= listRect.top && y <= listRect.bottom;
		if (!inside) {
			this.#put(active, active.home!.zone, active.home!.index);
			return;
		}
		this.#reach(active, y);
		const zone = document
			.elementsFromPoint(x, y)
			.find(
				(element): element is HTMLElement => element.matches("[data-drop-zone]") && this.#list.contains(element),
			);
		if (!zone || !this.#hooks().accepts(zone.dataset.dropZone!, active.itemId)) return;
		const boxes = this.#zoneItemBoxes(zone, active);
		const grid = zone.dataset.dropZone === "pinned" && !this.#compact();
		let index = boxes.length;
		for (let position = 0; position < boxes.length; position++) {
			const rect = boxes[position]!.rect;
			const before = grid
				? y < rect.top || (y <= rect.bottom && x < rect.left + rect.width / 2)
				: y < rect.top + rect.height / 2;
			if (before) {
				index = position;
				break;
			}
		}
		this.#put(active, zone, index);
	}

	#reach(active: Active, y: number): void {
		const { geometry } = active;
		if (geometry.pinnedEl === undefined) {
			geometry.pinnedEl = this.#list.querySelector<HTMLElement>(':scope > [data-drop-zone="pinned"]');
		}
		const pinned = geometry.pinnedEl;
		const open = this.#list.classList.contains("rail-pin-open");
		let want = false;
		if (pinned && this.#hooks().accepts("pinned", active.itemId)) {
			const margin = PIN_REACH * uiScale();
			if (open) {
				geometry.pinnedRect ??= pinned.getBoundingClientRect();
				want = y <= geometry.pinnedRect.bottom + margin;
			} else {
				const below = pinned.nextElementSibling as HTMLElement | null;
				if (below) {
					geometry.belowPinnedRect ??= layoutRect(below);
					want = y < geometry.belowPinnedRect.top + margin;
				} else {
					want = true;
				}
			}
		}
		if (want !== open) this.#glide(() => this.#list.classList.toggle("rail-pin-open", want));
	}

	#put(active: Active, zone: HTMLElement | undefined, index: number): void {
		const gap = active.gap!;
		if (zone !== active.zone) {
			active.zone?.classList.remove("is-drop-target");
			zone?.classList.add("is-drop-target");
		}
		const home = zone === undefined || (zone === active.home!.zone && index === active.home!.index);
		active.zone = zone;
		active.index = zone ? index : undefined;
		const items = zone ? this.#items(zone, active).filter((item) => item !== gap) : [];
		const at = (): [Element, "before" | "after"] | undefined => {
			if (home) return [active.source, "before"];
			if (index < items.length) return [items[index]!, "before"];
			if (items.length) return [items[items.length - 1]!, "after"];
			return undefined;
		};
		const place = at();
		const already = place
			? place[1] === "before"
				? place[0].previousElementSibling === gap
				: place[0].nextElementSibling === gap
			: gap.parentElement !== null && zone?.contains(gap);
		if (already) return;
		this.#glide(() => {
			this.#shape(active, home ? active.home!.zone : zone);
			if (place) place[0][place[1]](gap);
			else if (zone) {
				const slot = zone.querySelector(":scope > .rail-drop-slot");
				if (slot) slot.before(gap);
				else (zone.querySelector(".rail-section-list") ?? zone).append(gap);
			}
		});
	}

	#glide(change: () => void, skipAnimation = false): void {
		const leaves = [...this.#list.querySelectorAll<HTMLElement>(LEAVES)];
		const from = new Map<HTMLElement, DOMRect>();
		if (!skipAnimation && !reducedMotion()) {
			for (const leaf of leaves) from.set(leaf, leaf.getBoundingClientRect());
		}
		change();
		this.#invalidateGeometry();
		if (skipAnimation || reducedMotion()) {
			for (const anim of this.#glides.values()) anim.cancel();
			this.#glides.clear();
			return;
		}
		const connected: HTMLElement[] = [];
		for (const leaf of leaves) {
			if (!leaf.isConnected || typeof leaf.animate !== "function") continue;
			this.#glides.get(leaf)?.cancel();
			connected.push(leaf);
		}
		const moves: { readonly leaf: HTMLElement; readonly dx: number; readonly dy: number }[] = [];
		for (const leaf of connected) {
			const was = from.get(leaf)!;
			const now = leaf.getBoundingClientRect();
			if (!was.width || !was.height || !now.width || !now.height) continue;
			const dx = was.left - now.left;
			const dy = was.top - now.top;
			if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
			moves.push({ leaf, dx, dy });
		}
		if (!moves.length) return;
		const curve = easing("--ease-spring");
		for (const { leaf, dx, dy } of moves) {
			const glide = leaf.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], {
				duration: GLIDE_MS,
				easing: curve,
			});
			this.#glides.set(leaf, glide);
			const done = () => {
				if (this.#glides.get(leaf) === glide) this.#glides.delete(leaf);
			};
			glide.addEventListener?.("finish", done);
			glide.addEventListener?.("cancel", done);
		}
	}

	#scrollLoop(): void {
		const step = () => {
			const active = this.#active;
			if (!active?.ghost) return;
			const dock = this.#dockAt(active.lastX, active.lastY);
			if ((dock && this.#edgeScroll(dock, active.lastY)) || this.#edgeScroll(this.#list, active.lastY)) {
				this.#invalidateGeometry();
				this.#target(active.lastX, active.lastY);
			}
			this.#frame = requestAnimationFrame(step);
		};
		this.#frame = requestAnimationFrame(step);
	}

	#edgeScroll(scroller: HTMLElement, y: number): boolean {
		const rect = scroller.getBoundingClientRect();
		const edge = EDGE * uiScale();
		const speed =
			y < rect.top + edge
				? -Math.ceil((rect.top + edge - y) / 4)
				: y > rect.bottom - edge
					? Math.ceil((y - (rect.bottom - edge)) / 4)
					: 0;
		if (!speed) return false;
		const before = scroller.scrollTop;
		scroller.scrollTop += speed;
		return scroller.scrollTop !== before;
	}

	// WHY: The rail dock scrolls independently inside the list, so over it the dock scrolls first before the outer list.
	#dockAt(x: number, y: number): HTMLElement | undefined {
		return document
			.elementsFromPoint?.(x, y)
			.find((element): element is HTMLElement => element.matches(".rail-dock") && this.#list.contains(element));
	}

	#release(event: PointerEvent): void {
		const active = this.#active;
		if (!active || event.pointerId !== active.pointerId) return;
		if (!active.ghost) {
			this.#active = undefined;
			return;
		}
		const swallow = (click: MouseEvent) => {
			click.preventDefault();
			click.stopPropagation();
		};
		window.addEventListener("click", swallow, { capture: true, once: true });
		setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
		const { zone, index, home } = active;
		if (!zone?.isConnected || index === undefined || (zone === home!.zone && index === home!.index)) {
			this.cancel();
			return;
		}
		this.#active = undefined;
		const gap = active.gap!;
		const order = this.#items(zone, active).map((item) => (item === gap ? active.itemId : railItemId(item)!));
		const same = gap.classList.contains("is-pin") === active.source.classList.contains("rail-pin");
		const hooks = this.#hooks();
		hooks.drop({ itemId: active.itemId, kind: active.kind, zone: zone.dataset.dropZone!, order });
		if (same) {
			gap.replaceWith(active.source);
			active.source.classList.replace("is-drag-source", "is-drag-landing");
		}
		hooks.end();
		gap.remove();
		const selector = itemSelector(active.itemId);
		const landed =
			(same && active.source.isConnected ? active.source : undefined) ??
			(zone.isConnected ? zone.querySelector<HTMLElement>(selector) : null) ??
			this.#list.querySelector<HTMLElement>(selector) ??
			active.source;
		if (landed !== active.source) active.source.classList.remove("is-drag-source");
		this.#land(active, landed);
	}

	#land(active: Active, landed: HTMLElement, change?: () => void, immediate = false): void {
		cancelAnimationFrame(this.#frame);
		document.documentElement.classList.remove("rail-drag-active");
		const ghost = active.ghost!;
		this.#glide(() => {
			change?.();
			active.zone?.classList.remove("is-drop-target");
			this.#list.classList.remove("rail-dragging", "rail-pin-open");
			delete this.#list.dataset.dragging;
			active.source.classList.remove("is-drag-source");
			if (!immediate && landed.isConnected) landed.classList.add("is-drag-landing");
		}, immediate);
		const done = () => {
			ghost.remove();
			landed.classList.remove("is-drag-landing");
		};
		if (immediate || !landed.isConnected || reducedMotion() || typeof ghost.animate !== "function") {
			done();
			return;
		}
		const to = layoutRect(landed);
		const from = ghost.getBoundingClientRect();
		const fits = Math.abs(to.width - from.width) < 2 && Math.abs(to.height - from.height) < 2;
		const left = to.left + (to.width - from.width) / 2;
		const top = to.top + (to.height - from.height) / 2;
		const flight = ghost.animate(
			[
				{ transform: ghost.style.transform },
				{ transform: `translate(${left}px, ${top}px)`, ...(fits ? {} : { opacity: 0 }) },
			],
			{ duration: SETTLE_MS, easing: easing("--ease-out"), fill: "forwards" },
		);
		flight.addEventListener?.("finish", done);
		flight.addEventListener?.("cancel", done);
		setTimeout(done, SETTLE_MS + 200);
	}
}
