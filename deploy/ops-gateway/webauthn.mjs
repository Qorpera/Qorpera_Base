import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";

export const SUPPORTED_COSE_ALGS = Object.freeze([-7, -8, -257]);

const MAX_CBOR_DEPTH = 16;

function fromBase64Url(value, label) {
	if (typeof value !== "string" || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
		throw new Error(`Invalid base64url for ${label}`);
	}
	return Buffer.from(value, "base64url");
}

function toBase64Url(buf) {
	return Buffer.from(buf).toString("base64url");
}

function sha256(buf) {
	return createHash("sha256").update(buf).digest();
}

export function decodeCborItem(buf, offset = 0, depth = 0) {
	if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR nesting limit exceeded");
	if (offset >= buf.length) throw new Error("Unexpected end of CBOR input");
	const initial = buf[offset++];
	const major = initial >> 5;
	const info = initial & 0x1f;

	const readUint = () => {
		if (info < 24) return info;
		if (info === 24) {
			if (offset + 1 > buf.length) throw new Error("Truncated CBOR uint8");
			return buf[offset++];
		}
		if (info === 25) {
			if (offset + 2 > buf.length) throw new Error("Truncated CBOR uint16");
			const value = buf.readUInt16BE(offset);
			offset += 2;
			return value;
		}
		if (info === 26) {
			if (offset + 4 > buf.length) throw new Error("Truncated CBOR uint32");
			const value = buf.readUInt32BE(offset);
			offset += 4;
			return value;
		}
		if (info === 27) {
			if (offset + 8 > buf.length) throw new Error("Truncated CBOR uint64");
			const value = Number(buf.readBigUInt64BE(offset));
			offset += 8;
			if (!Number.isSafeInteger(value)) throw new Error("CBOR integer exceeds safe range");
			return value;
		}
		throw new Error(`Unsupported CBOR additional info: ${info}`);
	};

	if (major === 0) return { value: readUint(), offset };
	if (major === 1) return { value: -1 - readUint(), offset };
	if (major === 2) {
		const len = readUint();
		if (offset + len > buf.length) throw new Error("Truncated CBOR bytes");
		return { value: Buffer.from(buf.subarray(offset, offset + len)), offset: offset + len };
	}
	if (major === 3) {
		const len = readUint();
		if (offset + len > buf.length) throw new Error("Truncated CBOR text");
		return { value: buf.subarray(offset, offset + len).toString("utf8"), offset: offset + len };
	}
	if (major === 4) {
		const len = readUint();
		const array = [];
		for (let i = 0; i < len; i++) {
			const item = decodeCborItem(buf, offset, depth + 1);
			array.push(item.value);
			offset = item.offset;
		}
		return { value: array, offset };
	}
	if (major === 5) {
		const len = readUint();
		const map = new Map();
		for (let i = 0; i < len; i++) {
			const keyItem = decodeCborItem(buf, offset, depth + 1);
			offset = keyItem.offset;
			const valItem = decodeCborItem(buf, offset, depth + 1);
			offset = valItem.offset;
			map.set(keyItem.value, valItem.value);
		}
		return { value: map, offset };
	}
	if (major === 7) {
		if (info === 20) return { value: false, offset };
		if (info === 21) return { value: true, offset };
		if (info === 22) return { value: null, offset };
		if (info === 23) return { value: undefined, offset };
	}
	throw new Error(`Unsupported CBOR major type ${major} info ${info}`);
}

export function decodeCbor(buf) {
	const result = decodeCborItem(buf, 0, 0);
	if (result.offset !== buf.length) throw new Error("Trailing bytes after CBOR object");
	return result.value;
}

