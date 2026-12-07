import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { type CloudCodingCommandReceipt, type CloudCodingCommandScope, CODING_CHECK_CACHES } from "@qorpera/contracts";
import {
	CODE_CHECKS_EARLIER_RUN_NOT_STOPPED,
	type CodeCheck,
	type CodeCheckArtifactFormat,
	type CodeCheckCache,
	type CodeCheckPassedEntry,
	type CodeChecksRun,
	type CodeSiteRecipe,
	codeChecksGateMetadata,
	codeChecksPlan,
	codeChecksTail,
	codeChecksWallBudget,
	type FailedTestCase,
	filterCodeChecksByPaths,
	MAX_PARALLEL_CHECKS,
	parseCheckFailureArtifacts,
} from "./code-checks.ts";
import { codeAreaPath } from "./code-host-jobs.ts";
import { CODE_CHECKS_NEWER_RUN, type CodeSiteCollected, type CodeSiteProblem } from "./code-site.ts";
import type { CodingCommandSecrets } from "./coding-command-secrets.ts";
import type { CodingSessionClaim } from "./coding-executor.ts";
import type {
	LxdCodingFolderCommandTransport,
	LxdCodingFolderCommandTransportOptions,
} from "./coding-folder-command-transport.ts";
import {
	type CodingFolderBoundary,
	type CodingFolderControl,
	codingFolderBoundaryChecking,
	codingFolderBoundaryHeld,
	codingFolderSaveRefused,
} from "./coding-folder-control.ts";
import { CODING_FOLDER_COMPANY_ROOT, type GitCodingSessionClaim } from "./coding-folder-repositories.ts";
import {
	CODING_FOLDER_SESSION_NAMES,
	type CodingHostFolderOptions,
	type CodingHostPrepared,
	clipped,
	codingFolderGitEnvironment,
	codingHostId,
	digest,
	errorCodeOf,
} from "./coding-host-utils.ts";
import { type LxdCodingMachineBinding, lxdCodingMachineName } from "./coding-machine.ts";
import {
	type ParsedLeadingPackageInstall,
	PREVIEW_WORKSPACE_CHECK,
	PREVIEW_WORKSPACE_SYNC,
	PREVIEW_WORKSPACES_ROOT_REL,
} from "./surface-preview-workspace.ts";

const CODE_CHECKS_COPY = [
	"set -eu",
	'r="$QORPERA_CHECKS_ROOT"',
	'n="$QORPERA_CHECKS_NAME"',
	'd="$r/$n"',
	'if [ -L "$r" ] || { [ -e "$r" ] && [ ! -d "$r" ]; }; then rm -f -- "$r"; fi',
	'mkdir -p -- "$r"',
	...CODE_CHECKS_NEWER_RUN,
	'if [ -L "$d" ] || { [ -e "$d" ] && [ ! -d "$d" ]; }; then rm -f -- "$d"; fi',
	'mkdir -p -- "$d"',
	"(",
	"\tLC_ALL=C",
	"\tfor t in 1 2 3 4 5; do",
	"\t\tk=0",
	"\t\twhile IFS= read -r -d '' h && IFS= read -r -d '' c; do",
	`\t\t\tc="\${c% (deleted)}"`,
	'\t\t\tcase "$c" in "$r"/*) ;; *) continue ;; esac',
	`\t\t\tm="\${c#"$r"/}"; m="\${m%%/*}"`,
	"\t\t\tif [[ $m =~ ^[0-9]{10}-[0-9]{4}$ && $m < $n ]]; then",
	`\t\t\t\tkill -KILL "\${h#/proc/}" 2>/dev/null || true; k=1`,
	"\t\t\tfi",
	"\t\tdone < <(find /proc -mindepth 2 -maxdepth 2 -name cwd -printf '%h\\0%l\\0' 2>/dev/null)",
	'\t\t[ "$k" -eq 1 ] || break',
	"\t\tsleep 0.2",
	"\tdone",
	")",
	"(",
	"\tLC_ALL=C",
	'\tfor e in "$r"/*; do',
	'\t\tm="$(basename -- "$e")"',
	'\t\tif [[ $m =~ ^[0-9]{10}-[0-9]{4}$ && $m < $n ]]; then rm -rf -- "$e" || true; fi',
	"\tdone",
	")",
	'find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
	'mkdir -p -- "$d/out"',
	"b=(0.1 0.2 0.5 1 2)",
	"i=0",
	'until git -C "$QORPERA_CHECKS_REPOSITORY" cat-file -e "$QORPERA_CHECKS_COMMIT^{commit}" 2>/dev/null; do',
	'\t[ "$i" -lt 33 ] || exit 90',
	`\tif [ "$i" -lt 5 ]; then sleep "\${b[$i]}"; else sleep 2; fi`,
	"\ti=$((i + 1))",
	"done",
	'git clone --quiet --shared --no-checkout -- "$QORPERA_CHECKS_REPOSITORY" "$d/src"',
	'git -C "$d/src" -c advice.detachedHead=false checkout --quiet --detach "$QORPERA_CHECKS_COMMIT"',
	'test "$(git -C "$d/src" rev-parse HEAD)" = "$QORPERA_CHECKS_COMMIT"',
	`if [ -n "\${QORPERA_CHECKS_CACHE_ROOT:-}" ] && { [ -n "\${QORPERA_CHECKS_CACHES:-}" ] || [ -n "\${QORPERA_CHECKS_BLESSED_CACHES_BRANCH:-}" ]; }; then`,
	'python3 -I - "$d/src" <<\x27QORPERA_CACHE_RESTORE_EOF\x27 || true',
	"import hashlib,json,os,re,stat,subprocess,sys",
	"TOK=re.compile(r\"\\$\\{hash\\('([^']*)'\\)\\}|hash\\('([^']*)'\\)\")",
	'KEY=re.compile(r"[A-Za-z0-9._:-]{1,200}")',
	"def safe_rel(p):",
	'\tif not isinstance(p,str) or not p or p=="." or p.startswith("/") or p.endswith("/") or "\\\\" in p or "\\0" in p:return False',
	"\tif any(ord(c)<32 or ord(c)==127 for c in p):return False",
	'\treturn all(x not in ("",".","..") and x.lower()!=".git" for x in p.split("/"))',
	"def safe_cache_path(p):",
	'\treturn safe_rel(p) and p.split("/")[0].lower()!=".qorpera"',
	"def load_blessed_specs(repo,branch):",
	"\tif not repo or not branch:return []",
	'\tenv={"PATH":os.environ.get("PATH","/usr/bin:/bin"),"GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null","GIT_TERMINAL_PROMPT":"0"}',
	'\tr=subprocess.run(["git","--git-dir",repo,"-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","show","refs/heads/"+branch+":.qorpera/checks.json"],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,check=False)',
	"\tif r.returncode!=0 or not r.stdout or len(r.stdout)>65536:return []",
	'\ttext=r.stdout.decode("utf-8",errors="strict")',
	'\tif text.startswith("\\ufeff"):text=text[1:]',
	"\tdoc=json.loads(text)",
	'\tif not isinstance(doc,dict) or not isinstance(doc.get("caches"),list):return []',
	"\tout=[]",
	'\tfor raw in doc["caches"][:8]:',
	"\t\tif not isinstance(raw,dict):continue",
	'\t\tkey=raw.get("key");paths=raw.get("paths");rks=raw.get("restoreKeys")',
	"\t\tif not isinstance(key,str) or not (1<=len(key)<=200) or not isinstance(paths,list) or not (1<=len(paths)<=16):continue",
	"\t\tif not all(safe_cache_path(p) for p in paths):continue",
	"\t\tif rks is not None and (not isinstance(rks,list) or len(rks)>8 or not all(isinstance(k,str) and 1<=len(k)<=200 for k in rks)):continue",
	'\t\tout.append({"key":key,"paths":paths,"restoreKeys":rks or []})',
	"\treturn out",
	"def no_link(root,rel):",
	"\tcur=root",
	'\tfor part in rel.split("/"):',
	"\t\tcur=os.path.join(cur,part)",
	"\t\tif os.path.islink(cur):return None",
	"\treturn cur",
	"def parent_ok(root,rel):",
	"\tcur=root",
	'\tfor part in rel.split("/")[:-1]:',
	"\t\tcur=os.path.join(cur,part)",
	"\t\tif os.path.islink(cur):return False",
	"\t\tif os.path.lexists(cur) and not os.path.isdir(cur):return False",
	"\treturn True",
	"def is_tracked(repo,commit,rel):",
	"\tif not repo or not commit:return True",
	'\tenv={"PATH":os.environ.get("PATH","/usr/bin:/bin"),"GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null","GIT_TERMINAL_PROMPT":"0"}',
	'\tr=subprocess.run(["git","--git-dir",repo,"-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","ls-tree","-r","--name-only",commit,"--",rel],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,check=False)',
	"\treturn r.returncode!=0 or len(r.stdout)>0",
	"def open_rel_file(src_fd,rel):",
	'\tparts=rel.split("/")',
	"\tcur=os.dup(src_fd)",
	"\ttry:",
	"\t\tfor part in parts[:-1]:",
	"\t\t\tnxt=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=cur)",
	"\t\t\tos.close(cur);cur=nxt",
	'\t\treturn os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|getattr(os,"O_NONBLOCK",0),dir_fd=cur)',
	"\texcept OSError:return -1",
	"\tfinally:os.close(cur)",
	"def eval_key(tpl,src_fd):",
	"\tdef rep(m):",
	"\t\trel=m.group(1) if m.group(1) is not None else m.group(2)",
	'\t\tif not safe_rel(rel):raise ValueError("bad")',
	"\t\tfd=open_rel_file(src_fd,rel)",
	'\t\tif fd<0:return "missing"',
	"\t\th=hashlib.sha256();rem=16*1024*1024",
	"\t\twith os.fdopen(fd,'rb') as f:",
	"\t\t\tif not stat.S_ISREG(os.fstat(f.fileno()).st_mode):return 'missing'",
	"\t\t\twhile rem>0:",
	"\t\t\t\tc=f.read(min(65536,rem))",
	"\t\t\t\tif not c:break",
	"\t\t\t\th.update(c);rem-=len(c)",
	"\t\treturn h.hexdigest()[:16]",
	"\tout=TOK.sub(rep,tpl)",
	'\treturn out if KEY.fullmatch(out) and not out.startswith(".") else None',
	"def valid_entry(ed):",
	'\tm=os.path.join(ed,".complete")',
	"\treturn not os.path.islink(ed) and os.path.isdir(ed) and os.path.isfile(m) and not os.path.islink(m)",
	"def used_t(ed):",
	'\tlu=os.path.join(ed,".last-used")',
	"\ttry:return os.lstat(lu).st_mtime if os.path.isfile(lu) and not os.path.islink(lu) else os.lstat(ed).st_mtime",
	"\texcept OSError:return 0.0",
	"try:",
	'\tsrc=sys.argv[1];root=os.environ.get("QORPERA_CHECKS_CACHE_ROOT","")',
	'\trepo=os.environ.get("QORPERA_CHECKS_REPOSITORY","");commit=os.environ.get("QORPERA_CHECKS_COMMIT","")',
	'\traw_specs=os.environ.get("QORPERA_CHECKS_CACHES","")',
	'\tblessed_branch=os.environ.get("QORPERA_CHECKS_BLESSED_CACHES_BRANCH","")',
	"\tif root and not os.path.islink(root) and os.path.isdir(root):",
	"\t\tspecs=json.loads(raw_specs) if raw_specs else (load_blessed_specs(repo,blessed_branch) if blessed_branch else [])",
	"\t\tif isinstance(specs,list) and specs:",
	"\t\t\tsrc_fd=os.open(src,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)",
	"\t\t\ttry:",
	"\t\t\t\tfor spec in specs:",
	'\t\t\t\t\tkey=eval_key(spec.get("key",""),src_fd)',
	"\t\t\t\t\tif not key:continue",
	"\t\t\t\t\thit=os.path.join(root,key)",
	"\t\t\t\t\tif not valid_entry(hit):",
	"\t\t\t\t\t\thit=None",
	"\t\t\t\t\t\ttry:names=os.listdir(root)",
	"\t\t\t\t\t\texcept OSError:names=[]",
	'\t\t\t\t\t\tfor rk in spec.get("restoreKeys") or []:',
	"\t\t\t\t\t\t\tpref=eval_key(rk,src_fd)",
	"\t\t\t\t\t\t\tif not pref:continue",
	"\t\t\t\t\t\t\tms=[os.path.join(root,n) for n in names if n.startswith(pref) and valid_entry(os.path.join(root,n))]",
	"\t\t\t\t\t\t\tif ms:",
	"\t\t\t\t\t\t\t\tms.sort(key=used_t,reverse=True);hit=ms[0];break",
	"\t\t\t\t\tif not hit:continue",
	'\t\t\t\t\tfor rel in spec.get("paths") or []:',
	"\t\t\t\t\t\tif not safe_cache_path(rel):continue",
	'\t\t\t\t\t\tsp=no_link(os.path.join(hit,"data"),rel)',
	"\t\t\t\t\t\tif not sp or not os.path.lexists(sp):continue",
	"\t\t\t\t\t\tdp=no_link(src,rel)",
	"\t\t\t\t\t\tif not dp or os.path.lexists(dp) or not parent_ok(src,rel) or is_tracked(repo,commit,rel):continue",
	"\t\t\t\t\t\tos.makedirs(os.path.dirname(dp),exist_ok=True)",
	'\t\t\t\t\t\tsubprocess.run(["cp","-R","-P","--preserve=mode,timestamps","--reflink=auto","--",sp,dp],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=False)',
	"\t\t\tfinally:os.close(src_fd)",
	"except Exception:",
	"\tpass",
	"QORPERA_CACHE_RESTORE_EOF",
	"fi",
].join("\n");

