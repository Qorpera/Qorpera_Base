const [BASE, TMIN, TMAX, SKEW, DAMP, FIRST, START] = [36, 1, 26, 38, 700, 72, 128];

function label(encoded: string): string {
	const dash = encoded.lastIndexOf("-");
	const signs = [...encoded.slice(0, Math.max(0, dash))].map((sign) => sign.codePointAt(0)!);
	let [code, at, bias, next] = [START, 0, FIRST, dash + 1];
	while (next < encoded.length) {
		const before = at;
		for (let weight = 1, k = BASE; ; k += BASE) {
			const digit = Number.parseInt(encoded[next++] ?? "", 36);
			if (Number.isNaN(digit)) throw new Error("not punycode");
			const value = digit < 10 ? digit + 26 : digit - 10;
			at += value * weight;
			const threshold = Math.min(TMAX, Math.max(TMIN, k - bias));
			if (value < threshold) break;
			weight *= BASE - threshold;
		}
		const length = signs.length + 1;
		let delta = before === 0 ? Math.floor(at / DAMP) : Math.floor((at - before) / 2);
		delta += Math.floor(delta / length);
		let k = 0;
		for (; delta > ((BASE - TMIN) * TMAX) / 2; k += BASE) delta = Math.floor(delta / (BASE - TMIN));
		bias = k + Math.floor(((BASE - TMIN + 1) * delta) / (delta + SKEW));
		code += Math.floor(at / length);
		at %= length;
		signs.splice(at++, 0, code);
	}
	return String.fromCodePoint(...signs);
}

export function asWritten(name: string): string | undefined {
	if (!/(?:^|\.)xn--/.test(name)) return undefined;
	const host = name.replace(/^\*\./, "");
	try {
		const plain = host
			.split(".")
			.map((part) => (part.startsWith("xn--") ? label(part.slice(4)) : part))
			.join(".");
		// WHY: only what the browser turns into the very same name is shown, so a letter that looks alike never stands for another.
		return new URL(`https://${plain}`).hostname === host
			? `${name.slice(0, name.length - host.length)}${plain}`
			: undefined;
	} catch {
		return undefined;
	}
}
