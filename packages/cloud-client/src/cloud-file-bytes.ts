export const EMPTY_BYTES_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const BYTE_TO_HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

export async function cloudFileBytesSha256(bytes: Uint8Array): Promise<string> {
	const input = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
	const digest = await crypto.subtle.digest("SHA-256", input);
	const view = new Uint8Array(digest);
	let hex = "";
	for (let i = 0; i < view.length; i++) hex += BYTE_TO_HEX[view[i]!]!;
	return hex;
}

const ROUND = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);

export class CloudSha256 {
	readonly #state = new Uint32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	]);
	readonly #words = new Uint32Array(64);
	readonly #block = new Uint8Array(64);
	#filled = 0;
	#length = 0;
	#done = false;

	update(bytes: Uint8Array): this {
		if (this.#done) throw new Error("SHA-256 is already finished");
		this.#length += bytes.byteLength;
		let offset = 0;
		if (this.#filled > 0) {
			const take = Math.min(64 - this.#filled, bytes.byteLength);
			this.#block.set(bytes.subarray(0, take), this.#filled);
			this.#filled += take;
			offset = take;
			if (this.#filled < 64) return this;
			this.#compress(this.#block, 0);
			this.#filled = 0;
		}
		for (; offset + 64 <= bytes.byteLength; offset += 64) this.#compress(bytes, offset);
		this.#block.set(bytes.subarray(offset), 0);
		this.#filled = bytes.byteLength - offset;
		return this;
	}

	hex(): string {
		if (this.#done) throw new Error("SHA-256 is already finished");
		const bits = this.#length * 8;
		const tail = new Uint8Array(this.#filled < 56 ? 64 : 128);
		tail.set(this.#block.subarray(0, this.#filled));
		tail[this.#filled] = 0x80;
		const view = new DataView(tail.buffer);
		view.setUint32(tail.byteLength - 8, Math.floor(bits / 0x100000000));
		view.setUint32(tail.byteLength - 4, bits >>> 0);
		for (let offset = 0; offset < tail.byteLength; offset += 64) this.#compress(tail, offset);
		this.#done = true;
		return Array.from(this.#state, (word) => word.toString(16).padStart(8, "0")).join("");
	}

	#compress(bytes: Uint8Array, offset: number): void {
		const w = this.#words;
		for (let i = 0; i < 16; i++) {
			const at = offset + i * 4;
			w[i] = (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
		}
		for (let i = 16; i < 64; i++) {
			const a = w[i - 15]!;
			const b = w[i - 2]!;
			const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
			const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
		}
		const s = this.#state;
		let a = s[0]!;
		let b = s[1]!;
		let c = s[2]!;
		let d = s[3]!;
		let e = s[4]!;
		let f = s[5]!;
		let g = s[6]!;
		let h = s[7]!;
		for (let i = 0; i < 64; i++) {
			const t1 =
				(h +
					(((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) +
					((e & f) ^ (~e & g)) +
					ROUND[i]! +
					w[i]!) |
				0;
			const t2 =
				((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) +
					((a & b) ^ (a & c) ^ (b & c))) |
				0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		s[0] = (s[0]! + a) | 0;
		s[1] = (s[1]! + b) | 0;
		s[2] = (s[2]! + c) | 0;
		s[3] = (s[3]! + d) | 0;
		s[4] = (s[4]! + e) | 0;
		s[5] = (s[5]! + f) | 0;
		s[6] = (s[6]! + g) | 0;
		s[7] = (s[7]! + h) | 0;
	}
}
