export function reducedMotion(): boolean {
	return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

const LONGEST = 700;

export function playOnce(element: Element, className: string): void {
	if (reducedMotion() || typeof element.getAnimations !== "function") return;
	element.classList.remove(className);
	element.classList.add(className);
	let timer = 0;
	const done = (event?: Event) => {
		if (event && event.target !== element) return;
		if (event?.type === "animationend" && element.getAnimations().some((a) => a.playState === "running")) return;
		element.classList.remove(className);
		element.removeEventListener("animationend", done);
		element.removeEventListener("animationcancel", done);
		window.clearTimeout(timer);
	};
	element.addEventListener("animationend", done);
	element.addEventListener("animationcancel", done);
	timer = window.setTimeout(done, LONGEST * 6);
}

export function leave(element: HTMLElement, className: string, done: () => void): void {
	const focused = document.activeElement;
	if (focused instanceof HTMLElement && element.contains(focused)) focused.blur();
	if (reducedMotion() || !element.isConnected || typeof element.getAnimations !== "function") {
		done();
		return;
	}
	let finished = false;
	let timer = 0;
	const finish = (event?: Event) => {
		if (finished || (event && event.target !== element)) return;
		finished = true;
		window.clearTimeout(timer);
		element.removeEventListener("animationend", finish);
		element.removeEventListener("animationcancel", finish);
		done();
	};
	element.inert = true;
	element.dataset.leaving = "";
	element.style.pointerEvents = "none";
	element.classList.add(className);
	if (!element.getAnimations().some((animation) => animation.playState !== "finished")) {
		done();
		return;
	}
	element.addEventListener("animationend", finish);
	element.addEventListener("animationcancel", finish);
	timer = window.setTimeout(finish, LONGEST);
}

const easingCache = new Map<string, string>();

export function easing(token: "--ease-spring" | "--ease-bounce" | "--ease-out" | "--ease-in"): string {
	const cached = easingCache.get(token);
	if (cached !== undefined) return cached;
	const resolved =
		getComputedStyle(document.documentElement).getPropertyValue(token).trim() || "cubic-bezier(0.2, 0.7, 0.2, 1)";
	easingCache.set(token, resolved);
	return resolved;
}

export function zoomFrom(element: HTMLElement, from: DOMRect | undefined): void {
	if (!from || reducedMotion() || typeof element.animate !== "function") return;
	const to = element.getBoundingClientRect();
	if (!to.width || !to.height || !from.width || !from.height) return;
	const dx = from.left - to.left;
	const dy = from.top - to.top;
	const sx = from.width / to.width;
	const sy = from.height / to.height;
	if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
	element.animate(
		[
			{ transformOrigin: "0 0", transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
			{ transformOrigin: "0 0", transform: "none" },
		],
		{ duration: 460, easing: easing("--ease-spring") },
	);
}

export function foldFrom(element: HTMLElement, height: number, was?: Element): void {
	if (reducedMotion() || typeof element.animate !== "function") return;
	const to = element.getBoundingClientRect().height;
	if (!to || Math.abs(to - height) < 2) return;
	const ghost = was instanceof HTMLElement ? was : undefined;
	if (ghost && !ghost.classList.contains("fold-ghost")) {
		ghost.classList.add("fold-ghost");
		Object.assign(ghost.style, { position: "absolute", inset: "0 0 auto 0", margin: "0", width: "100%" });
		ghost.setAttribute("aria-hidden", "true");
		ghost.inert = true;
		for (const part of [ghost, ...ghost.querySelectorAll("*")]) {
			for (const name of part.getAttributeNames())
				if (name === "id" || name === "name" || name === "for" || name.startsWith("data-"))
					part.removeAttribute(name);
		}
	}
	if (ghost) element.append(ghost);
	element.style.position = "relative";
	element.style.overflow = "clip";
	element.dataset.foldHeight = String(height);
	const clear = () => {
		ghost?.remove();
		delete element.dataset.foldHeight;
		element.style.removeProperty("overflow");
		element.style.removeProperty("position");
	};
	element
		.animate([{ height: `${height}px` }, { height: `${to}px` }], { duration: 380, easing: easing("--ease-out") })
		.finished.then(clear, clear);
}
