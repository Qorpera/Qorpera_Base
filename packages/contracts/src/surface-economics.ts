import { readSurfaceWhy } from "./surface-why.ts";
import { isRecord } from "./wire-values.ts";

export const SURFACE_EPISTEMIC_TIERS = ["verified", "benchmark", "hypothesis"] as const;
export type SurfaceEpistemicTier = (typeof SURFACE_EPISTEMIC_TIERS)[number];

export interface EconomicsInputMark {
	readonly value: number;
	readonly label: string;
}

export interface EconomicsInput {
	readonly id: string;
	readonly label: string;
	readonly group?: string;
	readonly unit?: string;
	readonly value: number;
	readonly min: number;
	readonly max: number;
	readonly step?: number;
	readonly tier: SurfaceEpistemicTier;
	readonly source?: string;
	readonly note?: string;
	readonly why?: string;
	readonly primary?: boolean;
	readonly marks?: readonly EconomicsInputMark[];
}

export interface EconomicsFormula {
	readonly id: string;
	readonly expr: string;
	readonly label?: string;
	readonly unit?: string;
}

export type EconomicsFormat = "currency" | "number" | "percent" | "hours";

export interface EconomicsHeadline {
	readonly id: string;
	readonly label: string;
	readonly unit?: string;
	readonly format?: EconomicsFormat;
	readonly emphasis?: "primary" | "secondary";
	readonly toneWhenNegative?: "danger" | "neutral";
	readonly target?: number;
}

export interface EconomicsWaterfallStep {
	readonly id: string;
	readonly label: string;
	readonly kind?: "income" | "cost" | "total";
}

export interface EconomicsConstraint {
	readonly id?: string;
	readonly label: string;
	readonly expr: string;
	readonly severity: "fatal" | "warning";
	readonly message: string;
}

export interface EconomicsCurve {
	readonly xInput: string;
	readonly yOutput: string;
	readonly xMin?: number;
	readonly xMax?: number;
	readonly steps?: number;
	readonly zeroLine?: boolean;
	readonly label?: string;
	readonly yLabel?: string;
	readonly capacityExpr?: string;
	readonly capacityLabel?: string;
}

export interface EconomicsScenario {
	readonly id: string;
	readonly name: string;
	readonly thesis?: string;
	readonly values: Readonly<Record<string, number>>;
}

export interface EconomicsDocument {
	readonly title?: string;
	readonly subtitle?: string;
	readonly currency?: string;
	readonly period?: string;
	readonly verdict?: string;
	readonly inputs: readonly EconomicsInput[];
	readonly computed: readonly EconomicsFormula[];
	readonly headlines?: readonly EconomicsHeadline[];
	readonly waterfall?: readonly EconomicsWaterfallStep[];
	readonly curve?: EconomicsCurve;
	readonly constraints?: readonly EconomicsConstraint[];
	readonly scenarios?: readonly EconomicsScenario[];
}

export interface EconomicsConstraintStatus {
	readonly constraint: EconomicsConstraint;
	readonly triggered: boolean;
}

export interface EconomicsEvaluation {
	readonly values: Readonly<Record<string, number | null>>;
	readonly constraints: readonly EconomicsConstraintStatus[];
}

export interface EconomicsCurvePoint {
	readonly x: number;
	readonly y: number | null;
}

export interface EconomicsCurveEvaluation {
	readonly points: readonly EconomicsCurvePoint[];
	readonly breakEvenX: number | null;
	readonly capacityX: number | null;
	readonly currentX: number;
	readonly currentY: number | null;
}

type BinaryOp = "+" | "-" | "*" | "/" | "<" | "<=" | ">" | ">=" | "==" | "!=";
type UnaryOp = "+" | "-";
type MathFunctionName = "if" | "min" | "max" | "abs" | "round" | "floor" | "ceil" | "clamp";

type Token =
	| { readonly kind: "num"; readonly value: number }
	| { readonly kind: "id"; readonly name: string }
	| { readonly kind: "op"; readonly op: BinaryOp }
	| { readonly kind: "lparen" }
	| { readonly kind: "rparen" }
	| { readonly kind: "comma" };

