import { createHash, randomBytes } from "node:crypto";
import type { CloudMachineCommandReceipt } from "../../packages/contracts/src/cloud-machine.ts";
import type {
	CompanyMachineAccountFill, CompanyMachineAccountFillOutcome, CompanyMachineAccountFillSeal,
	CompanyMachineAppAuthority, CompanyMachineAppHealthResult, CompanyMachineAppLogsRequest,
	CompanyMachineAppLogsResult, CompanyMachineAppReloadRequest, CompanyMachineAppReloadResult,
	CompanyMachineAppStartRequest, CompanyMachineAppStartResult, CompanyMachineAppStopResult,
	CompanyMachineClipboardClear, CompanyMachineClipboardCleared, CompanyMachineCodingValue,
	CompanyMachineCodingValueOutcome, CompanyMachineMemberAct, CompanyMachineMemberActOutcome,
	CompanyMachineMemberLook, CompanyMachineMemberLookOutcome, CompanyMachineMemberPointer,
	CompanyMachineMemberPointerOutcome, CompanyMachineMemberStart, CompanyMachineMemberStartOutcome,
	CompanyMachineMemberStream, CompanyMachineScreen, CompanyMachineScreenOutcome,
} from "../../packages/runner-orchestrator/src/company-machine-host.ts";
import {
	CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA,
	type CloudMachineAccountFillAnswer,
	type CloudMachineAccountFillHttpRequest,
	CloudMachineAccountFillRefusal,
	type CloudMachineAppAnswer,
	type CloudMachineAppHttpRequest,
	CloudMachineAppRefusal,
	CLOUD_MACHINE_CODING_VALUE_SCHEMA,
	CLOUD_MACHINE_SCREEN_SCHEMA,
	CLOUD_MACHINE_WAKE_WAIT_MS,
	type CloudMachineCodingValueAnswer,
	CloudMachineCodingValueRefusal,
	type CloudMachineCodingValueHttpRequest,
	type CloudMachineCommandHttpRequest,
	CloudMachineCommandRefusal,
	type CloudMachineScreenAnswer,
	type CloudMachineScreenHttpRequest,
	CloudMachineScreenRefusal,
	type CloudMachineWakeHttpRequest,
	type CloudMemberMachineAct,
	type CloudMemberMachineActPeerRequest,
	CloudMemberMachineActRefusal,
	type CloudMemberMachinePointerMove,
	type CloudMemberMachinePointerPeerRequest,
	CloudMemberMachinePointerRefusal,
	type CloudMemberMachineScreen,
	type CloudMemberMachineScreenPeerRequest,
	CloudMemberMachineScreenRefusal,
	type CloudMemberMachineStart,
	type CloudMemberMachineStartPeerRequest,
	CloudMemberMachineStartRefusal,
	type CloudMemberMachineStreamPeerRequest,
	cloudMachineCommandRefusal,
	createHttpCloudMachineCommandGateway,
	createHttpMemberMachineScreenPeer,
	isCloudMachineAccountFillRefusal,
	isCloudMachineAppRefusal,
	isCloudMachineCodingValueRefusal,
	isCloudMachineScreenRefusal,
	isCloudMemberMachineActRefusal,
	isCloudMemberMachinePointerRefusal,
	isCloudMemberMachineStartRefusal,
} from "../../packages/runtime/src/cloud-machine-command-http.ts";
import type {
	CloudMemberMachineActRequest, CloudMemberMachinePointerAnswer, CloudMemberMachinePointerRequest,
	CloudMemberMachineScreenLook, CloudMemberMachineStartRequest,
} from "../../packages/runtime/src/cloud-member-machine-screen-http.ts";
import type {
	CloudMemberMachineStreamRun, CloudMemberMachineStreamSink,
} from "../../packages/runtime/src/cloud-member-machine-stream-http.ts";
import {
	MACHINE_SCREEN_REQUEST_SCHEMA, type MachineScreenAction, parseMachineScreenHeader,
} from "../../packages/runtime/src/cloud-machine-screen.ts";
import { CloudCommandPages } from "../../packages/runtime/src/cloud-command-pages.ts";
import {
	type CloudHomeChannelKind, type CloudHomeChannelRequest, CloudHomeChannelRefused, type CloudHomeChannelSide,
	type CloudHomeSessionAuthorized,
} from "../../packages/runtime/src/cloud-home-channel.ts";
import { createCloudHomeChannel } from "../../packages/runtime/src/cloud-home-channel-client.ts";
import type { CodingCommandPeer } from "./command-routing.ts";
import type { MachineAccountFillSealRequest } from "./machine-account-fill-broker.ts";
import {
	authorizeMachineAccountFill, authorizeMachineAppOp, authorizeMachineCodingValue, authorizeMachineCommand,
	authorizeMachineScreen, authorizeMemberMachineAct, authorizeMemberMachinePointer, authorizeMemberMachineScreen,
	authorizeMemberMachineStart, type MachineAccountFillAuthority, type MachineAppAuthority,
	type MachineCodingValueAuthority, type MachineCodingValueClear, type MachineCommandAuthority,
	type MachineScreenAuthority, type MemberMachineActAuthority, type MemberMachinePointerAuthority,
	type MemberMachineScreenAuthority, type MemberMachineStartAuthority,
} from "./machine-command-authority.ts";

