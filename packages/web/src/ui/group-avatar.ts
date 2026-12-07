import type { HostedStaffAgent } from "../cloud/types.ts";
import { agentColor, type FigureId, figureArtwork, figureFor, nativeColorOf, watchDetachedNode } from "./avatar.ts";
import { bucketOf, level } from "./figure-levels.ts";
import type { FigureArtwork } from "./figure-motion.ts";
import { designPx } from "./scale.ts";

export interface GroupAvatarOptions {
	width?: number;
	height?: number;
	selected?: boolean;
}
interface MemberFigure {
	figure: FigureId;
	color: string;
}
interface Group {
	canvas: HTMLCanvasElement;
	width: number;
	height: number;
	selected: boolean;
	count: number;
	members: MemberFigure[];
	artwork: FigureArtwork;
	ready: boolean;
}
interface Mask {
	canvas: HTMLCanvasElement;
	margin: number;
}

const loaded = new WeakMap<FigureArtwork["prepare"], Map<FigureId, Promise<void>>>();
const masks = new WeakMap<FigureArtwork["prepare"], Map<string, Mask>>();
const groups = new Map<HTMLCanvasElement, Group>();
const parked = new WeakMap<HTMLCanvasElement, Group>();
let themeMutations: MutationObserver | undefined;
let resize: ResizeObserver | undefined;
let lifetime: AbortController | undefined;

function layout(count: number): readonly (readonly [number, number, number])[] {
	if (count <= 1) return [[2, 0, 44]];
	if (count === 2)
		return [
			[4, 2, 27],
			[17, 15, 27],
		];
	if (count === 3)
		return [
			[12.5, 2, 23],
			[5, 17, 23],
			[20, 17, 23],
		];
	return [
		[5.5, 3, 23],
		[20.5, 3, 23],
		[5.5, 18, 23],
		[20.5, 18, 23],
	];
}

function prepare(artwork: FigureArtwork, figure: FigureId): Promise<void> {
	let cache = loaded.get(artwork.prepare);
	if (!cache) {
		cache = new Map();
		loaded.set(artwork.prepare, cache);
	}
	let pending = cache.get(figure);
	if (!pending) {
		const image = new Image();
		image.src = new URL(`./assets/avatars/status-2d-v1/${figure}.webp`, document.baseURI).href;
		pending = image
			.decode()
			.then(() => artwork.prepare(figure, image))
			.catch((error: unknown) => {
				cache.delete(figure);
				throw error;
			});
		cache.set(figure, pending);
	}
	return pending;
}

function horizontalMax(
	alpha: Uint8Array,
	rowHasAlpha: Uint8Array,
	width: number,
	height: number,
	halfWidth: number,
	dequeIdx: Int32Array,
	dequeVal: Uint8Array,
): Uint8Array {
	if (halfWidth === 0) return alpha;
	const out = new Uint8Array(width * height);
	for (let y = 0; y < height; y++) {
		if (!rowHasAlpha[y]) continue;
		const rowOffset = y * width;
		let head = 0;
		let tail = 0;
		const pushRight = (x: number) => {
			if (x >= width) return;
			const v = alpha[rowOffset + x]!;
			while (tail > head && dequeVal[tail - 1]! <= v) tail--;
			dequeIdx[tail] = x;
			dequeVal[tail] = v;
			tail++;
		};
		for (let x = 0; x <= Math.min(halfWidth, width - 1); x++) pushRight(x);
		for (let x = 0; x < width; x++) {
			const minIdx = x - halfWidth;
			while (head < tail && dequeIdx[head]! < minIdx) head++;
			out[rowOffset + x] = dequeVal[head]!;
			pushRight(x + halfWidth + 1);
		}
	}
	return out;
}

