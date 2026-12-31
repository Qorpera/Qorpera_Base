#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { withAbortScopes } from "./abort-scope.ts";
import { BankSummaryWriter } from "./bank-summary-files.ts";
import { CodingResultsWriter } from "./coding-results-files.ts";
import { CompanyFolderCreator } from "./company-folder-creation.ts";
import { ConnectionFileWriter } from "./connection-files.ts";
import { DigitalPostLetterWriter } from "./digital-post-files.ts";
import { ObjectGatewayFolderGc } from "./folder-gc.ts";
import { createGatewaySignalHandler } from "./gateway-stop.ts";
import { ObjectGatewayJournal } from "./journal.ts";
import { createSerialGate, startGatewayMaintenance } from "./maintenance.ts";
import { SupabaseMemberCompanyAuthority } from "./member-company-authority.ts";
import { MemberCompanyObservations } from "./member-observability.ts";
import { MemoryMessageEraser } from "./memory-message-eraser.ts";
import { FileSystemObjectStore, resolveObjectStoreLanes } from "./object-store.ts";
import { RealtimeTopicSubscriber } from "./realtime-wake.ts";
import { ObjectGatewayReplication } from "./replication.ts";
import { createObjectGatewayHandler } from "./service.ts";
import { SupabaseObjectAuthority } from "./supabase-authority.ts";
import { createHttpsCaFetch } from "./supabase-transport.ts";
import { SurfaceFolderWorker } from "./surface-folder-worker.ts";

function required(environment: NodeJS.ProcessEnv, name: string): string {
	const value = environment[name]?.trim();
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function port(environment: NodeJS.ProcessEnv): number {
	const value = Number(environment.QORPERA_OBJECT_GATEWAY_PORT ?? "8090");
	if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
		throw new Error("QORPERA_OBJECT_GATEWAY_PORT is invalid");
	}
	return value;
}

const supabaseUrl = required(process.env, "QORPERA_SUPABASE_URL");
const supabasePublishableKey = required(process.env, "QORPERA_SUPABASE_PUBLISHABLE_KEY");
const supabaseSecretKey = required(process.env, "QORPERA_SUPABASE_SECRET_KEY");
const supabaseCaPath = process.env.QORPERA_SUPABASE_CA_FILE?.trim();
const supabaseCa = supabaseCaPath ? readFileSync(supabaseCaPath, "utf8").trim() : undefined;
const supabaseTransport = supabaseCa !== undefined ? createHttpsCaFetch(supabaseCa) : undefined;

const createMemberAuthority = (requestTimeoutMs?: number): SupabaseMemberCompanyAuthority =>
	new SupabaseMemberCompanyAuthority({
		projectUrl: supabaseUrl,
		publishableKey: supabasePublishableKey,
		secretKey: supabaseSecretKey,
		...(supabaseTransport ? { fetch: supabaseTransport.fetch } : {}),
		...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
	});

const authority = new SupabaseObjectAuthority({
	projectUrl: supabaseUrl,
	publishableKey: supabasePublishableKey,
	secretKey: supabaseSecretKey,
	...(supabaseTransport ? { fetch: supabaseTransport.fetch } : {}),
});
const store = new FileSystemObjectStore(
	resolve(required(process.env, "QORPERA_OBJECT_GATEWAY_STORAGE_ROOT")),
	undefined,
	undefined,
	resolveObjectStoreLanes(process.env),
);
const journal = new ObjectGatewayJournal(required(process.env, "QORPERA_OBJECT_GATEWAY_STATE_ROOT"));
const maintenanceNasGate = createSerialGate();
let triggerReconcile: (() => void) | undefined;
const replication = new ObjectGatewayReplication(journal, store, authority, undefined, maintenanceNasGate, {
	onPendingPressure: () => triggerReconcile?.(),
});
const folderGc = new ObjectGatewayFolderGc(store, replication, authority, Date.now, maintenanceNasGate);
const memberAuthority = createMemberAuthority();
const connectionFiles =
	process.env.QORPERA_CONNECTION_FILE_WRITER === "1"
		? new ConnectionFileWriter({
				workerId: process.env.QORPERA_CONNECTION_FILE_WORKER_ID?.trim() || randomUUID(),
				authority: createMemberAuthority(),
				store,
				replication,
				readFallback: (profileId, sha256) => authority.readLegacyObject(profileId, sha256),
			})
		: undefined;
