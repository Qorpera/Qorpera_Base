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
	model: "claude-opus-5-5",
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
	const args = claudeConversationArguments({ model: "claude-opus-5-5", effort: "high" });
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
