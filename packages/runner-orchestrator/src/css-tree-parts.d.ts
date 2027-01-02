declare module "css-tree/tokenizer" {
	export function tokenize(source: string, each: (type: number, start: number, end: number) => void): void;
	export const tokenNames: readonly string[];
}
declare module "css-tree/utils" {
	export const ident: { decode(value: string): string };
	export const string: { decode(value: string): string };
	export const url: { decode(value: string): string };
}
