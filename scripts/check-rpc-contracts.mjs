import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { computeMigrationsDigest, GENERATED_RPC_CATALOG_PATH } from "./generate-rpc-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED_DIRS = new Set(["node_modules", "dist", "public", "vendor", ".artifacts", "test", "tests"]);

function* walkProdTs(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const full = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) yield* walkProdTs(full);
		} else if (
			entry.isFile() &&
			entry.name.endsWith(".ts") &&
			!entry.name.endsWith(".d.ts") &&
			!entry.name.endsWith(".test.ts") &&
			!entry.name.includes(".generated.")
		) {
			yield full;
		}
	}
}

function stringLiteralText(node) {
	if (!node) return null;
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	return null;
}

function extractObjectLiteralKeys(node) {
	if (!node || !ts.isObjectLiteralExpression(node)) return null;
	const keys = [];
	for (const prop of node.properties) {
		if (ts.isSpreadAssignment(prop)) return null;
		if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
			if (ts.isIdentifier(prop.name)) keys.push(prop.name.text);
			else if (ts.isStringLiteral(prop.name)) keys.push(prop.name.text);
			else return null;
		} else {
			return null;
		}
	}
	return keys;
}

export function extractRpcCallsFromSource(filePath, sourceText) {
	const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
	const calls = [];

	const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

	function visit(node) {
		if (ts.isCallExpression(node)) {
			const expr = node.expression;
			let calleeName = null;
			if (ts.isPropertyAccessExpression(expr)) calleeName = expr.name.text;
			else if (ts.isIdentifier(expr)) calleeName = expr.text;

			if (calleeName === "rpc" || calleeName === "callRpc" || calleeName === "call") {
				const rpcName = stringLiteralText(node.arguments[0]);
				if (rpcName?.startsWith("qorpera_")) {
					const argsNode = node.arguments[1];
					const argKeys =
						argsNode === undefined
							? []
							: ts.isIdentifier(argsNode) && argsNode.text === "undefined"
								? []
								: extractObjectLiteralKeys(argsNode);
					calls.push({
						rpcName,
						argKeys,
						requireAllParams: calleeName !== "call",
						line: lineOf(node),
					});
				}
			} else if (calleeName === "postScopedCloudRpc" || calleeName === "fetchScopedCloudRpc") {
				const opt = node.arguments[0];
				if (opt && ts.isObjectLiteralExpression(opt)) {
					let rpcName = null;
					let argKeys = null;
					for (const prop of opt.properties) {
						if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
						if (prop.name.text === "method") rpcName = stringLiteralText(prop.initializer);
						else if (prop.name.text === "args") argKeys = extractObjectLiteralKeys(prop.initializer);
					}
					if (rpcName?.startsWith("qorpera_")) {
						calls.push({ rpcName, argKeys, requireAllParams: true, line: lineOf(node) });
					}
				}
			}
		} else if (ts.isCaseClause(node)) {
			let rpcName = null;
			let argKeys = null;
			for (const stmt of node.statements) {
				if (!ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) continue;
				if (stmt.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
				if (!ts.isIdentifier(stmt.expression.left)) continue;
				const lhs = stmt.expression.left.text;
				if (lhs === "rpc") rpcName = stringLiteralText(stmt.expression.right);
				else if (lhs === "args") argKeys = extractObjectLiteralKeys(stmt.expression.right);
			}
			if (rpcName?.startsWith("qorpera_")) {
				calls.push({ rpcName, argKeys, requireAllParams: true, line: lineOf(node) });
			}
		}
		ts.forEachChild(node, visit);
	}

	visit(sf);
	return calls;
}

export function validateRpcCallAgainstCatalog(catalog, rpcName, argKeys, requireAllParams = true) {
	const entry = catalog[rpcName];
	if (!entry) return `unknown RPC "${rpcName}" (not present in live SQL migrations)`;
	if (argKeys === null) return null;
	for (const overload of entry.overloads) {
		const allowed = new Set([...overload.r, ...overload.o]);
		const unknown = argKeys.filter((key) => !allowed.has(key));
		const missing = requireAllParams ? overload.r.filter((req) => !argKeys.includes(req)) : [];
		if (unknown.length === 0 && missing.length === 0) return null;
	}
	const expected = entry.overloads
		.map((ov) => `(${[...ov.r, ...ov.o.map((opt) => `${opt}?`)].join(", ")})`)
		.join(" | ");
	return `RPC "${rpcName}" called with [${argKeys.join(", ")}] does not match live signature ${expected}`;
}

export function extractSqlFunctions(sql) {
	const funcs = new Map();
	const pattern = /\bcreate\s+(?:or\s+replace\s+)?function\s+([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s*\(([^)]*)\)([\s\S]*?)\bas\s+(\$(?:[a-z_][a-z0-9_]*)?\$)/gi;
	let match;
	while ((match = pattern.exec(sql)) !== null) {
		const fullName = match[1].toLowerCase();
		const args = match[2].replace(/\s+/g, " ").trim().toLowerCase();
		const attrs = match[3].replace(/\s+/g, " ").trim().toLowerCase();
		const tag = match[4];
		const bodyStart = match.index + match[0].length;
		const bodyEnd = sql.indexOf(tag, bodyStart);
		if (bodyEnd < 0) continue;
		const body = sql
			.slice(bodyStart, bodyEnd)
			.replace(/--[^\n]*/g, "")
			.replace(/\r\n/g, "\n")
			.replace(/[ \t]+/g, " ")
			.trim();
		funcs.set(`${fullName}(${args})`, `${attrs}\n${body}`);
		pattern.lastIndex = bodyEnd + tag.length;
	}
	return funcs;
}

export function checkCompanyDataSqlParity(repository = root) {
	const templatePath = join(repository, "deploy", "company-data", "store", "template.sql");
	const updatePath = join(repository, "deploy", "company-data", "store", "update.sql");
	const templateFuncs = extractSqlFunctions(readFileSync(templatePath, "utf8"));
	const updateFuncs = extractSqlFunctions(readFileSync(updatePath, "utf8"));
	const errors = [];
	for (const [sig, updateBody] of updateFuncs) {
		const templateBody = templateFuncs.get(sig);
		if (templateBody === undefined) continue;
		if (templateBody !== updateBody) {
			errors.push(`deploy/company-data/store/template.sql and update.sql diverge on ${sig}`);
		}
	}
	return { checkedFunctions: [...updateFuncs.keys()].filter((sig) => templateFuncs.has(sig)).length, errors };
}

function extractActionLiterals(filePath, mode) {
	const sf = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
	const actions = new Set();
	function visit(node) {
		if (mode === "client") {
			if (
				(ts.isPropertySignature(node) || ts.isPropertyAssignment(node)) &&
				ts.isIdentifier(node.name) &&
				node.name.text === "action"
			) {
				const target = ts.isPropertySignature(node)
					? node.type && ts.isLiteralTypeNode(node.type)
						? node.type.literal
						: null
					: node.initializer;
				const text = stringLiteralText(target);
				if (text) actions.add(text);
			}
		} else if (ts.isCaseClause(node)) {
			const text = stringLiteralText(node.expression);
			if (text) actions.add(text);
		}
		ts.forEachChild(node, visit);
	}
	visit(sf);
	return actions;
}

export function checkEdgeActionParity(repository = root) {
	const pairs = [
		{
			label: "runner-orchestrator",
			client: join(repository, "packages", "runner-orchestrator", "src", "orchestrator-control-plane.ts"),
			server: join(repository, "supabase", "functions", "runner-orchestrator", "index.ts"),
		},
		{
			label: "runner-control",
			client: join(repository, "packages", "cloud-client", "src", "node", "cloud-runner-protocol.ts"),
			server: join(repository, "supabase", "functions", "runner-control", "index.ts"),
		},
	];
	const errors = [];
	let checked = 0;
	for (const pair of pairs) {
		const clientActions = extractActionLiterals(pair.client, "client");
		const serverActions = extractActionLiterals(pair.server, "server");
		for (const action of clientActions) {
			checked++;
			if (!serverActions.has(action)) {
				errors.push(`${pair.label}: client sends action "${action}" not handled by ${relative(repository, pair.server)}`);
			}
		}
	}
	return { checkedActions: checked, errors };
}

export async function checkAllContracts(repository = root) {
	const catalogModule = await import(pathToFileURL(join(repository, GENERATED_RPC_CATALOG_PATH)).href);
	const { RPC_CATALOG, RPC_CATALOG_META } = catalogModule;
	const errors = [];

	const digest = computeMigrationsDigest(repository);
	if (RPC_CATALOG_META.migrationsSha256 !== digest.migrationsSha256) {
		errors.push(
			`${GENERATED_RPC_CATALOG_PATH} is stale for supabase/migrations (${RPC_CATALOG_META.migrationCount} vs ${digest.migrationCount}); run npm run generate:contracts`,
		);
	}

	const scanRoots = [join(repository, "packages"), join(repository, "supabase", "functions")];
	let filesScanned = 0;
	let callsChecked = 0;
	let callsWithArgCheck = 0;

	for (const scanRoot of scanRoots) {
		for (const file of walkProdTs(scanRoot)) {
			filesScanned++;
			const text = readFileSync(file, "utf8");
			if (!text.includes("qorpera_")) continue;
			const calls = extractRpcCallsFromSource(file, text);
			for (const call of calls) {
				callsChecked++;
				if (call.argKeys !== null) callsWithArgCheck++;
				const problem = validateRpcCallAgainstCatalog(RPC_CATALOG, call.rpcName, call.argKeys, call.requireAllParams);
				if (problem) {
					errors.push(`${relative(repository, file)}:${call.line}: ${problem}`);
				}
			}
		}
	}

	const sqlParity = checkCompanyDataSqlParity(repository);
	errors.push(...sqlParity.errors);

	const edgeParity = checkEdgeActionParity(repository);
	errors.push(...edgeParity.errors);

	return {
		ok: errors.length === 0,
		migrations: digest.migrationCount,
		liveRpcs: RPC_CATALOG_META.rpcCount,
		filesScanned,
		callsChecked,
		callsWithArgCheck,
		companyDataFunctionsChecked: sqlParity.checkedFunctions,
		edgeActionsChecked: edgeParity.checkedActions,
		errors,
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const result = await checkAllContracts();
	if (!result.ok) {
		console.error(`Contract check failed (${result.errors.length} issue${result.errors.length === 1 ? "" : "s"}):`);
		for (const err of result.errors) console.error(`  - ${err}`);
		process.exitCode = 1;
	} else {
		console.log(
			`Contracts verified: ${result.liveRpcs} live RPCs (${result.migrations} migrations), ${result.callsChecked} call sites (${result.callsWithArgCheck} arg-checked), ${result.companyDataFunctionsChecked} company-data SQL functions, ${result.edgeActionsChecked} edge actions.`,
		);
	}
}