export function coseKeyToPublicKey(cose) {
	if (!(cose instanceof Map)) throw new Error("COSE key must be a CBOR map");
	const kty = cose.get(1);
	const alg = cose.get(3);
	if (!SUPPORTED_COSE_ALGS.includes(alg)) {
		throw new Error(`Unsupported COSE algorithm: ${alg}`);
	}
	if (kty === 2 && alg === -7) {
		const crv = cose.get(-1);
		const x = cose.get(-2);
		const y = cose.get(-3);
		if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
			throw new Error("Invalid ES256 P-256 COSE key");
		}
		const keyObj = createPublicKey({
			key: { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y) },
			format: "jwk",
		});
		return { algorithm: alg, publicKeyPem: keyObj.export({ type: "spki", format: "pem" }).toString() };
	}
	if (kty === 1 && alg === -8) {
		const crv = cose.get(-1);
		const x = cose.get(-2);
		if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
			throw new Error("Invalid Ed25519 COSE key");
		}
		const keyObj = createPublicKey({
			key: { kty: "OKP", crv: "Ed25519", x: toBase64Url(x) },
			format: "jwk",
		});
		return { algorithm: alg, publicKeyPem: keyObj.export({ type: "spki", format: "pem" }).toString() };
	}
	if (kty === 3 && alg === -257) {
		const n = cose.get(-1);
		const e = cose.get(-2);
		if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length < 1) {
			throw new Error("Invalid RS256 COSE key");
		}
		const keyObj = createPublicKey({
			key: { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e) },
			format: "jwk",
		});
		return { algorithm: alg, publicKeyPem: keyObj.export({ type: "spki", format: "pem" }).toString() };
	}
	throw new Error(`Unsupported COSE key type ${kty} for algorithm ${alg}`);
}

export function parseAuthenticatorData(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 37) {
		throw new Error("authenticatorData is shorter than 37 bytes");
	}
	const rpIdHash = buf.subarray(0, 32);
	const flags = buf[32];
	const signCount = buf.readUInt32BE(33);
	const parsed = {
		rpIdHash,
		flags: {
			up: Boolean(flags & 0x01),
			uv: Boolean(flags & 0x04),
			be: Boolean(flags & 0x08),
			bs: Boolean(flags & 0x10),
			at: Boolean(flags & 0x40),
			ed: Boolean(flags & 0x80),
		},
		signCount,
		attestedCredentialData: null,
	};
	if (parsed.flags.at) {
		let offset = 37;
		if (buf.length < offset + 18) throw new Error("Truncated attestedCredentialData header");
		const aaguid = buf.subarray(offset, offset + 16);
		offset += 16;
		const credIdLength = buf.readUInt16BE(offset);
		offset += 2;
		if (credIdLength === 0 || buf.length < offset + credIdLength) {
			throw new Error("Truncated credentialId in authenticatorData");
		}
		const credentialId = Buffer.from(buf.subarray(offset, offset + credIdLength));
		offset += credIdLength;
		const coseItem = decodeCborItem(buf, offset, 0);
		parsed.attestedCredentialData = {
			aaguid: aaguid.toString("hex"),
			credentialId: toBase64Url(credentialId),
			coseKey: coseItem.value,
		};
	}
	return parsed;
}

function verifyClientData(clientDataBuf, { expectedType, expectedChallenge, expectedOrigins }) {
	let clientData;
	try {
		clientData = JSON.parse(clientDataBuf.toString("utf8"));
	} catch {
		throw new Error("Invalid clientDataJSON");
	}
	if (clientData.type !== expectedType) {
		throw new Error(`Unexpected clientData type: ${clientData.type}`);
	}
	if (typeof clientData.challenge !== "string" || clientData.challenge !== expectedChallenge) {
		throw new Error("WebAuthn challenge mismatch");
	}
	if (typeof clientData.origin !== "string" || !expectedOrigins.includes(clientData.origin)) {
		throw new Error(`WebAuthn origin not allowed: ${clientData.origin}`);
	}
	if (clientData.crossOrigin === true) {
		throw new Error("Cross-origin WebAuthn requests are refused");
	}
	return clientData;
}

