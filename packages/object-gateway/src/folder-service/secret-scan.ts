import { createHash, createHmac } from "node:crypto";

export const SECRET_MIN_BYTES = 8;
export const SECRET_MAX_BYTES = 32 * 1024;
export const SECRET_VALUES_MAX = 4096;
export const SECRET_TAG_BITS = 20;
const WINDOW_LABEL = "qorpera-secret-window/v1";
const VALUE_LABEL = "qorpera-secret-value/v1";
const CONFIRM_FLOOR = 64 * 1024 * 1024;
const CONFIRM_FACTOR = 4;
const ASYNC_SLICE_BYTES = 256 * 1024;
const TAG_SHIFT = 32 - SECRET_TAG_BITS;
const imul = Math.imul;

export const CARRIES = "it carries a secret value";
export const UNCHECKED = "it could not be checked for secret values";

export class SecretRefusal extends Error {
	readonly again: boolean;
	constructor(reason: typeof CARRIES | typeof UNCHECKED, again = false) {
		super(reason);
		this.name = "SecretRefusal";
		this.again = again;
	}
}

export interface SecretValue {
	readonly length: number;
	readonly start: number;
	readonly whole: string;
}

export interface SecretSpec {
	readonly key: string;
	readonly values: readonly SecretValue[];
	readonly confirmFloor: number;
	readonly confirmFactor: number;
}

interface Matcher {
	readonly c0: number;
	readonly c1: number;
	readonly c2: number;
	readonly c3: number;
	readonly c4: number;
	readonly c5: number;
	readonly c6: number;
	readonly c7: number;
	readonly kv: Buffer;
	readonly bitmap: Uint32Array;
	readonly tags: ReadonlyMap<number, ReadonlyMap<number, ReadonlySet<string>>>;
	readonly longest: number;
}

interface Budget {
	left: number;
}

function foundRange(m: Matcher, bytes: Buffer, firstStart: number, last: number, budget: Budget): boolean {
	const first = firstStart < 0 ? 0 : firstStart;
	const end = Math.min(last + 8, bytes.length);
	if (end - first < 8) return false;
	const { c0, c1, c2, c3, c4, c5, c6, c7, bitmap, tags, kv } = m;
	// WHY: preloading 7 bytes and inlining tagOf with signed int32 avoids per-byte calls and HeapNumber boxing under --jitless.
	let hi = ((bytes[first] as number) << 16) | ((bytes[first + 1] as number) << 8) | (bytes[first + 2] as number);
	let lo =
		((bytes[first + 3] as number) << 24) |
		((bytes[first + 4] as number) << 16) |
		((bytes[first + 5] as number) << 8) |
		(bytes[first + 6] as number);
	for (let i = first + 7; i < end; i++) {
		hi = (hi << 8) | (lo >>> 24);
		lo = (lo << 8) | (bytes[i] as number);
		let h = imul(hi ^ c0, c1);
		h ^= h >>> 15;
		h = imul(h ^ lo ^ c2, c3);
		h ^= h >>> 13;
		h = imul(h ^ c4, c5);
		h ^= h >>> 16;
		h = imul(h ^ c6, c7);
		const tag = h >>> TAG_SHIFT;
		if (((bitmap[tag >>> 5] as number) & (1 << (tag & 31))) === 0) continue;
		const start = i - 7;
		for (const [length, wholes] of tags.get(tag) ?? []) {
			if (start + length > bytes.length) continue;
			budget.left -= length;
			if (budget.left < 0) throw new SecretRefusal(UNCHECKED);
			const whole = createHmac("sha256", kv)
				.update(bytes.subarray(start, start + length))
				.digest()
				.toString("base64url", 0, 16);
			if (wholes.has(whole)) return true;
		}
	}
	return false;
}

export class SecretSet {
	readonly #key: Buffer;
	readonly #values: ReadonlyMap<string, SecretValue>;
	#matcher: Matcher | undefined;
	#digest: string | undefined;
	#specPrefix: Buffer | undefined;

	constructor(key: Buffer, values: Iterable<SecretValue>) {
		this.#key = Buffer.from(key);
		const each = new Map<string, SecretValue>();
		for (const v of values) each.set(`${v.length}.${v.start}.${v.whole}`, v);
		this.#values = each;
	}

	get size(): number {
		return this.#values.size;
	}

