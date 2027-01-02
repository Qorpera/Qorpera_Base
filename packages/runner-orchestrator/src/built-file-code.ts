import { parse } from "acorn";
import {
	type BuiltFacts,
	BuiltFileUnreadable,
	type BuiltFinding,
	findingsInWords,
	HOLDS_A_PAGE,
	HOLE,
	readAddress,
	readWords,
	withoutBuiltName,
} from "./built-file-words.ts";

interface Code {
	readonly type: string;
	readonly start: number;
	readonly end: number;
	up: Code | null;
	at: string;
	scope: Scope;
	[part: string]: unknown;
}

interface FunctionCode extends Code {
	readonly params: unknown;
}

interface LiteralCode extends Code {
	readonly value: unknown;
}

interface Name {
	readonly id: string;
	readonly kind: "var" | "param" | "fn" | "class" | "import" | "caught" | "each";
	readonly how: string;
	readonly values: Code[];
	readonly uses: Code[];
	changed: boolean;
}

class Scope {
	readonly names = new Map<string, Name>();
	readonly up: Scope | null;
	readonly hoists: boolean;
	constructor(up: Scope | null, hoists: boolean) {
		this.up = up;
		this.hoists = hoists;
	}
	find(id: string): Name | undefined {
		for (let scope: Scope | null = this; scope; scope = scope.up) {
			const name = scope.names.get(id);
			if (name) return name;
		}
		return undefined;
	}
}

const NODES_MAX = 2_000_000;
const CODE_MAX = 4_000_000;
const SHAPE_MAX = 4_000;
const LONG_WAIT_MS = 5_000;

const list = (text: string) => text.split(/\s+/).filter(Boolean);
const table = (rows: readonly (readonly [BuiltFinding, string])[]) =>
	new Map(rows.flatMap(([finding, names]) => list(names).map((name) => [name, finding] as const)));

const ANYWHERE = table([
	[
		"stays_in_the_browser",
		"serviceWorker pushManager periodicSync backgroundFetch registerProtocolHandler audioWorklet paintWorklet layoutWorklet addModule beforeinstallprompt getInstalledRelatedApps setAppBadge",
	],
	[
		"kept_on_the_device",
		"localStorage sessionStorage indexedDB cookie cookieStore openDatabase showSaveFilePicker showOpenFilePicker showDirectoryPicker getDirectory requestStorageAccess",
	],
	[
		"asks_elsewhere",
		"sendBeacon fetchLater XMLHttpRequest WebSocket EventSource RTCPeerConnection webkitRTCPeerConnection WebTransport",
	],
	[
		"what_is_saved",
		"insert upsert rpc mutate mutateAsync signInWithPassword signInWithOtp signInWithOAuth signUp signOut updateUser",
	],
	[
		"runs_text_as_code",
		"eval constructor __proto__ getPrototypeOf setPrototypeOf getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames __lookupGetter__ __lookupSetter__ __defineGetter__ __defineSetter__ callee caller createContextualFragment parseFromString createObjectURL WebAssembly innerHTML outerHTML insertAdjacentHTML srcdoc srcDoc dangerouslySetInnerHTML setHTMLUnsafe setHTML parseHTMLUnsafe writeln fromCharCode fromCodePoint importScripts execCommand",
	],
	[
		"hidden_way",
		"prototype adoptedStyleSheets defaultView ownerDocument contentWindow contentDocument parentWindow currentScript adoptNode importNode attachShadow executeScript designMode sourceURL",
	],
	["leads_elsewhere", "pushState replaceState requestSubmit postMessage opener showModalDialog"],
	[
		"asks_the_visitor",
		"geolocation getUserMedia getDisplayMedia mediaDevices clipboard requestPermission bluetooth hid credentials requestFullscreen requestPointerLock wakeLock vibrate getBattery canShare requestDevice enumerateDevices",
	],
	[
		"acts_by_time_or_place",
		"userAgent userAgentData timeZone resolvedOptions referrer webdriver getRandomValues randomUUID getTimezoneOffset visibilityState hasFocus isTrusted deviceMemory hardwareConcurrency",
	],
]);
const GLOBALLY = table([
	["stays_in_the_browser", "Worker SharedWorker caches CacheStorage ServiceWorker"],
	["asks_elsewhere", "fetch Image Audio Request FontFace"],
	[
		"runs_text_as_code",
		"Function GeneratorFunction AsyncFunction DOMParser Blob File atob btoa unescape escape decodeURIComponent decodeURI TextDecoder Reflect Proxy execScript trustedTypes",
	],
	["leads_elsewhere", "location open history navigation BroadcastChannel MessageChannel close"],
	[
		"asks_the_visitor",
		"Notification PaymentRequest PublicKeyCredential alert confirm prompt print EyeDropper IdentityCredential",
	],
	["acts_by_time_or_place", "Date Intl performance navigator screen crypto SpeechRecognition devicePixelRatio"],
]);
const LOADS_ANYTHING = new Set([
	...list(
		"import eval Function GeneratorFunction AsyncFunction execScript importScripts Worker SharedWorker ServiceWorker serviceWorker audioWorklet paintWorklet layoutWorklet addModule WebAssembly",
	),
	...list("createContextualFragment executeScript trustedTypes writeln document.write"),
]);
const WINDOWS = new Set(list("window globalThis self frames top parent"));
const DOCUMENT_SAFE = new Set(
	list(
		"getElementById querySelector querySelectorAll getElementsByClassName getElementsByTagName addEventListener removeEventListener createElement createElementNS createTextNode createDocumentFragment createComment body documentElement head activeElement scrollingElement readyState",
	),
);
const WINDOW_SAFE = new Set(
	list(
		"innerWidth innerHeight outerWidth outerHeight scrollTo scrollBy scroll scrollX scrollY pageXOffset pageYOffset addEventListener removeEventListener dispatchEvent requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback matchMedia getComputedStyle getSelection setTimeout setInterval clearTimeout clearInterval queueMicrotask",
	),
);
const SAFE = new Set(
	list(
		`undefined NaN Infinity arguments Object Array Math JSON Promise Map Set WeakMap WeakSet WeakRef Symbol String Number Boolean BigInt RegExp Error TypeError RangeError SyntaxError EvalError ReferenceError URIError AggregateError
		parseInt parseFloat isNaN isFinite encodeURIComponent encodeURI console ArrayBuffer DataView Uint8Array Uint16Array Uint32Array Int8Array Int16Array Int32Array Float32Array Float64Array Uint8ClampedArray BigInt64Array BigUint64Array TextEncoder
		structuredClone AbortController AbortSignal Event CustomEvent EventTarget KeyboardEvent MouseEvent PointerEvent TouchEvent InputEvent FocusEvent Node Element HTMLElement SVGElement HTMLInputElement HTMLTextAreaElement HTMLSelectElement HTMLButtonElement HTMLAnchorElement HTMLFormElement HTMLCanvasElement HTMLImageElement HTMLVideoElement HTMLIFrameElement Text ShadowRoot DocumentFragment CSSStyleSheet
		ResizeObserver IntersectionObserver MutationObserver FormData URLSearchParams URL DOMRect DOMException FinalizationRegistry Iterator CSS ${[...WINDOW_SAFE].join(" ")}`,
	),
);
const CALLS_OUT = new Set<BuiltFinding>([
	"asks_elsewhere",
	"kept_on_the_device",
	"what_is_saved",
	"leads_elsewhere",
	"stays_in_the_browser",
	"runs_text_as_code",
	"asks_the_visitor",
]);
const ADDRESS_KEYS = new Set(
	list(
		"href src srcset srcSet action formAction formaction poster ping xlinkHref imageSrcSet imagesrcset cite manifest codebase background",
	),
);
const ONE_CAN_PRESS =
	/"(?:a|button|option|input|select|label|summary|radio|checkbox)"|href|[Cc]lick|on(?:Change|Select|Press|Submit)/;
