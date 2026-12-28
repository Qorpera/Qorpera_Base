#!/usr/bin/env python3

import argparse
import collections
import importlib.util
import ipaddress
import json
import os
import re
import select
import socket
import struct
import sys
import time


def load_names():
    """The names reconciler's module (the rules file and the verified machines), from beside this file."""
    path = os.environ.get("QORPERA_AGENT_EXIT_NAMES") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "qorpera-agent-exit-names.py")
    spec = importlib.util.spec_from_file_location("qorpera_agent_exit_names", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


names = load_names()
plug = names.plug

STATUS_SCHEMA = "qorpera.agent-exit-sni/v1"
QUEUE = 0
LISTED = 0x80000001
REFUSED = 0x80000002
HELLO_MAX = 16 * 1024
STREAM_MAX = HELLO_MAX + 1024
MAX_HELLO_RECORDS = 64
MAX_FLOWS = 65536
HOLD_TIME = 5
FLOW_HELD = 64
MACHINE_HELD = 512
FLOW_QUEUED = 128
HELLO_TIME = 10
FLOW_IDLE = 30
DROPS_LASTING = 3
DROPS_SHOWN = 60
AGENTS = ipaddress.ip_network("10.210.0.0/16")
AGENT_BITS, AGENT_MASK = int(AGENTS.network_address), int(AGENTS.netmask)
QUEUE_MODULE = "/sys/module/nfnetlink_queue"
QUEUE_ROWS = "/proc/net/netfilter/nfnetlink_queue"
HOST = re.compile(rf"(?:{names.LABEL}\.)*{names.LABEL}")

DROP, ACCEPT, REPEAT = 0, 1, 4
SYN, RST, ACK, URG = 0x02, 0x04, 0x10, 0x20


class Reader:
    """A ClientHello's fields, each length checked: any that does not fit raises ValueError."""

    def __init__(self, data):
        self.data, self.at = data, 0

    def take(self, size):
        if self.at + size > len(self.data):
            raise ValueError("short")
        self.at += size
        return self.data[self.at - size:self.at]

    def number(self, size):
        return int.from_bytes(self.take(size), "big")

    def vector(self, size, least, most):
        length = self.number(size)
        if not least <= length <= most:
            raise ValueError("length")
        return self.take(length)

    def done(self):
        return self.at == len(self.data)


def host_name(data):
    entries = Reader(Reader(data).vector(2, 1, 65535))
    if len(data) != 2 + len(entries.data):
        raise ValueError("server_name")
    kind, name = entries.number(1), entries.vector(2, 1, 65535)
    if kind != 0 or not entries.done():
        return None
    name = bytes(name).decode("ascii", "replace").lower()
    return name if HOST.fullmatch(name) and names.valid_name(name) else None


def server_name(body, end):
    """("name", (name, end)) for a ClientHello body with one server name, ("bad", why) otherwise."""
    try:
        hello = Reader(body)
        hello.take(2 + 32)
        hello.vector(1, 0, 32)
        hello.vector(2, 2, 65534)
        hello.vector(1, 1, 255)
        if hello.done():
            return "bad", "no server name"
        extensions = Reader(hello.vector(2, 0, 65535))
        if not hello.done():
            return "bad", "not a ClientHello"
        seen, name = set(), None
        while not extensions.done():
            kind, data = extensions.number(2), extensions.vector(2, 0, 65535)
            if kind in seen:
                return "bad", "an extension twice"
            seen.add(kind)
            if kind == 0:
                name = host_name(data)
                if name is None:
                    return "bad", "a server name that is not one host name"
    except ValueError:
        return "bad", "not a ClientHello"
    return ("name", (name, end)) if name else ("bad", "no server name")


def client_hello(data):
    view = memoryview(data)
    if len(view) >= 5:
        kind, major, length = view[0], view[1], int.from_bytes(view[3:5], "big")
        if kind != 22 or major != 3 or not 0 < length <= 16384:
            return "bad", "not TLS"
        if 5 + length > STREAM_MAX:
            return "bad", "a ClientHello over 16 KiB"
        if len(view) < 5 + length:
            return "more", None
        if length >= 4:
            if view[5] != 1:
                return "bad", "not a ClientHello"
            size = 4 + int.from_bytes(view[6:9], "big")
            if size > 4 + HELLO_MAX:
                return "bad", "a ClientHello over 16 KiB"
            if length > size:
                return "bad", "more than a ClientHello in its records"
            if length == size:
                return server_name(view[9:5 + length], 5 + length)
    hello, at, records = bytearray(), 0, 0
    while True:
        if len(view) < at + 5:
            return ("more", None) if at + 5 <= STREAM_MAX else ("bad", "a ClientHello over 16 KiB")
        kind, major, length = view[at], view[at + 1], int.from_bytes(view[at + 3:at + 5], "big")
        if kind != 22 or major != 3 or not 0 < length <= 16384:
            return "bad", "not TLS"
        records += 1
        if records > MAX_HELLO_RECORDS:
            return "bad", "too many TLS records in a ClientHello"
        if at + 5 + length > STREAM_MAX:
            return "bad", "a ClientHello over 16 KiB"
        if len(view) < at + 5 + length:
            return "more", None
        hello.extend(view[at + 5:at + 5 + length])
        at += 5 + length
        if len(hello) >= 4:
            if hello[0] != 1:
                return "bad", "not a ClientHello"
            size = 4 + int.from_bytes(hello[1:4], "big")
            if size > 4 + HELLO_MAX:
                return "bad", "a ClientHello over 16 KiB"
            if len(hello) > size:
                return "bad", "more than a ClientHello in its records"
            if len(hello) == size:
                return server_name(hello[4:], at)


def compile_rule_list(entries):
    exact, suffixes = set(), set()
    for rule in entries:
        if rule.startswith("*."):
            suffixes.add(rule[2:])
        else:
            exact.add(rule)
            suffixes.add(rule)
    return exact, suffixes


def matches_compiled(compiled, name):
    exact, suffixes = compiled
    if name in exact:
        return True
    if not suffixes:
        return False
    dot = name.find(".")
    while dot != -1:
        if name[dot + 1:] in suffixes:
            return True
        dot = name.find(".", dot + 1)
    return False


def compile_rules_map(parsed):
    if parsed is None:
        return None
    compiled = {}
    for company, rules in parsed.items():
        if isinstance(rules, dict):
            compiled[company] = {
                **rules,
                "_allow": compile_rule_list(rules["allow"]),
                "_block": compile_rule_list(rules["block"]),
            }
        else:
            compiled[company] = rules
    return compiled


def matches(rule, name):
    base = rule.removeprefix("*.")
    return name.endswith("." + base) or (name == base and not rule.startswith("*."))


def allowed(rules, name):
    if rules is None:
        return True
    if not rules:
        return False
    block_idx = rules.get("_block")
    if block_idx is not None:
        if matches_compiled(block_idx, name):
            return False
        if rules["mode"] == "open":
            return True
        return matches_compiled(rules["_allow"], name)
    if matches_compiled(compile_rule_list(rules["block"]), name):
        return False
    return rules["mode"] == "open" or matches_compiled(compile_rule_list(rules["allow"]), name)


def tcp_packet(data):
    """(client side, server side, sequence, acknowledgement, flags, payload) of an IPv4 TCP packet, "other" for another
    protocol, None for one that cannot be read."""
    if len(data) < 20 or data[0] >> 4 != 4:
        return None
    head, total = (data[0] & 15) * 4, int.from_bytes(data[2:4], "big")
    if data[9] != 6:
        return "other"
    if head < 20 or total > len(data) or total < head + 20 or int.from_bytes(data[6:8], "big") & 0x3FFF:
        return None
    tcp = data[head:total]
    offset = (tcp[12] >> 4) * 4
    if offset < 20 or offset > len(tcp):
        return None
    source = (socket.inet_ntoa(data[12:16]), int.from_bytes(tcp[0:2], "big"))
    target = (socket.inet_ntoa(data[16:20]), int.from_bytes(tcp[2:4], "big"))
    return (source, target, int.from_bytes(tcp[4:8], "big"), int.from_bytes(tcp[8:12], "big"), tcp[13],
            bytes(tcp[offset:]))


def agent(address):
    """Whether a packed IPv4 address is a machine's (in AGENTS)."""
    return int.from_bytes(address, "big") & AGENT_MASK == AGENT_BITS


class Flow:
    __slots__ = ("start", "state", "held", "since", "seen", "opened", "passed", "queued", "data", "known", "filled",
                 "hello")

    def __init__(self, start, at, queued=1):
        self.start = start
        self.state = "waiting"
        self.held = []
        self.since = None
        self.seen = at
        self.opened = at
        self.passed = None
        self.queued = queued
        self.data = None
        self.known = None
        self.filled = 0
        self.hello = b""


class Judge:
    def __init__(self, decide, report=lambda line: print(line, file=sys.stderr, flush=True), max_flows=MAX_FLOWS):
        self.decide = decide
        self.report = report
        self.max_flows = max_flows
        self.flows = collections.OrderedDict()
        self.holding_flows = set()
        self.passed_flows = set()
        self._terminal_lru = collections.OrderedDict()
        self._waiting_lru = collections.OrderedDict()
        self._passed_lru = collections.OrderedDict()
        self.holding = {}
        self.refused = 0

    def _set_bucket(self, key, target):
        self._terminal_lru.pop(key, None)
        self._waiting_lru.pop(key, None)
        self._passed_lru.pop(key, None)
        if target is not None:
            target[key] = None
            target.move_to_end(key)

    def _touch_bucket(self, key):
        if key in self._terminal_lru:
            self._terminal_lru.move_to_end(key)
        elif key in self._waiting_lru:
            self._waiting_lru.move_to_end(key)
        elif key in self._passed_lru:
            self._passed_lru.move_to_end(key)

    def _pop_evictable(self, skip_key):
        for bucket in (self._terminal_lru, self._waiting_lru, self._passed_lru):
            for candidate in bucket:
                if candidate != skip_key:
                    bucket.pop(candidate)
                    return candidate
        return None

    def _put_flow(self, key, flow):
        self.flows[key] = flow
        self.flows.move_to_end(key)
        self.passed_flows.discard(key)
        self.holding_flows.discard(key)
        self._set_bucket(key, self._waiting_lru)
        while len(self.flows) > self.max_flows:
            old_key = self._pop_evictable(key)
            if old_key is None:
                break
            del self.flows[old_key]
            self.passed_flows.discard(old_key)
            self.holding_flows.discard(old_key)
        return flow

    def packet(self, ident, data, at):
        parsed = tcp_packet(data)
        if parsed is None:
            return [(ident, DROP, 0)]
        outbound = agent(data[12:16])
        if not outbound and not agent(data[16:20]):
            return [(ident, DROP, 0)]
        if parsed == "other":
            return [(ident, ACCEPT, 0)]
        source, target, seq, ack, flags, payload = parsed
        key = (source, target) if outbound else (target, source)
        flow = self.flows.get(key)
        if flow:
            flow.seen = at
            flow.queued += 1
            self.flows.move_to_end(key)
            self._touch_bucket(key)
        if not outbound:
            return self.inbound(key, flow, ident, ack, flags, at)
        if flags & SYN:
            start = (seq + 1) & 0xFFFFFFFF
            if flow is None or flow.state in ("done", "refused", "reset"):
                flow = self._put_flow(key, Flow(start, at))
            elif flow.state == "waiting" and not flow.held and flow.data is None:
                flow = self._put_flow(key, Flow(start, at, flow.queued))
        elif flow is None:
            flow = self._put_flow(key, Flow(None, at))
            if flags & RST:
                flow.state = "reset"
                self._set_bucket(key, self._terminal_lru)
                return [(ident, ACCEPT, 0)]
            return self.refuse(key, flow, ident, "a flow whose SYN this checker did not see")
        if flow.state == "refused":
            return [(ident, DROP, 0)]
        why = self.overdue(flow, at)
        if why:
            return self.refuse(key, flow, ident, why)
        if flags & URG:
            return self.refuse(key, flow, ident, "urgent data")
        if flags & RST:
            flow.state, flow.data, flow.known, flow.hello = "reset", None, None, b""
            self.passed_flows.discard(key)
            self._set_bucket(key, self._terminal_lru)
            return [(i, DROP, 0) for i in self.release(key, flow)] + [(ident, ACCEPT, 0)]
        if flow.state == "reset":
            return [(ident, DROP, 0)]
        if flags & SYN:
            if flow.start != (seq + 1) & 0xFFFFFFFF:
                return self.refuse(key, flow, ident, "a SYN again, with another sequence number")
            if not payload:
                return [(ident, ACCEPT, 0)]
            seq = flow.start
        if not payload:
            return [(ident, ACCEPT, 0)]
        offset = (seq - flow.start) & 0xFFFFFFFF
        if offset >= 1 << 31:
            return self.refuse(key, flow, ident, "data before the flow's start")
        if flow.state != "waiting":
            hello = flow.hello[offset:offset + len(payload)]
            if payload[:len(hello)] != hello:
                return self.refuse(key, flow, ident, "the ClientHello's bytes again, other ones")
            return [(ident, ACCEPT, 0)]
        if offset >= STREAM_MAX:
            return [(ident, DROP, 0)]
        machine = key[0][0]
        fast_more = False
        if flow.data is None and offset == 0:
            if self.holding.get(machine, 0) >= MACHINE_HELD:
                return self.refuse(key, flow, ident, f"its machine holds {MACHINE_HELD} packets already")
            chunk = payload[:STREAM_MAX]
            kind, value = client_hello(chunk)
            if kind == "bad":
                return self.refuse(key, flow, ident, value)
            if kind == "name":
                name, hello_end = value
                why = self.decide(machine, name)
                if why:
                    return self.refuse(key, flow, ident, f"{name}: {why}")
                flow.state, flow.hello, flow.passed = "passed", bytes(chunk[:hello_end]), at
                self.passed_flows.add(key)
                self._set_bucket(key, self._passed_lru)
                return [(ident, ACCEPT, 0)]
            fast_more = True
        if flow.data is None:
            flow.data, flow.known, flow.since = bytearray(STREAM_MAX), bytearray(STREAM_MAX), at
        end = min(offset + len(payload), STREAM_MAX)
        known = flow.known[offset:end]
        if known.count(1) and any(k and a != b for k, a, b in zip(known, flow.data[offset:end], payload)):
            return self.refuse(key, flow, ident, "the ClientHello's bytes again, other ones")
        if not known.count(0):
            return [(ident, DROP, 0)]
        if len(flow.held) >= FLOW_HELD:
            return self.refuse(key, flow, ident, f"more than {FLOW_HELD} packets for one ClientHello")
        if self.holding.get(machine, 0) >= MACHINE_HELD:
            return self.refuse(key, flow, ident, f"its machine holds {MACHINE_HELD} packets already")
        flow.data[offset:end], flow.known[offset:end] = payload[:end - offset], b"\x01" * (end - offset)
        gap = flow.known.find(0, flow.filled)
        flow.filled = STREAM_MAX if gap == -1 else gap
        flow.held.append(ident)
        self.holding_flows.add(key)
        self._set_bucket(key, None)
        self.holding[machine] = self.holding.get(machine, 0) + 1
        if fast_more:
            return []
        kind, value = client_hello(memoryview(flow.data)[:flow.filled])
        if kind == "more":
            return []
        if kind == "bad":
            return self.refuse(key, flow, ident, value)
        name, hello_end = value
        why = self.decide(machine, name)
        if why:
            return self.refuse(key, flow, ident, f"{name}: {why}")
        flow.state, flow.hello, flow.passed = "passed", bytes(flow.data[:hello_end]), at
        flow.data = flow.known = None
        self.passed_flows.add(key)
        self._set_bucket(key, self._passed_lru)
        return [(i, ACCEPT, 0) for i in self.release(key, flow)]

    def inbound(self, key, flow, ident, ack, flags, at):
        if flow is None:
            flow = self._put_flow(key, Flow(None, at))
            return self.refuse(key, flow, ident, "a server's packet of a flow whose SYN this checker did not see")
        if flow.state == "refused":
            return [(ident, DROP, 0)]
        why = self.overdue(flow, at)
        if why:
            return self.refuse(key, flow, ident, why)
        if flow.state == "reset":
            return [(ident, DROP, 0)]
        if flags & RST:
            flow.state, flow.data, flow.known, flow.hello = "reset", None, None, b""
            self.passed_flows.discard(key)
            self._set_bucket(key, self._terminal_lru)
            return [(i, DROP, 0) for i in self.release(key, flow)] + [(ident, ACCEPT, 0)]
        if flow.state == "passed" and flags & ACK:
            past = (ack - flow.start) & 0xFFFFFFFF
            if len(flow.hello) <= past < 1 << 31:
                flow.state, flow.hello = "done", b""
                self.passed_flows.discard(key)
                self._set_bucket(key, self._terminal_lru)
                return [(ident, REPEAT, LISTED)]
        return [(ident, ACCEPT, 0)]

    def overdue(self, flow, at):
        if flow.state == "done":
            return None
        if flow.queued > FLOW_QUEUED:
            return f"more than {FLOW_QUEUED} packets before it was judged"
        if flow.state == "waiting" and at - flow.opened > HELLO_TIME:
            return f"no whole ClientHello within {HELLO_TIME} seconds of its SYN"
        if flow.state == "passed" and at - flow.passed > HOLD_TIME:
            return f"the server did not acknowledge its ClientHello within {HOLD_TIME} seconds"
        return None

    def refuse(self, key, flow, ident, why):
        (machine, port), (server, server_port) = key
        self.refused += 1
        self.report(f"refused {machine}:{port} -> {server}:{server_port}: {why}")
        held = [i for i in self.release(key, flow) if i != ident]
        flow.state, flow.data, flow.known, flow.hello = "refused", None, None, b""
        self.passed_flows.discard(key)
        self._set_bucket(key, self._terminal_lru)
        return [(i, DROP, 0) for i in held] + [(ident, REPEAT, REFUSED)]

    def release(self, key, flow):
        held, flow.held = flow.held, []
        self.holding_flows.discard(key)
        machine = key[0][0]
        left = self.holding.get(machine, 0) - len(held)
        if left > 0:
            self.holding[machine] = left
        else:
            self.holding.pop(machine, None)
        return held

    def expire(self, at):
        verdicts = []
        for key in list(self.holding_flows):
            flow = self.flows.get(key)
            if flow is None or not flow.held:
                self.holding_flows.discard(key)
                continue
            if flow.state == "waiting" and at - flow.since > HOLD_TIME:
                first = flow.held[0]
                verdicts += self.refuse(key, flow, first, f"no whole ClientHello within {HOLD_TIME} seconds")
        for key in list(self.passed_flows):
            flow = self.flows.get(key)
            if flow is None or flow.state != "passed":
                self.passed_flows.discard(key)
                continue
            if at - flow.passed > HOLD_TIME:
                # WHY: Free passed ClientHello bytes once HOLD_TIME elapses while keeping state='passed' so any late packet still triggers overdue() refusal.
                flow.hello = b""
                self.passed_flows.discard(key)
        while self.flows:
            key, flow = next(iter(self.flows.items()))
            if at - flow.seen <= FLOW_IDLE:
                break
            del self.flows[key]
            self.holding_flows.discard(key)
            self.passed_flows.discard(key)
            self._set_bucket(key, None)
        return verdicts


NETLINK_NETFILTER = 12
NFNL_SUBSYS_QUEUE = 3
MSG_PACKET, MSG_VERDICT, MSG_CONFIG = 0, 1, 2
NLMSG_ERROR = 2
NLM_F_REQUEST, NLM_F_ACK = 1, 4
CFG_CMD, CFG_PARAMS, CFG_QUEUE_MAXLEN = 1, 2, 3
CMD_BIND = 1
COPY_PACKET = 2
A_PACKET_HDR, A_VERDICT_HDR, A_MARK, A_PAYLOAD = 1, 2, 3, 10
SO_RCVBUFFORCE = 33
SOL_NETLINK, NETLINK_NO_ENOBUFS = 270, 5


def attribute(kind, value):
    return struct.pack("=HH", 4 + len(value), kind) + value + b"\0" * (-len(value) % 4)


def attributes(data):
    found, at = {}, 0
    while at + 4 <= len(data):
        length, kind = struct.unpack_from("=HH", data, at)
        if length < 4:
            break
        found[kind & 0x3FFF] = data[at + 4:at + length]
        at += (length + 3) & ~3
    return found


class Queue:
    """A queue of this namespace over nfnetlink (python3 alone, no library): bound, copying whole packets."""

    def __init__(self, number, length):
        self.number, self.seq = number, 0
        self.sock = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_NETFILTER)
        self.sock.setsockopt(socket.SOL_SOCKET, SO_RCVBUFFORCE, 16 << 20)
        self.sock.setsockopt(SOL_NETLINK, NETLINK_NO_ENOBUFS, 1)
        self.sock.bind((0, 0))
        self.request(attribute(CFG_CMD, struct.pack("!BxH", CMD_BIND, 0)))
        self.request(attribute(CFG_PARAMS, struct.pack("!IB", 0xFFFF, COPY_PACKET)))
        self.request(attribute(CFG_QUEUE_MAXLEN, struct.pack("!I", length)))

    def message(self, kind, payload, flags):
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        body = struct.pack("!BBH", socket.AF_UNSPEC, 0, self.number) + payload
        return struct.pack("=IHHII", 16 + len(body), (NFNL_SUBSYS_QUEUE << 8) | kind, flags, self.seq, 0) + body

    def request(self, payload):
        """One config message, answered: an error raises OSError. Packets queued meanwhile (before the copy mode is
        set they come without their bytes) are dropped; TCP sends them again. Their verdicts take sequence numbers of
        their own, so the answer is matched to the request's."""
        self.sock.send(self.message(MSG_CONFIG, payload, NLM_F_REQUEST | NLM_F_ACK))
        asked = self.seq
        while True:
            for kind, seq, body in self.receive():
                if kind == NLMSG_ERROR and seq == asked:
                    error = struct.unpack_from("=i", body)[0]
                    if error:
                        raise OSError(-error, os.strerror(-error))
                    return
                if kind == (NFNL_SUBSYS_QUEUE << 8) | MSG_PACKET:
                    ident = self.packet(body)[0]
                    if ident is not None:
                        self.verdict(ident, DROP, 0)

    def receive(self):
        """The messages of one read: (type, sequence, body). An error of the socket raises: the checker leaves, and the
        kernel drops what it held."""
        data, at, found = self.sock.recv(1 << 20), 0, []
        while at + 16 <= len(data):
            length, kind, _flags, seq, _pid = struct.unpack_from("=IHHII", data, at)
            if length < 16:
                break
            found.append((kind, seq, data[at + 16:at + length]))
            at += (length + 3) & ~3
        return found

    @staticmethod
    def packet(body):
        """(packet id, payload) of a packet message (after its nfgenmsg)."""
        found = attributes(body[4:])
        head = found.get(A_PACKET_HDR)
        if not head or len(head) < 4:
            return None, b""
        return struct.unpack_from("!I", head)[0], found.get(A_PAYLOAD, b"")

    def verdict(self, ident, verdict, mark):
        payload = attribute(A_VERDICT_HDR, struct.pack("!II", verdict, ident))
        if verdict == REPEAT:
            payload += attribute(A_MARK, struct.pack("!I", mark))
        self.sock.send(self.message(MSG_VERDICT, payload, NLM_F_REQUEST))


