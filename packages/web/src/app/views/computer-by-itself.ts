export class ComputerByItself {
	readonly #shownFor = new Map<string, string>();
	readonly #declined = new Map<string, string>();
	#done = false;

	wanted(agentId: string, since: string | undefined, open: boolean, busy: boolean): boolean {
		if (this.#done || since === undefined || open || busy) return false;
		if (this.#declined.get(agentId) === since) return false;
		return this.#shownFor.get(agentId) !== since;
	}

	opened(agentId: string, since: string): void {
		if (!this.#done) this.#shownFor.set(agentId, since);
	}

	closed(agentId: string, since: string | undefined): void {
		if (since !== undefined) this.#declined.set(agentId, since);
	}

	dispose(): void {
		this.#done = true;
		this.#shownFor.clear();
		this.#declined.clear();
	}
}
