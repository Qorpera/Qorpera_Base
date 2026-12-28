import { randomBytes } from "node:crypto";
import type { JsonValue } from "@qorpera/contracts";
import {
	createGmailConnectorAdapters,
	createGoogleAccessTokenExchange,
	createGoogleDriveConnectorAdapters,
	GOOGLE_TOKEN_ORIGIN,
} from "@qorpera/runtime/cloud-connector-google";
import { clipText, connectorOutcome } from "@qorpera/runtime/cloud-connector-http";
import type { CloudSecretConnectorAdapter } from "@qorpera/runtime/cloud-secret-broker";
import { expect, it, vi } from "vitest";

const refreshToken = `1//${randomBytes(24).toString("base64url")}`;
const accessToken = `ya29.${randomBytes(24).toString("base64url")}`;
const client = {
	clientId: "client.apps.googleusercontent.com",
	clientSecret: `GOCSPX-${randomBytes(12).toString("hex")}`,
};

function input(args: JsonValue, destinationOrigin: string, overrides: Record<string, unknown> = {}) {
	return {
		arguments: args,
		credentials: { refresh_token: refreshToken },
		credentialName: "refresh_token",
		destinationOrigin,
		idempotencyKey: "op-1",
		signal: new AbortController().signal,
		...overrides,
	} as Parameters<CloudSecretConnectorAdapter["execute"]>[0];
}

/** A fake Google: the token endpoint exchanges the refresh token, every API
 * request must carry the access token it issued. */
function google(routes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>) {
	const tokenCalls: string[] = [];
	const fetchImplementation = vi.fn<typeof fetch>(async (target, init) => {
		const url = new URL(String(target));
		expect(init?.redirect).toBe("error");
		if (url.origin === GOOGLE_TOKEN_ORIGIN) {
			expect(url.pathname).toBe("/token");
			const body = new URLSearchParams(String(init?.body));
			expect(body.get("grant_type")).toBe("refresh_token");
			expect(body.get("client_id")).toBe(client.clientId);
			expect(body.get("client_secret")).toBe(client.clientSecret);
			tokenCalls.push(body.get("refresh_token") ?? "");
			return Response.json({ access_token: accessToken, expires_in: 3599, token_type: "Bearer" });
		}
		expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${accessToken}`);
		const route = routes[`${init?.method ?? "GET"} ${url.origin}${url.pathname}`];
		if (!route) return Response.json({ error: { code: 404, message: "Not found" } }, { status: 404 });
		return route(url, init);
	});
	return { fetchImplementation, tokenCalls };
}

function gmail(operationId: string, fetchImplementation: typeof fetch): CloudSecretConnectorAdapter {
	const found = createGmailConnectorAdapters({ fetch: fetchImplementation, client }).find(
		(item) => item.operationId === operationId,
	);
	if (!found) throw new Error(operationId);
	return found;
}

function drive(operationId: string, fetchImplementation: typeof fetch): CloudSecretConnectorAdapter {
	const found = createGoogleDriveConnectorAdapters({ fetch: fetchImplementation, client }).find(
		(item) => item.operationId === operationId,
	);
	if (!found) throw new Error(operationId);
	return found;
}

const GMAIL = "https://gmail.googleapis.com";
const DRIVE = "https://www.googleapis.com";

function message(id: string, subject: string, bodyText: string, html?: string) {
	return {
		id,
		threadId: `t-${id}`,
		snippet: bodyText.slice(0, 20),
		labelIds: ["INBOX"],
		payload: {
			mimeType: "multipart/alternative",
			headers: [
				{ name: "From", value: "Anna <anna@example.com>" },
				{ name: "To", value: "team@example.com" },
				{ name: "Subject", value: subject },
				{ name: "Date", value: "Mon, 22 Sep 2026 09:00:00 +0200" },
				{ name: "Message-ID", value: `<${id}@mail.example.com>` },
			],
			parts: [
				...(html ? [] : [{ mimeType: "text/plain", body: { data: Buffer.from(bodyText).toString("base64url") } }]),
				...(html ? [{ mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } }] : []),
				{ mimeType: "application/pdf", filename: "offer.pdf", body: { size: 12345, attachmentId: "att" } },
			],
		},
	};
}

it("exchanges the refresh token per call and searches then summarises messages", async () => {
	const { fetchImplementation, tokenCalls } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: (url) => {
			expect(url.searchParams.get("q")).toBe("from:anna");
			expect(url.searchParams.get("maxResults")).toBe("2");
			return Response.json({ messages: [{ id: "m1" }, { id: "m2" }], resultSizeEstimate: 2 });
		},
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: (url) => {
			expect(url.searchParams.get("format")).toBe("metadata");
			expect(url.searchParams.getAll("metadataHeaders")).toEqual([
				"From",
				"To",
				"Cc",
				"Subject",
				"Date",
				"List-Unsubscribe",
				"List-Unsubscribe-Post",
			]);
			return Response.json(message("m1", "Offer", "Hello"));
		},
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m2`]: () => Response.json(message("m2", "Re: Offer", "Hi")),
	});
	const result = await gmail("search_messages", fetchImplementation).execute(
		input({ query: "from:anna", limit: 2 }, GMAIL),
	);
	expect(result).toMatchObject({
		status: "completed",
		result: {
			messages: [
				{ message_id: "m1", thread_id: "t-m1", from: "Anna <anna@example.com>", subject: "Offer" },
				{ message_id: "m2", subject: "Re: Offer" },
			],
			more: false,
		},
	});
	expect(tokenCalls).toEqual([refreshToken]);
	expect(JSON.stringify(result)).not.toContain(refreshToken);
	expect(JSON.stringify(result)).not.toContain(accessToken);
});

