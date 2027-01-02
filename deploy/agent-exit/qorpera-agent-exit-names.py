#!/usr/bin/env python3

import argparse
import concurrent.futures
import importlib.util
import ipaddress
import json
import os
import re
import stat
import subprocess
import sys
import time


def load_plug():
    """The agent plug's module (its client map entries, files and times), from beside this file."""
    path = os.environ.get("QORPERA_AGENT_EXIT_PLUG") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "qorpera-agent-plug.py")
    spec = importlib.util.spec_from_file_location("qorpera_agent_plug", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


plug = load_plug()

RULES_SCHEMA = "qorpera.agent-exit-rules/v1"
STATUS_SCHEMA = "qorpera.agent-exit-names/v1"
APPLIED_SCHEMA = "qorpera.agent-exit-rules-applied/v1"
APPLIED_MAX = 500
GATEWAY = "10.210.0.1"
MAIN_PORT = 53
PORTS = range(10001, 20000)
UNIT = re.compile(r"^qorpera-agent-exit-resolver@([0-9]{1,5})\.service$")
MODES = ("open", "only-listed")
LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
NAME = re.compile(rf"(?:\*\.)?(?:{LABEL}\.)*{LABEL}")
LAST_LABEL_DIGITS = re.compile(r"(?:^|\.)[0-9]+\Z")
MAX_NAMES = 1000
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
MAX_RULES_BYTES = 64 * 1024 * 1024
START_GRACE = 10
READER_SILENT = 30
READER_FAILING = 120
UNKNOWN_GRACE = 30
SUBPROCESS_TIMEOUT = 15
_TIMEOUT_EXPIRED = subprocess.TimeoutExpired
_COMPLETED_PROCESS = subprocess.CompletedProcess


def _monotonic():
    return getattr(time, "monotonic", time.time)()


def valid_name(value):
    if not isinstance(value, str) or not NAME.fullmatch(value):
        return False
    name = value[2:] if value.startswith("*.") else value
    return len(name) <= 253 and not LAST_LABEL_DIGITS.search(name)


def company_rules(value):
    """One company's rules as the rules reader writes them (its companyRules), or None when anything is not."""
    if not isinstance(value, dict) or sorted(value) != ["allow", "block", "mode", "version"]:
        return None
    if not isinstance(value["version"], str) or not UUID.fullmatch(value["version"]) or value["mode"] not in MODES:
        return None
    for key in ("block", "allow"):
        names = value[key]
        if not isinstance(names, list) or len(names) > MAX_NAMES or not all(valid_name(n) for n in names):
            return None
        if len(set(names)) != len(names):
            return None
    if set(value["block"]) & set(value["allow"]):
        return None
    return value


def read_whole(path, limit, known_key=None):
    """A regular file's bytes, never through a link (as the plug reads its folders)."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not a regular file")
        key = (st.st_ino, st.st_mtime_ns, st.st_size)
        if known_key is not None and key == known_key:
            return None, key
        chunks, size = [], 0
        while chunk := os.read(fd, 1 << 20):
            chunks.append(chunk)
            size += len(chunk)
            if size > limit:
                raise ValueError("too large")
    finally:
        os.close(fd)
    return b"".join(chunks), key


def parse_rules(data):
    """{company: None (no rules) | rules | False (not usable)} from rules.json's bytes. Raises ValueError when the file
    as a whole is not as the reader writes it."""
    value = json.loads(data.decode("utf-8"))
    if not isinstance(value, dict) or value.get("schema") != RULES_SCHEMA or not isinstance(value.get("companies"), dict):
        raise ValueError("not a rules file")
    companies = {}
    for company, entry in value["companies"].items():
        if not plug.ID.match(company):
            raise ValueError("a company that is not an id")
        companies[company] = None if entry is None else (company_rules(entry) or False)
    return companies


def covers(block, name):
    """Whether the blocked name `block` covers every name the allowed name `name` does (a name covers itself and every
    name under it, `*.x` only the names under x)."""
    wide, narrow = block.removeprefix("*."), name.removeprefix("*.")
    if narrow.endswith("." + wide):
        return True
    return narrow == wide and (not block.startswith("*.") or name.startswith("*."))


def servers_text(rules, upstreams=()):
    blocked_names = sorted(set(rules["block"]))
    blocked = "".join(f"server=/{name}/\n" for name in blocked_names)
    if rules["mode"] != "only-listed":
        return blocked
    block_exact = set()
    block_wild = set()
    for b in blocked_names:
        if b.startswith("*."):
            block_wild.add(b[2:])
        else:
            block_exact.add(b)
            block_wild.add(b)

    def is_covered(name):
        wild = name.startswith("*.")
        narrow = name[2:] if wild else name
        if narrow in block_exact or (wild and narrow in block_wild):
            return True
        dot = narrow.find(".")
        while dot != -1:
            if narrow[dot + 1:] in block_wild:
                return True
            dot = narrow.find(".", dot + 1)
        return False

    allowed = [name for name in sorted(set(rules["allow"])) if not is_covered(name)]
    return "server=/#/\n" + "".join(f"server=/{name}/{u}\n" for name in allowed for u in upstreams) + blocked


def narrower(before, after):
    """Whether the servers file `after` leaves a name unanswered that `before` asked the upstreams for: a line asking
    is gone, or a new one answers itself."""
    def lines(text, asking):
        return {line for line in text.splitlines() if line.startswith("server=/") and
                (not line.endswith("/")) == asking}
    return bool(lines(before, True) - lines(after, True)) or bool(lines(after, False) - lines(before, False))


def object_lines(port):
    """An only-listed company's allow_P set and only_P chain (E8c), made again if they are there: TCP 443 to an address
    its resolver gave out for an allowed name goes on to the open chain, everything else is refused (with the mark the
    logger reads as not_listed). The flow gets ct mark 1, so the server name check (E8c-2, qorpera-agent-exit-sni.nft)
    reads its ClientHello while it is loaded."""
    family, table = plug.EXIT_TABLE
    return [f"add set {family} {table} allow_{port} {{ type ipv4_addr; size 65536; }}",
            f"add chain {family} {table} only_{port}",
            f"flush chain {family} {table} only_{port}",
            f"add rule {family} {table} only_{port} tcp dport 443 ip daddr @allow_{port} ct mark set 1 goto open",
            f'add rule {family} {table} only_{port} meta mark set 0x80000004 counter name "refused_not_listed" goto refuse']


def only_chains(text, table):
    """The ports of the only_P chains in the exit's table, from `nft -j list chains`."""
    found = set()
    for item in json.loads(text).get("nftables", []):
        chain = item.get("chain") or {}
        m = re.fullmatch(r"only_([0-9]{5})", str(chain.get("name", "")))
        if chain.get("table") == table and m:
            found.add(int(m.group(1)))
    return found


def verified_clients(state_dir, cache=None):
    """{address: company} for each machine the agent plug verified: the company of its own copy of the entry
    (<state-dir>/seen/<address>), only while <state-dir>/verified/<address> exists (the logger reads it the same way)."""
    cache = {} if cache is None else cache
    seen = os.path.join(state_dir, "seen")
    found = {}
    try:
        names = os.listdir(seen)
    except FileNotFoundError:
        names = []
    for address in names:
        if address.startswith(".") or not os.path.lexists(os.path.join(state_dir, "verified", address)):
            continue
        path = os.path.join(seen, address)
        try:
            st = os.lstat(path)
            key = (st.st_ino, st.st_mtime_ns, st.st_size)
            if cache.get(address, (None,))[0] != key:
                cache[address] = (key, plug.read_entry(path, address)["company"])
            found[address] = cache[address][1]
        except (OSError, ValueError, UnicodeDecodeError, RecursionError):
            continue
    for address in set(cache) - set(found):
        del cache[address]
    return found


def read_ports(path):
    """{company: port} as last kept: entries out of range, or a port held twice, are left out. A file that cannot be
    read raises: the ports are never handed out again from nothing while resolvers may still hold them."""
    try:
        value = json.loads(plug.read_file(path))
    except FileNotFoundError:
        return {}
    ports, used = {}, set()
    for company, port in (value.items() if isinstance(value, dict) else ()):
        if plug.ID.match(company) and isinstance(port, int) and port in PORTS and port not in used:
            ports[company] = port
            used.add(port)
    return ports


def wanted_map(clients, rules, ports):
    """{address: port}: a machine of a company without rules to the main dnsmasq, one of a company with usable rules and
    a port to its resolver. Anything else is left out (its DNS is dropped)."""
    mapped = {}
    for address, company in clients.items():
        if company not in rules or rules[company] is False:
            continue
        if rules[company] is None:
            mapped[address] = MAIN_PORT
        elif company in ports:
            mapped[address] = ports[company]
    return mapped


def wanted_reach(clients, rules, ports, present=None):
    """{address: chain} for the reach map (E8c): "open" for a machine of a company without rules or in "open" mode,
    "only_P" for one in "only listed" mode whose resolver has port P and whose chain is there (present: those ports,
    None for all). Anything else is left out: the exit refuses its connections."""
    reach = {}
    for address, company in clients.items():
        entry = rules.get(company, False)
        if entry is False:
            continue
        if entry is None or entry["mode"] != "only-listed":
            reach[address] = "open"
        elif company in ports and (present is None or ports[company] in present):
            reach[address] = f"only_{ports[company]}"
    return reach


def reach_lines(reach, fresh=False):
    family, table = plug.EXIT_TABLE
    ordered = sorted(reach.items(), key=lambda item: ipaddress.ip_address(item[0]))
    lines = [f"flush map {family} {table} reach"] if fresh else []
    if ordered:
        lines.append(f"add element {family} {table} reach {{ {', '.join(f'{a} : goto {c}' for a, c in ordered)} }}")
    return lines


def loaded_reach(text):
    """The reach map as `nft -j list map` gives it: {address: chain}."""
    reach = {}
    for item in json.loads(text).get("nftables", []):
        for elem in item.get("map", {}).get("elem", []) or []:
            if isinstance(elem, list) and len(elem) == 2 and isinstance(elem[1], dict):
                verdict = elem[1].get("goto") or {}
                if isinstance(verdict, dict) and isinstance(verdict.get("target"), str):
                    reach[str(elem[0])] = verdict["target"]
    return reach


def element_lines(mapped, fresh=False):
    family, table = plug.EXIT_TABLE
    ordered = sorted(mapped.items(), key=lambda item: ipaddress.ip_address(item[0]))
    lines = [f"flush map {family} {table} dns_port", f"flush set {family} {table} dns_allowed"] if fresh else []
    if ordered:
        lines.append(f"add element {family} {table} dns_port {{ {', '.join(f'{a} : {p}' for a, p in ordered)} }}")
        lines.append(f"add element {family} {table} dns_allowed {{ {', '.join(f'{a} . {p}' for a, p in ordered)} }}")
    return lines


def loaded_map(text_map, text_set):
    """The map dns_port and the set dns_allowed as `nft -j list` gives them: ({address: port}, {(address, port)})."""
    mapped, allowed = {}, set()
    for item in json.loads(text_map).get("nftables", []):
        for elem in item.get("map", {}).get("elem", []) or []:
            if isinstance(elem, list) and len(elem) == 2:
                mapped[str(elem[0])] = elem[1]
    for item in json.loads(text_set).get("nftables", []):
        for elem in item.get("set", {}).get("elem", []) or []:
            parts = elem.get("concat") if isinstance(elem, dict) else None
            if isinstance(parts, list) and len(parts) == 2:
                allowed.add((str(parts[0]), parts[1]))
    return mapped, allowed


def table_handle(text, name):
    """The handle of the exit's table as `nft -j list tables` gives it. The kernel numbers each new table anew, so a
    table `up` made again has another one than the table before it."""
    for item in json.loads(text).get("nftables", []):
        found = item.get("table") or {}
        if found.get("name") == name:
            return found.get("handle")
    return None


def parse_table(text, table):
    handle, chains, mapped, allowed, reach = None, set(), {}, set(), {}
    for item in json.loads(text).get("nftables", []):
        if "table" in item:
            found = item["table"] or {}
            if found.get("name") == table:
                handle = found.get("handle")
        elif "chain" in item:
            chain = item["chain"] or {}
            m = re.fullmatch(r"only_([0-9]{5})", str(chain.get("name", "")))
            if chain.get("table") == table and m:
                chains.add(int(m.group(1)))
        elif "map" in item:
            mp = item["map"] or {}
            name = mp.get("name")
            if name == "dns_port":
                for elem in mp.get("elem", []) or []:
                    if isinstance(elem, list) and len(elem) == 2:
                        mapped[str(elem[0])] = elem[1]
            elif name == "reach":
                for elem in mp.get("elem", []) or []:
                    if isinstance(elem, list) and len(elem) == 2 and isinstance(elem[1], dict):
                        verdict = elem[1].get("goto") or {}
                        if isinstance(verdict, dict) and isinstance(verdict.get("target"), str):
                            reach[str(elem[0])] = verdict["target"]
        elif "set" in item:
            s = item["set"] or {}
            if s.get("name") == "dns_allowed":
                for elem in s.get("elem", []) or []:
                    parts = elem.get("concat") if isinstance(elem, dict) else None
                    if isinstance(parts, list) and len(parts) == 2:
                        allowed.add((str(parts[0]), parts[1]))
    return handle, chains, mapped, allowed, reach


class Names:
    def __init__(self, args):
        self.args = args
        self.kernel = os.environ.get("QORPERA_AGENT_EXIT_NAMES_NFT", "1") != "0"
        self.systemctl = os.environ.get("QORPERA_AGENT_EXIT_SYSTEMCTL", "systemctl").split()
        self.names_dir = os.path.join(args.run_dir, "names")
        self.ports_path = os.path.join(args.state_dir, "names", "ports.json")
        self.status_path = os.path.join(args.run_dir, "names.json")
        self.applied_path = os.path.join(args.run_dir, "rules-applied.json")
        self.applied = {}
        self.started_at = _monotonic()
        self.rules_key = None
        self.rules = None
        self.clients_cache = {}
        self.reader_bad_since = None
        self.unknown_since = {}
        self.reload_pending = set()
        self.started = {}
        self.restarted = {}
        self.unflushed = set()
        self.reload_all = True
        self.table = None
        self.flush_all = False
        self.machines = set()
        self.upstreams = args.upstreams.split()
        self._servers_cache = {}
        self.owed = {}
        self.cut = set()
        for name in os.listdir(self.names_dir) if os.path.isdir(self.names_dir) else ():
            if re.fullmatch(r"[0-9]{5}\.owed", name):
                port = int(name.removesuffix(".owed"))
                self.owed[port] = plug.read_file(os.path.join(self.names_dir, name)).strip() == "cut"
        self.objects_table = None
        self.reach_right = False
        self.reach_now = {}
        self.uncut = set()
        self.problems = []
        self._heartbeat_at = 0.0

    def _heartbeat(self):
        now_mono = _monotonic()
        if now_mono - self._heartbeat_at < 5.0:
            return
        self._heartbeat_at = now_mono
        try:
            # WHY: Touch mtime only so health freshness updates during long flushes without overwriting prior pass problems.
            os.utime(self.status_path, None)
        except OSError:
            pass

    def _conntrack_ok(self, result):
        return result.returncode == 0 or (result.returncode == 1 and "0 flow entries" in result.stderr)

    def _run_address_batch(self, addresses, fn):
        ordered = sorted(addresses)
        if len(ordered) <= 4:
            out = []
            for address in ordered:
                out.append((address, fn(address)))
                self._heartbeat()
            return out
        results = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures_to_addr = {pool.submit(fn, address): address for address in ordered}
            pending = set(futures_to_addr)
            while pending:
                done, pending = concurrent.futures.wait(
                    pending, timeout=5.0, return_when=concurrent.futures.FIRST_COMPLETED
                )
                for future in done:
                    results[futures_to_addr[future]] = future.result()
                self._heartbeat()
        return [(address, results[address]) for address in ordered]

    def run(self, command, *, input=None):
        try:
            return subprocess.run(command, input=input, capture_output=True, text=True, timeout=SUBPROCESS_TIMEOUT)
        except _TIMEOUT_EXPIRED:
            return _COMPLETED_PROCESS(command, 124, "", f"timed out after {SUBPROCESS_TIMEOUT}s")

    def in_exit(self, *command, input=None):
        return self.run(["ip", "netns", "exec", self.args.netns, *command], input=input)

    def unit(self, port):
        return f"qorpera-agent-exit-resolver@{port}.service"

    def check_reader(self, at, mono=None):
        """The rules reader's status: alive, and not failing for long. The last rules stay in force meanwhile."""
        if mono is None:
            mono = _monotonic()
        try:
            status = json.loads(plug.read_file(self.args.rules_status))
            checked = plug.parse_iso(status["checkedAt"][:19] + "Z")
        except FileNotFoundError:
            self.problems.append("the rules reader is not running (no status)")
            return
        except (OSError, ValueError, KeyError, TypeError, UnicodeDecodeError):
            self.problems.append("cannot read the rules reader's status")
            return
        if at - checked > READER_SILENT:
            self.problems.append(f"the rules reader silent for {int(at - checked)}s")
        if status.get("ok") is True:
            self.reader_bad_since = None
            return
        if self.reader_bad_since is None:
            self.reader_bad_since = mono
        code = status.get("problem")
        code = code if isinstance(code, str) and re.fullmatch(r"[A-Z0-9_]{1,32}", code) else "unknown"
        if mono - self.reader_bad_since > READER_FAILING:
            self.problems.append(f"the rules reader failing for {int(mono - self.reader_bad_since)}s ({code})")

    def read_rules(self):
        """The companies' rules from rules.json (read again only when it changed). None when there are none yet; a file
        that cannot be used keeps the rules last read, and is a problem."""
        try:
            data, key = read_whole(self.args.rules, MAX_RULES_BYTES, known_key=self.rules_key)
            if data is not None:
                self.rules, self.rules_key = parse_rules(data), key
        except FileNotFoundError:
            self.problems.append("no rules file yet: every machine's DNS is dropped until the rules reader writes it")
            self.rules, self.rules_key = None, None
        except (OSError, ValueError, UnicodeDecodeError, RecursionError) as error:
            self.problems.append(f"cannot use the rules file: {error}"[:300] +
                                 ("" if self.rules is None else "; the rules last read stay"))
        return self.rules

    def assign_ports(self, wanted, held):
        """Each wanted company keeps its port, a new one gets the lowest free one; a company no longer wanted gives its
        port back. held: ports a resolver unit still has (a port given back is not given out again until its unit is
        gone)."""
        before = read_ports(self.ports_path)
        ports = {company: port for company, port in before.items() if company in wanted}
        used = set(ports.values()) | set(before.values()) | held
        for company in sorted(wanted - set(ports)):
            free = next((port for port in PORTS if port not in used), None)
            if free is None:
                self.problems.append(f"no resolver port left for {company}: its machines get no DNS and no way out")
                continue
            ports[company] = free
            used.add(free)
        if ports != before:
            os.makedirs(os.path.dirname(self.ports_path), exist_ok=True)
            plug.write_replace(self.ports_path, json.dumps(ports, sort_keys=True) + "\n", 0o644)
        return ports

    def units(self):
        result = self.run([*self.systemctl, "list-units", "--all", "--plain", "--no-legend", "--full",
                           "qorpera-agent-exit-resolver@*.service"])
        if result.returncode != 0:
            self.problems.append(f"cannot list the resolvers: {result.stderr.strip()[:200]}")
            return None
        found = {}
        for line in result.stdout.splitlines():
            fields = line.split()
            for i, field in enumerate(fields[:2]):
                m = UNIT.match(field)
                if m and len(fields) > i + 2:
                    found[int(m.group(1))] = fields[i + 2]
                    break
        return found

    def listening(self):
        """The ports on 10.210.0.1 that have both a UDP and a TCP socket listening, in the exit."""
        result = self.in_exit("ss", "-Hlntu")
        if result.returncode != 0:
            self.problems.append(f"cannot list the exit's sockets: {result.stderr.strip()[:200]}")
            return None
        found = {}
        for line in result.stdout.splitlines():
            fields = line.split()
            if len(fields) >= 5 and fields[0] in ("udp", "tcp") and fields[4].startswith(GATEWAY + ":"):
                port = fields[4].rsplit(":", 1)[1]
                if port.isdigit():
                    found.setdefault(int(port), set()).add(fields[0])
        return {port for port, kinds in found.items() if kinds == {"udp", "tcp"}}

    @staticmethod
    def _stat_key(path):
        try:
            st = os.lstat(path)
            return (st.st_ino, st.st_mtime_ns, st.st_size) if stat.S_ISREG(st.st_mode) else None
        except OSError:
            return None

    def write_servers(self, ports, rules, units):
        os.makedirs(self.names_dir, mode=0o755, exist_ok=True)
        upstreams_key = tuple(self.upstreams)
        for company, port in ports.items():
            path = os.path.join(self.names_dir, f"{port}.servers")
            mode_path = os.path.join(self.names_dir, f"{port}.mode")
            company_rule = rules[company]
            rule_sig = (company, company_rule["version"], company_rule["mode"], tuple(company_rule["allow"]),
                        tuple(company_rule["block"]), upstreams_key)
            s_key = self._stat_key(path)
            m_key = self._stat_key(mode_path)
            if s_key is not None and m_key is not None and self._servers_cache.get(port) == (rule_sig, s_key, m_key):
                continue
            text, mode = servers_text(company_rule, self.upstreams), company_rule["mode"]
            try:
                before = plug.read_file(path, MAX_RULES_BYTES)
            except FileNotFoundError:
                before = None
            try:
                mode_before = plug.read_file(mode_path).strip()
            except FileNotFoundError:
                mode_before = None if before is None else "open"
            if before == text and mode_before == mode:
                if s_key is not None and m_key is not None:
                    self._servers_cache[port] = (rule_sig, s_key, m_key)
                continue
            restart = (mode == "only-listed" and (before is None or mode_before != mode or narrower(before, text))) or (
                mode_before == "only-listed" and mode != "only-listed")
            if restart:
                plug.write_replace(os.path.join(self.names_dir, f"{port}.owed"),
                                   "cut\n" if mode == "only-listed" else "restart\n")
                self.owed[port] = mode == "only-listed"
            plug.write_replace(path, text, 0o644)
            plug.write_replace(mode_path, mode + "\n", 0o644)
            self._servers_cache[port] = (rule_sig, self._stat_key(path), self._stat_key(mode_path))
            if not restart:
                self.reload_pending.add(port)
        if self.reload_all:
            self.reload_pending |= set(ports.values())
            self.reload_all = False
        for port in sorted(self.reload_pending):
            if units.get(port) != "active" or port in self.owed:
                self.reload_pending.discard(port)
                continue
            result = self.run([*self.systemctl, "reload", self.unit(port)])
            if result.returncode == 0:
                self.reload_pending.discard(port)
            else:
                self.problems.append(f"cannot reload the resolver on port {port}: {result.stderr.strip()[:200]}")

    def restart_owed(self, ports, units, sets):
        """Stops each wanted resolver owed a restart (`systemctl stop` returns once it is gone, so it puts no address in
        its set after this) and empties its set (sets: the ports that have one, None when that is not known: then every
        restart stays owed, and each resolver goes on with the set it has); the pass then starts it as any stopped one.
        Its machines' connections are ended after the reach map (cut_owed)."""
        if sets is None:
            return
        family, table = plug.EXIT_TABLE
        for port, cut in sorted(self.owed.items()):
            if port not in ports.values():
                continue
            if units.get(port) not in (None, "inactive", "failed"):
                result = self.run([*self.systemctl, "stop", self.unit(port)])
                if result.returncode != 0:
                    self.problems.append(f"cannot stop the resolver on port {port}: {result.stderr.strip()[:200]}")
                    continue
                units[port] = "inactive"
            if port in sets and self.kernel:
                result = self.in_exit("nft", "flush", "set", family, table, f"allow_{port}")
                if result.returncode != 0:
                    self.problems.append(f"cannot empty the set of port {port}: {result.stderr.strip()[:200]}")
                    continue
            del self.owed[port]
            if cut:
                self.cut.add(port)
            else:
                self.cut.discard(port)
                plug.remove(os.path.join(self.names_dir, f"{port}.owed"))

    def cut_owed(self, clients, ports):
        """Ends every connection of each machine of a company whose list got narrower, once the reach map is right:
        a connection let through before goes on otherwise, as the exit judges only new ones. A port owed a restart again
        waits for it (its set still holds what the newer list took away), and its marker stays."""
        if not self.reach_right:
            return
        for port in sorted(self.cut - set(self.owed)):
            companies = {c for c, p in ports.items() if p == port}
            targets = [a for a, c in clients.items() if c in companies and self.kernel]
            results = self._run_address_batch(
                targets,
                lambda address: self._conntrack_ok(self.in_exit("conntrack", "-D", "-s", address)),
            )
            done = all(ok for _, ok in results)
            if done:
                plug.remove(os.path.join(self.names_dir, f"{port}.owed"))
                self.cut.discard(port)
            else:
                self.problems.append(f"the connections of the machines on port {port} could not be ended yet")

    def start(self, port, at, again=False):
        """Starts a resolver's unit; again: restarts one that runs but does not answer (stuck, or left in an old
        namespace by an up that rebuilt it and stopped before it restarted the resolvers), then gives it START_GRACE
        before it restarts it again."""
        if again:
            if at - self.restarted.get(port, 0) <= START_GRACE:
                return
            self.restarted[port] = at
        self.run([*self.systemctl, "reset-failed", self.unit(port)])
        result = self.run([*self.systemctl, "restart" if again else "start", "--no-block", self.unit(port)])
        if result.returncode != 0:
            self.problems.append(f"cannot start the resolver on port {port}: {result.stderr.strip()[:200]}")
        self.started.setdefault(port, at)

    def stop_unwanted(self, ports, units):
        wanted = set(ports.values())
        stopped = set()
        still_running = set()
        for port in sorted(set(units) - wanted):
            if units[port] not in ("inactive", "failed"):
                result = self.run([*self.systemctl, "stop", self.unit(port)])
                if result.returncode != 0:
                    self.problems.append(f"cannot stop the resolver on port {port}: {result.stderr.strip()[:200]}")
                    still_running.add(port)
                    continue
            self.run([*self.systemctl, "reset-failed", self.unit(port)])
            stopped.add(port)
        for name in os.listdir(self.names_dir):
            port, _, kind = name.partition(".")
            if kind in ("servers", "mode", "owed") and port.isdigit() and int(port) not in wanted and (
                    int(port) in stopped or int(port) not in units):
                plug.remove(os.path.join(self.names_dir, name))
                self._servers_cache.pop(int(port), None)
        for times in (self.started, self.restarted):
            for port in set(times) - wanted:
                del times[port]
        self.reload_pending &= wanted
        self.owed = {port: cut for port, cut in self.owed.items() if port in wanted}
        self.cut &= wanted
        return still_running

    def read_table(self):
        family, table = plug.EXIT_TABLE
        # WHY: One `nft -j list table` returns handle, chains, maps, and sets, cutting 6 forks/pass to 1.
        answer = self.in_exit("nft", "-j", "list", "table", family, table)
        if answer.returncode != 0:
            return None, ("read", answer.stderr.strip()[:200])
        try:
            return parse_table(answer.stdout, table), None
        except ValueError as error:
            return None, ("parse", str(error)[:200])

    def sync_map(self, mapped, waiting=frozenset(), reach=None, snapshot=None):
        self.reach_right, self.reach_now, reach = False, {}, {} if reach is None else reach
        if not self.kernel:
            self.reach_right, self.reach_now = True, reach
            return mapped
        parsed, err = self.read_table() if snapshot is None else snapshot
        if err is not None:
            kind, detail = err
            self.problems.append(f"cannot {kind} the exit's DNS map: {detail}")
            return {}
        handle, _, loaded, allowed, reached = parsed
        self.reach_now = reached
        if handle != self.table:
            self.table, self.flush_all = handle, True
        mapped = {address: loaded[address] if port in waiting else port for address, port in mapped.items()
                  if port not in waiting or loaded.get(address) in (MAIN_PORT, port)}
        if loaded != mapped or allowed != set(mapped.items()) or reached != reach:
            lines = element_lines(mapped, fresh=True) + reach_lines(reach, fresh=True)
            result = self.in_exit("nft", "-f", "-", input="\n".join(lines) + "\n")
            if result.returncode != 0:
                self.problems.append(f"cannot set the exit's DNS map: {result.stderr.strip()[:200]}")
                return loaded
            self.unflushed |= {address for address, port in loaded.items() if mapped.get(address) != port}
            self.uncut |= set(reached) - set(reach)
        self.reach_right, self.reach_now = True, reach
        if self.flush_all:
            self.unflushed |= set(loaded) | set(mapped) | self.machines
            self.uncut |= (set(loaded) | set(reached) | self.machines) - set(reach)
            self.flush_all = False
        for address, ok in self._run_address_batch(
            self.uncut,
            lambda addr: self._conntrack_ok(self.in_exit("conntrack", "-D", "-s", addr)),
        ):
            if ok:
                self.uncut.discard(address)
            else:
                self.problems.append(f"the connections of {address} could not be ended yet")
        for address, ok in self._run_address_batch(self.unflushed, self.flush):
            if ok:
                self.unflushed.discard(address)
            else:
                self.problems.append(f"the DNS connections of {address} could not be ended yet")
        return mapped

    def flush(self, address):
        """Ends a machine's DNS connections in the exit: to any address on 53, and to the exit's own address."""
        done = True
        for command in (("-p", "udp", "--dport", "53"), ("-p", "tcp", "--dport", "53"), ("-d", GATEWAY)):
            result = self.in_exit("conntrack", "-D", "-s", address, *command)
            if result.returncode != 0 and not (result.returncode == 1 and "0 flow entries" in result.stderr):
                done = False
        return done

    def sync_objects(self, needed, snapshot=None):
        """Makes the exit's table hold allow_P and only_P for each port in `needed`, before its resolver starts and its
        machines' reach elements go to only_P. A table not seen before (one `up` made again, with its sets empty) has
        those resolvers reloaded, so they ask again (a reload empties dnsmasq's cache; an answer from it fills no set).
        Returns the ports that have them now, and the ports that have them and are not needed; None and an empty set
        when the table cannot be read (which ports have a set is not known then)."""
        if not self.kernel:
            return set(needed), set()
        parsed, err = self.read_table() if snapshot is None else snapshot
        if err is not None:
            kind, detail = err
            self.problems.append(f"cannot {kind} the exit's chains: {detail}")
            return None, set()
        handle, have, _, _, _ = parsed
        if needed - have:
            lines = [line for port in sorted(needed - have) for line in object_lines(port)]
            result = self.in_exit("nft", "-f", "-", input="\n".join(lines) + "\n")
            if result.returncode != 0:
                self.problems.append(f"cannot make the only-listed chains: {result.stderr.strip()[:200]}")
                return have & needed, have - needed
        if handle != self.objects_table:
            self.objects_table = handle
            self.reload_pending |= needed
        return set(needed), have - needed

    def drop_objects(self, extra):
        """Removes the set and chain of each port in `extra` (no company in "only listed" has it now), once no reach
        element goes to the chain any more."""
        if not extra or not self.kernel or not self.reach_right:
            return
        family, table = plug.EXIT_TABLE
        lines = [line for port in sorted(extra) for line in (
            f"flush chain {family} {table} only_{port}", f"delete chain {family} {table} only_{port}",
            f"destroy set {family} {table} allow_{port}")]
        result = self.in_exit("nft", "-f", "-", input="\n".join(lines) + "\n")
        if result.returncode != 0:
            self.problems.append(f"cannot remove the only-listed chains: {result.stderr.strip()[:200]}")

    def pass_once(self):
        self.problems = []
        at = time.time()
        mono = _monotonic()
        self._heartbeat_at = mono
        self.check_reader(at, mono)
        rules = self.read_rules()
        clients = verified_clients(self.args.state_dir, self.clients_cache)
        self.machines = set(clients)
        self.applied = {c: self.applied.get(c) if rules and rules.get(c) is not None else None for c in clients.values()}
        if rules is None:
            return self.write_status(at, {}, self.sync_map({}))
        for company in sorted({c for c in clients.values() if rules.get(c) is False}):
            self.problems.append(
                f"{company}: its rules are not as the rules reader writes them; its machines get no DNS and no way out")
        self.unknown_since = {c: self.unknown_since.get(c, mono) for c in clients.values() if c not in rules}
        for company, since in sorted(self.unknown_since.items()):
            if mono - since > UNKNOWN_GRACE:
                self.problems.append(
                    f"{company}: not in the rules file for {int(mono - since)}s; its machines get no DNS and no way out")
        wanted = {c for c in clients.values() if rules.get(c)}
        units = self.units()
        table_snapshot = self.read_table() if self.kernel else None
        if units is None:
            ports = {c: p for c, p in read_ports(self.ports_path).items() if c in wanted}
            present, _ = self.sync_objects(
                {p for c, p in ports.items() if rules[c]["mode"] == "only-listed"}, snapshot=table_snapshot)
            return self.write_status(at, ports, self.sync_map(
                wanted_map(clients, rules, ports),
                reach=wanted_reach(clients, rules, ports, present or set()),
                snapshot=table_snapshot))
        ports = self.assign_ports(wanted, set(units))
        present, extra = self.sync_objects(
            {p for c, p in ports.items() if rules[c]["mode"] == "only-listed"}, snapshot=table_snapshot)
        self.write_servers(ports, rules, units)
        self.restart_owed(ports, units, None if present is None else present | extra)
        for port in sorted(set(ports.values())):
            if units.get(port) in (None, "inactive", "failed"):
                self.start(port, mono)
        waiting = set()
        answering = self.listening() if self.kernel and ports else set(ports.values())
        if answering is None:
            waiting = {port for port in ports.values() if port in self.started or units.get(port) != "active"}
        else:
            for company, port in sorted(ports.items()):
                if port in answering:
                    self.started.pop(port, None)
                    self.restarted.pop(port, None)
                elif mono - self.started.setdefault(port, mono) <= START_GRACE:
                    waiting.add(port)
                else:
                    self.problems.append(f"the resolver of {company} (port {port}) is not answering")
                    if units.get(port) == "active":
                        self.start(port, mono, again=True)
        mapped = self.sync_map(wanted_map(clients, rules, ports), waiting,
                               wanted_reach(clients, rules, ports, present or set()), snapshot=table_snapshot)
        self.cut_owed(clients, ports)
        still_running = self.stop_unwanted(ports, units)
        self.drop_objects(extra - still_running)
        unsettled = waiting | set(self.owed) | self.cut | self.reload_pending | (set(ports.values()) - (answering or set()))
        for company, port in ports.items():
            if port not in unsettled and self.in_force(company, port, rules[company], clients, mapped):
                self.applied[company] = rules[company]["version"]
        return self.write_status(at, ports, mapped)

    def in_force(self, company, port, rule, clients, mapped):
        """Whether each machine of the company asks its resolver and goes through its chain, with nothing of before left."""
        machines = {address for address, owner in clients.items() if owner == company}
        chain = f"only_{port}" if rule["mode"] == "only-listed" else "open"
        return self.reach_right and not machines & (self.unflushed | self.uncut) and all(
            mapped.get(address) == port and self.reach_now.get(address) == chain for address in machines)

    def write_applied(self, at):
        """Each company with a machine here and the version of its rules that is in force, for the node observer. A company
        whose newer rules are not applied yet, or cannot be, keeps the version before; null: open, or none applied yet."""
        companies = self.applied if len(self.applied) <= APPLIED_MAX else None
        plug.write_replace(self.applied_path, json.dumps(
            {"schema": APPLIED_SCHEMA, "at": plug.now_iso(at), "companies": companies}, sort_keys=True) + "\n", 0o644)

    def write_status(self, at, ports, mapped):
        self._heartbeat_at = _monotonic()
        self.write_applied(at)
        status = {"schema": STATUS_SCHEMA, "at": plug.now_iso(at), "resolvers": ports, "mapped": mapped,
                  "reach": self.reach_now, "problems": self.problems}
        plug.write_replace(self.status_path, json.dumps(status, sort_keys=True) + "\n")
        for problem in self.problems:
            print(f"problem: {problem}", file=sys.stderr, flush=True)
        return status


def elements(args):
    """For `up`: the maps as the files say now (the rules, the verified machines, the ports kept), with the set and
    chain of each company in "only listed" before its machines' reach elements. Prints nothing when there are no rules
    yet; the reconciler sets the maps right within a pass."""
    try:
        rules = parse_rules(read_whole(args.rules, MAX_RULES_BYTES)[0])
        ports = read_ports(os.path.join(args.state_dir, "names", "ports.json"))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError):
        return []
    clients = verified_clients(args.state_dir)
    only = sorted({port for company, port in ports.items() if (rules.get(company) or {}).get("mode") == "only-listed"})
    return ([line for port in only for line in object_lines(port)] + element_lines(wanted_map(clients, rules, ports)) +
            reach_lines(wanted_reach(clients, rules, ports)))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("reconcile", "elements"))
    env = os.environ.get
    parser.add_argument("--state-dir", default=env("QORPERA_AGENT_EXIT_STATE_DIR", "/var/lib/qorpera-agent-exit"))
    parser.add_argument("--run-dir", default=env("QORPERA_AGENT_EXIT_RUN_DIR", "/run/qorpera-agent-exit"))
    parser.add_argument("--rules", default=env("QORPERA_AGENT_EXIT_NETWORK_RULES"))
    parser.add_argument("--rules-status", default=env("QORPERA_AGENT_EXIT_RULES_STATUS",
                                                      "/run/qorpera-agent-exit-rules/status.json"))
    parser.add_argument("--netns", default="qexit")
    parser.add_argument("--upstreams", default=env("QORPERA_AGENT_EXIT_UPSTREAMS", "9.9.9.9 1.1.1.1"))
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--interval", type=float, default=float(env("QORPERA_AGENT_EXIT_NAMES_INTERVAL", "2")))
    args = parser.parse_args()
    args.rules = args.rules or os.path.join(args.state_dir, "rules", "rules.json")
    if not all(re.fullmatch(r"[0-9a-fA-F.:]+(?:#[0-9]{1,5})?", u) for u in args.upstreams.split()):
        parser.error("--upstreams: addresses (with #port), separated by spaces")
    if args.command == "elements":
        for line in elements(args):
            print(line)
        return
    os.makedirs(os.path.join(args.run_dir, "names"), mode=0o755, exist_ok=True)
    names = Names(args)
    while True:
        try:
            names.pass_once()
        except Exception as error:
            names.problems = [f"{type(error).__name__}: {error}"[:300]]
            names.write_status(time.time(), {}, {})
        if args.once:
            return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