	get digest(): string {
		if (this.#digest === undefined) {
			const hash = createHash("sha256");
			hash.update(this.#key);
			hash.update("\0");
			for (const id of [...this.#values.keys()].sort()) {
				hash.update(id);
				hash.update("\0");
			}
			this.#digest = hash.digest("hex");
		}
		return this.#digest;
	}

	equals(other: SecretSet): boolean {
		if (other === this) return true;
		if (!this.#key.equals(other.#key) || this.#values.size !== other.#values.size) return false;
		for (const id of this.#values.keys()) if (!other.#values.has(id)) return false;
		return true;
	}

	since(older: SecretSet | undefined): SecretSet {
		if (older === this) return new SecretSet(this.#key, []);
		if (!older || !this.#key.equals(older.#key)) return this;
		return new SecretSet(
			this.#key,
			[...this.#values].filter(([id]) => !older.#values.has(id)).map(([, v]) => v),
		);
	}

	carries(text: string): boolean {
		const m = this.#matching();
		if (!m) return false;
		const bytes = Buffer.from(text);
		return foundRange(m, bytes, 0, bytes.length - 8, { left: Number.POSITIVE_INFINITY });
	}

	scan(size: number): SecretScan {
		return new SecretScan(this.#matching(), Math.max(CONFIRM_FLOOR, CONFIRM_FACTOR * size));
	}

	toSpec(): SecretSpec {
		return {
			key: this.#key.toString("base64url"),
			values: [...this.#values.values()],
			confirmFloor: CONFIRM_FLOOR,
			confirmFactor: CONFIRM_FACTOR,
		};
	}

	specPrefixBuffer(): Buffer {
		if (this.#specPrefix === undefined) {
			const base = JSON.stringify(this.toSpec());
			this.#specPrefix = Buffer.from(`${base.slice(0, -1)},"rebuiltMax":`, "utf8");
		}
		return this.#specPrefix;
	}

	#matching(): Matcher | undefined {
		if (this.#values.size === 0) return undefined;
		if (this.#matcher) return this.#matcher;
		const kw = createHmac("sha256", this.#key).update(WINDOW_LABEL).digest();
		const bitmap = new Uint32Array(2 ** (SECRET_TAG_BITS - 5));
		const tags = new Map<number, Map<number, Set<string>>>();
		let longest = 0;
		for (const v of this.#values.values()) {
			bitmap[v.start >>> 5] = (bitmap[v.start >>> 5] as number) | (1 << (v.start & 31));
			const lengths = tags.get(v.start) ?? new Map<number, Set<string>>();
			tags.set(v.start, lengths);
			const wholes = lengths.get(v.length) ?? new Set<string>();
			lengths.set(v.length, wholes);
			wholes.add(v.whole);
			longest = Math.max(longest, v.length);
		}
		this.#matcher = {
			c0: kw.readInt32BE(0),
			c1: kw.readInt32BE(4) | 1,
			c2: kw.readInt32BE(8),
			c3: kw.readInt32BE(12) | 1,
			c4: kw.readInt32BE(16),
			c5: kw.readInt32BE(20) | 1,
			c6: kw.readInt32BE(24),
			c7: kw.readInt32BE(28) | 1,
			kv: createHmac("sha256", this.#key).update(VALUE_LABEL).digest(),
			bitmap,
			tags,
			longest,
		};
		return this.#matcher;
	}
}

export class SecretScan {
	readonly #m: Matcher | undefined;
	readonly #budget: Budget;
	#tail = Buffer.alloc(0);

	constructor(m: Matcher | undefined, budget: number) {
		this.#m = m;
		this.#budget = { left: budget };
	}

	push(chunk: Buffer): void {
		const m = this.#m;
		if (!m) return;
		const bytes = this.#tail.length === 0 ? chunk : Buffer.concat([this.#tail, chunk]);
		const last = bytes.length - m.longest;
		if (last >= 0 && foundRange(m, bytes, 0, last, this.#budget)) throw new SecretRefusal(CARRIES);
		this.#tail = Buffer.from(bytes.subarray(Math.max(0, last + 1)));
	}

	async pushAsync(chunk: Buffer, sliceBytes = ASYNC_SLICE_BYTES): Promise<void> {
		if (!Number.isSafeInteger(sliceBytes) || sliceBytes < 1)
			throw new RangeError("Secret scan slice size is invalid");
		const m = this.#m;
		if (!m) return;
		const bytes = this.#tail.length === 0 ? chunk : Buffer.concat([this.#tail, chunk]);
		const last = bytes.length - m.longest;
		if (last >= 0) {
			for (let pos = 0; pos <= last; pos += sliceBytes) {
				if (pos > 0) await new Promise<void>((resolve) => setImmediate(resolve));
				const sliceLast = Math.min(last, pos + sliceBytes - 1);
				if (foundRange(m, bytes, pos, sliceLast, this.#budget)) throw new SecretRefusal(CARRIES);
			}
		}
		this.#tail = Buffer.from(bytes.subarray(Math.max(0, last + 1)));
	}

	end(): void {
		const m = this.#m;
		if (m && foundRange(m, this.#tail, 0, this.#tail.length - 8, this.#budget)) throw new SecretRefusal(CARRIES);
		this.#tail = Buffer.alloc(0);
	}
}
