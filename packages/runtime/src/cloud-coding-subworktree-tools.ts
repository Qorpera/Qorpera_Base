import { createHash } from "node:crypto";
import {
	CLOUD_CODING_COMMAND_PAGE_BYTES,
	type CloudCodingCommandReceipt,
	type CloudCodingCommandScope,
	type JsonValue,
	parseCloudCodingCommandRead,
	parseCloudCodingCommandReceipt,
} from "@qorpera/contracts";
import type { CloudCodingCommandGateway } from "./cloud-coding-command-tools.ts";
import { cloudControlPause } from "./cloud-control-errors.ts";
import { type CloudNativeToolIdentity, cloudToolRequest } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";

export const CODING_SUBWORKTREE_SCHEMA = "qorpera.coding-subworktree/v1";

const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const SLOT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const GIT_REF = /^(?!-)[A-Za-z0-9._/@^~-]{1,128}$/;
const PAYLOAD_PREFIX = "QORPERA_SUBWORKTREE:";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 100;
const MAX_POLL_MS = 500;
const CANCEL_ON_ABORT_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_PATCH_BYTES = 16 * 1024;

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function codingSubworktreeRoot(workerId: string): string {
	return `/tmp/qc-${workerId.replaceAll("-", "").slice(0, 12)}/subworktrees`;
}

export function codingSubworktreePath(workerId: string, name: string): string {
	return `${codingSubworktreeRoot(workerId)}/${name}`;
}

export function buildSubworktreeCreateScript(workerId: string, name: string, baseRef?: string): string {
	const root = codingSubworktreeRoot(workerId);
	const dir = codingSubworktreePath(workerId, name);
	const metaFile = `${root}/.${name}.base`;
	const ref = baseRef ?? "HEAD";
	return [
		'const cp=require("node:child_process"),fs=require("node:fs");',
		'const git=(args,cwd)=>cp.spawnSync("git",args,{cwd,maxBuffer:16*1024*1024,encoding:"utf8"});',
		`const root=${JSON.stringify(root)},dir=${JSON.stringify(dir)},meta=${JSON.stringify(metaFile)},ref=${JSON.stringify(ref)},name=${JSON.stringify(name)};`,
		'const r=git(["rev-parse","--verify","--end-of-options",ref+"^{commit}"]);',
		'if(r.status!==0){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"INVALID_BASE_REF",detail:(r.stderr||"").trim().slice(0,300)})+"\\n");process.exit(0);}',
		"const baseSha=r.stdout.trim();",
		"fs.mkdirSync(root,{recursive:true});",
		'if(fs.existsSync(dir)||fs.existsSync(meta)){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"SUBWORKTREE_EXISTS",detail:"Choose a new name or inspect and clean up this worktree first."})+"\\n");process.exit(0);}',
		'const add=git(["worktree","add","--detach",dir,baseSha]);',
		'if(add.status!==0){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"WORKTREE_ADD_FAILED",detail:(add.stderr||"").trim().slice(0,400)})+"\\n");process.exit(0);}',
		'fs.writeFileSync(meta,baseSha+"\\n",{flag:"wx"});',
		'process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"create",name,path:dir,baseSha})+"\\n");',
	].join("");
}

export function buildSubworktreeDiffScript(workerId: string, name: string, includePatch: boolean): string {
	const root = codingSubworktreeRoot(workerId);
	const dir = codingSubworktreePath(workerId, name);
	const metaFile = `${root}/.${name}.base`;
	return [
		'const cp=require("node:child_process"),fs=require("node:fs");',
		'const git=(args,cwd)=>cp.spawnSync("git",args,{cwd,maxBuffer:16*1024*1024,encoding:"utf8"});',
		`const dir=${JSON.stringify(dir)},meta=${JSON.stringify(metaFile)},name=${JSON.stringify(name)},inc=${includePatch ? "true" : "false"},maxP=${MAX_PATCH_BYTES};`,
		'if(!fs.existsSync(dir)){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"SUBWORKTREE_NOT_FOUND"})+"\\n");process.exit(0);}',
		'const baseSha=fs.existsSync(meta)?fs.readFileSync(meta,"utf8").trim():"";',
		'if(!/^[a-f0-9]{40,64}$/.test(baseSha)){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"SUBWORKTREE_BASE_MISSING"})+"\\n");process.exit(0);}',
		'const headSha=git(["rev-parse","HEAD"],dir).stdout.trim();',
		'const st=git(["status","--porcelain"],dir).stdout.split(/\\r?\\n/).filter(Boolean).slice(0,100);',
		'const df=git(["diff","--name-status",baseSha],dir).stdout.split(/\\r?\\n/).filter(Boolean).slice(0,200);',
		'const stat=git(["diff","--shortstat",baseSha],dir).stdout.trim();',
		'let patch=null;if(inc){const raw=git(["diff",baseSha],dir).stdout;patch=Buffer.byteLength(raw)>maxP?raw.slice(0,maxP)+"\\n...[truncated]":raw;}',
		'process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"diff",name,path:dir,baseSha,headSha,dirtyFiles:st,changedFiles:df,stats:stat,patch})+"\\n");',
	].join("");
}

