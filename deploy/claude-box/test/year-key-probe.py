#!/usr/bin/env python3
"""What the pinned, unmodified Claude Code does with a year-long key (claude setup-token, CLAUDE_CODE_OAUTH_TOKEN), read
against year-key-stub.py behind usage-proxy.py. No real sign-in: every key is made up.
The passes named reader_* run Qorpera's own code (year-key-reader.ts) over the same program and stub.
Usage: year-key-probe.py ROOT CLAUDE CA CERT KEY [PASS...]"""
import fcntl, glob, json, os, pty, re, select, shutil, signal, socket, struct, subprocess, sys, termios, time
from urllib.parse import parse_qs, urlparse

ROOT, CLAUDE, CA, CERT, KEY = sys.argv[1:6]
ONLY = sys.argv[6:]
HERE = os.path.dirname(os.path.abspath(__file__))
PROXY = os.environ.get("USAGE_PROXY", os.path.join(HERE, "usage-proxy.py"))
ANSI = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_78=>]|[\x00-\x08\x0b-\x1f\x7f]")
SIGN_IN = ("platform.claude.com", "api.anthropic.com")
RUN = ("api.anthropic.com",)


def plain(text):
    text = re.sub(r"\x1b\[(\d*)C", lambda m: " " * int(m.group(1) or 1), text)
    return ANSI.sub("", text)


def key(tag):
    return "sk-ant-oat01-YKCAN" + f"ARY{tag}x" + os.urandom(44).hex()[:82] + "AA"


def hide(text):
    return re.sub(r"sk-ant-[A-Za-z0-9_-]+", lambda m: f"<key of {len(m.group(0))}>", text)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Pass:
    def __init__(self, name, scen, allow=RUN):
        self.d = os.path.join(ROOT, name)
        shutil.rmtree(self.d, ignore_errors=True)
        for sub in ("cfg", "home", "work"):
            os.makedirs(os.path.join(self.d, sub), mode=0o700)
        self.cfg = os.path.join(self.d, "cfg")
        self.scen = os.path.join(self.d, "scenario.json")
        json.dump(scen, open(self.scen, "w"))
        allowf = os.path.join(self.d, "allow")
        open(allowf, "w").write("\n".join(allow) + "\n")
        sp, pp = free_port(), free_port()
        self.slog, self.plog = os.path.join(self.d, "stub.jsonl"), os.path.join(self.d, "proxy.jsonl")
        self.procs = [subprocess.Popen([sys.executable, os.path.join(HERE, "year-key-stub.py"), str(sp), self.scen, self.slog, CERT, KEY], stdout=subprocess.PIPE, text=True),
                      subprocess.Popen([sys.executable, PROXY, str(pp), str(sp), allowf, self.plog], stdout=subprocess.PIPE, text=True)]
        for p in self.procs:
            p.stdout.readline()
        self.env = {"HOME": os.path.join(self.d, "home"), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": "UTC",
                    "CLAUDE_CONFIG_DIR": self.cfg, "HTTPS_PROXY": f"http://127.0.0.1:{pp}", "NODE_EXTRA_CA_CERTS": CA,
                    "DISABLE_AUTOUPDATER": "1", "NO_COLOR": "1", "DISABLE_TELEMETRY": "1", "DISABLE_ERROR_REPORTING": "1"}

    def close(self):
        for p in self.procs:
            p.terminate()
            p.wait()

    def logs(self):
        lines = lambda p: [json.loads(x) for x in open(p)] if os.path.exists(p) else []
        return {"requests": [{k: v for k, v in r.items() if v not in (None, False)} for r in lines(self.slog)],
                "connects": sorted({(c["host"], c["passed"]) for c in lines(self.plog)}),
                "files": sorted(os.path.relpath(os.path.join(r, f), self.cfg) for r, _, fs in os.walk(self.cfg) for f in fs),
                "keyInFiles": self.key_in_files()}

    def key_in_files(self):
        found = []
        for top in ("cfg", "home", "work"):
            for r, _, fs in os.walk(os.path.join(self.d, top)):
                for f in fs:
                    try:
                        if b"YKCANARY" in open(os.path.join(r, f), "rb").read():
                            found.append(os.path.relpath(os.path.join(r, f), self.d))
                    except OSError:
                        pass
        return found

    def pipe(self, argv, stdin="", env=None, fd_key=None, timeout=60, until=None):
        r = None
        fds = ()
        env = {**self.env, "TERM": "dumb", **(env or {})}
        if fd_key is not None:
            r, w = os.pipe()
            os.write(w, fd_key.encode())
            os.close(w)
            env["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"] = str(r)
            fds = (r,)
        child = subprocess.Popen([CLAUDE, *argv], cwd=os.path.join(self.d, "work"), env=env, stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, pass_fds=fds)
        if r is not None:
            os.close(r)
        child.stdin.write(stdin)
        child.stdin.flush()
        out, t0 = [], time.time()
        if until is None:
            child.stdin.close()
        while time.time() - t0 < timeout:
            ready, _, _ = select.select([child.stdout], [], [], 0.5)
            if ready:
                line = child.stdout.readline()
                if not line:
                    break
                out.append(line.rstrip("\n"))
                if until and until in line:
                    break
            elif child.poll() is not None:
                break
        try:
            child.stdin.close()
        except Exception:
            pass
        try:
            rc = child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            rc = "killed"
        return {"rc": rc, "secs": round(time.time() - t0, 1), "out": out + child.stdout.read().splitlines(), "stderr": child.stderr.read()[-1500:]}

    def tty(self, argv, code=None, env=None, cols=400, timeout=40):
        pid, fd = pty.fork()
        if pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 50, cols, 0, 0))
            os.chdir(os.path.join(self.d, "work"))
            os.execve(CLAUDE, [CLAUDE, *argv], {**self.env, "TERM": "xterm-256color", **(env or {})})
        raw, t0, sent, before = bytearray(), time.time(), False, 0
        while time.time() - t0 < timeout:
            ready, _, _ = select.select([fd], [], [], 0.3)
            if ready:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                raw.extend(chunk)
            text = plain(raw.decode("utf-8", "replace"))
            if code is not None and not sent and re.search(r"Paste\s*code\s*here", text):
                time.sleep(0.5)
                link = None
                open(os.path.join(self.d, "raw-before"), "wb").write(bytes(raw))
                before = len(raw)
                os.write(fd, (code + "#" + (link.group(1) if link else "none")).encode())
                time.sleep(0.5)
                os.write(fd, b"\r")
                sent = True
        done, status = os.waitpid(pid, os.WNOHANG)
        if not done:
            os.kill(pid, signal.SIGKILL)
            _, status = os.waitpid(pid, 0)
        os.close(fd)
        decode = lambda b: [x for x in re.split(r"[\r\n]+", plain(b.decode("utf-8", "replace"))) if x.strip()]
        return {"ended": bool(done), "status": status, "secs": round(time.time() - t0, 1), "sent": sent, "before": decode(bytes(raw[:before or len(raw)])), "after": decode(bytes(raw[before:])) if before else []}


