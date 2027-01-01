export interface PageViewport {
	readonly width: number;
	readonly height: number;
}
export interface RenderTask {
	readonly promise: Promise<void>;
	cancel(): void;
}
export interface PDFPageProxy {
	getViewport(options: { scale: number }): PageViewport;
	render(options: {
		canvas: HTMLCanvasElement;
		viewport: PageViewport;
		annotationMode: number;
		background: string;
	}): RenderTask;
	getTextContent(): Promise<{ readonly items: readonly { readonly str?: string; readonly hasEOL?: boolean }[] }>;
	cleanup(): boolean;
}
export interface PDFDocumentProxy {
	readonly numPages: number;
	getPage(pageNumber: number): Promise<PDFPageProxy>;
}
export declare const AnnotationMode: { readonly ENABLE: number };
export declare const GlobalWorkerOptions: { workerPort: Worker | null; rendererPorts: Worker[] };
export declare function getDocument(options: Record<string, unknown>): { readonly promise: Promise<PDFDocumentProxy> };
