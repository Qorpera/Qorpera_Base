import { constants, realpathSync } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readBoundedCloudResponse, withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import { RealtimeClient } from "@supabase/realtime-js";
import { claudeBoxProblemHere } from "./cloud-claude-box.ts";
import { claudeKeyWorkWaits } from "./cloud-claude-key-use.ts";
import type { CloudChatGptPlanAuth } from "./cloud-codex-tool-session.ts";
import { createHttpCloudCodingCommandGateway, parseCloudCodingCommandUrl } from "./cloud-coding-command-http.ts";
import { HttpCloudCodingControl } from "./cloud-coding-control.ts";
import { CloudCommandPages } from "./cloud-command-pages.ts";
import { HttpCloudCompanyFolderBytes } from "./cloud-company-folder-bytes.ts";
import { HttpCloudCompanyPathControl } from "./cloud-company-path-control.ts";
import { CloudNativeCompanyPresence } from "./cloud-company-path-presence.ts";
import { httpsCompanyDataDoor } from "./cloud-data-tools.ts";
import { createCloudCodingChannel, createCloudHomeChannel } from "./cloud-home-channel-client.ts";
import { recoveryBase64, recoveryDigest, recoveryRecord } from "./cloud-identity-recovery-crypto.ts";
import {
	backupNativeIdentityKey,
	fetchIdentityRecoveryRuntimeState,
	HttpIdentityRecoveryGuestTransport,
} from "./cloud-identity-recovery-guest.ts";
import { createHttpCloudMachineCommandGateway } from "./cloud-machine-command-http.ts";
import { type CloudCodingNativeControl, CloudNativeCodingRuntime } from "./cloud-native-coding-runtime.ts";
import { CloudNativeCompanyRuntime } from "./cloud-native-company-runtime.ts";
import { NativeHostDispatch, nativeHostRealtimeTransport } from "./cloud-native-host-dispatch.ts";
import { parseNativeIdentityCredential, parseNativeIdentityState } from "./cloud-native-identity-credential.ts";
import type { NativeIsolationConfiguration } from "./cloud-native-isolation.ts";
import {
	type NativeModelLoginClient,
	NativeProviderHost,
	type NativeProviderLoginRequest,
	OfficialCliNativeHarnessDriver,
} from "./cloud-native-provider-host.ts";
import {
	HttpNativeProviderHostService,
	SupabaseNativeCredentialCapsuleStore,
	SupabaseNativeProviderControlPlane,
} from "./cloud-native-provider-service.ts";
import type { CloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import { HttpCloudSecretBrokerClient, issueModelLogin } from "./cloud-secret-broker-http.ts";
import { cloudThreadHost, THREAD_HOST_MISSING, threadHostMissing } from "./cloud-thread-host.ts";
import { CloudThreadRuntime } from "./cloud-thread-runtime.ts";
import {
	systemdCredentialMetadataIsSafe as credentialMetadataIsSafe,
	type SystemdCredentialMetadata,
} from "./systemd-credential.ts";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_CREDENTIAL_BYTES = 8192;

export function systemdCredentialMetadataIsSafe(
	metadata: SystemdCredentialMetadata,
	currentUid: number | undefined,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return credentialMetadataIsSafe(metadata, currentUid, MAX_CREDENTIAL_BYTES, platform);
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
	const value = environment[name];
	if (!value || value !== value.trim() || /[\0\r\n]/.test(value)) throw new Error(`${name} is required`);
	return value;
}

function optionalPort(value: string | undefined): number {
	const port = Number(value ?? "8082");
	if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
		throw new Error("QORPERA_NATIVE_PROVIDER_PORT is invalid");
	}
	return port;
}