it("reads a message preferring plain text, reducing HTML otherwise, and lists attachments", async () => {
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: () =>
			Response.json(
				message("m1", "Offer", "", "<html><body><p>Hello &amp; welcome</p><br><b>Team</b></body></html>"),
			),
	});
	await expect(
		gmail("read_message", fetchImplementation).execute(input({ message_id: "m1" }, GMAIL)),
	).resolves.toMatchObject({
		result: {
			subject: "Offer",
			body: "Hello & welcome\n\nTeam",
			attachments: [{ filename: "offer.pdf", mime_type: "application/pdf", size: 12345 }],
		},
	});
});

it("sends a reply inside the original thread as an RFC 822 message", async () => {
	let sent: Record<string, unknown> | undefined;
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: (url) => {
			expect(url.searchParams.get("format")).toBe("metadata");
			expect(url.searchParams.getAll("metadataHeaders")).toEqual(["Message-ID", "References"]);
			const original = message("m1", "Offer", "Hello");
			original.payload.headers = original.payload.headers.filter((item) =>
				url.searchParams.getAll("metadataHeaders").includes(item.name),
			);
			return Response.json(original);
		},
		[`POST ${GMAIL}/gmail/v1/users/me/messages/send`]: (_url, init) => {
			sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json({ id: "m9", threadId: "t-m1" });
		},
	});
	await expect(
		gmail("send_message", fetchImplementation).execute(
			input(
				{
					to: ["anna@example.com"],
					cc: ["bo@example.com"],
					subject: "Re: Offer ✓",
					body: "Tak!",
					reply_to_message_id: "m1",
				},
				GMAIL,
			),
		),
	).resolves.toMatchObject({ status: "completed", result: { message_id: "m9", thread_id: "t-m1", recipients: 2 } });
	expect(sent?.threadId).toBe("t-m1");
	const raw = Buffer.from(String(sent?.raw), "base64url").toString("utf8");
	expect(raw).toContain("To: anna@example.com\r\n");
	expect(raw).toContain("Cc: bo@example.com\r\n");
	expect(raw).toContain("In-Reply-To: <m1@mail.example.com>\r\n");
	expect(raw).toContain("Subject: =?UTF-8?B?");
	expect(Buffer.from(raw.split("\r\n\r\n")[1] ?? "", "base64").toString("utf8")).toBe("Tak!");
});

it("refuses header injection in recipients before any Gmail request", async () => {
	const { fetchImplementation } = google({});
	await expect(
		gmail("send_message", fetchImplementation).execute(
			input({ to: ["anna@example.com\r\nBcc: evil@example.com"], subject: "x", body: "y" }, GMAIL),
		),
	).resolves.toMatchObject({ status: "failed", reason: "invalid_request" });
	// Only the token exchange ran; the mailbox was never touched.
	expect(fetchImplementation.mock.calls.map(([target]) => new URL(String(target)).origin)).toEqual([
		GOOGLE_TOKEN_ORIGIN,
	]);
});

it("reports a revoked Google connection as authorization_required", async () => {
	const fetchImplementation = vi.fn<typeof fetch>(async () =>
		Response.json(
			{ error: "invalid_grant", error_description: "Token has been expired or revoked." },
			{ status: 400 },
		),
	);
	await expect(
		gmail("read_message", fetchImplementation).execute(input({ message_id: "m1" }, GMAIL)),
	).resolves.toMatchObject({
		status: "failed",
		reason: "authorization_required",
	});
});

