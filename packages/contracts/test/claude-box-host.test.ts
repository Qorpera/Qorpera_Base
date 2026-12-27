import { describe, expect, it } from "vitest";
import { CLAUDE_BOX_HOST_PARTS, claudeBoxHostProblem } from "../src/claude-box-host.ts";

const host = {
	platform: "linux",
	architecture: "x64",
	isFile: async () => true,
	help: async (program: string) =>
		program.endsWith("setpriv") ? " --seccomp-filter <file>\n" : " -N, --namespace <ns>\n",
};

describe("what a host needs for the Claude Code box", () => {
	it("finds nothing wrong with a host that has every part", async () => {
		expect(await claudeBoxHostProblem(host)).toBeNull();
	});

	it("names what is missing", async () => {
		expect(await claudeBoxHostProblem({ ...host, architecture: "arm64" })).toBe("it is not a 64-bit x86 Linux host");
		expect(await claudeBoxHostProblem({ ...host, platform: "darwin" })).toBe("it is not a 64-bit x86 Linux host");
		for (const missing of CLAUDE_BOX_HOST_PARTS)
			expect(await claudeBoxHostProblem({ ...host, isFile: async (path) => path !== missing })).toBe(
				`${missing} is missing`,
			);
		expect(await claudeBoxHostProblem({ ...host, help: async () => " --reset-env\n" })).toBe(
			"/usr/bin/setpriv does not know --seccomp-filter",
		);
		expect(
			await claudeBoxHostProblem({
				...host,
				help: async (program) => {
					if (program.endsWith("mount")) throw new Error("no answer");
					return "--seccomp-filter";
				},
			}),
		).toBe("/usr/bin/mount does not know --namespace");
	});
});