const PUTS_IN_ORDER = new Set(list("append prepend replaceChildren before after replaceWith"));
const CHOICE_KEYS = new Set(list("checked defaultChecked selected defaultSelected required readOnly noValidate"));
const HIDING_KEYS = new Set(
	list(
		"hidden inert display visibility opacity clip clipPath textIndent fontSize textDecoration textDecorationLine unicodeBidi direction writingMode ariaHidden aria-hidden contentVisibility",
	),
);
const LOOKS = new Set(
	list(
		`width height minWidth maxWidth minHeight maxHeight size padding paddingTop paddingRight paddingBottom paddingLeft paddingInline paddingBlock margin marginTop marginRight marginBottom marginLeft marginInline marginBlock gap rowGap columnGap
		top right bottom left inset zIndex lineHeight letterSpacing borderRadius borderWidth border borderTop borderRight borderBottom borderLeft boxShadow outline outlineOffset flex flexGrow flexShrink flexBasis gridTemplateColumns gridTemplateRows gridColumn gridRow
		transform transformOrigin transition animation animationDelay animationDuration transitionDuration transitionDelay color backgroundColor fill stroke strokeWidth strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin viewBox cx cy r rx ry x y x1 x2 y1 y2 dx dy
		points offset stopColor stopOpacity fillOpacity strokeOpacity aspectRatio objectPosition backgroundSize backgroundPosition perspective rotate scale translate fontWeight tabIndex rows cols colSpan rowSpan className class key`,
	),
);
const STYLE_TEXT_KEYS = new Set(list("cssText style"));
const FOLDING_TAGS = new Set(list("s del strike ins sub sup small details dialog template"));
const STRANGE_MOMENTS = new Set(
	list(
		"beforeunload unload pagehide popstate hashchange message messageerror storage copy cut paste contextmenu devicemotion deviceorientation visibilitychange beforeprint online offline",
	),
);
const A_SWITCH =
	/^(?:allow|enabl|disabl|requir|consent|accept|public|privat|shar|track|admin|debug|secur|verif|confirm|auto|default|subscri|opt(?:in|out)|agree|visible|show|hide|skip|force|trust|test|demo|live|paid|free)|(?:allowed|enabled|disabled|required|consent|accepted|public|private|shared|tracking|admin|verified|confirmed|agreed|trusted|paid|free)$/i;
const SENSITIVE_KEYS = new Set<BuiltFinding>(["a_price", "paying", "terms", "signing_in", "personal_data"]);
const TOLD_KEYS = new Set(list("itemprop itemProp itemtype itemType itemscope itemScope"));
const STRANGE_TAGS = new Set(
	list(
		"script iframe frame frameset object embed base meta link portal form input textarea select fencedframe webview noscript template slot",
	),
);
const PICTURE_TAGS = new Set(list("img image picture video audio source canvas track"));
const BUILT_IN_METHODS = new Set(
	[Array, Promise, Map, Set, String, Object, Number, RegExp, Date, Function, WeakMap, Symbol, ArrayBuffer].flatMap(
		(kind) => Object.getOwnPropertyNames(kind.prototype),
	),
);
const ITERATES = new Set(list("map forEach filter some every find findIndex flatMap findLast findLastIndex from"));
const COUNTS = new Set(
	list("length size indexOf lastIndexOf findIndex findLastIndex charCodeAt codePointAt selectedIndex"),
);

const isCode = (value: unknown): value is Code =>
	typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
const SKIPPED = new Set(["up", "at", "scope", "type", "start", "end"]);

function partsOf(node: Code): [Code, string][] {
	const parts: [Code, string][] = [];
	for (const key in node) {
		if (SKIPPED.has(key)) continue;
		const value = node[key];
		if (isCode(value)) parts.push([value, key]);
		else if (Array.isArray(value)) for (const each of value) if (isCode(each)) parts.push([each, key]);
	}
	return parts;
}

const part = (node: Code, key: string): Code | null => (isCode(node[key]) ? (node[key] as Code) : null);
const partList = (node: Code, key: string): Code[] =>
	Array.isArray(node[key]) ? (node[key] as unknown[]).filter(isCode) : [];
const text = (node: Code, key: string): string => (typeof node[key] === "string" ? (node[key] as string) : "");
const isFunction = (node: Code | null): node is FunctionCode =>
	node !== null && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type);
const isLiteral = (node: Code | null, kind: string): node is LiteralCode =>
	node?.type === "Literal" && typeof node.value === kind;
const nameIn = (node: Code): string =>
	node.type === "Identifier" || node.type === "PrivateIdentifier"
		? text(node, "name")
		: isLiteral(node, "string")
			? (node.value as string)
			: "";

function keyOf(node: Code, key: "property" | "key"): string | null {
	const named = part(node, key);
	if (!named) return null;
	if (!node.computed) return nameIn(named);
	return foldText(named);
}

function foldText(node: Code | null): string | null {
	if (!node) return null;
	if (isLiteral(node, "string")) return node.value as string;
	if (node.type === "TemplateLiteral" && partList(node, "expressions").length === 0)
		return cooked(partList(node, "quasis")[0]);
	if (node.type === "BinaryExpression" && node.operator === "+") {
		const left = foldText(part(node, "left"));
		const right = left === null ? null : foldText(part(node, "right"));
		return left === null || right === null ? null : left + right;
	}
	return null;
}

function eitherText(node: Code | null): string[] | null {
	if (node?.type === "ConditionalExpression") {
		const yes = eitherText(part(node, "consequent"));
		const no = yes === null ? null : eitherText(part(node, "alternate"));
		return yes === null || no === null ? null : [...yes, ...no];
	}
	const known = foldText(node);
	return known === null ? null : [known];
}