it("creates and replaces unsent Gmail drafts with the authenticated sender and Unicode MIME", async () => {
	const requests: { method: string; message: { raw: string; threadId?: string } }[] = [];
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/profile`]: () => Response.json({ emailAddress: "sender@example.com" }),
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: (url) => {
			expect(url.searchParams.get("format")).toBe("metadata");
			expect(url.searchParams.getAll("metadataHeaders")).toEqual(["Message-ID", "References"]);
			const original = message("m1", "Offer", "Hello");
			original.payload.headers.push({ name: "References", value: "<earlier@mail.example.com>" });
			original.payload.headers = original.payload.headers.filter((item) =>
				url.searchParams.getAll("metadataHeaders").includes(item.name),
			);
			return Response.json(original);
		},
		[`POST ${GMAIL}/gmail/v1/users/me/drafts`]: (_url, init) => {
			requests.push({ method: "POST", ...JSON.parse(String(init?.body)) });
			return Response.json({ id: "r-draft1", message: { id: "m-draft1", threadId: "t-m1" } });
		},
		[`PUT ${GMAIL}/gmail/v1/users/me/drafts/r-draft1`]: (_url, init) => {
			requests.push({ method: "PUT", ...JSON.parse(String(init?.body)) });
			return Response.json({ id: "r-draft1", message: { id: "m-draft2", threadId: "t-m1" } });
		},
	});
	const args = {
		to: ["anna@example.com"],
		cc: ["bo@example.com"],
		subject: "Møde fredag æøå ".repeat(10),
		body: "Hej æøå!\n".repeat(30),
		reply_to_message_id: "m1",
	};
	await expect(gmail("get_profile", fetchImplementation).execute(input({}, GMAIL))).resolves.toMatchObject({
		result: { email_address: "sender@example.com" },
	});
	await expect(gmail("create_draft", fetchImplementation).execute(input(args, GMAIL))).resolves.toMatchObject({
		status: "completed",
		result: { draft_id: "r-draft1", message_id: "m-draft1" },
	});
	await expect(
		gmail("update_draft", fetchImplementation).execute(
			input({ ...args, draft_id: "r-draft1", body: "Edited" }, GMAIL),
		),
	).resolves.toMatchObject({ status: "completed", result: { draft_id: "r-draft1", message_id: "m-draft2" } });
	expect(requests.map((request) => request.method)).toEqual(["POST", "PUT"]);
	const raw = Buffer.from(requests[0]!.message.raw, "base64url").toString("utf8");
	expect(raw).toContain("From: sender@example.com\r\n");
	expect(raw).toContain("To: anna@example.com\r\nCc: bo@example.com\r\n");
	expect(raw).toContain("In-Reply-To: <m1@mail.example.com>\r\n");
	expect(raw).toContain("References: <earlier@mail.example.com> <m1@mail.example.com>\r\n");
	const subjectWords = raw.match(/=\?UTF-8\?B\?[^?]+\?=/g) ?? [];
	expect(subjectWords.length).toBeGreaterThan(1);
	expect(subjectWords.every((word) => word.length <= 75)).toBe(true);
	expect(subjectWords.map((word) => Buffer.from(word.slice(10, -2), "base64").toString("utf8")).join("")).toBe(
		args.subject,
	);
	expect(requests[0]!.message.threadId).toBe("t-m1");
	const encoded = raw.split("\r\n\r\n")[1]!;
	expect(encoded.split("\r\n").every((line) => line.length <= 76)).toBe(true);
	expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(args.body);
	expect(
		Buffer.from(
			Buffer.from(requests[1]!.message.raw, "base64url").toString("utf8").split("\r\n\r\n")[1]!,
			"base64",
		).toString("utf8"),
	).toBe("Edited");
	expect(fetchImplementation.mock.calls.some(([target]) => String(target).includes("/send"))).toBe(false);
});

it("sends the exact edited draft in one provider mutation and discards without sending", async () => {
	let sent: { id: string; message: { raw: string } } | undefined;
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/profile`]: () => Response.json({ emailAddress: "sender@example.com" }),
		[`POST ${GMAIL}/gmail/v1/users/me/drafts/send`]: (_url, init) => {
			sent = JSON.parse(String(init?.body));
			return Response.json({ id: "sent1", threadId: "t1" });
		},
		[`DELETE ${GMAIL}/gmail/v1/users/me/drafts/discard1`]: () => new Response(null, { status: 204 }),
	});
	await expect(
		gmail("send_draft", fetchImplementation).execute(
			input({ draft_id: "draft1", to: ["new@example.com"], subject: "Changed", body: "Only this version" }, GMAIL),
		),
	).resolves.toMatchObject({ status: "completed", result: { message_id: "sent1", thread_id: "t1", recipients: 1 } });
	expect(sent?.id).toBe("draft1");
	const raw = Buffer.from(sent!.message.raw, "base64url").toString("utf8");
	expect(raw).toContain("To: new@example.com\r\nSubject: Changed\r\n");
	expect(Buffer.from(raw.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Only this version");
	await expect(
		gmail("delete_draft", fetchImplementation).execute(input({ draft_id: "discard1" }, GMAIL)),
	).resolves.toMatchObject({ status: "completed", result: { draft_id: "discard1", deleted: true } });
	expect(
		fetchImplementation.mock.calls
			.filter(([target, init]) => new URL(String(target)).origin === GMAIL && init?.method !== "GET")
			.map(([, init]) => init?.method),
	).toEqual(["POST", "DELETE"]);
});

