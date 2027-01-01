import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CloudSecretBroker,
	type CloudSecretBrokerAuthority,
	CODING_ENVIRONMENT_MASK_MAXIMUM,
	CODING_ENVIRONMENT_VALUE_MINIMUM_BYTES,
	type CodingEnvironmentRequest,
} from "../src/cloud-secret-broker.ts";
import { CloudSecretKeyring } from "../src/cloud-secret-crypto.ts";

// 5j-3: the coding executor asks the company's secret broker for the environment
// of one session it holds, the member's and the company's environment secrets
// (5j-1). Real envelope sealing and opening; the kernel is a fake authority.

const keyrings: CloudSecretKeyring[] = [];
afterEach(() => {
	for (const keyring of keyrings.splice(0)) keyring.close();
});

const REFUSAL = "Coding environment is unavailable";
const KEY = "company-kek-1";
const repository = { host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" };
// Values the tests seal. None is a real secret, and none may ever ride on an error.
const API_KEY = "env-value-api-key-CANARY";
const DATABASE_URL = "postgres://env-value-database-CANARY";
const OLD_API_KEY = "env-value-old-api-key-CANARY";
const OLDER_API_KEY = "env-value-older-api-key-CANARY";

interface Entry {
	readonly name: string;
	readonly fields: Readonly<Record<string, string>>;
	readonly ownerKind?: "company" | "member";
}

type Answer = Record<string, unknown> & {
	readonly secrets: readonly Record<string, unknown>[];
	readonly maskSecrets?: readonly Record<string, unknown>[];
};

const signal = () => new AbortController().signal;
const sources = ["20260928549440_coding_environment_secrets.sql", "20261001526000_thread_secrets.sql"].map((name) =>
	readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), "utf8"),
);

/** The custody methods these tests never reach. */
function unusedAuthority(): CloudSecretBrokerAuthority {
	const unused = () =>
		vi.fn(async (): Promise<never> => {
			throw new Error("unused");
		});
	return {
		describeCapture: unused(),
		completeCapture: unused(),
		authorizeOperation: unused(),
		authorizeRepositoryCredential: unused(),
	};
}

/** A broker whose fake kernel authorizes the sealed entries for the asking session, in the
 * entries' order, and the `masked` older versions when given (a database before 20260930514000
 * answers none); `edit` changes the kernel's answer before the broker reads it. */
function fixture(
	entries: readonly Entry[],
	edit: (answer: Answer) => unknown = (answer) => answer,
	masked?: readonly Entry[],
) {
	const companyId = randomUUID();
	const environmentId = randomUUID();
	const keyring = new CloudSecretKeyring({ [KEY]: randomBytes(32) });
	keyrings.push(keyring);
	const seal = (entry: Entry, version: number) => {
		const identity = { companyId, environmentId, secretId: randomUUID(), version, keyId: KEY };
		const envelope = Buffer.from(keyring.seal(entry.fields, identity));
		return {
			name: entry.name,
			secretId: identity.secretId,
			secretVersion: identity.version,
			keyId: KEY,
			ownerKind: entry.ownerKind ?? "company",
			// PostgreSQL's encode(...,'base64') wraps lines; the broker accepts that.
			encryptedEnvelopeBase64: envelope.toString("base64").replace(/(.{76})/g, "$1\n"),
			envelopeSha256: createHash("sha256").update(envelope).digest("hex"),
		};
	};
	const secrets = entries.map((entry, index) => seal(entry, index + 1));
	const maskSecrets = masked?.map((entry, index) => seal(entry, entries.length + index + 1));
	const authorizeCodingEnvironment = vi.fn(async (request: CodingEnvironmentRequest) =>
		edit({
			schema: "qorpera.coding-environment-authorization/v1",
			companyId,
			environmentId,
			workerId: request.workerId,
			repository,
			secrets,
			...(maskSecrets ? { maskSecrets } : {}),
		}),
	);
	const broker = new CloudSecretBroker({
		authority: { ...unusedAuthority(), authorizeCodingEnvironment },
		keyring,
		adapters: [],
	});
	const request: CodingEnvironmentRequest = {
		workerId: randomUUID(),
		leaseToken: randomUUID(),
		executorOwner: "coding-node-02",
	};
	return { broker, keyring, authorizeCodingEnvironment, request };
}

