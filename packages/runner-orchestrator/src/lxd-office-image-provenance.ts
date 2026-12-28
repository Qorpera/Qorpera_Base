import { createHash } from "node:crypto";

export function officeRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.getPrototypeOf(value) !== Object.prototype ||
		Object.keys(value).length !== keys.length ||
		Object.keys(value).sort().join() !== [...keys].sort().join()
	)
		throw new Error("INVALID_OFFICE_PHYSICAL_RECORD");
	return value as Record<string, unknown>;
}

export function officeSha(value: unknown): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("INVALID_OFFICE_SHA256");
	return value;
}

export function officeCanonical(value: unknown): string {
	const sorted = (input: unknown): unknown => {
		if (Array.isArray(input)) return input.map(sorted);
		if (!input || typeof input !== "object") return input;
		return Object.fromEntries(
			Object.keys(input)
				.sort()
				.map((key) => [key, sorted((input as Record<string, unknown>)[key])]),
		);
	};
	return JSON.stringify(sorted(value));
}

export function officeDigest(value: unknown): string {
	return createHash("sha256").update(officeCanonical(value)).digest("hex");
}