// WHY: Separable chord-wise horizontal max + vertical tap computes the exact Euclidean disk dilation in O(W*H*R) instead of O(W*H*R^2).
function knockout(artwork: FigureArtwork, figure: FigureId, side: number, radius: number): Mask | undefined {
	let cache = masks.get(artwork.prepare);
	if (!cache) {
		cache = new Map();
		masks.set(artwork.prepare, cache);
	}
	const key = `${figure}:${side}:${radius}`;
	const cached = cache.get(key);
	if (cached) return cached;
	const ceilR = Math.ceil(radius);
	const margin = ceilR + 1;
	const canvas = document.createElement("canvas");
	const dim = side + margin * 2;
	canvas.width = canvas.height = dim;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	if (!context) return undefined;
	const color = nativeColorOf(figure);
	context.drawImage(
		level(`${figure}${color}:source`, artwork.drawable(figure, color), bucketOf(side)),
		margin,
		margin,
		side,
		side,
	);
	const source = context.getImageData(0, 0, dim, dim);
	const target = context.createImageData(dim, dim);
	const srcData = source.data;
	const dstData = target.data;
	const alpha = new Uint8Array(dim * dim);
	const rowHasAlpha = new Uint8Array(dim);
	for (let y = 0; y < dim; y++) {
		const rowOffset = y * dim;
		let any = 0;
		for (let x = 0; x < dim; x++) {
			const a = srcData[(rowOffset + x) * 4 + 3]!;
			alpha[rowOffset + x] = a;
			if (a) any = 1;
		}
		rowHasAlpha[y] = any;
	}
	const r2 = radius * radius;
	const halfWidths = new Int32Array(ceilR + 1);
	const hMaxByHalf = new Map<number, Uint8Array>();
	const dequeIdx = new Int32Array(dim);
	const dequeVal = new Uint8Array(dim);
	for (let dy = 0; dy <= ceilR; dy++) {
		const hw = Math.floor(Math.sqrt(Math.max(0, r2 - dy * dy)));
		halfWidths[dy] = hw;
		if (!hMaxByHalf.has(hw)) {
			hMaxByHalf.set(hw, horizontalMax(alpha, rowHasAlpha, dim, dim, hw, dequeIdx, dequeVal));
		}
	}
	const rowPlanes: Uint8Array[] = [];
	for (let dy = -ceilR; dy <= ceilR; dy++) {
		rowPlanes.push(hMaxByHalf.get(halfWidths[Math.abs(dy)]!)!);
	}
	for (let y = 0; y < dim; y++) {
		const rowOffset = y * dim;
		let nearAlpha = false;
		const syMin = Math.max(0, y - ceilR);
		const syMax = Math.min(dim - 1, y + ceilR);
		for (let sy = syMin; sy <= syMax; sy++) {
			if (rowHasAlpha[sy]) {
				nearAlpha = true;
				break;
			}
		}
		if (!nearAlpha) continue;
		for (let x = 0; x < dim; x++) {
			let best = alpha[rowOffset + x]!;
			if (best < 255) {
				for (let sy = syMin; sy <= syMax; sy++) {
					if (!rowHasAlpha[sy]) continue;
					const plane = rowPlanes[sy - y + ceilR]!;
					const v = plane[sy * dim + x]!;
					if (v > best) {
						best = v;
						if (best === 255) break;
					}
				}
			}
			dstData[(rowOffset + x) * 4 + 3] = best;
		}
	}
	context.putImageData(target, 0, 0);
	const mask = { canvas, margin };
	if (cache.size >= 96) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) {
			const evicted = cache.get(oldest);
			cache.delete(oldest);
			if (evicted) evicted.canvas.width = evicted.canvas.height = 0;
		}
	}
	cache.set(key, mask);
	return mask;
}

function draw(group: Group, measured?: DOMRect): void {
	if (!group.ready || !groups.has(group.canvas) || !group.canvas.isConnected) return;
	const { canvas, artwork } = group;
	const ratio = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
	const bounds = measured ?? canvas.getBoundingClientRect();
	canvas.width = Math.max(1, Math.round((bounds.width || group.width) * ratio));
	canvas.height = Math.max(1, Math.round((bounds.height || group.height) * ratio));
	const context = canvas.getContext("2d");
	if (!context) return;
	const scale = Math.min(canvas.width / 48, canvas.height / 44);
	const offsetX = (canvas.width - 48 * scale) / 2,
		offsetY = (canvas.height - 44 * scale) / 2;
	const positions = layout(group.count);
	const dark = document.documentElement.dataset.theme === "dark";
	for (const [index, member] of group.members.entries()) {
		const [x, y, size] = positions[index]!;
		const side = Math.round(size * scale);
		const left = Math.round(x * scale + offsetX),
			top = Math.round(y * scale + offsetY);
		if (index > 0) {
			const mask = knockout(artwork, member.figure, side, 1.2 * scale);
			if (mask) {
				context.globalCompositeOperation = "destination-out";
				context.drawImage(mask.canvas, left - mask.margin, top - mask.margin);
			}
		}
		context.globalCompositeOperation = "source-over";
		const color = dark ? artwork.colorOnDark(member.figure, member.color) : member.color;
		context.drawImage(
			level(`${member.figure}${color}:source`, artwork.drawable(member.figure, color), bucketOf(side)),
			left,
			top,
			side,
			side,
		);
	}
	if (group.count > 4) {
		context.font = `600 ${(group.count > 12 ? 12 : 13) * scale}px -apple-system, BlinkMacSystemFont, sans-serif`;
		context.textAlign = "center";
		context.textBaseline = "middle";
		context.fillStyle = group.selected ? "#ffffff" : dark ? "#c5c5c0" : "#686864";
		context.fillText(`+${group.count - 3}`, offsetX + 32.5 * scale, offsetY + 30.7 * scale);
	}
}