export function buildSubworktreeMergeScript(
	workerId: string,
	name: string,
	commitMessage: string,
	commitParent: boolean,
): string {
	const root = codingSubworktreeRoot(workerId);
	const dir = codingSubworktreePath(workerId, name);
	const metaFile = `${root}/.${name}.base`;
	return [
		'const cp=require("node:child_process"),fs=require("node:fs");',
		'const git=(args,cwd)=>cp.spawnSync("git",args,{cwd,maxBuffer:16*1024*1024,encoding:"utf8"});',
		`const dir=${JSON.stringify(dir)},meta=${JSON.stringify(metaFile)},name=${JSON.stringify(name)},msg=${JSON.stringify(commitMessage)},doCommit=${commitParent ? "true" : "false"};`,
		'if(!fs.existsSync(dir)){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"SUBWORKTREE_NOT_FOUND"})+"\\n");process.exit(0);}',
		'const fail=(error,r)=>{process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error,detail:(r?.stderr||r?.stdout||"").trim().slice(0,400)})+"\\n");process.exit(0);};',
		'const checked=(args,cwd,code="SUBWORKTREE_GIT_FAILED")=>{const r=git(args,cwd);if(r.status!==0)fail(code,r);return r.stdout;};',
		'const baseSha=fs.existsSync(meta)?fs.readFileSync(meta,"utf8").trim():"";',
		'if(!/^[a-f0-9]{40,64}$/.test(baseSha))fail("SUBWORKTREE_BASE_MISSING");',
		'if(checked(["status","--porcelain","--untracked-files=no"]).trim())fail("PARENT_HAS_CHANGES");',
		'const parent=checked(["rev-parse","HEAD"]).trim();',
		'if(checked(["status","--porcelain"],dir).trim()){checked(["add","--all","--",":/"],dir);checked(["commit","--no-gpg-sign","-m",msg],dir,"SUBWORKTREE_COMMIT_FAILED");}',
		'const subHead=checked(["rev-parse","HEAD"],dir).trim();',
		'if(subHead===baseSha){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"merge",status:"no_changes",name,baseSha,subHeadSha:subHead,mergedFiles:[],conflictedPaths:[]})+"\\n");process.exit(0);}',
		'const m=git(["merge-tree","--write-tree","-z","--name-only","--no-messages",parent,subHead]);',
		"if(m.status===1){",
		'const cf=m.stdout.split("\\0").slice(1).filter(Boolean).slice(0,50);',
		'process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"merge",status:"conflicted",name,baseSha,subHeadSha:subHead,mergedFiles:[],conflictedPaths:cf,detail:(m.stderr||m.stdout||"").trim().slice(0,400)})+"\\n");process.exit(0);}',
		'if(m.status!==0)fail("SUBWORKTREE_MERGE_FAILED",m);',
		'const tree=m.stdout.split("\\0")[0].trim();',
		'if(checked(["rev-parse","HEAD"]).trim()!==parent||checked(["status","--porcelain","--untracked-files=no"]).trim())fail("PARENT_HAS_CHANGES");',
		'const staged=checked(["diff","--name-only","-z",parent,tree]).split("\\0").filter(Boolean).slice(0,200);',
		'checked(["read-tree","-m","-u",parent,tree],undefined,"PARENT_UPDATE_FAILED");',
		'let committedSha=null;if(doCommit&&staged.length>0){checked(["commit","--no-gpg-sign","-m",msg],undefined,"PARENT_COMMIT_FAILED");committedSha=checked(["rev-parse","HEAD"]).trim();}',
		'process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"merge",status:"merged",name,baseSha,subHeadSha:subHead,mergedFiles:staged,conflictedPaths:[],committedSha})+"\\n");',
	].join("");
}

