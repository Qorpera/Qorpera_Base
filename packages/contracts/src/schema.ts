import { isRecord, isUuid, isUuidAnyCase, SHA256_HEX_PATTERN } from "./wire-values.ts";

export class SchemaValidationError extends Error {
	readonly path: string;

	constructor(path: string, message: string) {
		super(path ? `${path}: ${message}` : message);
		this.name = "SchemaValidationError";
		this.path = path;
	}
}

export type SchemaParseResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly path: string; readonly message: string };

export interface WireSchema<T> {
	readonly optional?: boolean;
	parse(input: unknown, path?: string): T;
	safeParse(input: unknown, path?: string): SchemaParseResult<T>;
}

export type InferSchema<S> = S extends WireSchema<infer T> ? T : never;

function fail(path: string, message: string): never {
	throw new SchemaValidationError(path, message);
}

function makeSchema<T>(check: (input: unknown, path: string) => T, isOptional = false): WireSchema<T> {
	return {
		optional: isOptional,
		parse(input: unknown, path = ""): T {
			return check(input, path);
		},
		safeParse(input: unknown, path = ""): SchemaParseResult<T> {
			try {
				return { ok: true, value: check(input, path) };
			} catch (error) {
				if (error instanceof SchemaValidationError) {
					return { ok: false, path: error.path, message: error.message };
				}
				return { ok: false, path, message: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

function joinPath(base: string, segment: string | number): string {
	if (typeof segment === "number") return `${base}[${segment}]`;
	return base ? `${base}.${segment}` : segment;
}

export interface StringSchemaOptions {
	readonly minLength?: number;
	readonly maxLength?: number;
	readonly pattern?: RegExp;
	readonly trim?: boolean;
}

export interface NumberSchemaOptions {
	readonly min?: number;
	readonly max?: number;
	readonly integer?: boolean;
}

export interface ArraySchemaOptions {
	readonly minLength?: number;
	readonly maxLength?: number;
}

export type ObjectShape = Record<string, WireSchema<unknown>>;

type OptionalKeys<Shape extends ObjectShape> = {
	[K in keyof Shape]: undefined extends InferSchema<Shape[K]> ? K : never;
}[keyof Shape];

type RequiredKeys<Shape extends ObjectShape> = Exclude<keyof Shape, OptionalKeys<Shape>>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type ObjectOutput<Shape extends ObjectShape> = Simplify<
	{ readonly [K in RequiredKeys<Shape>]: InferSchema<Shape[K]> } & {
		readonly [K in OptionalKeys<Shape>]?: Exclude<InferSchema<Shape[K]>, undefined>;
	}
>;

function buildObjectSchema<Shape extends ObjectShape>(shape: Shape, closed: boolean): WireSchema<ObjectOutput<Shape>> {
	const entries = Object.entries(shape);
	const allowed = closed ? new Set(entries.map(([key]) => key)) : null;
	return makeSchema((input, path) => {
		if (!isRecord(input)) fail(path, "expected object");
		if (allowed) {
			for (const key of Object.keys(input)) {
				if (!allowed.has(key)) fail(joinPath(path, key), "unexpected property");
			}
		}
		const output: Record<string, unknown> = {};
		for (const [key, fieldSchema] of entries) {
			const has = Object.hasOwn(input, key);
			const value = has ? input[key] : undefined;
			if (value === undefined && fieldSchema.optional) {
				continue;
			}
			output[key] = fieldSchema.parse(value, joinPath(path, key));
		}
		return output as ObjectOutput<Shape>;
	});
}

export const s = {
	unknown(): WireSchema<unknown> {
		return makeSchema((input) => input);
	},

	string(options?: StringSchemaOptions): WireSchema<string> {
		return makeSchema((input, path) => {
			if (typeof input !== "string") fail(path, "expected string");
			const value = options?.trim ? input.trim() : input;
			if (options?.minLength !== undefined && value.length < options.minLength) {
				fail(path, `expected string of length >= ${options.minLength}`);
			}
			if (options?.maxLength !== undefined && value.length > options.maxLength) {
				fail(path, `expected string of length <= ${options.maxLength}`);
			}
			if (options?.pattern && !options.pattern.test(value)) {
				fail(path, "string does not match expected format");
			}
			return value;
		});
	},

	uuid(options?: { readonly anyCase?: boolean }): WireSchema<string> {
		return makeSchema((input, path) => {
			if (options?.anyCase) {
				if (!isUuidAnyCase(input)) fail(path, "expected uuid");
				return input;
			}
			if (!isUuid(input)) fail(path, "expected uuid");
			return input;
		});
	},

	sha256(): WireSchema<string> {
		return makeSchema((input, path) => {
			if (typeof input !== "string" || !SHA256_HEX_PATTERN.test(input)) {
				fail(path, "expected 64-character lowercase hex sha256");
			}
			return input;
		});
	},

	number(options?: NumberSchemaOptions): WireSchema<number> {
		return makeSchema((input, path) => {
			if (typeof input !== "number" || !Number.isFinite(input)) fail(path, "expected finite number");
			if (options?.integer && !Number.isSafeInteger(input)) fail(path, "expected safe integer");
			if (options?.min !== undefined && input < options.min) fail(path, `expected number >= ${options.min}`);
			if (options?.max !== undefined && input > options.max) fail(path, `expected number <= ${options.max}`);
			return input;
		});
	},

	int(options?: Omit<NumberSchemaOptions, "integer">): WireSchema<number> {
		return s.number({ ...options, integer: true });
	},

	boolean(): WireSchema<boolean> {
		return makeSchema((input, path) => {
			if (typeof input !== "boolean") fail(path, "expected boolean");
			return input;
		});
	},

	literal<const T extends string | number | boolean | null>(expected: T): WireSchema<T> {
		return makeSchema((input, path) => {
			if (input !== expected) fail(path, `expected ${JSON.stringify(expected)}`);
			return expected;
		});
	},

	enum<const Values extends readonly [string, ...string[]]>(values: Values): WireSchema<Values[number]> {
		const allowed = new Set<string>(values);
		return makeSchema((input, path) => {
			if (typeof input !== "string" || !allowed.has(input)) {
				fail(path, `expected one of ${values.join(", ")}`);
			}
			return input as Values[number];
		});
	},

	optional<T>(inner: WireSchema<T>): WireSchema<T | undefined> {
		return makeSchema((input, path) => (input === undefined ? undefined : inner.parse(input, path)), true);
	},

	nullable<T>(inner: WireSchema<T>): WireSchema<T | null> {
		return makeSchema((input, path) => (input === null ? null : inner.parse(input, path)));
	},

	array<T>(item: WireSchema<T>, options?: ArraySchemaOptions): WireSchema<readonly T[]> {
		return makeSchema((input, path) => {
			if (!Array.isArray(input)) fail(path, "expected array");
			if (options?.minLength !== undefined && input.length < options.minLength) {
				fail(path, `expected array of length >= ${options.minLength}`);
			}
			if (options?.maxLength !== undefined && input.length > options.maxLength) {
				fail(path, `expected array of length <= ${options.maxLength}`);
			}
			const out: T[] = [];
			for (let i = 0; i < input.length; i++) {
				out.push(item.parse(input[i], joinPath(path, i)));
			}
			return out;
		});
	},

	record<T>(
		valueSchema: WireSchema<T>,
		options?: { readonly maxEntries?: number },
	): WireSchema<Readonly<Record<string, T>>> {
		return makeSchema((input, path) => {
			if (!isRecord(input)) fail(path, "expected object record");
			const keys = Object.keys(input);
			if (options?.maxEntries !== undefined && keys.length > options.maxEntries) {
				fail(path, `expected at most ${options.maxEntries} entries`);
			}
			const out: Record<string, T> = Object.create(null) as Record<string, T>;
			for (const key of keys) {
				if (key === "__proto__" || key === "constructor" || key === "prototype") {
					fail(joinPath(path, key), "forbidden property key");
				}
				out[key] = valueSchema.parse(input[key], joinPath(path, key));
			}
			return out;
		});
	},

	object<Shape extends ObjectShape>(shape: Shape): WireSchema<ObjectOutput<Shape>> {
		return buildObjectSchema(shape, false);
	},

	closedObject<Shape extends ObjectShape>(shape: Shape): WireSchema<ObjectOutput<Shape>> {
		return buildObjectSchema(shape, true);
	},

	union<const Members extends readonly [WireSchema<unknown>, WireSchema<unknown>, ...WireSchema<unknown>[]]>(
		members: Members,
	): WireSchema<InferSchema<Members[number]>> {
		return makeSchema((input, path) => {
			const errors: string[] = [];
			for (const member of members) {
				const result = member.safeParse(input, path);
				if (result.ok) return result.value as InferSchema<Members[number]>;
				errors.push(result.message);
			}
			fail(path, `did not match any union variant (${errors.join("; ")})`);
		});
	},
} as const;