async function systemdCredential(environment: NodeJS.ProcessEnv, name: string): Promise<string | undefined> {
	const directory = environment.CREDENTIALS_DIRECTORY;
	if (!directory) return undefined;
	if (!isAbsolute(directory)) throw new Error("CREDENTIALS_DIRECTORY must be absolute");
	const path = join(directory, name);
	const flags = process.platform === "linux" ? constants.O_RDONLY | constants.O_NOFOLLOW : constants.O_RDONLY;
	const handle = await open(path, flags);
	try {
		const metadata = await handle.stat();
		const currentUid = process.getuid?.();
		if (
			!systemdCredentialMetadataIsSafe(
				{
					isFile: metadata.isFile(),
					size: metadata.size,
					uid: metadata.uid,
					gid: metadata.gid,
					mode: metadata.mode,
				},
				currentUid,
			)
		) {
			throw new Error(`Systemd credential ${name} is unsafe`);
		}
		const encoded = await handle.readFile({ encoding: "utf-8" });
		if (Buffer.byteLength(encoded) > MAX_CREDENTIAL_BYTES) {
			throw new Error(`Systemd credential ${name} exceeds its byte limit`);
		}
		return encoded.trim();
	} finally {
		await handle.close();
	}
}

const SERVICE_KEY_CREDENTIAL = "qorpera-supabase-service-key";

async function credentialPresent(environment: NodeJS.ProcessEnv, name: string): Promise<boolean> {
	const directory = environment.CREDENTIALS_DIRECTORY;
	if (!directory) return false;
	if (!isAbsolute(directory)) throw new Error("CREDENTIALS_DIRECTORY must be absolute");
	return lstat(join(directory, name)).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
}

async function credentialOrEnvironment(
	environment: NodeJS.ProcessEnv,
	credentialName: string,
	environmentName: string,
): Promise<string> {
	return (await systemdCredential(environment, credentialName)) ?? required(environment, environmentName);
}

export const CHATGPT_PLAN_AUTH_DEFAULT: CloudChatGptPlanAuth = "command";

export function nativeCompanyRuntimeConfiguration(environment: NodeJS.ProcessEnv):
	| {
			command: readonly [string];
			binarySha256: string;
			objectGatewayUrl: string;
			isolation: NativeIsolationConfiguration;
			chatGptPlanAuth: CloudChatGptPlanAuth;
	  }
	| undefined {
	if (environment.QORPERA_NATIVE_RUNTIME === undefined) return undefined;
	if (environment.QORPERA_NATIVE_RUNTIME !== "company-path-v1") throw new Error("Unsupported native cloud runtime");
	const command = required(environment, "QORPERA_NATIVE_CODEX_FENCE_PATH");
	const binarySha256 = required(environment, "QORPERA_NATIVE_CODEX_FENCE_SHA256");
	const objectGatewayUrl = required(environment, "QORPERA_NATIVE_OBJECT_GATEWAY_URL");
	const url = new URL(objectGatewayUrl);
	if (
		!isAbsolute(command) ||
		!/^[0-9a-f]{64}$/.test(binarySha256) ||
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		throw new Error("Invalid native cloud runtime configuration");
	const chatGptPlanAuth = environment.QORPERA_CHATGPT_PLAN_AUTH ?? CHATGPT_PLAN_AUTH_DEFAULT;
	if (chatGptPlanAuth !== "command" && chatGptPlanAuth !== "environment")
		throw new Error("QORPERA_CHATGPT_PLAN_AUTH is invalid");
	return {
		command: [command],
		binarySha256,
		objectGatewayUrl: url.origin,
		isolation: { entryPoint: "/opt/qorpera-runner/qorpera-native-isolation-child.mjs" },
		chatGptPlanAuth,
	};
}

export function nativeWarmIdleMs(value: string | undefined): number | undefined {
	if (value === undefined || value === "") return undefined;
	const idleMs = Number(value);
	if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(idleMs) || idleMs > 5 * 60_000)
		throw new Error("QORPERA_NATIVE_WARM_IDLE_MS is invalid");
	return idleMs;
}

function optionalConcurrency(value: string | undefined): number | undefined {
	if (value === undefined || value === "") return undefined;
	if (!/^[1-9][0-9]?$/.test(value) || Number(value) > 64)
		throw new Error("QORPERA_NATIVE_CONNECTION_CONCURRENCY is invalid");
	return Number(value);
}

export function nativeCodingConfiguration(environment: NodeJS.ProcessEnv): { url: string } | undefined {
	if (environment.QORPERA_CODING_COMMAND_TOKEN !== undefined)
		throw new Error("Coding command transport requires a systemd credential");
	if (environment.QORPERA_CODING_COMMAND_URL === undefined) return undefined;
	if (environment.QORPERA_NATIVE_RUNTIME !== "company-path-v1")
		throw new Error("Coding sessions require the cloud-native runtime");
	return { url: parseCloudCodingCommandUrl(required(environment, "QORPERA_CODING_COMMAND_URL")) };
}

