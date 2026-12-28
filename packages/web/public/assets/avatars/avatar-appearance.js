"use strict";

(() => {
	const model = window.QORPERA_MOTION_MODEL;
	const palette = Object.freeze([
		{ name: "Charcoal", color: "#312f2d" },
		{ name: "Brown", color: "#87674c" },
		{ name: "Red", color: "#e22538" },
		{ name: "Orange", color: "#f96e2d" },
		{ name: "Gold", color: "#fcb51b" },
		{ name: "Green", color: "#0fbd59" },
		{ name: "Sky", color: "#3faff3" },
		{ name: "Blue", color: "#2047bd" },
		{ name: "Purple", color: "#a145f7" },
		{ name: "Pink", color: "#fa59ac" },
		{ name: "Slate", color: "#6c839b" },
	].map(Object.freeze));
	const selected = new Map();
	const originals = new Map();
	const bodyRgbaCache = new Map();
	const bodyRgbaTimers = new Map();
	const rendered = new Map();
	const materials = new Map();
	const eyeStarts = Object.freeze({ planet: 125, acorn: 100, flame: 72, rocket: 100, crown: 75, heart: 95, star: 41, cloud: 79, bolt: 84, mushroom: 56, moon: 51, puzzle: 32 });
	const sourceShades = Object.freeze({ planet: "#5ec0b5", flame: "#fa752e", heart: "#fb672a" });
	const linearChannels = Array.from({ length: 256 }, (_, index) => {
		const channel = index / 255;
		return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
	});
	const encode = (channel) => Math.round(Math.max(0, Math.min(1, channel <= .0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - .055)) * 255);
	const toneLow = -1.6, toneHigh = .8, toneSamples = 615;
	const toneScale = (toneSamples - 1) / (toneHigh - toneLow);
	const edgeGain = 2;
	const STOP_QUANT = 2048;
	const INV_STOP_QUANT = 1 / STOP_QUANT;
	const INV_255 = 1 / 255;
	const BODY_RGBA_TTL_MS = 10000;

	function toOklab([red, green, blue]) {
		const l = Math.cbrt(.4122214708 * red + .5363325363 * green + .0514459929 * blue);
		const m = Math.cbrt(.2119034982 * red + .6806995451 * green + .1073969566 * blue);
		const s = Math.cbrt(.0883024619 * red + .2817188376 * green + .6299787005 * blue);
		return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
	}

	function fromOklch(lightness, chroma, hue) {
		const a = chroma * Math.cos(hue), b = chroma * Math.sin(hue);
		const l = (lightness + .3963377774 * a + .2158037573 * b) ** 3;
		const m = (lightness - .1055613458 * a - .0638541728 * b) ** 3;
		const s = (lightness - .0894841775 * a - 1.291485548 * b) ** 3;
		return [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s, -.0041960863 * l - .7034186147 * m + 1.707614701 * s];
	}

	function gamutChroma(lightness, hue, limit) {
		const inside = (chroma) => fromOklch(lightness, chroma, hue).every((channel) => channel >= -.0005 && channel <= 1.0005);
		if (inside(limit)) return limit;
		let low = 0, high = limit;
		for (let step = 0; step < 18; step++) {
			const middle = (low + high) / 2;
			if (inside(middle)) low = middle;
			else high = middle;
		}
		return low;
	}

	const light = window.QORPERA_LIGHT_FIELD;

	function avatar(id) {
		const item = model.avatars.find((entry) => entry.id === id);
		if (!item) throw new RangeError("Unknown avatar");
		return item;
	}

	function color(id) {
		return selected.get(id) ?? avatar(id).color;
	}

	function setColor(id, value) {
		const original = avatar(id).color;
		if (value !== original && !palette.some((item) => item.color === value)) throw new RangeError("Unknown avatar color");
		if (value === original) selected.delete(id);
		else selected.set(id, value);
	}

	function material(value) {
		if (!/^#[\da-f]{6}$/.test(value)) throw new RangeError("Invalid avatar color");
		if (materials.has(value)) return materials.get(value);
		const [lightness, a, b] = toOklab([1, 3, 5].map((start) => linearChannels[Number.parseInt(value.slice(start, start + 2), 16)]));
		const hue = Math.atan2(b, a), chroma = Math.hypot(a, b);
		const vivid = chroma < .03 ? chroma : chroma + Math.min(.045, chroma * .25, (gamutChroma(lightness, hue, .4) - chroma) * .85 * Math.min(1, chroma / .1));
		const dark = lightness < .4;
		const ramp = new Uint8ClampedArray(toneSamples * 3);
		for (let sample = 0; sample < toneSamples; sample++) {
			const tone = toneLow + (toneHigh - toneLow) * sample / (toneSamples - 1);
			const shade = tone < 0;
			const level = Math.min(.97, Math.max(.12, lightness + .01 + tone * (dark ? (shade ? .16 : .09) : shade ? .16 : .12)));
			const strength = vivid * (shade ? 1 + Math.min(.18, -tone * .15) : 1 - Math.min(.06, tone * .1));
			const channels = fromOklch(level, gamutChroma(level, hue, strength), hue);
			for (let channel = 0; channel < 3; channel++) ramp[sample * 3 + channel] = encode(channels[channel]);
		}
		materials.set(value, ramp);
		return ramp;
	}

	function releaseBodyRgba(figure) {
		bodyRgbaCache.delete(figure);
		const timer = bodyRgbaTimers.get(figure);
		if (timer !== undefined) {
			if (typeof clearTimeout === "function") clearTimeout(timer);
			bodyRgbaTimers.delete(figure);
		}
	}

	function holdBodyRgba(figure, rgba) {
		releaseBodyRgba(figure);
		bodyRgbaCache.set(figure, rgba);
		if (typeof setTimeout === "function") {
			bodyRgbaTimers.set(figure, setTimeout(() => releaseBodyRgba(figure), BODY_RGBA_TTL_MS));
		}
	}

	function quantizeSamples(stops, median, alpha) {
		const count = stops.length;
		const samples = new Uint16Array(count);
		for (let index = 0; index < count; index++) {
			if (!alpha[index]) continue;
			const tone = Math.max(toneLow, Math.min(toneHigh, stops[index] - median));
			samples[index] = Math.round((tone - toneLow) * toneScale) * 3;
		}
		return samples;
	}

	function paint(id, value, original) {
		const figure = id.endsWith("-face") ? id.slice(0, -5) : id;
		const ramp = material(value);
		const median = originals.get(figure)?.median ?? original.median;
		const { width, height, alpha, eyeBox } = original;
		let samples = original.samples;
		if (!samples || original.median !== median) {
			const count = width * height;
			samples = new Uint16Array(count);
			const quantized = original.stops;
			for (let index = 0; index < count; index++) {
				if (!alpha[index]) continue;
				const tone = Math.max(toneLow, Math.min(toneHigh, quantized[index] * INV_STOP_QUANT - median));
				samples[index] = Math.round((tone - toneLow) * toneScale) * 3;
			}
		}
		const count = width * height;
		const data = new Uint8ClampedArray(count * 4);
		for (let index = 0; index < count; index++) {
			const a = alpha[index];
			if (!a) continue;
			const offset = index * 4;
			const sample = samples[index];
			data[offset] = ramp[sample];
			data[offset + 1] = ramp[sample + 1];
			data[offset + 2] = ramp[sample + 2];
			data[offset + 3] = (a - 127.5) * edgeGain + 127.5;
		}
		if (eyeBox) {
			const { minX, maxX, minY, maxY, stride, data: eyeData } = eyeBox;
			for (let py = minY; py <= maxY; py++) {
				const rowOffset = py * width;
				const eyeRow = (py - minY) * stride;
				for (let px = minX; px <= maxX; px++) {
					const eyeByte = eyeData[eyeRow + (px - minX)];
					if (!eyeByte) continue;
					const index = rowOffset + px;
					if (!alpha[index]) continue;
					const offset = index * 4;
					const eye = eyeByte * INV_255;
					data[offset] += (255 - data[offset]) * eye;
					data[offset + 1] += (255 - data[offset + 1]) * eye;
					data[offset + 2] += (255 - data[offset + 2]) * eye;
				}
			}
		}
		return new ImageData(data, width, height);
	}

	function matchFaceLighting(id, plate, body, width, height) {
		const corrections = model.faces[id].map((eye) => {
			const matrix = Array.from({ length: 3 }, () => Array(6).fill(0));
			const angle = eye.rotation * Math.PI / 180;
			const cosine = Math.cos(angle), sine = Math.sin(angle);
			const radius = eye.height / 2 + 6;
			const left = Math.max(0, Math.floor((eye.x - radius) / 100 * width));
			const right = Math.min(width, Math.ceil((eye.x + radius) / 100 * width));
			const top = Math.max(0, Math.floor((eye.y - radius) / 100 * height));
			const bottom = Math.min(height, Math.ceil((eye.y + radius) / 100 * height));
			for (let y = top; y < bottom; y += 2) {
				for (let x = left; x < right; x += 2) {
					const dx = (x + .5) / width * 100 - eye.x;
					const dy = (y + .5) / height * 100 - eye.y;
					const u = dx * cosine + dy * sine;
					const v = -dx * sine + dy * cosine;
					const distance = Math.hypot(u, Math.max(0, Math.abs(v) - (eye.height - eye.width) / 2)) - eye.width / 2;
					if (distance < 2.5 || distance > 5) continue;
					const offset = (y * width + x) * 4;
					if (body[offset + 3] !== 255 || plate[offset + 3] !== 255 || Math.min(body[offset], body[offset + 1], body[offset + 2]) >= 220) continue;
					const basis = [1, dx / 10, dy / 10];
					for (let row = 0; row < 3; row++) {
						for (let column = 0; column < 3; column++) matrix[row][column] += basis[row] * basis[column];
						for (let channel = 0; channel < 3; channel++) matrix[row][channel + 3] += basis[row] * (body[offset + channel] - plate[offset + channel]);
					}
				}
			}
			if (matrix[0][0] < 12) return { eye, coefficients: Array.from({ length: 3 }, () => [0, 0, 0]) };
			for (let pivot = 0; pivot < 3; pivot++) {
				let largest = pivot;
				for (let row = pivot + 1; row < 3; row++) if (Math.abs(matrix[row][pivot]) > Math.abs(matrix[largest][pivot])) largest = row;
				[matrix[pivot], matrix[largest]] = [matrix[largest], matrix[pivot]];
				const divisor = matrix[pivot][pivot];
				if (Math.abs(divisor) < .000001) return { eye, coefficients: Array.from({ length: 3 }, () => [0, 0, 0]) };
				for (let column = 0; column < 6; column++) matrix[pivot][column] /= divisor;
				for (let row = 0; row < 3; row++) {
					if (row === pivot) continue;
					const amount = matrix[row][pivot];
					for (let column = 0; column < 6; column++) matrix[row][column] -= amount * matrix[pivot][column];
				}
			}
			return { eye, coefficients: matrix.map((row) => row.slice(3)) };
		});
		if (corrections.every(({ coefficients }) => coefficients.every((row) => row.every((value) => value === 0)))) return;
		const invW = 100 / width;
		const invH = 100 / height;
		const count = corrections.length;
		for (let y = 0; y < height; y++) {
			const py = (y + .5) * invH;
			let offset = y * width * 4;
			for (let x = 0; x < width; x++, offset += 4) {
				if (plate[offset + 3] === 0) continue;
				const px = (x + .5) * invW;
				let closest = corrections[0];
				let bestDx = px - closest.eye.x;
				let bestDy = py - closest.eye.y;
				let bestDist = bestDx * bestDx + bestDy * bestDy;
				for (let index = 1; index < count; index++) {
					const item = corrections[index];
					const dx = px - item.eye.x;
					const dy = py - item.eye.y;
					const dist = dx * dx + dy * dy;
					if (dist < bestDist) {
						bestDist = dist;
						bestDx = dx;
						bestDy = dy;
						closest = item;
					}
				}
				const bx = bestDx * .1;
				const by = bestDy * .1;
				const c = closest.coefficients;
				plate[offset] += c[0][0] + bx * c[1][0] + by * c[2][0];
				plate[offset + 1] += c[0][1] + bx * c[1][1] + by * c[2][1];
				plate[offset + 2] += c[0][2] + bx * c[1][2] + by * c[2][2];
			}
		}
	}

	function eyeCover(id, pixels, width, height) {
		const shade = sourceShades[id] ?? avatar(id).color;
		const source = [1, 3, 5].map((start) => Number.parseInt(shade.slice(start, start + 2), 16));
		const eyeChannel = source.indexOf(Math.min(...source));
		const eyeStart = eyeStarts[id] / 255;
		const invEyeRange = 1 / (1 - eyeStart);
		const eyes = model.faces[id].map((eye) => ({
			...eye,
			cosine: Math.cos(eye.rotation * Math.PI / 180),
			sine: Math.sin(eye.rotation * Math.PI / 180),
			halfSeg: (eye.height - eye.width) / 2,
			radiusSq: (eye.width / 2 + 1) ** 2,
		}));
		const cover = new Float32Array(width * height);
		let minX = width, maxX = -1, minY = height, maxY = -1;
		for (const eye of eyes) {
			const pad = Math.max(eye.width, eye.height) / 2 + 2;
			const x0 = Math.max(0, Math.floor((eye.x - pad) / 100 * width));
			const x1 = Math.min(width - 1, Math.ceil((eye.x + pad) / 100 * width));
			const y0 = Math.max(0, Math.floor((eye.y - pad) / 100 * height));
			const y1 = Math.min(height - 1, Math.ceil((eye.y + pad) / 100 * height));
			if (x0 < minX) minX = x0;
			if (x1 > maxX) maxX = x1;
			if (y0 < minY) minY = y0;
			if (y1 > maxY) maxY = y1;
		}
		const invW = 100 / width;
		const invH = 100 / height;
		const eyeCount = eyes.length;
		for (let py = minY; py <= maxY; py++) {
			const y = (py + .5) * invH;
			const rowStart = py * width;
			for (let px = minX; px <= maxX; px++) {
				const index = rowStart + px;
				const offset = index * 4;
				if (!pixels[offset + 3]) continue;
				const x = (px + .5) * invW;
				let inEye = false;
				for (let e = 0; e < eyeCount; e++) {
					const eye = eyes[e];
					const dx = x - eye.x, dy = y - eye.y;
					const u = dx * eye.cosine + dy * eye.sine;
					const v = -dx * eye.sine + dy * eye.cosine;
					const dv = Math.abs(v) - eye.halfSeg;
					const clv = dv > 0 ? dv : 0;
					if (u * u + clv * clv <= eye.radiusSq) {
						inEye = true;
						break;
					}
				}
				if (inEye) cover[index] = Math.max(0, (pixels[offset + eyeChannel] / 255 - eyeStart) * invEyeRange);
			}
		}
		return { cover, minX, maxX, minY, maxY };
	}

	function compactEyeBox(eyeResult, width) {
		const { cover, minX, maxX, minY, maxY } = eyeResult;
		if (maxX < minX || maxY < minY) return null;
		const stride = maxX - minX + 1;
		const data = new Uint8Array(stride * (maxY - minY + 1));
		for (let py = minY; py <= maxY; py++) {
			const rowOffset = py * width;
			const eyeRow = (py - minY) * stride;
			for (let px = minX; px <= maxX; px++) {
				const value = cover[rowOffset + px];
				if (value > 0) data[eyeRow + (px - minX)] = Math.min(255, Math.round(value * 255));
			}
		}
		return { minX, maxX, minY, maxY, stride, data };
	}

	const preparing = new Map();
	function prepare(id, image) {
		const isFace = id.endsWith("-face");
		const figure = isFace ? id.slice(0, -5) : id;
		avatar(figure);
		if (originals.has(id)) return Promise.resolve();
		if (preparing.has(id)) return preparing.get(id);
		const run = (async () => {
			if (isFace && preparing.has(figure)) await preparing.get(figure);
			await prepareNow(id, image, isFace, figure);
		})().finally(() => preparing.delete(id));
		preparing.set(id, run);
		return run;
	}

	async function prepareNow(id, image, isFace, figure) {
		const body = isFace ? originals.get(figure) : null;
		const width = body ? body.width : image.naturalWidth;
		const height = body ? body.height : image.naturalHeight;
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		// WHY: Decoding into explicit sRGB prevents wide-gamut displays from washing out cyan channels.
		const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
		context.drawImage(image, 0, 0, width, height);
		const pixels = context.getImageData(0, 0, width, height);
		canvas.width = canvas.height = 0;
		const rgba = pixels.data;
		if (id === "planet-face") {
			const offsets = [-.03259, -.00343, -.01889];
			for (let index = 0; index < rgba.length; index += 4) {
				rgba[index] += offsets[0] * 255;
				rgba[index + 1] += offsets[1] * 255;
				rgba[index + 2] += offsets[2] * 255;
			}
		} else if (isFace && body) {
			const bodyRgba = bodyRgbaCache.get(figure);
			if (bodyRgba) {
				matchFaceLighting(figure, rgba, bodyRgba, width, height);
				releaseBodyRgba(figure);
			}
		}
		const count = width * height;
		const alpha = new Uint8Array(count);
		for (let index = 0; index < count; index++) alpha[index] = rgba[index * 4 + 3];
		const coverage = new Float32Array(count);
		if (body) {
			const bodyAlpha = body.alpha;
			for (let index = 0; index < count; index++) coverage[index] = bodyAlpha[index] / 255;
		} else {
			for (let index = 0; index < count; index++) coverage[index] = alpha[index] / 255;
		}
		const eyeResult = isFace ? null : eyeCover(figure, rgba, width, height);
		const eyes = eyeResult ? eyeResult.cover : null;
		const stops = light ? await light.compute(rgba, coverage, eyes, width, height) : null;
		if (!stops) throw new Error("Avatar light field unavailable");
		let median = body ? body.median : 0;
		if (!body) {
			const lights = new Float32Array(count);
			let opaqueCount = 0;
			for (let index = 0; index < count; index++) {
				if (coverage[index] === 1 && !(eyes && eyes[index])) lights[opaqueCount++] = stops[index];
			}
			if (opaqueCount) {
				// WHY: Iterative quickselect finds the exact median in O(N) instead of O(N log N) sort on 262k floats.
				const k = opaqueCount >> 1;
				let left = 0;
				let right = opaqueCount - 1;
				while (left < right) {
					const mid = (left + right) >> 1;
					const pivot = lights[mid];
					let i = left;
					let j = right;
					while (i <= j) {
						while (lights[i] < pivot) i++;
						while (lights[j] > pivot) j--;
						if (i <= j) {
							const tmp = lights[i];
							lights[i] = lights[j];
							lights[j] = tmp;
							i++;
							j--;
						}
					}
					if (j < k) left = i;
					if (k < i) right = j;
				}
				median = lights[k];
			}
			if (!originals.has(`${figure}-face`)) holdBodyRgba(figure, rgba);
		}
		const eyeBox = eyeResult ? compactEyeBox(eyeResult, width) : null;
		if (!isFace || body) {
			originals.set(id, { alpha, samples: quantizeSamples(stops, median, alpha), stops: null, eyeBox, median, width, height });
		} else {
			const quantized = new Int16Array(count);
			for (let index = 0; index < count; index++) {
				quantized[index] = Math.max(-32768, Math.min(32767, Math.round(stops[index] * STOP_QUANT)));
			}
			originals.set(id, { alpha, samples: null, stops: quantized, eyeBox, median, width, height });
		}
	}

	const MAX_RENDERED = 48;

	function variant(id, value) {
		const original = originals.get(id);
		if (!original) throw new Error(`Avatar artwork not prepared: ${id}`);
		const key = id + value;
		if (rendered.has(key)) {
			const hit = rendered.get(key);
			rendered.delete(key);
			rendered.set(key, hit);
			return hit;
		}
		if (rendered.size >= MAX_RENDERED) {
			const oldest = rendered.keys().next().value;
			if (oldest !== undefined) {
				const evicted = rendered.get(oldest);
				rendered.delete(oldest);
				if (evicted?.image) evicted.image.width = evicted.image.height = 0;
			}
		}
		const canvas = document.createElement("canvas");
		canvas.width = original.width;
		canvas.height = original.height;
		canvas.getContext("2d", { colorSpace: "srgb" }).putImageData(paint(id, value, original), 0, 0);
		const result = { image: canvas, url: null };
		rendered.set(key, result);
		return result;
	}

	function source(id, value = color(id.endsWith("-face") ? id.slice(0, -5) : id)) {
		const entry = variant(id, value);
		if (!entry.url) entry.url = entry.image.toDataURL("image/png");
		return entry.url;
	}

	function drawable(id, value = color(id)) {
		return variant(id, value).image;
	}

	window.QORPERA_AVATAR_APPEARANCE = Object.freeze({ palette, color, setColor, prepare, source, drawable });
})();
