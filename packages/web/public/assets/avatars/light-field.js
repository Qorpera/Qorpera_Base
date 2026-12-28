"use strict";

(() => {
	const linearChannels = Array.from({ length: 256 }, (_, index) => {
		const channel = index / 255;
		return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
	});
	const lightRange = .16;
	const rangeWeights = Float32Array.from({ length: 1025 }, (_, index) => Math.exp(-.5 * (index / 256) ** 2));

	function lightField(pixels, coverage, eyes, width, height) {
		const count = width * height;
		let stops = new Float32Array(count);
		for (let index = 0; index < count; index++) {
			const offset = index * 4;
			const light = linearChannels[pixels[offset]] * .2126 + linearChannels[pixels[offset + 1]] * .7152 + linearChannels[pixels[offset + 2]] * .0722;
			stops[index] = Math.log2(Math.max(.0001, light));
		}
		const scale = width / 512;
		const radius = Math.round(9 * scale);
		const spatial = Float32Array.from({ length: radius * 2 + 1 }, (_, index) => Math.exp(-.5 * ((index - radius) / (4.5 * scale)) ** 2));
		const counts = new Uint8Array(count);
		for (let index = 0; index < count; index++) counts[index] = coverage[index] < .5 || (eyes && eyes[index]) ? 0 : 1;
		let output = new Float32Array(count);
		for (let pass = 0; pass < 3; pass++) {
			for (let direction = 0; direction < 2; direction++) {
				const vertical = direction === 1;
				const limit = vertical ? height : width;
				const stride = vertical ? width : 1;
				for (let y = 0; y < height; y++) {
					for (let x = 0; x < width; x++) {
						const index = y * width + x;
						const centre = stops[index];
						output[index] = centre;
						if (!coverage[index]) continue;
						const position = vertical ? y : x;
						const from = position < radius ? -position : -radius;
						const last = limit - position - 1;
						const to = last < radius ? last : radius;
						let sum = 0;
						let total = 0;
						let neighbor = index + from * stride;
						for (let distance = from; distance <= to; distance++, neighbor += stride) {
							if (counts[neighbor] === 0) continue;
							const value = stops[neighbor];
							const difference = Math.round(Math.abs(value - centre) / lightRange * 256);
							if (difference > 1024) continue;
							const weight = spatial[distance + radius] * rangeWeights[difference] * coverage[neighbor];
							sum += value * weight;
							total += weight;
						}
						if (total) output[index] = sum / total;
					}
				}
				const previous = stops;
				stops = output;
				output = previous;
			}
		}
		return stops;
	}

	if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
		self.onmessage = ({ data }) => {
			const stops = lightField(data.pixels, data.coverage, data.eyes, data.width, data.height);
			self.postMessage({ job: data.job, stops }, [stops.buffer]);
		};
		return;
	}

	const IDLE_RELEASE_MS = 5000;
	const url = document.currentScript?.src;
	const pool = [];
	const jobs = new Map();
	let next = 0;
	let jobCount = 0;
	let idleTimer = 0;
	let broken = !url || typeof Worker !== "function";

	function clearIdleTimer() {
		if (!idleTimer) return;
		if (typeof clearTimeout === "function") clearTimeout(idleTimer);
		idleTimer = 0;
	}

	function releasePool() {
		clearIdleTimer();
		if (jobs.size > 0) return;
		for (let index = 0; index < pool.length; index++) {
			try {
				pool[index].terminate?.();
			} catch {}
		}
		pool.length = 0;
		next = 0;
	}

	function scheduleIdleRelease() {
		clearIdleTimer();
		if (jobs.size > 0 || pool.length === 0 || typeof setTimeout !== "function") return;
		idleTimer = setTimeout(releasePool, IDLE_RELEASE_MS);
	}

	function worker() {
		const size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
		if (pool.length < size) {
			const created = new Worker(url);
			created.onmessage = ({ data }) => {
				const job = jobs.get(data.job);
				jobs.delete(data.job);
				job?.resolve(data.stops);
				if (jobs.size === 0) scheduleIdleRelease();
			};
			created.onerror = (event) => {
				event.preventDefault?.();
				broken = true;
				for (const [key, job] of jobs) if (job.worker === created) {
					jobs.delete(key);
					job.resolve(lightField(...job.input));
				}
				releasePool();
			};
			pool.push(created);
			return created;
		}
		return pool[next++ % pool.length];
	}

	function compute(pixels, coverage, eyes, width, height) {
		if (broken) return Promise.resolve(lightField(pixels, coverage, eyes, width, height));
		clearIdleTimer();
		const fallbackInput = [pixels, coverage, eyes, width, height];
		const pixelsCopy = pixels.slice();
		const coverageCopy = coverage.slice();
		const eyesCopy = eyes ? eyes.slice() : null;
		const transfer = eyesCopy
			? [pixelsCopy.buffer, coverageCopy.buffer, eyesCopy.buffer]
			: [pixelsCopy.buffer, coverageCopy.buffer];
		return new Promise((resolve) => {
			let target;
			try {
				target = worker();
			} catch {
				broken = true;
				releasePool();
				resolve(lightField(...fallbackInput));
				return;
			}
			const job = ++jobCount;
			jobs.set(job, { resolve, input: fallbackInput, worker: target });
			target.postMessage({ job, pixels: pixelsCopy, coverage: coverageCopy, eyes: eyesCopy, width, height }, transfer);
		});
	}

	window.QORPERA_LIGHT_FIELD = Object.freeze({ lightField, compute });
})();