const CODE_CHECKS_DIFF = [
	"set -eu",
	...CODE_CHECKS_NEWER_RUN,
	"printf 'QORPERA_DIFF_OK\\n'",
	'git -C "$QORPERA_CHECKS_REPOSITORY" diff -z --name-only --no-renames "refs/heads/$QORPERA_CHECKS_BASE_BRANCH" "$QORPERA_CHECKS_COMMIT"',
].join("\n");

const CODE_CHECKS_CACHE_TRACKED = [
	"set -eu",
	...CODE_CHECKS_NEWER_RUN,
	"python3 -I - <<'QORPERA_CACHE_TRACKED_EOF'",
	"import json,os,subprocess,sys",
	"def safe_cache_path(p):",
	'\tif not isinstance(p,str) or not p or p=="." or p.startswith("/") or p.endswith("/") or "\\\\" in p or "\\0" in p:return False',
	"\tif any(ord(c)<32 or ord(c)==127 for c in p):return False",
	'\tparts=p.split("/")',
	'\treturn parts[0].lower()!=".qorpera" and all(x not in ("",".","..") and x.lower()!=".git" for x in parts)',
	'repo=os.environ.get("QORPERA_CHECKS_REPOSITORY","");commit=os.environ.get("QORPERA_CHECKS_COMMIT","")',
	'nonce=os.environ.get("QORPERA_CHECKS_TRACKED_NONCE","")',
	'paths=json.loads(os.environ.get("QORPERA_CHECKS_CACHE_PATHS","[]"))',
	'env={"PATH":os.environ.get("PATH","/usr/bin:/bin"),"GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null","GIT_TERMINAL_PROMPT":"0"}',
	"untracked=[]",
	"if repo and commit and nonce and isinstance(paths,list):",
	"\tfor rel in paths:",
	"\t\tif not safe_cache_path(rel):continue",
	'\t\tr=subprocess.run(["git","--git-dir",repo,"-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","ls-tree","-r","--name-only",commit,"--",rel],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,check=False)',
	"\t\tif r.returncode==0 and len(r.stdout)==0:untracked.append(rel)",
	'\tsys.stdout.write(f"QORPERA_CACHE_UNTRACKED:{nonce}:"+json.dumps(untracked)+"\\n")',
	"QORPERA_CACHE_TRACKED_EOF",
].join("\n");