interface MachineCommandRouterOptions {
	owner: string;
	providerId: string;
	peers: readonly CodingCommandPeer[];
	control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	credential(name: string): Promise<string>;
	executeLocal?(request: CloudMachineCommandHttpRequest, authority: MachineCommandAuthority, signal: AbortSignal): Promise<CloudMachineCommandReceipt>;
	execServerLocal?(authority: { sessionId: string; placementId: string; bootId: string; kind: CloudHomeChannelKind }, signal: AbortSignal): Promise<CloudHomeChannelSide>;
	wakeLocal?(machineId: string, wait: boolean, signal: AbortSignal): Promise<boolean>;
	codingValueLocal?(authority: MachineCodingValueAuthority, signal: AbortSignal): Promise<CloudMachineCodingValueAnswer>;
	accountFillLocal?(
		request: CloudMachineAccountFillHttpRequest,
		authority: MachineAccountFillAuthority,
		signal: AbortSignal,
	): Promise<CloudMachineAccountFillAnswer>;
	codingValueClearLocal?(authority: MachineCodingValueClear, signal: AbortSignal): Promise<void>;
	screenLocal?(authority: MachineScreenAuthority, signal: AbortSignal): Promise<CloudMachineScreenAnswer>;
	appLocal?(
		request: CloudMachineAppHttpRequest,
		authority: MachineAppAuthority,
		signal: AbortSignal,
	): Promise<CloudMachineAppAnswer>;
	memberBegin?(token: string, look: { companyId: string; machineId: string; confirmed: boolean }, signal: AbortSignal): Promise<string>;
	memberScreenLocal?(authority: MemberMachineScreenAuthority, etag: string | null, signal: AbortSignal): Promise<CloudMemberMachineScreen>;
	memberActBegin?(token: string, act: { companyId: string; machineId: string; action: MachineScreenAction; epoch: number;
		seat: number }, signal: AbortSignal): Promise<string>;
	memberShareBegin?(token: string, share: { companyId: string; machineId: string; action: MachineScreenAction;
		generation?: number }, signal: AbortSignal): Promise<string>;
	memberActLocal?(authority: MemberMachineActAuthority, action: MachineScreenAction, signal: AbortSignal): Promise<CloudMemberMachineAct>;
	memberStartBegin?(token: string, start: { companyId: string; machineId: string; open?: string }, signal: AbortSignal): Promise<{ startId: string }>;
	memberStartLocal?(authority: MemberMachineStartAuthority, signal: AbortSignal): Promise<CloudMemberMachineStart>;
	memberPointerBegin?(token: string, begin: { companyId: string; machineId: string;
		hold: { generation: number } | { epoch: number; seat: number } }, signal: AbortSignal): Promise<string>;
	memberPointerLocal?(authority: MemberMachinePointerAuthority, x: number, y: number, signal: AbortSignal): Promise<CloudMemberMachinePointerMove>;
	memberStreamLocal?(stream: CompanyMachineMemberStream, sink: CloudMemberMachineStreamSink, signal: AbortSignal): Promise<string>;
	fetch?: typeof fetch;
}

export const MEMBER_POINTER_MOVES_PER_SECOND = 30;
const MEMBER_POINTER_PASSES = 10000;
const MEMBER_STREAM_TICKET_MS = 30_000;
const MEMBER_STREAM_TICKETS = 1024;
const MEMBER_STREAMS_PER_MEMBER = 2;
const MEMBER_STREAMS_PER_MACHINE = 8;
const MEMBER_STREAM_PASS_CHECK_MS = 1000;
export const MEMBER_POINTER_BEGINS_IN_FLIGHT = 16;
export const MEMBER_POINTER_BEGINS_PER_SECOND = 40;

interface MemberStreamTicket {
	readonly until: number;
	readonly origin: string;
	readonly tokenSha256: string;
	readonly companyId: string;
	readonly machineId: string;
	readonly userId: string;
	readonly private: boolean;
	readonly generation: number;
	readonly epoch: number | null;
}

interface MemberPointerPass {
	readonly authority: MemberMachinePointerAuthority;
	readonly companyId: string | null;
	readonly tokenSha256: string | null;
	readonly epoch: number | null;
	readonly until: number;
	second: number;
	moves: number;
}

export const MEMBER_TOUCHED_TOLD_MS = 3000;

function anyTold(asked: readonly Promise<boolean>[]): Promise<boolean> {
	return new Promise((settle) => {
		for (const one of asked)
			void one.then(
				(told) => {
					if (told) settle(true);
				},
				() => undefined,
			);
		void Promise.allSettled(asked).then(() => settle(false));
	});
}

function peerKey(owner: string, providerId: string): string {
	return `${owner}\0${providerId}`;
}

function pointerHoldKey(
	tokenSha256: string,
	companyId: string,
	machineId: string,
	isPrivate: boolean,
	generation: number,
): string {
	return `${tokenSha256}\0${companyId}\0${machineId}\0${isPrivate ? 1 : 0}\0${generation}`;
}

function pointerMachineKey(tokenSha256: string, companyId: string, machineId: string): string {
	return `${tokenSha256}\0${companyId}\0${machineId}`;
}

