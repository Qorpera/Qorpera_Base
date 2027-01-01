import type { SentenceWords, SessionTone } from "./session-words.ts";

export interface ThreadChange {
	readonly id: string;
	readonly title: string;
	readonly says: string | null;
	readonly state: string;
}

export interface ThreadView {
	readonly key: string;
	readonly caption?: string;
	readonly words?: { readonly title: string; readonly says: string | null };
	draw?(view: HTMLElement, signal: AbortSignal): void;
	update?(): void;
}

export interface ThreadThing {
	readonly id: string;
	readonly title: string;
	readonly href: string;
	readonly view?: ThreadView;
	readonly changes: readonly ThreadChange[];
}

export interface ThreadYes {
	readonly key: string;
	readonly asks: string;
	readonly yes: string;
	readonly changes: readonly { readonly title: string; readonly says: string | null }[];
	readonly seen?: SentenceWords;
	readonly busy: boolean;
	say(yes: boolean): void;
}

export interface Thread {
	readonly title: string;
	readonly figure: { readonly id: string; readonly staffAgentId: string | null };
	readonly state?: { readonly tone: SessionTone; readonly says: string; readonly doing?: string };
	readonly started?: string;
	readonly sentence?: SentenceWords;
	readonly yes?: ThreadYes;
	readonly things: readonly ThreadThing[];
	readonly nothing?: string;
	readonly problem?: string;
}

export interface ThreadSource {
	readonly talk: HTMLElement;
	readonly cards: HTMLElement;
	thread(): Thread;
	subscribe(listener: () => void): () => void;
	dispose(): void;
}
