import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const WEB_ROOT = join(REPOSITORY_ROOT, "packages/web");

export function requireTestBrowser(env = process.env) {
	const executablePath = env.QORPERA_WEB_TEST_BROWSER;
	if (!executablePath) {
		throw new Error("Set QORPERA_WEB_TEST_BROWSER to an existing Chromium executable");
	}
	return executablePath;
}

export function parseHeadersRules(text) {
	const rules = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		if (line.startsWith("/")) {
			const regex = new RegExp(`^${line.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
			rules.push({ pattern: line, regex, unset: [], set: [] });
		} else if (line.startsWith("!")) {
			rules.at(-1).unset.push(line.slice(1).trim().toLowerCase());
		} else {
			const sep = line.indexOf(":");
			rules.at(-1).set.push([line.slice(0, sep).trim().toLowerCase(), line.slice(sep + 1).trim()]);
		}
	}
	return rules;
}

export function createHeadersMatcher(rules) {
	return function headersFor(path) {
		const headers = new Map();
		for (const rule of rules) {
			if (!rule.regex.test(path)) continue;
			for (const name of rule.unset) headers.delete(name);
			for (const [name, value] of rule.set) {
				headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
			}
		}
		const policy = headers.get("content-security-policy");
		if (policy) {
			headers.set(
				"content-security-policy",
				policy.replace(" __QORPERA_WEB_CONNECT_SRC__", "").replace("; upgrade-insecure-requests", ""),
			);
		}
		headers.delete("strict-transport-security");
		return Object.fromEntries(headers);
	};
}

export async function loadHeadersMatcher(headersPath = join(WEB_ROOT, "public/_headers")) {
	const text = await readFile(headersPath, "utf8");
	return createHeadersMatcher(parseHeadersRules(text));
}

export async function listenLoopback(server) {
	await new Promise((done, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", fail);
			done();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	let closed = false;
	return {
		server,
		port,
		origin: `http://127.0.0.1:${port}`,
		close: () => {
			if (closed) return Promise.resolve();
			closed = true;
			server.closeAllConnections?.();
			return new Promise((done) => server.close(() => done()));
		},
	};
}