/** The broker's one opaque refusal: the exact message, with no cause, so a sealed value never rides on it. */
async function expectRefusal(promise: Promise<unknown>): Promise<void> {
	const error = await promise.catch((failure: unknown) => failure);
	expect(error).toBeInstanceOf(Error);
	expect((error as Error).message).toBe(REFUSAL);
	expect((error as Error).cause).toBeUndefined();
	for (const value of [API_KEY, DATABASE_URL, OLD_API_KEY, OLDER_API_KEY])
		expect(`${(error as Error).stack}`).not.toContain(value);
}

describe("a coding session's environment through the company's secret broker", () => {
	it("opens each secret to its variable, in the kernel's order, for the session the executor holds", async () => {
		const f = fixture([
			{ name: "API_KEY", ownerKind: "member", fields: { value: API_KEY } },
			{ name: "DATABASE_URL", ownerKind: "company", fields: { value: DATABASE_URL } },
		]);
		const answer = await f.broker.codingEnvironment(
			{ ...f.request, workerId: f.request.workerId.toUpperCase(), leaseToken: f.request.leaseToken.toUpperCase() },
			signal(),
		);
		expect(answer).toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: { API_KEY, DATABASE_URL },
			mask: [],
		});
		expect("environment" in answer && Object.keys(answer.environment)).toEqual(["API_KEY", "DATABASE_URL"]);
		// The kernel is asked for exactly the request's worker, lease and executor, lower-cased.
		expect(f.authorizeCodingEnvironment).toHaveBeenCalledExactlyOnceWith(f.request, expect.any(AbortSignal));
	});

	it("says so when the kernel refuses that repository, and is silent about every other failure", async () => {
		const says = (message: string, code: string) => () => {
			throw Object.assign(new Error(message), { code });
		};
		const taken = "coding repository is unavailable to this session";
		const ask = (edit: () => unknown, named = true) => {
			const f = fixture([], edit);
			return f.broker.codingEnvironment(
				{ ...f.request, ...(named ? { repository: "surfaces/shop" } : {}) },
				signal(),
			);
		};
		const refused = { schema: "qorpera.coding-environment-refused/v1", repository: "surfaces/shop" };
		const session = { ...refused, repository: null, why: "session" };
		await expect(ask(says(taken, "42501"))).resolves.toEqual({ ...refused, why: "taken_off" });
		await expect(ask(says("coding repository grant is unavailable", "42501"))).resolves.toEqual({
			...refused,
			why: "not_granted",
		});
		for (const words of [
			"coding session is unavailable to this broker",
			"coding session lease is unavailable",
			"coding session member is unavailable",
			"coding executor is unavailable",
			"cloud secret broker authority is unavailable",
		]) {
			await expect(ask(says(words, "42501"))).resolves.toEqual({ ...refused, why: "session" });
			await expect(ask(says(words, "42501"), false)).resolves.toEqual(session);
			await expectRefusal(ask(says(words, "08006")));
			const kernel = sources.filter((text) => text.includes(`raise exception '${words}' using errcode = '42501'`));
			expect(kernel).not.toEqual([]);
		}
		await expect(ask(says("coding repository grant is unavailable", "42501"), false)).resolves.toEqual(session);
		await expectRefusal(ask(says("coding repository grant is unavailable", "57014"), false));
		await expectRefusal(ask(says(taken, "57014")));
		await expectRefusal(ask(says("permission denied for function qorpera_authorize_coding_environment", "42501")));
		await expectRefusal(ask(says("the database is away", "08006")));
	});

	it("asks for one repository of a thread, and takes only the answer for that one", async () => {
		const served = (owner: string, name: string) => (answer: Answer) => ({
			...answer,
			repository: { host: "qorpera", owner, name, baseBranch: "main" },
		});
		const entries: Entry[] = [{ name: "API_KEY", fields: { value: API_KEY } }];
		const f = fixture(entries, served("surfaces", "shop"));
		const request = { ...f.request, repository: "surfaces/shop" };
		const authorized = (await f.authorizeCodingEnvironment(f.request)) as { secrets: { secretId: string }[] };
		f.authorizeCodingEnvironment.mockClear();
		await expect(f.broker.codingEnvironment(request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: { API_KEY },
			mask: [],
			secretIds: { API_KEY: authorized.secrets[0]?.secretId },
		});
		expect(f.authorizeCodingEnvironment).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal));
		const other = fixture(entries, served("surfaces", "portal"));
		await expectRefusal(other.broker.codingEnvironment({ ...other.request, repository: "surfaces/shop" }, signal()));
		const none = fixture(entries, (answer) => ({ ...answer, repository: null }));
		await expectRefusal(none.broker.codingEnvironment({ ...none.request, repository: "surfaces/shop" }, signal()));
		for (const repository of [
			"",
			"shop",
			"Surfaces/shop",
			"surfaces/shop/",
			"surfaces/shop ",
			"../shop",
			"surfaces/%",
		]) {
			const g = fixture(entries, served("surfaces", "shop"));
			await expectRefusal(g.broker.codingEnvironment({ ...g.request, repository }, signal()));
			expect(g.authorizeCodingEnvironment).not.toHaveBeenCalled();
		}
	});

	it("names a secret that is not released by its id, and takes no answer that says both of one name", async () => {
		const secretId = randomUUID();
		const served = (notReleased: unknown) => (answer: Answer) => ({
			...answer,
			repository: { host: "qorpera", owner: "surfaces", name: "shop", baseBranch: "main" },
			notReleased,
		});
		const ask = (notReleased: unknown, named = true) => {
			const f = fixture([{ name: "API_KEY", fields: { value: API_KEY } }], served(notReleased));
			return f.broker.codingEnvironment(
				{ ...f.request, ...(named ? { repository: "surfaces/shop" } : {}) },
				signal(),
			);
		};
		const waits = { name: "DATABASE_URL", secretId };
		await expect(ask([waits])).resolves.toMatchObject({
			environment: { API_KEY },
			notReleased: { DATABASE_URL: secretId },
		});
		expect(await ask([])).not.toHaveProperty("notReleased");
		expect(await ask([waits], false)).not.toHaveProperty("notReleased");
		for (const wrong of [
			{ DATABASE_URL: secretId },
			[waits, waits],
			[{ ...waits, name: "API_KEY" }],
			[{ ...waits, name: "database_url" }],
			[{ ...waits, secretId: "the shop's" }],
			[{ ...waits, value: DATABASE_URL }],
			[{ name: "DATABASE_URL" }],
			null,
		])
			await expectRefusal(ask(wrong));
	});

	it("gives an empty environment to a session with no environment secrets", async () => {
		const f = fixture([]);
		await expect(f.broker.codingEnvironment(f.request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: {},
			mask: [],
		});
	});

	it("opens the older versions into the mask, each once, in order, none the environment holds", async () => {
		const f = fixture(
			[
				{ name: "API_KEY", fields: { value: API_KEY } },
				{ name: "DATABASE_URL", fields: { value: DATABASE_URL } },
			],
			undefined,
			[
				{ name: "API_KEY", fields: { value: OLD_API_KEY } },
				// A value used twice, and one a current secret holds too (another secret's older version).
				{ name: "API_KEY", fields: { value: OLD_API_KEY } },
				{ name: "TOKEN", fields: { value: DATABASE_URL } },
				{ name: "API_KEY", ownerKind: "member", fields: { value: OLDER_API_KEY } },
			],
		);
		await expect(f.broker.codingEnvironment(f.request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: { API_KEY, DATABASE_URL },
			mask: [OLD_API_KEY, OLDER_API_KEY],
		});
		// An empty list, as an unattached session gets, masks nothing more.
		const none = fixture([{ name: "API_KEY", fields: { value: API_KEY } }], undefined, []);
		await expect(none.broker.codingEnvironment(none.request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: { API_KEY },
			mask: [],
		});
		const surfaceSession = fixture(
			[{ name: "API_KEY", ownerKind: "member", fields: { value: API_KEY } }],
			(answer) => ({ ...answer, repository: null }),
			[],
		);
		await expect(surfaceSession.broker.codingEnvironment(surfaceSession.request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: { API_KEY },
			mask: [],
		});
	});

	it("takes at most 64 older versions", async () => {
		expect(CODING_ENVIRONMENT_MASK_MAXIMUM).toBe(64);
		const repeat = (count: number) => (answer: Answer) => ({
			...answer,
			maskSecrets: Array.from({ length: count }, () => answer.maskSecrets?.[0]),
		});
		const masked = [{ name: "API_KEY", fields: { value: OLD_API_KEY } }];
		const most = fixture([], repeat(64), masked);
		await expect(most.broker.codingEnvironment(most.request, signal())).resolves.toEqual({
			schema: "qorpera.coding-environment/v1",
			environment: {},
			mask: [OLD_API_KEY],
		});
		const more = fixture([], repeat(65), masked);
		await expectRefusal(more.broker.codingEnvironment(more.request, signal()));
	});

	it("refuses the whole answer when one older version is bad, and never names a value", async () => {
		const each = (answer: Answer, change: Record<string, unknown>) => ({
			...answer,
			maskSecrets: answer.maskSecrets?.map((secret) => ({ ...secret, ...change })),
		});
		const edits: ((answer: Answer) => unknown)[] = [
			(answer) => ({ ...answer, maskSecrets: {} }),
			(answer) => ({ ...answer, maskSecrets: null }),
			(answer) => each(answer, { envelopeSha256: "0".repeat(64) }),
			(answer) => each(answer, { extra: true }),
			(answer) => each(answer, { name: "api_key" }),
			(answer) => each(answer, { keyId: "../key" }),
			// A key this broker does not hold.
			(answer) => each(answer, { keyId: "company-kek-0" }),
			(answer) => each(answer, { secretVersion: 0 }),
		];
		for (const edit of edits) {
			const f = fixture([{ name: "API_KEY", fields: { value: API_KEY } }], edit, [
				{ name: "API_KEY", fields: { value: OLD_API_KEY } },
			]);
			await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
		}
		// An older value that could never have been handed out.
		const older: Record<string, string>[] = [
			{ value: "1234567" },
			{ value: `${OLD_API_KEY}\0` },
			{ token: OLD_API_KEY },
		];
		for (const fields of older) {
			const f = fixture([{ name: "API_KEY", fields: { value: API_KEY } }], undefined, [
				{ name: "API_KEY", fields: { value: OLDER_API_KEY } },
				{ name: "API_KEY", fields },
			]);
			await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
		}
	});

	it("refuses an answer that is not the one the kernel promised", async () => {
		const each = (answer: Answer, change: Record<string, unknown>) => ({
			...answer,
			secrets: answer.secrets.map((secret) => ({ ...secret, ...change })),
		});
		const edits: ((answer: Answer) => unknown)[] = [
			// A digest that is not the envelope's.
			(answer) => each(answer, { envelopeSha256: "0".repeat(64) }),
			// Another worker's session.
			(answer) => ({ ...answer, workerId: randomUUID() }),
			// An extra key on the answer or on a secret.
			(answer) => ({ ...answer, extra: true }),
			(answer) => each(answer, { extra: true }),
			// Other shapes the kernel never gives.
			(answer) => ({ ...answer, schema: "qorpera.coding-environment-authorization/v2" }),
			(answer) => ({ ...answer, companyId: "company" }),
			(answer) => ({ ...answer, repository: { ...repository, host: "gitlab.com" } }),
			(answer) => ({ ...answer, secrets: {} }),
			(answer) => each(answer, { ownerKind: "team" }),
			(answer) => each(answer, { secretVersion: 0 }),
			(answer) => each(answer, { keyId: "../key" }),
			(answer) => each(answer, { encryptedEnvelopeBase64: "not base64!" }),
		];
		for (const edit of edits) {
			const f = fixture([{ name: "API_KEY", fields: { value: API_KEY } }], edit);
			await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
			expect(f.authorizeCodingEnvironment).toHaveBeenCalledTimes(1);
		}
	});

	it("refuses a name that is not an environment variable's, and a repeated name", async () => {
		for (const names of [["api_key"], ["1API_KEY"], ["API-KEY"], ["API_KEY", "API_KEY"]]) {
			const f = fixture(names.map((name) => ({ name, fields: { value: API_KEY } })));
			await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
		}
	});

	it("refuses a sealed secret that is not exactly one value long enough to mask and without NUL", async () => {
		const sealed: Readonly<Record<string, string>>[] = [
			{ token: API_KEY },
			{ value: API_KEY, other: API_KEY },
			{ value: "1234567" },
			{ value: `${API_KEY}\0` },
		];
		for (const fields of sealed) {
			const f = fixture([{ name: "API_KEY", fields }]);
			await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
		}
	});

	it("counts the minimum in UTF-8 bytes, not characters", async () => {
		expect(CODING_ENVIRONMENT_VALUE_MINIMUM_BYTES).toBe(8);
		// Eight ASCII bytes, and three characters of three bytes each, pass.
		for (const value of ["12345678", "€".repeat(3)]) {
			const f = fixture([{ name: "API_KEY", fields: { value } }]);
			await expect(f.broker.codingEnvironment(f.request, signal())).resolves.toEqual({
				schema: "qorpera.coding-environment/v1",
				environment: { API_KEY: value },
				mask: [],
			});
		}
		// Seven ASCII bytes do not.
		const f = fixture([{ name: "API_KEY", fields: { value: "abcdefg" } }]);
		await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
	});

	it("refuses the whole environment when one secret is bad, and never names a value", async () => {
		const f = fixture([
			{ name: "API_KEY", fields: { value: API_KEY } },
			{ name: "DATABASE_URL", fields: { value: DATABASE_URL, other: DATABASE_URL } },
		]);
		await expectRefusal(f.broker.codingEnvironment(f.request, signal()));
	});

	it("refuses before the kernel when the broker cannot serve environments or the request is invalid", async () => {
		const f = fixture([{ name: "API_KEY", fields: { value: API_KEY } }]);
		// An authority without the method, like the service-role one.
		const bare = new CloudSecretBroker({ authority: unusedAuthority(), keyring: f.keyring, adapters: [] });
		await expectRefusal(bare.codingEnvironment(f.request, signal()));
		for (const request of [
			{ ...f.request, workerId: "../worker" },
			{ ...f.request, leaseToken: "lease" },
			{ ...f.request, executorOwner: "exec owner" },
		])
			await expectRefusal(f.broker.codingEnvironment(request, signal()));
		expect(f.authorizeCodingEnvironment).not.toHaveBeenCalled();
		// A request given up while the broker worked gets nothing.
		const controller = new AbortController();
		controller.abort();
		await expectRefusal(f.broker.codingEnvironment(f.request, controller.signal));
	});
});