it("asks older Gmail connections to reconnect only for an actual missing scope", async () => {
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/profile`]: () => Response.json({ emailAddress: "sender@example.com" }),
		[`POST ${GMAIL}/gmail/v1/users/me/drafts`]: () =>
			Response.json({ error: { errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 }),
		[`DELETE ${GMAIL}/gmail/v1/users/me/drafts/forbidden`]: () =>
			Response.json({ error: { errors: [{ reason: "domainPolicy" }] } }, { status: 403 }),
	});
	await expect(
		gmail("create_draft", fetchImplementation).execute(
			input({ to: ["a@example.com"], subject: "x", body: "y" }, GMAIL),
		),
	).resolves.toMatchObject({
		status: "failed",
		reason: "authorization_required",
		detail: expect.stringContaining("Reconnect"),
	});
	await expect(
		gmail("delete_draft", fetchImplementation).execute(input({ draft_id: "forbidden" }, GMAIL)),
	).resolves.toMatchObject({ status: "failed", reason: "forbidden" });
});

it("refuses draft header injection and invalid ids without mutating Gmail", async () => {
	const { fetchImplementation } = google({});
	for (const args of [
		{ to: ["a@example.com\r\nBcc: evil@example.com"], subject: "x", body: "y" },
		{ to: ["a@example.com"], subject: "x\r\nBcc: evil@example.com", body: "y" },
	])
		await expect(gmail("create_draft", fetchImplementation).execute(input(args, GMAIL))).resolves.toMatchObject({
			status: "failed",
			reason: "invalid_request",
		});
	await expect(
		gmail("delete_draft", fetchImplementation).execute(input({ draft_id: "../send" }, GMAIL)),
	).resolves.toMatchObject({ status: "failed", reason: "invalid_request" });
	expect(
		fetchImplementation.mock.calls.every(([target]) => new URL(String(target)).origin === GOOGLE_TOKEN_ORIGIN),
	).toBe(true);
});

it("searches Drive with an escaped query and exports Google Docs as text", async () => {
	const { fetchImplementation } = google({
		[`GET ${DRIVE}/drive/v3/files`]: (url) => {
			expect(url.searchParams.get("q")).toBe(
				"trashed = false and name contains 'Q3 \\'plan\\'' and 'folder1' in parents",
			);
			expect(url.searchParams.get("supportsAllDrives")).toBe("true");
			return Response.json({
				files: [
					{
						id: "doc1",
						name: "Q3 plan",
						mimeType: "application/vnd.google-apps.document",
						modifiedTime: "2026-09-01T00:00:00Z",
						webViewLink: "https://docs.google.com/d/doc1",
					},
				],
			});
		},
		[`GET ${DRIVE}/drive/v3/files/doc1`]: () =>
			Response.json({
				id: "doc1",
				name: "Q3 plan",
				mimeType: "application/vnd.google-apps.document",
				modifiedTime: "2026-09-01T00:00:00Z",
			}),
		[`GET ${DRIVE}/drive/v3/files/doc1/export`]: (url) => {
			expect(url.searchParams.get("mimeType")).toBe("text/plain");
			return new Response("Plan text", { headers: { "content-type": "text/plain" } });
		},
	});
	await expect(
		drive("search_files", fetchImplementation).execute(input({ query: "Q3 'plan'", folder_id: "folder1" }, DRIVE)),
	).resolves.toMatchObject({
		status: "completed",
		result: { files: [{ file_id: "doc1", name: "Q3 plan", is_folder: false }], more: false },
	});
	await expect(
		drive("read_file", fetchImplementation).execute(input({ file_id: "doc1" }, DRIVE)),
	).resolves.toMatchObject({
		result: { file_id: "doc1", content: "Plan text", content_format: "text/plain" },
	});
});

it("keeps Drive files and Gmail bodies under the broker's result limit by bytes, not characters", async () => {
	// 20 000 characters of four-byte emoji and JSON-escaped control characters
	// would be ~100 KiB as JSON; the broker refuses anything over 32 KiB.
	const heavy = "😀\u0001".repeat(10_000);
	const { fetchImplementation } = google({
		[`GET ${DRIVE}/drive/v3/files/doc1`]: () =>
			Response.json({ id: "doc1", name: "Heavy", mimeType: "application/vnd.google-apps.document" }),
		[`GET ${DRIVE}/drive/v3/files/doc1/export`]: () =>
			new Response(heavy, { headers: { "content-type": "text/plain" } }),
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: () => Response.json(message("m1", "Heavy", heavy)),
		[`GET ${GMAIL}/gmail/v1/users/me/threads/t1`]: () =>
			Response.json({
				id: "t1",
				messages: Array.from({ length: 10 }, (_, index) => message(`m${index}`, "Heavy", heavy)),
			}),
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: () =>
			Response.json({ messages: Array.from({ length: 25 }, (_, index) => ({ id: `s${index}` })) }),
		...Object.fromEntries(
			Array.from({ length: 25 }, (_, index) => [
				`GET ${GMAIL}/gmail/v1/users/me/messages/s${index}`,
				() => Response.json(message(`s${index}`, "😀".repeat(2000), "x")),
			]),
		),
	});
	const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
	const file = await drive("read_file", fetchImplementation).execute(
		input({ file_id: "doc1", max_chars: 20_000 }, DRIVE),
	);
	expect(file).toMatchObject({ status: "completed", result: { content_truncated: true } });
	expect(bytes(file)).toBeLessThanOrEqual(30 * 1024);
	const mail = await gmail("read_message", fetchImplementation).execute(input({ message_id: "m1" }, GMAIL));
	expect(mail).toMatchObject({ status: "completed", result: { body_truncated: true } });
	expect(bytes(mail)).toBeLessThanOrEqual(30 * 1024);
	const thread = await gmail("read_thread", fetchImplementation).execute(input({ thread_id: "t1" }, GMAIL));
	expect(thread).toMatchObject({ status: "completed" });
	expect(bytes(thread)).toBeLessThanOrEqual(30 * 1024);
	// 25 summaries with 8 KiB subjects cannot all fit: the list keeps what fits and says so.
	const search = await gmail("search_messages", fetchImplementation).execute(input({ query: "x", limit: 25 }, GMAIL));
	expect(search).toMatchObject({ status: "completed", result: { more: true } });
	expect((search as { result: { messages_omitted: number } }).result.messages_omitted).toBeGreaterThan(0);
	expect(bytes(search)).toBeLessThanOrEqual(30 * 1024);
});

it("creates a Google Doc from text through a multipart upload and updates content in place", async () => {
	const { fetchImplementation } = google({
		[`POST ${DRIVE}/upload/drive/v3/files`]: (url, init) => {
			expect(url.searchParams.get("uploadType")).toBe("multipart");
			const body = String(init?.body);
			expect((init?.headers as Record<string, string>)["content-type"]).toMatch(
				/^multipart\/related; boundary=qorpera-/,
			);
			expect(body).toContain('"mimeType":"application/vnd.google-apps.document"');
			expect(body).toContain('"parents":["folder1"]');
			expect(body).toContain("Content-Type: text/plain; charset=UTF-8\r\n\r\nHello doc");
			return Response.json({
				id: "new1",
				name: "Notes",
				mimeType: "application/vnd.google-apps.document",
				webViewLink: "https://docs.google.com/d/new1",
			});
		},
		[`PATCH ${DRIVE}/upload/drive/v3/files/new1`]: (url, init) => {
			expect(url.searchParams.get("uploadType")).toBe("media");
			expect(String(init?.body)).toBe("Updated");
			return Response.json({
				id: "new1",
				name: "Notes",
				mimeType: "application/vnd.google-apps.document",
				modifiedTime: "2026-09-22T00:00:00Z",
			});
		},
	});
	await expect(
		drive("create_file", fetchImplementation).execute(
			input(
				{
					name: "Notes",
					content: "Hello doc",
					mime_type: "application/vnd.google-apps.document",
					folder_id: "folder1",
				},
				DRIVE,
			),
		),
	).resolves.toMatchObject({
		status: "completed",
		result: { file_id: "new1", url: "https://docs.google.com/d/new1" },
	});
	await expect(
		drive("update_file", fetchImplementation).execute(input({ file_id: "new1", content: "Updated" }, DRIVE)),
	).resolves.toMatchObject({
		status: "completed",
		result: { file_id: "new1", modified_at: "2026-09-22T00:00:00Z" },
	});
});

it("keeps the Drive upload boundary within 70 characters, stable per key and out of every part", async () => {
	const uploads: { boundary: string; body: string }[] = [];
	const { fetchImplementation } = google({
		[`POST ${DRIVE}/upload/drive/v3/files`]: (_url, init) => {
			const contentType = (init?.headers as Record<string, string>)["content-type"];
			uploads.push({
				boundary: /^multipart\/related; boundary=(.+)$/.exec(contentType)?.[1] ?? "",
				body: String(init?.body),
			});
			return Response.json({ id: "new1", name: "Notes", mimeType: "text/plain" });
		},
	});
	// The longest key the adapter accepts.
	const longestKey = `${"f0".repeat(62)}._:-`;
	const create = async (content: string, { name = "Notes", idempotencyKey = longestKey } = {}) => {
		await expect(
			drive("create_file", fetchImplementation).execute(input({ name, content }, DRIVE, { idempotencyKey })),
		).resolves.toMatchObject({ status: "completed" });
		return uploads.at(-1) as { boundary: string; body: string };
	};
	const expectDelimitersOnly = (
		{ boundary, body }: { boundary: string; body: string },
		content: string,
		name = "Notes",
	) => {
		expect(boundary.length).toBeLessThanOrEqual(70);
		expect(boundary).toMatch(/^[0-9A-Za-z'()+_,./:=?-]+$/);
		expect(body.split(boundary)).toHaveLength(4);
		const metadata = JSON.stringify({ name, mimeType: "text/plain" });
		expect(body).toBe(
			`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
				`--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--\r\n`,
		);
	};

	const first = await create("Hello");
	expect(longestKey).toHaveLength(128);
	expectDelimitersOnly(first, "Hello");
	expect((await create("Hello")).boundary).toBe(first.boundary);
	expect((await create("Hello", { idempotencyKey: "b".repeat(64) })).boundary).not.toBe(first.boundary);

	// Content that carries the key's boundary, even as a delimiter line, gets another one.
	const hostile = `a\r\n--${first.boundary}\r\nContent-Type: text/plain\r\n\r\nb\r\n--${first.boundary}--`;
	const moved = await create(hostile);
	expect(moved.boundary).not.toBe(first.boundary);
	expectDelimitersOnly(moved, hostile);
	// So does a file name that carries it (the metadata part).
	const renamed = await create("Hello", { name: `Notes ${first.boundary}` });
	expect(renamed.boundary).toBe(moved.boundary);
	expectDelimitersOnly(renamed, "Hello", `Notes ${first.boundary}`);
	// Every derivation is checked against every part: with the first in the content
	// and the second in the name, the third is used.
	const crossed = `a ${first.boundary} b`;
	const third = await create(crossed, { name: `Notes ${moved.boundary}` });
	expect([first.boundary, moved.boundary]).not.toContain(third.boundary);
	expectDelimitersOnly(third, crossed, `Notes ${moved.boundary}`);
});

