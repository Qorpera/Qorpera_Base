import type { PdfLimits } from "./limits.ts";

export type PdfFailure = "password" | "damaged" | "heavy";

export interface PdfWords {
	readonly page: string;
	readonly larger: string;
	readonly smaller: string;
	readonly more: string;
	readonly incomplete: string;
}

export interface PdfOpen {
	readonly type: "open";
	readonly file: Blob;
	readonly reader: ArrayBuffer;
	readonly painter: ArrayBuffer;
	readonly limits: PdfLimits;
	readonly dark: boolean;
	readonly language: string;
	readonly words: PdfWords;
}

export interface PdfData {
	readonly type: "data";
	readonly kind: PdfDataKind;
	readonly name: string;
	readonly bytes: ArrayBuffer | null;
}

export type PdfDataKind = "cmaps" | "fonts" | "wasm";

export type PdfFrameMessage =
	| { readonly type: "ready" }
	| { readonly type: "opened" }
	| { readonly type: "drawing" }
	| { readonly type: "drawn" }
	| { readonly type: "escape" }
	| { readonly type: "want"; readonly kind: PdfDataKind; readonly name: string }
	| { readonly type: "failed"; readonly why: PdfFailure };