type EconomicsAstNode =
	| { readonly kind: "num"; readonly value: number }
	| { readonly kind: "var"; readonly name: string }
	| { readonly kind: "unary"; readonly op: UnaryOp; readonly operand: EconomicsAstNode }
	| {
			readonly kind: "binary";
			readonly op: BinaryOp;
			readonly left: EconomicsAstNode;
			readonly right: EconomicsAstNode;
	  }
	| { readonly kind: "call"; readonly name: MathFunctionName; readonly args: readonly EconomicsAstNode[] };

const MAX_EXPR_CHARS = 512;
const MAX_TOKENS = 128;
const MAX_COMPILED_EXPRESSIONS = 256;
const DISALLOWED_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const COMPILED_EXPRESSION_CACHE = /* @__PURE__ */ new Map<string, EconomicsAstNode | null>();

function isDigitCode(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function isIdentStartCode(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isIdentPartCode(code: number): boolean {
	return isIdentStartCode(code) || isDigitCode(code);
}

function tokenize(expr: string): Token[] | null {
	const len = expr.length;
	if (len === 0 || len > MAX_EXPR_CHARS) return null;
	const tokens: Token[] = [];
	let index = 0;
	while (index < len) {
		if (tokens.length >= MAX_TOKENS) return null;
		const code = expr.charCodeAt(index);
		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
			index += 1;
			continue;
		}
		if (isDigitCode(code) || (code === 0x2e && index + 1 < len && isDigitCode(expr.charCodeAt(index + 1)))) {
			const start = index;
			let sawDot = false;
			while (index < len) {
				const c = expr.charCodeAt(index);
				if (isDigitCode(c)) {
					index += 1;
				} else if (c === 0x2e && !sawDot) {
					sawDot = true;
					index += 1;
				} else {
					break;
				}
			}
			const value = Number(expr.slice(start, index));
			if (!Number.isFinite(value)) return null;
			tokens.push({ kind: "num", value });
			continue;
		}
		if (isIdentStartCode(code)) {
			const start = index;
			index += 1;
			while (index < len && isIdentPartCode(expr.charCodeAt(index))) index += 1;
			tokens.push({ kind: "id", name: expr.slice(start, index) });
			continue;
		}
		if (code === 0x28) {
			tokens.push({ kind: "lparen" });
			index += 1;
			continue;
		}
		if (code === 0x29) {
			tokens.push({ kind: "rparen" });
			index += 1;
			continue;
		}
		if (code === 0x2c) {
			tokens.push({ kind: "comma" });
			index += 1;
			continue;
		}
		const next = index + 1 < len ? expr.charCodeAt(index + 1) : -1;
		if (code === 0x3c) {
			if (next === 0x3d) {
				tokens.push({ kind: "op", op: "<=" });
				index += 2;
			} else {
				tokens.push({ kind: "op", op: "<" });
				index += 1;
			}
			continue;
		}
		if (code === 0x3e) {
			if (next === 0x3d) {
				tokens.push({ kind: "op", op: ">=" });
				index += 2;
			} else {
				tokens.push({ kind: "op", op: ">" });
				index += 1;
			}
			continue;
		}
		if (code === 0x3d && next === 0x3d) {
			tokens.push({ kind: "op", op: "==" });
			index += 2;
			continue;
		}
		if (code === 0x21 && next === 0x3d) {
			tokens.push({ kind: "op", op: "!=" });
			index += 2;
			continue;
		}
		if (code === 0x2b) {
			tokens.push({ kind: "op", op: "+" });
			index += 1;
			continue;
		}
		if (code === 0x2d) {
			tokens.push({ kind: "op", op: "-" });
			index += 1;
			continue;
		}
		if (code === 0x2a) {
			tokens.push({ kind: "op", op: "*" });
			index += 1;
			continue;
		}
		if (code === 0x2f) {
			tokens.push({ kind: "op", op: "/" });
			index += 1;
			continue;
		}
		return null;
	}
	return tokens;
}

function isValidFunctionCall(name: string, argCount: number): name is MathFunctionName {
	switch (name) {
		case "if":
		case "clamp":
			return argCount === 3;
		case "min":
		case "max":
			return argCount >= 1;
		case "abs":
		case "round":
		case "floor":
		case "ceil":
			return argCount === 1;
		default:
			return false;
	}
}

class ExpressionParser {
	readonly #tokens: readonly Token[];
	#pos = 0;

	constructor(tokens: readonly Token[]) {
		this.#tokens = tokens;
	}

	parse(): EconomicsAstNode | null {
		const root = this.#parseComparison();
		if (root === null || this.#pos !== this.#tokens.length) return null;
		return root;
	}

	#peek(): Token | undefined {
		return this.#tokens[this.#pos];
	}

	#next(): Token | undefined {
		const token = this.#tokens[this.#pos];
		if (token !== undefined) this.#pos += 1;
		return token;
	}

	#parseComparison(): EconomicsAstNode | null {
		let left = this.#parseAdditive();
		if (left === null) return null;
		while (true) {
			const token = this.#peek();
			if (
				token?.kind !== "op" ||
				(token.op !== "<" &&
					token.op !== "<=" &&
					token.op !== ">" &&
					token.op !== ">=" &&
					token.op !== "==" &&
					token.op !== "!=")
			) {
				break;
			}
			this.#next();
			const right = this.#parseAdditive();
			if (right === null) return null;
			left = { kind: "binary", op: token.op, left, right };
		}
		return left;
	}

	#parseAdditive(): EconomicsAstNode | null {
		let left = this.#parseMultiplicative();
		if (left === null) return null;
		while (true) {
			const token = this.#peek();
			if (token?.kind !== "op" || (token.op !== "+" && token.op !== "-")) break;
			this.#next();
			const right = this.#parseMultiplicative();
			if (right === null) return null;
			left = { kind: "binary", op: token.op, left, right };
		}
		return left;
	}

	#parseMultiplicative(): EconomicsAstNode | null {
		let left = this.#parseUnary();
		if (left === null) return null;
		while (true) {
			const token = this.#peek();
			if (token?.kind !== "op" || (token.op !== "*" && token.op !== "/")) break;
			this.#next();
			const right = this.#parseUnary();
			if (right === null) return null;
			left = { kind: "binary", op: token.op, left, right };
		}
		return left;
	}

	#parseUnary(): EconomicsAstNode | null {
		const token = this.#peek();
		if (token?.kind === "op" && (token.op === "+" || token.op === "-")) {
			this.#next();
			const operand = this.#parseUnary();
			if (operand === null) return null;
			return { kind: "unary", op: token.op, operand };
		}
		return this.#parsePrimary();
	}

	#parsePrimary(): EconomicsAstNode | null {
		const token = this.#next();
		if (!token) return null;
		if (token.kind === "num") return { kind: "num", value: token.value };
		if (token.kind === "lparen") {
			const inner = this.#parseComparison();
			if (inner === null || this.#next()?.kind !== "rparen") return null;
			return inner;
		}
		if (token.kind === "id") {
			if (this.#peek()?.kind === "lparen") {
				this.#next();
				const args: EconomicsAstNode[] = [];
				if (this.#peek()?.kind !== "rparen") {
					const first = this.#parseComparison();
					if (first === null) return null;
					args.push(first);
					while (this.#peek()?.kind === "comma") {
						this.#next();
						const nextArg = this.#parseComparison();
						if (nextArg === null) return null;
						args.push(nextArg);
					}
				}
				if (this.#next()?.kind !== "rparen") return null;
				if (!isValidFunctionCall(token.name, args.length)) return null;
				return { kind: "call", name: token.name, args };
			}
			return { kind: "var", name: token.name };
		}
		return null;
	}
}