/** A broker with one open capture ticket for a connector. */
function captureFixture(connectorId: string) {
	const keyring = new CloudSecretKeyring({ [KEY]: randomBytes(32) });
	keyrings.push(keyring);
	const description = {
		schema: "qorpera.cloud-secret-capture-description/v1",
		ticketId: randomUUID(),
		companyId: randomUUID(),
		environmentId: randomUUID(),
		secretId: randomUUID(),
		version: 1,
		ownerKind: "company",
		ownerUserId: null,
		connectorId,
		secretName: "api_key",
		purpose: "A coding session's environment variable",
		keyId: KEY,
		expiresAt: "2099-08-29T12:00:00.000Z",
	};
	const describeCapture = vi.fn(async () => description);
	const completeCapture = vi.fn(async () => ({
		schema: "qorpera.cloud-secret-descriptor/v1",
		secretId: description.secretId,
		version: description.version,
		connectorId,
		secretName: description.secretName,
		purpose: description.purpose,
		ownerKind: "company",
		ownerUserId: null,
		status: "active",
	}));
	const broker = new CloudSecretBroker({
		authority: { ...unusedAuthority(), describeCapture, completeCapture },
		keyring,
		adapters: [],
	});
	const capture = (fields: Readonly<Record<string, string>>) =>
		broker.capture(
			{ ticketId: description.ticketId, captureCapability: randomBytes(32).toString("base64url"), fields },
			signal(),
		);
	return { capture, describeCapture, completeCapture };
}