def link_of(lines):
    text = "".join(lines)
    m = re.search(r"https://\S+", text)
    if not m:
        return None
    u = urlparse(m.group(0))
    q = parse_qs(u.query)
    return {"host": u.netloc, "path": u.path, **{k: (v[0] if k not in ("code_challenge", "state") else f"<{len(v[0])}>") for k, v in q.items()}}


USAGE_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", "user", "--strict-mcp-config", "--tools", ""]
ASK = json.dumps({"type": "control_request", "request_id": "u1", "request": {"subtype": "get_usage", "skip_behaviors": True}}) + "\n"
SAY = ["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--setting-sources", "user", "--tools", "", "--model", "claude-opus-5-6"]


def show(name, result, p):
    print(f"=== {name}")
    print(hide(json.dumps({**result, **p.logs()}, indent=1, ensure_ascii=False)))
    p.close()


def events(result, *types):
    got = []
    for line in result["out"]:
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") in types:
            got.append(e)
    return got


def setup_tty():
    p = Pass("setup-tty", {"key": key("TTY")}, SIGN_IN)
    r = p.tty(["setup-token"], code="made-up-code")
    show("setup-token on a terminal", {**r, "link": link_of(r["before"])}, p)


def setup_profile():
    p = Pass("setup-profile", {"key": key("PRO"), "profile": True}, SIGN_IN)
    r = p.tty(["setup-token"], code="made-up-code")
    show("setup-token, the account's profile answered", {"after": r["after"], "claudeJson": open(os.path.join(p.cfg, ".claude.json")).read()}, p)


def reset_flags():
    p = Pass("reset-flags", {"key": "", "flags": {"tengu_cedar_ember": {"enabled": True}}})
    json.dump({"hasCompletedOnboarding": True}, open(os.path.join(p.cfg, ".claude.json"), "w"))
    for name in ("DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING"):
        p.env.pop(name)
    r = p.tty(["/limit-reset"], env={"CLAUDE_CODE_OAUTH_TOKEN": key("RSF"), "CLAUDE_CODE_SANDBOXED": "1"}, timeout=15, cols=160)
    show("/limit-reset with the key, the feature on", {"tail": r["before"][-3:]}, p)


def setup_tty_narrow():
    p = Pass("setup-tty-narrow", {"key": key("TTYN")}, SIGN_IN)
    r = p.tty(["setup-token"], code="made-up-code", cols=80)
    show("setup-token on a narrow terminal", r, p)


def setup_refused():
    p = Pass("setup-refused", {"key": key("REF"), "exchange": "refuse"}, SIGN_IN)
    r = p.tty(["setup-token"], code="made-up-code", timeout=15)
    show("setup-token, the code refused", r, p)


def setup_pipe():
    p = Pass("setup-pipe", {"key": key("PIPE")}, SIGN_IN)
    show("setup-token on pipes", p.pipe(["setup-token"], timeout=15, until="never"), p)


