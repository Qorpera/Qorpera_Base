import type {
	Agreement,
	AgreementAnswer,
	Agreements,
	ThreadCarries,
	ThreadChange,
	ThreadState,
} from "@qorpera/contracts";
import type { Letter } from "../cloud/letters.ts";
import type { SentenceWords } from "./session-words.ts";
import type { ThreadTone } from "./thread-words.ts";

export interface PressThing {
	readonly primary?: boolean;
	readonly label: string;
	readonly sure?: string;
	readonly busy: boolean;
	press(): void;
}

export interface MadeChange {
	readonly id: string;
	readonly title: string;
	readonly says: string | null;
	readonly state: string;
	readonly note?: string;
	readonly act?: PressThing;
}

export interface MadeView {
	readonly key: string;
	readonly caption?: string;
	readonly words?: { readonly title: string; readonly says: string | null };
	draw?(view: HTMLElement, signal: AbortSignal): void;
	update?(): void;
}

export interface MadeThing {
	readonly id: string;
	readonly title: string;
	readonly href: string;
	readonly view?: MadeView;
	readonly changes: readonly MadeChange[];
	readonly act?: PressThing;
	readonly problem?: string;
}

export interface CardSide {
	readonly key: string;
	readonly caption: string;
	readonly note?: string;
	draw(view: HTMLElement, signal: AbortSignal): void;
	update?(): void;
}

export interface CardPicture {
	readonly next?: CardSide;
	readonly now?: CardSide;
	readonly instead?: string;
}

export interface Receipt {
	readonly says: string;
	readonly answered: string;
	readonly good: boolean;
	readonly acts: readonly PressThing[];
	readonly note?: string;
}

export interface SaidNo {
	readonly why?: string;
	readonly mayReturn: readonly string[];
}

export interface AskedYes {
	readonly key: string;
	readonly thing?: string;
	readonly asks: string;
	readonly yes: string;
	readonly may: boolean;
	readonly changes: readonly {
		readonly title: string;
		readonly says: string | null;
		readonly seen?: string;
		readonly returns?: string;
	}[];
	readonly tried?: { readonly result: string; readonly saw: readonly string[] };
	readonly previewWithout?: string;
	readonly keys?: { readonly says: string; readonly each: readonly string[] };
	readonly covers?: string;
	readonly picture?: CardPicture;
	readonly busy: boolean;
	readonly problem?: string;
	readonly way?: { readonly label: string; readonly href: string };
	readonly receipt?: Receipt;
	say(yes: boolean, no?: SaidNo): void;
	readonly asked?: readonly { readonly wish: string; readonly withdraw?: PressThing }[];
	readonly old?: string;
	readonly since?: string;
	readonly wishes?: readonly {
		readonly wish: string;
		readonly answer: string;
		readonly good: boolean;
		readonly withdraw?: PressThing;
	}[];
	readonly behind?: string;
	readonly stillOpen?: readonly string[];
	readonly hold?: string;
	readonly reach?: string;
	readonly along?: string;
	readonly nothing?: string;
	readonly cannotOpen?: { readonly says: string; readonly again?: PressThing };
	askForChange?(says: string): Promise<boolean>;
	readonly version?: string;
	readonly newer?: string;
	seeNewer?(): void;
	answering?(begun: boolean): void;
}

export interface StandsCard {
	readonly title: string;
	readonly says?: string;
	readonly newGoal?: boolean;
	readonly acts: readonly PressThing[];
}

export interface FoundFalse {
	readonly says: string;
	readonly part?: string;
	readonly saw?: string;
	readonly looked?: string;
}

export interface ManageThread {
	readonly everything: boolean;
	readonly carries: ThreadCarries;
	readonly state: ThreadState;
	change(change: ThreadChange): Promise<string | undefined>;
}

export interface OpenThread {
	readonly title: string;
	readonly figure: { readonly id: string; readonly staffAgentId: string | null };
	readonly state?: {
		readonly tone: ThreadTone;
		readonly says: string;
		readonly doing?: string;
		readonly go?: () => void;
	};
	readonly pause?: PressThing;
	readonly started?: string;
	readonly goal?: string;
	readonly asksGoal?: boolean;
	readonly stands?: StandsCard;
	readonly sign?: string;
	readonly manage?: ManageThread;
	readonly sentence?: SentenceWords;
	readonly found?: FoundFalse;
	readonly yes: readonly AskedYes[];
	readonly things: readonly MadeThing[];
	readonly nothing?: string;
	readonly letters?: MadeLetters;
	readonly agreements?: {
		readonly view: Agreements;
		answer(agreement: Agreement, answer: AgreementAnswer, says?: string): Promise<string | undefined>;
	};
	readonly problem?: string;
}

export interface MadeLetters {
	readonly letters: readonly Letter[];
	readonly more: boolean;
	readonly problem?: string;
	answerAt(sessionId: string): string;
	answer(letter: Letter, yes: boolean): Promise<string | undefined>;
	correct(letter: Letter, sendId: string, subject: string, text: string): Promise<string | undefined>;
	mine(name: string): boolean;
}

export interface ResultCard {
	readonly thing: string;
	readonly title: string;
	readonly says: string;
	readonly good: boolean;
	readonly note?: string;
	readonly acts?: readonly PressThing[];
	readonly href?: string;
}

export interface ThreadSource {
	readonly talk: HTMLElement;
	readonly cards: HTMLElement;
	thread(): OpenThread;
	subscribe(listener: () => void): () => void;
	dispose(): void;
}
