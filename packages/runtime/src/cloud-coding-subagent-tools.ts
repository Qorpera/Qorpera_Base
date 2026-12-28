import type { CloudCodingCommandScope, JsonValue } from "@qorpera/contracts";
import { codingSubworktreeRoot, runSubworktreeCommand } from "./cloud-coding-subworktree-tools.ts";
import { type CloudNativeTool, CloudToolArgumentRefusal, CloudToolRefusal } from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import type { CloudSubagentExecutionInput, CloudSubagentTaskSpec } from "./cloud-subagent-runner.ts";

type FileRequest =
	| { action: "read"; path: string; offset: number }
	| { action: "edit"; path: string; before: string; after: string; sha256: string };

function workspacePath(scope: Pick<CloudCodingCommandScope, "workerId">, task: CloudSubagentTaskSpec): string | null {
	const path = task.worktreePath;
	if (!path) return null;
	const prefix = `${codingSubworktreeRoot(scope.workerId)}/`;
	if (!path.startsWith(prefix) || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(path.slice(prefix.length))) {
		throw new CloudToolRefusal("Use a sub-worktree created for this coding worker.");
	}
	return path;
}

function allowedPath(path: string): boolean {
	return (
		path.length > 0 &&
		Buffer.byteLength(path) <= 300 &&
		!/[\u0000-\u001f\u007f\\:*?[\]{}]/.test(path) &&
		path.split("/").every((p) => !!p && p !== "." && p !== ".." && !/^(?:\.git|\.env(?:\..*)?)$/i.test(p))
	);
}

export function buildSubagentFileScript(
	scope: Pick<CloudCodingCommandScope, "workerId">,
	task: CloudSubagentTaskSpec,
	request: FileRequest,
): string {
	const directory = workspacePath(scope, task);
	const { path, action } = request;
	if (!(action === "read" && path === ".") && !allowedPath(path)) {
		throw new CloudToolArgumentRefusal("Use a literal relative repository path without symlinks or special files.");
	}
	if (action === "edit") {
		const claims = task.claimedPaths ?? [];
		if (
			task.role !== "editor" ||
			(!(claims.length === 0 && directory) &&
				!claims.some((c) => allowedPath(c) && (path === c || path.startsWith(`${c}/`))))
		) {
			throw new CloudToolRefusal("Editing this path is outside the task's claims.");
		}
	}
	return String.raw`
const fs=require("node:fs"), p=require("node:path"), crypto=require("node:crypto");
const req=${JSON.stringify(request)}, directory=${JSON.stringify(directory)};
const send=value=>process.stdout.write("QORPERA_SUBWORKTREE:"+JSON.stringify(value)+"\n");
const fail=error=>{send({ok:false,error});process.exit(0)};
const hash=bytes=>crypto.createHash("sha256").update(bytes).digest("hex");
try{
	const root=directory?p.resolve(directory):fs.realpathSync(".");
	if(directory){
		if(fs.realpathSync(root)!==root||!fs.lstatSync(p.join(root,".git")).isFile()||
			!fs.lstatSync(p.join(p.dirname(root),"."+p.basename(root)+".base")).isFile())fail("INVALID_WORKTREE");
	}
	const pieces=req.path==="."?[]:req.path.split("/");
	let file=root;
	for(const [i,piece] of pieces.entries()){
		file=p.join(file,piece);
		const stat=fs.lstatSync(file,{throwIfNoEntry:false});
		if(stat?.isSymbolicLink()||(stat&&!stat.isFile()&&!stat.isDirectory()))fail("UNSAFE_PATH");
		if(!stat&&i<pieces.length-1){
			if(req.action!=="edit"||req.sha256!=="new")fail("PATH_MISSING");
			fs.mkdirSync(file);
		}
	}
	const stat=fs.lstatSync(file,{throwIfNoEntry:false});
	if(stat?.isDirectory()&&req.action==="read"){
		const all=fs.readdirSync(file,{withFileTypes:true}).filter(x=>(x.isFile()||x.isDirectory())&&!/^(?:\.git|\.env(?:\..*)?)$/i.test(x.name)).map(x=>x.name+(x.isDirectory()?"/":"")).sort();
		const names=all.slice(req.offset,req.offset+128);
		while(Buffer.byteLength(JSON.stringify(names))>12000)names.pop();
		const next=req.offset+names.length;
		send({ok:true,path:req.path,entries:names,next:next<all.length?next:null});
	}else{
		if(stat&&(!stat.isFile()||stat.nlink!==1||stat.size>2097152))fail("NOT_SMALL_REGULAR_FILE");
		if(!stat&&(req.action!=="edit"||req.sha256!=="new"))fail("PATH_MISSING");
		const bytes=stat?fs.readFileSync(file):Buffer.alloc(0);
		const text=bytes.toString("utf8");
		if(bytes.includes(0)||!Buffer.from(text).equals(bytes))fail("NOT_UTF8");
		const sha256=stat?hash(bytes):"new";
		if(req.action==="read"){
			const chars=Array.from(text);
			const part=chars.slice(req.offset,req.offset+4000);
			while(Buffer.byteLength(JSON.stringify(JSON.stringify(part.join(""))))>20000)part.length=Math.floor(part.length/2);
			const next=req.offset+part.length;
			send({ok:true,path:req.path,sha256,text:part.join(""),next:next<chars.length?next:null});
		}else{
			if(req.sha256!==sha256)fail("STALE_FILE");
			if(sha256!=="new"&&text&&(req.before===""||!text.includes(req.before)||text.indexOf(req.before)!==text.lastIndexOf(req.before)))fail("EXPECTED_ONE_MATCH");
			if(!text&&req.before!=="")fail("EXPECTED_EMPTY_BEFORE");
			const updated=text?text.replace(req.before,()=>req.after):req.after;
			if(Buffer.byteLength(updated)>2097152)fail("TOO_LARGE");
			if(!stat)fs.writeFileSync(file,updated,{flag:"wx"});
			else{
				const tmp=p.join(p.dirname(file),".qorpera-edit-"+crypto.randomUUID());
				fs.writeFileSync(tmp,updated,{flag:"wx",mode:stat.mode & 0o777});
				try {
					if(hash(fs.readFileSync(file))!==sha256)throw Error("stale");
					fs.renameSync(tmp,file);
				}finally{fs.rmSync(tmp,{force:true})}
			}
			send({ok:true,path:req.path,sha256:hash(updated)});
		}
	}
}catch{fail("WORKSPACE_ACCESS_FAILED")}
`;
}