it("pins Gmail and Drive to their own origins", async () => {
	const fetchImplementation = vi.fn<typeof fetch>();
	await expect(gmail("read_message", fetchImplementation).execute(input({ message_id: "m1" }, DRIVE))).rejects.toThrow(
		"authority",
	);
	await expect(drive("read_file", fetchImplementation).execute(input({ file_id: "f" }, GMAIL))).rejects.toThrow(
		"authority",
	);
	expect(fetchImplementation).not.toHaveBeenCalled();
});

it("clips by JSON bytes at a code point boundary and turns an oversized result into a closed failure", async () => {
	const clipped = clipText("😀😀😀", 10, 9);
	// Two emoji (8 bytes) would leave no room for the 3-byte ellipsis: one emoji fits.
	expect(clipped).toEqual({ text: "😀…", truncated: true });
	expect(clipText("\n\n", 10, 4)).toEqual({ text: "\n\n", truncated: false });
	await expect(connectorOutcome(async () => ({ text: "x".repeat(40 * 1024) }))).resolves.toEqual({
		schema: "qorpera.connector-result/v1",
		status: "failed",
		reason: "result_too_large",
		detail: "The result is too large to return. Ask for fewer items or a smaller part.",
	});
});

it("clips control characters, escapes, lone surrogates, and multi-byte UTF-8 identically to the reference algorithm", () => {
	const referenceClip = (value: string, maximumCharacters: number, maximumBytes: number) => {
		const jsonTextBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
		const characters = [...value];
		if (characters.length <= maximumCharacters && jsonTextBytes(value) <= maximumBytes) {
			return { text: value, truncated: false };
		}
		const budget = maximumBytes - jsonTextBytes("…");
		let text = "";
		for (const character of characters.slice(0, maximumCharacters)) {
			const next = text + character;
			if (jsonTextBytes(next) > budget) break;
			text = next;
		}
		return { text: `${text}…`, truncated: true };
	};
	const samples = [
		"",
		"plain ascii",
		'quote"slash\\back\bform\fnew\nret\rtab\t',
		"\x00\x01\x07\x0b\x0e\x1f",
		"\x7f\u2028\u2029",
		"café naïve æøå",
		"中文日本語한국어",
		"😀🚀🧪🎉",
		`prefix\ud800middle\udfffend`,
		`mix"\\\n\x00é中😀\ud83d`,
	];
	for (const sample of samples) {
		for (const maxChars of [0, 1, 2, 5, 10, 50]) {
			for (const maxBytes of [Number.POSITIVE_INFINITY, 0, 1, 2, 3, 4, 6, 8, 12, 20, 64]) {
				expect(clipText(sample, maxChars, maxBytes)).toEqual(referenceClip(sample, maxChars, maxBytes));
			}
		}
	}
});