function compileEconomicsExpression(expr: string): EconomicsAstNode | null {
	const cached = COMPILED_EXPRESSION_CACHE.get(expr);
	if (cached !== undefined) return cached;
	const tokens = tokenize(expr);
	const ast = tokens && tokens.length > 0 ? new ExpressionParser(tokens).parse() : null;
	if (COMPILED_EXPRESSION_CACHE.size >= MAX_COMPILED_EXPRESSIONS) {
		const oldest = COMPILED_EXPRESSION_CACHE.keys().next().value;
		if (oldest !== undefined) COMPILED_EXPRESSION_CACHE.delete(oldest);
	}
	COMPILED_EXPRESSION_CACHE.set(expr, ast);
	return ast;
}

function evalAst(node: EconomicsAstNode, scope: Readonly<Record<string, number | null | undefined>>): number | null {
	switch (node.kind) {
		case "num":
			return node.value;
		case "var": {
			if (!Object.hasOwn(scope, node.name)) return null;
			const resolved = scope[node.name];
			return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : null;
		}
		case "unary": {
			const inner = evalAst(node.operand, scope);
			if (inner === null) return null;
			const result = node.op === "-" ? -inner : inner;
			return Number.isFinite(result) ? result : null;
		}
		case "binary": {
			const left = evalAst(node.left, scope);
			if (left === null) return null;
			const right = evalAst(node.right, scope);
			if (right === null) return null;
			let result: number;
			switch (node.op) {
				case "+":
					result = left + right;
					break;
				case "-":
					result = left - right;
					break;
				case "*":
					result = left * right;
					break;
				case "/":
					if (right === 0) return null;
					result = left / right;
					break;
				case "<":
					return left < right ? 1 : 0;
				case "<=":
					return left <= right ? 1 : 0;
				case ">":
					return left > right ? 1 : 0;
				case ">=":
					return left >= right ? 1 : 0;
				case "==":
					return left === right ? 1 : 0;
				case "!=":
					return left !== right ? 1 : 0;
			}
			return Number.isFinite(result) ? result : null;
		}
		case "call": {
			if (node.name === "if") {
				const cond = evalAst(node.args[0]!, scope);
				if (cond === null) return null;
				return cond !== 0 ? evalAst(node.args[1]!, scope) : evalAst(node.args[2]!, scope);
			}
			if (node.name === "min" || node.name === "max") {
				let acc = evalAst(node.args[0]!, scope);
				if (acc === null) return null;
				for (let i = 1; i < node.args.length; i += 1) {
					const value = evalAst(node.args[i]!, scope);
					if (value === null) return null;
					if (node.name === "min" ? value < acc : value > acc) acc = value;
				}
				return acc;
			}
			if (node.name === "clamp") {
				const value = evalAst(node.args[0]!, scope);
				if (value === null) return null;
				const low = evalAst(node.args[1]!, scope);
				if (low === null) return null;
				const high = evalAst(node.args[2]!, scope);
				if (high === null) return null;
				return Math.min(high, Math.max(low, value));
			}
			const arg = evalAst(node.args[0]!, scope);
			if (arg === null) return null;
			switch (node.name) {
				case "abs":
					return Math.abs(arg);
				case "round":
					return Math.round(arg);
				case "floor":
					return Math.floor(arg);
				case "ceil":
					return Math.ceil(arg);
			}
		}
	}
}