export function codingSubagentFileTool(
	options: Omit<Parameters<typeof runSubworktreeCommand>[0], "action" | "script" | "context" | "operationKey">,
	input: CloudSubagentExecutionInput,
): CloudNativeTool {
	const { task } = input;
	workspacePath(options.scope, task);
	const editing = task.role === "editor" && input.depth === 1;
	const tool: CloudNativeTool = {
		name: "coding_workspace" satisfies CloudRuntimeToolOperation,
		source: "worker",
		description:
			"Read a UTF-8 repository file or list a directory. Use path '.' to start. Follow next with offset for another page." +
			(editing
				? " Edit a claimed file using its current sha256 and one exact before/after replacement. For a new file use sha256 'new' and empty before."
				: ""),
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action", "path"],
			properties: {
				action: { type: "string", enum: editing ? ["read", "edit"] : ["read"] },
				path: { type: "string", minLength: 1, maxLength: 300 },
				offset: { type: "integer", minimum: 0 },
				...(editing ? { sha256: { type: "string" }, before: { type: "string" }, after: { type: "string" } } : {}),
			},
		},
		parseArguments(value): JsonValue {
			if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.path !== "string")
				throw new CloudToolArgumentRefusal("Specify a repository path.");
			const { action, path } = value;
			if (path !== "." && !allowedPath(path)) throw new CloudToolArgumentRefusal("Use a relative repository path.");
			if (action === "read" && Object.keys(value).every((key) => ["action", "path", "offset"].includes(key))) {
				const offset = value.offset ?? 0;
				if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0)
					return { action, path, offset };
			}
			if (
				editing &&
				action === "edit" &&
				Object.keys(value).sort().join() === "action,after,before,path,sha256" &&
				typeof value.before === "string" &&
				typeof value.after === "string" &&
				typeof value.sha256 === "string" &&
				/^(new|[a-f0-9]{64})$/.test(value.sha256) &&
				!value.before.includes("\0") &&
				!value.after.includes("\0")
			) {
				return { action, path, sha256: value.sha256, before: value.before, after: value.after };
			}
			throw new CloudToolArgumentRefusal("Invalid workspace action or arguments for this task.");
		},
		async execute(value, context) {
			const args = tool.parseArguments(value) as FileRequest;
			const result = await runSubworktreeCommand({
				...options,
				action: args.action,
				script: buildSubagentFileScript(options.scope, task, args),
				operationKey: `${input.subagentId}:${context.callId}`,
				context,
			});
			return { kind: "json", value: result };
		},
	};
	return tool;
}