it("fetches Gmail search_messages metadata with bounded concurrency in order, preserves earliest error by index, and aborts higher-index siblings", async () => {
	let inFlight = 0;
	let peak = 0;
	const ids = Array.from({ length: 8 }, (_, index) => `m${index + 1}`);
	const routes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>> = {
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: () =>
			Response.json({ messages: ids.map((id) => ({ id })), resultSizeEstimate: ids.length }),
	};
	for (const id of ids) {
		routes[`GET ${GMAIL}/gmail/v1/users/me/messages/${id}`] = async () => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 15));
			inFlight -= 1;
			return Response.json(message(id, `Subject ${id}`, `Body ${id}`));
		};
	}
	const { fetchImplementation } = google(routes);
	const outcome = (await gmail("search_messages", fetchImplementation).execute(
		input({ query: "test", limit: 8 }, GMAIL),
	)) as { status: string; result: { messages: Array<{ message_id: string }> } };
	expect(outcome.status).toBe("completed");
	expect(outcome.result.messages.map((item) => item.message_id)).toEqual(ids);
	expect(peak).toBeGreaterThan(1);
	expect(peak).toBeLessThanOrEqual(5);

	const siblingAborted: string[] = [];
	const failRoutes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>> = {
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: () =>
			Response.json({
				messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }, { id: "m4" }],
				resultSizeEstimate: 4,
			}),
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m1`]: async () => {
			await new Promise((resolve) => setTimeout(resolve, 25));
			return Response.json({ error: { message: "unauthorized" } }, { status: 401 });
		},
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m2`]: (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					siblingAborted.push("m2");
					reject(init.signal?.reason ?? new Error("aborted"));
				});
			}),
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m3`]: () =>
			Response.json({ error: { message: "gone" } }, { status: 404 }),
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m4`]: (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					siblingAborted.push("m4");
					reject(init.signal?.reason ?? new Error("aborted"));
				});
			}),
	};
	const failing = google(failRoutes);
	const failed = await gmail("search_messages", failing.fetchImplementation).execute(
		input({ query: "test", limit: 4 }, GMAIL),
	);
	expect(failed).toMatchObject({ status: "failed", reason: "authorization_required" });
	expect(siblingAborted).toContain("m4");
	expect(siblingAborted).toContain("m2");
});

