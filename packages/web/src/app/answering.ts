import { t } from "../ui/preferences.ts";
import type { AskedYes } from "./thread.ts";

const JUST_CHANGED_MS = 2_000;

interface Kept {
	readonly version: string;
	readonly ask: AskedYes;
}

export class Answering {
	readonly #changed: () => void;
	readonly #kept = new Map<string, Kept>();
	readonly #begun = new Set<string>();
	readonly #newer = new Set<string>();
	readonly #turned = new Map<string, number>();

	constructor(changed: () => void) {
		this.#changed = changed;
	}

	keeps(version: string): boolean {
		return [...this.#kept.values()].some((kept) => kept.version === version);
	}

	shown(
		asks: readonly { readonly version: string; readonly ask: AskedYes }[],
		left: { says(key: string): string; seen?(key: string): void } = { says: () => t("It no longer waits.") },
	): AskedYes[] {
		const here = new Set(asks.map(({ ask }) => ask.key));
		const gone = [...this.#kept].filter(([key]) => !here.has(key) && this.#begun.has(key));
		for (const key of [...this.#kept.keys()]) if (!here.has(key) && !this.#begun.has(key)) this.#forget(key);
		return [
			...asks.map(({ version, ask }) => this.#one(version, ask)),
			...gone.map(([key, { ask }]) => {
				this.#newer.add(key);
				return { ...this.#held(ask, { busy: false }, () => left.seen?.(key)), newer: left.says(key) };
			}),
		];
	}

	#one(version: string, ask: AskedYes): AskedYes {
		const kept = this.#kept.get(ask.key);
		const other = kept !== undefined && kept.version !== version;
		if (other && this.#begun.has(ask.key) && !ask.receipt) {
			this.#newer.add(ask.key);
			return this.#held(kept.ask, { busy: ask.busy, ...(ask.problem ? { problem: ask.problem } : {}) });
		}
		if (other && !ask.receipt) {
			this.#turned.set(ask.key, Date.now());
			setTimeout(this.#changed, JUST_CHANGED_MS);
		}
		this.#kept.set(ask.key, { version, ask });
		this.#newer.delete(ask.key);
		const just = Date.now() - (this.#turned.get(ask.key) ?? Number.NEGATIVE_INFINITY) < JUST_CHANGED_MS;
		return {
			...ask,
			version,
			...(just && !ask.receipt && !ask.hold ? { hold: t("It has just changed. Look at it once more.") } : {}),
			answering: (begun) => this.#answering(ask.key, begun),
		};
	}

	#held(ask: AskedYes, now: Pick<AskedYes, "busy" | "problem">, seen?: () => void): AskedYes {
		const { problem: _problem, ...rest } = ask;
		const { version } = this.#kept.get(ask.key)!;
		return {
			...rest,
			...now,
			version,
			seeNewer: () => {
				this.#forget(ask.key);
				if (seen) this.#begun.delete(ask.key);
				seen?.();
				this.#changed();
			},
			answering: (begun) => this.#answering(ask.key, begun),
		};
	}

	#answering(key: string, begun: boolean): void {
		if (begun) this.#begun.add(key);
		else if (this.#begun.delete(key) && this.#newer.delete(key)) queueMicrotask(this.#changed);
	}

	#forget(key: string): void {
		this.#kept.delete(key);
		this.#newer.delete(key);
		this.#turned.delete(key);
	}
}