const CODE_CHECKS_CACHE_SAVE = [
	"set -eu",
	'if [ "$(id -u)" -eq 0 ]; then',
	`\tcase "\${QORPERA_CHECKS_UID:-}" in ""|*[!0-9]*) exit 2;; esac`,
	`\tcase "\${QORPERA_CHECKS_GID:-}" in ""|*[!0-9]*) exit 2;; esac`,
	'\t[ "$QORPERA_CHECKS_UID" -ge 200000 ] && [ "$QORPERA_CHECKS_GID" -ge 200000 ] || exit 2',
	'\tsetpriv --reuid="$QORPERA_CHECKS_UID" --regid="$QORPERA_CHECKS_GID" --clear-groups -- bash --noprofile --norc -eu <<\x27QORPERA_NEWER_EOF\x27',
	...CODE_CHECKS_NEWER_RUN,
	"QORPERA_NEWER_EOF",
	"else",
	...CODE_CHECKS_NEWER_RUN,
	"fi",
	"python3 -I - <<'QORPERA_CACHE_SAVE_EOF'",
	"import json,os,re,secrets,shutil,subprocess,sys,tarfile,time",
	'KEY=re.compile(r"[A-Za-z0-9._:-]{1,200}")',
	"def safe_rel(p):",
	'\tif not isinstance(p,str) or not p or p=="." or p.startswith("/") or p.endswith("/") or "\\\\" in p or "\\0" in p:return False',
	"\tif any(ord(c)<32 or ord(c)==127 for c in p):return False",
	'\treturn all(x not in ("",".","..") and x.lower()!=".git" for x in p.split("/"))',
	"def safe_cache_path(p):",
	'\treturn safe_rel(p) and p.split("/")[0].lower()!=".qorpera"',
	"def ensure_dir(base,parts):",
	"\tcur=base",
	"\tfor part in parts:",
	"\t\tcur=os.path.join(cur,part)",
	'\t\tif os.path.islink(cur):raise ValueError("link")',
	"\t\tif not os.path.exists(cur):os.mkdir(cur,0o755)",
	'\t\telif not os.path.isdir(cur):raise ValueError("notdir")',
	"\t\tos.chmod(cur,0o755)",
	"\treturn cur",
	"EVAL_PY=r'''",
	"import hashlib,json,os,re,stat,sys",
	"TOK=re.compile(r\"\\$\\{hash\\('([^']*)'\\)\\}|hash\\('([^']*)'\\)\")",
	'KEY=re.compile(r"[A-Za-z0-9._:-]{1,200}")',
	"def safe_rel(p):",
	'\tif not isinstance(p,str) or not p or p=="." or p.startswith("/") or p.endswith("/") or "\\\\" in p or "\\0" in p:return False',
	"\tif any(ord(c)<32 or ord(c)==127 for c in p):return False",
	'\treturn all(x not in ("",".","..") and x.lower()!=".git" for x in p.split("/"))',
	"def safe_cache_path(p):",
	'\treturn safe_rel(p) and p.split("/")[0].lower()!=".qorpera"',
	"def open_chain(base_fd,parts):",
	"\tcur=os.dup(base_fd)",
	"\ttry:",
	"\t\tfor part in parts:",
	"\t\t\tnxt=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=cur)",
	"\t\t\tos.close(cur);cur=nxt",
	"\t\treturn cur",
	"\texcept OSError:",
	"\t\tos.close(cur);return -1",
	"def open_file(src_fd,rel):",
	'\tparts=rel.split("/")',
	"\tpfd=open_chain(src_fd,parts[:-1])",
	"\tif pfd<0:return -1",
	"\ttry:return os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|getattr(os,'O_NONBLOCK',0),dir_fd=pfd)",
	"\texcept OSError:return -1",
	"\tfinally:os.close(pfd)",
	"def eval_key(tpl,src_fd):",
	"\tdef rep(m):",
	"\t\trel=m.group(1) if m.group(1) is not None else m.group(2)",
	'\t\tif not safe_rel(rel):raise ValueError("bad")',
	"\t\tfd=open_file(src_fd,rel)",
	'\t\tif fd<0:return "missing"',
	"\t\th=hashlib.sha256();rem=16*1024*1024",
	"\t\twith os.fdopen(fd,'rb') as f:",
	"\t\t\tif not stat.S_ISREG(os.fstat(f.fileno()).st_mode):return 'missing'",
	"\t\t\twhile rem>0:",
	"\t\t\t\tc=f.read(min(65536,rem))",
	"\t\t\t\tif not c:break",
	"\t\t\t\th.update(c);rem-=len(c)",
	"\t\treturn h.hexdigest()[:16]",
	"\tout=TOK.sub(rep,tpl)",
	'\treturn out if KEY.fullmatch(out) and not out.startswith(".") else None',
	"chk_root,chk_name,specs_raw=sys.argv[1],sys.argv[2],sys.argv[3]",
	"specs=json.loads(specs_raw)",
	"try:",
	"\trfd=os.open(chk_root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)",
	"except OSError:",
	'\tprint("[]");sys.exit(0)',
	"try:",
	'\tsrc_fd=open_chain(rfd,[chk_name,"src"])',
	"finally:os.close(rfd)",
	"if src_fd<0:",
	'\tprint("[]");sys.exit(0)',
	"out=[]",
	"try:",
	"\tfor i,spec in enumerate(specs):",
	'\t\ttry:key=eval_key(spec.get("key",""),src_fd)',
	"\t\texcept Exception:key=None",
	"\t\tif not key:continue",
	"\t\texisting=[]",
	'\t\tfor rel in spec.get("paths") or []:',
	"\t\t\tif not safe_cache_path(rel):continue",
	'\t\t\tparts=rel.split("/")',
	"\t\t\tpfd=open_chain(src_fd,parts[:-1])",
	"\t\t\tif pfd<0:continue",
	"\t\t\ttry:",
	"\t\t\t\tst=os.lstat(parts[-1],dir_fd=pfd)",
	"\t\t\t\tif stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode):existing.append(rel)",
	"\t\t\texcept OSError:pass",
	"\t\t\tfinally:os.close(pfd)",
	"\t\tif existing:out.append({'index':i,'key':key,'paths':existing})",
	"finally:os.close(src_fd)",
	"print(json.dumps(out))",
	"'''",
	"STREAM_PY=r'''",
	"import json,os,stat,sys,tarfile",
	"def open_chain(base_fd,parts):",
	"\tcur=os.dup(base_fd)",
	"\ttry:",
	"\t\tfor part in parts:",
	"\t\t\tnxt=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=cur)",
	"\t\t\tos.close(cur);cur=nxt",
	"\t\treturn cur",
	"\texcept OSError:",
	"\t\tos.close(cur);return -1",
	"chk_root,chk_name,paths_raw=sys.argv[1],sys.argv[2],sys.argv[3]",
	"paths=json.loads(paths_raw)",
	"rfd=os.open(chk_root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)",
	"try:src_fd=open_chain(rfd,[chk_name,'src'])",
	"finally:os.close(rfd)",
	"if src_fd<0:sys.exit(1)",
	"tar=tarfile.open(fileobj=sys.stdout.buffer,mode='w|')",
	"def add_reg(dfd,name,rel_path):",
	"\ttry:fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|getattr(os,'O_NONBLOCK',0),dir_fd=dfd)",
	"\texcept OSError:return",
	"\ttry:",
	"\t\tst=os.fstat(fd)",
	"\t\tif not stat.S_ISREG(st.st_mode):return",
	"\t\tti=tarfile.TarInfo(name=rel_path)",
	"\t\tti.type=tarfile.REGTYPE;ti.size=st.st_size;ti.mode=st.st_mode&0o777;ti.mtime=int(st.st_mtime)",
	"\t\twith os.fdopen(fd,'rb') as f:",
	"\t\t\tfd=-1;tar.addfile(ti,f)",
	"\tfinally:",
	"\t\tif fd>=0:os.close(fd)",
	"def walk_dir(dfd,prefix):",
	"\tti=tarfile.TarInfo(name=prefix);ti.type=tarfile.DIRTYPE;ti.mode=0o755",
	"\ttar.addfile(ti)",
	"\tfor entry in sorted(os.listdir(dfd)):",
	'\t\tif entry in ("",".","..") or entry.lower()==".git" or "/" in entry or "\\0" in entry:continue',
	'\t\tchild=prefix+"/"+entry',
	"\t\ttry:st=os.lstat(entry,dir_fd=dfd)",
	"\t\texcept OSError:continue",
	"\t\tif stat.S_ISDIR(st.st_mode):",
	"\t\t\ttry:sfd=os.open(entry,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=dfd)",
	"\t\t\texcept OSError:continue",
	"\t\t\ttry:walk_dir(sfd,child)",
	"\t\t\tfinally:os.close(sfd)",
	"\t\telif stat.S_ISREG(st.st_mode):add_reg(dfd,entry,child)",
	"\t\telif stat.S_ISLNK(st.st_mode):",
	"\t\t\ttry:tgt=os.readlink(entry,dir_fd=dfd)",
	"\t\t\texcept OSError:continue",
	'\t\t\tif tgt and not tgt.startswith("/") and "\\0" not in tgt:',
	"\t\t\t\tnorm=os.path.normpath(os.path.join(os.path.dirname(child),tgt))",
	'\t\t\t\tif norm!=".." and not norm.startswith("../") and not norm.startswith("/"):',
	"\t\t\t\t\tti=tarfile.TarInfo(name=child);ti.type=tarfile.SYMTYPE;ti.linkname=tgt;tar.addfile(ti)",
	"try:",
	"\tfor rel in paths:",
	'\t\tparts=rel.split("/")',
	"\t\tpfd=open_chain(src_fd,parts[:-1])",
	"\t\tif pfd<0:continue",
	"\t\ttry:",
	"\t\t\tst=os.lstat(parts[-1],dir_fd=pfd)",
	"\t\t\tif stat.S_ISREG(st.st_mode):add_reg(pfd,parts[-1],rel)",
	"\t\t\telif stat.S_ISDIR(st.st_mode):",
	"\t\t\t\tsfd=os.open(parts[-1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=pfd)",
	"\t\t\t\ttry:walk_dir(sfd,rel)",
	"\t\t\t\tfinally:os.close(sfd)",
	"\t\texcept OSError:pass",
	"\t\tfinally:os.close(pfd)",
	"finally:",
	"\ttar.close();os.close(src_fd)",
	"'''",
	'chk_root=os.environ.get("QORPERA_CHECKS_ROOT","");chk_name=os.environ.get("QORPERA_CHECKS_NAME","")',
	'root=os.environ.get("QORPERA_CHECKS_CACHE_ROOT","")',
	'groot=os.environ.get("QORPERA_CHECKS_CACHE_GLOBAL_ROOT","")',
	'limit=int(os.environ.get("QORPERA_CHECKS_CACHE_LIMIT_BYTES","8589934592"))',
	'specs=json.loads(os.environ.get("QORPERA_CHECKS_CACHES","[]"))',
	"is_root=(os.geteuid()==0)",
	"if is_root:",
	'\tuid=int(os.environ.get("QORPERA_CHECKS_UID","-1"));gid=int(os.environ.get("QORPERA_CHECKS_GID","-1"))',
	"\tif uid<200000 or gid<200000:sys.exit(2)",
	'\tdrop_kw={"user":uid,"group":gid,"extra_groups":[]}',
	"else:drop_kw={}",
	"if not chk_root or not chk_name or not root or not groot or os.path.islink(groot) or not os.path.isdir(groot):sys.exit(0)",
	"if is_root and os.lstat(groot).st_uid!=0:sys.exit(0)",
	'if os.path.dirname(root)!=groot or os.path.basename(root) in ("",".","..") or os.path.basename(root).startswith(".") or os.path.islink(root):sys.exit(0)',
	"if is_root:",
	"\tos.chown(groot,0,0);os.chmod(groot,0o755)",
	"os.makedirs(root,mode=0o755,exist_ok=True)",
	"if is_root:",
	"\tos.chown(root,0,0);os.chmod(root,0o755)",
	'clean_env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"}',
	'ev=subprocess.run([sys.executable,"-I","-c",EVAL_PY,chk_root,chk_name,json.dumps(specs)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=clean_env,check=False,**drop_kw)',
	"plan=json.loads(ev.stdout.decode('utf-8')) if ev.returncode==0 and ev.stdout else []",
	"for item in plan:",
	'\tidx=item.get("index",-1);key=item.get("key","")',
	'\tif not isinstance(idx,int) or idx<0 or idx>=len(specs) or not isinstance(key,str) or not KEY.fullmatch(key) or key.startswith("."):continue',
	'\tspec_paths=set(p for p in (specs[idx].get("paths") or []) if safe_cache_path(p))',
	'\tallowed=[p for p in (item.get("paths") or []) if isinstance(p,str) and p in spec_paths]',
	"\tif not allowed:continue",
	"\tdest=os.path.join(root,key)",
	'\tif os.path.isfile(os.path.join(dest,".complete")) and not os.path.islink(dest):',
	'\t\tlu=os.path.join(dest,".last-used")',
	"\t\tif not os.path.islink(lu):",
	'\t\t\ttry:open(lu,"wb").close();os.utime(lu,None);os.chmod(lu,0o644)',
	"\t\t\texcept OSError:pass",
	"\t\tcontinue",
	'\tstaging=os.path.join(root,f".staging-{os.getpid()}-{secrets.token_hex(6)}")',
	'\tdata_dir=os.path.join(staging,"data")',
	"\tos.makedirs(staging,mode=0o700,exist_ok=True);os.chmod(staging,0o700)",
	"\tos.makedirs(data_dir,mode=0o755,exist_ok=True);os.chmod(data_dir,0o755)",
	"\tproc=None",
	"\ttry:",
	'\t\tproc=subprocess.Popen([sys.executable,"-I","-c",STREAM_PY,chk_root,chk_name,json.dumps(allowed)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=clean_env,**drop_kw)',
	"\t\textracted_b=0;entries_n=0",
	"\t\twith tarfile.open(fileobj=proc.stdout,mode='r|') as tar:",
	"\t\t\tfor m in tar:",
	"\t\t\t\tentries_n+=1",
	'\t\t\t\tif entries_n>250000:raise ValueError("too_many")',
	"\t\t\t\tnm=m.name",
	'\t\t\t\tif not safe_cache_path(nm) or not any(nm==p or nm.startswith(p+"/") for p in allowed):raise ValueError("bad_path")',
	'\t\t\t\tparts=nm.split("/")',
	"\t\t\t\tparent=ensure_dir(data_dir,parts[:-1])",
	"\t\t\t\tdst=os.path.join(parent,parts[-1])",
	'\t\t\t\tif os.path.islink(dst):raise ValueError("dup_link")',
	"\t\t\t\tif m.isdir():",
	"\t\t\t\t\tif not os.path.exists(dst):os.mkdir(dst,0o755)",
	'\t\t\t\t\telif not os.path.isdir(dst):raise ValueError("notdir")',
	"\t\t\t\t\tos.chmod(dst,0o755)",
	"\t\t\t\telif m.isfile():",
	'\t\t\t\t\tif m.size<0 or extracted_b+m.size>limit:raise ValueError("too_big")',
	"\t\t\t\t\tfsrc=tar.extractfile(m)",
	"\t\t\t\t\tmode=0o755 if (m.mode&0o100) else 0o644",
	"\t\t\t\t\tfd=os.open(dst,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode)",
	"\t\t\t\t\twith os.fdopen(fd,'wb') as fout:",
	"\t\t\t\t\t\twhile fsrc is not None:",
	"\t\t\t\t\t\t\tchunk=fsrc.read(65536)",
	"\t\t\t\t\t\t\tif not chunk:break",
	"\t\t\t\t\t\t\textracted_b+=len(chunk)",
	'\t\t\t\t\t\t\tif extracted_b>limit:raise ValueError("too_big")',
	"\t\t\t\t\t\t\tfout.write(chunk)",
	"\t\t\t\t\tos.chmod(dst,mode)",
	"\t\t\t\telif m.issym():",
	"\t\t\t\t\ttgt=m.linkname",
	'\t\t\t\t\tif not isinstance(tgt,str) or not tgt or tgt.startswith("/") or "\\0" in tgt:raise ValueError("bad_link")',
	"\t\t\t\t\tnorm=os.path.normpath(os.path.join(os.path.dirname(nm),tgt))",
	'\t\t\t\t\tif norm==".." or norm.startswith("../") or norm.startswith("/"):raise ValueError("escape_link")',
	"\t\t\t\t\tos.symlink(tgt,dst)",
	'\t\t\t\telse:raise ValueError("bad_type")',
	"\t\trc=proc.wait()",
	'\t\tif rc!=0 or entries_n==0:raise RuntimeError("stream_failed")',
	'\t\tfor mf in (".complete",".last-used"):',
	"\t\t\tmp=os.path.join(staging,mf)",
	'\t\t\topen(mp,"wb").close();os.chmod(mp,0o644)',
	"\t\tos.chmod(staging,0o755)",
	"\t\ttry:os.rename(staging,dest)",
	"\t\texcept OSError:shutil.rmtree(staging,ignore_errors=True)",
	"\texcept Exception:",
	"\t\tif proc is not None and proc.poll() is None:",
	"\t\t\ttry:proc.kill();proc.wait()",
	"\t\t\texcept Exception:pass",
	"\t\tshutil.rmtree(staging,ignore_errors=True)",
	"now=time.time();held={};entries=[]",
	"for repo in os.listdir(groot):",
	"\trp=os.path.join(groot,repo)",
	"\ttry:rs=os.lstat(rp)",
	"\texcept OSError:continue",
	'\tif repo.startswith(".staging-"):',
	"\t\tif now-max(rs.st_mtime,rs.st_ctime)>3600:shutil.rmtree(rp,ignore_errors=True)",
	"\t\tcontinue",
	"\tif os.path.islink(rp) or not os.path.isdir(rp):continue",
	"\tfor kn in os.listdir(rp):",
	"\t\tep=os.path.join(rp,kn)",
	"\t\ttry:es=os.lstat(ep)",
	"\t\texcept OSError:continue",
	'\t\tif kn.startswith(".staging-"):',
	"\t\t\tif now-max(es.st_mtime,es.st_ctime)>3600:shutil.rmtree(ep,ignore_errors=True)",
	"\t\t\tcontinue",
	"\t\tseen=set();eb=0;stack=[ep]",
	"\t\twhile stack:",
	"\t\t\tc=stack.pop()",
	"\t\t\ttry:cs=os.lstat(c)",
	"\t\t\texcept OSError:continue",
	"\t\t\tik=(cs.st_dev,cs.st_ino)",
	"\t\t\tif ik not in seen:",
	"\t\t\t\tseen.add(ik);b=cs.st_blocks*512;eb+=b",
	"\t\t\t\tif ik in held:held[ik][1]+=1",
	"\t\t\t\telse:held[ik]=[b,1]",
	"\t\t\tif os.path.isdir(c) and not os.path.islink(c):",
	"\t\t\t\ttry:",
	"\t\t\t\t\tfor ch in os.listdir(c):stack.append(os.path.join(c,ch))",
	"\t\t\t\texcept OSError:pass",
	'\t\tlu=os.path.join(ep,".last-used")',
	"\t\ttry:ut=os.lstat(lu).st_mtime if os.path.isfile(lu) and not os.path.islink(lu) else es.st_mtime",
	"\t\texcept OSError:ut=0.0",
	"\t\tentries.append((ut,ep,rp,seen,eb))",
	"total=sum(v[0] for v in held.values())",
	"entries.sort(key=lambda x:(x[0],x[1]))",
	"for ut,ep,rp,seen,eb in entries:",
	"\tif total<=limit:break",
	"\tif eb==0:continue",
	"\tshutil.rmtree(ep,ignore_errors=True)",
	"\tfor ik in seen:",
	"\t\theld[ik][1]-=1",
	"\t\tif held[ik][1]==0:total-=held[ik][0]",
	"\ttry:",
	"\t\tif not os.listdir(rp):os.rmdir(rp)",
	"\texcept OSError:pass",
	"QORPERA_CACHE_SAVE_EOF",
].join("\n");

