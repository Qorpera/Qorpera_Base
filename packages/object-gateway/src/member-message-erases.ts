import type { IncomingMessage, ServerResponse } from "node:http";
import { ObjectDependencyError } from "./dependency.ts";
import type { MemberCompanyAuthority } from "./member-company-authority.ts";
import { memberFolderWriter } from "./member-folder-commits.ts";
import { UUID } from "./native-objects.ts";

const ROUTE = /^\/v1\/member-message-erases\/([0-9a-f-]{36})\/([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?$/;
const KEYS = ["schema", "eraseId", "state", "sessionId", "eventId", "blocks", "runsPending", "copies"] as const;
const STATES = new Set(["pending", "open", "rewritten", "requested", "done", "refused"]);

export interface MemberMessageEraseOptions {
	readonly authority: Pick<MemberCompanyAuthority, "member" | "publisher">;
}

function copy(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { environmentId, path, live, ...rest } = value as Record<string, unknown>;
	return (
		typeof environmentId === "string" &&
		UUID.test(environmentId) &&
		typeof path === "string" &&
		path !== "" &&
		typeof live === "boolean" &&
		Object.keys(rest).length === 0
	);
}

function erase(value: unknown, expected: Record<string, string>): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new ObjectDependencyError(503);
	const item = value as Record<string, unknown>;
	const id = (key: string) => {
		const value = item[key];
		return typeof value === "string" && UUID.test(value);
	};
	const count = (key: string) => Number.isSafeInteger(item[key]) && (item[key] as number) >= 0;
	if (
		Object.keys(item).length !== KEYS.length ||
		KEYS.some((key) => !Object.hasOwn(item, key)) ||
		item.schema !== "qorpera.memory-message-erase/v1" ||
		!id("eraseId") ||
		!id("sessionId") ||
		!id("eventId") ||
		typeof item.state !== "string" ||
		!STATES.has(item.state) ||
		!count("blocks") ||
		!count("runsPending") ||
		!Array.isArray(item.copies) ||
		!item.copies.every(copy) ||
		Object.entries(expected).some(([key, wanted]) => item[key] !== wanted)
	)
		throw new ObjectDependencyError(503);
	return item;
}

export async function serveMemberMessageErase(
	request: IncomingMessage,
	response: ServerResponse,
	options: MemberMessageEraseOptions,
): Promise<void> {
	const match = ROUTE.exec(request.url ?? "");
	if (!match || !UUID.test(match[1]) || !UUID.test(match[2]) || (match[3] !== undefined && !UUID.test(match[3])))
		throw new ObjectDependencyError(404);
	const [, environmentId, id, eventId] = match;
	if (request.method !== (eventId ? "POST" : "GET")) throw new ObjectDependencyError(405);
	const header = request.headers.authorization;
	if (!header || !/^Bearer [A-Za-z0-9._~-]{1,8192}$/.test(header)) throw new ObjectDependencyError(401);
	const length = request.headers["content-length"];
	if ((length !== undefined && length !== "0") || request.headers["transfer-encoding"] !== undefined)
		throw new ObjectDependencyError(400);
	const token = header.slice(7);
	const controller = new AbortController();
	const disconnected = () => {
		if (!response.writableFinished) controller.abort(new ObjectDependencyError(503));
	};
	response.once("close", disconnected);
	const timer = setTimeout(() => controller.abort(new ObjectDependencyError(503)), 30_000);
	const signal = controller.signal;
	try {
		const member = memberFolderWriter(
			await options.authority.member(
				"qorpera_member_folder_writer",
				token,
				{ p_environment_id: environmentId },
				signal,
			),
		);
		const ids = { p_environment_id: environmentId, p_user_id: member.actor.userId };
		const answer = eventId
			? erase(
					await options.authority.publisher(
						"qorpera_memory_message_erase_request",
						{ ...ids, p_session_id: id, p_event_id: eventId },
						signal,
					),
					{ sessionId: id, eventId },
				)
			: erase(
					await options.authority.publisher(
						"qorpera_memory_message_erase_status",
						{ ...ids, p_erase_id: id },
						signal,
					),
					{ eraseId: id },
				);
		signal.throwIfAborted();
		response.writeHead(200, { "content-type": "application/json", "cache-control": "private, no-store" });
		response.end(JSON.stringify(answer));
	} finally {
		clearTimeout(timer);
		response.off("close", disconnected);
	}
}
