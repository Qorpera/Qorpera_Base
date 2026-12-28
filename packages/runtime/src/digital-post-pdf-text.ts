import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { type DigitalPostFile, type DigitalPostLetter, digitalPostLetterText } from "./digital-post-memo.ts";

export const DIGITAL_POST_PDF_TEXT_SOCKET = "/run/qorpera-pdf-text/socket";
export const DIGITAL_POST_PDF_TEXT_MAX_BYTES = 256 * 1024;
export const DIGITAL_POST_PDF_TEXT_MAX_PAGES = 200;
const DEADLINE_MS = 40_000;
const CUT = "[The text stops here. The rest is in the PDF.]";

export type DigitalPostPdfTextFailure = "unavailable" | "timeout" | "failed";

export interface DigitalPostPdfTextReader {
	read(pdf: Uint8Array, signal: AbortSignal): Promise<string | null>;
}

const isPdf = (file: DigitalPostFile): boolean =>
	file.encodingFormat === "application/pdf" ||
	Buffer.from(file.bytes.buffer, file.bytes.byteOffset, Math.min(file.bytes.byteLength, 1024)).includes("%PDF-");

export function digitalPostPdfToRead(letter: DigitalPostLetter): DigitalPostFile | null {
	if (digitalPostLetterText(letter).text !== null) return null;
	return letter.documents.find((document) => document.role === "main")?.files.find(isPdf) ?? null;
}

export function digitalPostPdfTextOf(bytes: Uint8Array, cut: boolean): string | null {
	let text = new TextDecoder().decode(bytes);
	if (cut) text = text.replace(/�+$/, "");
	const pages = text.split("\f");
	if (
		pages.length > DIGITAL_POST_PDF_TEXT_MAX_PAGES + 1 ||
		(pages.length > DIGITAL_POST_PDF_TEXT_MAX_PAGES && (pages[DIGITAL_POST_PDF_TEXT_MAX_PAGES] ?? "").trim() !== "")
	) {
		text = pages.slice(0, DIGITAL_POST_PDF_TEXT_MAX_PAGES).join("\f");
		cut = true;
	}
	text = text
		.replace(/\r\n?/g, "\n")
		.replace(/\f/g, "\n\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!text) return null;
	return cut ? `${text}\n\n${CUT}` : text;
}

export class DigitalPostPdfText implements DigitalPostPdfTextReader {
	readonly #path: string;
	readonly #deadlineMs: number;
	readonly #maxBytes: number;
	readonly #log: (failure: DigitalPostPdfTextFailure) => void;

	constructor(
		options: {
			path?: string;
			deadlineMs?: number;
			maxBytes?: number;
			log?: (failure: DigitalPostPdfTextFailure) => void;
		} = {},
	) {
		this.#path = options.path ?? DIGITAL_POST_PDF_TEXT_SOCKET;
		this.#deadlineMs = options.deadlineMs ?? DEADLINE_MS;
		this.#maxBytes = options.maxBytes ?? DIGITAL_POST_PDF_TEXT_MAX_BYTES;
		this.#log = options.log ?? logFailure();
	}

	async read(pdf: Uint8Array, signal: AbortSignal): Promise<string | null> {
		signal.throwIfAborted();
		const answer = await this.#ask(pdf, signal);
		if ("failure" in answer) {
			this.#log(answer.failure);
			return null;
		}
		return digitalPostPdfTextOf(answer.bytes, answer.cut);
	}

	#ask(
		pdf: Uint8Array,
		signal: AbortSignal,
	): Promise<{ bytes: Buffer; cut: boolean } | { failure: DigitalPostPdfTextFailure }> {
		return new Promise((resolve, reject) => {
			const code = randomBytes(16).toString("hex");
			const trailer = Buffer.from(`\n${code}\n`);
			const limit = this.#maxBytes + trailer.byteLength;
			const chunks: Buffer[] = [];
			let size = 0;
			let connected = false;
			let sent = false;
			let settled = false;
			const socket = connect({ path: this.#path });
			const settle = (): boolean => {
				if (settled) return false;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				socket.destroy();
				return true;
			};
			const finish = (answer: { bytes: Buffer; cut: boolean } | { failure: DigitalPostPdfTextFailure }) => {
				if (settle()) resolve(answer);
			};
			const abort = () => {
				if (settle()) reject(signal.reason);
			};
			const timer = setTimeout(() => finish({ failure: "timeout" }), this.#deadlineMs);
			signal.addEventListener("abort", abort, { once: true });
			socket.on("connect", () => {
				connected = true;
				socket.write(`${code}\n`);
				socket.end(pdf, () => {
					sent = true;
				});
			});
			socket.on("data", (chunk: Buffer) => {
				chunks.push(chunk);
				size += chunk.byteLength;
				if (size > limit) finish({ bytes: Buffer.concat(chunks).subarray(0, this.#maxBytes), cut: true });
			});
			socket.on("end", () => {
				const answer = Buffer.concat(chunks);
				if (
					!sent ||
					answer.byteLength < trailer.byteLength ||
					!answer.subarray(-trailer.byteLength).equals(trailer)
				)
					finish({ failure: "failed" });
				else finish({ bytes: answer.subarray(0, -trailer.byteLength), cut: false });
			});
			socket.on("error", () => finish({ failure: connected ? "failed" : "unavailable" }));
			socket.on("close", () => finish({ failure: "failed" }));
		});
	}
}

function logFailure(): (failure: DigitalPostPdfTextFailure) => void {
	let toldUnavailable = false;
	return (failure) => {
		if (failure === "unavailable") {
			if (toldUnavailable) return;
			toldUnavailable = true;
			console.error(
				"Digital Post PDF text: the pdftotext socket is not there; PDF letters are kept without their text.",
			);
			return;
		}
		console.error(
			failure === "timeout"
				? "Digital Post PDF text: pdftotext took too long; the letter is kept without its text."
				: "Digital Post PDF text: pdftotext could not read a PDF; the letter is kept without its text.",
		);
	};
}