export function evaluateEconomicsExpression(
	expr: string,
	scope: Readonly<Record<string, number | null | undefined>>,
): number | null {
	const ast = compileEconomicsExpression(expr);
	if (ast === null) return null;
	return evalAst(ast, scope);
}

export function evaluateEconomicsModel(
	doc: EconomicsDocument,
	overrides?: Readonly<Record<string, number>>,
): EconomicsEvaluation {
	const scope: Record<string, number | null> = Object.create(null);
	const values: Record<string, number | null> = {};
	for (const input of doc.inputs) {
		if (DISALLOWED_KEYS.has(input.id)) continue;
		const raw = overrides && Object.hasOwn(overrides, input.id) ? overrides[input.id] : input.value;
		const resolved = typeof raw === "number" && Number.isFinite(raw) ? raw : input.value;
		scope[input.id] = resolved;
		values[input.id] = resolved;
	}
	for (const formula of doc.computed) {
		if (DISALLOWED_KEYS.has(formula.id)) continue;
		const result = evaluateEconomicsExpression(formula.expr, scope);
		scope[formula.id] = result;
		values[formula.id] = result;
	}
	const constraints: EconomicsConstraintStatus[] = (doc.constraints ?? []).map((constraint) => {
		const outcome = evaluateEconomicsExpression(constraint.expr, scope);
		return { constraint, triggered: outcome !== null && outcome > 0 };
	});
	return { values, constraints };
}