function redrawGroups(targets: Iterable<Group>): void {
	const measured: [Group, DOMRect][] = [];
	for (const group of targets) {
		if (!group.ready || !groups.has(group.canvas) || !group.canvas.isConnected) continue;
		measured.push([group, group.canvas.getBoundingClientRect()]);
	}
	for (const [group, bounds] of measured) draw(group, bounds);
}

function parkGroup(canvas: HTMLCanvasElement, group: Group): void {
	if (groups.get(canvas) !== group) return;
	resize?.unobserve(canvas);
	groups.delete(canvas);
	canvas.width = canvas.height = 0;
	parked.set(canvas, group);
	canvas.dataset.avatarDisposed = "true";
	if (groups.size) return;
	resize?.disconnect();
	themeMutations?.disconnect();
	lifetime?.abort();
	resize = undefined;
	themeMutations = undefined;
	lifetime = undefined;
}

export function reviveGroupAvatars(root: ParentNode): void {
	const reviveOne = (canvas: HTMLCanvasElement) => {
		if (!canvas.isConnected) return;
		const group = parked.get(canvas);
		if (!group) return;
		parked.delete(canvas);
		delete canvas.dataset.avatarDisposed;
		groups.set(canvas, group);
		observe();
		resize?.observe(canvas);
		watchDetachedNode(canvas, () => parkGroup(canvas, group));
		if (group.ready) {
			try {
				draw(group);
			} catch (error) {
				console.error("group avatar revive failed:", error);
			}
			return;
		}
		void Promise.all(group.members.map(({ figure }) => prepare(group.artwork, figure)))
			.then(() => {
				group.ready = true;
				draw(group);
			})
			.catch(() => {});
	};
	if (root instanceof HTMLCanvasElement && root.dataset.avatarDisposed === "true") reviveOne(root);
	for (const canvas of root.querySelectorAll<HTMLCanvasElement>("[data-avatar-disposed]")) reviveOne(canvas);
}

function observe(): void {
	if (lifetime) return;
	lifetime = new AbortController();
	if (typeof ResizeObserver !== "undefined") {
		resize = new ResizeObserver((entries) => {
			const targets: Group[] = [];
			for (const entry of entries) {
				const group = groups.get(entry.target as HTMLCanvasElement);
				if (group) targets.push(group);
			}
			if (targets.length) redrawGroups(targets);
		});
	}
	themeMutations = new MutationObserver(() => redrawGroups(groups.values()));
	themeMutations.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["data-theme"],
	});
	window.addEventListener("resize", () => redrawGroups(groups.values()), { signal: lifetime.signal });
}

export function groupAvatar(agents: readonly HostedStaffAgent[], options: GroupAvatarOptions = {}): HTMLElement {
	const canvas = document.createElement("canvas");
	canvas.className = "group-chat-avatar";
	canvas.setAttribute("aria-hidden", "true");
	const width = options.width ?? 48,
		height = options.height ?? 44;
	canvas.style.width = `var(--group-avatar-width, ${designPx(width)})`;
	canvas.style.height = `var(--group-avatar-height, ${designPx(height)})`;
	canvas.width = Math.max(1, Math.round(width * 2));
	canvas.height = Math.max(1, Math.round(height * 2));
	const artwork = figureArtwork();
	if (!artwork || !agents.length) return canvas;
	const members = agents.slice(0, agents.length > 4 ? 3 : 4).map((agent) => {
		const figure = figureFor(agent);
		return {
			figure,
			color: agentColor(agent, figure),
		};
	});
	const group: Group = {
		canvas,
		width,
		height,
		selected: Boolean(options.selected),
		count: agents.length,
		members,
		artwork,
		ready: false,
	};
	groups.set(canvas, group);
	observe();
	resize?.observe(canvas);
	watchDetachedNode(canvas, () => parkGroup(canvas, group));
	void Promise.all(members.map(({ figure }) => prepare(artwork, figure)))
		.then(() => {
			group.ready = true;
			draw(group);
		})
		.catch(() => {});
	return canvas;
}
