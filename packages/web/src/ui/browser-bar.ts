export function topLeftColor(): string | undefined {
	for (const element of stackAt(1, 1)) {
		const style = getComputedStyle(element);
		if (style.visibility === "hidden" || style.opacity === "0") continue;
		if (opaque(style.backgroundColor)) return style.backgroundColor;
	}
	return undefined;
}

// WHY: Paint-order rect traversal is used instead of elementFromPoint so inert layers behind dialogs still contribute.
function stackAt(x: number, y: number): Element[] {
	const found: Element[] = [document.body];
	const visit = (parent: Element) => {
		for (const child of parent.children) {
			if (child instanceof HTMLElement && child.hidden) continue;
			const box = child.getBoundingClientRect();
			if (box.left <= x && x < box.right && box.top <= y && y < box.bottom) {
				found.push(child);
				visit(child);
			} else if (box.width === 0 && box.height === 0 && getComputedStyle(child).display === "contents") {
				visit(child);
			}
		}
	};
	visit(document.body);
	return found.reverse();
}

function opaque(color: string): boolean {
	if (!color || color === "transparent") return false;
	const alpha = color.startsWith("rgba(")
		? color.slice(5, -1).split(",")[3]
		: color.includes("/")
			? color.slice(color.lastIndexOf("/") + 1, -1)
			: "1";
	if (alpha === undefined) return false;
	const value = alpha.trim();
	return (value.endsWith("%") ? Number.parseFloat(value) / 100 : Number.parseFloat(value)) >= 1;
}

function collectChromeTargets(root: Element): Set<Element> {
	const targets = new Set<Element>();
	const addDirect = (container: Element) => {
		for (const child of container.children) {
			if (child.localName === "main" || child.localName === "script" || child.localName === "style") continue;
			targets.add(child);
		}
	};
	addDirect(document.body);
	if (root !== document.body) addDirect(root);
	for (const el of root.querySelectorAll(
		":scope > .frame, :scope > .frame > .body, :scope > .frame > .body > .rail, :scope > .frame > .topbar, :scope > .rail",
	)) {
		targets.add(el);
	}
	return targets;
}

export function watchBrowserBar(root: Element): () => void {
	let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	if (!meta) {
		meta = document.createElement("meta");
		meta.name = "theme-color";
		document.head.append(meta);
	}
	const tag = meta;
	let frame: number | undefined;
	const update = () => {
		frame = undefined;
		const color = topLeftColor();
		if (color && tag.content !== color) tag.content = color;
	};
	const schedule = () => {
		frame ??= requestAnimationFrame(update);
	};
	const system = window.matchMedia("(prefers-color-scheme: dark)");
	const docObserver = new MutationObserver(schedule);
	docObserver.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["data-theme", "data-chrome", "data-window-inactive"],
	});
	const chromeObserver = new MutationObserver(schedule);
	let observedChrome = new Set<Element>();
	const syncChromeTargets = () => {
		const next = collectChromeTargets(root);
		let changed = next.size !== observedChrome.size;
		if (!changed) {
			for (const el of next) {
				if (!observedChrome.has(el)) {
					changed = true;
					break;
				}
			}
		}
		if (!changed) return;
		chromeObserver.disconnect();
		for (const el of next) {
			chromeObserver.observe(el, { attributes: true, attributeFilter: ["hidden", "class"] });
		}
		observedChrome = next;
	};
	const layers = new MutationObserver(() => {
		syncChromeTargets();
		schedule();
	});
	layers.observe(document.body, { childList: true });
	if (root !== document.body) layers.observe(root, { childList: true });
	syncChromeTargets();
	window.addEventListener("hashchange", schedule);
	window.addEventListener("resize", schedule);
	window.addEventListener("qorpera-theme-change", schedule);
	system.addEventListener("change", schedule);
	update();
	return () => {
		if (frame !== undefined) cancelAnimationFrame(frame);
		docObserver.disconnect();
		chromeObserver.disconnect();
		layers.disconnect();
		window.removeEventListener("hashchange", schedule);
		window.removeEventListener("resize", schedule);
		window.removeEventListener("qorpera-theme-change", schedule);
		system.removeEventListener("change", schedule);
	};
}