describe("capturing a coding environment secret", () => {
	it("refuses a value that could never be handed out before anything is sealed or saved", async () => {
		const refused: Readonly<Record<string, string>>[] = [
			{ value: "1234567" },
			{ value: "x", other: "y" },
			{ token: API_KEY },
			{ value: `${API_KEY}\0` },
		];
		for (const fields of refused) {
			const f = captureFixture("environment");
			const error = await f.capture(fields).catch((failure: unknown) => failure);
			expect((error as Error).message).toBe("Cloud secret capture was not confirmed");
			expect(String(error)).not.toContain(API_KEY);
			expect(f.describeCapture).toHaveBeenCalledTimes(1);
			expect(f.completeCapture).not.toHaveBeenCalled();
		}
	});

	it("seals and saves a value of the minimum length", async () => {
		const f = captureFixture("environment");
		await expect(f.capture({ value: "12345678" })).resolves.toMatchObject({
			connectorId: "environment",
			status: "active",
		});
		expect(f.completeCapture).toHaveBeenCalledTimes(1);
	});

	it("leaves other connectors' captures as they were", async () => {
		const f = captureFixture("gmail");
		await expect(f.capture({ access_token: "x" })).resolves.toMatchObject({ connectorId: "gmail" });
		expect(f.completeCapture).toHaveBeenCalledTimes(1);
	});
});