def usage_fd():
    p = Pass("usage-fd", {"key": ""})
    r = p.pipe(USAGE_ARGS, ASK, fd_key=key("UFD"), until='"control_response"')
    show("get_usage with the key on a descriptor", {"rc": r["rc"], "answer": events(r, "control_response"), "stderr": r["stderr"]}, p)


def usage_scoped():
    p = Pass("usage-scoped", {"key": "", "usageForbidden": True})
    r = p.pipe(USAGE_ARGS, ASK, fd_key=key("USC"), until='"control_response"', env={"CLAUDE_CODE_OAUTH_SCOPES": "user:inference user:profile"})
    show("get_usage, the scopes claimed by hand, Anthropic refusing", {"rc": r["rc"], "answer": events(r, "control_response"), "stderr": r["stderr"]}, p)


def say_fd():
    p = Pass("say-fd", {"key": ""})
    r = p.pipe(SAY, "Hello", fd_key=key("SAY"))
    init = events(r, "system")
    show("one message with the key on a descriptor", {"rc": r["rc"], "apiKeySource": [e.get("apiKeySource") for e in init][:1], "limits": events(r, "rate_limit_event"), "result": events(r, "result"), "stderr": r["stderr"]}, p)


def say_limit():
    p = Pass("say-limit", {"key": "", "headers": {"status": "rejected", "claim": "seven_day", "7d": 1.0}})
    r = p.pipe(SAY, "Hello", fd_key=key("LIM"))
    show("one message at the week's limit", {"rc": r["rc"], "limits": events(r, "rate_limit_event"), "result": events(r, "result"), "stderr": r["stderr"]}, p)


def say_refused():
    p = Pass("say-refused", {"key": "", "unauthorized": "OAuth token has expired. Please obtain a new token or refresh your existing token."})
    r = p.pipe(SAY, "Hello", fd_key=key("EXP"))
    show("one message, the key refused", {"rc": r["rc"], "assistant": events(r, "assistant"), "result": events(r, "result"), "stderr": r["stderr"]}, p)


def status():
    p = Pass("status", {"key": ""}, SIGN_IN)
    r = p.pipe(["auth", "status", "--json"], fd_key=key("STA"))
    show("auth status with the key", r, p)


def reset():
    p = Pass("reset", {"key": ""})
    json.dump({"hasCompletedOnboarding": True}, open(os.path.join(p.cfg, ".claude.json"), "w"))
    r = p.tty(["/limit-reset"], env={"CLAUDE_CODE_OAUTH_TOKEN": key("RST"), "CLAUDE_CODE_SANDBOXED": "1"}, timeout=12, cols=160)
    show("/limit-reset with the key", {"tail": r["before"][-12:]}, p)


def leaks(pids_of):
    """Every process of this account whose arguments or environment hold a made-up key."""
    found = set()
    for path in glob.glob("/proc/[0-9]*/cmdline") + glob.glob("/proc/[0-9]*/environ"):
        try:
            data = open(path, "rb").read()
        except OSError:
            continue
        if pids_of.encode() in data:
            found.add(path.rsplit("/", 1)[1] + " " + data[:60].decode("utf-8", "replace"))
    return sorted(found)


def reader(name, scen, mode, allow):
    tag = name.replace("-", "").upper()
    p = Pass("reader-" + name, {"key": key(tag), **scen}, allow)
    child = subprocess.Popen([os.environ["YEAR_KEY_NODE"], os.environ["YEAR_KEY_READER"], mode, CLAUDE, os.path.join(p.d, "work"), p.env["HTTPS_PROXY"], CA],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    child.stdin.write(json.load(open(p.scen))["key"])
    child.stdin.close()
    found = set()
    while child.poll() is None:
        found.update(leaks("YKCAN" + f"ARY{tag}x"))
        time.sleep(0.05)
    show("Qorpera's reader: " + name, {"rc": child.returncode, "said": child.stdout.read(), "keyInProcesses": sorted(found),
                                       "left": sorted(os.listdir(os.path.join(p.d, "work")))}, p)


def reader_sign_in():
    reader("sign-in", {}, "sign-in", SIGN_IN)


def reader_code_refused():
    reader("code-refused", {"exchange": "refuse"}, "sign-in", SIGN_IN)


def reader_usage():
    reader("usage", {}, "usage", RUN)


def reader_at_limit():
    reader("at-limit", {"headers": {"status": "rejected", "claim": "seven_day", "7d": 1.0}}, "usage", RUN)


def reader_key_refused():
    reader("key-refused", {"unauthorized": "OAuth token has expired."}, "usage", RUN)


PASSES = [setup_tty, setup_profile, reset_flags, setup_tty_narrow, setup_refused, setup_pipe, usage_fd, usage_scoped, say_fd, say_limit, say_refused, status, reset, reader_sign_in, reader_code_refused, reader_usage, reader_at_limit, reader_key_refused]
for run in PASSES:
    if not ONLY or run.__name__ in ONLY:
        run()