function cooked(node: Code | undefined): string {
	const value = node?.value as { cooked?: string | null; raw?: string } | undefined;
	return value?.cooked ?? value?.raw ?? "";
}

export interface InnerReaders {
	readonly page: (source: string) => void;
	readonly style: (source: string) => void;
}

class Reading {
	readonly #facts: BuiltFacts;
	readonly #html: (source: string) => void;
	readonly #style: (source: string) => void;
	readonly #nodes: Code[] = [];
	readonly #declared = new Set<Code>();
	readonly #reaches = new Map<Code, Set<BuiltFinding>>();
	readonly #offers = new Map<Code, Set<BuiltFinding>>();
	readonly #spreading: (readonly [Code, BuiltFinding])[] = [];
	readonly #members = new Map<string, Code[]>();
	readonly #named = new Map<Code, { readonly names: Set<Name>; readonly keys: Set<string> }>();
	readonly #strict: boolean;

	constructor(facts: BuiltFacts, inner: InnerReaders, strict: boolean) {
		this.#facts = facts;
		this.#html = inner.page;
		this.#style = inner.style;
		this.#strict = strict;
	}

	read(program: Code): void {
		this.#link(program);
		this.#resolve();
		for (const node of this.#nodes) this.#look(node);
		this.#spread();
	}

	#link(program: Code): void {
		program.up = null;
		program.at = "";
		program.scope = new Scope(null, true);
		const open: Code[] = [program];
		while (open.length > 0) {
			const node = open.pop() as Code;
			if (this.#nodes.push(node) > NODES_MAX) throw new BuiltFileUnreadable("Too much code to read");
			const own = this.#scopeOf(node);
			const parts = partsOf(node);
			for (let index = parts.length - 1; index >= 0; index -= 1) {
				const [child, at] = parts[index] as [Code, string];
				child.up = node;
				child.at = at;
				child.scope = node.type === "FunctionDeclaration" && at === "id" ? node.scope : own;
				open.push(child);
			}
			this.#declare(node, own);
		}
	}

	#scopeOf(node: Code): Scope {
		if (node.type === "Program") return node.scope;
		if (isFunction(node) || node.type === "StaticBlock") return new Scope(node.scope, true);
		if (/^(?:BlockStatement|For(?:In|Of)?Statement|SwitchStatement|CatchClause|ClassExpression)$/.test(node.type))
			return new Scope(node.scope, false);
		return node.scope;
	}

