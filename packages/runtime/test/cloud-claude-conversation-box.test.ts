import { CLAUDE_BOX_CONFIGURATION, CLAUDE_BOX_PATHS } from "@qorpera/runtime/cloud-claude-box";
import {
	claudeConversationArguments,
	claudeConversationEnvironment,
	claudeConversationInvocation,
	claudeConversationMessage,
	claudeConversationSettings,
} from "@qorpera/runtime/cloud-claude-conversation-box";
import { expect, it } from "vitest";

const invocation = claudeConversationInvocation({
	configuration: CLAUDE_BOX_CONFIGURATION,
	scratchRoot: "/run/box",
	relayPath: "/run/box/relay.sock",
	mcpSocketPath: "/run/box/mcp.sock",
	loginFolder: "/run/login",
	model: "claude-opus-5-6",
	effort: "high",
});

it("keeps files, an organisation's text and another model out of a conversation", () => {
	expect(claudeConversationEnvironment()).toMatchObject({
		CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		CLAUDE_CODE_DISABLE_ORG_MEMORY: "1",
		CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
		CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
		CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
		CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
	});
	expect(claudeConversationEnvironment()).not.toHaveProperty("CLAUDE_CODE_SHELL_PREFIX");
	const set = invocation.flatMap((word, index) => (word === "--setenv" ? [invocation[index + 1]] : []));
	expect(set.sort()).toEqual(Object.keys(claudeConversationEnvironment()).sort());
	expect(JSON.parse(claudeConversationSettings())).toMatchObject({
		permissions: { deny: ["Read(//**)", "Edit(//**)", "Write(//**)"] },
		disableAllHooks: true,
	});
});

it("gives Claude Code none of its own tools and only Qorpera's server", () => {
	const args = claudeConversationArguments({ model: "claude-opus-5-6", effort: "high" });
	expect(args[args.indexOf("--tools") + 1]).toBe("");
	expect(args).toContain("--strict-mcp-config");
	expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
	expect(() => claudeConversationArguments({ model: "opus" as never, effort: "high" })).toThrow(
		"Invalid Claude model",
	);
});

it("binds only the login and an empty home for writing", () => {
	const written = invocation.flatMap((word, index) => (word === "--bind" ? [invocation[index + 2]] : []));
	expect(written).toEqual([CLAUDE_BOX_PATHS.config, CLAUDE_BOX_PATHS.home]);
	expect(invocation).toContain("--unshare-net");
	expect(invocation).toContain("--clearenv");
});

it("never lets a message start with a slash", () => {
	const said = JSON.parse(claudeConversationMessage("/context")) as { message: { content: { text: string }[] } };
	expect(said.message.content[0]?.text).toBe("\n/context");
});

it("holds no shell in a conversation and starts Claude Code so that it can start nothing", () => {
	const shown = invocation.flatMap((word, index) =>
		/^--(ro-)?bind(-try)?$/.test(word) ? [invocation[index + 2] as string] : [],
	);
	expect(shown).not.toContain("/usr");
	expect(shown.filter((path) => path.startsWith("/usr"))).toEqual([
		"/usr/lib/x86_64-linux-gnu",
		"/usr/lib64",
		"/usr/share/nodejs",
	]);
	const command = invocation.slice(invocation.indexOf("--") + 1);
	expect(command.slice(0, 8)).toEqual([
		CLAUDE_BOX_PATHS.node,
		`${CLAUDE_BOX_PATHS.entryPoint}.mjs`,
		"/run/box/relay.sock",
		CLAUDE_BOX_PATHS.setpriv,
		"--seccomp-filter",
		CLAUDE_BOX_PATHS.noChildren,
		"--",
		CLAUDE_BOX_PATHS.binary,
	]);
});

it("hands a key over on a descriptor alone, with few retries and what is left as its budget", () => {
	const key = claudeConversationInvocation({
		configuration: CLAUDE_BOX_CONFIGURATION,
		scratchRoot: "/run/box",
		relayPath: "/run/box/relay.sock",
		mcpSocketPath: "/run/box/mcp.sock",
		loginFolder: "/run/login",
		keyOnDescriptor: true,
		spending: { maxRetries: 2, maxBudgetUsd: 1.25 },
		model: "claude-opus-5-6",
		effort: "high",
	});
	const set = Object.fromEntries(
		key.flatMap((word, index) => (word === "--setenv" ? [key.slice(index + 1, index + 3)] : [])),
	);
	expect(set).toMatchObject({ CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3", CLAUDE_CODE_MAX_RETRIES: "2" });
	expect(set).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
	expect(key.slice(-2)).toEqual(["--max-budget-usd", "1.250000"]);
	expect(key.join(" ")).not.toContain("sk-ant");
	expect(invocation).not.toContain("--max-budget-usd");
	expect(invocation).not.toContain("CLAUDE_CODE_MAX_RETRIES");
	expect(invocation).not.toContain("CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR");
});