export function buildSubworktreeCleanupScript(workerId: string, name: string): string {
	const root = codingSubworktreeRoot(workerId);
	const dir = codingSubworktreePath(workerId, name);
	const metaFile = `${root}/.${name}.base`;
	return [
		'const cp=require("node:child_process"),fs=require("node:fs");',
		'const git=(args)=>cp.spawnSync("git",args,{maxBuffer:8*1024*1024,encoding:"utf8"});',
		`const dir=${JSON.stringify(dir)},meta=${JSON.stringify(metaFile)},name=${JSON.stringify(name)};`,
		'const existed=fs.existsSync(dir);if(existed&&(!fs.existsSync(meta)||git(["worktree","remove","--force",dir]).status!==0)){process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:false,error:"SUBWORKTREE_REMOVE_FAILED"})+"\\n");process.exit(0);}',
		"fs.rmSync(meta,{force:true});",
		'process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify({ok:true,action:"cleanup",name,path:dir,removed:existed})+"\\n");',
	].join("");
}

export function wrapNodeVmCommand(script: string): string {
	return `if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; else NODE_BIN=node; fi; NODE_OPTIONS= "$NODE_BIN" -e ${shellQuote(script)} 2>/dev/null`;
}

export function decodeSubworktreeOutput(rawOutput: string): Record<string, JsonValue> | null {
	const line = rawOutput.split(/\r?\n/).find((entry) => entry.startsWith(PAYLOAD_PREFIX));
	if (!line) return null;
	try {
		const parsed = JSON.parse(line.slice(PAYLOAD_PREFIX.length));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, JsonValue>)
			: null;
	} catch {
		return null;
	}
}

