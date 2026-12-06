const MAX_CACHED_PUBLIC_KEYS = 512;
type ImportedPublicKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const importedPublicKeys = new Map<string, Promise<ImportedPublicKey>>();

function importPublicKey(publicKey: string): Promise<ImportedPublicKey> {
	const cached = importedPublicKeys.get(publicKey);
	if (cached) {
		importedPublicKeys.delete(publicKey);
		importedPublicKeys.set(publicKey, cached);
		return cached;
	}
	const pending = Promise.resolve()
		.then(() => crypto.subtle.importKey("spki", decode(publicKey), "Ed25519", false, ["verify"]))
		.catch((error) => {
			if (importedPublicKeys.get(publicKey) === pending) importedPublicKeys.delete(publicKey);
			throw error;
		});
	if (importedPublicKeys.size >= MAX_CACHED_PUBLIC_KEYS) {
		const oldest = importedPublicKeys.keys().next().value;
		if (oldest !== undefined) importedPublicKeys.delete(oldest);
	}
	importedPublicKeys.set(publicKey, pending);
	return pending;
}

const BASE64_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < 26; i++) {
	BASE64_DECODE[65 + i] = i;
	BASE64_DECODE[97 + i] = 26 + i;
}
for (let i = 0; i < 10; i++) BASE64_DECODE[48 + i] = 52 + i;
BASE64_DECODE[43] = 62;
BASE64_DECODE[47] = 63;

export class PresenceSignatures {
	readonly #keys = crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]).then((keys) => {
		if (!("publicKey" in keys)) throw new Error("Presence signing key pair unavailable");
		return keys;
	});

	async publicKey(): Promise<string> {
		return base64(await crypto.subtle.exportKey("spki", (await this.#keys).publicKey));
	}

	async sign(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
		return base64(await crypto.subtle.sign("Ed25519", (await this.#keys).privateKey, bytes));
	}

	static async verify(publicKey: string, bytes: Uint8Array<ArrayBuffer>, signature: string): Promise<boolean> {
		try {
			if (!/^[A-Za-z0-9+/]{40,240}={0,2}$/.test(publicKey) || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
			const key = await importPublicKey(publicKey);
			return await crypto.subtle.verify("Ed25519", key, decode(signature), bytes);
		} catch {
			return false;
		}
	}
}

function base64(value: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(value)));
}

function decodeBase64Char(value: string, index: number): number {
	const code = value.charCodeAt(index);
	return code < 128 ? BASE64_DECODE[code]! : -1;
}

function decode(value: string): Uint8Array<ArrayBuffer> {
	const len = value.length;
	if (len === 0 || (len & 3) !== 0) throw new Error("Invalid presence encoding");
	const pad = value.charCodeAt(len - 1) === 0x3d ? (value.charCodeAt(len - 2) === 0x3d ? 2 : 1) : 0;
	const out = new Uint8Array((len >> 2) * 3 - pad);
	const fullEnd = pad > 0 ? len - 4 : len;
	let outIndex = 0;
	for (let i = 0; i < fullEnd; i += 4) {
		const a = decodeBase64Char(value, i);
		const b = decodeBase64Char(value, i + 1);
		const c = decodeBase64Char(value, i + 2);
		const d = decodeBase64Char(value, i + 3);
		if ((a | b | c | d) < 0) throw new Error("Invalid presence encoding");
		const triple = (a << 18) | (b << 12) | (c << 6) | d;
		out[outIndex++] = (triple >> 16) & 0xff;
		out[outIndex++] = (triple >> 8) & 0xff;
		out[outIndex++] = triple & 0xff;
	}
	if (pad === 1) {
		const a = decodeBase64Char(value, fullEnd);
		const b = decodeBase64Char(value, fullEnd + 1);
		const c = decodeBase64Char(value, fullEnd + 2);
		if ((a | b | c) < 0 || (c & 0x03) !== 0) throw new Error("Invalid presence encoding");
		const triple = (a << 18) | (b << 12) | (c << 6);
		out[outIndex++] = (triple >> 16) & 0xff;
		out[outIndex++] = (triple >> 8) & 0xff;
	} else if (pad === 2) {
		const a = decodeBase64Char(value, fullEnd);
		const b = decodeBase64Char(value, fullEnd + 1);
		if ((a | b) < 0 || (b & 0x0f) !== 0) throw new Error("Invalid presence encoding");
		out[outIndex++] = ((a << 2) | (b >> 4)) & 0xff;
	}
	return out;
}
