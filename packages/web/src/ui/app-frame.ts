import {
	PAGE_CONTENT,
	PAGE_ESCAPE,
	PAGE_FRAME_URL,
	PAGE_PATCH,
	PAGE_PATCH_READY,
	PAGE_PATCHED,
	PAGE_READY,
} from "./page-frame.ts";

/* An interface app's frame (deploy/first-node/RUNTIME-INTERFACE-APPS.md §5): the Company File's locked frame
 * (ui/page-frame.ts: sandboxed with no origin, no network, a fixed frame document), with one difference that makes it
 * safe to answer: the page is handed over once, with one end of a MessageChannel. The frame document keeps that port
 * from the page and reads through it with a frozen `qorpera` object (public/page-preview/index.html); the app answers
 * only on its own end, never on window messages, which every sandboxed frame on the page could send.
 * - Escape in the page reaches the frame as Escape (page-frame.ts' rule), so the panel closes as it does elsewhere.
 * - The frame follows no link. A link the member clicks in the page comes over the port as one more call (`open`),
 *   which the frame document alone sends, and the host opens what it allows (app/interface-apps.ts `appLink`).
 * - A page changes nothing through its port: a call that asks for a change is answered only after the member allowed it
 *   on a bar the app draws outside this frame (app/views/app-ask-bar.ts), which may take as long as the member takes.
 * - A question of the company's databases the page watches gets its later answers over the port too
 *   (`qorpera-app-data`, with the watch's id), until the page stops it or the frame ends. */

/** One call from the page, as the host takes it. */
export interface AppCall {
	readonly method: string;
	readonly params: Record<string, unknown>;
}

export type AppAnswer = { ok: true; value: unknown } | { ok: false; error: string };

export interface FramedPage {
	readonly html: string;
	readonly files?: readonly (readonly [string, Blob])[];
	readonly missing?: readonly string[];
	readonly said?: readonly string[];
	readonly base?: string;
}

/** What the host answers a page's calls with. */
export type AppCallHandler = (call: AppCall) => Promise<AppAnswer>;

/** A call's id the frame document makes: a counter. */
const MAX_ID = 2 ** 31;
/** Calls a frame may have refused before it is stopped. */
const MAX_REFUSED = 300;
const DEFAULT_PATCH_TIMEOUT_MS = 2_000;