	#declare(node: Code, own: Scope): void {
		if (node.type === "VariableDeclaration") {
			let scope = own;
			if (node.kind === "var") while (!scope.hoists && scope.up) scope = scope.up;
			const each = node.up !== null && /^For(?:In|Of)Statement$/.test(node.up.type) && node.at === "left";
			for (const one of partList(node, "declarations"))
				this.#names(part(one, "id"), "", scope, each ? "each" : "var", part(one, "init"));
		} else if (isFunction(node)) {
			partList(node, "params").forEach((one, index) => {
				this.#names(one, `${index}`, own, "param", null);
			});
			const id = part(node, "id");
			if (id) this.#names(id, "", node.type === "FunctionDeclaration" ? node.scope : own, "fn", node);
		} else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
			this.#names(part(node, "id"), "", node.type === "ClassDeclaration" ? node.scope : own, "class", node);
		} else if (node.type === "CatchClause") this.#names(part(node, "param"), "", own, "caught", null);
		else if (node.type === "ImportDeclaration") {
			for (const one of partList(node, "specifiers")) this.#names(part(one, "local"), "", own, "import", null);
		}
	}

	#names(pattern: Code | null, how: string, scope: Scope, kind: Name["kind"], value: Code | null): void {
		if (!pattern) return;
		if (pattern.type === "Identifier") {
			this.#declared.add(pattern);
			const id = text(pattern, "name");
			const known = scope.names.get(id);
			if (known) {
				if (value) known.values.push(value);
				else if (known.kind !== kind) known.changed = true;
			} else scope.names.set(id, { id, kind, how, values: value ? [value] : [], uses: [], changed: false });
			return;
		}
		if (pattern.type === "AssignmentPattern") this.#names(part(pattern, "left"), how, scope, kind, value);
		else if (pattern.type === "RestElement") this.#names(part(pattern, "argument"), `${how}...`, scope, kind, value);
		else if (pattern.type === "ArrayPattern") {
			(pattern.elements as unknown[]).forEach((one, index) => {
				if (isCode(one)) this.#names(one, `${how}[${index}]`, scope, kind, value);
			});
		} else if (pattern.type === "ObjectPattern") {
			for (const one of partList(pattern, "properties"))
				if (one.type === "RestElement") this.#names(one, how, scope, kind, value);
				else this.#names(part(one, "value"), `${how}.${keyOf(one, "key") ?? "?"}`, scope, kind, value);
		}
	}

	#resolve(): void {
		for (const node of this.#nodes) {
			if (node.type === "MemberExpression") {
				const key = keyOf(node, "property");
				if (key && key.length > 2 && !BUILT_IN_METHODS.has(key)) {
					const known = this.#members.get(key);
					if (known) known.push(node);
					else this.#members.set(key, [node]);
				}
			}
			if (node.type !== "Identifier" || this.#declared.has(node) || !isUse(node)) continue;
			const name = node.scope.find(text(node, "name"));
			if (!name) continue;
			name.uses.push(node);
			const up = node.up as Code;
			if (up.type === "AssignmentExpression" && node.at === "left") {
				const right = part(up, "right");
				if (up.operator === "=" && right && (isFunction(right) || name.values.length === 0))
					name.values.push(right);
				else name.changed = true;
				if (name.values.length > 1) name.changed = true;
			} else if (
				up.type === "UpdateExpression" ||
				(/^For(?:In|Of)Statement$/.test(up.type) && node.at === "left") ||
				inPattern(node)
			)
				name.changed = true;
		}
		for (const node of this.#nodes) {
			if (!isFunction(node)) continue;
			const up = node.up as Code;
			const key =
				/^(?:Property|MethodDefinition|PropertyDefinition)$/.test(up.type) && node.at === "value"
					? keyOf(up, "key")
					: null;
			const target = up.type === "AssignmentExpression" && node.at === "right" ? part(up, "left") : null;
			const member = target?.type === "MemberExpression" ? keyOf(target, "property") : null;
			const keys = new Set(
				[key, member].filter((one): one is string => one !== null && one.length > 2 && !BUILT_IN_METHODS.has(one)),
			);
			this.#named.set(node, { names: new Set(), keys });
		}
		const seen = new Set<Name>();
		for (const node of this.#nodes) {
			if (node.type !== "Identifier") continue;
			const name = node.scope.find(text(node, "name"));
			if (!name || seen.has(name)) continue;
			seen.add(name);
			for (const value of name.values) for (const fn of functionsIn(value)) this.#named.get(fn)?.names.add(name);
		}
	}

	#nameOf(node: Code): Name | undefined {
		return node.type === "Identifier" ? node.scope.find(text(node, "name")) : undefined;
	}

	#label(name: Name, depth: number): string {
		const value = name.values[0];
		const from = name.values.length === 1 && value && depth > 0 ? `=${this.#glance(value, depth - 1)}` : "";
		return `_${name.kind}${name.how}${from}`;
	}

	#glance(value: Code, depth: number): string {
		if (isFunction(value)) return "fn";
		if (/^(?:Object|Array|Class)Expression$|^ClassDeclaration$/.test(value.type)) return "{}";
		return this.#shape(value, depth);
	}

	#shape(node: Code | null, depth = 2): string {
		const out: string[] = [];
		let length = 0;
		const say = (word: string) => {
			length += word.length;
			if (length <= SHAPE_MAX) out.push(word);
		};
		const write = (one: Code): void => {
			if (length > SHAPE_MAX) return;
			if (isFunction(one)) {
				say("fn");
				return;
			}
			if (one.type === "Identifier") {
				const name = isUse(one) ? this.#nameOf(one) : undefined;
				say(name ? this.#label(name, depth) : text(one, "name"));
				return;
			}
			if (one.type === "Literal") {
				say(
					one.regex
						? JSON.stringify(one.regex)
						: typeof one.bigint === "string"
							? `${one.bigint}n`
							: JSON.stringify(
									typeof one.value === "string" ? withoutBuiltName(one.value) : (one.value ?? null),
								),
				);
				return;
			}
			if (one.type === "TemplateElement") {
				say(JSON.stringify(cooked(one)));
				return;
			}
			say(`${one.type}${text(one, "operator")}${text(one, "kind")}${one.computed ? "[]" : ""}(`);
			for (const [child] of partsOf(one)) {
				write(child);
				say(",");
			}
			say(")");
		};
		if (node) write(node);
		return length > SHAPE_MAX ? `${out.join("")}…${length}` : out.join("");
	}

	#whole(node: Code): string {
		let at = node;
		for (let up = at.up; up; up = at.up) {
			if (up.type === "MemberExpression" && at.at === "object") at = up;
			else if (/^(?:Call|New)Expression$/.test(up.type)) {
				if (at.at === "callee") at = up;
				else
					return `${partList(up, "arguments").indexOf(at)} of ${this.#shape(part(up, "callee"), 1)}: ${this.#shape(at)}`;
			} else if (
				/^(?:ChainExpression|AwaitExpression|UnaryExpression|AssignmentExpression|TaggedTemplateExpression|SpreadElement)$/.test(
					up.type,
				)
			)
				at = up;
			else if (up.type === "Property" && at.at === "value") return `${keyOf(up, "key") ?? "?"}: ${this.#shape(at)}`;
			else break;
		}
		return this.#shape(at);
	}

	#when(node: Code): string {
		const conditions: string[] = [];
		for (let at: Code = node, up = at.up; up && !isFunction(up); at = up, up = at.up) {
			if (/^(?:If|While|DoWhile|For)Statement$|^ConditionalExpression$/.test(up.type) && at.at !== "test")
				conditions.push(`${at.at} ${this.#shape(part(up, "test"), 1)}`);
			else if (up.type === "LogicalExpression" && at.at === "right")
				conditions.push(`${text(up, "operator")} ${this.#shape(part(up, "left"), 1)}`);
			else if (up.type === "SwitchCase" && at.at === "consequent")
				conditions.push(`case ${this.#shape(part(up, "test"), 1)}`);
			else if (up.type === "BlockStatement" || up.type === "Program") {
				for (const earlier of partList(up, "body")) {
					if (earlier === at) break;
					if (earlier.type === "IfStatement" && leaves(part(earlier, "consequent")))
						conditions.push(`unless ${this.#shape(part(earlier, "test"), 1)}`);
				}
			}
		}
		return conditions.join(" ");
	}

	#finds(finding: BuiltFinding, node: Code, word = ""): void {
		if (LOADS_ANYTHING.has(word)) this.#facts.loadsAnything();
		const whole = this.#whole(node);
		this.#facts.add("+", finding, `${word}|${this.#when(node)}|${whole}`, `${word} ${whole}`);
		if (!CALLS_OUT.has(finding)) return;
		this.#marks(node, finding, true);
	}

	#marks(node: Code, finding: BuiltFinding, runs: boolean): void {
		let running = runs;
		for (let up = node.up; up; up = up.up) {
			if (!isFunction(up)) continue;
			const known = (running ? this.#reaches : this.#offers).get(up) ?? new Set();
			if (!known.has(finding)) {
				(running ? this.#reaches : this.#offers).set(up, known.add(finding));
				if (running) this.#spreading.push([up, finding]);
			}
			if (!running) return;
			running = runsAtOnce(up);
		}
	}

	#usesOf(fn: Code): Code[] {
		const named = this.#named.get(fn);
		if (!named) return [];
		return [
			...[...named.names].flatMap((name) => name.uses),
			...[...named.keys].flatMap((key) => this.#members.get(key) ?? []),
		];
	}

	#spread(): void {
		for (let index = 0; index < this.#spreading.length; index += 1) {
			const [fn, finding] = this.#spreading[index] as readonly [Code, BuiltFinding];
			for (const use of this.#usesOf(fn)) this.#marks(use, finding, isCalled(use) || runsAtOnce(use));
		}
		const told = new Set<string>();
		for (const fn of new Set([...this.#reaches.keys(), ...this.#offers.keys()])) {
			for (const use of this.#usesOf(fn)) {
				if (use.up?.type === "AssignmentExpression" && use.at === "left") continue;
				for (const finding of new Set([...(this.#reaches.get(fn) ?? []), ...(this.#offers.get(fn) ?? [])])) {
					const id = `${use.start}:${use.end}:${finding}`;
					if (told.has(id)) continue;
					told.add(id);
					const whole = this.#whole(use);
					this.#facts.add("+", finding, `through|${this.#when(use)}|${whole}`, `through ${whole}`);
				}
			}
		}
	}

	#look(node: Code): void {
		switch (node.type) {
			case "Identifier":
				this.#identifier(node);
				return;
			case "ThisExpression":
				this.#thisAlone(node);
				return;
			case "MemberExpression":
				this.#member(node);
				return;
			case "Property":
				this.#property(node);
				return;
			case "CallExpression":
			case "NewExpression":
				this.#call(node);
				return;
			case "ImportExpression": {
				if (foldText(part(node, "source")) === null) this.#finds("runs_text_as_code", node, "import");
				return;
			}
			case "ForStatement":
			case "WhileStatement":
			case "DoWhileStatement": {
				const test = part(node, "test");
				if (
					!test ||
					test.type === "Literal" ||
					(test.type === "UnaryExpression" && part(test, "argument")?.type === "Literal")
				)
					this.#facts.add("+", "hidden_way", `endless|${this.#when(node)}`, "a loop without an end");
				return;
			}
			case "WithStatement":
				this.#finds("hidden_way", node, "with");
				return;
			case "ArrayExpression":
				this.#inOrder(partList(node, "elements"));
				return;
			case "TemplateElement":
				this.#facts.names((node.value as { cooked?: string | null }).cooked ?? ".js", false);
				return;
			case "Literal":
				if (typeof node.value === "string") this.#facts.names(node.value, false);
				this.#literal(node);
				return;
			case "TemplateLiteral":
			case "BinaryExpression":
				this.#joined(node);
				return;
			default:
		}
	}

	#identifier(node: Code): void {
		if (this.#declared.has(node) || !isUse(node)) return;
		const id = text(node, "name");
		const name = this.#nameOf(node);
		if (name?.kind === "import") {
			const whole = this.#whole(node);
			this.#facts.add(
				"+",
				"which_code_runs",
				`given|${this.#when(node)}|${whole}`,
				`given by another file: ${whole}`,
			);
		}
		if (name) return;
		const up = node.up as Code;
		if (up.type === "UnaryExpression" && up.operator === "typeof") return;
		if (
			up.type === "BinaryExpression" &&
			/^[!=]==?$/.test(String(up.operator)) &&
			/^(?:Literal|UnaryExpression)$/.test((node.at === "left" ? part(up, "right") : part(up, "left"))?.type ?? "")
		)
			return;
		const key = up.type === "MemberExpression" && node.at === "object" ? keyOf(up, "property") : null;
		if (WINDOWS.has(id)) {
			if (
				key === null ||
				!(SAFE.has(key) || DOCUMENT_SAFE.has(key) || GLOBALLY.has(key) || ANYWHERE.has(key) || key === "document")
			)
				this.#finds("hidden_way", node, id);
			else if (GLOBALLY.has(key)) this.#finds(GLOBALLY.get(key) as BuiltFinding, up, key);
			else if (key === "document") this.#document(up);
			return;
		}
		if (id === "document") {
			this.#document(node);
			return;
		}
		const finding = GLOBALLY.get(id) ?? ANYWHERE.get(id);
		if (finding) {
			this.#finds(finding, node, id);
			return;
		}
		if (!SAFE.has(id)) this.#finds("hidden_way", node, id);
	}

	#document(node: Code): void {
		const up = node.up as Code;
		const key = up.type === "MemberExpression" && node.at === "object" ? keyOf(up, "property") : null;
		if (key === "location" || key === "open" || key === "write" || key === "domain")
			this.#finds(key === "write" ? "runs_text_as_code" : "leads_elsewhere", up, `document.${key}`);
		else if (key === null || !(DOCUMENT_SAFE.has(key) || ANYWHERE.has(key)))
			this.#finds("hidden_way", node, "document");
	}

	#thisAlone(node: Code): void {
		if (this.#strict) return;
		for (let at: Code = node, up = at.up; up; at = up, up = at.up) {
			if (up.type === "FunctionExpression" && /^(?:Property|MethodDefinition)$/.test(up.up?.type ?? "")) return;
			if (up.type === "ClassBody") return;
			if (up.type === "FunctionExpression" || up.type === "FunctionDeclaration") break;
		}
		this.#finds("hidden_way", node, "this");
	}

	#member(node: Code): void {
		const key = keyOf(node, "property");
		const either = key === null ? eitherText(part(node, "property")) : null;
		if (either !== null) {
			for (const one of either)
				if (ANYWHERE.has(one) || GLOBALLY.has(one) || ADDRESS_KEYS.has(one)) this.#finds("hidden_way", node, one);
			return;
		}
		if (key === null) {
			if (!this.#harmlessKey(node)) this.#finds("hidden_way", node, "[]");
			return;
		}
		const finding = ANYWHERE.get(key);
		const up = node.up as Code;
		if (finding) this.#finds(finding, node, key);
		if (up.type !== "AssignmentExpression" || node.at !== "left") return;
		const value = part(up, "right");
		const owner = part(node, "object");
		if (owner?.type === "Identifier" && SAFE.has(text(owner, "name")) && !this.#nameOf(owner))
			this.#finds("hidden_way", up, key);
		if (owner?.type === "MemberExpression" && keyOf(owner, "property") === "dataset")
			this.#facts.wears(`[data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}]`);
		if (ADDRESS_KEYS.has(key)) this.#address(value, up, key);
		else if (/^on[a-z]+$/.test(key) && !isFunction(value)) this.#finds("hidden_way", up, key);
		else this.#setting(key, value, up);
	}

	#harmlessKey(node: Code): boolean {
		const key = part(node, "property");
		if (this.#counts(key)) return true;
		const up = node.up as Code;
		if (
			(/^(?:Call|New|TaggedTemplate)Expression$/.test(up.type) && /^(?:callee|tag)$/.test(node.at)) ||
			(up.type === "MemberExpression" && node.at === "object" && up.computed === true)
		)
			return false;
		if ((up.type === "AssignmentExpression" && node.at === "left") || up.type === "UpdateExpression") return false;
		const object = part(node, "object");
		const name = object ? this.#nameOf(object) : undefined;
		const value = name
			? name.values.length === 1 && !name.changed && name.how === ""
				? name.values[0]
				: null
			: object;
		return value ? plainData(value) : false;
	}

	#counts(node: Code | null, depth = 3): boolean {
		if (!node || depth < 0) return false;
		if (node.type === "Literal") return typeof node.value === "number";
		if (node.type === "UpdateExpression") return true;
		if (node.type === "UnaryExpression") return /^[-+~]$/.test(String(node.operator));
		if (node.type === "BinaryExpression") {
			if (/^(?:-|\*|\/|%|\*\*|\||&|\^|<<|>>|>>>)$/.test(String(node.operator))) return true;
			return (
				node.operator === "+" &&
				this.#counts(part(node, "left"), depth - 1) &&
				this.#counts(part(node, "right"), depth - 1)
			);
		}
		if (node.type === "MemberExpression") return COUNTS.has(keyOf(node, "property") ?? "") && !node.computed;
		if (node.type === "CallExpression") {
			const callee = part(node, "callee");
			if (callee?.type === "MemberExpression")
				return (
					COUNTS.has(keyOf(callee, "property") ?? "") ||
					(part(callee, "object")?.name === "Math" && !this.#nameOf(part(callee, "object") as Code))
				);
			return (
				callee?.type === "Identifier" &&
				/^(?:Number|parseInt|parseFloat)$/.test(text(callee, "name")) &&
				!this.#nameOf(callee)
			);
		}
		const name = this.#nameOf(node);
		if (!name) return false;
		if (name.kind === "var" && name.how === "") {
			const first = name.values[0];
			return (
				first !== undefined &&
				name.values.every((value) => this.#counts(value, depth - 1)) &&
				name.uses.every((use) => {
					const up = use.up as Code;
					if (use.at !== "left" || up.type !== "AssignmentExpression") return !inPattern(use);
					return (
						up.operator === "-=" ||
						((up.operator === "+=" || up.operator === "=") && this.#counts(part(up, "right"), depth - 1))
					);
				})
			);
		}
		if (name.kind !== "param" || name.how !== "1" || name.changed) return false;
		const owner = [...this.#named].length > 0 ? ownerOf(node, name) : null;
		const call = owner?.up;
		const callee = call?.type === "CallExpression" && owner?.at === "arguments" ? part(call, "callee") : null;
		return callee?.type === "MemberExpression" && ITERATES.has(keyOf(callee, "property") ?? "");
	}

	#property(node: Code): void {
		if (node.up?.type === "ObjectPattern") {
			const key = keyOf(node, "key");
			const finding = key === null ? "hidden_way" : ANYWHERE.get(key);
			if (finding) this.#finds(finding, node, key ?? "[]");
			return;
		}
		const key = keyOf(node, "key");
		if (key === null) return;
		const value = part(node, "value");
		if (ANYWHERE.get(key) === "runs_text_as_code" && key !== "constructor")
			this.#finds("runs_text_as_code", node, key);
		if (key === "__proto__") this.#finds("hidden_way", node, key);
		if (ADDRESS_KEYS.has(key)) this.#address(value, node, key);
		else this.#setting(key, value, node);
	}

	#setting(key: string, value: Code | null, node: Code): void {
		if (!value || isFunction(value)) return;
		const yes =
			value.type === "Literal" && typeof value.value === "boolean"
				? value.value
				: value.type === "UnaryExpression" && value.operator === "!" && isLiteral(part(value, "argument"), "number")
					? part(value, "argument")?.value === 0
					: null;
		if (yes !== null && A_SWITCH.test(key) && !CHOICE_KEYS.has(key))
			this.#facts.add("=", "chooses_for_them", `${key}|${yes}|${besides(value)}`, `${key}: ${yes}`);
		if (key.length > 3)
			for (const finding of findingsInWords(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2"), { looks: true }))
				if (SENSITIVE_KEYS.has(finding) && typeof value.value !== "string")
					this.#facts.add(
						"=",
						finding,
						`${key}|${this.#shape(value, 1)}|${besides(value)}`,
						`${key}: ${this.#shape(value, 1)}`,
					);
		if (STYLE_TEXT_KEYS.has(key)) {
			const written = foldText(value);
			if (written !== null) this.#style(written);
			else if (key === "cssText") this.#finds("hides_something", node, key);
		}
		if (
			/^(?:textContent|innerText|nodeValue|data)$/.test(key) &&
			foldText(value) === "" &&
			node.type === "AssignmentExpression"
		)
			this.#facts.add("+", "hides_something", `emptied|${this.#shape(node, 1)}`, this.#shape(node, 1));
		if (key === "id") for (const name of textsIn(value)) this.#facts.wears(`#${name}`);
		if (key.startsWith("data-")) this.#facts.wears(`[${key}]`);
		if (CHOICE_KEYS.has(key)) {
			const off =
				value.type === "Literal"
					? !value.value
					: value.type === "UnaryExpression" &&
						value.operator === "!" &&
						isLiteral(part(value, "argument"), "number") &&
						part(value, "argument")?.value === 1;
			const said = [`${key}|${this.#shape(value)}`, `${key}: ${this.#shape(value)}`] as const;
			if (key !== "required") {
				if (!off) this.#facts.add("+", "chooses_for_them", ...said);
			} else if (off) this.#facts.add("+", "chooses_for_them", `${key} off`);
			else this.#facts.add("-", "chooses_for_them", ...said);
		}
		if (HIDING_KEYS.has(key))
			this.#facts.add(
				"+",
				"hides_something",
				`${key}|${this.#when(node)}|${this.#shape(value)}`,
				`${key}: ${this.#shape(value)}`,
			);
		if (TOLD_KEYS.has(key)) this.#facts.add("=", "told_to_search_engines", `${key}|${this.#shape(value)}`);
		if (key === "className" || key === "class") this.#classes(value);
	}

	#classes(value: Code): void {
		for (const names of textsIn(value)) this.#facts.wears(names);
	}

	#address(value: Code | null, node: Code, key: string): void {
		if (
			!value ||
			isLiteral(value, "string") ||
			foldText(value) !== null ||
			(value.type === "Literal" && value.value === null)
		)
			return;
		this.#facts.add("+", "address_put_together", `${key}|${this.#shape(value)}`, `${key}: ${this.#shape(value)}`);
		void node;
	}

	#inOrder(items: readonly Code[]): void {
		if (items.length < 2) return;
		const shapes = items.map((one) => this.#shape(one, 4));
		this.#facts.order(items.every(plainData) ? shapes : shapes.filter((shape) => ONE_CAN_PRESS.test(shape)));
	}

	#call(node: Code): void {
		const callee = part(node, "callee");
		const given = partList(node, "arguments");
		const first = given[0] ?? null;
		const key =
			callee?.type === "MemberExpression"
				? keyOf(callee, "property")
				: callee?.type === "Identifier" && !this.#nameOf(callee)
					? text(callee, "name")
					: null;
		const tag = foldText(first)?.toLowerCase() ?? null;
		if (key !== null && PUTS_IN_ORDER.has(key)) this.#inOrder(given);
		else if (key === "createElement") this.#inOrder(given.slice(2));
		if (key === "createElement" || key === "createElementNS") {
			const made = key === "createElement" ? first : (given[1] ?? null);
			if (
				foldText(made) === null &&
				(callee as Code).type === "MemberExpression" &&
				part(callee as Code, "object")?.name === "document"
			)
				this.#finds("hidden_way", node, key);
		}
		const tagged = key === "createElementNS" ? (foldText(given[1] ?? null)?.toLowerCase() ?? null) : tag;
		if (tagged !== null && (STRANGE_TAGS.has(tagged) || PICTURE_TAGS.has(tagged))) {
			const props =
				given[1]?.type === "ObjectExpression"
					? partList(given[1], "properties").filter((one) => keyOf(one, "key") !== "children")
					: [];
			const shape = props.map((one) => this.#shape(one)).join(",");
			this.#facts.add(
				"+",
				PICTURE_TAGS.has(tagged) ? "a_picture" : "a_form_or_frame",
				`${tagged}|${shape}`,
				`${tagged} ${shape}`,
			);
		}
		if (tagged !== null && FOLDING_TAGS.has(tagged) && (isMember0(callee) || given.length > 1))
			this.#facts.add("+", "hides_something", `<${tagged}>`);
		if (key === "setAttribute" || key === "setAttributeNS" || key === "toggleAttribute") {
			const at = key === "setAttributeNS" ? 1 : 0;
			const name = foldText(given[at] ?? null);
			if (name === null) this.#finds("hidden_way", node, key);
			else if (/^on/i.test(name)) this.#finds("runs_text_as_code", node, name);
			else if (ADDRESS_KEYS.has(name)) this.#address(given[at + 1] ?? null, node, name);
			else this.#setting(name, given[at + 1] ?? null, node);
		}
		if (key === "setProperty" && foldText(first) !== null)
			this.#style(`${foldText(first)}:${foldText(given[1] ?? null) ?? "var(--x)"}`);
		else if (key === "setProperty") this.#finds("hides_something", node, key);
		if (key === "insertRule" || key === "addRule" || key === "replaceSync") {
			if (foldText(first) === null) this.#finds("hides_something", node, key);
			else this.#style(`${foldText(first)}`);
		}
		const isMember = callee?.type === "MemberExpression";
		if (
			isMember &&
			((key === "click" && given.length === 0) ||
				key === "dispatchEvent" ||
				key === "showPicker" ||
				(key === "reset" && given.length === 0))
		)
			this.#finds("chooses_for_them", node, key);
		if (
			isMember &&
			((key === "remove" && given.length === 0) ||
				/^(?:removeChild|replaceChildren|replaceWith|replaceChild)$/.test(key ?? ""))
		)
			this.#finds("hides_something", node, key as string);
		if (key === "addEventListener" && (foldText(first) === null || STRANGE_MOMENTS.has(foldText(first) as string)))
			this.#finds(foldText(first) === null ? "hidden_way" : "leads_elsewhere", node, foldText(first) ?? key);
		if (key === "removeAttribute" && CHOICE_KEYS.has(foldText(first) ?? ""))
			this.#finds("chooses_for_them", node, key);
		if (
			/^(?:add|toggle|replace)$/.test(key ?? "") &&
			part(callee as Code, "object")?.type === "MemberExpression" &&
			keyOf(part(callee as Code, "object") as Code, "property") === "classList"
		)
			for (const one of given) this.#classes(one);
		if (key === "setTimeout" || key === "setInterval") {
			const wait = given[1];
			if (first && !isFunction(first) && !/^(?:Identifier|MemberExpression)$/.test(first.type))
				this.#finds("runs_text_as_code", node, key);
			if (wait && !(typeof wait.value === "number" && wait.value <= LONG_WAIT_MS))
				this.#finds("acts_by_time_or_place", node, key);
		}
		if (key === "random" && part(callee as Code, "object")?.name === "Math")
			this.#finds("acts_by_time_or_place", node, "Math.random");
		if (key === "toString" && first) this.#finds("hidden_way", node, "toString()");
		if (key === "from" && tag !== null) this.#finds("what_is_saved", node, "from");
		if (
			/^(?:update|delete|remove|put|patch|post|destroy)$/.test(key ?? "") &&
			callee?.type === "MemberExpression" &&
			given.length !== 1 &&
			!(key === "remove" && given.length === 0)
		)
			this.#finds("what_is_saved", node, key as string);
		if (key === "submit") this.#finds("leads_elsewhere", node, key);
		if (node.type === "NewExpression" && key === "URL" && foldText(first) === null)
			this.#finds("address_put_together", node, "URL");
	}

	#literal(node: Code): void {
		const up = node.up as Code;
		if (typeof node.value === "string") {
			if (up.type === "ExpressionStatement" && typeof up.directive === "string") return;
			if (up.type === "BinaryExpression" && up.operator === "+") return;
			if (
				(/^(?:Property|MethodDefinition|PropertyDefinition)$/.test(up.type) && node.at === "key") ||
				(up.type === "MemberExpression" && node.at === "property")
			)
				return;
			this.#words(node.value, this.#where(node), besides(node));
			return;
		}
		if (typeof node.value !== "number" && typeof node.bigint !== "string") return;
		const where = this.#where(node);
		if (LOOKS.has(where) || HIDING_KEYS.has(where)) return;
		const worked = up.type === "BinaryExpression" && /^(?:\*|\/|%|\*\*)$/.test(String(up.operator));
		const plain = node.value === 0 || node.value === 1 || node.value === 2;
		if (
			plain &&
			!worked &&
			!(
				where.length > 3 &&
				findingsInWords(where.replace(/([a-z0-9])([A-Z])/g, "$1 $2"), { looks: true }).some((finding) =>
					SENSITIVE_KEYS.has(finding),
				)
			)
		)
			return;
		if (up.type === "MemberExpression" && node.at === "property") return;
		if (
			up.type === "CallExpression" &&
			/(?:^|[.])(?:setTimeout|setInterval)$/.test(text(part(up, "callee") ?? up, "name"))
		)
			return;
		const around = up.type === "BinaryExpression" || up.type === "AssignmentExpression" ? this.#shape(up, 1) : where;
		this.#facts.add("=", "a_number", `${around}|${node.raw}|${besides(node)}`, `${where} ${node.raw}`);
	}

	#where(node: Code): string {
		for (let at: Code = node, up = at.up; up; at = up, up = at.up) {
			if (up.type === "Property" || up.type === "PropertyDefinition") return keyOf(up, "key") ?? "?";
			if (up.type === "AssignmentExpression") {
				const left = part(up, "left");
				return left?.type === "MemberExpression" ? (keyOf(left, "property") ?? "?") : "";
			}
			if (
				!/^(?:UnaryExpression|ConditionalExpression|LogicalExpression|TemplateLiteral|ArrayExpression)$/.test(
					up.type,
				) &&
				!(up.type === "BinaryExpression" && up.operator === "+")
			)
				return "";
		}
		return "";
	}

	#joined(node: Code): void {
		const up = node.up as Code;
		if (node.type === "BinaryExpression") {
			if (node.operator !== "+" || (up.type === "BinaryExpression" && up.operator === "+")) return;
			const pieces: (string | null)[] = [];
			const open: (Code | null)[] = [node];
			while (open.length > 0) {
				const one = open.pop() as Code | null;
				if (one?.type === "BinaryExpression" && one.operator === "+")
					open.push(part(one, "right"), part(one, "left"));
				else pieces.push(foldText(one));
			}
			this.#pieces(pieces, this.#where(node));
			return;
		}
		if (up.type === "TaggedTemplateExpression") this.#finds("hidden_way", up, "tagged text");
		const quasis = partList(node, "quasis");
		const between = partList(node, "expressions");
		this.#pieces(
			quasis.flatMap((one, index) => [
				cooked(one),
				...(index < between.length ? [foldText(between[index] ?? null)] : []),
			]),
			this.#where(node),
		);
	}

	#pieces(pieces: readonly (string | null)[], where: string): void {
		const whole = pieces.map((piece) => piece ?? HOLE).join("");
		if (HOLDS_A_PAGE.test(whole)) {
			this.#html(whole);
			return;
		}
		this.#words(whole, where);
	}

	#words(value: string, where: string, beside = ""): void {
		if (HOLDS_A_PAGE.test(value)) {
			this.#html(value);
			return;
		}
		if (ADDRESS_KEYS.has(where) && readAddress(this.#facts, value)) return;
		readWords(this.#facts, value, { looks: LOOKS.has(where) || HIDING_KEYS.has(where), where, beside });
	}
}

const NAMES_A_THING = ["id", "key", "slug", "sku", "name", "title", "label"];

function besides(node: Code): string {
	let at: Code = node;
	for (let up = at.up; up; at = up, up = at.up) {
		if (up.type !== "ObjectExpression") {
			if (/^(?:Property|ArrayExpression|UnaryExpression|ConditionalExpression)$/.test(up.type)) continue;
			return "";
		}
		for (const key of NAMES_A_THING) {
			const named = partList(up, "properties").find(
				(one) => one !== at && one.type === "Property" && keyOf(one, "key") === key,
			);
			const value = named ? foldText(part(named, "value")) : null;
			if (value !== null) return value;
		}
	}
	return "";
}

const RUNS_WHAT_IT_IS_GIVEN = new Set(
	list(
		"map forEach filter some every find findIndex findLast findLastIndex flatMap reduce reduceRight sort toSorted then catch finally replace replaceAll from call apply",
	),
);
const RUNS_IT_SOON = new Set(
	list("setTimeout setInterval queueMicrotask requestAnimationFrame requestIdleCallback Promise"),
);

const isCalled = (node: Code): boolean =>
	(node.at === "callee" && /^(?:Call|New)Expression$/.test(node.up?.type ?? "")) ||
	(node.at === "object" &&
		node.up?.type === "MemberExpression" &&
		/^(?:call|apply)$/.test(keyOf(node.up, "property") ?? "") &&
		isCalled(node.up));

function runsAtOnce(given: Code): boolean {
	const call = given.up;
	if (!call || !/^(?:Call|New)Expression$/.test(call.type)) return false;
	if (given.at === "callee") return true;
	const callee = part(call, "callee");
	if (callee?.type === "MemberExpression")
		return (
			RUNS_WHAT_IT_IS_GIVEN.has(keyOf(callee, "property") ?? "") || RUNS_IT_SOON.has(keyOf(callee, "property") ?? "")
		);
	return callee?.type === "Identifier" && RUNS_IT_SOON.has(text(callee, "name"));
}

function isUse(node: Code): boolean {
	const up = node.up;
	if (!up) return false;
	if (up.type === "MemberExpression") return node.at === "object" || up.computed === true;
	if (/^(?:Property|MethodDefinition|PropertyDefinition)$/.test(up.type))
		return node.at !== "key" || up.computed === true;
	return !/^(?:LabeledStatement|BreakStatement|ContinueStatement|MetaProperty|Import\w*Specifier|Export\w*Specifier)$/.test(
		up.type,
	);
}

function inPattern(node: Code): boolean {
	let at: Code = node;
	for (let up = at.up; up; at = up, up = at.up) {
		if (up.type === "ArrayPattern" || up.type === "ObjectPattern" || up.type === "RestElement") return true;
		if (!((up.type === "Property" && at.at === "value") || (up.type === "AssignmentPattern" && at.at === "left")))
			return false;
	}
	return false;
}

function functionsIn(value: Code): Code[] {
	if (isFunction(value)) return [value];
	if (/^(?:Call|New)Expression$/.test(value.type)) return partList(value, "arguments").filter(isFunction);
	if (value.type === "AssignmentExpression" || value.type === "SequenceExpression")
		return within(value).filter((one) => isFunction(one) && one.up === value);
	if (value.type === "ConditionalExpression" || value.type === "LogicalExpression")
		return within(value).filter((one) => isFunction(one) && one.up === value);
	return [];
}

const isMember0 = (callee: Code | null): boolean => callee?.type === "MemberExpression";

function textsIn(value: Code): string[] {
	return within(value).flatMap((node) =>
		isLiteral(node, "string") ? [node.value as string] : node.type === "TemplateElement" ? [cooked(node)] : [],
	);
}

function within(root: Code): Code[] {
	const found: Code[] = [];
	const open = [root];
	while (open.length > 0) {
		const node = open.pop() as Code;
		found.push(node);
		for (const [child] of partsOf(node)) open.push(child);
	}
	return found;
}

function ownerOf(node: Code, name: Name): Code | null {
	for (let up = node.up; up; up = up.up)
		if (
			isFunction(up) &&
			[...partList(up, "params")].some((one) => one.type === "Identifier" && text(one, "name") === name.id)
		)
			return up;
	return null;
}

function leaves(node: Code | null): boolean {
	if (!node) return false;
	if (/^(?:Return|Throw|Continue|Break)Statement$/.test(node.type)) return true;
	return node.type === "BlockStatement" && leaves(partList(node, "body").at(-1) ?? null);
}

function plainData(node: Code): boolean {
	return within(node).every(
		(one) =>
			/^(?:ObjectExpression|ArrayExpression|TemplateElement)$/.test(one.type) ||
			(one.type === "TemplateLiteral" && partList(one, "expressions").length === 0) ||
			one.type === "Literal" ||
			(one.type === "UnaryExpression" && one.operator !== "delete") ||
			(one.type === "Property" &&
				!one.computed &&
				one.kind === "init" &&
				!one.method &&
				keyOf(one, "key") !== "__proto__") ||
			(one.type === "Identifier" && one.at === "key"),
	);
}

export function readCode(
	facts: BuiltFacts,
	source: string,
	inner: InnerReaders,
	options: { readonly module?: boolean } = {},
): void {
	if (source.length > CODE_MAX) throw new BuiltFileUnreadable("The code is too long to read");
	if (/^[^\S\n\r\u2028\u2029]*(?:<!--|-->)/m.test(source))
		throw new BuiltFileUnreadable("Browsers may read this code differently");
	const attempt = (sourceType: "module" | "script") =>
		parse(source, { ecmaVersion: "latest", sourceType, allowHashBang: true }) as unknown as Code;
	let program: Code;
	try {
		program = attempt(options.module === false ? "script" : "module");
	} catch (error) {
		if (options.module !== undefined || !(error instanceof SyntaxError))
			throw new BuiltFileUnreadable("The code cannot be parsed");
		try {
			program = attempt("script");
		} catch {
			throw new BuiltFileUnreadable("The code cannot be parsed");
		}
	}
	const body = partList(program, "body");
	const isModule = options.module === true || body.some((one) => /^(?:Import|Export)\w*Declaration$/.test(one.type));
	if (isModule && options.module === undefined) facts.isLoose();
	new Reading(facts, inner, isModule || body[0]?.directive === "use strict").read(program);
}
