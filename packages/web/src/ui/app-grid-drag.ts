import { matchesKey } from "./keys.ts";
import { easing, reducedMotion } from "./motion.ts";
import { uiScale } from "./scale.ts";

export interface AppGridDragHooks {
	readonly canDrag: () => boolean;
	readonly drop: (order: string[], moved: string) => void;
	readonly end: () => void;
	readonly canMerge?: (dragged: string, onto: string) => boolean;
	readonly merge?: (dragged: string, onto: string) => void;
}

const ITEM = "[data-app-key]:not(.is-leaving)";
const THRESHOLD = 6;
const GLIDE_MS = 260;
const SETTLE_MS = 220;
const MERGE_MS = 150;
const SWAP_MS = 120;
const MIDDLE_INSET = 0.22;

const keyOf = (element: Element) => (element as HTMLElement).dataset.appKey ?? "";
const itemsIn = (grid: HTMLElement) => [...grid.querySelectorAll<HTMLElement>(`:scope > ${ITEM}`)];

export function orderApps<T>(items: readonly T[], keyOf: (item: T) => string, order: readonly string[]): T[] {
	const place = new Map(order.map((key, index) => [key, index]));
	return items
		.map((item, index) => ({ item, index, at: place.get(keyOf(item)) }))
		.sort((a, b) => (a.at ?? order.length + a.index) - (b.at ?? order.length + b.index))
		.map(({ item }) => item);
}

export function gridOrder(grid: HTMLElement): string[] {
	return itemsIn(grid).map(keyOf);
}

function moveGliding(grid: HTMLElement, item: HTMLElement, before: Element | null, moving: Set<Animation>): void {
	const others = itemsIn(grid).filter((other) => other !== item);
	const from = new Map<HTMLElement, DOMRect>();
	const skip = reducedMotion();
	if (!skip) {
		for (const other of others) from.set(other, other.getBoundingClientRect());
	}
	grid.insertBefore(item, before);
	if (skip) return;
	const moves: { readonly other: HTMLElement; readonly dx: number; readonly dy: number }[] = [];
	for (const other of others) {
		if (typeof other.animate !== "function") continue;
		const was = from.get(other);
		if (!was) continue;
		const now = other.getBoundingClientRect();
		const dx = was.left - now.left;
		const dy = was.top - now.top;
		if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
		moves.push({ other, dx, dy });
	}
	if (!moves.length) return;
	const curve = easing("--ease-spring");
	for (const { other, dx, dy } of moves) {
		track(
			moving,
			other.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], { duration: GLIDE_MS, easing: curve }),
		);
	}
}

function track(moving: Set<Animation>, animation: Animation): void {
	moving.add(animation);
	const done = () => moving.delete(animation);
	animation.addEventListener?.("finish", done);
	animation.addEventListener?.("cancel", done);
}

interface Drag {
	readonly key: string;
	readonly pointerId: number;
	readonly start: { x: number; y: number };
	lifted?: {
		readonly item: HTMLElement;
		readonly offset: { x: number; y: number };
		readonly slots: readonly DOMRect[];
		readonly before: readonly string[];
		frame: DOMRect;
	};
	merging?: { readonly key: string; readonly timer: ReturnType<typeof setTimeout> };
	swapping?: { readonly index: number; readonly timer: ReturnType<typeof setTimeout> };
	at?: { x: number; y: number };
}

export function layoutSlot(grid: HTMLElement, item: HTMLElement, frame = grid.getBoundingClientRect()): DOMRect {
	const base =
		item.offsetParent === grid
			? { x: -grid.clientLeft, y: -grid.clientTop }
			: { x: grid.offsetLeft, y: grid.offsetTop };
	return new DOMRect(
		frame.left + item.offsetLeft - base.x,
		frame.top + item.offsetTop - base.y,
		item.offsetWidth,
		item.offsetHeight,
	);
}

const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