export async function runSubworktreeCommand(options: {
	readonly scope: CloudCodingCommandScope;
	readonly identity: CloudNativeToolIdentity;
	readonly operations: Pick<CloudNativeToolOperations, "execute">;
	readonly gateway: CloudCodingCommandGateway;
	readonly checkAuthority: (context: CloudToolContext) => Promise<void>;
	readonly operationKey: string;
	readonly action: string;
	readonly script: string;
	readonly context: CloudToolContext;
	readonly pollMs?: number;
}): Promise<Record<string, JsonValue>> {
	const { scope, operations, gateway, checkAuthority, operationKey, action, script, context } = options;
	const target = { schema: "qorpera.coding-command-target/v1", ...scope };
	const command = wrapNodeVmCommand(script);
	if (Buffer.byteLength(command) > 16_384 || Buffer.byteLength(JSON.stringify(command)) > 60_000)
		throw new CloudToolArgumentRefusal("The workspace operation is too large. Split it into smaller changes.");
	const subKeyHash = createHash("sha256").update(`${action}:${operationKey}`, "utf8").digest("hex").slice(0, 32);
	const subOperationKey = `subwt:${subKeyHash}:${action}`;
	const argsPayload: Record<string, JsonValue> = {
		operationKey: subOperationKey,
		command,
		timeoutMs: DEFAULT_TIMEOUT_MS,
	};
	await checkAuthority(context);
	const started = await operations.execute({
		operation: {
			tool: "coding_run_command",
			toolVersion: "v1",
			logicalOperationKey: subOperationKey,
			arguments: argsPayload,
			target,
			requiresCompanyRevision: false,
		},
		authorize: (_operation, admitted, signal) => gateway.authorize(scope, admitted, signal),
		perform: async (_operation, opReceipt) => {
			const raw = await gateway.start(
				scope,
				{
					commandId: opReceipt.receiptId,
					inputSha256: opReceipt.inputSha256,
					command,
					timeoutMs: DEFAULT_TIMEOUT_MS,
				},
				opReceipt.signal,
			);
			const parsed = parseCloudCodingCommandReceipt(raw);
			if (
				parsed.workerId !== scope.workerId ||
				parsed.commandId !== opReceipt.receiptId ||
				parsed.inputSha256 !== opReceipt.inputSha256
			) {
				throw new Error("Coding subworktree command result differs");
			}
			return { content: { kind: "text", value: cloudToolJsonText(parsed) } };
		},
		signal: context.signal,
		observation: context.observation,
	});
	if (started.kind !== "text") {
		throw new Error("Coding subworktree command did not return text receipt");
	}
	let receipt: CloudCodingCommandReceipt = parseCloudCodingCommandReceipt(JSON.parse(started.value));
	const { commandId, inputSha256 } = receipt;
	function readReceipt(raw: unknown): CloudCodingCommandReceipt {
		const page = parseCloudCodingCommandReceipt(raw);
		if (page.workerId !== scope.workerId || page.commandId !== commandId || page.inputSha256 !== inputSha256) {
			throw new Error("Coding subworktree command result differs");
		}
		return page;
	}
	let collected = receipt.output ?? "";
	let nextOffset = receipt.log.nextOffset;
	let pollDelay = options.pollMs ?? DEFAULT_POLL_MS;
	const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
	try {
		while (receipt.state === "running" && Date.now() < deadline) {
			await cloudControlPause(pollDelay, context.signal);
			pollDelay = Math.min(MAX_POLL_MS, Math.round(pollDelay * 1.5));
			await checkAuthority(context);
			const raw = await cloudToolRequest(
				(reqSignal) =>
					gateway.read(
						scope,
						parseCloudCodingCommandRead({
							commandId: receipt.commandId,
							offset: nextOffset,
							limit: Math.min(CLOUD_CODING_COMMAND_PAGE_BYTES, MAX_OUTPUT_BYTES),
						}),
						reqSignal,
					),
				context.signal,
			);
			receipt = readReceipt(raw);
			if (receipt.output && Buffer.byteLength(collected) < MAX_OUTPUT_BYTES) {
				collected += receipt.output;
			}
			nextOffset = receipt.log.nextOffset;
		}
		if (receipt.state !== "succeeded") {
			throw new CloudToolRefusal(`Sub-worktree command did not finish successfully: ${receipt.state}`);
		}
		while (nextOffset < receipt.log.totalBytes && Buffer.byteLength(collected) < MAX_OUTPUT_BYTES) {
			await checkAuthority(context);
			const raw = await cloudToolRequest(
				(reqSignal) =>
					gateway.read(
						scope,
						parseCloudCodingCommandRead({
							commandId: receipt.commandId,
							offset: nextOffset,
							limit: Math.min(CLOUD_CODING_COMMAND_PAGE_BYTES, MAX_OUTPUT_BYTES),
						}),
						reqSignal,
					),
				context.signal,
			);
			receipt = readReceipt(raw);
			if (receipt.output) collected += receipt.output;
			if (receipt.log.nextOffset <= nextOffset) break;
			nextOffset = receipt.log.nextOffset;
		}
	} catch (error) {
		if (receipt.state === "running") {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(), CANCEL_ON_ABORT_MS);
			timer.unref?.();
			await gateway.cancel(scope, receipt.commandId, ac.signal).catch(() => undefined);
			clearTimeout(timer);
		}
		throw error;
	}
	const decoded = decodeSubworktreeOutput(collected);
	if (!decoded) {
		throw new CloudToolRefusal(`Sub-worktree ${action} did not produce a structured result.`);
	}
	if (decoded.ok !== true) {
		const code = typeof decoded.error === "string" ? decoded.error : "SUBWORKTREE_FAILED";
		const detail = typeof decoded.detail === "string" && decoded.detail ? `: ${decoded.detail}` : "";
		throw new CloudToolRefusal(`${code}${detail}`);
	}
	return decoded;
}

function parseSlotName(raw: unknown): string {
	if (typeof raw !== "string" || !SLOT_NAME.test(raw)) {
		throw new CloudToolArgumentRefusal(
			"name must be 1 to 32 lowercase letters, digits, hyphens, or underscores starting with a letter or digit",
		);
	}
	return raw;
}

function parseOpKey(raw: unknown): string {
	if (typeof raw !== "string" || !OPERATION_KEY.test(raw)) {
		throw new CloudToolArgumentRefusal("operationKey must be 1 to 192 safe identifier characters");
	}
	return raw;
}

