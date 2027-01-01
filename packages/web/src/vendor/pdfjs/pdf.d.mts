export interface PageViewport {
	readonly width: number;
	readonly height: number;
	readonly rotation: number;
}
export interface RenderTask {
	readonly promise: Promise<void>;
	cancel(): void;
}
export interface PDFPageProxy {
	readonly objs: Iterable<readonly [string, { readonly data?: Uint8Array } | null]>;
	getViewport(options: { scale: number; offsetX?: number; offsetY?: number }): PageViewport;
	render(options: {
		canvas: HTMLCanvasElement;
		viewport: PageViewport;
		annotationMode: number;
		background: string;
	}): RenderTask;
	getTextContent(): Promise<TextContent>;
	cleanup(): boolean;
}
export interface TextContent {
	readonly items: readonly { readonly str?: string; readonly hasEOL?: boolean }[];
}
export interface PDFDocumentProxy {
	readonly numPages: number;
	cleanup(): Promise<void>;
	getPage(pageNumber: number): Promise<PDFPageProxy>;
}
export declare const AnnotationMode: { readonly ENABLE: number };
export declare const GlobalWorkerOptions: { workerPort: Worker | null; rendererPorts: Worker[] };
export declare function getDocument(options: Record<string, unknown>): { readonly promise: Promise<PDFDocumentProxy> };
export declare const OPS: Readonly<Record<string, number>>;
export declare class TextLayer {
	constructor(options: { textContentSource: TextContent; container: HTMLElement; viewport: PageViewport });
	render(): Promise<void>;
}
