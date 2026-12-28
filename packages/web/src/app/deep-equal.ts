export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	const aIsArray = Array.isArray(a);
	if (aIsArray !== Array.isArray(b)) return false;
	if (aIsArray) {
		const left = a as readonly unknown[];
		const right = b as readonly unknown[];
		if (left.length !== right.length) return false;
		for (let index = 0; index < left.length; index += 1) {
			if (!deepEqual(left[index], right[index])) return false;
		}
		return true;
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	let leftCount = 0;
	for (const key in left) {
		if (!Object.hasOwn(left, key)) continue;
		const leftValue = left[key];
		if (leftValue === undefined) continue;
		leftCount += 1;
		if (!Object.hasOwn(right, key) || !deepEqual(leftValue, right[key])) return false;
	}
	let rightCount = 0;
	for (const key in right) {
		if (!Object.hasOwn(right, key)) continue;
		if (right[key] !== undefined) rightCount += 1;
	}
	return leftCount === rightCount;
}