it("lists Gmail messages with pagination, label filters, star flag, and parsed unsubscribe headers", async () => {
	const promo = {
		...message("m9", "Newsletter", "Unsubscribe here"),
		labelIds: ["INBOX", "STARRED"],
		payload: {
			...message("m9", "Newsletter", "Unsubscribe here").payload,
			headers: [
				...message("m9", "Newsletter", "Unsubscribe here").payload.headers,
				{
					name: "List-Unsubscribe",
					value: "<https://news.example.com/one-click>, <mailto:leave@news.example.com?subject=Bye>",
				},
				{ name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
			],
		},
	};
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: (url) => {
			expect(url.searchParams.getAll("labelIds")).toEqual(["INBOX"]);
			expect(url.searchParams.get("pageToken")).toBe("tok-1");
			expect(url.searchParams.get("includeSpamTrash")).toBe("true");
			return Response.json({ messages: [{ id: "m9" }], nextPageToken: "tok-2", resultSizeEstimate: 42 });
		},
		[`GET ${GMAIL}/gmail/v1/users/me/messages/m9`]: () => Response.json(promo),
	});
	const result = await gmail("list_messages", fetchImplementation).execute(
		input({ label_ids: ["INBOX"], page_token: "tok-1", include_spam_trash: true, limit: 10 }, GMAIL),
	);
	expect(result).toMatchObject({
		status: "completed",
		result: {
			next_page_token: "tok-2",
			more: true,
			messages: [
				{
					message_id: "m9",
					is_starred: true,
					unsubscribe: {
						one_click_url: "https://news.example.com/one-click",
						mailto: { to: "leave@news.example.com", subject: "Bye" },
						web_urls: ["https://news.example.com/one-click"],
					},
				},
			],
		},
	});
});

it("updates Gmail messages via trash/untrash and batchModify", async () => {
	const trashed: string[] = [];
	const batchCalls: unknown[] = [];
	const { fetchImplementation } = google({
		[`POST ${GMAIL}/gmail/v1/users/me/messages/m1/trash`]: () => {
			trashed.push("m1");
			return Response.json({ id: "m1", labelIds: ["TRASH"] });
		},
		[`POST ${GMAIL}/gmail/v1/users/me/messages/m2/trash`]: () => {
			trashed.push("m2");
			return Response.json({ id: "m2", labelIds: ["TRASH"] });
		},
		[`POST ${GMAIL}/gmail/v1/users/me/messages/batchModify`]: (_url, init) => {
			batchCalls.push(JSON.parse(String(init?.body)));
			return new Response(null, { status: 204 });
		},
	});
	const trashOutcome = await gmail("update_messages", fetchImplementation).execute(
		input({ message_ids: ["m1", "m2", "m1"], action: "trash" }, GMAIL),
	);
	expect(trashOutcome).toEqual({
		schema: "qorpera.connector-result/v1",
		status: "completed",
		result: { action: "trash", updated_count: 2, message_ids: ["m1", "m2"] },
	});
	expect(trashed.sort()).toEqual(["m1", "m2"]);

	const starOutcome = await gmail("update_messages", fetchImplementation).execute(
		input({ message_ids: ["m1"], action: "star" }, GMAIL),
	);
	expect(starOutcome).toMatchObject({ status: "completed", result: { action: "star", updated_count: 1 } });
	expect(batchCalls).toEqual([{ ids: ["m1"], addLabelIds: ["STARRED"] }]);
});

