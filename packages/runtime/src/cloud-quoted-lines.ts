const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

export function quotedLines(text: string, mark = "> "): string {
	return text
		.trim()
		.split(LINE_BREAK)
		.map((line) => `${mark}${line}`)
		.join("\n");
}