export function evaluateEconomicsCurve(
	doc: EconomicsDocument,
	overrides?: Readonly<Record<string, number>>,
): EconomicsCurveEvaluation | null {
	const curve = doc.curve;
	if (!curve) return null;
	const xInput = doc.inputs.find((item) => item.id === curve.xInput);
	if (!xInput || DISALLOWED_KEYS.has(xInput.id)) return null;
	const xMin = curve.xMin ?? xInput.min;
	const xMax = curve.xMax ?? xInput.max;
	if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax <= xMin) return null;
	const steps = Math.max(8, Math.min(120, Math.round(curve.steps ?? 48)));

	const scope: Record<string, number | null> = Object.create(null);
	const baseInputs: { readonly id: string; readonly value: number }[] = [];
	const inputIds = new Set<string>();
	let currentX = xInput.value;
	for (const input of doc.inputs) {
		if (DISALLOWED_KEYS.has(input.id)) continue;
		const raw = overrides && Object.hasOwn(overrides, input.id) ? overrides[input.id] : input.value;
		const resolved = typeof raw === "number" && Number.isFinite(raw) ? raw : input.value;
		scope[input.id] = resolved;
		inputIds.add(input.id);
		baseInputs.push({ id: input.id, value: resolved });
		if (input.id === xInput.id) currentX = resolved;
	}

	const compiled: { readonly id: string; readonly ast: EconomicsAstNode | null }[] = [];
	const overwrittenInputs: { readonly id: string; readonly value: number }[] = [];
	for (const formula of doc.computed) {
		if (DISALLOWED_KEYS.has(formula.id)) continue;
		compiled.push({ id: formula.id, ast: compileEconomicsExpression(formula.expr) });
		if (formula.id !== xInput.id && inputIds.has(formula.id)) {
			const base = baseInputs.find((entry) => entry.id === formula.id);
			if (base) overwrittenInputs.push(base);
		}
	}

	const evaluateComputed = (): void => {
		for (let i = 0; i < compiled.length; i += 1) {
			const entry = compiled[i]!;
			scope[entry.id] = entry.ast !== null ? evalAst(entry.ast, scope) : null;
		}
	};

	evaluateComputed();
	const currentY = Object.hasOwn(scope, curve.yOutput) ? (scope[curve.yOutput] ?? null) : null;
	const capacityX = curve.capacityExpr ? evaluateEconomicsExpression(curve.capacityExpr, scope) : null;

	const points: EconomicsCurvePoint[] = [];
	let breakEvenX: number | null = null;
	let prevX = 0;
	let prevY: number | null = null;
	const span = xMax - xMin;
	for (let step = 0; step <= steps; step += 1) {
		for (let i = 0; i < compiled.length; i += 1) {
			scope[compiled[i]!.id] = null;
		}
		for (let i = 0; i < overwrittenInputs.length; i += 1) {
			const reset = overwrittenInputs[i]!;
			scope[reset.id] = reset.value;
		}
		const x = xMin + (span * step) / steps;
		scope[xInput.id] = x;
		evaluateComputed();
		const y = Object.hasOwn(scope, curve.yOutput) ? (scope[curve.yOutput] ?? null) : null;
		if (breakEvenX === null && step > 0 && prevY !== null && y !== null) {
			if (prevY === 0) breakEvenX = prevX;
			else if ((prevY < 0 && y >= 0) || (prevY > 0 && y <= 0)) {
				const delta = y - prevY;
				breakEvenX = delta === 0 ? x : prevX + ((0 - prevY) / delta) * (x - prevX);
			}
		}
		prevX = x;
		prevY = y;
		points.push({ x, y });
	}

	return {
		points,
		breakEvenX: breakEvenX !== null && Number.isFinite(breakEvenX) ? breakEvenX : null,
		capacityX: capacityX !== null && Number.isFinite(capacityX) ? capacityX : null,
		currentX,
		currentY,
	};
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTier(value: unknown): SurfaceEpistemicTier {
	if (value === "verified" || value === "benchmark" || value === "hypothesis") return value;
	return "hypothesis";
}

