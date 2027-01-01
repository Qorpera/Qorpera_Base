const MB = 1024 * 1024;

export interface PdfLimits {
	readonly file: number;
	readonly page: number;
	readonly ahead: number;
	readonly picture: number;
	readonly view: number;
	readonly held: number;
	readonly words: number;
}

export const LARGE_SCREEN: PdfLimits = {
	file: 32 * MB,
	page: 240 * MB,
	ahead: 1,
	picture: 8_388_608,
	view: 16_777_216,
	held: 3,
	words: 200,
};
export const SMALL_DEVICE: PdfLimits = {
	file: 32 * MB,
	page: 210 * MB,
	ahead: 0,
	picture: 4_194_304,
	view: 4_194_304,
	held: 2,
	words: 20,
};

export type PdfGuardMessage = { readonly guard: "heavy" | "incomplete" };