export function verifyRegistrationResponse({
	response,
	expectedChallenge,
	expectedOrigins,
	expectedRpId,
	requireUserVerification = true,
}) {
	if (!response || typeof response !== "object") throw new Error("Missing registration response");
	const clientDataBuf = fromBase64Url(response.clientDataJSON, "clientDataJSON");
	verifyClientData(clientDataBuf, {
		expectedType: "webauthn.create",
		expectedChallenge,
		expectedOrigins,
	});
	const attestationBuf = fromBase64Url(response.attestationObject, "attestationObject");
	const attestation = decodeCbor(attestationBuf);
	if (!(attestation instanceof Map)) throw new Error("attestationObject must decode to a map");
	const authDataBuf = attestation.get("authData");
	if (!Buffer.isBuffer(authDataBuf)) throw new Error("Missing authData in attestationObject");
	const authData = parseAuthenticatorData(authDataBuf);
	const expectedRpIdHash = sha256(Buffer.from(expectedRpId, "utf8"));
	if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
		throw new Error("rpIdHash mismatch");
	}
	if (!authData.flags.up) throw new Error("User presence flag not set");
	if (requireUserVerification && !authData.flags.uv) throw new Error("User verification flag not set");
	if (!authData.attestedCredentialData) throw new Error("Missing attestedCredentialData");
	const { algorithm, publicKeyPem } = coseKeyToPublicKey(authData.attestedCredentialData.coseKey);
	return {
		credentialId: authData.attestedCredentialData.credentialId,
		publicKeyPem,
		algorithm,
		signCount: authData.signCount,
		transports: Array.isArray(response.transports)
			? response.transports.filter((item) => typeof item === "string").slice(0, 8)
			: [],
	};
}

export function verifyAuthenticationResponse({
	response,
	credential,
	expectedChallenge,
	expectedOrigins,
	expectedRpId,
	requireUserVerification = true,
}) {
	if (!response || typeof response !== "object") throw new Error("Missing authentication response");
	const clientDataBuf = fromBase64Url(response.clientDataJSON, "clientDataJSON");
	verifyClientData(clientDataBuf, {
		expectedType: "webauthn.get",
		expectedChallenge,
		expectedOrigins,
	});
	const authDataBuf = fromBase64Url(response.authenticatorData, "authenticatorData");
	const signatureBuf = fromBase64Url(response.signature, "signature");
	const authData = parseAuthenticatorData(authDataBuf);
	const expectedRpIdHash = sha256(Buffer.from(expectedRpId, "utf8"));
	if (!timingSafeEqual(authData.rpIdHash, expectedRpIdHash)) {
		throw new Error("rpIdHash mismatch");
	}
	if (!authData.flags.up) throw new Error("User presence flag not set");
	if (requireUserVerification && !authData.flags.uv) throw new Error("User verification flag not set");

	const signedData = Buffer.concat([authDataBuf, sha256(clientDataBuf)]);
	const publicKey = createPublicKey(credential.publicKeyPem);
	const digestAlg = credential.algorithm === -8 ? null : "sha256";
	const ok = verify(digestAlg, signedData, publicKey, signatureBuf);
	if (!ok) throw new Error("Invalid passkey signature");

	if ((credential.signCount > 0 || authData.signCount > 0) && authData.signCount <= credential.signCount) {
		throw new Error("Passkey signCount did not advance");
	}
	return { newSignCount: authData.signCount };
}

export function buildRegistrationOptions({ rpId, rpName, owner, challenge, excludeCredentials = [], requireUserVerification = true }) {
	return {
		challenge,
		rp: { id: rpId, name: rpName },
		user: {
			id: toBase64Url(Buffer.from(owner.id, "utf8")),
			name: owner.name,
			displayName: owner.displayName,
		},
		pubKeyCredParams: SUPPORTED_COSE_ALGS.map((alg) => ({ type: "public-key", alg })),
		timeout: 120_000,
		attestation: "none",
		authenticatorSelection: {
			residentKey: "preferred",
			userVerification: requireUserVerification ? "required" : "preferred",
		},
		excludeCredentials: excludeCredentials.map((cred) => ({
			type: "public-key",
			id: cred.credentialId,
			...(cred.transports?.length ? { transports: cred.transports } : {}),
		})),
	};
}

export function buildAuthenticationOptions({ rpId, challenge, allowCredentials = [], requireUserVerification = true }) {
	return {
		challenge,
		rpId,
		timeout: 120_000,
		userVerification: requireUserVerification ? "required" : "preferred",
		allowCredentials: allowCredentials.map((cred) => ({
			type: "public-key",
			id: cred.credentialId,
			...(cred.transports?.length ? { transports: cred.transports } : {}),
		})),
	};
}