it("blocks and unblocks Gmail senders via Trash filters and trashes existing mail", async () => {
	const createdFilters: unknown[] = [];
	const deletedFilters: string[] = [];
	const trashed: string[] = [];
	let existingFilters: unknown[] = [];
	const { fetchImplementation } = google({
		[`GET ${GMAIL}/gmail/v1/users/me/settings/filters`]: () => Response.json({ filter: existingFilters }),
		[`POST ${GMAIL}/gmail/v1/users/me/settings/filters`]: (_url, init) => {
			const payload = JSON.parse(String(init?.body));
			createdFilters.push(payload);
			const created = { id: "flt1", ...payload };
			existingFilters = [created];
			return Response.json(created);
		},
		[`DELETE ${GMAIL}/gmail/v1/users/me/settings/filters/flt1`]: () => {
			deletedFilters.push("flt1");
			existingFilters = [];
			return new Response(null, { status: 204 });
		},
		[`GET ${GMAIL}/gmail/v1/users/me/messages`]: (url) => {
			expect(url.searchParams.get("q")).toBe("from:@spam.example.org -in:trash");
			return Response.json({ messages: [{ id: "m5" }] });
		},
		[`POST ${GMAIL}/gmail/v1/users/me/messages/m5/trash`]: () => {
			trashed.push("m5");
			return Response.json({ id: "m5" });
		},
	});
	const blocked = await gmail("block_sender", fetchImplementation).execute(
		input({ sender: "spam.example.org" }, GMAIL),
	);
	expect(blocked).toEqual({
		schema: "qorpera.connector-result/v1",
		status: "completed",
		result: {
			sender: "@spam.example.org",
			blocked: true,
			filter_id: "flt1",
			filter_created: true,
			trashed_count: 1,
			more_existing: false,
		},
	});
	expect(createdFilters).toEqual([
		{ criteria: { from: "@spam.example.org" }, action: { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] } },
	]);
	expect(trashed).toEqual(["m5"]);

	const unblocked = await gmail("block_sender", fetchImplementation).execute(
		input({ sender: "@spam.example.org", unblock: true }, GMAIL),
	);
	expect(unblocked).toEqual({
		schema: "qorpera.connector-result/v1",
		status: "completed",
		result: {
			sender: "@spam.example.org",
			blocked: false,
			filter_id: null,
			filters_removed: 1,
			trashed_count: 0,
			more_existing: false,
		},
	});
	expect(deletedFilters).toEqual(["flt1"]);
});

it("caches and deduplicates Google OAuth token exchanges and isolates sibling callers on abort", async () => {
	let tokenFetches = 0;
	let releaseFetch!: () => void;
	const gate = new Promise<void>((resolve) => {
		releaseFetch = resolve;
	});
	const fetchImpl: typeof fetch = async () => {
		tokenFetches += 1;
		await gate;
		return Response.json({ access_token: `${accessToken}-${tokenFetches}`, expires_in: 3599, token_type: "Bearer" });
	};
	const exchange = createGoogleAccessTokenExchange(client);
	const ac1 = new AbortController();
	const ac2 = new AbortController();
	const p1 = exchange(refreshToken, fetchImpl, ac1.signal);
	const p2 = exchange(refreshToken, fetchImpl, ac2.signal);
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(tokenFetches).toBe(1);

	ac1.abort(new Error("caller-1 aborted"));
	await expect(p1).rejects.toThrow("caller-1 aborted");

	releaseFetch();
	const token2 = await p2;
	expect(token2).toBe(`${accessToken}-1`);
	expect(await exchange(refreshToken, fetchImpl, new AbortController().signal)).toBe(`${accessToken}-1`);
	expect(tokenFetches).toBe(1);

	exchange.evict(refreshToken, fetchImpl);
	expect(await exchange(refreshToken, fetchImpl, new AbortController().signal)).toBe(`${accessToken}-2`);
	expect(tokenFetches).toBe(2);

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const failFetch: typeof fetch = async () => Response.json({ error: "invalid_grant" }, { status: 401 });
		await expect(exchange(refreshToken, failFetch, new AbortController().signal)).rejects.toMatchObject({
			reason: "authorization_required",
		});

		let slowCalls = 0;
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const abortRaceFetch: typeof fetch = async (_url, init) => {
			slowCalls += 1;
			const callNum = slowCalls;
			if (callNum === 1) {
				await slowGate;
				if (init?.signal?.aborted) throw new Error("aborted");
			}
			return Response.json({
				access_token: `${accessToken}-live-${callNum}`,
				expires_in: 3599,
				token_type: "Bearer",
			});
		};
		const soleAbort = new AbortController();
		const doomed = exchange(refreshToken, abortRaceFetch, soleAbort.signal);
		await new Promise((resolve) => setTimeout(resolve, 10));
		soleAbort.abort(new Error("sole caller aborted"));
		await expect(doomed).rejects.toThrow("sole caller aborted");

		const freshToken = await exchange(refreshToken, abortRaceFetch, new AbortController().signal);
		expect(freshToken).toBe(`${accessToken}-live-2`);
		releaseSlow();

		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("bounds the Google OAuth access token cache at 1024 entries and evicts oldest tokens", async () => {
	let calls = 0;
	const fetchImpl: typeof fetch = async () => {
		calls += 1;
		return Response.json({
			access_token: `${accessToken}-cap-${calls}`,
			expires_in: 3599,
			token_type: "Bearer",
		});
	};
	const exchange = createGoogleAccessTokenExchange(client);
	const tok = (i: number) => `1//refresh-token-cap-${String(i).padStart(8, "0")}`;
	const ac = new AbortController();
	for (let i = 0; i < 1025; i++) {
		await exchange(tok(i), fetchImpl, ac.signal);
	}
	expect(calls).toBe(1025);
	await exchange(tok(1024), fetchImpl, ac.signal);
	expect(calls).toBe(1025);
	await exchange(tok(0), fetchImpl, ac.signal);
	expect(calls).toBe(1026);
});