const codingResults =
	process.env.QORPERA_CODING_RESULTS_WRITER === "1"
		? new CodingResultsWriter({
				workerId: process.env.QORPERA_CODING_RESULTS_WORKER_ID?.trim() || randomUUID(),
				authority: createMemberAuthority(),
				store,
				replication,
			})
		: undefined;
const bankSummaries =
	process.env.QORPERA_BANK_SUMMARY_WRITER === "1"
		? new BankSummaryWriter({
				workerId: process.env.QORPERA_BANK_SUMMARY_WORKER_ID?.trim() || randomUUID(),
				authority: createMemberAuthority(),
				store,
				replication,
			})
		: undefined;
const digitalPostLetters =
	process.env.QORPERA_DIGITAL_POST_WRITER === "1"
		? new DigitalPostLetterWriter({
				workerId: process.env.QORPERA_DIGITAL_POST_WORKER_ID?.trim() || randomUUID(),
				authority: createMemberAuthority(),
				store,
				replication,
			})
		: undefined;
const memoryErase =
	process.env.QORPERA_MEMORY_MESSAGE_ERASER === "1"
		? new MemoryMessageEraser({
				authority: createMemberAuthority(),
				store,
				replication,
			})
		: undefined;
const companyCreation =
	process.env.QORPERA_COMPANY_FOLDER_CREATOR === "1"
		? new CompanyFolderCreator({
				workerId: process.env.QORPERA_COMPANY_FOLDER_CREATOR_WORKER_ID?.trim() || randomUUID(),
				authority: createMemberAuthority(30_000),
				store,
				replication,
				surfaceFirst: process.env.QORPERA_SURFACE_FIRST === "1",
			})
		: undefined;
const surfaceFolderWorker =
	process.env.QORPERA_SURFACE_FOLDER_WRITER === "1"
		? new SurfaceFolderWorker({
				authority: createMemberAuthority(20_000),
				store,
				replication,
				readFallback: (profileId, sha256) => authority.readLegacyObject(profileId, sha256),
			})
		: undefined;
const handler = createObjectGatewayHandler({
	store,
	authority,
	controlToken: required(process.env, "QORPERA_OBJECT_GATEWAY_CONTROL_TOKEN"),
	replication,
	folderGc,
	memberFolderObjects: authority,
	memberFolderCommits: createMemberAuthority(15_000),
	memberFolderFollowUps: createMemberAuthority(3_000),
	memberObservations: new MemberCompanyObservations(),
	memberClientOrigins: JSON.parse(process.env.QORPERA_MEMBER_CLIENT_ORIGINS ?? "[]"),
	...(process.env.QORPERA_MEMBER_COMPANY_FILES === "1" ? { memberFiles: memberAuthority } : {}),
	...(process.env.QORPERA_OBJECT_GATEWAY_NATIVE_TOKEN
		? {
				nativeObjects: {
					token: required(process.env, "QORPERA_OBJECT_GATEWAY_NATIVE_TOKEN"),
					folder: authority,
				},
			}
		: {}),
	...(process.env.QORPERA_OBJECT_GATEWAY_FOLDER_SERVICE_TOKEN
		? {
				folderServiceObjects: {
					token: required(process.env, "QORPERA_OBJECT_GATEWAY_FOLDER_SERVICE_TOKEN"),
					authority,
				},
			}
		: {}),
	...(process.env.QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN
		? {
				mailObjects: { token: required(process.env, "QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN"), authority },
			}
		: {}),
});

