const MAX_LEVELS = 128;
const levels = new Map<string, HTMLCanvasElement>();

export function bucketOf(side: number): number {
	return Math.min(512, 2 ** Math.ceil(Math.log2(Math.max(32, side))));
}

function canvas(size: number): HTMLCanvasElement {
	const created = document.createElement("canvas");
	created.width = created.height = size;
	return created;
}

function storeLevel(levelKey: string, scaled: HTMLCanvasElement): void {
	if (levels.size >= MAX_LEVELS) {
		const oldest = levels.keys().next().value;
		if (oldest !== undefined) {
			const evicted = levels.get(oldest);
			levels.delete(oldest);
			if (evicted) evicted.width = evicted.height = 0;
		}
	}
	levels.set(levelKey, scaled);
}

// WHY: 2:1 halving with "low" quality averages 2x2 pixels without GPU bilinear aliasing on crisp figure silhouettes.
export function level(key: string, image: CanvasImageSource, bucket: number): CanvasImageSource {
	if (bucket >= 512) return image;
	const targetKey = `${key}:${bucket}`;
	const hit = levels.get(targetKey);
	if (hit) {
		levels.delete(targetKey);
		levels.set(targetKey, hit);
		return hit;
	}
	let current: CanvasImageSource = image;
	let size = 512;
	for (let candidate = bucket * 2; candidate < 512; candidate *= 2) {
		const higherKey = `${key}:${candidate}`;
		const higher = levels.get(higherKey);
		if (higher) {
			levels.delete(higherKey);
			levels.set(higherKey, higher);
			current = higher;
			size = candidate;
			break;
		}
	}
	while (size > bucket) {
		size /= 2;
		const next = canvas(size);
		const nc = next.getContext("2d")!;
		nc.imageSmoothingQuality = "low";
		nc.drawImage(current, 0, 0, size, size);
		storeLevel(`${key}:${size}`, next);
		current = next;
	}
	return current;
}

export type Region = [number, number, number, number];

export function alignRegion(region: Region, grid: number): Region {
	const step = 512 / grid;
	const down = (value: number) => Math.min(512, Math.max(0, Math.floor((value - 1) / step) * step));
	const up = (value: number) => Math.min(512, Math.max(0, Math.ceil((value + 1) / step) * step));
	return [down(region[0]), down(region[1]), up(region[2]), up(region[3])];
}

// WHY: WebKit may still read an earlier frame's box canvas asynchronously, so larger boxes allocate a new canvas instead of resizing.
export function boxCanvas(
	boxes: Map<number, HTMLCanvasElement>,
	size: number,
	width: number,
	height: number,
): HTMLCanvasElement {
	const box = boxes.get(size);
	if (!box || box.width < width || box.height < height) {
		const round = (value: number) => Math.min(size, Math.ceil(value / 32) * 32);
		const grown = document.createElement("canvas");
		grown.width = round(Math.max(box?.width ?? 0, width));
		grown.height = round(Math.max(box?.height ?? 0, height));
		boxes.set(size, grown);
		return grown;
	}
	const context = box.getContext("2d")!;
	context.setTransform(1, 0, 0, 1, 0, 0);
	context.clearRect(0, 0, box.width, box.height);
	return box;
}
