import { isNetworkRulesName } from "@qorpera/cloud-client/network-rules";
import { t } from "../ui/preferences.ts";

const ADDRESS = /^(?:\[.*\]|\d+(?:\.\d+){3})$/;
const INSIDE = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|ts\.net)$/;
const OURS = /(?:^|\.)qorpera\.(?:com|site)$/;

const SHARED_BY_A_COUNTRY =
	/^(?:ac|co|com|edu|gob|gov|gouv|govt|gv|id|ltd|me|mil|ne|net|nom|or|org|plc|sch)\.[a-z]{2}$/;
const SHARED_BY_A_HOST = new Set([
	"amazonaws.com",
	"appspot.com",
	"azurewebsites.net",
	"blogspot.com",
	"cloudfront.net",
	"firebaseapp.com",
	"fly.dev",
	"github.io",
	"gitlab.io",
	"herokuapp.com",
	"myshopify.com",
	"netlify.app",
	"onrender.com",
	"pages.dev",
	"surge.sh",
	"vercel.app",
	"web.app",
	"windows.net",
	"wordpress.com",
	"workers.dev",
]);

export type NameProblem = "address" | "inside" | "ours" | "shared" | "not_a_name";

export type NameFound = { readonly name: string } | { readonly problem: NameProblem; readonly typed: string };

function nameIn(typed: string): NameFound {
	const plain = typed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^/@]*@/, "");
	const under = plain.startsWith("*.");
	let host: string;
	try {
		host = new URL(`https://${under ? plain.slice(2) : plain}`).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return { problem: "not_a_name", typed };
	}
	if (ADDRESS.test(host)) return { problem: "address", typed };
	if (INSIDE.test(host) || !host.includes(".")) return { problem: "inside", typed };
	if (OURS.test(host)) return { problem: "ours", typed };
	// WHY: a page's www. leads to the name without it and back, and a list with only one of them stops half-way.
	const bare = !under && host.split(".").length > 2 ? host.replace(/^www\./, "") : host;
	if (SHARED_BY_A_COUNTRY.test(bare) || SHARED_BY_A_HOST.has(bare)) return { problem: "shared", typed };
	const name = under ? `*.${bare}` : bare;
	return isNetworkRulesName(name) ? { name } : { problem: "not_a_name", typed };
}

export function namesIn(typed: string): NameFound[] {
	return typed
		.split(/[\s,;]+/)
		.filter(Boolean)
		.map(nameIn);
}

export function nameProblemWords({
	problem,
	typed,
}: {
	readonly problem: NameProblem;
	readonly typed: string;
}): string {
	switch (problem) {
		case "address":
			return t("“{typed}” is an address in numbers, and those change. Write the name of the website.", { typed });
		case "inside":
			return t("“{typed}” is no website on the internet. The agents' machines can not open it, listed or not.", {
				typed,
			});
		case "ours":
			return t("“{typed}” is ours and need not be listed. What the agents need from us goes another way.", {
				typed,
			});
		case "shared":
			return t("“{typed}” is no single website, but an ending that many share. Write the whole name.", { typed });
		case "not_a_name":
			return t("“{typed}” is not the name of a website. Write it like example.com.", { typed });
	}
}

export interface ReadyNames {
	readonly id: string;
	readonly names: readonly string[];
	readonly title: () => string;
	readonly without: () => string;
}

export const READY_NAMES: readonly ReadyNames[] = [
	{
		id: "npm",
		names: ["registry.npmjs.org"],
		title: () => t("npm"),
		without: () => t("Without it they can not fetch the parts that most websites are built from."),
	},
	{
		id: "github",
		names: ["github.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"],
		title: () => t("GitHub"),
		without: () => t("Without it they can not fetch code and programs that others have put there."),
	},
	{
		id: "python",
		names: ["pypi.org", "files.pythonhosted.org"],
		title: () => t("Python"),
		without: () => t("Without it they can not fetch parts for programs in Python."),
	},
	{
		id: "docker",
		names: ["docker.io", "production.cloudfront.docker.com"],
		title: () => t("Docker"),
		without: () => t("Without it they can not fetch ready-made machines, such as a database to try things on."),
	},
];

export const STARTERS: readonly string[] = READY_NAMES.filter(({ id }) => id === "npm" || id === "github").flatMap(
	({ names }) => names,
);

export function buildsFromParts(listed: readonly string[]): boolean {
	return ["registry.npmjs.org", "github.com"].every((name) => covers(listed, name));
}

export function covers(listed: readonly string[], name: string): boolean {
	return listed.some((entry) =>
		entry.startsWith("*.") ? name.endsWith(entry.slice(1)) : name === entry || name.endsWith(`.${entry}`),
	);
}