{
	const host = process.env.QORPERA_OBJECT_GATEWAY_HOST?.trim() || "127.0.0.1";
	const server = createServer({ requestTimeout: 35_000, headersTimeout: 10_000 }, handler);
	const maintenance = startGatewayMaintenance({
		probeAuthority: () => authority.probeHealth(),
		probeStore: () => store.probe(),
		recoverGc: () => folderGc.recover(),
		reconcile: () => replication.reconcile(),
		nasGate: maintenanceNasGate,
		onProbeError: () => {
			process.stderr.write("Object gateway health probe requires operator attention\n");
		},
		onMaintainError: () => {
			process.stderr.write("Object gateway maintenance requires operator attention\n");
		},
	});
	triggerReconcile = () => {
		void maintenance.maintain();
	};
	let writingLines = false;
	const storedLineWrites = setInterval(() => {
		if (writingLines) return;
		writingLines = true;
		void replication
			.flushStoredLines()
			.catch(() => process.stderr.write("Object gateway audit lines require operator attention\n"))
			.finally(() => {
				writingLines = false;
			});
	}, 15_000);
	let stopping = false;
	const shutdown = new AbortController();

	const startWakeableLoop = (options: {
		readonly enabled: boolean;
		readonly intervalMs: number;
		readonly timeoutMs: number;
		readonly errorMessage: string;
		readonly run: (signal: AbortSignal) => Promise<unknown>;
	}): { readonly wake: () => void; readonly stop: () => void } => {
		if (!options.enabled) return { wake: () => undefined, stop: () => undefined };
		let running = false;
		let again = false;
		const runLoop = async (requeueOnBusy: boolean): Promise<void> => {
			if (stopping) return;
			if (running) {
				if (requeueOnBusy) again = true;
				return;
			}
			running = true;
			try {
				do {
					again = false;
					await withAbortScopes([shutdown.signal], options.run, options.timeoutMs);
				} while (again && !stopping);
			} catch {
				if (!shutdown.signal.aborted) process.stderr.write(`${options.errorMessage}\n`);
			} finally {
				running = false;
			}
		};
		const timer = setInterval(() => {
			void runLoop(false);
		}, options.intervalMs);
		return {
			wake: () => {
				void runLoop(true);
			},
			stop: () => clearInterval(timer),
		};
	};

	const connectionFileLoop = startWakeableLoop({
		enabled: Boolean(connectionFiles),
		intervalMs: 15_000,
		timeoutMs: 60_000,
		errorMessage: "Connection file writer requires operator attention",
		run: (signal) => connectionFiles!.writeDue(10, signal),
	});
	const codingResultsLoop = startWakeableLoop({
		enabled: Boolean(codingResults),
		intervalMs: 5_000,
		timeoutMs: 30_000,
		errorMessage: "Coding results writer requires operator attention",
		run: (signal) => codingResults!.writeDue(10, signal),
	});
	const bankSummaryLoop = startWakeableLoop({
		enabled: Boolean(bankSummaries),
		intervalMs: 15_000,
		timeoutMs: 60_000,
		errorMessage: "Bank summary writer requires operator attention",
		run: (signal) => bankSummaries!.writeDue(10, signal),
	});
	const digitalPostLoop = startWakeableLoop({
		enabled: Boolean(digitalPostLetters),
		intervalMs: 15_000,
		timeoutMs: 120_000,
		errorMessage: "Digital Post letter writer requires operator attention",
		run: (signal) => digitalPostLetters!.writeDue(5, signal),
	});
	const memoryEraseLoop = startWakeableLoop({
		enabled: Boolean(memoryErase),
		intervalMs: 5_000,
		timeoutMs: 30_000,
		errorMessage: "Memory message eraser requires operator attention",
		run: (signal) => memoryErase!.eraseDue(10, signal),
	});
	const companyCreationLoop = startWakeableLoop({
		enabled: Boolean(companyCreation),
		intervalMs: 15_000,
		timeoutMs: 120_000,
		errorMessage: "Company creation worker requires operator attention",
		run: (signal) => companyCreation!.createDue(5, signal),
	});

	// WHY: Subscribe to service-role Realtime wakes so company creations, coding results, connection files, and folder surfaces drain immediately while keeping timers as backstops.
	const WAKE_TOPIC = "qorpera-object-gateway-wake";
	const hasWakeWorkers = Boolean(companyCreation || codingResults || connectionFiles || surfaceFolderWorker);
	const gatewayWake = hasWakeWorkers
		? new RealtimeTopicSubscriber({
				supabaseUrl,
				apiKey: supabaseSecretKey,
				...(supabaseCa !== undefined ? { ca: supabaseCa } : {}),
			})
		: undefined;

	let writingSurfaceFolders = false;
	let surfaceFolderAgain = false;
	let surfaceFolderBurst = 0;
	let surfaceFolderTimer: ReturnType<typeof setTimeout> | undefined;
	const SURFACE_FOLDER_IDLE_MS = 400;
	const SURFACE_FOLDER_JOINED_IDLE_MS = 5_000;
	const SURFACE_FOLDER_BURST_PAUSE_MS = 100;
	const SURFACE_FOLDER_ERROR_MS = 2_000;
	const scheduleSurfaceFolders = (delayMs: number): void => {
		if (!surfaceFolderWorker || stopping) return;
		if (surfaceFolderTimer) clearTimeout(surfaceFolderTimer);
		surfaceFolderTimer = setTimeout(() => {
			surfaceFolderTimer = undefined;
			void writeSurfaceFolders();
		}, delayMs);
		surfaceFolderTimer.unref?.();
	};
	const wakeSurfaceFolders = (): void => {
		if (!surfaceFolderWorker || stopping) return;
		if (writingSurfaceFolders) {
			surfaceFolderAgain = true;
			return;
		}
		scheduleSurfaceFolders(0);
	};
	const writeSurfaceFolders = async (): Promise<void> => {
		if (!surfaceFolderWorker || writingSurfaceFolders || stopping) return;
		writingSurfaceFolders = true;
		surfaceFolderAgain = false;
		let nextDelayMs = gatewayWake?.isJoined(WAKE_TOPIC) ? SURFACE_FOLDER_JOINED_IDLE_MS : SURFACE_FOLDER_IDLE_MS;
		try {
			const handled = await surfaceFolderWorker.processDue(8, shutdown.signal);
			if (handled > 0) {
				surfaceFolderBurst += 1;
				nextDelayMs = surfaceFolderBurst >= 4 ? SURFACE_FOLDER_BURST_PAUSE_MS : 0;
				if (surfaceFolderBurst >= 4) surfaceFolderBurst = 0;
			} else {
				surfaceFolderBurst = 0;
			}
		} catch {
			surfaceFolderBurst = 0;
			nextDelayMs = SURFACE_FOLDER_ERROR_MS;
			if (!shutdown.signal.aborted) process.stderr.write("Surface folder writer requires operator attention\n");
		} finally {
			const reDrain = surfaceFolderAgain;
			surfaceFolderAgain = false;
			writingSurfaceFolders = false;
			if (!stopping) scheduleSurfaceFolders(reDrain ? 0 : nextDelayMs);
		}
	};
	scheduleSurfaceFolders(SURFACE_FOLDER_IDLE_MS);

	gatewayWake?.subscribe(WAKE_TOPIC, (event) => {
		if (stopping) return;
		const kind = typeof event?.payload?.kind === "string" ? event.payload.kind : "all";
		if (kind === "company_creation" || kind === "all") companyCreationLoop.wake();
		if (kind === "coding_results" || kind === "all") codingResultsLoop.wake();
		if (kind === "connection_files" || kind === "all") connectionFileLoop.wake();
		if (kind === "surface_folder" || kind === "all") wakeSurfaceFolders();
	});

	server.listen(port(process.env), host, () => {
		process.stdout.write(`Qorpera object gateway listening on ${host}:${port(process.env)}\n`);
	});

	const onSignal = createGatewaySignalHandler({
		onFirstSignal: () => {
			stopping = true;
			triggerReconcile = undefined;
			shutdown.abort();
			gatewayWake?.close();
			maintenance.stop();
			clearInterval(storedLineWrites);
			connectionFileLoop.stop();
			codingResultsLoop.stop();
			bankSummaryLoop.stop();
			digitalPostLoop.stop();
			memoryEraseLoop.stop();
			companyCreationLoop.stop();
			if (surfaceFolderTimer) clearTimeout(surfaceFolderTimer);
			surfaceFolderTimer = undefined;
		},
		stop: {
			close: (done) =>
				server.close(() => {
					authority.close();
					supabaseTransport?.close();
					done();
				}),
			forceClose: () => server.closeAllConnections(),
			flush: () => replication.flushStoredLines(),
			say: (line) => process.stderr.write(line),
			exit: (code) => process.exit(code),
		},
	});
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.on(signal, onSignal);
	}
}