export function nativeCompanyDataConfiguration(
	environment: NodeJS.ProcessEnv,
): { url: string; caFile: string } | undefined {
	if (environment.QORPERA_COMPANY_DATA_URL === undefined) return undefined;
	if (environment.QORPERA_NATIVE_RUNTIME !== "company-path-v1")
		throw new Error("Company databases require the cloud-native runtime");
	const url = new URL(required(environment, "QORPERA_COMPANY_DATA_URL"));
	const caFile = required(environment, "QORPERA_COMPANY_DATA_CA_FILE");
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/" ||
		!isAbsolute(caFile)
	)
		throw new Error("Invalid company data configuration");
	return { url: url.origin, caFile };
}

export function nativeFolderSearchConfiguration(environment: NodeJS.ProcessEnv): { socketPath: string } | undefined {
	const socketPath = environment.QORPERA_FOLDER_SEARCH_SOCKET;
	if (socketPath === undefined) return undefined;
	if (!/^\/run\/qorpera-folder-relay\/[0-9]{1,2}\.sock$/.test(socketPath))
		throw new Error("QORPERA_FOLDER_SEARCH_SOCKET must be a slot's socket under /run/qorpera-folder-relay");
	if (environment.QORPERA_NATIVE_RUNTIME !== "company-path-v1")
		throw new Error("The folder search requires the cloud-native runtime");
	return { socketPath };
}

async function fetchIdentityLoginInVault(
	baseUrl: string,
	computeIdentityId: string,
	fetcher: typeof fetch,
): Promise<boolean> {
	return withCloudDeadline(async (deadline) => {
		const response = await fetcher(new URL("/rest/v1/rpc/qorpera_compute_identity_login_in_vault", baseUrl), {
			method: "POST",
			redirect: "error",
			signal: deadline,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ p_compute_identity_id: computeIdentityId }),
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error(`Native identity custody is unavailable (${response.status})`);
		}
		const answer: unknown = JSON.parse(
			new TextDecoder("utf8", { fatal: true }).decode(await readBoundedCloudResponse(response, 64, deadline)),
		);
		if (typeof answer !== "boolean") throw new Error("Native identity custody is invalid");
		return answer;
	}, 10_000);
}

export function nativeLoginGuestPurpose(environment: NodeJS.ProcessEnv): "sign_in" | "account_refresh" | undefined {
	const purpose = environment.QORPERA_NATIVE_LOGIN_GUEST;
	if (purpose === undefined) return undefined;
	if (purpose !== "sign_in" && purpose !== "account_refresh")
		throw new Error("QORPERA_NATIVE_LOGIN_GUEST must be sign_in or account_refresh");
	return purpose;
}

export async function runNativeProviderHostServiceMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
	const runtimeConfiguration = nativeCompanyRuntimeConfiguration(environment);
	const codingConfiguration = nativeCodingConfiguration(environment);
	const folderSearch = nativeFolderSearchConfiguration(environment);
	const dataConfiguration = nativeCompanyDataConfiguration(environment);
	const baseUrl = required(environment, "QORPERA_SUPABASE_URL");
	if (
		environment.QORPERA_SUPABASE_SERVICE_KEY !== undefined ||
		(await credentialPresent(environment, SERVICE_KEY_CREDENTIAL))
	)
		throw new Error("A native host must hold no service key");
	const loginCustody = environment.QORPERA_NATIVE_LOGIN_CUSTODY ?? "node";
	if (loginCustody !== "node" && loginCustody !== "vault")
		throw new Error("QORPERA_NATIVE_LOGIN_CUSTODY must be node or vault");
	const credentialMasterKey = await systemdCredential(environment, "qorpera-native-provider-master-key");
	if (loginCustody === "vault" && credentialMasterKey)
		throw new Error("A native host for a vault login must hold no capsule key");
	const masterKey =
		loginCustody === "vault"
			? undefined
			: (credentialMasterKey ??
				(
					await readFile(resolve(required(environment, "QORPERA_NATIVE_PROVIDER_MASTER_KEY_FILE")), "utf-8")
				).trim());
	const bridgeToken = await credentialOrEnvironment(
		environment,
		"qorpera-native-bridge",
		"QORPERA_NATIVE_PROVIDER_BRIDGE_TOKEN",
	);
	const executionBoundary = required(environment, "QORPERA_NATIVE_PROVIDER_EXECUTION_BOUNDARY");
	const computeIdentityId = required(environment, "QORPERA_NATIVE_PROVIDER_COMPUTE_IDENTITY_ID");
	if (executionBoundary !== "virtual_machine" && executionBoundary !== "microvm") {
		throw new Error("QORPERA_NATIVE_PROVIDER_EXECUTION_BOUNDARY must name the dedicated machine boundary");
	}
	if ((masterKey !== undefined && !TOKEN_PATTERN.test(masterKey)) || !TOKEN_PATTERN.test(bridgeToken)) {
		throw new Error("Native provider credentials must contain 32 base64url bytes");
	}
	const identity = parseNativeIdentityCredential(
		await systemdCredential(environment, "qorpera-native-identity"),
		computeIdentityId,
	);
	if ([bridgeToken, masterKey].includes(identity.credential))
		throw new Error("The native identity credential must be independent");
	const dispatch = new NativeHostDispatch({ supabaseUrl: baseUrl, identity });
	const publishableKey = identity.publishableKey;
	const holder = (): string => dispatch.holderHeader();
	const loginGuest = nativeLoginGuestPurpose(environment);
	const state = loginGuest
		? parseNativeIdentityState(
				await systemdCredential(environment, "qorpera-native-identity-state"),
				computeIdentityId,
			)
		: await fetchIdentityRecoveryRuntimeState(baseUrl, computeIdentityId, dispatch.fetch);
	if (masterKey === undefined) {
		if (loginGuest || state.blocked || !(await fetchIdentityLoginInVault(baseUrl, computeIdentityId, dispatch.fetch)))
			throw new Error("Native identity login is not kept by the vault");
	} else {
		const epochCredential =
			(await systemdCredential(environment, "qorpera-native-identity-epoch")) ??
			(await readFile(resolve(required(environment, "QORPERA_NATIVE_IDENTITY_EPOCH_FILE")), "utf8"));
		const localEpoch = recoveryRecord(JSON.parse(epochCredential), [
			"computeIdentityId",
			"companyId",
			"epoch",
			"keySha256",
		]);
		const keyBytes = recoveryBase64(masterKey, 32);
		let keySha256: string;
		try {
			keySha256 = recoveryDigest(keyBytes);
		} finally {
			keyBytes.fill(0);
		}
		if (
			state.blocked ||
			localEpoch.computeIdentityId !== computeIdentityId ||
			localEpoch.companyId !== state.companyId ||
			localEpoch.epoch !== state.epoch ||
			localEpoch.keySha256 !== keySha256 ||
			(state.keySha256 !== null && state.keySha256 !== keySha256)
		)
			throw new Error("Native identity volume does not match current cloud recovery authority");
	}
	const controlPlane = new SupabaseNativeProviderControlPlane(
		baseUrl,
		publishableKey,
		dispatch.fetch,
		{ computeIdentityId, epoch: state.epoch },
		{ connectionConcurrency: optionalConcurrency(environment.QORPERA_NATIVE_CONNECTION_CONCURRENCY) },
	);
	let cloudRuntime: CloudNativeCompanyRuntime | undefined;
	let modelLogins: NativeModelLoginClient | undefined;
	let closeCompanyData: (() => void) | undefined;
	if (runtimeConfiguration) {
		const objectToken = await credentialOrEnvironment(
			environment,
			"qorpera-native-object-token",
			"QORPERA_NATIVE_OBJECT_TOKEN",
		);
		if (!TOKEN_PATTERN.test(objectToken) || [masterKey, bridgeToken, identity.credential].includes(objectToken))
			throw new Error("Native object staging requires a distinct private credential");
		if (environment.QORPERA_CLOUD_SECRET_BROKER_TOKEN !== undefined) {
			throw new Error("Cloud secret broker runtime authority must use a systemd credential");
		}
		const secretBrokerOrigin =
			environment.QORPERA_CLOUD_SECRET_BROKER_URL === undefined
				? undefined
				: required(environment, "QORPERA_CLOUD_SECRET_BROKER_URL");
		const secretBrokerToken = secretBrokerOrigin
			? await systemdCredential(environment, "qorpera-cloud-secret-runtime")
			: undefined;
		if (
			secretBrokerOrigin &&
			(!secretBrokerToken ||
				!TOKEN_PATTERN.test(secretBrokerToken) ||
				[masterKey, bridgeToken, identity.credential, objectToken].includes(secretBrokerToken))
		)
			throw new Error("Cloud secret broker requires a distinct private systemd credential");
		const codingToken = codingConfiguration
			? await systemdCredential(environment, "qorpera-coding-command")
			: undefined;
		if (
			codingConfiguration &&
			(!codingToken ||
				!TOKEN_PATTERN.test(codingToken) ||
				[masterKey, bridgeToken, identity.credential, objectToken, secretBrokerToken].includes(codingToken))
		)
			throw new Error("Coding command transport requires a distinct private systemd credential");
		const pathControl = new HttpCloudCompanyPathControl({
			supabaseUrl: baseUrl,
			serviceRoleKey: publishableKey,
			fetch: dispatch.fetch,
		});
		const dataToken = dataConfiguration ? await systemdCredential(environment, "qorpera-company-data") : undefined;
		if (
			dataConfiguration &&
			(!dataToken ||
				!TOKEN_PATTERN.test(dataToken) ||
				[masterKey, bridgeToken, identity.credential, objectToken, secretBrokerToken, codingToken].includes(
					dataToken,
				))
		)
			throw new Error("Company databases require a distinct private systemd credential");
		const companyData =
			dataConfiguration && dataToken
				? httpsCompanyDataDoor({
						url: dataConfiguration.url,
						ca: await readFile(dataConfiguration.caFile, "utf8"),
						token: dataToken,
					})
				: undefined;
		closeCompanyData = companyData?.close;
		const codingControl = codingConfiguration
			? new HttpCloudCodingControl({ supabaseUrl: baseUrl, serviceRoleKey: publishableKey, fetch: dispatch.fetch })
			: undefined;
		const commandPages = new CloudCommandPages();
		const claudeProblem = secretBrokerOrigin ? await claudeBoxProblemHere() : null;
		if (claudeProblem) console.error(`This host offers no Claude runs: ${claudeProblem}`);
		const claudeRuns = claudeProblem === null;
		const codingHost =
			codingConfiguration && codingToken && codingControl
				? {
						control: {
							call: (method, args, checked) => codingControl.call(method, args, checked),
							describeToolAuthority: (value, checked) => controlPlane.describeToolAuthority(value, checked),
							beginToolOperation: (value, input, checked) =>
								controlPlane.beginToolOperation(value, input, checked),
							completeToolOperation: (value, input, checked) =>
								controlPlane.completeToolOperation(value, input, checked),
							completeFolderToolOperation: (value, input, checked) =>
								controlPlane.completeFolderToolOperation(value, input, checked),
						} satisfies CloudCodingNativeControl,
						gateway: (binding: CloudNativeToolBinding) =>
							createHttpCloudCodingCommandGateway({
								url: codingConfiguration.url,
								token: codingToken,
								binding,
								holder,
								authorize: async () => {},
								pages: commandPages,
							}),
					}
				: undefined;
		const missing = threadHostMissing({
			coding: codingHost !== undefined,
			vault: Boolean(secretBrokerOrigin && secretBrokerToken),
			box: claudeRuns,
		});
		if (missing) console.error(`This host carries no threads: ${missing}`);
		const threads =
			codingHost && codingConfiguration && codingToken && secretBrokerOrigin && secretBrokerToken && claudeRuns
				? new CloudThreadRuntime({
						...codingHost,
						threads: pathControl,
						binarySha256: runtimeConfiguration.binarySha256,
						host: cloudThreadHost({
							coding: { url: codingConfiguration.url, token: codingToken },
							holder,
							logins: {
								origin: secretBrokerOrigin,
								runtimeToken: secretBrokerToken,
								companyId: state.companyId,
								holder,
							},
							paths: pathControl,
						}),
					})
				: undefined;
		const coding =
			codingHost && codingConfiguration && codingToken
				? new CloudNativeCodingRuntime({
						...codingHost,
						command: runtimeConfiguration.command,
						binarySha256: runtimeConfiguration.binarySha256,
						isolation: runtimeConfiguration.isolation,
						chatGptPlanAuth: runtimeConfiguration.chatGptPlanAuth,
						...(claudeRuns && secretBrokerOrigin && secretBrokerToken
							? {
									claude: {
										channel: (binding: CloudNativeToolBinding) =>
											createCloudCodingChannel({
												url: codingConfiguration.url,
												token: codingToken,
												binding,
												holder,
											}),
										logins: {
											origin: secretBrokerOrigin,
											runtimeToken: secretBrokerToken,
											companyId: state.companyId,
											holder,
										},
										recordUsage: async (binding, usage, checked) => {
											await pathControl.call(
												"qorpera_record_claude_run_usage",
												{ p_binding: binding, p_usage: usage },
												checked,
											);
										},
										reportKeyUse: (binding, report, checked) =>
											pathControl.call(
												"qorpera_report_claude_key_use",
												{ p_binding: binding, p_report: report },
												checked,
											),
										requeueKeyWork: async (binding, checked) =>
											claudeKeyWorkWaits(
												await pathControl.call(
													"qorpera_requeue_claude_key_work",
													{ p_binding: binding },
													checked,
												),
											),
									},
								}
							: {}),
					})
				: undefined;
		cloudRuntime = new CloudNativeCompanyRuntime({
			controlPlane,
			pathControl,
			presence: (binding, identity, signal) =>
				identity.audienceKind === "company"
					? new CloudNativeCompanyPresence({
							binding,
							identity,
							signal,
							control: pathControl,
							lazy: true,
							// WHY: direct RealtimeClient drops 604 KiB of unused Supabase auth/postgrest/storage SDK and opens only on observe().
							client: () => {
								const realtimeUrl = new URL("realtime/v1", baseUrl);
								realtimeUrl.protocol = realtimeUrl.protocol.replace("http", "ws");
								return new RealtimeClient(realtimeUrl.href, {
									params: { apikey: publishableKey },
									transport: nativeHostRealtimeTransport(dispatch),
								});
							},
						})
					: undefined,
			command: runtimeConfiguration.command,
			binarySha256: runtimeConfiguration.binarySha256,
			isolation: runtimeConfiguration.isolation,
			chatGptPlanAuth: runtimeConfiguration.chatGptPlanAuth,
			surfaceFirst: process.env.QORPERA_SURFACE_FIRST === "1",
			...(coding ? { coding } : {}),
			threads: threads ?? { missing: missing ?? THREAD_HOST_MISSING.coding },
			...(codingConfiguration && codingToken
				? {
						machines: (binding: CloudNativeToolBinding) =>
							createHttpCloudMachineCommandGateway({
								url: codingConfiguration.url,
								token: codingToken,
								binding,
								holder,
								pages: commandPages,
							}),
					}
				: {}),
			...(codingConfiguration && codingToken
				? {
						homeChannel: (binding: CloudNativeToolBinding) =>
							createCloudHomeChannel({
								url: codingConfiguration.url,
								token: codingToken,
								binding,
								holder,
							}),
					}
				: {}),
			...(claudeRuns && codingConfiguration && codingToken && secretBrokerOrigin && secretBrokerToken
				? {
						claudeWorker: {
							logins: {
								origin: secretBrokerOrigin,
								runtimeToken: secretBrokerToken,
								companyId: state.companyId,
								holder,
							},
						},
					}
				: {}),
			...(folderSearch ? { folderSearch } : {}),
			...(companyData ? { companyData } : {}),
			folderBytes: (binding, identity) =>
				new HttpCloudCompanyFolderBytes({
					baseUrl: runtimeConfiguration.objectGatewayUrl,
					token: objectToken,
					binding,
					holder,
					identity,
					control: pathControl,
				}),
			...(secretBrokerOrigin && secretBrokerToken
				? (() => {
						const broker = new HttpCloudSecretBrokerClient({
							origin: secretBrokerOrigin,
							runtimeToken: secretBrokerToken,
							companyId: state.companyId,
							holder,
						});
						return { secretBroker: broker, companyAccounts: broker, eventHooks: broker, codingValues: broker };
					})()
				: {}),
			...(secretBrokerOrigin && secretBrokerToken
				? {
						geminiKeys: {
							origin: secretBrokerOrigin,
							runtimeToken: secretBrokerToken,
							companyId: state.companyId,
							holder,
						},
					}
				: {}),
		});
		if (secretBrokerOrigin && secretBrokerToken) {
			const client = {
				origin: secretBrokerOrigin,
				runtimeToken: secretBrokerToken,
				companyId: state.companyId,
				holder,
			};
			modelLogins = { issue: (request, signal) => issueModelLogin(client, request, signal) };
		}
	} else if (environment.QORPERA_CLOUD_SECRET_BROKER_URL || environment.QORPERA_CLOUD_SECRET_BROKER_TOKEN) {
		throw new Error("Cloud secret broker requires the cloud-native Company File runtime");
	} else if (codingConfiguration) {
		throw new Error("Coding sessions require the cloud-native Company File runtime");
	}
	if (masterKey === undefined && !modelLogins)
		throw new Error("A vault login needs the cloud-native Company File runtime and the vault's address");
	const warmIdleMs = cloudRuntime ? nativeWarmIdleMs(environment.QORPERA_NATIVE_WARM_IDLE_MS) : undefined;
	const host = new NativeProviderHost({
		controlPlane,
		capsules: new SupabaseNativeCredentialCapsuleStore(baseUrl, dispatch.fetch),
		harness: new OfficialCliNativeHarnessDriver(
			runtimeConfiguration?.command[0] ?? environment.QORPERA_CODEX_PATH ?? "codex",
			environment.QORPERA_CLAUDE_PATH ?? "claude",
			runtimeConfiguration?.isolation,
		),
		computeIdentityId,
		...(modelLogins ? { modelLogins } : {}),
		...(masterKey === undefined
			? {}
			: {
					masterKey,
					backupIdentityKey: async (request: NativeProviderLoginRequest) => {
						if (!state.recoveryConfiguration)
							throw new Error("Native login requires the current cloud recovery authority");
						await backupNativeIdentityKey({
							state,
							masterKey,
							loginId: request.loginId,
							loginCapability: request.capability,
							transport: new HttpIdentityRecoveryGuestTransport(state.recoveryConfiguration.serviceOrigin),
							signal: AbortSignal.timeout(60_000),
						});
					},
				}),
		...(cloudRuntime ? { cloudRuntime } : {}),
		...(warmIdleMs !== undefined ? { warmIdleMs } : {}),
		...(loginGuest === "sign_in" ? { accountMetadata: false } : {}),
		...(environment.QORPERA_NATIVE_PROVIDER_TEMPORARY_ROOT
			? { temporaryRoot: environment.QORPERA_NATIVE_PROVIDER_TEMPORARY_ROOT }
			: {}),
	});
	const service = new HttpNativeProviderHostService(
		host,
		bridgeToken,
		environment.QORPERA_NATIVE_PROVIDER_HOST ?? "127.0.0.1",
		optionalPort(environment.QORPERA_NATIVE_PROVIDER_PORT),
		environment.QORPERA_NATIVE_PROVIDER_TRUSTED_SOURCE,
		dispatch,
	);
	const shutdown = new AbortController();
	const stop = (): void => shutdown.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await service.start();
		while (!shutdown.signal.aborted) {
			await host.refreshAccountMetadata(shutdown.signal);
			await delay(60_000, undefined, { signal: shutdown.signal }).catch(() => undefined);
		}
	} finally {
		shutdown.abort();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
		await host.stopAccountMetadataRefresh();
		await service.close();
		await host.releaseWarm();
		closeCompanyData?.();
	}
}

const executablePath = process.argv[1];
if (executablePath && realpathSync(resolve(executablePath)) === realpathSync(fileURLToPath(import.meta.url))) {
	runNativeProviderHostServiceMain().catch((error: unknown) => {
		const message = (error instanceof Error ? error.message : String(error))
			.replace(/[A-Za-z0-9_-]{43}/g, "[redacted]")
			.slice(0, 1000);
		console.error(message);
		process.exitCode = 1;
	});
}