export function cloudCodingSubworktreeTools(options: {
	readonly isEditing?: (worktreePath: string) => boolean;
	readonly scope: CloudCodingCommandScope;
	readonly identity: CloudNativeToolIdentity;
	readonly operations: Pick<CloudNativeToolOperations, "execute">;
	readonly gateway: CloudCodingCommandGateway;
	readonly checkAuthority: (context: CloudToolContext) => Promise<void>;
	readonly pollMs?: number;
}): readonly CloudNativeTool[] {
	const { scope, identity, operations, gateway, checkAuthority, pollMs } = options;

	const createTool: CloudNativeTool = {
		name: "coding_subworktree_create" satisfies CloudRuntimeToolOperation,
		source: "worker",
		description:
			"Create an isolated sibling git worktree inside this coding VM (/tmp/qc-<worker>/subworktrees/<name>) so a parallel subagent or independent edit branch can modify files without colliding on the main worktree or .git/index.lock.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "name"],
			properties: {
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				name: { type: "string", pattern: SLOT_NAME.source },
				baseRef: { type: "string", pattern: GIT_REF.source },
			},
		},
		parseArguments(value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new CloudToolArgumentRefusal("coding_subworktree_create arguments must be an object");
			}
			const rec = value as Record<string, unknown>;
			if (Object.keys(rec).some((k) => !["operationKey", "name", "baseRef"].includes(k))) {
				throw new CloudToolArgumentRefusal("coding_subworktree_create takes only operationKey, name, baseRef");
			}
			const operationKey = parseOpKey(rec.operationKey);
			const name = parseSlotName(rec.name);
			let baseRef: string | undefined;
			if (rec.baseRef !== undefined) {
				if (typeof rec.baseRef !== "string" || !GIT_REF.test(rec.baseRef) || rec.baseRef.includes("..")) {
					throw new CloudToolArgumentRefusal("baseRef must be a valid git ref or commit SHA");
				}
				baseRef = rec.baseRef;
			}
			return { operationKey, name, ...(baseRef ? { baseRef } : {}) };
		},
		async execute(value, context): Promise<CloudToolContent> {
			const args = createTool.parseArguments(value) as { operationKey: string; name: string; baseRef?: string };
			const result = await runSubworktreeCommand({
				scope,
				identity,
				operations,
				gateway,
				checkAuthority,
				operationKey: args.operationKey,
				action: "create",
				script: buildSubworktreeCreateScript(scope.workerId, args.name, args.baseRef),
				context,
				pollMs,
			});
			return { kind: "json", value: { schema: CODING_SUBWORKTREE_SCHEMA, ...result } };
		},
	};

	const diffTool: CloudNativeTool = {
		name: "coding_subworktree_diff" satisfies CloudRuntimeToolOperation,
		source: "worker",
		parallelRead: true,
		description:
			"Inspect changed files, dirty working tree status, diff stats, and optional patch inside an isolated coding sub-worktree.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "name"],
			properties: {
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				name: { type: "string", pattern: SLOT_NAME.source },
				includePatch: { type: "boolean" },
			},
		},
		parseArguments(value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new CloudToolArgumentRefusal("coding_subworktree_diff arguments must be an object");
			}
			const rec = value as Record<string, unknown>;
			if (Object.keys(rec).some((k) => !["operationKey", "name", "includePatch"].includes(k))) {
				throw new CloudToolArgumentRefusal("coding_subworktree_diff takes only operationKey, name, includePatch");
			}
			const operationKey = parseOpKey(rec.operationKey);
			const name = parseSlotName(rec.name);
			const includePatch = rec.includePatch === true;
			if (rec.includePatch !== undefined && typeof rec.includePatch !== "boolean") {
				throw new CloudToolArgumentRefusal("includePatch must be a boolean");
			}
			return { operationKey, name, includePatch };
		},
		async execute(value, context): Promise<CloudToolContent> {
			const args = diffTool.parseArguments(value) as {
				operationKey: string;
				name: string;
				includePatch: boolean;
			};
			const result = await runSubworktreeCommand({
				scope,
				identity,
				operations,
				gateway,
				checkAuthority,
				operationKey: args.operationKey,
				action: "diff",
				script: buildSubworktreeDiffScript(scope.workerId, args.name, args.includePatch),
				context,
				pollMs,
			});
			return { kind: "json", value: { schema: CODING_SUBWORKTREE_SCHEMA, ...result } };
		},
	};

	const mergeTool: CloudNativeTool = {
		name: "coding_subworktree_merge" satisfies CloudRuntimeToolOperation,
		source: "worker",
		description:
			"Squash-merge changes from a sibling sub-worktree cleanly into the parent worktree (or abort cleanly with conflictedPaths if files overlap). Set commit:true to also commit the merged result on the parent branch.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "name"],
			properties: {
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				name: { type: "string", pattern: SLOT_NAME.source },
				commitMessage: { type: "string", minLength: 1, maxLength: 200 },
				commit: { type: "boolean" },
			},
		},
		parseArguments(value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new CloudToolArgumentRefusal("coding_subworktree_merge arguments must be an object");
			}
			const rec = value as Record<string, unknown>;
			if (Object.keys(rec).some((k) => !["operationKey", "name", "commitMessage", "commit"].includes(k))) {
				throw new CloudToolArgumentRefusal(
					"coding_subworktree_merge takes only operationKey, name, commitMessage, commit",
				);
			}
			const operationKey = parseOpKey(rec.operationKey);
			const name = parseSlotName(rec.name);
			let commitMessage = `Merge subworktree ${name}`;
			if (rec.commitMessage !== undefined) {
				if (
					typeof rec.commitMessage !== "string" ||
					!rec.commitMessage.trim() ||
					rec.commitMessage.length > 200 ||
					/[\r\n\0]/.test(rec.commitMessage)
				) {
					throw new CloudToolArgumentRefusal("commitMessage must be 1 to 200 single-line characters");
				}
				commitMessage = rec.commitMessage.trim();
			}
			if (rec.commit !== undefined && typeof rec.commit !== "boolean") {
				throw new CloudToolArgumentRefusal("commit must be a boolean");
			}
			return { operationKey, name, commitMessage, commit: rec.commit === true };
		},
		async execute(value, context): Promise<CloudToolContent> {
			const args = mergeTool.parseArguments(value) as {
				operationKey: string;
				name: string;
				commitMessage: string;
				commit: boolean;
			};
			if (options.isEditing?.(codingSubworktreePath(scope.workerId, args.name)))
				throw new CloudToolRefusal("Wait for active editors before merging this worktree.");
			const result = await runSubworktreeCommand({
				scope,
				identity,
				operations,
				gateway,
				checkAuthority,
				operationKey: args.operationKey,
				action: "merge",
				script: buildSubworktreeMergeScript(scope.workerId, args.name, args.commitMessage, args.commit),
				context,
				pollMs,
			});
			return { kind: "json", value: { schema: CODING_SUBWORKTREE_SCHEMA, ...result } };
		},
	};

	const cleanupTool: CloudNativeTool = {
		name: "coding_subworktree_cleanup" satisfies CloudRuntimeToolOperation,
		source: "worker",
		description: "Remove a sibling sub-worktree and prune its git worktree entry cleanly.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "name"],
			properties: {
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				name: { type: "string", pattern: SLOT_NAME.source },
			},
		},
		parseArguments(value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new CloudToolArgumentRefusal("coding_subworktree_cleanup arguments must be an object");
			}
			const rec = value as Record<string, unknown>;
			if (Object.keys(rec).some((k) => !["operationKey", "name"].includes(k))) {
				throw new CloudToolArgumentRefusal("coding_subworktree_cleanup takes only operationKey and name");
			}
			return { operationKey: parseOpKey(rec.operationKey), name: parseSlotName(rec.name) };
		},
		async execute(value, context): Promise<CloudToolContent> {
			const args = cleanupTool.parseArguments(value) as { operationKey: string; name: string };
			if (options.isEditing?.(codingSubworktreePath(scope.workerId, args.name)))
				throw new CloudToolRefusal("Wait for active editors before removing this worktree.");
			const result = await runSubworktreeCommand({
				scope,
				identity,
				operations,
				gateway,
				checkAuthority,
				operationKey: args.operationKey,
				action: "cleanup",
				script: buildSubworktreeCleanupScript(scope.workerId, args.name),
				context,
				pollMs,
			});
			return { kind: "json", value: { schema: CODING_SUBWORKTREE_SCHEMA, ...result } };
		},
	};

	return [createTool, diffTool, mergeTool, cleanupTool];
}