const middleOf = (slot: DOMRect) =>
	new DOMRect(
		slot.left + slot.width * MIDDLE_INSET,
		slot.top + slot.height * MIDDLE_INSET,
		slot.width * (1 - 2 * MIDDLE_INSET),
		slot.height * (1 - 2 * MIDDLE_INSET),
	);

function pastEnd(frame: DOMRect, slots: readonly DOMRect[], x: number, y: number): boolean {
	const last = slots.at(-1);
	if (!last || x < frame.left || x >= frame.right || y >= frame.bottom + last.height) return false;
	return y >= last.bottom || (y >= last.top && x >= last.right);
}

export class AppGridDrag {
	readonly #grid: HTMLElement;
	readonly #hooks: () => AppGridDragHooks;
	readonly #signal: AbortSignal;
	#drag: Drag | undefined;
	readonly #moving = new Set<Animation>();

	constructor(grid: HTMLElement, hooks: () => AppGridDragHooks, signal: AbortSignal) {
		this.#grid = grid;
		this.#hooks = hooks;
		this.#signal = signal;
		grid.addEventListener(
			"dragstart",
			(event) => {
				if ((event.target as Element).closest?.(ITEM)) event.preventDefault();
			},
			{ signal },
		);
		grid.addEventListener("pointerdown", (event) => this.#press(event), { signal });
		window.addEventListener(
			"resize",
			() => {
				if (this.#drag?.lifted) this.#drag.lifted.frame = this.#grid.getBoundingClientRect();
			},
			{ signal, passive: true },
		);
		document.addEventListener("pointermove", (event) => this.#move(event), { signal });
		document.addEventListener("pointerup", (event) => this.#release(event), { signal });
		document.addEventListener("pointercancel", () => this.cancel(), { signal });
		window.addEventListener("blur", () => this.cancel(), { signal });
		document.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || !this.dragging) return;
				event.preventDefault();
				event.stopPropagation();
				this.cancel();
			},
			{ signal, capture: true },
		);
		grid.addEventListener("keydown", (event) => this.#key(event), { signal });
		signal.addEventListener("abort", () => this.cancel(), { once: true });
	}

	get dragging(): boolean {
		return this.#drag?.lifted !== undefined;
	}

	cancel(): void {
		const drag = this.#drag;
		const lifted = drag?.lifted;
		this.#drag = undefined;
		if (drag) this.#stopWaits(drag);
		if (!lifted) return;
		this.#putBack(lifted.before);
		this.#settle(lifted.item, this.#signal.aborted);
		this.#hooks().end();
	}

	#putBack(order: readonly string[]): void {
		const byKey = new Map(itemsIn(this.#grid).map((item) => [keyOf(item), item]));
		for (const key of order) {
			const item = byKey.get(key);
			if (item) this.#grid.append(item);
		}
	}

	#stopWaits(drag: Drag): void {
		if (drag.merging) {
			clearTimeout(drag.merging.timer);
			this.#mark(drag.merging.key, false, drag.lifted?.item);
		}
		if (drag.swapping) clearTimeout(drag.swapping.timer);
		drag.merging = undefined;
		drag.swapping = undefined;
	}

	#mark(key: string, on: boolean, liftedItem = this.#drag?.lifted?.item): void {
		itemsIn(this.#grid)
			.find((item) => keyOf(item) === key)
			?.classList.toggle("is-merge-target", on);
		liftedItem?.classList.toggle("is-merging", on);
	}

	#press(event: PointerEvent): void {
		if (event.button !== 0 || event.pointerType === "touch" || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		const item = (event.target as Element).closest?.<HTMLElement>(ITEM);
		if (!item || item.parentElement !== this.#grid || !this.#hooks().canDrag()) return;
		this.#drag = { key: keyOf(item), pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY } };
	}

	#move(event: PointerEvent): void {
		const drag = this.#drag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		if ((event.buttons & 1) === 0) {
			this.cancel();
			return;
		}
		if (!drag.lifted) {
			const far = Math.hypot(event.clientX - drag.start.x, event.clientY - drag.start.y);
			if (far < THRESHOLD * uiScale()) return;
			const items = itemsIn(this.#grid);
			const item = items.find((candidate) => keyOf(candidate) === drag.key);
			if (!item || !this.#hooks().canDrag()) {
				this.#drag = undefined;
				return;
			}
			for (const animation of [...this.#moving]) animation.finish();
			this.#moving.clear();
			const frame = this.#grid.getBoundingClientRect();
			const slots = items.map((candidate) => layoutSlot(this.#grid, candidate, frame));
			const rect = slots[items.indexOf(item)]!;
			drag.lifted = {
				item,
				offset: { x: drag.start.x - rect.left, y: drag.start.y - rect.top },
				slots,
				before: items.map(keyOf),
				frame,
			};
			item.classList.add("is-lifted");
			this.#grid.classList.add("is-sorting");
		}
		event.preventDefault();
		const { item, slots } = drag.lifted;
		const target = slots.findIndex((slot) => inside(slot, event.clientX, event.clientY));
		const items = itemsIn(this.#grid);
		const hooks = this.#hooks();
		if (!hooks.canMerge || !hooks.merge) {
			const currentIndex = items.indexOf(item);
			if (target >= 0 && items.length === slots.length && currentIndex !== target) {
				const others = items.filter((other) => other !== item);
				moveGliding(this.#grid, item, others[target] ?? null, this.#moving);
				this.#follow(drag.lifted, event.clientX, event.clientY, target);
				return;
			}
			this.#follow(drag.lifted, event.clientX, event.clientY, currentIndex);
			return;
		}
		this.#hover(drag, items, target, event.clientX, event.clientY);
		this.#follow(drag.lifted, event.clientX, event.clientY, items.indexOf(item));
	}

	#hover(drag: Drag, items: readonly HTMLElement[], target: number, x: number, y: number): void {
		const lifted = drag.lifted!;
		drag.at = { x, y };
		const under = target >= 0 ? items[target] : undefined;
		if (!under || under === lifted.item) {
			this.#stopWaits(drag);
			return;
		}
		const key = keyOf(under);
		const hooks = this.#hooks();
		if (inside(middleOf(lifted.slots[target]!), x, y) && hooks.canMerge?.(drag.key, key)) {
			if (drag.swapping) clearTimeout(drag.swapping.timer);
			drag.swapping = undefined;
			if (drag.merging?.key === key) return;
			this.#stopWaits(drag);
			const timer = setTimeout(() => {
				if (this.#drag === drag && drag.merging?.key === key) this.#mark(key, true);
			}, MERGE_MS);
			drag.merging = { key, timer };
			return;
		}
		if (drag.merging) {
			clearTimeout(drag.merging.timer);
			this.#mark(drag.merging.key, false);
			drag.merging = undefined;
		}
		if (drag.swapping?.index === target) return;
		if (drag.swapping) clearTimeout(drag.swapping.timer);
		const timer = setTimeout(() => {
			if (this.#drag !== drag || drag.swapping?.index !== target) return;
			drag.swapping = undefined;
			const now = itemsIn(this.#grid);
			const rest = now.filter((other) => other !== lifted.item);
			if (rest.length + 1 === lifted.slots.length && now.indexOf(lifted.item) !== target) {
				moveGliding(this.#grid, lifted.item, rest[target] ?? null, this.#moving);
				if (drag.at) this.#follow(lifted, drag.at.x, drag.at.y, target);
			}
		}, SWAP_MS);
		drag.swapping = { index: target, timer };
	}

	#follow(lifted: NonNullable<Drag["lifted"]>, x: number, y: number, index?: number): void {
		const { item, offset, slots, frame } = lifted;
		const slot = slots[index ?? itemsIn(this.#grid).indexOf(item)];
		if (!slot) return;
		const left = Math.min(Math.max(x - offset.x, frame.left), frame.right - slot.width);
		const top = Math.min(Math.max(y - offset.y, frame.top), frame.bottom - slot.height);
		item.style.translate = `${left - slot.left}px ${top - slot.top}px`;
	}

	#release(event: PointerEvent): void {
		const drag = this.#drag;
		if (!drag || event.pointerId !== drag.pointerId) return;
		this.#drag = undefined;
		const lifted = drag.lifted;
		if (!lifted) return;
		const guard = new AbortController();
		this.#grid.addEventListener(
			"click",
			(click) => {
				click.preventDefault();
				click.stopPropagation();
				guard.abort();
			},
			{ capture: true, signal: guard.signal },
		);
		setTimeout(() => guard.abort(), 0);
		this.#stopWaits(drag);
		const hooks = this.#hooks();
		const x = event.clientX;
		const y = event.clientY;
		const items = itemsIn(this.#grid);
		const target = lifted.slots.findIndex((slot) => inside(slot, x, y));
		const under = target >= 0 ? items[target] : undefined;
		const merging =
			under &&
			under !== lifted.item &&
			inside(middleOf(lifted.slots[target]!), x, y) &&
			hooks.canMerge?.(drag.key, keyOf(under))
				? keyOf(under)
				: undefined;
		if (merging && hooks.merge) {
			this.#putBack(lifted.before);
			this.#settle(lifted.item);
			hooks.merge(drag.key, merging);
			hooks.end();
			return;
		}
		const rest = items.filter((other) => other !== lifted.item);
		if (rest.length + 1 === lifted.slots.length) {
			if (target >= 0 && items.indexOf(lifted.item) !== target)
				moveGliding(this.#grid, lifted.item, rest[target] ?? null, this.#moving);
			else if (target < 0 && pastEnd(lifted.frame, lifted.slots, x, y) && items.at(-1) !== lifted.item)
				moveGliding(this.#grid, lifted.item, null, this.#moving);
			this.#follow(lifted, x, y);
		}
		this.#settle(lifted.item);
		const order = gridOrder(this.#grid);
		if (order.join("\n") !== lifted.before.join("\n")) hooks.drop(order, drag.key);
		hooks.end();
	}

	#settle(item: HTMLElement, immediate = false): void {
		this.#grid.classList.remove("is-sorting");
		const left = item.style.translate;
		item.style.translate = "";
		item.classList.remove("is-lifted", "is-merging");
		if (immediate) {
			for (const anim of [...this.#moving]) anim.cancel();
			this.#moving.clear();
			return;
		}
		if (!left || reducedMotion() || typeof item.animate !== "function") return;
		track(
			this.#moving,
			item.animate([{ translate: left }, { translate: "0 0" }], {
				duration: SETTLE_MS,
				easing: easing("--ease-out"),
			}),
		);
	}

	#key(event: KeyboardEvent): void {
		if (!event.altKey || this.dragging) return;
		const earlier = event.key === "ArrowLeft" || matchesKey(event, "previous");
		const later = event.key === "ArrowRight" || matchesKey(event, "next");
		if (!earlier && !later) return;
		const item = (event.target as Element).closest?.<HTMLElement>(ITEM);
		if (!item || item.parentElement !== this.#grid || !this.#hooks().canDrag()) return;
		event.preventDefault();
		const items = itemsIn(this.#grid);
		const index = items.indexOf(item);
		const target = items[index + (earlier ? -1 : 1)];
		if (!target) return;
		moveGliding(this.#grid, item, earlier ? target : target.nextElementSibling, this.#moving);
		item.focus({ preventScroll: true });
		const hooks = this.#hooks();
		hooks.drop(gridOrder(this.#grid), keyOf(item));
		hooks.end();
	}
}