const CODE_CHECKS_PERSIST = [
	"set -eu",
	...CODE_CHECKS_NEWER_RUN,
	'python3 -I - "$QORPERA_CHECKS_ROOT/$QORPERA_CHECKS_NAME/src" <<\x27QORPERA_PERSIST_EOF\x27',
	"import fnmatch,json,os,re,shutil,sys",
	"E=os.environb",
	'src=sys.argv[1];pdir=os.environ["QORPERA_CHECKS_PERSIST_DIR"];prel=os.environ["QORPERA_CHECKS_PERSIST_REL"]',
	'nonce=os.environ["QORPERA_CHECKS_ARTIFACT_NONCE"];spec=json.loads(os.environ["QORPERA_CHECKS_PERSIST_SPEC"])',
	'NAME=re.compile(rb"[A-Za-z_][A-Za-z0-9_]{0,127}");WHSEC=re.compile(rb"whsec_[A-Za-z0-9_-]{8,}")',
	"SECRETS=[]",
	'for nm in E.get(b"QORPERA_CHECKS_SECRET_NAMES",b"").split():',
	"\tv=E.get(nm) if NAME.fullmatch(nm) else None",
	"\tif v is not None and len(v)>=8:SECRETS.append(v)",
	"SECRETS.sort(key=len,reverse=True)",
	"def scrub(b):",
	'\tfor v in SECRETS:b=b.replace(v,b"***")',
	'\treturn WHSEC.sub(b"***",b)',
	"def exp_braces(p):",
	'\to=p.find("{")',
	"\tif o<0:return [p]",
	'\tc=p.find("}",o+1)',
	"\tif c<0:return [p]",
	"\tout=[]",
	'\tfor a in p[o+1:c].split(","):',
	"\t\tfor t in exp_braces(p[c+1:]):",
	"\t\t\tout.append(p[:o]+a+t)",
	"\t\t\tif len(out)>=32:return out",
	"\treturn out",
	"def match_one(pat,rel):",
	'\tpp=pat.split("/");sp=rel.split("/");memo={}',
	"\tdef dp(i,j):",
	"\t\tif (i,j) in memo:return memo[(i,j)]",
	"\t\tif i==len(pp):r=(j==len(sp))",
	'\t\telif pp[i]=="**":r=dp(i+1,j) or (j<len(sp) and dp(i,j+1))',
	"\t\telif j<len(sp):r=fnmatch.fnmatchcase(sp[j],pp[i]) and dp(i+1,j+1)",
	"\t\telse:r=False",
	"\t\tmemo[(i,j)]=r;return r",
	"\treturn dp(0,0)",
	"def match_glob(pat,rel):return any(match_one(e,rel) for e in exp_braces(pat))",
	"def safe_rel(p):",
	'\treturn isinstance(p,str) and p and p!="." and not p.startswith("/") and not p.endswith("/") and "\\\\" not in p and "\\0" not in p and all(x not in ("",".","..") and x.lower()!=".git" for x in p.split("/"))',
	"rem=10*1024*1024;written=0;total_b=0;first_log=None;emitted=0;emitted_cap=512*1024",
	"def put(dst,data):",
	"\tglobal rem,written,total_b",
	"\tif rem<=0:return False",
	"\tif len(data)>rem:data=data[-rem:]",
	"\tos.makedirs(os.path.dirname(dst),exist_ok=True)",
	'\twith open(dst,"wb") as f:f.write(data)',
	"\trem-=len(data);total_b+=len(data);written+=1;return True",
	'for lg in spec.get("logs") or []:',
	'\tfp=lg.get("src","");nm=lg.get("name","")',
	"\tif not fp or not safe_rel(nm) or os.path.islink(fp) or not os.path.isfile(fp):continue",
	"\ttry:",
	"\t\tsz=os.lstat(fp).st_size",
	'\t\twith open(fp,"rb") as f:',
	"\t\t\tif sz>rem and rem>0:f.seek(sz-rem)",
	"\t\t\tdata=scrub(f.read(max(0,rem)))",
	'\t\tif put(os.path.join(pdir,nm),data) and first_log is None:first_log=prel+"/"+nm',
	"\texcept OSError:pass",
	'arts=spec.get("artifacts") or []',
	"if arts and os.path.isdir(src):",
	"\tfiles=[]",
	"\tfor dp,dns,fns in os.walk(src,followlinks=False):",
	'\t\tdns[:]=[d for d in sorted(dns) if d.lower()!=".git" and not os.path.islink(os.path.join(dp,d))]',
	"\t\tfor fn in sorted(fns):",
	"\t\t\tfp=os.path.join(dp,fn)",
	"\t\t\tif os.path.islink(fp) or not os.path.isfile(fp):continue",
	'\t\t\trel=os.path.relpath(fp,src).replace(os.sep,"/")',
	"\t\t\tfiles.append((rel,fp))",
	"\tfor art in arts:",
	'\t\tchk=art.get("check","");fmt=art.get("format","raw");pats=art.get("paths") or [];ext=bool(art.get("extract"))',
	"\t\tif not safe_rel(chk):continue",
	"\t\tcount=0",
	"\t\tfor rel,fp in files:",
	"\t\t\tif count>=100:break",
	"\t\t\tif not any(match_glob(p,rel) for p in pats):continue",
	"\t\t\tcount+=1",
	"\t\t\ttry:",
	'\t\t\t\twith open(fp,"rb") as f:raw=scrub(f.read(min(2*1024*1024,max(rem,emitted_cap))))',
	'\t\t\t\tif rem>0:put(os.path.join(pdir,"artifacts",chk,rel),raw)',
	'\t\t\t\tif ext and fmt in ("junit","tap","vitest-json") and emitted<emitted_cap:',
	"\t\t\t\t\tchunk=raw[:emitted_cap-emitted]",
	"\t\t\t\t\temitted+=len(chunk)",
	'\t\t\t\t\tsys.stdout.write(f"QORPERA_ARTIFACT_BEGIN:{nonce}:{fmt}\\n")',
	'\t\t\t\t\tsys.stdout.write(chunk.decode("utf-8",errors="replace"))',
	'\t\t\t\t\tsys.stdout.write(f"\\nQORPERA_ARTIFACT_END:{nonce}\\n")',
	"\t\t\texcept OSError:pass",
	"if written>0:",
	"\ttry:",
	'\t\tkeep=max(1,int(os.environ.get("QORPERA_CHECKS_PERSIST_KEEP_RUNS","20")))',
	"\t\truns_root=os.path.dirname(pdir);cur=os.path.basename(pdir)",
	"\t\tif not os.path.islink(runs_root) and os.path.isdir(runs_root):",
	"\t\t\told=[]",
	"\t\t\tfor nm in os.listdir(runs_root):",
	"\t\t\t\tif nm==cur:continue",
	"\t\t\t\tep=os.path.join(runs_root,nm)",
	"\t\t\t\ttry:old.append((os.lstat(ep).st_mtime,nm,ep))",
	"\t\t\t\texcept OSError:pass",
	"\t\t\told.sort(key=lambda x:(x[0],x[1]),reverse=True)",
	"\t\t\tfor _,_,ep in old[keep-1:]:",
	"\t\t\t\tif os.path.islink(ep) or not os.path.isdir(ep):",
	"\t\t\t\t\ttry:os.unlink(ep)",
	"\t\t\t\t\texcept OSError:pass",
	"\t\t\t\telse:shutil.rmtree(ep,ignore_errors=True)",
	"\texcept Exception:pass",
	'\tsys.stdout.write(f"QORPERA_PERSISTED:{nonce}:"+json.dumps({"dir":prel,"log":first_log,"files":written,"bytes":total_b})+"\\n")',
	"QORPERA_PERSIST_EOF",
].join("\n");

const CODE_CHECKS_PERSIST_DROP = [
	"set -eu",
	...CODE_CHECKS_NEWER_RUN,
	`if [ -n "\${QORPERA_CHECKS_PERSIST_DIR:-}" ]; then rm -rf -- "$QORPERA_CHECKS_PERSIST_DIR"; fi`,
].join("\n");

const CODE_CHECKS_CHECK = [
	...CODE_CHECKS_NEWER_RUN,
	'cd -- "$QORPERA_CHECK_CWD" || exit 2',
	'bash --noprofile --norc -c "$QORPERA_CHECK_RUN" </dev/null 2>&1 | tee -- "$QORPERA_CHECK_LOG"',
	`exit "\${PIPESTATUS[0]}"`,
].join("\n");

export const PREVIEW_BUILD_CHECK_NAME = "preview";
export const CODE_CHECKS_COPY_MS = 300_000;
export const CODE_CHECKS_SLACK_MS = 60_000;
export const CODE_SITE_BUDGET_MS = 240_000;
const CODE_CHECKS_WAIT_MS = 5_000;
const CODE_CHECKS_DIFF_MS = 30_000;
const CODE_CHECKS_CACHE_SAVE_MS = 120_000;
const CODE_CHECKS_PERSIST_MS = 60_000;
const CODE_CHECKS_PERSIST_DROP_MS = 30_000;
const CODE_CHECKS_POLL_STEPS_MS: readonly number[] = [250, 500, 1_000, 2_000];
const CODE_CHECKS_UNANSWERED_READS = 20;
const CODE_CHECKS_UNANSWERED_WINDOW_MS = 60_000;
const CODE_CHECKS_STOP_MS = 20_000;
const CODE_CHECKS_RUN_BYTES = 200;

export function codeChecksRunName(sequence: number, attempt: number): string | null {
	if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 9_999_999_999) return null;
	if (!Number.isSafeInteger(attempt) || attempt < 0 || attempt > 9_999) return null;
	return `${String(sequence).padStart(10, "0")}-${String(attempt).padStart(4, "0")}`;
}

export function siteBoundaryJudged(boundary: CodingFolderBoundary): string {
	if (codingFolderBoundaryChecking(boundary)) return "CODE_SITE_BOUNDARY_CHECKING";
	const held = codingFolderBoundaryHeld(boundary);
	if (held === undefined) return "saved";
	const refusal = codingFolderSaveRefused(boundary);
	if (refusal === "carries") return "carries";
	return refusal === "unchecked" ? "CODE_SITE_BOUNDARY_UNCHECKED" : `CODE_SITE_BOUNDARY_HELD:${held}`;
}

function codeChecksPollDelayMs(attempt: number, configuredPollMs: number | undefined): number {
	if (configuredPollMs !== undefined) return configuredPollMs;
	return CODE_CHECKS_POLL_STEPS_MS[Math.min(attempt, CODE_CHECKS_POLL_STEPS_MS.length - 1)] as number;
}

function parsePersistedChecksOutput(
	output: string,
	nonce: string,
	expectedRel: string,
): {
	readonly artifacts: readonly { readonly format: CodeCheckArtifactFormat; readonly content: string }[];
	readonly persistedDir?: string;
	readonly persistedLog?: string;
} {
	const artifacts: { format: CodeCheckArtifactFormat; content: string }[] = [];
	const beginPrefix = `QORPERA_ARTIFACT_BEGIN:${nonce}:`;
	const endMarker = `\nQORPERA_ARTIFACT_END:${nonce}`;
	let cursor = 0;
	for (;;) {
		const start = output.indexOf(beginPrefix, cursor);
		if (start < 0) break;
		const lineEnd = output.indexOf("\n", start);
		if (lineEnd < 0) break;
		const format = output.slice(start + beginPrefix.length, lineEnd).trim();
		const end = output.indexOf(endMarker, lineEnd + 1);
		if (end < 0) break;
		if (format === "junit" || format === "tap" || format === "vitest-json") {
			artifacts.push({ format, content: output.slice(lineEnd + 1, end) });
		}
		cursor = end + endMarker.length;
	}
	const persistedPrefix = `QORPERA_PERSISTED:${nonce}:`;
	const markerIndex = output.lastIndexOf(persistedPrefix);
	let persistedDir: string | undefined;
	let persistedLog: string | undefined;
	if (markerIndex >= 0) {
		const lineEnd = output.indexOf("\n", markerIndex);
		const rawJson = output.slice(markerIndex + persistedPrefix.length, lineEnd < 0 ? undefined : lineEnd).trim();
		try {
			const parsed = JSON.parse(rawJson) as { dir?: unknown; log?: unknown };
			if (parsed && typeof parsed === "object") {
				if (typeof parsed.dir === "string" && parsed.dir === expectedRel) persistedDir = parsed.dir;
				if (typeof parsed.log === "string" && parsed.log.startsWith(`${expectedRel}/`)) persistedLog = parsed.log;
			}
		} catch {
			persistedDir = undefined;
			persistedLog = undefined;
		}
	}
	return { artifacts, persistedDir, persistedLog };
}

class CodingChecksUnauthorized extends Error {
	constructor(cause: unknown) {
		super(errorCodeOf(cause), { cause });
	}
}

export interface CodingChecksSiteRun {
	recipe: CodeSiteRecipe;
	commit: string;
	rootLinks: boolean;
	dir: string;
	base: Readonly<Record<string, string>>;
	repository: string;
	authorize: LxdCodingFolderCommandTransportOptions["authorize"];
	budget: AbortSignal;
	commandId: (index: "site" | "drop") => string;
	index: number;
	step: Record<string, unknown>;
}

