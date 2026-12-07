export const DEFAULT_TOOL_JSON_MAX_BYTES = 64 * 1024;

const SAFE_ASCII_JSON_STRING = /^[\u0020-\u0021\u0023-\u005b\u005d-\u007e]*$/;

export function cloudToolJsonText(value: unknown, limit = DEFAULT_TOOL_JSON_MAX_BYTES): string {
	let nodes = 0;
	let remainingBytes = limit;
	const charge = (bytes: number): void => {
		remainingBytes -= bytes;
		if (remainingBytes < 0) throw new Error("Tool JSON exceeds its byte limit");
	};
	const encodeString = (text: string, extraBytes: number): string => {
		if (text.length > limit) throw new Error("Tool JSON exceeds its byte limit");
		if (SAFE_ASCII_JSON_STRING.test(text)) {
			charge(text.length + 2 + extraBytes);
			return `"${text}"`;
		}
		if (Buffer.byteLength(text) > limit) throw new Error("Tool JSON exceeds its byte limit");
		const serialized = JSON.stringify(text);
		charge(Buffer.byteLength(serialized) + extraBytes);
		return serialized;
	};
	const ancestors = new Set<object>();
	const encode = (item: unknown, depth: number): string => {
		if (++nodes > 10_000 || depth > 32) throw new Error("Invalid tool JSON");
		if (item === null) {
			charge(4);
			return "null";
		}
		const type = typeof item;
		if (type === "boolean") {
			charge(item ? 4 : 5);
			return item ? "true" : "false";
		}
		if (type === "string") return encodeString(item as string, 0);
		if (type === "number") {
			if (!Number.isFinite(item)) throw new Error("Invalid tool JSON");
			const text = String(item);
			charge(text.length);
			return text;
		}
		if (!item || type !== "object" || ancestors.has(item)) throw new Error("Invalid tool JSON");
		ancestors.add(item);
		try {
			if (Array.isArray(item)) {
				const len = item.length;
				if (len > 10_000 || Object.keys(item).length !== len) throw new Error("Invalid tool JSON");
				charge(2 + (len > 1 ? len - 1 : 0));
				if (len === 0) return "[]";
				const entries = new Array<string>(len);
				for (let index = 0; index < len; index += 1) {
					const descriptor = Object.getOwnPropertyDescriptor(item, index);
					if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error("Invalid tool JSON");
					entries[index] = encode(descriptor.value, depth + 1);
				}
				return `[${entries.join(",")}]`;
			}
			const proto = Object.getPrototypeOf(item);
			if (proto !== Object.prototype && proto !== null) {
				throw new Error("Invalid tool JSON");
			}
			const keys = Object.keys(item);
			const len = keys.length;
			if (len > 10_000) throw new Error("Invalid tool JSON");
			charge(2 + (len > 1 ? len - 1 : 0));
			if (len === 0) return "{}";
			if (len > 1) keys.sort();
			const parts = new Array<string>(len);
			for (let index = 0; index < len; index += 1) {
				const key = keys[index]!;
				const descriptor = Object.getOwnPropertyDescriptor(item, key);
				if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error("Invalid tool JSON");
				parts[index] = `${encodeString(key, 1)}:${encode(descriptor.value, depth + 1)}`;
			}
			return `{${parts.join(",")}}`;
		} finally {
			ancestors.delete(item);
		}
	};
	return encode(value, 0);
}