export class MachineCommandRouter {
	readonly #options: MachineCommandRouterOptions;
	readonly #peersByKey = new Map<string, CodingCommandPeer>();
	readonly #memberPeers = new Map<string, { readonly token: string; readonly client: ReturnType<typeof createHttpMemberMachineScreenPeer> }>();
	readonly #pages = new CloudCommandPages();
	readonly #pointers = new Map<string, MemberPointerPass>();
	readonly #pointersByHold = new Map<string, Set<MemberPointerPass>>();
	readonly #pointersByMachine = new Map<string, Set<MemberPointerPass>>();
	readonly #streamTickets = new Map<string, MemberStreamTicket>();
	readonly #streamsOpen = new Set<{ readonly userId: string; readonly machineId: string }>();
	readonly #openStreamsByUser = new Map<string, number>();
	readonly #openStreamsByMachine = new Map<string, number>();
	readonly #beginsInFlight = new Set<string>();
	#beginSecond = -1;
	#begunInSecond = 0;
	constructor(options: MachineCommandRouterOptions) {
		const peers = options.peers.map((peer) => Object.freeze({ ...peer }));
		this.#options = { ...options, peers };
		for (const peer of peers) {
			const key = peerKey(peer.owner, peer.providerId);
			if (!this.#peersByKey.has(key)) this.#peersByKey.set(key, peer);
		}
	}
	#findPeer(owner: string, providerId: string): CodingCommandPeer | undefined {
		return this.#peersByKey.get(peerKey(owner, providerId));
	}
	#peerFor(owner: string, providerId: string): CodingCommandPeer {
		const peer = this.#findPeer(owner, providerId);
		if (!peer) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		return peer;
	}
	async #commandGateway(
		peer: CodingCommandPeer,
		binding: CloudMachineCommandHttpRequest["binding"],
		withPages = false,
	): Promise<ReturnType<typeof createHttpCloudMachineCommandGateway>> {
		return createHttpCloudMachineCommandGateway({
			url: peer.origin,
			token: await this.#options.credential(peer.tokenCredential),
			binding,
			holder: null,
			fetch: this.#options.fetch,
			...(withPages ? { pages: this.#pages } : {}),
		});
	}
	async #memberPeer(peer: CodingCommandPeer): Promise<ReturnType<typeof createHttpMemberMachineScreenPeer>> {
		const token = await this.#options.credential(peer.tokenCredential);
		const key = peerKey(peer.owner, peer.providerId);
		const cached = this.#memberPeers.get(key);
		if (cached && cached.token === token) return cached.client;
		const client = createHttpMemberMachineScreenPeer({ url: peer.origin, token, fetch: this.#options.fetch });
		this.#memberPeers.set(key, { token, client });
		return client;
	}
	#addOpenStream(entry: { readonly userId: string; readonly machineId: string }): void {
		this.#streamsOpen.add(entry);
		this.#openStreamsByUser.set(entry.userId, (this.#openStreamsByUser.get(entry.userId) ?? 0) + 1);
		this.#openStreamsByMachine.set(entry.machineId, (this.#openStreamsByMachine.get(entry.machineId) ?? 0) + 1);
	}
	#removeOpenStream(entry: { readonly userId: string; readonly machineId: string }): void {
		if (!this.#streamsOpen.delete(entry)) return;
		const userCount = (this.#openStreamsByUser.get(entry.userId) ?? 1) - 1;
		if (userCount <= 0) this.#openStreamsByUser.delete(entry.userId);
		else this.#openStreamsByUser.set(entry.userId, userCount);
		const machineCount = (this.#openStreamsByMachine.get(entry.machineId) ?? 1) - 1;
		if (machineCount <= 0) this.#openStreamsByMachine.delete(entry.machineId);
		else this.#openStreamsByMachine.set(entry.machineId, machineCount);
	}
	async wake(request: CloudMachineWakeHttpRequest, signal: AbortSignal, localOnly = false): Promise<boolean> {
		const controller = new AbortController();
		const onAbort = (): void => controller.abort(signal.reason);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		const timer = controller.signal.aborted
			? undefined
			: setTimeout(
					() => controller.abort(new DOMException("Machine wake timed out", "TimeoutError")),
					CLOUD_MACHINE_WAKE_WAIT_MS,
				);
		timer?.unref?.();
		const bounded = controller.signal;
		const { wait } = request.input;
		const wakeLocal = this.#options.wakeLocal;
		const local = wakeLocal
			? Promise.resolve()
					.then(() => wakeLocal(request.scope.machineId, wait, bounded))
					.catch(() => false)
			: undefined;
		const peers = localOnly
			? []
			: this.#options.peers
					.map(async (peer) => {
						const gateway = await this.#commandGateway(peer, request.binding);
						return (await gateway.wake?.(request.scope, wait, bounded)) === true;
					})
					.map((asked) => asked.catch(() => false));
		const asked = local ? [local, ...peers] : peers;
		try {
			return wait ? await anyTold(asked) : (await Promise.allSettled(asked), false);
		} finally {
			controller.abort();
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		}
	}
	async execServer(authority: CloudHomeSessionAuthorized, request: CloudHomeChannelRequest, signal: AbortSignal, localOnly = false): Promise<CloudHomeChannelSide> {
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (!this.#options.execServerLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			try {
				return await this.#options.execServerLocal({ ...authority, kind: request.kind }, signal);
			} catch (error) {
				if (error instanceof Error && (error.message === "HOME_CODEX_NOT_PINNED" || error.message === "HOME_SFTP_MISSING"))
					throw new CloudHomeChannelRefused(error.message);
				throw error;
			}
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const channel = createCloudHomeChannel({
			url: peer.origin, token: await this.#options.credential(peer.tokenCredential), binding: request.binding,
			holder: null,
		});
		return await channel.open({ sessionId: authority.sessionId, machineId: authority.machineId, kind: request.kind }, signal);
	}
	async execute(
		request: CloudMachineCommandHttpRequest,
		signal: AbortSignal,
		localOnly = false,
		authorized?: MachineCommandAuthority,
	): Promise<CloudMachineCommandReceipt> {
		const authority = authorized ?? (await authorizeMachineCommand(this.#options.control, request, signal));
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (!this.#options.executeLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.executeLocal(request, authority, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const gateway = await this.#commandGateway(peer, request.binding, true);
		try {
			return await (request.action === "start" ? gateway.start(request.scope, request.input, signal) :
				request.action === "read" ? gateway.read(request.scope, request.input, signal) :
				gateway.cancel(request.scope, request.input.commandId, signal));
		} catch (error) {
			const refusal = cloudMachineCommandRefusal(error);
			throw refusal ? new CloudMachineCommandRefusal(refusal, error instanceof CloudMachineCommandRefusal ? error.folderLost : undefined) : error;
		}
	}
	async codingValue(request: CloudMachineCodingValueHttpRequest, signal: AbortSignal, localOnly = false): Promise<CloudMachineCodingValueAnswer> {
		const authority = await authorizeMachineCodingValue(this.#options.control, request, signal);
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (authority.clear) {
				if (!this.#options.codingValueClearLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
				await this.#options.codingValueClearLocal(authority, signal);
				throw new CloudMachineCodingValueRefusal("CLIPBOARD_EMPTY");
			}
			if (!this.#options.codingValueLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.codingValueLocal(authority, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const gateway = await this.#commandGateway(peer, request.binding);
		if (!gateway.codingValue) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		return gateway.codingValue(request.scope, request.input, signal);
	}
	async accountFill(request: CloudMachineAccountFillHttpRequest, signal: AbortSignal, localOnly = false): Promise<CloudMachineAccountFillAnswer> {
		const authority = await authorizeMachineAccountFill(this.#options.control, request, signal);
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (!this.#options.accountFillLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.accountFillLocal(request, authority, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const gateway = await this.#commandGateway(peer, request.binding);
		if (!gateway.accountFill) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		return gateway.accountFill(request.scope, request.input, signal);
	}
	async screen(request: CloudMachineScreenHttpRequest, signal: AbortSignal, localOnly = false): Promise<CloudMachineScreenAnswer> {
		const authority = await authorizeMachineScreen(this.#options.control, request, signal);
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (!this.#options.screenLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			const answer = await this.#options.screenLocal(authority, signal);
			this.#told(authority);
			return answer;
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const gateway = await this.#commandGateway(peer, request.binding);
		if (!gateway.screen) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		const answer = await gateway.screen(request.scope, request.input, signal);
		const told = authority.memberTouched && answer.memberTouched === undefined
			? { ...answer, memberTouched: { name: authority.memberTouched.name, secondsAgo: authority.memberTouched.secondsAgo } }
			: answer;
		this.#told(authority);
		return told;
	}
	async app(request: CloudMachineAppHttpRequest, signal: AbortSignal, localOnly = false): Promise<CloudMachineAppAnswer> {
		const authority = await authorizeMachineAppOp(this.#options.control, request, signal);
		if (authority.executorOwner === this.#options.owner && authority.providerId === this.#options.providerId) {
			if (!this.#options.appLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.appLocal(request, authority, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		const gateway = await this.#commandGateway(peer, request.binding);
		const inp = request.input;
		if (inp.op === "start") {
			if (!gateway.appStart) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			return gateway.appStart(request.scope, inp, signal);
		}
		if (inp.op === "stop") {
			if (!gateway.appStop) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			return gateway.appStop(request.scope, inp, signal);
		}
		if (inp.op === "health") {
			if (!gateway.appHealth) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			return gateway.appHealth(request.scope, inp, signal);
		}
		if (inp.op === "reload") {
			if (!gateway.appReload) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			return gateway.appReload(request.scope, inp, signal);
		}
		if (!gateway.appLogs) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		return gateway.appLogs(request.scope, inp, signal);
	}
	#told(authority: MachineScreenAuthority): void {
		const touched = authority.memberTouched;
		if (!touched) return;
		const controller = new AbortController();
		const timer = globalThis.setTimeout(
			() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
			MEMBER_TOUCHED_TOLD_MS,
		);
		timer.unref?.();
		try {
			void this.#options.control
				.call(
					"qorpera_machine_desktop_shared_told",
					{ p_machine_id: authority.machineId, p_at: touched.at },
					controller.signal,
				)
				.catch(() => undefined)
				.finally(() => globalThis.clearTimeout(timer));
		} catch {
			globalThis.clearTimeout(timer);
		}
	}
	async memberScreen(look: CloudMemberMachineScreenLook, signal: AbortSignal): Promise<CloudMemberMachineScreen> {
		if (!this.#options.memberBegin) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		const useId = await this.#options.memberBegin(look.token, { companyId: look.companyId, machineId: look.machineId,
			confirmed: look.confirmed }, signal);
		return this.#memberServe(useId, look.etag, signal, false);
	}
	memberScreenPeer(request: CloudMemberMachineScreenPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineScreen> {
		return this.#memberServe(request.useId, request.etag, signal, true);
	}
	async #memberServe(useId: string, etag: string | null, signal: AbortSignal, localOnly: boolean): Promise<CloudMemberMachineScreen> {
		const authority = await authorizeMemberMachineScreen(this.#options.control,
			{ useId, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
		if (authority.served) {
			if (!this.#options.memberScreenLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.memberScreenLocal(authority, etag, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		return (await this.#memberPeer(peer)).memberScreen({ useId, etag }, signal);
	}
	async memberAct(request: CloudMemberMachineActRequest, signal: AbortSignal): Promise<CloudMemberMachineAct> {
		const tokenSha256 = sha256(request.token);
		try {
			if (request.shared === true) {
				if (!this.#options.memberShareBegin) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
				const actionId = await this.#options.memberShareBegin(
					request.token,
					{
						companyId: request.companyId,
						machineId: request.machineId,
						action: request.action,
						...(request.generation === undefined ? {} : { generation: request.generation }),
					},
					signal,
				);
				return await this.#memberActServe(actionId, request.action, signal, false);
			}
			if (!this.#options.memberActBegin) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			const actionId = await this.#options.memberActBegin(
				request.token,
				{
					companyId: request.companyId,
					machineId: request.machineId,
					action: request.action,
					epoch: request.epoch,
					seat: request.seat,
				},
				signal,
			);
			return await this.#memberActServe(actionId, request.action, signal, false);
		} catch (error) {
			if (
				error instanceof CloudMemberMachineActRefusal &&
				error.code !== "DESKTOP_BUSY" &&
				error.code !== "DESKTOP_ACTIONS_TOO_FAST"
			)
				this.#revokeMachinePasses(tokenSha256, request.companyId, request.machineId);
			throw error;
		}
	}
	memberActPeer(request: CloudMemberMachineActPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineAct> {
		return this.#memberActServe(request.actionId, request.action, signal, true);
	}
	async #memberActServe(actionId: string, action: MachineScreenAction, signal: AbortSignal, localOnly: boolean): Promise<CloudMemberMachineAct> {
		const authority = await authorizeMemberMachineAct(this.#options.control,
			{ actionId, action, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
		if (authority.served) {
			if (!this.#options.memberActLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.memberActLocal(authority, action, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		return (await this.#memberPeer(peer)).memberAct({ actionId, action }, signal);
	}
	async memberStart(request: CloudMemberMachineStartRequest, signal: AbortSignal): Promise<CloudMemberMachineStart> {
		if (!this.#options.memberStartBegin) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
		const begun = await this.#options.memberStartBegin(request.token, { companyId: request.companyId,
			machineId: request.machineId, ...(request.open === undefined ? {} : { open: request.open }) }, signal);
		return this.#memberStartServe(begun.startId, signal, false);
	}
	memberStartPeer(request: CloudMemberMachineStartPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineStart> {
		return this.#memberStartServe(request.startId, signal, true);
	}
	async #memberStartServe(startId: string, signal: AbortSignal, localOnly: boolean): Promise<CloudMemberMachineStart> {
		const authority = await authorizeMemberMachineStart(this.#options.control,
			{ startId, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
		if (authority.served) {
			if (!this.#options.memberStartLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			return this.#options.memberStartLocal(authority, signal);
		}
		if (localOnly) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		const peer = this.#peerFor(authority.executorOwner, authority.providerId);
		return (await this.#memberPeer(peer)).memberStart({ startId }, signal);
	}
	async memberPointer(request: CloudMemberMachinePointerRequest, signal: AbortSignal): Promise<CloudMemberMachinePointerAnswer> {
		if ("stream" in request) return this.#streamTicket(request);
		if ("begin" in request) {
			if (!this.#options.memberPointerBegin) throw new Error("MACHINE_COMMAND_ROUTE_UNAVAILABLE");
			const tokenSha256 = sha256(request.token);
			// WHY: Use monotonic performance.now() so NTP wall-clock jumps cannot disable rate limiting.
			const second = Math.floor(performance.now() / 1000);
			if (second !== this.#beginSecond) {
				this.#beginSecond = second;
				this.#begunInSecond = 0;
			}
			if (this.#beginsInFlight.size >= MEMBER_POINTER_BEGINS_IN_FLIGHT || this.#beginsInFlight.has(tokenSha256) ||
				this.#begunInSecond >= MEMBER_POINTER_BEGINS_PER_SECOND)
				throw new Error("MEMBER_POINTER_BUSY");
			this.#begunInSecond++;
			this.#beginsInFlight.add(tokenSha256);
			try {
				const passId = await this.#options.memberPointerBegin(request.token, { companyId: request.companyId,
					machineId: request.machineId, hold: request.begin }, signal);
				const askedAt = performance.now();
				const authority = await authorizeMemberMachinePointer(this.#options.control,
					{ passId, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
				if (authority.machineId !== request.machineId) throw new Error("MEMBER_POINTER_AUTHORITY_INVALID");
				const epoch = "epoch" in request.begin ? request.begin.epoch : null;
				const kept = this.#keepPointer(authority, request.companyId, tokenSha256, askedAt, epoch);
				const remaining = Math.floor(kept.until - performance.now());
				if (remaining < 1) {
					this.#deletePointer(authority.passId);
					throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
				}
				if (request.withStreamTicket === true) {
					if (typeof request.origin !== "string" || !request.origin)
						throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
					const minted = this.#mintStreamTicket(kept, request.companyId, request.machineId, request.begin, request.origin);
					return { pass: passId, milliseconds: remaining, ticket: minted.ticket, seconds: minted.seconds };
				}
				return { pass: passId, milliseconds: remaining };
			} finally {
				this.#beginsInFlight.delete(tokenSha256);
			}
		}
		const kept = this.#pointerPass(request.pass);
		if (!kept || kept.tokenSha256 !== sha256(request.token) || kept.companyId !== request.companyId ||
			kept.authority.machineId !== request.machineId)
			throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
		if (!admitMove(kept)) return { moved: false };
		if (kept.authority.served) return this.#pointerLocal(kept, request.x, request.y, signal);
		const peer = this.#peerFor(kept.authority.executorOwner, kept.authority.providerId);
		try {
			return await (await this.#memberPeer(peer)).memberPointer({ passId: request.pass, x: request.x, y: request.y }, signal);
		} catch (error) {
			if (error instanceof CloudMemberMachinePointerRefusal) this.#deletePointer(request.pass);
			throw error;
		}
	}
	async memberPointerPeer(request: CloudMemberMachinePointerPeerRequest, signal: AbortSignal): Promise<CloudMemberMachinePointerMove> {
		let kept = this.#pointerPass(request.passId);
		if (!kept) {
			const askedAt = performance.now();
			const authority = await authorizeMemberMachinePointer(this.#options.control,
				{ passId: request.passId, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
			if (!authority.served) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
			kept = this.#keepPointer(authority, null, null, askedAt, null);
		}
		if (!admitMove(kept)) return { moved: false };
		return this.#pointerLocal(kept, request.x, request.y, signal);
	}
	async #pointerLocal(kept: MemberPointerPass, x: number, y: number, signal: AbortSignal): Promise<CloudMemberMachinePointerMove> {
		if (!this.#options.memberPointerLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		try {
			return await this.#options.memberPointerLocal(kept.authority, x, y, signal);
		} catch (error) {
			if (error instanceof CloudMemberMachinePointerRefusal) this.#deletePointer(kept.authority.passId);
			throw error;
		}
	}
	#streamTicket(request: Extract<CloudMemberMachinePointerRequest, { stream: unknown }>): { ticket: string; seconds: number } {
		const kept = this.#pointerPass(request.stream.pass);
		const hold = request.stream.hold;
		const isPrivate = "epoch" in hold;
		if (!kept || kept.tokenSha256 !== sha256(request.token) || kept.companyId !== request.companyId ||
			kept.authority.machineId !== request.machineId || kept.authority.private !== isPrivate ||
			kept.authority.generation !== (isPrivate ? hold.seat : hold.generation) ||
			(isPrivate && kept.epoch !== hold.epoch))
			throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
		return this.#mintStreamTicket(kept, request.companyId, request.machineId, hold, request.origin);
	}
	#mintStreamTicket(
		kept: MemberPointerPass,
		companyId: string,
		machineId: string,
		hold: { readonly generation: number } | { readonly epoch: number; readonly seat: number },
		origin: string,
	): { ticket: string; seconds: number } {
		const isPrivate = "epoch" in hold;
		const now = performance.now();
		for (const [ticket, asked] of this.#streamTickets) {
			if (asked.until > now) break;
			this.#streamTickets.delete(ticket);
		}
		while (this.#streamTickets.size >= MEMBER_STREAM_TICKETS) {
			const oldest = this.#streamTickets.keys().next().value;
			if (oldest === undefined) break;
			this.#streamTickets.delete(oldest);
		}
		const ticket = randomBytes(32).toString("base64url");
		this.#streamTickets.set(ticket, {
			until: now + MEMBER_STREAM_TICKET_MS, origin, tokenSha256: kept.tokenSha256 as string,
			companyId, machineId, userId: kept.authority.userId, private: isPrivate,
			generation: kept.authority.generation, epoch: "epoch" in hold ? hold.epoch : null,
		});
		return { ticket, seconds: MEMBER_STREAM_TICKET_MS / 1000 };
	}
	#revokeMachinePasses(tokenSha256: string, companyId: string, machineId: string): void {
		const bucket = this.#pointersByMachine.get(pointerMachineKey(tokenSha256, companyId, machineId));
		if (!bucket) return;
		for (const kept of bucket) this.#deletePointer(kept.authority.passId);
	}
	admitMemberStream(ticket: string, origin: string): CloudMemberMachineStreamRun | null {
		const asked = this.#streamTickets.get(ticket);
		this.#streamTickets.delete(ticket);
		if (!asked || asked.until <= performance.now() || asked.origin !== origin) return null;
		if (
			(this.#openStreamsByUser.get(asked.userId) ?? 0) >= MEMBER_STREAMS_PER_MEMBER ||
			(this.#openStreamsByMachine.get(asked.machineId) ?? 0) >= MEMBER_STREAMS_PER_MACHINE
		)
			return null;
		const opened = { userId: asked.userId, machineId: asked.machineId };
		this.#addOpenStream(opened);
		let ran = false;
		const unused = globalThis.setTimeout(() => {
			if (!ran) this.#removeOpenStream(opened);
		}, 10_000);
		unused.unref?.();
		return async (sink, signal) => {
			globalThis.clearTimeout(unused);
			// WHY: If the 10s admission timeout already reclaimed this slot, refuse late execution so concurrency limits cannot be bypassed.
			if (!this.#streamsOpen.has(opened)) return "STREAM_UNAVAILABLE";
			ran = true;
			const stop = new AbortController();
			let lapsed = false;
			const forward = (): void => stop.abort(signal.reason);
			if (signal.aborted) forward();
			else signal.addEventListener("abort", forward, { once: true });
			const watch = globalThis.setInterval(() => {
				if (!this.#streamPass(asked)) {
					lapsed = true;
					stop.abort();
				}
			}, MEMBER_STREAM_PASS_CHECK_MS);
			watch.unref?.();
			try {
				if (signal.aborted) return "closed";
				const pass = this.#streamPass(asked);
				if (!pass) return "POINTER_PASS_ENDED";
				let reason: string;
				if (pass.authority.served) {
					if (!this.#options.memberStreamLocal) return "STREAM_UNAVAILABLE";
					reason = await this.#options.memberStreamLocal({ placementId: pass.authority.placementId,
						bootId: pass.authority.bootId, userId: asked.userId, generation: asked.generation, epoch: asked.epoch }, sink, stop.signal);
				} else {
					const peer = this.#findPeer(pass.authority.executorOwner, pass.authority.providerId);
					if (!peer) return "STREAM_UNAVAILABLE";
					reason = await (await this.#memberPeer(peer))
						.memberStream({ passId: pass.authority.passId, epoch: asked.epoch }, sink, stop.signal);
				}
				return lapsed ? "POINTER_PASS_ENDED" : reason;
			} finally {
				globalThis.clearInterval(watch);
				signal.removeEventListener("abort", forward);
				this.#removeOpenStream(opened);
			}
		};
	}
	async memberStreamPeer(request: CloudMemberMachineStreamPeerRequest, sink: CloudMemberMachineStreamSink,
		signal: AbortSignal): Promise<string> {
		const askedAt = performance.now();
		const authority = await authorizeMemberMachinePointer(this.#options.control,
			{ passId: request.passId, owner: this.#options.owner, providerId: this.#options.providerId }, signal);
		if (!authority.served || !this.#options.memberStreamLocal) throw new Error("MACHINE_COMMAND_WRONG_EXECUTOR");
		if ((request.epoch !== null) !== authority.private) throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
		if (authority.milliseconds <= 0 || askedAt + authority.milliseconds <= performance.now())
			throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
		// WHY: Flush HTTP 200 headers as soon as the pass is authorized so peer connect timeouts do not trip on slow desktop startup or pending cycles.
		sink.ready?.();
		return this.#options.memberStreamLocal({ placementId: authority.placementId, bootId: authority.bootId,
			userId: authority.userId, generation: authority.generation, epoch: request.epoch }, sink, signal);
	}
	#deletePointer(passId: string): void {
		const kept = this.#pointers.get(passId);
		if (!kept) return;
		this.#pointers.delete(passId);
		if (kept.tokenSha256 !== null && kept.companyId !== null) {
			const holdKey = pointerHoldKey(
				kept.tokenSha256,
				kept.companyId,
				kept.authority.machineId,
				kept.authority.private,
				kept.authority.generation,
			);
			const holdBucket = this.#pointersByHold.get(holdKey);
			if (holdBucket) {
				holdBucket.delete(kept);
				if (holdBucket.size === 0) this.#pointersByHold.delete(holdKey);
			}
			const machineKey = pointerMachineKey(kept.tokenSha256, kept.companyId, kept.authority.machineId);
			const machineBucket = this.#pointersByMachine.get(machineKey);
			if (machineBucket) {
				machineBucket.delete(kept);
				if (machineBucket.size === 0) this.#pointersByMachine.delete(machineKey);
			}
		}
	}
	#streamPass(asked: MemberStreamTicket): MemberPointerPass | undefined {
		const key = pointerHoldKey(asked.tokenSha256, asked.companyId, asked.machineId, asked.private, asked.generation);
		const bucket = this.#pointersByHold.get(key);
		if (!bucket) return undefined;
		const now = performance.now();
		let newest: MemberPointerPass | undefined;
		for (const kept of bucket) {
			if (kept.until <= now) {
				this.#deletePointer(kept.authority.passId);
				continue;
			}
			if (asked.private && kept.epoch !== asked.epoch) continue;
			if (!newest || kept.until > newest.until) newest = kept;
		}
		return newest;
	}
	#pointerPass(passId: string): MemberPointerPass | undefined {
		const kept = this.#pointers.get(passId);
		if (kept && kept.until <= performance.now()) {
			this.#deletePointer(passId);
			return undefined;
		}
		return kept;
	}
	#keepPointer(authority: MemberMachinePointerAuthority, companyId: string | null, tokenSha256: string | null,
		askedAt: number, epoch: number | null): MemberPointerPass {
		const now = performance.now();
		const until = askedAt + authority.milliseconds;
		if (authority.milliseconds <= 0 || until <= now) throw new CloudMemberMachinePointerRefusal("POINTER_PASS_ENDED");
		if (this.#pointers.has(authority.passId)) this.#deletePointer(authority.passId);
		// WHY: Prune expired entries lazily from the map head in O(1) amortized time, sweeping fully only at capacity.
		for (const [passId, kept] of this.#pointers) {
			if (kept.until > now) break;
			this.#deletePointer(passId);
		}
		if (this.#pointers.size >= MEMBER_POINTER_PASSES) {
			for (const [passId, kept] of this.#pointers) if (kept.until <= now) this.#deletePointer(passId);
		}
		while (this.#pointers.size >= MEMBER_POINTER_PASSES) {
			const oldest = this.#pointers.keys().next().value;
			if (oldest === undefined) break;
			this.#deletePointer(oldest);
		}
		const kept: MemberPointerPass = { authority, companyId, tokenSha256, epoch, until, second: now, moves: 0 };
		this.#pointers.set(authority.passId, kept);
		if (tokenSha256 !== null && companyId !== null) {
			const holdKey = pointerHoldKey(tokenSha256, companyId, authority.machineId, authority.private, authority.generation);
			let holdBucket = this.#pointersByHold.get(holdKey);
			if (!holdBucket) {
				holdBucket = new Set();
				this.#pointersByHold.set(holdKey, holdBucket);
			}
			holdBucket.add(kept);
			const machineKey = pointerMachineKey(tokenSha256, companyId, authority.machineId);
			let machineBucket = this.#pointersByMachine.get(machineKey);
			if (!machineBucket) {
				machineBucket = new Set();
				this.#pointersByMachine.set(machineKey, machineBucket);
			}
			machineBucket.add(kept);
		}
		return kept;
	}
}

function admitMove(kept: MemberPointerPass): boolean {
	const now = performance.now();
	if (now - kept.second >= 1000) {
		kept.second = now;
		kept.moves = 0;
	}
	kept.moves++;
	return kept.moves <= MEMBER_POINTER_MOVES_PER_SECOND;
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

export function localMachineWake(host: {
	wake(): void;
	changed(machineId: string, signal: AbortSignal): Promise<boolean>;
}): (machineId: string, wait: boolean, signal: AbortSignal) => Promise<boolean> {
	return async (machineId, wait, signal) => {
		if (wait) return host.changed(machineId, signal);
		host.wake();
		return false;
	};
}

export function localMachineCodingValue(host: {
	codingValue(run: CompanyMachineCodingValue, signal: AbortSignal): Promise<CompanyMachineCodingValueOutcome>;
}): (authority: MachineCodingValueAuthority, signal: AbortSignal) => Promise<CloudMachineCodingValueAnswer> {
	return async (authority, signal) => {
		const outcome = await host.codingValue({ placementId: authority.placementId, bootId: authority.bootId,
			receiptId: authority.receiptId, target: authority.target, desktopGeneration: authority.desktopGeneration }, signal);
		if ("refused" in outcome) {
			if (isCloudMachineCodingValueRefusal(outcome.refused)) throw new CloudMachineCodingValueRefusal(outcome.refused);
			throw new Error("MACHINE_CODING_VALUE_FAILED");
		}
		return { schema: CLOUD_MACHINE_CODING_VALUE_SCHEMA, commandId: authority.receiptId, box: outcome.box };
	};
}

export function localMachineAccountFill(
	host: {
		accountFill(run: CompanyMachineAccountFill, seal: CompanyMachineAccountFillSeal, signal: AbortSignal): Promise<CompanyMachineAccountFillOutcome>;
	},
	vault: { seal(request: MachineAccountFillSealRequest, signal: AbortSignal): ReturnType<CompanyMachineAccountFillSeal> },
): (request: CloudMachineAccountFillHttpRequest, authority: MachineAccountFillAuthority, signal: AbortSignal) => Promise<CloudMachineAccountFillAnswer> {
	return async (request, authority, signal) => {
		const outcome = await host.accountFill({ placementId: authority.placementId, bootId: authority.bootId,
			receiptId: authority.receiptId, desktopGeneration: authority.desktopGeneration, target: authority.target },
		(publicKey, sealSignal) => vault.seal({ companyId: authority.companyId, binding: request.binding, receiptId: authority.receiptId,
			idempotencyKey: request.input.idempotencyKey, envelope: request.input.envelope, placementId: authority.placementId,
			bootId: authority.bootId, fillPublicKey: publicKey }, sealSignal), signal);
		if ("vaultRefused" in outcome) throw new CloudMachineAccountFillRefusal("VAULT_REFUSED", outcome.vaultRefused.message);
		if ("refused" in outcome) {
			if (isCloudMachineAccountFillRefusal(outcome.refused)) throw new CloudMachineAccountFillRefusal(outcome.refused);
			throw new Error("MACHINE_ACCOUNT_FILL_FAILED");
		}
		return { schema: CLOUD_MACHINE_ACCOUNT_FILL_SCHEMA, commandId: authority.receiptId, filled: true };
	};
}

export function localMachineCodingValueClear(host: {
	clearClipboard(run: CompanyMachineClipboardClear, signal: AbortSignal): Promise<CompanyMachineClipboardCleared>;
}): (authority: MachineCodingValueClear, signal: AbortSignal) => Promise<void> {
	return async (authority, signal) => {
		const outcome = await host.clearClipboard({ placementId: authority.placementId, bootId: authority.bootId,
			desktopGeneration: authority.desktopGeneration }, signal);
		if ("refused" in outcome) throw new CloudMachineCodingValueRefusal(outcome.refused);
	};
}

export function localMachineScreen(host: {
	screen(run: CompanyMachineScreen, signal: AbortSignal): Promise<CompanyMachineScreenOutcome>;
}): (authority: MachineScreenAuthority, signal: AbortSignal) => Promise<CloudMachineScreenAnswer> {
	return async (authority, signal) => {
		const outcome = await host.screen({ placementId: authority.placementId, bootId: authority.bootId, runId: authority.runId,
			request: { schema: MACHINE_SCREEN_REQUEST_SCHEMA, receiptId: authority.receiptId, action: authority.action,
				settleMs: authority.settleMs, look: authority.look }, desktopGeneration: authority.desktopGeneration,
			clearClipboard: authority.clipboardClear }, signal);
		if ("refused" in outcome) {
			if (isCloudMachineScreenRefusal(outcome.refused)) throw new CloudMachineScreenRefusal(outcome.refused);
			throw new Error("MACHINE_SCREEN_FAILED");
		}
		return { schema: CLOUD_MACHINE_SCREEN_SCHEMA, commandId: authority.receiptId, header: parseMachineScreenHeader(outcome.header),
			png: outcome.png ? outcome.png.toString("base64") : null, ...(outcome.heldBack !== undefined ? { heldBack: outcome.heldBack } : {}),
			...(authority.memberTouched
				? { memberTouched: { name: authority.memberTouched.name, secondsAgo: authority.memberTouched.secondsAgo } }
				: {}) };
	};
}

export function localMemberMachineScreen(host: {
	memberLook(look: CompanyMachineMemberLook, signal: AbortSignal): Promise<CompanyMachineMemberLookOutcome>;
}): (authority: MemberMachineScreenAuthority, etag: string | null, signal: AbortSignal) => Promise<CloudMemberMachineScreen> {
	return async (authority, etag, signal) => {
		const outcome = await host.memberLook({ placementId: authority.placementId, bootId: authority.bootId,
			userId: authority.userId, keepDesktop: authority.keepDesktop, desktopGeneration: authority.desktopGeneration }, signal);
		if ("refused" in outcome) throw new CloudMemberMachineScreenRefusal(outcome.refused);
		if ("held" in outcome) throw new CloudMemberMachineScreenRefusal(outcome.held === "hidden" ? "SCREEN_HIDDEN" : "SCREEN_HELD");
		return { etag: outcome.etag, png: outcome.etag === etag ? null : outcome.png };
	};
}

export function localMemberMachineAct(host: {
	memberAct(act: CompanyMachineMemberAct, signal: AbortSignal): Promise<CompanyMachineMemberActOutcome>;
}): (authority: MemberMachineActAuthority, action: MachineScreenAction, signal: AbortSignal) => Promise<CloudMemberMachineAct> {
	return async (authority, action, signal) => {
		const outcome = await host.memberAct({ placementId: authority.placementId, bootId: authority.bootId,
			actionId: authority.actionId, action: { ...action }, seat: authority.seat, userId: authority.userId,
			...(authority.shared ? { shared: true } : {}) }, signal);
		if ("refused" in outcome) {
			if (isCloudMemberMachineActRefusal(outcome.refused)) throw new CloudMemberMachineActRefusal(outcome.refused);
			throw new Error("MEMBER_MACHINE_ACT_FAILED");
		}
		return { exitCode: outcome.done.exitCode };
	};
}

export function localMemberMachineStart(host: {
	memberStart(start: CompanyMachineMemberStart, signal: AbortSignal): Promise<CompanyMachineMemberStartOutcome>;
}): (authority: MemberMachineStartAuthority, signal: AbortSignal) => Promise<CloudMemberMachineStart> {
	return async (authority, signal) => {
		const outcome = await host.memberStart({ placementId: authority.placementId, bootId: authority.bootId,
			startId: authority.startId, ...(authority.open === undefined ? {} : { open: authority.open }) }, signal);
		if ("refused" in outcome) {
			if (isCloudMemberMachineStartRefusal(outcome.refused)) throw new CloudMemberMachineStartRefusal(outcome.refused);
			throw new Error("MEMBER_MACHINE_START_FAILED");
		}
		return { outcome: outcome.outcome };
	};
}

export function localMemberMachinePointer(host: {
	memberPointer(move: CompanyMachineMemberPointer): CompanyMachineMemberPointerOutcome;
}): (authority: MemberMachinePointerAuthority, x: number, y: number, signal: AbortSignal) => Promise<CloudMemberMachinePointerMove> {
	return async (authority, x, y) => {
		const outcome = host.memberPointer({ placementId: authority.placementId, bootId: authority.bootId,
			userId: authority.userId, generation: authority.generation, private: authority.private, x, y });
		if ("refused" in outcome) {
			if (isCloudMemberMachinePointerRefusal(outcome.refused)) throw new CloudMemberMachinePointerRefusal(outcome.refused);
			throw new Error("MEMBER_MACHINE_POINTER_FAILED");
		}
		return { moved: outcome.moved };
	};
}

export function localMemberMachineStream(host: {
	memberStream(stream: CompanyMachineMemberStream, sink: CloudMemberMachineStreamSink, signal: AbortSignal): Promise<string>;
}): (stream: CompanyMachineMemberStream, sink: CloudMemberMachineStreamSink, signal: AbortSignal) => Promise<string> {
	return (stream, sink, signal) => host.memberStream(stream, sink, signal);
}

export function localMachineApp(host: {
	appStart(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppStartRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppStartResult>;
	appStop(authority: CompanyMachineAppAuthority, slug: string, signal: AbortSignal): Promise<CompanyMachineAppStopResult>;
	appHealth(
		authority: CompanyMachineAppAuthority,
		slug: string,
		signal: AbortSignal,
	): Promise<CompanyMachineAppHealthResult>;
	appReload(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppReloadRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppReloadResult>;
	appLogs(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppLogsRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppLogsResult>;
}): (
	request: CloudMachineAppHttpRequest,
	authority: MachineAppAuthority,
	signal: AbortSignal,
) => Promise<CloudMachineAppAnswer> {
	return async (request, authority, signal) => {
		const target: CompanyMachineAppAuthority = {
			machineId: authority.machineId,
			placementId: authority.placementId,
			bootId: authority.bootId,
			runId: authority.runId,
		};
		const inp = request.input;
		try {
			if (inp.op === "start") return await host.appStart(target, inp, signal);
			if (inp.op === "stop") return await host.appStop(target, inp.slug, signal);
			if (inp.op === "health") return await host.appHealth(target, inp.slug, signal);
			if (inp.op === "reload") return await host.appReload(target, inp, signal);
			return await host.appLogs(target, inp, signal);
		} catch (error) {
			if (error instanceof Error && isCloudMachineAppRefusal(error.message))
				throw new CloudMachineAppRefusal(error.message);
			throw error;
		}
	};
}

export function machineCommandRoutes(
	router: MachineCommandRouter,
	control: MachineCommandRouterOptions["control"],
	localOnly: boolean,
): {
	authorize(request: CloudMachineCommandHttpRequest, signal: AbortSignal): Promise<MachineCommandAuthority>;
	execute(request: CloudMachineCommandHttpRequest, signal: AbortSignal): Promise<CloudMachineCommandReceipt>;
	wake(request: CloudMachineWakeHttpRequest, signal: AbortSignal): Promise<boolean>;
	codingValue(request: CloudMachineCodingValueHttpRequest, signal: AbortSignal): Promise<CloudMachineCodingValueAnswer>;
	accountFill(request: CloudMachineAccountFillHttpRequest, signal: AbortSignal): Promise<CloudMachineAccountFillAnswer>;
	screen(request: CloudMachineScreenHttpRequest, signal: AbortSignal): Promise<CloudMachineScreenAnswer>;
	app(request: CloudMachineAppHttpRequest, signal: AbortSignal): Promise<CloudMachineAppAnswer>;
	memberScreen?(request: CloudMemberMachineScreenPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineScreen>;
	memberAct?(request: CloudMemberMachineActPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineAct>;
	memberStart?(request: CloudMemberMachineStartPeerRequest, signal: AbortSignal): Promise<CloudMemberMachineStart>;
	memberPointer?(request: CloudMemberMachinePointerPeerRequest, signal: AbortSignal): Promise<CloudMemberMachinePointerMove>;
	memberStream?(request: CloudMemberMachineStreamPeerRequest, sink: CloudMemberMachineStreamSink, signal: AbortSignal): Promise<string>;
} {
	const authorized = new WeakMap<CloudMachineCommandHttpRequest, MachineCommandAuthority>();
	const seen = new WeakSet<CloudMachineCommandHttpRequest>();
	return {
		authorize: async (request, signal) => {
			const authority = await authorizeMachineCommand(control, request, signal);
			if (!seen.has(request)) {
				seen.add(request);
				authorized.set(request, authority);
			}
			return authority;
		},
		execute: (request, signal) => {
			const pre = authorized.get(request);
			if (pre) authorized.delete(request);
			return router.execute(request, signal, localOnly, pre);
		},
		wake: (request, signal) => router.wake(request, signal, localOnly),
		codingValue: (request, signal) => router.codingValue(request, signal, localOnly),
		accountFill: (request, signal) => router.accountFill(request, signal, localOnly),
		screen: (request, signal) => router.screen(request, signal, localOnly),
		app: (request, signal) => router.app(request, signal, localOnly),
		...(localOnly ? { memberScreen: (request: CloudMemberMachineScreenPeerRequest, signal: AbortSignal) => router.memberScreenPeer(request, signal) } : {}),
		...(localOnly ? { memberAct: (request: CloudMemberMachineActPeerRequest, signal: AbortSignal) => router.memberActPeer(request, signal) } : {}),
		...(localOnly ? { memberStart: (request: CloudMemberMachineStartPeerRequest, signal: AbortSignal) => router.memberStartPeer(request, signal) } : {}),
		...(localOnly ? { memberPointer: (request: CloudMemberMachinePointerPeerRequest, signal: AbortSignal) => router.memberPointerPeer(request, signal) } : {}),
		...(localOnly ? { memberStream: (request: CloudMemberMachineStreamPeerRequest, sink: CloudMemberMachineStreamSink,
			signal: AbortSignal) => router.memberStreamPeer(request, sink, signal) } : {}),
	};
}