export interface CodingChecksRunInput {
	commit: string;
	checks: readonly CodeCheck[];
	attempt: number;
	site: CodeSiteRecipe | null;
	rootLinks?: boolean;
	maxParallel?: number;
	failFast?: boolean;
	caches?: readonly CodeCheckCache[];
	blessedCachesBranch?: string;
	allowCacheSave?: boolean;
	changedPaths?: readonly string[];
	checksChanged?: boolean;
	warmWorkspace?: {
		readonly key: string;
		readonly cleanOutputFolder: string;
		readonly leadingInstall: ParsedLeadingPackageInstall | null;
	};
}

export type CodingChecksCommandResult =
	| { receipt: CloudCodingCommandReceipt; tail: string; error?: unknown }
	| { cancelled: true; stopped: boolean; ended: boolean }
	| {
			why: "machine" | "transport" | "authority" | "budget";
			code: string;
			error?: unknown;
			stopped?: boolean;
			ended: boolean;
	  };

export interface CodingChecksRunnerContext {
	readonly folder: CodingHostFolderOptions | undefined;
	readonly active: (claim: CodingSessionClaim) => CodingHostPrepared;
	readonly packageCacheEnv: (ready: CodingHostPrepared) => Readonly<Record<string, string>>;
	readonly commandAuthority: (ready: CodingHostPrepared) => LxdCodingFolderCommandTransportOptions["authorize"];
	readonly folderTransport: (
		folder: CodingHostFolderOptions,
		ready: CodingHostPrepared,
		session: {
			cwd: string;
			environment: Readonly<Record<string, string>>;
			allowedSecrets?: readonly string[];
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
		},
	) => LxdCodingFolderCommandTransport;
	readonly folderBoundary: (
		folder: CodingHostFolderOptions,
		machine: Readonly<LxdCodingMachineBinding>,
	) => Pick<CodingFolderControl, "boundary">;
	readonly sessionSecrets: (ready: CodingHostPrepared) => CodingCommandSecrets | undefined;
	readonly report: (event: Record<string, unknown>) => void;
	readonly takeSite: (
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: CodingChecksSiteRun,
		signal: AbortSignal,
	) => Promise<CodeSiteCollected | { problem: CodeSiteProblem }>;
	readonly siteBoundary: (
		control: Pick<CodingFolderControl, "boundary">,
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		budget: AbortSignal,
		step: Record<string, unknown>,
		once: boolean,
		signal: AbortSignal,
	) => Promise<string>;
}

export class CodingChecksRunner {
	readonly #context: CodingChecksRunnerContext;
	readonly #checksMayRun = new Map<string, Set<string>>();
	readonly #checksUncertain = new Map<string, Set<string>>();

	constructor(context: CodingChecksRunnerContext) {
		this.#context = context;
	}

	forgetWorker(workerId: string): void {
		this.#checksMayRun.delete(workerId);
		this.#checksUncertain.delete(workerId);
	}