function parseFormat(value: unknown): EconomicsFormat | undefined {
	if (value === "currency" || value === "number" || value === "percent" || value === "hours") return value;
	return undefined;
}

export function parseEconomicsDocument(value: unknown): EconomicsDocument | null {
	if (!isRecord(value) || !Array.isArray(value.inputs)) return null;
	const inputs: EconomicsInput[] = [];
	const seenIds = new Set<string>();
	for (const raw of value.inputs) {
		if (!isRecord(raw)) continue;
		const id = asString(raw.id);
		const label = asString(raw.label);
		const num = asFiniteNumber(raw.value);
		const min = asFiniteNumber(raw.min);
		const max = asFiniteNumber(raw.max);
		if (
			!id ||
			DISALLOWED_KEYS.has(id) ||
			!label ||
			num === undefined ||
			min === undefined ||
			max === undefined ||
			max < min
		) {
			continue;
		}
		if (seenIds.has(id)) continue;
		seenIds.add(id);
		const marks = Array.isArray(raw.marks)
			? raw.marks.flatMap((mark): EconomicsInputMark[] => {
					if (!isRecord(mark)) return [];
					const mv = asFiniteNumber(mark.value);
					const ml = asString(mark.label);
					return mv !== undefined && ml ? [{ value: mv, label: ml }] : [];
				})
			: undefined;
		const step = asFiniteNumber(raw.step);
		const group = asString(raw.group);
		const unit = asString(raw.unit);
		const source = asString(raw.source);
		const note = asString(raw.note);
		const why = readSurfaceWhy(raw.why);
		inputs.push({
			id,
			label,
			value: num,
			min,
			max,
			tier: parseTier(raw.tier),
			...(group ? { group } : {}),
			...(unit ? { unit } : {}),
			...(step !== undefined && step > 0 ? { step } : {}),
			...(source ? { source } : {}),
			...(note ? { note } : {}),
			...(why ? { why } : {}),
			...(raw.primary === true ? { primary: true } : {}),
			...(marks && marks.length > 0 ? { marks } : {}),
		});
	}
	if (inputs.length === 0) return null;

	const computed: EconomicsFormula[] = Array.isArray(value.computed)
		? value.computed.flatMap((raw): EconomicsFormula[] => {
				if (!isRecord(raw)) return [];
				const id = asString(raw.id);
				const expr = asString(raw.expr);
				if (!id || DISALLOWED_KEYS.has(id) || !expr) return [];
				const label = asString(raw.label);
				const unit = asString(raw.unit);
				return [{ id, expr, ...(label ? { label } : {}), ...(unit ? { unit } : {}) }];
			})
		: [];

	const headlines: EconomicsHeadline[] | undefined = Array.isArray(value.headlines)
		? value.headlines.flatMap((raw): EconomicsHeadline[] => {
				if (!isRecord(raw)) return [];
				const id = asString(raw.id);
				const label = asString(raw.label);
				if (!id || !label) return [];
				const unit = asString(raw.unit);
				const format = parseFormat(raw.format);
				const emphasis = raw.emphasis === "primary" || raw.emphasis === "secondary" ? raw.emphasis : undefined;
				const toneWhenNegative =
					raw.toneWhenNegative === "danger" || raw.toneWhenNegative === "neutral"
						? raw.toneWhenNegative
						: undefined;
				const target = asFiniteNumber(raw.target);
				return [
					{
						id,
						label,
						...(unit ? { unit } : {}),
						...(format ? { format } : {}),
						...(emphasis ? { emphasis } : {}),
						...(toneWhenNegative ? { toneWhenNegative } : {}),
						...(target !== undefined ? { target } : {}),
					},
				];
			})
		: undefined;

	const waterfall: EconomicsWaterfallStep[] | undefined = Array.isArray(value.waterfall)
		? value.waterfall.flatMap((raw): EconomicsWaterfallStep[] => {
				if (!isRecord(raw)) return [];
				const id = asString(raw.id);
				const label = asString(raw.label);
				if (!id || !label) return [];
				const kind = raw.kind === "income" || raw.kind === "cost" || raw.kind === "total" ? raw.kind : undefined;
				return [{ id, label, ...(kind ? { kind } : {}) }];
			})
		: undefined;

	let curve: EconomicsCurve | undefined;
	if (isRecord(value.curve)) {
		const xInput = asString(value.curve.xInput);
		const yOutput = asString(value.curve.yOutput);
		if (xInput && yOutput) {
			const xMin = asFiniteNumber(value.curve.xMin);
			const xMax = asFiniteNumber(value.curve.xMax);
			const steps = asFiniteNumber(value.curve.steps);
			const label = asString(value.curve.label);
			const yLabel = asString(value.curve.yLabel);
			const capacityExpr = asString(value.curve.capacityExpr);
			const capacityLabel = asString(value.curve.capacityLabel);
			curve = {
				xInput,
				yOutput,
				...(xMin !== undefined ? { xMin } : {}),
				...(xMax !== undefined ? { xMax } : {}),
				...(steps !== undefined ? { steps } : {}),
				...(typeof value.curve.zeroLine === "boolean" ? { zeroLine: value.curve.zeroLine } : {}),
				...(label ? { label } : {}),
				...(yLabel ? { yLabel } : {}),
				...(capacityExpr ? { capacityExpr } : {}),
				...(capacityLabel ? { capacityLabel } : {}),
			};
		}
	}

	const constraints: EconomicsConstraint[] | undefined = Array.isArray(value.constraints)
		? value.constraints.flatMap((raw): EconomicsConstraint[] => {
				if (!isRecord(raw)) return [];
				const label = asString(raw.label);
				const expr = asString(raw.expr);
				const message = asString(raw.message);
				if (!label || !expr || !message) return [];
				const id = asString(raw.id);
				const severity = raw.severity === "warning" ? "warning" : "fatal";
				return [{ ...(id ? { id } : {}), label, expr, severity, message }];
			})
		: undefined;

	const scenarios: EconomicsScenario[] | undefined = Array.isArray(value.scenarios)
		? value.scenarios.flatMap((raw): EconomicsScenario[] => {
				if (!isRecord(raw) || !isRecord(raw.values)) return [];
				const id = asString(raw.id);
				const name = asString(raw.name);
				if (!id || !name) return [];
				const values: Record<string, number> = {};
				for (const [key, item] of Object.entries(raw.values)) {
					if (DISALLOWED_KEYS.has(key)) continue;
					const num = asFiniteNumber(item);
					if (num !== undefined) values[key] = num;
				}
				const thesis = asString(raw.thesis);
				return [{ id, name, ...(thesis ? { thesis } : {}), values }];
			})
		: undefined;

	const title = asString(value.title);
	const subtitle = asString(value.subtitle);
	const currency = asString(value.currency);
	const period = asString(value.period);
	const verdict = asString(value.verdict);

	return {
		...(title ? { title } : {}),
		...(subtitle ? { subtitle } : {}),
		...(currency ? { currency } : {}),
		...(period ? { period } : {}),
		...(verdict ? { verdict } : {}),
		inputs,
		computed,
		...(headlines && headlines.length > 0 ? { headlines } : {}),
		...(waterfall && waterfall.length > 0 ? { waterfall } : {}),
		...(curve ? { curve } : {}),
		...(constraints && constraints.length > 0 ? { constraints } : {}),
		...(scenarios && scenarios.length > 0 ? { scenarios } : {}),
	};
}