interface PendingPatch {
	readonly id: number;
	readonly resolve: (ok: boolean) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export class AppFrame {
	readonly frame: HTMLIFrameElement;
	#page: FramedPage | undefined;
	#asked = false;
	readonly #handle: AppCallHandler;
	readonly #left: () => void;
	readonly #again: boolean;
	readonly #lifetime = new AbortController();
	#port: MessagePort | undefined;
	#handed = false;
	#ready = false;
	#patchReady = false;
	#patchSeq = 0;
	#pendingPatch: PendingPatch | undefined;
	#loads = 0;
	/** Calls refused: a page that keeps asking for what it may not have is stopped. */
	#refused = 0;
	/** While true the page's Escape is not passed on: a request of the page's waits for the member's answer, and the
	 * page may not close what it is shown in to dodge it (security review r1, L3). */
	holdEscape = false;

	constructor(
		page: FramedPage | Promise<FramedPage>,
		title: string,
		className: string,
		handle: AppCallHandler,
		left: () => void,
		options: { readonly again?: boolean } = {},
	) {
		this.#again = options.again === true;
		if (page instanceof Promise)
			void page.then(
				(made) => {
					if (this.#lifetime.signal.aborted) return;
					this.#page = made;
					if (this.#asked) this.#handOver();
				},
				() => {
					this.#leave();
				},
			);
		else this.#page = page;
		this.#handle = handle;
		this.#left = left;
		const frame = document.createElement("iframe");
		frame.className = className;
		frame.setAttribute("sandbox", "allow-scripts");
		frame.setAttribute("referrerpolicy", "no-referrer");
		frame.setAttribute("src", PAGE_FRAME_URL);
		frame.title = title;
		this.frame = frame;
		const signal = this.#lifetime.signal;
		window.addEventListener("message", (event) => this.#message(event), { signal });
		frame.addEventListener(
			"load",
			() => {
				if (this.#again) return;
				this.#loads++;
				if (this.#loads > 2) this.#leave();
				else if (this.#loads === 1 && this.#ready) this.#handOver();
			},
			{ signal },
		);
	}

	get canPatch(): boolean {
		return this.#patchReady && Boolean(this.#port) && !this.#lifetime.signal.aborted;
	}

	patch(page: FramedPage, keepTokens?: readonly string[], timeoutMs = DEFAULT_PATCH_TIMEOUT_MS): Promise<boolean> {
		const port = this.#port;
		if (!this.#patchReady || !port || this.#lifetime.signal.aborted) return Promise.resolve(false);
		this.#settlePatch(false);
		const id = ++this.#patchSeq;
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				if (this.#pendingPatch?.id === id) this.#settlePatch(false);
			}, timeoutMs);
			this.#pendingPatch = { id, resolve, timer };
			try {
				port.postMessage({
					type: PAGE_PATCH,
					id,
					html: page.html,
					files: (page.files ?? []).map(([token, blob]) => [token, blob]),
					...(keepTokens !== undefined ? { keepTokens: [...keepTokens] } : {}),
					missing: [...(page.missing ?? [])],
					...(page.said && page.said.length > 0 ? { said: [...page.said] } : {}),
				});
			} catch {
				this.#settlePatch(false);
			}
		});
	}

	/** Tells the page that something it reads changed. */
	changed(): void {
		this.#port?.postMessage({ type: "qorpera-app-change" });
	}

	/** Hands the page a watch's new answer (app/interface-apps.ts `CompanyData`). */
	data(watch: number, value: unknown): void {
		this.#port?.postMessage({ type: "qorpera-app-data", watch, value });
	}

	/** Ends when the frame does: disposed, or left by its page. What the page watches ends with it. */
	get signal(): AbortSignal {
		return this.#lifetime.signal;
	}

	dispose(): void {
		this.#settlePatch(false);
		this.#patchReady = false;
		this.#lifetime.abort();
		this.#page = undefined;
		this.#port?.close();
		this.#port = undefined;
	}

	#settlePatch(ok: boolean): void {
		const pending = this.#pendingPatch;
		if (!pending) return;
		this.#pendingPatch = undefined;
		clearTimeout(pending.timer);
		pending.resolve(ok);
	}

	#leave(): void {
		if (this.#lifetime.signal.aborted) return;
		this.dispose();
		this.#left();
	}

	#message(event: MessageEvent): void {
		// The frame has no origin, so its window is the only thing that tells it apart.
		if (event.source === null || event.source !== this.frame.contentWindow) return;
		const data = event.data as { type?: unknown } | null;
		if (typeof data !== "object" || data === null) return;
		if (data.type === PAGE_ESCAPE) {
			if (!this.holdEscape)
				this.frame.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			return;
		}
		if (data.type !== PAGE_READY) return;
		if (this.#again) {
			this.#settlePatch(false);
			this.#patchReady = false;
			this.#port?.close();
			this.#port = undefined;
			this.#handed = false;
			this.#ready = true;
			this.#handOver();
			return;
		}
		if (this.#ready) {
			this.#leave();
			return;
		}
		this.#ready = true;
		if (this.#loads >= 1) this.#handOver();
	}

	#handOver(): void {
		this.#asked = true;
		if (this.#handed || !this.#page || this.#lifetime.signal.aborted) return;
		this.#handed = true;
		const { html, files = [], missing = [], said = [], base = "" } = this.#page;
		const channel = new MessageChannel();
		this.#port = channel.port1;
		channel.port1.addEventListener("message", (call) => void this.#call(call.data), {
			signal: this.#lifetime.signal,
		});
		channel.port1.start();
		this.frame.contentWindow?.postMessage(
			{
				type: PAGE_CONTENT,
				html,
				files: files.map(([token, blob]) => [token, blob]),
				missing: [...missing],
				...(said.length > 0 ? { said: [...said] } : {}),
				base,
			},
			"*",
			[channel.port2],
		);
		if (!this.#again) this.#page = undefined;
	}

	async #call(data: unknown): Promise<void> {
		if (typeof data !== "object" || data === null || Array.isArray(data)) return;
		const { type, id, method, params, ok } = data as Record<string, unknown>;
		if (type === PAGE_PATCH_READY) {
			this.#patchReady = true;
			return;
		}
		if (type === PAGE_PATCHED) {
			if (this.#pendingPatch && id === this.#pendingPatch.id) {
				this.#settlePatch(ok === true);
			}
			return;
		}
		if (type !== "qorpera-app-call" || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || id > MAX_ID)
			return;
		const port = this.#port;
		if (!port) return;
		let answer: AppAnswer;
		if (typeof method !== "string" || typeof params !== "object" || params === null || Array.isArray(params))
			answer = { ok: false, error: "Not a call the app answers" };
		else
			try {
				answer = await this.#handle({ method, params: params as Record<string, unknown> });
			} catch {
				answer = { ok: false, error: "The app could not read that" };
			}
		// A frame that left while the call ran gets nothing.
		if (this.#port !== port) return;
		if (!answer.ok && ++this.#refused > MAX_REFUSED) {
			this.#leave();
			return;
		}
		port.postMessage({ type: "qorpera-app-answer", id, ...answer });
	}
}