	async runChecks(
		claim: GitCodingSessionClaim,
		input: CodingChecksRunInput,
		signal: AbortSignal,
	): Promise<CodeChecksRun> {
		signal.throwIfAborted();
		const began = performance.now();
		const said = { workerId: claim.workerId, sequence: claim.sequence, attempt: input.attempt, commit: input.commit };
		const elapsed = (since: number) => Math.round(performance.now() - since);
		const recipe = input.site ?? null;
		const meta = codeChecksGateMetadata(input.checks);
		const maxParallel = Math.max(1, Math.min(8, input.maxParallel ?? meta?.maxParallel ?? MAX_PARALLEL_CHECKS));
		const failFast = input.failFast ?? meta?.failFast ?? true;
		const caches = input.caches ?? meta?.caches ?? [];
		const blessedCachesBranch = caches.length === 0 ? input.blessedCachesBranch : undefined;
		const checksChanged = input.checksChanged ?? meta?.checksChanged ?? false;
		const allowCacheSave = input.allowCacheSave ?? meta?.allowCacheSave ?? true;
		const answer = (run: CodeChecksRun): CodeChecksRun => {
			this.#context.report({
				event: "code-checks",
				step: "run",
				...said,
				state: run.state,
				...(run.state === "not_run" ? { why: run.why, code: run.code } : { ms: run.ms }),
				...(run.state === "passed" && run.site !== null
					? { site: run.site.state, ...(run.site.state === "missed" ? { siteCode: run.site.code } : {}) }
					: {}),
				...(run.state === "site_refused" ? { problem: run.problem.code, variable: run.problem.variable } : {}),
			});
			return run;
		};
		const folder = this.#context.folder;
		let ready: CodingHostPrepared;
		try {
			ready = this.#context.active(claim);
		} catch (error) {
			this.#context.report({ event: "code-checks-error", step: "run", ...said, error });
			return answer({ state: "not_run", why: "authority", code: errorCodeOf(error) });
		}
		let areaPath: string;
		let repository: string;
		try {
			areaPath = codeAreaPath(claim.repository);
			repository = `${CODING_FOLDER_COMPANY_ROOT}/${areaPath}/repo.git`;
		} catch (error) {
			this.#context.report({ event: "code-checks-error", step: "run", ...said, error });
			return answer({ state: "not_run", why: "transport", code: errorCodeOf(error) });
		}
		if (!folder || !ready.folder)
			return answer({ state: "not_run", why: "transport", code: "CODING_HOST_CHECKS_UNAVAILABLE" });
		const { uid } = ready.folder;
		const name = codeChecksRunName(claim.sequence, input.attempt);
		if (name === null) return answer({ state: "not_run", why: "transport", code: "CODE_CHECKS_RUN_NAME_INVALID" });
		const home = `/home/qorpera-${uid}`,
			root = `${home}/.qorpera-checks`,
			dir = `${root}/${name}`,
			warm = input.warmWorkspace ?? null,
			warmRoot = `${home}/${PREVIEW_WORKSPACES_ROOT_REL}`,
			warmDir = warm ? `${warmRoot}/${warm.key}` : null,
			srcDir = warmDir ? `${warmDir}/src` : `${dir}/src`,
			commandId = (index: number | string) =>
				codingHostId("checks", `${claim.workerId}:${claim.sequence}:${input.attempt}:${index}`);
		const base = {
			...codingFolderGitEnvironment(claim.workerId),
			...this.#context.packageCacheEnv(ready),
			CI: "true",
			QORPERA_CHECKS: "1",
			QORPERA_CHECKS_ROOT: root,
			QORPERA_CHECKS_NAME: name,
		};
		const authorize = this.#context.commandAuthority(ready);
		const checked: LxdCodingFolderCommandTransportOptions["authorize"] = async (...call) => {
			try {
				await authorize(...call);
			} catch (error) {
				throw new CodingChecksUnauthorized(error);
			}
		};
		const dependencies = codeChecksPlan(input.checks);
		if (dependencies === null)
			return answer({ state: "not_run", why: "transport", code: "CODE_CHECKS_PLAN_INVALID" });
		const earlierCommands = this.#checksMayRun.get(claim.workerId);
		for (const earlier of [...(earlierCommands ?? [])]) {
			let end: "ended" | "lost" | "unkept" | "running" = "running";
			try {
				end = await this.stopChecksCommand(
					this.#context.folderTransport(folder, ready, { cwd: home, environment: base, authorize: checked }),
					ready.scope,
					earlier,
					folder,
					signal,
				);
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				this.#context.report({ event: "code-checks-error", step: "earlier", ...said, error });
			}
			this.#context.report({ event: "code-checks", step: "earlier", ...said, commandId: earlier, end });
			if (end === "running")
				return answer({ state: "not_run", why: "machine", code: CODE_CHECKS_EARLIER_RUN_NOT_STOPPED });
			earlierCommands?.delete(earlier);
			if (earlierCommands?.size === 0) this.#checksMayRun.delete(claim.workerId);
		}
		const planBudget = codeChecksWallBudget(input.checks, dependencies, maxParallel);
		const budget = AbortSignal.timeout(
			folder.checksBudgetMs ??
				planBudget.wallSeconds * 1000 +
					planBudget.criticalPathNodes * CODE_CHECKS_SLACK_MS +
					CODE_CHECKS_COPY_MS +
					(recipe === null ? 0 : CODE_SITE_BUDGET_MS),
		);
		const cacheEnabled = caches.length > 0 && ready.folder.packageCaches;
		const cacheRestoreEnabled =
			(caches.length > 0 || blessedCachesBranch !== undefined) && ready.folder.packageCaches;
		const repoCacheRoot = `${CODING_CHECK_CACHES.root}/${digest(areaPath).slice(0, 24)}`;
		let copyTransport: LxdCodingFolderCommandTransport;
		const copyScript = warm ? PREVIEW_WORKSPACE_SYNC : CODE_CHECKS_COPY;
		try {
			copyTransport = this.#context.folderTransport(folder, ready, {
				cwd: home,
				environment: {
					...base,
					QORPERA_CHECKS_REPOSITORY: repository,
					QORPERA_CHECKS_COMMIT: input.commit,
					...(warm
						? {
								QORPERA_PREVIEW_WORKSPACES_ROOT: warmRoot,
								QORPERA_PREVIEW_WORKSPACE_KEY: warm.key,
								QORPERA_PREVIEW_OUTPUT_FOLDER: warm.cleanOutputFolder,
							}
						: {}),
					...(cacheRestoreEnabled
						? {
								...(caches.length > 0
									? { QORPERA_CHECKS_CACHES: JSON.stringify(caches) }
									: { QORPERA_CHECKS_BLESSED_CACHES_BRANCH: blessedCachesBranch as string }),
								QORPERA_CHECKS_CACHE_ROOT: repoCacheRoot,
							}
						: {}),
				},
				authorize: checked,
			});
		} catch (error) {
			this.#context.report({ event: "code-checks-error", step: "run", ...said, error });
			return answer({ state: "not_run", why: "transport", code: errorCodeOf(error) });
		}
		const copyCommand = {
			commandId: commandId(0),
			inputSha256: digest(
				JSON.stringify({
					schema: "qorpera.code-checks-command/v1",
					commit: input.commit,
					index: 0,
					run: copyScript,
				}),
			),
			command: copyScript,
			timeoutMs: CODE_CHECKS_COPY_MS,
		};
		const copyStep = { ...said, folder: name, index: 0 };
		this.#context.report({ event: "code-checks", step: "started", ...copyStep });
		const copyStarted = performance.now();
		const copyEnded = await this.checksCommand(copyTransport, ready.scope, copyCommand, true, budget, signal, folder);
		const copyMs = elapsed(copyStarted);
		if ("cancelled" in copyEnded) return answer({ state: "not_run", why: "machine", code: "CODE_CHECKS_CANCELLED" });
		if ("why" in copyEnded) {
			this.#context.report({
				event: "code-checks",
				step: "ended",
				...copyStep,
				ms: copyMs,
				state: "not_run",
				...(copyEnded.stopped === undefined ? {} : { stopped: copyEnded.stopped }),
			});
			if (copyEnded.error !== undefined)
				this.#context.report({ event: "code-checks-error", step: "command", ...copyStep, error: copyEnded.error });
			return answer({ state: "not_run", why: copyEnded.why, code: copyEnded.code });
		}
		if (copyEnded.error !== undefined)
			this.#context.report({ event: "code-checks-error", step: "tail", ...copyStep, error: copyEnded.error });
		this.#context.report({
			event: "code-checks",
			step: "ended",
			...copyStep,
			ms: copyMs,
			state: copyEnded.receipt.state,
			exitCode: copyEnded.receipt.exitCode,
		});
		if (copyEnded.receipt.state !== "succeeded")
			return answer(
				copyEnded.receipt.state === "failed"
					? { state: "not_run", why: "copy", code: `CODE_CHECKS_COPY_EXIT_${copyEnded.receipt.exitCode}` }
					: { state: "not_run", why: "machine", code: `CODE_CHECKS_${copyEnded.receipt.state.toUpperCase()}` },
			);
		const running = await this.#checksLookAgain(claim, ready, folder, home, base, checked, said, signal);
		if (running !== undefined) {
			this.#markChecksMayRun(claim.workerId, running);
			return answer({ state: "not_run", why: "machine", code: CODE_CHECKS_EARLIER_RUN_NOT_STOPPED });
		}
		const hasPathFilters =
			!checksChanged && input.checks.some((c) => c.paths !== undefined || c.pathsIgnore !== undefined);
		const changedPaths =
			input.changedPaths !== undefined
				? input.changedPaths
				: hasPathFilters
					? await this.#readChangedPaths(
							ready,
							folder,
							{
								home,
								base,
								repository,
								baseBranch: claim.repository.baseBranch,
								commit: input.commit,
								authorize: checked,
								budget,
								commandId: commandId("diff"),
								step: { ...said, folder: name },
							},
							signal,
						)
					: undefined;
		const pathSkippedNames = filterCodeChecksByPaths(input.checks, changedPaths, checksChanged);
		const pathSkippedIndices = new Set<number>();
		for (let i = 0; i < input.checks.length; i++) {
			if (pathSkippedNames.has((input.checks[i] as CodeCheck).name)) pathSkippedIndices.add(i);
		}
		const totalChecks = input.checks.length;
		const remainingDeps = dependencies.map((deps) => deps.length);
		const dependents: number[][] = Array.from({ length: totalChecks }, () => []);
		for (let i = 0; i < totalChecks; i++) {
			for (const dep of dependencies[i] as readonly number[]) dependents[dep]?.push(i);
		}
		const readyQueue: number[] = [];
		const passedByIndex = new Map<number, CodeCheckPassedEntry>();
		const failedIndices = new Set<number>();
		const logByIndex = new Map<number, { src: string; name: string }>();
		const unblockDependents = (completedIndex: number) => {
			const queue = [completedIndex];
			while (queue.length > 0) {
				const current = queue.shift() as number;
				for (const next of dependents[current] as readonly number[]) {
					remainingDeps[next] = (remainingDeps[next] as number) - 1;
					if (remainingDeps[next] === 0) {
						if (pathSkippedIndices.has(next)) {
							const skippedCheck = input.checks[next] as CodeCheck;
							passedByIndex.set(next, {
								name: skippedCheck.name,
								run: clipped(skippedCheck.run, CODE_CHECKS_RUN_BYTES),
								ms: 0,
								skipped: "paths_unmatched",
							});
							queue.push(next);
						} else {
							readyQueue.push(next);
						}
					}
				}
			}
		};
		const initialSkipped: number[] = [];
		for (let i = 0; i < totalChecks; i++) {
			if (remainingDeps[i] === 0) {
				if (pathSkippedIndices.has(i)) {
					const skippedCheck = input.checks[i] as CodeCheck;
					passedByIndex.set(i, {
						name: skippedCheck.name,
						run: clipped(skippedCheck.run, CODE_CHECKS_RUN_BYTES),
						ms: 0,
						skipped: "paths_unmatched",
					});
					initialSkipped.push(i);
				} else {
					readyQueue.push(i);
				}
			}
		}
		for (const skippedIdx of initialSkipped) unblockDependents(skippedIdx);
		const runAbort = new AbortController();
		type TerminalOutcome =
			| {
					readonly kind: "failed";
					readonly checkIndex: number;
					readonly failed: Extract<CodeChecksRun, { state: "failed" }>["failed"];
			  }
			| {
					readonly kind: "not_run";
					readonly why: Extract<CodeChecksRun, { state: "not_run" }>["why"];
					readonly code: string;
			  };
		let claimant: number | undefined;
		let terminal: TerminalOutcome | undefined;
		let abortedError: unknown;
		let hasAbortedError = false;
		let activeExclusive = false;
		const inFlight = new Set<Promise<void>>();
		const claimStop = (checkIndex: number) => {
			claimant ??= checkIndex;
			runAbort.abort();
		};
		const stopRun = (checkIndex: number, outcome: TerminalOutcome) => {
			if (claimant !== undefined && claimant !== checkIndex) return;
			claimant ??= checkIndex;
			if (terminal === undefined) {
				terminal = outcome;
				runAbort.abort();
			}
		};
		const launch = (checkIndex: number) => {
			const check = input.checks[checkIndex] as CodeCheck;
			const isExclusive = check.exclusive === true;
			const index = checkIndex + 1;
			const logFileName = `${index}-${check.name}.log`;
			const log = `.qorpera-checks/${name}/out/${logFileName}`;
			const step = { ...said, folder: name, index, check: check.name };
			const maxRetries = check.retries ?? 0;
			const task = (async () => {
				try {
					let totalCheckMs = 0;
					for (let retry = 0; retry <= maxRetries; retry++) {
						const attemptCommandId = retry === 0 ? commandId(index) : commandId(`${index}:r${retry}`);
						const useWarmCheck =
							warm !== null && warmDir !== null && checkIndex === 0 && warm.leadingInstall !== null;
						const checkScript = useWarmCheck ? PREVIEW_WORKSPACE_CHECK : CODE_CHECKS_CHECK;
						let transport: LxdCodingFolderCommandTransport;
						try {
							transport = this.#context.folderTransport(folder, ready, {
								cwd: srcDir,
								environment: {
									...(check.env ?? {}),
									...base,
									QORPERA_CHECK_CWD: check.cwd,
									QORPERA_CHECK_RUN: check.run,
									QORPERA_CHECK_LOG: `${home}/${log}`,
									...(useWarmCheck && warm.leadingInstall
										? {
												QORPERA_PREVIEW_WORKSPACE_DIR: warmDir,
												QORPERA_PREVIEW_INSTALL_MANAGER: warm.leadingInstall.manager,
												QORPERA_PREVIEW_INSTALL_CMD: warm.leadingInstall.installCommand,
												QORPERA_PREVIEW_BUILD_CMD: warm.leadingInstall.buildCommand,
											}
										: {}),
								},
								...(check.secrets !== undefined ? { allowedSecrets: check.secrets } : {}),
								authorize: checked,
							});
						} catch (error) {
							this.#context.report({ event: "code-checks-error", step: "run", ...said, error });
							stopRun(checkIndex, { kind: "not_run", why: "transport", code: errorCodeOf(error) });
							return;
						}
						const command = {
							commandId: attemptCommandId,
							inputSha256: digest(
								JSON.stringify({
									schema: "qorpera.code-checks-command/v1",
									commit: input.commit,
									index,
									run: check.run,
									...(useWarmCheck ? { warmInstall: true } : {}),
									...(retry > 0 ? { retry } : {}),
								}),
							),
							command: checkScript,
							timeoutMs: check.timeoutSeconds * 1000,
						};
						this.#context.report({
							event: "code-checks",
							step: "started",
							...step,
							...(retry > 0 ? { retry } : {}),
						});
						const started = performance.now();
						const isFinalAttempt = retry === maxRetries;
						const ended = await this.checksCommand(
							transport,
							ready.scope,
							command,
							false,
							budget,
							signal,
							folder,
							runAbort.signal,
							failFast && isFinalAttempt ? () => claimStop(checkIndex) : undefined,
						);
						const ms = elapsed(started);
						totalCheckMs += ms;
						if ("cancelled" in ended) {
							this.#context.report({
								event: "code-checks",
								step: "ended",
								...step,
								ms,
								state: "cancelled",
								stopped: ended.stopped,
							});
							return;
						}
						if ("why" in ended) {
							this.#context.report({
								event: "code-checks",
								step: "ended",
								...step,
								ms,
								state: "not_run",
								...(ended.stopped === undefined ? {} : { stopped: ended.stopped }),
							});
							if (ended.error !== undefined)
								this.#context.report({
									event: "code-checks-error",
									step: "command",
									...step,
									error: ended.error,
								});
							stopRun(checkIndex, { kind: "not_run", why: ended.why, code: ended.code });
							return;
						}
						const { receipt } = ended;
						if (ended.error !== undefined)
							this.#context.report({ event: "code-checks-error", step: "tail", ...step, error: ended.error });
						this.#context.report({
							event: "code-checks",
							step: "ended",
							...step,
							ms,
							state: receipt.state,
							exitCode: receipt.exitCode,
							...(retry > 0 ? { retry } : {}),
						});
						logByIndex.set(checkIndex, { src: `${home}/${log}`, name: logFileName });
						const run = clipped(check.run, CODE_CHECKS_RUN_BYTES);
						if (receipt.state === "succeeded") {
							passedByIndex.set(checkIndex, { name: check.name, run, ms: totalCheckMs });
							unblockDependents(checkIndex);
							return;
						}
						if (receipt.state !== "failed") {
							stopRun(checkIndex, {
								kind: "not_run",
								why: "machine",
								code: `CODE_CHECKS_${receipt.state.toUpperCase()}`,
							});
							return;
						}
						if (
							retry < maxRetries &&
							receipt.exitCode !== 91 &&
							!runAbort.signal.aborted &&
							!budget.aborted &&
							!signal.aborted
						) {
							this.#context.report({
								event: "code-checks",
								step: "retry",
								...step,
								retry: retry + 1,
								exitCode: receipt.exitCode,
							});
							continue;
						}
						const failureEntry = {
							name: check.name,
							run,
							ms: totalCheckMs,
							exitCode: receipt.exitCode,
							atLimit: receipt.exitCode === 124 && ms >= check.timeoutSeconds * 1000,
							tail: ended.tail,
							log: `~/${log}`,
						};
						failedIndices.add(checkIndex);
						if (failFast) {
							stopRun(checkIndex, { kind: "failed", checkIndex, failed: failureEntry });
						} else if (terminal === undefined) {
							terminal = { kind: "failed", checkIndex, failed: failureEntry };
						}
						return;
					}
				} catch (error) {
					if (!hasAbortedError) {
						hasAbortedError = true;
						abortedError = error;
					}
					runAbort.abort();
				}
			})().finally(() => {
				if (isExclusive) activeExclusive = false;
				inFlight.delete(task);
			});
			inFlight.add(task);
		};
		while (!runAbort.signal.aborted && !signal.aborted && (readyQueue.length > 0 || inFlight.size > 0)) {
			readyQueue.sort((a, b) => a - b);
			if (!activeExclusive) {
				for (let pos = 0; pos < readyQueue.length; ) {
					if (runAbort.signal.aborted || signal.aborted) break;
					const candidate = readyQueue[pos] as number;
					const isExclusive = input.checks[candidate]?.exclusive === true;
					if (isExclusive) {
						if (inFlight.size === 0) {
							readyQueue.splice(pos, 1);
							activeExclusive = true;
							launch(candidate);
							break;
						}
						pos++;
						continue;
					}
					if (inFlight.size >= maxParallel) break;
					readyQueue.splice(pos, 1);
					launch(candidate);
				}
			}
			if (inFlight.size > 0) await Promise.race(inFlight);
		}
		if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
		if (signal.aborted) throw signal.reason;
		if (hasAbortedError) throw abortedError;
		const runId = `${name}-${input.commit.slice(0, 12)}`;
		if (terminal !== undefined) {
			if (terminal.kind === "not_run") return answer({ state: "not_run", why: terminal.why, code: terminal.code });
			const persistLogs: { src: string; name: string }[] = [];
			const primaryLog = logByIndex.get(terminal.checkIndex);
			if (primaryLog) persistLogs.push(primaryLog);
			for (const [idx, entry] of logByIndex.entries()) {
				if (idx !== terminal.checkIndex) persistLogs.push(entry);
			}
			const persistArtifacts: {
				check: string;
				format: CodeCheckArtifactFormat;
				paths: readonly string[];
				extract: boolean;
			}[] = [];
			for (let i = 0; i < totalChecks; i++) {
				const check = input.checks[i] as CodeCheck;
				if (!check.artifacts) continue;
				const failedCheck = failedIndices.has(i);
				const ranAndPassed = passedByIndex.has(i) && passedByIndex.get(i)?.skipped === undefined;
				if (failedCheck || (ranAndPassed && check.artifacts.when === "always")) {
					persistArtifacts.push({
						check: check.name,
						format: check.artifacts.format,
						paths: check.artifacts.paths,
						extract: i === terminal.checkIndex,
					});
				}
			}
			const persisted = await this.#persistCheckRun(
				ready,
				folder,
				{
					dir,
					base,
					areaPath,
					runId,
					logs: persistLogs,
					artifacts: persistArtifacts,
					authorize: checked,
					budget,
					commandId: commandId("persist"),
					dropCommandId: commandId("persist-drop"),
					step: { ...said, folder: name },
				},
				signal,
			);
			const passedChecks: { name: string; ms: number; skipped?: "paths_unmatched" }[] = [];
			const notRun: string[] = [];
			for (let i = 0; i < totalChecks; i++) {
				const done = passedByIndex.get(i);
				if (done !== undefined) {
					passedChecks.push({
						name: done.name,
						ms: done.ms,
						...(done.skipped !== undefined ? { skipped: done.skipped } : {}),
					});
				} else if (i !== terminal.checkIndex) {
					notRun.push((input.checks[i] as CodeCheck).name);
				}
			}
			return answer({
				state: "failed",
				ms: elapsed(began),
				passed: passedChecks,
				failed: {
					...terminal.failed,
					...(persisted.failedTests && persisted.failedTests.length > 0
						? { failedTests: persisted.failedTests }
						: {}),
					...(persisted.persistedLog !== undefined ? { persistedLog: persisted.persistedLog } : {}),
					...(persisted.artifactsDir !== undefined ? { artifactsDir: persisted.artifactsDir } : {}),
				},
				notRun,
			});
		}
		const passed: CodeCheckPassedEntry[] = [];
		for (let i = 0; i < totalChecks; i++) {
			const done = passedByIndex.get(i);
			if (done === undefined)
				return answer({ state: "not_run", why: "transport", code: "CODE_CHECKS_PLAN_INVALID" });
			passed.push(done);
		}
		const ms = elapsed(began);
		let siteResult: CodeSiteCollected | null = null;
		if (recipe !== null) {
			const site = await this.#context.takeSite(
				ready,
				folder,
				{
					recipe,
					commit: input.commit,
					rootLinks: input.rootLinks === true,
					dir,
					base,
					repository,
					authorize: checked,
					budget,
					commandId,
					index: input.checks.length + 1,
					step: { ...said, folder: name },
				},
				signal,
			);
			if ("problem" in site) {
				return answer({ state: "site_refused", ms, checks: passed, problem: site.problem });
			}
			siteResult = site;
		}
		let passedArtifactsDir: string | undefined;
		const alwaysArtifacts = input.checks
			.map((check, idx) => ({ check, idx }))
			.filter(
				({ check, idx }) => check.artifacts?.when === "always" && passedByIndex.get(idx)?.skipped === undefined,
			)
			.map(({ check }) => ({
				check: check.name,
				format: check.artifacts!.format,
				paths: check.artifacts!.paths,
				extract: false,
			}));
		if (alwaysArtifacts.length > 0) {
			const persisted = await this.#persistCheckRun(
				ready,
				folder,
				{
					dir,
					base,
					areaPath,
					runId,
					logs: [],
					artifacts: alwaysArtifacts,
					authorize: checked,
					budget,
					commandId: commandId("persist"),
					dropCommandId: commandId("persist-drop"),
					step: { ...said, folder: name },
				},
				signal,
			);
			passedArtifactsDir = persisted.artifactsDir;
		}
		if (cacheEnabled && allowCacheSave) {
			await this.#saveCheckCaches(
				ready,
				folder,
				{
					home,
					base,
					repository,
					commit: input.commit,
					caches,
					repoCacheRoot,
					authorize: checked,
					budget,
					trackedCommandId: commandId("cache-tracked"),
					commandId: commandId("cache-save"),
					step: { ...said, folder: name },
				},
				signal,
			);
		}
		return answer({
			state: "passed",
			ms,
			copyMs,
			checks: passed,
			site: siteResult,
			...(passedArtifactsDir !== undefined ? { artifactsDir: passedArtifactsDir } : {}),
		});
	}

	async checksCommand(
		transport: LxdCodingFolderCommandTransport,
		scope: CloudCodingCommandScope,
		command: { commandId: string; inputSha256: string; command: string; timeoutMs: number },
		copy: boolean,
		budget: AbortSignal,
		signal: AbortSignal,
		folder: CodingHostFolderOptions,
		cancel?: AbortSignal,
		onNonSuccess?: () => void,
	): Promise<CodingChecksCommandResult> {
		const live = AbortSignal.any([signal, budget]);
		const pollLive = cancel ? AbortSignal.any([signal, budget, cancel]) : live;
		const unansweredLimitMs =
			folder.checksPollMs === undefined
				? CODE_CHECKS_UNANSWERED_WINDOW_MS
				: CODE_CHECKS_UNANSWERED_READS * folder.checksPollMs;
		const { commandId } = command;
		let receipt: CloudCodingCommandReceipt | undefined;
		const uncertain = () => {
			const commands = this.#checksUncertain.get(scope.workerId) ?? new Set<string>();
			this.#checksUncertain.set(scope.workerId, commands.add(commandId));
		};
		const stopped = async <T extends object>(then: T): Promise<T & { stopped: boolean; ended: boolean }> => {
			const end = await this.stopChecksCommand(transport, scope, commandId, folder);
			if (end === "running") this.#markChecksMayRun(scope.workerId, commandId);
			if (end !== "unkept" && (receipt === undefined || end !== "ended")) uncertain();
			if (signal.aborted) throw signal.reason;
			return {
				...then,
				stopped: end !== "running",
				ended: receipt !== undefined && (end === "ended" || end === "lost"),
			};
		};
		const overBudget = { why: "budget" as const, code: "CODE_CHECKS_BUDGET" };
		const siblingCancelled = { cancelled: true as const };
		const failed = (error: unknown) => ({
			why: error instanceof CodingChecksUnauthorized ? ("authority" as const) : ("transport" as const),
			code: errorCodeOf(error),
			error,
		});
		let unanswered: number | undefined;
		let pollAttempt = 0;
		const readWaitMs = folder.checksPollMs === undefined ? CODE_CHECKS_WAIT_MS : 0;
		for (;;) {
			const callStarted = performance.now();
			const wasRunning = receipt !== undefined;
			let callElapsedMs = 0;
			try {
				receipt = receipt
					? await transport.read(
							scope,
							{ commandId, tail: true, limit: 4096 },
							pollLive,
							readWaitMs > 0 ? { waitMs: readWaitMs } : undefined,
						)
					: await transport.start(scope, command, pollLive);
				callElapsedMs = performance.now() - callStarted;
				unanswered = undefined;
				if (receipt.state !== "running") break;
			} catch (error) {
				if (signal.aborted || budget.aborted) return await stopped(overBudget);
				if (cancel?.aborted) return await stopped(siblingCancelled);
				unanswered ??= performance.now();
				if (performance.now() - unanswered >= unansweredLimitMs) {
					onNonSuccess?.();
					return await stopped(failed(error));
				}
			}
			if (!wasRunning && receipt !== undefined && readWaitMs > 0) continue;
			const delayMs =
				wasRunning && readWaitMs > 0 && callElapsedMs >= 200
					? 50
					: codeChecksPollDelayMs(pollAttempt++, folder.checksPollMs);
			try {
				await setTimeout(delayMs, undefined, {
					signal: pollLive,
				});
			} catch {
				if (signal.aborted || budget.aborted) return await stopped(overBudget);
				if (cancel?.aborted) return await stopped(siblingCancelled);
				return await stopped(overBudget);
			}
		}
		const alreadyCancelled = cancel?.aborted ?? false;
		if (receipt.state !== "succeeded" && !alreadyCancelled) onNonSuccess?.();
		if (receipt.state === "unconfirmed") uncertain();
		let tail = "",
			unread: unknown;
		if (receipt.state === "failed" && !copy && !alreadyCancelled)
			try {
				const end = await transport.read(scope, { commandId, tail: true, limit: 16384 }, live);
				const first = end.log.offset > 0 ? end.output.indexOf("\n") : -1;
				tail = codeChecksTail(
					first >= 0 && first < end.output.length - 1 ? end.output.slice(first + 1) : end.output,
				);
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				unread = error;
			}
		try {
			const hidden = await transport.hidden(commandId, live);
			if (hidden === "unconfirmed") uncertain();
			if (hidden !== undefined) return { why: "machine", code: `CODE_CHECKS_${hidden.toUpperCase()}`, ended: true };
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			return { ...(budget.aborted ? overBudget : failed(error)), ended: true };
		}
		return { receipt, tail, ...(unread === undefined ? {} : { error: unread }) };
	}

	async stopChecksCommand(
		transport: LxdCodingFolderCommandTransport,
		scope: CloudCodingCommandScope,
		commandId: string,
		folder: CodingHostFolderOptions,
		turn?: AbortSignal,
	): Promise<"ended" | "lost" | "unkept" | "running"> {
		const bound = AbortSignal.timeout(folder.checksStopMs ?? CODE_CHECKS_STOP_MS);
		const checked = turn ? AbortSignal.any([turn, bound]) : bound;
		let pollAttempt = 0;
		for (;;) {
			try {
				const { state } = await transport.cancel(scope, commandId, checked);
				if (state === "unconfirmed") return "lost";
				if (state !== "running") return "ended";
			} catch (error) {
				if (turn?.aborted) throw turn.reason;
				if (error instanceof Error && error.message === "CODING_COMMAND_UNKNOWN") return "unkept";
				try {
					if ((await transport.hidden(commandId, checked)) === "machine_stopped") return "ended";
				} catch {
					if (turn?.aborted) throw turn.reason;
				}
			}
			try {
				await setTimeout(codeChecksPollDelayMs(pollAttempt++, folder.checksPollMs), undefined, { signal: checked });
			} catch {
				if (turn?.aborted) throw turn.reason;
				return "running";
			}
		}
	}

	async #readChecksOutput(
		transport: LxdCodingFolderCommandTransport,
		scope: CloudCodingCommandScope,
		commandId: string,
		initial: CloudCodingCommandReceipt,
		maxBytes: number,
		signal: AbortSignal,
	): Promise<{ text: string; truncated: boolean }> {
		if (initial.log.offset === 0 && !initial.truncated) {
			return { text: initial.output, truncated: false };
		}
		if (initial.log.totalBytes > maxBytes) {
			return { text: "", truncated: true };
		}
		let offset = 0;
		let text = "";
		while (offset < initial.log.totalBytes) {
			const page = await transport.read(scope, { commandId, offset, limit: 65536 }, signal);
			if (page.log.nextOffset <= offset) break;
			text += page.output;
			offset = page.log.nextOffset;
			if (Buffer.byteLength(text, "utf8") > maxBytes) return { text: "", truncated: true };
		}
		return { text, truncated: false };
	}

	async #readChangedPaths(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: {
			home: string;
			base: Readonly<Record<string, string>>;
			repository: string;
			baseBranch: string;
			commit: string;
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
			budget: AbortSignal;
			commandId: string;
			step: Record<string, unknown>;
		},
		signal: AbortSignal,
	): Promise<readonly string[] | undefined> {
		if (run.budget.aborted || signal.aborted) return undefined;
		try {
			const transport = this.#context.folderTransport(folder, ready, {
				cwd: run.home,
				environment: {
					...run.base,
					QORPERA_CHECKS_REPOSITORY: run.repository,
					QORPERA_CHECKS_BASE_BRANCH: run.baseBranch,
					QORPERA_CHECKS_COMMIT: run.commit,
				},
				authorize: run.authorize,
			});
			const command = {
				commandId: run.commandId,
				inputSha256: digest(
					JSON.stringify({
						schema: "qorpera.code-checks-diff/v1",
						commit: run.commit,
						baseBranch: run.baseBranch,
					}),
				),
				command: CODE_CHECKS_DIFF,
				timeoutMs: CODE_CHECKS_DIFF_MS,
			};
			const bounded = AbortSignal.any([run.budget, AbortSignal.timeout(CODE_CHECKS_DIFF_MS + 15_000)]);
			const ended = await this.checksCommand(transport, ready.scope, command, true, bounded, signal, folder);
			if ("cancelled" in ended || "why" in ended || ended.receipt.state !== "succeeded") return undefined;
			const full = await this.#readChecksOutput(
				transport,
				ready.scope,
				command.commandId,
				ended.receipt,
				256 * 1024,
				AbortSignal.any([signal, bounded]),
			);
			if (full.truncated) return undefined;
			const marker = "QORPERA_DIFF_OK\n";
			if (!full.text.startsWith(marker)) return undefined;
			const body = full.text.slice(marker.length);
			if (body.length === 0) return [];
			if (!body.endsWith("\0")) return undefined;
			return body.split("\0").filter((entry) => entry.length > 0);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "diff", ...run.step, error });
			return undefined;
		}
	}

	async #saveCheckCaches(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: {
			home: string;
			base: Readonly<Record<string, string>>;
			repository: string;
			commit: string;
			caches: readonly CodeCheckCache[];
			repoCacheRoot: string;
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
			budget: AbortSignal;
			trackedCommandId: string;
			commandId: string;
			step: Record<string, unknown>;
		},
		signal: AbortSignal,
	): Promise<void> {
		if (run.budget.aborted || signal.aborted || !ready.folder) return;
		try {
			const candidatePaths = [...new Set(run.caches.flatMap((spec) => spec.paths))];
			if (candidatePaths.length === 0) return;
			const nonce = randomBytes(12).toString("hex");
			const bounded = AbortSignal.any([signal, run.budget, AbortSignal.timeout(CODE_CHECKS_CACHE_SAVE_MS + 30_000)]);
			// WHY: Query tracked paths as the session user against platform-owned repo.git so root never runs git on session files.
			const trackedTransport = this.#context.folderTransport(folder, ready, {
				cwd: run.home,
				environment: {
					...run.base,
					QORPERA_CHECKS_REPOSITORY: run.repository,
					QORPERA_CHECKS_COMMIT: run.commit,
					QORPERA_CHECKS_CACHE_PATHS: JSON.stringify(candidatePaths),
					QORPERA_CHECKS_TRACKED_NONCE: nonce,
				},
				authorize: run.authorize,
			});
			const trackedCommand = {
				commandId: run.trackedCommandId,
				inputSha256: digest(
					JSON.stringify({
						schema: "qorpera.code-checks-cache-tracked/v1",
						commit: run.commit,
						paths: candidatePaths,
					}),
				),
				command: CODE_CHECKS_CACHE_TRACKED,
				timeoutMs: CODE_CHECKS_DIFF_MS,
			};
			const trackedEnded = await this.checksCommand(
				trackedTransport,
				ready.scope,
				trackedCommand,
				true,
				bounded,
				signal,
				folder,
			);
			if ("cancelled" in trackedEnded || "why" in trackedEnded || trackedEnded.receipt.state !== "succeeded") return;
			const trackedOut = await this.#readChecksOutput(
				trackedTransport,
				ready.scope,
				trackedCommand.commandId,
				trackedEnded.receipt,
				64 * 1024,
				bounded,
			);
			if (trackedOut.truncated) return;
			const prefix = `QORPERA_CACHE_UNTRACKED:${nonce}:`;
			const line = trackedOut.text.split("\n").find((entry) => entry.startsWith(prefix));
			if (!line) return;
			const parsedUntracked: unknown = JSON.parse(line.slice(prefix.length));
			if (!Array.isArray(parsedUntracked)) return;
			const untracked = new Set(parsedUntracked.filter((entry): entry is string => typeof entry === "string"));
			const filteredCaches = run.caches
				.map((spec) => ({ ...spec, paths: spec.paths.filter((rel) => untracked.has(rel)) }))
				.filter((spec) => spec.paths.length > 0);
			if (filteredCaches.length === 0) return;

			const inputSha256 = digest(
				JSON.stringify({
					schema: "qorpera.code-checks-cache-save/v1",
					caches: filteredCaches,
					root: run.repoCacheRoot,
				}),
			);
			await run.authorize("start", ready.scope, run.commandId, inputSha256, bounded);
			// WHY: Root exec drops to ready.folder.uid to stream session files via dir_fd+O_NOFOLLOW while writing 0755 root:root caches.
			const result = await folder.client.execInstanceStream(
				ready.machine.project,
				lxdCodingMachineName(ready.machine.machineId),
				{
					command: [
						"/usr/bin/env",
						`QORPERA_CHECKS_ROOT=${run.base.QORPERA_CHECKS_ROOT ?? ""}`,
						`QORPERA_CHECKS_NAME=${run.base.QORPERA_CHECKS_NAME ?? ""}`,
						`QORPERA_CHECKS_UID=${ready.folder.uid}`,
						`QORPERA_CHECKS_GID=${ready.folder.uid}`,
						`QORPERA_CHECKS_CACHES=${JSON.stringify(filteredCaches)}`,
						`QORPERA_CHECKS_CACHE_ROOT=${run.repoCacheRoot}`,
						`QORPERA_CHECKS_CACHE_GLOBAL_ROOT=${CODING_CHECK_CACHES.root}`,
						`QORPERA_CHECKS_CACHE_LIMIT_BYTES=${CODING_CHECK_CACHES.limitBytes}`,
						"/bin/bash",
						"--noprofile",
						"--norc",
						"-s",
					],
					stdin: Buffer.from(CODE_CHECKS_CACHE_SAVE),
					maxStdoutBytes: 16384,
					maxStderrBytes: 16384,
					timeoutMs: CODE_CHECKS_CACHE_SAVE_MS,
				},
				bounded,
			);
			if (result.exitCode !== 0 && result.exitCode !== 91) {
				this.#context.report({
					event: "code-checks-error",
					step: "cache-save",
					...run.step,
					exitCode: result.exitCode,
				});
			}
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "cache-save", ...run.step, error });
		}
	}

	async #persistCheckRun(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: {
			dir: string;
			base: Readonly<Record<string, string>>;
			areaPath: string;
			runId: string;
			logs: readonly { src: string; name: string }[];
			artifacts: readonly {
				check: string;
				format: CodeCheckArtifactFormat;
				paths: readonly string[];
				extract: boolean;
			}[];
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
			budget: AbortSignal;
			commandId: string;
			dropCommandId: string;
			step: Record<string, unknown>;
		},
		signal: AbortSignal,
	): Promise<{
		readonly failedTests?: readonly FailedTestCase[];
		readonly persistedLog?: string;
		readonly artifactsDir?: string;
	}> {
		if (run.budget.aborted || signal.aborted || (run.logs.length === 0 && run.artifacts.length === 0)) return {};
		// WHY: _check-runs/ is advisory diagnostic storage (sessions may write there; landing gates never read it); retains the latest 20 runs.
		const persistRel = `${run.areaPath}/_check-runs/${run.runId}`;
		const persistDir = `${CODING_FOLDER_COMPANY_ROOT}/${persistRel}`;
		const nonce = randomBytes(12).toString("hex");
		const specJson = JSON.stringify({ logs: run.logs, artifacts: run.artifacts });
		const own: Record<string, string> = {
			...run.base,
			QORPERA_CHECKS_PERSIST_DIR: persistDir,
			QORPERA_CHECKS_PERSIST_REL: persistRel,
			QORPERA_CHECKS_PERSIST_SPEC: specJson,
			QORPERA_CHECKS_PERSIST_KEEP_RUNS: "20",
			QORPERA_CHECKS_ARTIFACT_NONCE: nonce,
		};
		let secretNames: string[] = [];
		try {
			const secrets = this.#context.sessionSecrets(ready);
			if (secrets) {
				const resolved = await secrets.resolve(
					{
						companyId: ready.machine.companyId,
						workerId: ready.claim.workerId,
						machineId: ready.machine.machineId,
						commandId: run.commandId,
						kind: "command",
					},
					AbortSignal.any([signal, run.budget]),
				);
				secretNames = Object.keys(resolved.environment)
					.filter(
						(entryName) =>
							!Object.hasOwn(own, entryName) &&
							entryName !== "QORPERA_CHECKS_SECRET_NAMES" &&
							!CODING_FOLDER_SESSION_NAMES.has(entryName),
					)
					.sort();
			}
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "persist-secrets", ...run.step, error });
			return {};
		}
		try {
			const transport = this.#context.folderTransport(folder, ready, {
				cwd: `${run.dir}/src`,
				environment: {
					...own,
					QORPERA_CHECKS_SECRET_NAMES: secretNames.join(" "),
				},
				authorize: run.authorize,
			});
			const command = {
				commandId: run.commandId,
				inputSha256: digest(
					JSON.stringify({
						schema: "qorpera.code-checks-persist/v1",
						rel: persistRel,
						spec: specJson,
					}),
				),
				command: CODE_CHECKS_PERSIST,
				timeoutMs: CODE_CHECKS_PERSIST_MS,
			};
			const bounded = AbortSignal.any([run.budget, AbortSignal.timeout(CODE_CHECKS_PERSIST_MS + 30_000)]);
			const ended = await this.checksCommand(transport, ready.scope, command, true, bounded, signal, folder);
			if ("cancelled" in ended || "why" in ended) return {};
			const full = await this.#readChecksOutput(
				transport,
				ready.scope,
				command.commandId,
				ended.receipt,
				640 * 1024,
				AbortSignal.any([signal, bounded]),
			);
			const parsed = parsePersistedChecksOutput(full.text, nonce, persistRel);
			const failedTests = parsed.artifacts.length > 0 ? parseCheckFailureArtifacts(parsed.artifacts) : undefined;
			let persistedDir: string | undefined;
			let persistedLog: string | undefined;
			if (ended.receipt.state === "succeeded" && parsed.persistedDir !== undefined) {
				const boundary = this.#context.folderBoundary(folder, ready.machine);
				const judged = await this.#context.siteBoundary(
					boundary,
					ready,
					folder,
					run.budget,
					run.step,
					false,
					signal,
				);
				if (judged === "saved") {
					persistedDir = parsed.persistedDir;
					persistedLog = parsed.persistedLog;
				} else {
					await this.#dropPersistedCheckRun(ready, folder, { ...run, persistDir }, signal);
					await this.#context.siteBoundary(boundary, ready, folder, run.budget, run.step, true, signal);
				}
			} else if (ended.receipt.state === "failed" && ended.receipt.exitCode !== 91) {
				await this.#dropPersistedCheckRun(ready, folder, { ...run, persistDir }, signal);
			}
			return {
				...(failedTests && failedTests.length > 0 ? { failedTests } : {}),
				...(persistedLog !== undefined ? { persistedLog } : {}),
				...(persistedDir !== undefined ? { artifactsDir: persistedDir } : {}),
			};
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "persist", ...run.step, error });
			return {};
		}
	}

	async #dropPersistedCheckRun(
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		run: {
			dir: string;
			base: Readonly<Record<string, string>>;
			persistDir: string;
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
			budget: AbortSignal;
			dropCommandId: string;
			step: Record<string, unknown>;
		},
		signal: AbortSignal,
	): Promise<void> {
		if (run.budget.aborted || signal.aborted) return;
		try {
			const transport = this.#context.folderTransport(folder, ready, {
				cwd: `${run.dir}/src`,
				environment: {
					...run.base,
					QORPERA_CHECKS_PERSIST_DIR: run.persistDir,
				},
				authorize: run.authorize,
			});
			const command = {
				commandId: run.dropCommandId,
				inputSha256: digest(
					JSON.stringify({
						schema: "qorpera.code-checks-persist-drop/v1",
						dir: run.persistDir,
					}),
				),
				command: CODE_CHECKS_PERSIST_DROP,
				timeoutMs: CODE_CHECKS_PERSIST_DROP_MS,
			};
			const bounded = AbortSignal.any([run.budget, AbortSignal.timeout(CODE_CHECKS_PERSIST_DROP_MS + 15_000)]);
			await this.checksCommand(transport, ready.scope, command, true, bounded, signal, folder);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.#context.report({ event: "code-checks-error", step: "persist-drop", ...run.step, error });
		}
	}

	async #checksLookAgain(
		claim: CodingSessionClaim,
		ready: CodingHostPrepared,
		folder: CodingHostFolderOptions,
		home: string,
		environment: Readonly<Record<string, string>>,
		authorize: LxdCodingFolderCommandTransportOptions["authorize"],
		said: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<string | undefined> {
		const uncertain = this.#checksUncertain.get(claim.workerId);
		for (const commandId of [...(uncertain ?? [])]) {
			let end: "ended" | "lost" | "unkept" | "running" = "running";
			try {
				end = await this.stopChecksCommand(
					this.#context.folderTransport(folder, ready, { cwd: home, environment, authorize }),
					ready.scope,
					commandId,
					folder,
					signal,
				);
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				this.#context.report({ event: "code-checks-error", step: "looked", ...said, error });
			}
			this.#context.report({ event: "code-checks", step: "looked", ...said, commandId, end });
			if (end === "running") return commandId;
			uncertain?.delete(commandId);
			if (uncertain?.size === 0) this.#checksUncertain.delete(claim.workerId);
		}
		return undefined;
	}

	#markChecksMayRun(workerId: string, commandId: string): void {
		const commands = this.#checksMayRun.get(workerId) ?? new Set<string>();
		this.#checksMayRun.set(workerId, commands.add(commandId));
	}
}