class Checker:
    """The sni unit: the queue, the rules and the verified machines, the namespace and the status file."""

    def __init__(self, args):
        self.args = args
        self.rules, self.rules_key, self.rules_at = None, None, None
        self.machines, self.machines_cache, self.machines_at = {}, {}, None
        self.problems = []
        self.judge = Judge(self.decide)
        self.namespace = os.stat("/proc/self/ns/net").st_ino
        self.status_path = os.path.join(args.run_dir, "sni.json")
        self.queue_rows = QUEUE_ROWS
        self.dropped, self.dropping, self.dropped_at = 0, 0, None

    def decide(self, machine, name):
        """None when the machine's company allows `name` now, or why not (rules and machines read at most once a
        second)."""
        at = time.monotonic()
        if self.rules_at is None or at - self.rules_at >= 1:
            self.rules_at = at
            self.read_rules()
        if self.machines_at is None or at - self.machines_at >= 1:
            self.machines_at = at
            self.machines = names.verified_clients(self.args.state_dir, self.machines_cache)
        company = self.machines.get(machine)
        if company is None:
            return "not a verified machine"
        if self.rules is None or company not in self.rules:
            return "its company is not in the rules file"
        return None if allowed(self.rules[company], name) else "not allowed"

    def read_rules(self):
        try:
            data, key = names.read_whole(self.args.rules, names.MAX_RULES_BYTES, known_key=self.rules_key)
            if data is not None:
                self.rules, self.rules_key = compile_rules_map(names.parse_rules(data)), key
            self.problems = []
        except FileNotFoundError:
            self.rules, self.rules_key = None, None
            self.problems = ["no rules file: every flow is refused"]
        except (OSError, ValueError, UnicodeDecodeError, RecursionError) as error:
            self.problems = [f"cannot use the rules file: {error}"[:300] + ("" if self.rules is None else
                                                                             "; the rules last read stay")]

    def moved(self):
        """Whether the exit's namespace is no longer the one this checker runs in (`up` made it again)."""
        try:
            return os.stat(self.args.netns_path).st_ino != self.namespace
        except OSError:
            return True

    def queue_counts(self):
        """The kernel's row for this checker's queue (none until it is bound): the packets in it now, and those the
        kernel dropped since the checker bound it, as the queue was full or the checker's socket was."""
        with open(self.queue_rows) as rows:
            for row in rows:
                fields = row.split()
                if len(fields) >= 7 and fields[0] == str(self.args.queue):
                    return {"queued": int(fields[2]), "queue_dropped": int(fields[5]), "user_dropped": int(fields[6])}
        return None

    def write_status(self, at, mono=None):
        elapsed_now = at if mono is None else mono
        problems = list(self.problems)
        try:
            kernel = self.queue_counts()
        except (OSError, ValueError) as error:
            kernel = None
            problems.append(f"cannot read {self.queue_rows}: {error}"[:300])
        total = kernel["queue_dropped"] + kernel["user_dropped"] if kernel else self.dropped
        if total > self.dropped:
            print(f"the kernel dropped {total - self.dropped} packets of queue {self.args.queue}: the queue or the "
                  "checker's socket was full", file=sys.stderr, flush=True)
            self.dropping += 1
        else:
            self.dropping = 0
        self.dropped = total
        if self.dropping >= DROPS_LASTING:
            self.dropped_at = elapsed_now
        if self.dropped_at is not None and elapsed_now - self.dropped_at < DROPS_SHOWN:
            problems.append(f"the kernel dropped packets of queue {self.args.queue} in {DROPS_LASTING} status writes in "
                            f"a row, the last {int(elapsed_now - self.dropped_at)}s ago, {self.dropped} since this checker "
                            "started: the queue stayed full, or the checker fell behind")
        status = {"schema": STATUS_SCHEMA, "at": plug.now_iso(at), "queue": self.args.queue,
                  "flows": len(self.judge.flows), "held": sum(self.judge.holding.values()), "kernel": kernel,
                  "dropping": self.dropping, "refused": self.judge.refused, "problems": problems}
        plug.write_replace(self.status_path, json.dumps(status, sort_keys=True) + "\n")

    def run(self):
        queue = Queue(self.args.queue, self.args.queue_length)
        print(f"checking queue {self.args.queue}", file=sys.stderr, flush=True)
        last = expired = 0.0
        while True:
            if select.select([queue.sock], [], [], 0.5)[0]:
                for kind, _seq, body in queue.receive():
                    if kind != (NFNL_SUBSYS_QUEUE << 8) | MSG_PACKET:
                        continue
                    ident, data = queue.packet(body)
                    if ident is None:
                        continue
                    for verdict in self.judge.packet(ident, data, time.monotonic()):
                        queue.verdict(*verdict)
            mono = time.monotonic()
            if mono - expired >= 0.25:
                expired = mono
                for verdict in self.judge.expire(expired):
                    queue.verdict(*verdict)
            if last == 0.0 or mono - last >= 2:
                last = mono
                if self.moved():
                    print("the exit's namespace was made again: leaving, to be started in the new one",
                          file=sys.stderr, flush=True)
                    return
                self.rules_at = mono
                self.read_rules()
                self.write_status(time.time(), mono)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("check",))
    env = os.environ.get
    parser.add_argument("--state-dir", default=env("QORPERA_AGENT_EXIT_STATE_DIR", "/var/lib/qorpera-agent-exit"))
    parser.add_argument("--run-dir", default=env("QORPERA_AGENT_EXIT_RUN_DIR", "/run/qorpera-agent-exit"))
    parser.add_argument("--rules", default=env("QORPERA_AGENT_EXIT_NETWORK_RULES"))
    parser.add_argument("--netns-path", default="/run/netns/qexit")
    parser.add_argument("--queue", type=int, default=QUEUE)
    parser.add_argument("--queue-length", type=int, default=8192)
    args = parser.parse_args()
    args.rules = args.rules or os.path.join(args.state_dir, "rules", "rules.json")
    if not os.path.isdir(QUEUE_MODULE):
        print("nfnetlink_queue is not loaded: no server name check (only listed goes by address alone)",
              file=sys.stderr, flush=True)
        return
    try:
        checker = Checker(args)
    except OSError as error:
        sys.exit(f"cannot start (the kernel drops what the sni chain queues): {error}")
    try:
        checker.run()
    except OSError as error:
        sys.exit(f"the queue failed (the kernel drops what it held): {error}")


if __name__ == "__main__":
    main()
