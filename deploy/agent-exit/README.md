# Agent exit (E1, E2, E3, E7 and E8)

The exit that agent road machines' internet traffic leaves through, one per node, the same on every node. Design and
decisions: `deploy/first-node/RUNTIME-AGENT-EXIT.md` and the contract's "2026-10-03 amendment: agent traffic leaves
through the agent exit". E1 built the exit itself. E2 adds the node's side of the agent plug: the plug tool machine
creators call, its reconciler, the bridge rules that tie each port to its MAC and each MAC to its address, `notrack`
for the bridged leg, and the health file the node observer reads. The logs' tender keeps the exit's logs on the node
small and safe for its disk, and counts each day per company for the line guard (below). E3 ships the logs to the
NAS, keeps them 90 days there, and answers "who used this address at that time" across the nodes. E7's brake slows a
company's new connections past the founder's levels, and is off until they are set. E8b's rules reader keeps the
network rules (`RUNTIME-AGENT-EXIT.md` §10) of each company plugged in on the node, and its names reconciler gives
each company with rules a resolver of its own, which answers "no such name" for the company's blocked names. Nothing
is plugged in until the creators call `plug` (E2c); with no users and no legacy machines (founder decision, 3 October)
there are no switches and nothing to migrate. Nothing is installed in production before a milestone release.

## Layout

| Part | Where | Address |
| --- | --- | --- |
| Namespace `qexit` | the exit | |
| Bridge `qagent0` | the node, with no address, so agent road machines never reach a node service | |
| veth `qx-br` / `br0` | `qx-br` is a port of `qagent0`; `br0` is in `qexit` | `br0` 10.210.0.1/16: the agents' gateway, DHCP and DNS |
| veth `qx-up` / `up0` | the uplink | `qx-up` 10.209.255.1/30 on the node, `up0` 10.209.255.2/30 in `qexit` |

Agent road machines get addresses from 10.210.0.0/16, the same range on every node; a machine only ever uses the exit of
the node it runs on.

Phase 1 (until TDC delivers the address block): the exit masquerades to 10.209.255.2, and the node masquerades that
out of its own uplink, so agent traffic leaves from 93.164.62.162. Phase 2 (E9) gives `up0` a public address of its
own and removes the node's masquerade.

## Files

| File | What |
| --- | --- |
| `qorpera-agent-exit.nft` | rules inside `qexit` (`inet qorpera_agent_exit`): our own networks and TCP port 25 refused at once; IPv6, invalid packets and sources outside 10.210.0.0/16 dropped; at most 16,384 open connections per machine and 98,304 in all (decided 3 October; per address, and the bridge rules pin each machine to one); a closed agent TCP connection held 30 s, not 120 (`ct timeout agent_tcp`); plain DNS to any resolver redirected to the exit; new connections and refusals counted per machine (`new_by_client`, `refused_by_client`); refused flows kept an hour for the log (`refused_flows`, `refused_other`, with the mark of the rule that refused them, E8c), each machine's share rate-limited; the brake's map, sets and chains (E7, below); each machine's plain DNS, to any address, sent to its company's resolver on 10.210.0.1 (`dns_port`, E8b, below), and dropped and counted (`refused_dns`) for a machine without an element there; masquerade out of `up0`; the exit answers DHCP, DNS (a machine only on its own resolver's port, `dns_allowed`) and ping from the agent range, only |
| `qorpera-agent-exit-sni.nft` | the server name check of "only listed" (E8c-2, below): the base chain `sni` sends every packet of a flow marked to be judged to queue 0, and marks the flow by the checker's answer; loaded with the rules above only while the kernel has the queue modules |
| `qorpera-agent-exit-host.nft` | the node's second line (`inet qorpera_agent_exit_host`): nothing is routed into or out of `qagent0`, and the node does not track what enters from it (`notrack`; the exit tracks and bounds it); the masqueraded leg of a closed agent TCP connection is held 30 s, not 120; `qx-up` reaches public addresses only, never port 25 or the tailnet, and nothing on the node; nothing starts a connection into `qx-up`; the uplink's addresses are refused anywhere else; phase 1's masquerade, to public addresses only |
| `qorpera-agent-exit.sh` | `check`, `up`, `down`, `dns`, `log`, `plug`, `names`, `resolver`, `sni`, `logs`, `ship`, `verify`, `health`, `status`, `counts`, `lookup`, and for the rules reader's login `database-url` and `rules-start` (E8b, below) |
| `qorpera-agent-exit-log.py` | the connection log: conntrack's start and end of each agent connection (with bytes each way), each refused flow, and a gap line whenever events were lost, a read failed or a line could not be written; one JSON line each in `/var/log/qorpera-agent-exit/flows-YYYY-MM-DD.jsonl` (mode 0640); never content. It exits when its reader watches a namespace the exit replaced, and its unit starts it in the new one. It pauses past the logs' cap or under the disk's floor (below). Its line guard is the brake (E7, below) |
| `qorpera-agent-exit-logs.py` | the logs' tool: the tender (`tend`) seals and compresses the logs, cuts `dns.log`, counts each closed day per company, keeps 90 days and the cap; the shipper (`ship`, E3) copies the sealed logs, the counts and the deletion records to the NAS, each read back and compared, and keeps 90 days there; `lookup` (E3) answers who used an address, on every node; `count` (a day's numbers, writing nothing) and `report` (the founder's table) |
| `qorpera-agent-exit-bridge.nft` | the agents' bridge's own rules (`bridge qorpera_agent_exit_bridge`, on the node): before the bridge learns a MAC, a machine's port sends only its own MAC (`ports`, from LXD), so no machine takes another's or the exit's; then only ARP (its sender fields too) and IPv4 from a MAC and address pair in the client map, and DHCP only through one rule per machine (its own MAC, from no address or its own, naming its own MAC as the client), so no machine can take, release or decline another's lease; the node takes nothing from the bridge. `up` loads it filled with the entries LXD backed and the ports it held, in one transaction; the reconciler keeps it equal to LXD |
| `qorpera-agent-plug.py` | the agent plug (below): `plug` for machine creators, `reconcile` for the plug unit, `elements`, `list` |
| `qorpera-agent-exit-names.py` | the names reconciler (E8b, below): `reconcile` for the names unit, `elements` for `up` |
| `qorpera-agent-exit-sni.py` | the server name checker (E8c-2, below): `check` for the sni unit |
| `qorpera-agent-exit.service` | oneshot, ordered before LXD: `up` (it turns on IPv4 forwarding if LXD has not yet), then starts the name, log, plug and names units (and the sni unit while the queue modules are loaded); reload repairs in place; stop is `down`, which with a machine plugged in fails and changes nothing |
| `qorpera-agent-exit-dns.service` | dnsmasq, run inside `qexit` (`NetworkNamespacePath=`) and sandboxed: static DHCP leases (10 minutes) from `/var/lib/qorpera-agent-exit/dhcp-hosts` (E2 writes one `mac,address` file per machine, readable by dnsmasq's unprivileged user, and reloads the unit after removing one), machines' own names ignored and never published, DNS forwarded to 9.9.9.9 and 1.1.1.1, every query logged to `/var/log/qorpera-agent-exit/dns.log` |
| `qorpera-agent-exit-log.service` | the connection log |
| `qorpera-agent-plug.service` | the agent plug's reconciler, as root, after LXD |
| `qorpera-agent-exit-names.service` | the names reconciler, as root (E8b, below) |
| `qorpera-agent-exit-sni.service` | the server name checker, as root in `qexit`, only while the queue modules are loaded; started by `up`, never enabled; back one second after any stop, with no limit (E8c-2, below) |
| `qorpera-agent-exit-resolver@.service` | one company's resolver: dnsmasq in `qexit` on 10.210.0.1, port `%i`, sandboxed as the dns unit; the names reconciler starts, reloads and stops these, and none is ever enabled |
| `qorpera-agent-exit-health.service`, `.timer` | `health` every 10 seconds: `verify`'s answer as `/run/qorpera-agent-exit/health.json` (`{schema, healthy, checkedAt, problems}`, mode 0644) for the node observer, which has no capabilities and cannot run `verify` |
| `qorpera-agent-exit-logs.service`, `.timer` | `logs` every 5 minutes (nice, idle I/O) |
| `qorpera-agent-exit-ship.service`, `.timer` | `ship` every 5 minutes (nice, idle I/O); a pass that hangs on the NAS ends after 15 minutes, and the next goes on from where it stopped |
| `qorpera-agent-exit-rules.service` | the rules reader (E8b, below): `DynamicUser`, on the node's own network, never in `qexit`; its login and the database's CA as systemd credentials |
| `rules-reader-login.py` | the rules reader's database login, made and placed in one go; the coordinator runs it on the Mac (E8b, below) |
| `install-agent-exit.sh` | verifies the pins and the rules reader's package, copies the files, runs `check`; installs no package, creates no group, mounts nothing, starts and enables nothing |

The rules reader's program is not in this folder: `scripts/package-agent-exit-rules.mjs` bundles it (with `pg`,
pinned at 8.23.0 by `packages/runtime`) from `packages/runtime/src/agent-exit-rules-main.ts` into a package with its unit
(and optionally the pinned database CA files), and the installer takes that package.

Packages: `dnsmasq-base` and `conntrack` (neither starts a service of its own), and `python3`. The rules reader runs on
`/usr/bin/node`, 22.19 or later (the nodes run 22.22.1).

## The agent plug (E2)

A machine creator (a member of the group `qorpera-agent-plug`) calls, before it creates a machine:

```
/usr/local/libexec/qorpera-agent-exit/qorpera-agent-plug.py plug --kind machine|coding|office \
	--company <company id> --machine <machine or office id> [--member <member id, coding only>] \
	--project <LXD project> --instance <LXD instance>
```

It prints `{"address": "10.210.x.y", "hwaddr": "0e:51:0a:d2:xx:yy"}`: the lowest free address outside `10.210.0.0/24`
(kept for the exit's own services) that is not in quarantine and not still held by a machine, and a MAC made from it.
It writes the client map entry `/var/lib/qorpera-agent-exit/clients/<address>.json` (created exclusively, so two
creators never share an address) and the lease `dhcp-hosts/<address>`, which dnsmasq reads by itself. Asked again for
the same instance, it gives the same answer with a new time (the machine is about to be made again: one that was seen
is not unplugged as gone, and one never seen has a new hour to appear); for another machine on the same instance it
refuses. Files get mode 0644 whatever the creator's
umask (dnsmasq's unprivileged user reads the leases). The creator then makes the machine with this card, and nothing
else on `qagent0`:

```
type: nic, nictype: bridged, parent: qagent0, name: <eth0 | eth1>, hwaddr: <hwaddr>, ipv6.address: none,
security.mac_filtering: true, security.ipv6_filtering: true, security.port_isolation: true
```

No `ipv4.address`: LXD 6.9 refuses it on a bridge it does not manage unless its own IPv4 filter is on ("Cannot use
manually specified ipv4.address when using unmanaged parent bridge", seen in E2b's proof). The machine's address lives
in the client map, its lease and the bridge rules, all tied to the MAC on the card.

Not `security.ipv4_filtering`: LXD's IPv4 filter has no DHCP exception in its forward chain, so on a bridge it does
not manage it drops every DHCP request on its way to the exit. `qorpera-agent-exit-bridge.nft` ties each MAC to its
address instead (below).

and its usual identity keys: `user.qorpera.company_id`, `user.qorpera.machine_id` (an agents' or coding machine) or
`user.qorpera.office_id` (a Company Computer), and `user.qorpera.member_user_id` (a coding machine).

Everything after that is the reconciler's (`qorpera-agent-plug.service`, root), which reads LXD every 5 seconds:
- a machine that stops (asleep) keeps its address and entry; its connections are flushed once;
- a machine that is gone (missing from two reads of LXD in a row after it was seen, or never created within an hour
  of its last plug) is unplugged: under the plug lock its address is quarantined for 15 minutes and marked `unflushed`,
  its lease and per-machine nft state (counts, refused flows, brake, DNS, and reach elements) are cleared, and its
  entry and `seen` marker are removed; after releasing the lock dnsmasq reloads and its connections are flushed,
  removing `unflushed` once the flush succeeds. A failed flush (or crash before flush finishes) leaves `unflushed` in
  place so the address stays held and is retried (with `forget`) on the next pass. An entry removed by hand is
  unplugged the same way, from the reconciler's
  own copy;
- a flush ends the address's connections in the exit's table and their masqueraded twins in the node's (TCP, UDP and
  ICMP; other protocols' twins end with their timeout);
- every entry is checked against its machine (the card above, the identity keys), a running machine's card must be
  a port of `qagent0`, and every machine on `qagent0` must have an entry. A problem goes to
  `/run/qorpera-agent-exit/plug.json`, and `verify` fails while there is one;
- when one or more running machines fail the `qagent0` port check (for example, LXD detached `tap*` slightly before
  marking a stopping machine `Stopped`), the reconciler waits once per pass (`--port-recheck-seconds` /
  `QORPERA_AGENT_PLUG_PORT_RECHECK_SECONDS`, default `0.75` s against LXD, `0.0` s on `--lxd-fixture`, finite `0`–`10`)
  and re-reads only those machines via `GET /1.0/instances/<name>?project=<project>`. Each fresh record replaces that
  machine's snapshot for both entry checks and the bridge `ports` set; a 404 removes it from the snapshot (counting as
  one miss toward "two reads in a row"), and a failed re-read records a problem and fails closed on the stale snapshot;
- it keeps the bridge rules (the `ports` set of each running machine's port and MAC, the `clients` set of MAC and
  address pairs, and the `dhcp` chain's rule per machine) equal to the entries LXD backs, read back every pass, so a
  restart or a crash (and the plain hand edits) are set right within a pass. Until a machine is in them, nothing from
  its card passes: a new machine, or one that just woke, may wait one pass for its first DHCP answer. An entry LXD does
  not back gets no traffic at all;
- `/var/log/qorpera-agent-exit/clients-YYYY-MM-DD.jsonl` (mode 0640) ties an address to a company only for an entry
  LXD backs: `plugged` (from the entry's time) once it matches, `unplugged` when it goes. An entry LXD does not back
  gets a `mismatch` line (the claim, what LXD says, the problems) and is never attributed; one that goes without
  ever matching is `dropped`; a machine on `qagent0` without an entry is `unattributed`. So a forged entry cannot
  put another company's name on traffic, and E3's lookup ties an address to its company as long as the flow log is
  kept.

The creators make no other call. Never remove a client map entry or lease by hand: the reconciler does, in the right
order. `clients/` and `dhcp-hosts/` are root's, group `qorpera-agent-plug`, mode 3775 (setgid, so files keep the
group; sticky, so a creator cannot remove another's).

## Switching a node on (coordinator, root, after E2 is merged)

The release that carries the exit, its creators (E2c) and its place in placement (E2d) goes on in the order of
`ROLLOUT.md`, with its preconditions, checks and undos. Its steps 1 and 2 are steps 1 to 7 here (step 3, the NAS, came
with E3; a node that already runs the exit takes E3 as in "Adding E3 to a node that runs the exit", below).

`X` below is `/usr/local/libexec/qorpera-agent-exit/qorpera-agent-exit.sh`.

1. `apt-get install --no-install-recommends dnsmasq-base conntrack python3` (and `nfs-common`, already on the nodes
   for their other NAS mounts).
2. `groupadd --system qorpera-agent-plug` (before the first `up`, which gives the client map directories to it).
3. The NAS: the share and its marker (once, for both nodes), this node's mount and its `QORPERA_AGENT_EXIT_NAS_DIR`
   line ("The logs on the NAS", below). `findmnt /srv/qorpera/agent-exit-logs` shows `192.168.1.40`, and the marker
   is there.
4. From a checkout at the merged head, with its dependencies installed (`npm ci --ignore-scripts`):
   `node scripts/package-agent-exit-rules.mjs --out /tmp/agent-exit-rules --database-ca <ca-file> --database-ca-sha256 <ca-sha256>`
   (the rules reader's package; the folder must be new; alternatively omit the CA flags here and pass them to
   `install-agent-exit.sh`), then `bash deploy/agent-exit/install-agent-exit.sh /tmp/agent-exit-rules`. The rules reader stays off
   until its login is placed ("The rules reader (E8b)", below).
5. `systemctl enable --now qorpera-agent-exit.service qorpera-agent-exit-dns.service qorpera-agent-exit-log.service
   qorpera-agent-plug.service qorpera-agent-exit-names.service qorpera-agent-exit-health.timer
   qorpera-agent-exit-logs.timer qorpera-agent-exit-ship.timer`, then
   `systemctl start qorpera-agent-exit-logs.service qorpera-agent-exit-ship.service` for a first pass of each at once
   (the logs' and the shipper's timers are not optional: one keeps the logs off the node's disk, the other gets them
   onto the NAS, and `verify` fails without either).
6. Until the rules reader runs, `X verify` fails with two `names:` lines and nothing else: no rules file yet, and the
   rules reader not running. A node takes no machine before its reader runs (one would have no DNS), so its login
   comes next, for both nodes in one go ("The rules reader (E8b)", below). Then:
   `X verify` says `healthy`; `X status` shows the addresses and an empty client map;
   `/run/qorpera-agent-exit/health.json` says `"healthy": true`; `/run/qorpera-agent-exit/logs.json` and
   `/run/qorpera-agent-exit/ship.json` name no problem, and `ship.json` no error;
   `/srv/qorpera/agent-exit-logs/$(hostname)/status.json` is there.
7. Undo, only with an empty client map (`X status`):
   `systemctl disable --now qorpera-agent-exit-health.timer qorpera-agent-exit-logs.timer qorpera-agent-exit-ship.timer
   qorpera-agent-exit.service`, then `systemctl disable qorpera-agent-exit-dns.service qorpera-agent-exit-log.service
   qorpera-agent-plug.service qorpera-agent-exit-names.service`. The exit's stop stops the name, log, plug and names
   units and the companies' resolvers itself. Never stop those by name
   while a machine is plugged in: traffic would keep flowing without names and without the log, and nothing would
   flush or unplug machines. The mount may stay: nothing writes there without the shipper.

Each creator's unit (E2c) joins the group (`SupplementaryGroups=qorpera-agent-plug`), may write `clients/` and
`dhcp-hosts/` under `/var/lib/qorpera-agent-exit`, and reads the rest of it (`plug.lock`, `quarantine/`, `seen/`).
There are no switches: with no users and no legacy machines (founder decision, 3 October), every machine of the new
architecture is made with its plug.

With a machine plugged in (in the client map, running or asleep), a stop of the exit's unit fails and changes nothing:
the exit and its name, log and plug services keep running (they are not bound to the exit's unit), `X verify` stays
healthy, and the unit is marked failed until `systemctl start qorpera-agent-exit.service` (in place) clears it. There
is no override; a machine leaves the exit when it is deleted.

ufw is installed on the nodes but switched off (`ENABLED=no`). If it is ever switched on, its default forward policy
(DROP) would refuse the bridged traffic between agent road machines and the exit, and LXD's guests' traffic too.

The guest guard (`deploy/guest-guard/`) must never list `qagent0`: with br_netfilter, traffic between an agent road
machine and the exit is bridged and would be refused as a private destination.

## Health and failure

`X verify` exits 0 only when the namespace, the bridge (not forwarding, a reverse-path filter on, not answering ARP),
both addresses, the default route, the three rule tables, LLDP forwarded through the bridge rules, DNS on
10.210.0.1:53 (from a name service in the exit's current namespace), a logger heartbeat younger than 30 seconds with
the logger neither paused nor failing to write, a brake status younger than 30 seconds with no problem (also while
the brake is off), a reconciler status younger than 30 seconds with no problem, a names reconciler status younger than
30 seconds with no problem (E8b, below: the rules reader alive and its rules usable, every resolver answering, the DNS
map as wanted), a logs' tender status younger than 15 minutes with no problem, and a shipper status younger than 30
minutes with no problem (a NAS folder set, and no file waiting more than 24 hours to go to the NAS) are all there. The
heartbeat is
written only while both of the logger's readers are alive. A NAS that is away for less than a day does not make the
exit unhealthy: the files wait on the node (under the cap and the floor, as always) and go when it is back. Past a day,
`verify` fails until they have gone. If the exit is down, its agent road machines have no internet; nothing falls back to
the platform road. `X health` (every 10 seconds) writes the answer for the node observer; E2d keeps new agent road
machines off a node whose exit is not healthy.

`up` restarts the name service and the companies' resolvers when they run in an older namespace than the exit's (after
a rebuild, also one an earlier, interrupted `up` made); the logger notices the same by itself and exits. `up` loads the
exit's rules with the DNS map filled as the names reconciler's files say, so a reload takes no machine's names away.

## The logs on the node (E3's node half, E7's counts)

The exit's logs live in `/var/log/qorpera-agent-exit` on the node's root disk, and once sealed also on the NAS (E3,
below): the connection log (`flows-*`), the client history (`clients-*`) and the DNS record (`dns.log`). One agent connection is
about 340 bytes of connection log; a machine opening 100 connections a second would write about 3 GB a day, and a flood
far more. So `X logs` (the logs' timer, every 5 minutes) tends them:
- **Seals.** Each open file is sealed into a compressed part (`flows-YYYY-MM-DD.pNNN.jsonl.gz`, mode 0640) once its day
  is closed (two hours after it ends, UTC: the plug's `plugged` lines carry the entry's time, normally less than an
  hour back), or sooner once it holds 64 MiB. The plug opens the file for each line and the logger checks the path's
  inode before each write (reopening on rename or unlink and closing while paused), so a renamed file takes no new
  lines. It is renamed to its part's name first (`….pNNN.sealing`), so a pass cut short finishes that part and never
  seals a line twice.
- **Cuts the DNS record.** `dns.log` is copied into `dns-YYYY-MM-DDTHHMMSSZ.log` (then compressed) and truncated once a
  day, or sooner once it holds 64 MiB. The copy stops at what was there plus 64 MiB, however fast dnsmasq writes.
  dnsmasq appends (`O_APPEND`), so it writes on from the start; what it wrote between the copy's end and the truncate
  is lost. (Renaming it and sending SIGUSR2 would not do: dnsmasq's unprivileged user cannot create a file in the 0750
  folder.)
- **Counts, once.** Each closed day is counted once, per company, into `counts-YYYY-MM-DD.json`, as soon as all its
  files are sealed; its counts never change after. The numbers are the line guard's (`RUNTIME-AGENT-EXIT.md` §8):
  machines, new connections (by protocol), the most new connections in one 10-second step (the company's and one
  machine's), refused flows (by rule), unanswered connections, distinct failed destinations (unanswered or refused) and
  the most of them in one minute, how often the brake held the company and how many new connections it dropped (its
  `braked` and `unbraked` lines, below), and per node the gap lines. An address belongs to a company from its `plugged` line
  to its `unplugged` one. Each counts file keeps the parts it counted and who was plugged in when its day ended: the
  newest one is the checkpoint the next day starts from (`attribution.json` is a copy), and the counts file, written
  whole and then renamed, is the one commit point. A part that turns up for a day already counted (after the plug's
  reconciler was down, its `plugged` line can be days back) is counted with the next day the tender counts, under its
  own day (`late`, with its own numbers per company); the day it belongs to never changes. Traffic from an address with
  no company at that moment counts as `unattributed`, also when a late plug for it turns up afterwards. Counting never
  slows or refuses anything; the brake does, at the founder's levels (below). A closed day the tender cannot count (a part it
  cannot seal) is a problem in `logs.json`, so `verify` fails.
- **Keeps the disk safe.** 90 days are kept. A part the NAS holds (the shipper's record of it, below) goes from the
  node a week after its day, with no deletion record: the NAS has it. Past 80% of the cap, or with less than the floor
  plus 5 points of the disk free (a floor of 0 turns this off), the parts the NAS holds go first, oldest first; then the
  oldest of the rest: the DNS
  record's and the connection log's, then the client history's (small, and
  what ties addresses to companies). One rule for the connection log and the client history, at 90 days and under
  pressure alike: a part goes only once a counts file names it. The open files and the counts never go under
  pressure; so while a day cannot be counted, the logger's pause is what keeps the disk. At 90 days a counts file goes
  only after every part it names, and the newest one (the checkpoint) never; each pass writes `attribution.json` again
  if it is missing or behind. Each deleted file has its own record, `lost/<name>.json`, written whole (a temporary
  file, synced, renamed) before the file goes, and `lost/` and the log folder are synced before every deletion: a
  record exists complete or not at all, and a failed sync deletes nothing. Every pass first finishes the recorded
  deletions whose file is still there (their records synced first), whatever the pressure is then. So a lookup knows
  that day is unknown, and a part's name is never used twice. The records count toward the cap, for the tender and
  the logger alike, though they never go.

The cap is 2 GiB and the floor 10% of the disk unless the node sets them in `/etc/default/qorpera-agent-exit`
(`QORPERA_AGENT_EXIT_LOG_CAP_BYTES=<bytes>` and `QORPERA_AGENT_EXIT_LOG_FLOOR_PERCENT=<percent>` lines, read by the tool
for the logger and the tender alike; the logger reads them when it starts). The logger checks both every 5 seconds:
past the cap, or under the floor, it pauses. It writes no connection, refusal or alive lines (below), only a gap line
when it pauses and one when it goes on (with how many connection and refusal lines it did not write), empties
`dns.log` every 5 seconds (dnsmasq answers on; a gap line says how much of the DNS record was not kept), and keeps
`/run/qorpera-agent-exit/logger.pause` meanwhile, so `verify` fails: the node takes no new agent road machines (E2d)
while its log cannot record, and its disk never fills. Traffic and refusals go on (the log-down rule of 3 October). It
goes on under 95% of the cap and 2 points above the floor. A line it cannot write (a full disk, no inodes left; an
alive line too, so this shows also with no traffic) is counted and keeps `/run/qorpera-agent-exit/logger.failing`
until a line can be written again (it tries every 5 seconds), so `verify` fails meanwhile; the first line then
written is a gap line saying how many it lost. On a disk filled by something else, the exit turns unhealthy at the
floor: for node 2 (98 GB, 16 GB free on 4 October) that is 90% used.

While it logs (its readers alive in the exit's namespace, not paused), the logger writes an alive line into the
connection log every minute (`{"event":"alive","ts":…}`). They go to the NAS with the rest, so a lookup on any node
sees when a logger was not logging, also when no gap line says so yet (below). The counts skip them.

`X counts [--from DAY] [--to DAY] [--json]` prints the founder's table: per company, the days with traffic, connections
(all and the busiest day), the most machines on a day, the burst peaks, refused, unanswered, the most failed
destinations in a minute, the times braked and the new connections the brake dropped. `qorpera-agent-exit-logs.py count --log-dir … --day DAY` shows one day (also today) from what
is there.

## The logs on the NAS (E3)

Every 5 minutes the shipper (`X ship`, the ship timer) copies to the NAS what the tender sealed: the connection log's
and the client history's parts, the DNS record's parts, the counts and the deletion records, oldest day first. Each copy
is written beside its name, synced, renamed into place, then read back from the NAS (not from the node's cache) and
compared. Only then does the node keep a record of it (`shipped/<name>.json`, with its sha256 and where it went). A
file already on the NAS with the same content counts as shipped; one with other content is never overwritten: it stays
on the node, with an error in `ship.json`. The open files and `dns.log` go once they are sealed or cut. Each node
removes its own day folders on the NAS once they are older than 90 days.

### The share (the coordinator, once)

Jonas approved the share, with root allowed to write, on 6 October. On the Synology NAS (192.168.1.40):
- a shared folder `qorpera-agent-exit-logs` on volume 1, of its own (not in the workbench or the company data);
- its NFS rules: one for node 1 (192.168.1.27) and one for node 2 (192.168.1.42), each read/write, Squash "No
  mapping" (root writes as root: the logs are root's, mode 0640 files in 0750 folders), security `sys`, and
  "Enable asynchronous" off (the shipper syncs each file before it counts it as shipped; with it on, the NAS answers
  before the file is on its disks). No other host;
- after the first mount, its marker (an empty file), only once the share is mounted:
  `mountpoint -q /srv/qorpera/agent-exit-logs && touch /srv/qorpera/agent-exit-logs/.qorpera-agent-exit-logs`.
  The shipper writes only into a mount point that holds it, so a share that is not mounted never fills the node's own
  disk under the empty mount point (not even with a marker left there by mistake), and the lookup says the NAS is not
  mounted. A pass opens that folder once and does every step on the NAS through it, so it never writes past an
  unmount: a plain one fails while a pass runs (busy), and a lazy one leaves the pass on the share.

### The mount (each node, root)

A mount unit like the nodes' other NAS mounts, `/etc/systemd/system/srv-qorpera-agent\x2dexit\x2dlogs.mount`
(`systemd-escape -p --suffix=mount /srv/qorpera/agent-exit-logs` gives its name):

```
[Unit]
Description=Qorpera agent exit logs on the NAS (E3)
Wants=network-online.target
After=network-online.target

[Mount]
What=192.168.1.40:/volume1/qorpera-agent-exit-logs
Where=/srv/qorpera/agent-exit-logs
Type=nfs4
Options=rw,nosuid,nodev,noexec,vers=4.1,proto=tcp,soft,timeo=150,retrans=3,sec=sys,_netdev
DirectoryMode=0000
TimeoutSec=45

[Install]
WantedBy=remote-fs.target
```

then `systemctl daemon-reload && systemctl enable --now 'srv-qorpera-agent\x2dexit\x2dlogs.mount'`, and the line
`QORPERA_AGENT_EXIT_NAS_DIR=/srv/qorpera/agent-exit-logs` in `/etc/default/qorpera-agent-exit` (root's, mode 0644; an
absolute path, nothing else on the line). `soft`, unlike the other NAS mounts: a NAS that stops answering gives the
shipper and the lookup an error after a few minutes instead of hanging them. A write a soft mount loses is caught by the
read-back and tried again next pass.

### What is on the NAS

```
/srv/qorpera/agent-exit-logs/
  .qorpera-agent-exit-logs              the marker
  company41-node-01/                    one folder per node, named by its host name, written by that node only
    status.json                         the node's last pass, and the days whose lines are not all on the NAS yet
    2026-10-07/                         one folder per day (UTC)
      flows-2026-10-07.p001.jsonl.gz    the connection log's parts
      clients-2026-10-07.p001.jsonl.gz  the client history's
      dns-2026-10-07T000500Z.log.gz     the DNS record cut that day (its lines are from before the cut)
      counts-2026-10-07.json            the day's counts
      lost/<name>.json                  a deletion record: a file of this day the node deleted before it went
  company41-node-02/
```

`/run/qorpera-agent-exit/ship.json` (mode 0644) is the last pass: `shipped`, `waiting`, `oldestWaiting`,
`removedFromNas`, `errors` (the last 20) and `problems`. A pass writes it when it starts (`"shipping": true`) and every
minute while it runs. Errors do not make the exit unhealthy by themselves: the NAS not mounted (no mount point there, or
no marker in it), a file on
the NAS with other content, a copy that read back wrong, the NAS not answering, a pass that did not finish. Problems
do: no NAS folder set, or a file that has waited more than 24 hours (with the last error).

### Who used this address

From an abuse report (a site's address, maybe its port, and a time):

```
X lookup --at 2026-10-07T13:05:00Z --remote 203.0.113.9 --remote-port 443
X lookup --at 1791378300 --agent 10.210.1.17 --json
```

Every company on a node leaves from the same public address (phase 1), and both nodes may leave from the same one. So
the lookup reads this node's own logs and every node's folder on the NAS. It lists each agent connection to that
address (and port), or from that agent address, that was open within `--window` seconds (300 unless set) of `--at`
(an ISO time, UTC unless it says otherwise, or seconds since 1970): the node, start and end, the company, the machine
(its kind, and the member for a coding machine), the agent's address and port, the bytes each way, and the name the
machine had looked up for that address. Refused attempts in the window come after. It reads the days from `--days`
(1 unless set) before the window to as many after, for each connection's start or end line.

What the logs cannot say is listed as not known, never as "no one": a gap line (the logger down or paused, events
lost), a deleted file (its record), a file that should be there and is not, a node that has not shipped since before
the window or has days not on the NAS yet, the NAS not mounted, this node's logger not running, paused or unable to
write now (its heartbeat, `logger.pause` and `logger.failing`, which say since when), and time past 90 days. Also any
stretch of more than 3 minutes with no line that says the logger was logging (an alive line, or its `logger started`,
`paused: …` or `resumed: …` line, where `paused: …` is the pause itself, not `paused: … DNS record not kept`; not the
other gap lines, which a paused logger writes too), on any node, from its first day of logs to now (or, for another
node, to its last pass):
the logger was down, paused or could not write then. That covers what no line read says: a logger stopped and not
started again (on another node too, after its day went to the NAS), and an outage or pause that began before the days
read and ended after them. Each stretch is judged at its full length: one across the edge of the days read runs from
the logger's last line of the day before to its first of the day after (those two days are read for that alone), so a
stop that crosses midnight is listed in full within the days read, however little of it falls there. A stretch the
answer already lists as not known (a gap line's span, a day not on the NAS yet) is not listed again. A
`paused: … DNS record not kept` line with no pause line before
it (they come only while the logger pauses) is a pause that began before what was read. The answer is complete only
when neither connections nor companies are unknown for that time; a gap only in the DNS record leaves names unknown. A
starting logger writes `logger started` before its own pause line, so a pause that ended when the logger stopped is
told apart from one still going.

Limits:
- Another node's lines that are not sealed yet (today's, and up to two hours of yesterday's) and its `dns.log` since
  the last cut are on that node only. For recent times, run the lookup on each node; the answer says which days of
  which node it could not read ("its flows of DAY are not on the NAS yet").
- A connection whose start and end lines both lie outside the days read (open longer than `--days` on each side) is
  not found: raise `--days` for long ones.
- A connection whose end line fell in a gap shows "end not read" (and the gap is listed).
- DNS lines dnsmasq writes between a cut's copy and its truncate are lost without a gap line ("Cuts the DNS record",
  above); a name may be missing without a note. Names never decide whether an answer is complete.
- A pause counts as unknown even when its `resumed` line says no line was missed.
- A stop of under 3 minutes shows only through the gap line that ends it (`logger started`, `resumed`, `lines could
  not be written`); until that line is written, only on the node itself (its heartbeat and markers).
- A node's first day of logs is not known from 00:00 UTC to its logger's first line. On a node that ran the exit
  before E3, the time before its logger first wrote alive lines is not known either.
- dnsmasq stamps its lines in its local time; the exit runs it with `TZ=UTC`, so the names' times are UTC whatever the
  node's zone.
- A retired node's folder stays: its `status.json` keeps saying it has shipped nothing since its last pass, so answers
  for later times are not complete until its folder is moved off the share (by hand, after its 90 days).

### Adding E3 to a node that runs the exit

The tool before E3 reads only numbers from `/etc/default/qorpera-agent-exit`, so the NAS can be set up first.
1. The share and its marker (once), this node's mount and its `QORPERA_AGENT_EXIT_NAS_DIR` line (above).
2. `install-agent-exit.sh` from a checkout at the merged head, as in step 4 of "Switching a node on", then at once
   `systemctl enable --now qorpera-agent-exit-ship.timer && systemctl start qorpera-agent-exit-ship.service`. Between
   the install and that first pass, `verify` fails ("the logs' shipper has not run"), so the health file may say
   unhealthy for a turn or two. Then `systemctl restart qorpera-agent-exit-log.service`: the new logger writes the
   alive lines, and until it runs every lookup says the connection log is not known. Its few seconds down are marked
   by its `logger started` line, and traffic goes on meanwhile. dnsmasq takes `TZ=UTC` at its next start; both nodes
   run on UTC (read on 6 October), so nothing waits on that.
3. Check: `X verify` says `healthy`; `ship.json` names no problem and no error; `$(hostname)/status.json` is on the
   NAS, and the node's sealed parts are in its day folders.
4. Undo: install the earlier release's files again (`install-agent-exit.sh` from its checkout), then
   `systemctl disable --now qorpera-agent-exit-ship.timer`. What is on the NAS stays.

## The brake (E7)

The line guard's brake (`RUNTIME-AGENT-EXIT.md` §8) is off until the founder sets its levels, after two weeks of
counts (`X counts`, above). It lives in the logger, which sees each new and each failed connection as it writes its
line, and counts them as the counts do.

The levels are lines in `/etc/default/qorpera-agent-exit` (root's, mode 0644):

| Line | What | Unset |
| --- | --- | --- |
| `QORPERA_AGENT_EXIT_BRAKE_NEW_10S=N` | a company with more than N new connections in one 10-second step (all its machines; the steps of the counts' `peak10s`) is braked | not used |
| `QORPERA_AGENT_EXIT_BRAKE_FAILED_60S=F` | a company with more than F failed destinations (unanswered or refused, each counted once) in one minute is braked | not used |
| `QORPERA_AGENT_EXIT_BRAKE_SLOW_10S=S` | while braked, the company's machines share S new connections per 10 seconds; S must be under N | 50 |
| `QORPERA_AGENT_EXIT_BRAKE_MINUTES=M` | a brake lasts M minutes (1 to 1440) from the last moment the company was past a level | 10 |

With neither N nor F set (or both 0) the brake is off. A line that is not a whole number in range, or an S not under
N, also turns it off, and `verify` fails ("the brake: …") until the line is fixed: a level that was not meant never
brakes a company. The logger reads the levels when it starts, so after a change: `systemctl restart
qorpera-agent-exit-log.service`. Its few seconds down are marked by its `logger started` line, and traffic goes on.

While a company is braked:
- Each new connection of its machines towards the internet (a connection's first packet, of any protocol) takes one of
  the company's S per 10 seconds; a new brake starts with all S. Past them the packet is dropped, as on a busy line.
  TCP sends its first packet again after 1, 3 and 7 seconds (Linux) and goes through once there is room; a UDP program
  asks again or not, as it would anywhere.
- Open connections go on untouched, and so does what goes to the exit itself (names, DHCP, ping). Refusals and the
  bounds on open connections hold as before. Other companies are not touched: each braked company has its own share.
- A dropped connection counts as a new one of its company, once however often its first packet comes again (the exit
  keeps each dropped flow 3 minutes, `tried`), and not again when a resend goes through (`resent`). So a company that
  keeps pushing stays braked, and one that slows down is let go M minutes after it was last past a level.

The guard writes a `braked` line into the connection log when a brake starts (`company`, `reason`, `until`,
`slow10s`) and an `unbraked` line when it ends (`company`, `since`, and `dropped`: the new connections it dropped that
never went through), also while the logger pauses. They go to the NAS with the rest. The day's counts carry `brakes`
and `droppedByBrake` per company, and `X counts` shows them.

How it is kept:
- Every 2 seconds (at once when a brake starts) the guard keeps the exit's rules equal to its brakes: the `braked` map
  holds each machine of a braked company with the company's number, and the `share` chain one rule with S (`slow S`)
  while the brake is on. A machine's company is the plug's own copy of its entry, and only for an entry the plug
  verified (as for the client history, above); the guard reads them again every 10 seconds.
- Each map element ends with its brake (its own timeout), so a brake ends on time also while the logger is down.
- A reload of the rules (`up`) empties the map, and the guard fills it again within 2 seconds. A logger restart keeps
  the brakes that were running (from its status file); with the levels removed, it ends them at once.
- The plug takes an unplugged machine out of the map at once, also while the logger is down (a brake can be longer
  than the 15 minutes its address is in quarantine). Until the guard reads the entries again (within about 12 seconds)
  it may put the machine back for those seconds. Its dropped flows leave `tried` as they time out (3 minutes). The plug
  clears its other per-machine sets at once, as before; an element that is gone already is no error.
- `/run/qorpera-agent-exit/brake.json`, every 2 seconds: `on`, `levels`, `braked` (per company: its number, since,
  until, the reason, the connections dropped, its machines) and `problems`. `verify` fails when it is missing ("the
  brake not running"), older than 30 seconds, or names a problem (a bad level, rules the guard cannot read or write).
- `X status` lists the braked machines, each number's dropped connections, and `brake.json`.

### Adding E7 to a node that runs the exit

1. `install-agent-exit.sh` from a checkout at the merged head, as in step 4 of "Switching a node on", then at once
   `systemctl reload qorpera-agent-exit.service` (the rules with the brake's map, sets and chains, in place), then
   `systemctl restart qorpera-agent-exit-log.service qorpera-agent-plug.service`. Between the install and the logger's
   restart, `verify` fails ("the brake not running"), so the health file may say unhealthy for a turn.
2. Check: `X verify` says `healthy`; `/run/qorpera-agent-exit/brake.json` shows `"on": false` and `"problems": []`.
3. The levels, only once the founder has decided them: their lines in `/etc/default/qorpera-agent-exit`, then
   `systemctl restart qorpera-agent-exit-log.service`. Check: `brake.json` shows `"on": true`, the levels as written
   and `"problems": []`, and `X verify` says `healthy`. Undo: remove the lines and restart the logger; running brakes
   end at once.
4. Undo of the install: install the earlier release's files again, then `systemctl reload qorpera-agent-exit.service`
   and `systemctl restart qorpera-agent-exit-log.service qorpera-agent-plug.service`.

## The rules reader (E8b)

The exit answers each machine's names by its company's network rules (`rules/network.toml`, `RUNTIME-AGENT-EXIT.md`
§10). `qorpera-agent-exit-rules.service` keeps them on the node:
- Every 2 seconds it lists the companies of the client map (`clients/*.json`), asks
  `public.qorpera_agent_exit_network_rules` for their rules (at most 10,000 companies a call, and once even with none,
  so every pass proves the login), and keeps them in `/var/lib/qorpera-agent-exit/rules/rules.json`:
  `{"schema":"qorpera.agent-exit-rules/v1","companies":{…}}`, every company asked about, `null` when it is open (no
  rules file) and otherwise its version, mode and both lists. A company not in it is not known yet. The file is
  replaced all at once, and only when the rules change.
- A pass that cannot read the database or the client map keeps the last file, also across a restart. A row not as
  the database writes it (§10's name rule, at most 1000 distinct names a list, no name in both) keeps that company's
  last rules, or leaves it unknown.
- `/run/qorpera-agent-exit-rules/status.json` (mode 0644), every pass: `checkedAt`, `readAt` (the last pass that read
  the database), `ok`, `problem` (a SQLSTATE or system error code, `TIMEOUT`, `DATABASE`, `CLIENTS`, `WRITE`,
  `BAD_ROWS` or `INTERNAL`), `companies`, `withRules`, `badRows` and `skipped` (client entries it could not use). Its
  journal has only changes of state, as codes: nothing the database or a client entry says reaches a log.
- It runs as a dynamic user with no capabilities, on the node's own network (never in `qexit`, where agent machines
  are). Its state folder is systemd's private one, which `/var/lib/qorpera-agent-exit/rules` links to, under
  `/var/lib/private` (root's alone, 0700); `rules.json` is mode 0600, so only it and root read it. On Ubuntu 26.04 the
  folder belongs to `nobody` on disk, and systemd maps it to the reader's user in the reader's own view (an id-mapped
  mount), so a dynamic user that changes from run to run keeps its rules. `ls -l` on the node shows `nobody`; that is
  expected.
- The names reconciler (below) reads `rules.json` and the status; `verify` fails while the reader is not running,
  silent for 30 seconds or failing for 2 minutes.

Its login: the role `qorpera_agent_exit` (migration 20260930230000, E8a) may call that one function and nothing else,
and has no login until `rules-reader-login.py` gives it one. The login connects directly to the self-hosted platform
database (`db-primary`) with `sslmode=verify-full`, pinned to Qorpera's own database CA. On the node it is
`/etc/qorpera-agent-exit/database-url`, root's, mode 0400 in a 0700 folder, which the unit hands to the reader with
`LoadCredential`. Nobody reads, copies or prints it.

Pinned database CA: `install-agent-exit.sh <package> --database-ca <file> --database-ca-sha256 <sha256>` (or a package
built with `package-agent-exit-rules.mjs --database-ca <file> --database-ca-sha256 <sha256>`) installs that CA and its
sha256 pin at `/usr/local/libexec/qorpera-agent-exit/database-own-ca.{crt,sha256}`, which
`qorpera-agent-exit-rules.service` hands to the reader with `LoadCredential`. The two go together: a missing CA, one
without the other, a pin the file does not match, or a file that is not one PEM CA certificate is refused before
anything is installed, and the reader refuses the same again (`packages/runtime/src/database-ca.ts`). The reader trusts
that CA alone, with `verify-full`.

The coordinator runs `rules-reader-login.py` on the Mac, from a checkout of what the nodes run, reaching the database
directly via `psql` and each node via `ssh` and its root helper:

```
python3 deploy/agent-exit/rules-reader-login.py [--check] --direct-host HOST --direct-port PORT \
  --direct-ca FILE --direct-ca-sha256 SHA256 --direct-admin ROLE
```

All five `--direct-*` flags are required (with or without `--check`). The script takes the CA only when its sha256 is
the pin, and `psql` connects with `sslmode=verify-full` against a copy of exactly those bytes (and GSSAPI encryption
off); no input turns the check off. `psql` finds the admin's password itself (`PGPASSWORD`, `PGPASSFILE` or `~/.pgpass`,
never a prompt) and gets no other libpq setting from the environment. The login is
`postgresql://qorpera_agent_exit:<password>@HOST:PORT/postgres?sslmode=verify-full`, and each node's reader must
already hold the pinned CA (`install-agent-exit.sh --database-ca … --database-ca-sha256 …`, above): the script checks
`database-own-ca.crt` and `database-own-ca.sha256` against the pin, and installing the CA is not this script's.

It checks the role as the migration makes it, and on each node the root helper, the exit's tool, the reader's unit and
pinned CA as this checkout's, the reader's program and the client map. Then:
1. a new password (256 random bits) and its login URL;
2. each node writes the URL into its file (`X database-url`, from stdin), and the script compares each file's size and
   sha256 with the URL's;
3. the role gets the login as a SCRAM-SHA-256 verifier made on the Mac, so the password never reaches the database or
   its logs. This is the one commit point: before it, the readers run on the old login;
4. each node enables and restarts its reader (`X rules-start`) and waits up to 30 seconds for a pass that read the
   database.

It prints the file names, sizes, the hash comparison and `ok`, and from a node only the exit's tool's own lines or
the root helper's failure class. The login travels from the script's memory through the ssh connection's stdin (a
request to the root helper, which keeps only an HMAC of it) and the helper's memfd as the tool's stdin (never an
argument) into the root-only file, and from there as systemd's credential copy to the reader. A failed step stops the
run and says what failed; run it again, which makes a new password. A run stopped between steps 3 and 4 leaves the
readers failing (`28P01`) once they connect again, with their last rules, until the next run. To change the login,
run it again.

### Adding E8b to a node that runs the exit

First migration 20260930230000 (E8a), on the database.
1. On each node, `install-agent-exit.sh` as in step 4 of "Switching a node on". Nothing changes for running machines;
   the reader stays off.
2. Once both nodes have it, on the Mac: `python3 deploy/agent-exit/rules-reader-login.py --check` with the five
   `--direct-*` flags shown above, then the same command without `--check`. It does both nodes in one go.
3. Check: the script ends with `ok`; on each node `systemctl is-active qorpera-agent-exit-rules.service` says `active`,
   `cat /run/qorpera-agent-exit-rules/status.json` shows `"ok":true` and a `readAt` under 10 seconds old, and `X verify`
   stays healthy. From a release that carries E8b-2 (each company's names, below), `verify` fails from step 1 on with
   "the names reconciler not running" until "Adding E8b-2 to a node that runs the exit", which comes right after this
   check. Running machines keep their DNS meanwhile, as long as nothing reloads the exit before then: its new rules
   would drop every machine's DNS until the names reconciler runs.
4. Undo: on each node `systemctl disable --now qorpera-agent-exit-rules.service` and
   `rm /etc/qorpera-agent-exit/database-url`, then the role's login off, as the database owner:
   `alter role qorpera_agent_exit with nologin password null`.

A new node takes step 1 with "Switching a node on" and step 2 once both nodes run the exit.

## Each company's names (E8b)

A company's block list (§10) is answered in the exit: a blocked name, and every name under it, is "no such name" for
that company's machines, whatever resolver they ask. `qorpera-agent-exit-names.service` (root) runs the names
reconciler, which every 2 seconds reads the rules reader's `rules.json` and status and the agent plug's verified
machines (the entries LXD backs), and:
- gives each company with rules and a machine a resolver of its own: `qorpera-agent-exit-resolver@<port>.service`,
  dnsmasq in `qexit` on 10.210.0.1, on a port of its own (10001–19999, the lowest free one; kept in
  `/var/lib/qorpera-agent-exit/names/ports.json`, so a company keeps its port across restarts). It has no DHCP and no
  hosts; its servers file `/run/qorpera-agent-exit/names/<port>.servers` (mode 0644, dnsmasq reads it again as
  `nobody`) has a `server=/name/` line per blocked name, which dnsmasq answers itself, "no such name", for the name
  and every name under it (`server=/*.name/` for `*.name`: only the names under it). Every other name goes to the
  same upstreams as the main dnsmasq's. A company whose rules are open with nothing blocked gets one too, blocking
  nothing; one without rules (`null`) keeps the main dnsmasq;
- on a new rules version rewrites the file and reloads the resolver (`systemctl reload`, SIGHUP: dnsmasq reads the
  servers file again and empties its cache), so a new block applies within seconds, also to a name it had cached;
- keeps the exit's map `dns_port` (address to port) and set `dns_allowed` (address and port) to the verified machines,
  in one transaction: the exit sends every machine's plain DNS (UDP and TCP port 53, to any address, the exit's own
  included) to its company's resolver, and a machine may ask the exit on that port only, so it never reaches another
  company's resolver. A machine whose resolver changes has its DNS connections ended at once, so none goes on to the
  old one, and so has every machine once in each exit table the reconciler has not seen yet (its first, or one the
  exit's reload made again): a connection keeps where it was first sent, maybe the main dnsmasq of an exit before
  E8b-2. A connection that could not be ended is tried again on each pass, a problem until it is;
- when it starts, reloads every resolver that runs: a reconciler before it may have rewritten a servers file and
  stopped before the reload;
- fails closed: a machine without an element (no `rules.json` yet, its company not in it yet, its company's rules not
  as the reader writes them, no port left) has its DNS dropped, counted in `refused_dns`. A company that just got rules
  keeps the main dnsmasq until its resolver answers (both UDP and TCP), for at most 10 seconds; then its machines have
  no DNS until it does. A resolver that runs but does not answer is restarted, at most every 10 seconds; one that
  stopped is started again on its port;
- stops a resolver no machine needs any more, removes its file and gives its port back (a port whose unit is still
  loaded is not given out again);
- writes `/run/qorpera-agent-exit/names.json` (`{schema, at, resolvers, mapped, problems}`, mode 0644) every pass.
  `verify` fails while it is older than 30 seconds or has a problem: no rules file or one that cannot be used, a
  company not in it for 30 seconds or with rules that cannot be used, the rules reader not running, silent for 30
  seconds or failing for 2 minutes (meanwhile the rules last read stay in force), a resolver not answering or that
  cannot be started, reloaded or stopped, systemd or the DNS map that cannot be read or set.

`X status` lists the map `dns_port` (each machine's address and its resolver's port; 53 is the main dnsmasq).

The agent plug clears a machine's elements when it unplugs it, also while the names reconciler is down. Without
systemd's view the reconciler starts and stops nothing and hands out no port; the machines of companies with a port
keep it.

The resolvers log every query to the same `dns.log` as the main dnsmasq, with their own pid; the logs' tender cuts it
for all of them, and the lookup tells their queries apart by the pid. A resolver runs only in `qexit`, as the dns
unit does, and asks upstream from `up0`'s address; nothing from 10.210.0.1 leaves by the uplink.

What it does not do: it answers names, so a machine of an "open" company that connects to an address straight, asks a
resolver of its own over HTTPS (DoH) or TLS (port 853), or uses an answer it cached before the block is not stopped by
it. Open connections stay open. An "only listed" company's machines are also held to the addresses of its list (E8c-1,
below).

### Adding E8b-2 to a node that runs the exit

Only on a node whose rules reader runs ("Adding E8b to a node that runs the exit", step 3: `"ok":true` and a fresh
`readAt`). Without it every machine on the node loses its DNS. As root, from a checkout of the release head with the
reader's package built (step 4 of "Switching a node on"), in one go (the installer's new `verify` fails until the names
reconciler runs):

```bash
bash deploy/agent-exit/install-agent-exit.sh /tmp/agent-exit-rules
systemctl enable --now qorpera-agent-exit-names.service
systemctl restart qorpera-agent-exit-log.service
systemctl reload qorpera-agent-exit.service
systemctl restart qorpera-agent-plug.service
```

The names reconciler starts the companies' resolvers first (the old rules have no map yet: it says so until the
reload). The reload loads the new rules with the map filled for every verified machine, so no machine loses its DNS
for longer than its resolver takes to start. The plug's restart gives it the new code (it clears a machine's DNS
elements on unplug). From a release with E8c-1 this brings it too: the reload fills `reach` as well, and its
refused-flow sets keep each refusal's mark (below). The logger restarts before the reload for that: the new one reads
the old sets and the new, the old one would misread the new.

Check, within 30 seconds: `X verify` prints `qorpera-agent-exit: healthy`; `cat /run/qorpera-agent-exit/names.json`
shows `"problems": []`, a resolver for each plugged company with rules and each verified machine in `mapped`;
`systemctl list-units 'qorpera-agent-exit-resolver@*'` lists those resolvers `active`; `X status` lists `dns_port`
with the same addresses and ports.

Undo: from a checkout of the previous release, `install-agent-exit.sh` with its reader package, then
`systemctl reload qorpera-agent-exit.service` (the old rules send every machine's DNS to the main dnsmasq again),
`systemctl disable --now qorpera-agent-exit-names.service`, `systemctl stop 'qorpera-agent-exit-resolver@*.service'`,
`rm -f /run/qorpera-agent-exit/names/*.mode /run/qorpera-agent-exit/names/*.owed` (E8c-1's, below: so adding it again
restarts the "only listed" resolvers) and `systemctl restart qorpera-agent-plug.service qorpera-agent-exit-log.service`.
What stays is harmless: the names tool and its two units (nothing starts them), `ports.json` and the servers files.

## Where a company's machines may go (E8c-1)

A company in "only listed" mode (§10) reaches its listed names only, over HTTPS (TCP 443) only. The exit goes by
address, with no new kernel modules. The names reconciler (above) runs that company's resolver so that:
- it answers only the listed names (and the names under a `*.name` entry) that are not blocked, from the main
  dnsmasq's upstreams. Every other name is "no such name" and is never asked upstream: its servers file starts with
  `server=/#/` and names the upstreams per listed name, and it has no upstreams of its own;
- it puts each IPv4 address it answers (a CNAME's target's too) in the exit's set `allow_<port>` (dnsmasq's
  `--nftset`; its unit keeps `CAP_NET_ADMIN` for it while it runs as `nobody`). `<port>.mode` says which mode it runs.

The exit's map `reach` (address to verdict, set in the same transaction as `dns_port`) sends each verified machine's new
flows on, after the refusals of our own networks and mail: to the chain `open` (the open bounds and the brake, as
before) for a company without rules or in "open" mode, or to its company's chain `only_<port>`. There TCP 443 to an
address in `allow_<port>` goes on to `open`; anything else is refused, counted in `refused_not_listed` and logged with
the rule `not_listed`. A machine without an element (its company not known yet, its rules not usable, no port or no
chain yet) is refused everything outside, counted in `refused_rules_unknown` and logged with `rules_unknown`: the exit
fails closed. An established connection goes on past `reach` (the exit judges only new ones), so the reconciler ends
every connection of a machine whose element went, and in a table it has not seen before those of every machine
without one (a failed end is a problem in `names.json`, and tried again each pass). The agent plug clears a machine's
element when it unplugs it. Both refusals mark the packet
(`0x80000003` rules not known, `0x80000004` not listed; the brake's marks stay below `0x80000000`), and
`refused_flows` and `refused_other` keep the mark with the flow: the logger reads the rule from it, so rules that
change before it reads the set (the address listed since, the machine's company known since) do not change the rule
it logs.

When the list changes:
- a wider list (a name listed, a block removed) rewrites the servers file and reloads the resolver, as in "open" mode;
- a narrower list, a switch of mode (either way) or a company's first "only listed" resolver restarts the resolver:
  about a second in which that company's machines get no answers. The reconciler writes the marker
  `/run/qorpera-agent-exit/names/<port>.owed` first, then stops the resolver, empties `allow_<port>` and starts it
  again. Unless the company is now in "open" mode, it then ends every connection of the company's machines once
  `reach` is right, so none made before goes on. Then it removes the marker; one a reconciler left half way is carried
  out by the next;
- a company back in "open" mode gets `open` in `reach`; its chain and set are removed in the same pass.

The exit's reload (or `up`) makes the table again with the sets empty and `reach` filled from the reconciler's last pass
(`qorpera-agent-exit-names.py elements`); the reconciler sees the new table and reloads the only-listed resolvers,
which empties their caches. Until a machine asks for a name again, its new connections to that name's address are
refused.

Limits:
- it goes by address: a listed name's address lets out any name on it (a shared CDN address, say), and an address stays
  in the set until the resolver restarts, also when its name now has another. Set elements have no timeout: dnsmasq
  2.92 does not renew one when it adds the address again, so a timeout would cut a name in use;
- the set holds at most 65,536 addresses. Past that dnsmasq cannot add one, and the new address is refused until the
  resolver restarts;
- UDP 443 (QUIC) is refused; browsers fall back to TCP.

E8c-2 (below) adds a check of the name a TLS hello asks for, while the kernel has its queue modules; without them
"only listed" is this address check alone.

### Adding E8c-1 to a node that runs the exit

Only on a node with E8b-2 whose rules reader runs (`"ok":true` and a fresh `readAt`): without the rules a machine has
no element in `reach` and reaches nothing outside. As root, from a checkout of the release head with the reader's
package built, in one go:

```bash
bash deploy/agent-exit/install-agent-exit.sh /tmp/agent-exit-rules
systemctl restart qorpera-agent-exit-names.service qorpera-agent-exit-log.service
systemctl reload qorpera-agent-exit.service
systemctl restart qorpera-agent-plug.service
```

Until the reload the names reconciler cannot set its maps (the old rules have no `reach`; it says so), and the
machines keep their DNS and the old rules. The reload loads the new rules with `reach` filled for every verified
machine, and refused-flow sets that keep each refusal's mark. The logger restarts before it: the new one reads the old
sets and the new (and the rule of each refusal from its mark), the old one would misread the new. The plug's restart
gives it the new code (it clears a machine's `reach` element on unplug). A company in "only listed" mode has its
resolver restarted once (about a second without names) and its machines' connections ended.

Check, within 30 seconds: `X verify` prints `qorpera-agent-exit: healthy`; `cat /run/qorpera-agent-exit/names.json`
shows `"problems": []`; `ip netns exec qexit nft list map inet qorpera_agent_exit reach` has an element for each
verified machine (`goto open`, or `goto only_<port>` for an "only listed" company).

Undo: from a checkout of the previous release, `install-agent-exit.sh` with its reader package, then
`systemctl reload qorpera-agent-exit.service` (the old rules let every machine out as before),
`systemctl restart qorpera-agent-exit-names.service`,
`rm -f /run/qorpera-agent-exit/names/*.mode /run/qorpera-agent-exit/names/*.owed` (so that adding E8c-1 again
restarts the "only listed" resolvers), `systemctl stop 'qorpera-agent-exit-resolver@*.service'` (the old reconciler
starts them again with its own options) and `systemctl restart qorpera-agent-plug.service qorpera-agent-exit-log.service`.

## The server name check (E8c-2)

An address can serve many names (a CDN). So the exit also reads the name a machine of an "only listed" company asks
the server for: the server name (SNI) in the TLS ClientHello it sends first. The connection goes on only when the
company's rules allow that name and block none over it, as its resolver answers names. This needs the kernel modules
`nft_queue` and `nfnetlink_queue`. The exit never loads them: the nodes have them only once Jonas says yes (ROLLOUT.md,
step 12). Without them "only listed" is E8c-1's check by address alone, and `verify` is healthy.

How it works:
- `only_<port>` marks each port 443 flow it lets on: `ct mark 1`, not judged yet.
- The base chain `sni` (`qorpera-agent-exit-sni.nft`; forward, after the filter chain) sends every packet of a flow
  marked 1, both ways, to queue 0. There the checker (`qorpera-agent-exit-sni.py`, root in `qexit`, the unit
  `qorpera-agent-exit-sni.service`) reads it. A packet from a machine's address (10.210.0.0/16; `agent_out` drops any
  other source from the bridge) is the machine's, one to a machine's address the server's, and any other is dropped.
  Packets without data from the machine go on at once. A SYN for a flow judged or reset already is a new connection's
  on the same ports, and starts a new flow.
- The machine's data is held until the flow's first bytes are a whole ClientHello: at most 16 KiB of it (and its record
  headers), for at most 5 seconds, in at most 64 packets. A hello sent in several packets is read whole. A packet that
  brings no new byte (its bytes held already) is dropped, not held, and TCP sends it again.
- Until it is judged, a flow may send at most 128 packets to the queue, both ways together (a whole 16 KiB hello takes
  about 30), its whole hello must come within 10 seconds of its SYN, and the server must acknowledge a hello let on
  within 5 seconds.
- One server name the rules allow lets the held packets on as they were. When the server acknowledges the hello, the
  flow is marked 2 and its packets are queued no more: only a flow's first packets reach the checker.
- Anything else is refused: no TLS, no server name or more than one, a name not listed or blocked, a hello too big,
  too slow or in too many packets, a flow of a machine that holds 512 packets already, bytes sent again that differ,
  urgent data, a flow past its 128 packets or its 10 seconds, a hello the server does not acknowledge in 5 seconds, a
  flow whose SYN the checker did not see (at the first packet of it the checker sees, either way; a reset from the
  machine goes on), a machine
  not verified, a company not in the rules file. The packet goes back to the chain with the mark `0x80000002`: the
  flow is marked 3 and queued no more, the machine's packets of it are reset (when the packet refused was the
  server's, at the machine's next one) and the server's dropped. The refusal is counted in `refused_name` and logged
  with the rule `name_not_listed`, as the machine's.
- A reset from the machine ends what its flow held, and the flow's later packets are dropped both ways.
- A company now open, or without rules, has its flows let on (in "open" mode unless the name is blocked).

No bypass, and it fails closed. With no checker on queue 0 the kernel drops what the chain queues: a new connection
waits (the machine sends its SYN again), a connection being judged is refused, and nothing passes unread. The unit
starts the checker again one second after any stop, with no limit (`Restart=always`, `StartLimitIntervalSec=0`). The new
checker judges new flows and refuses those whose SYN came before it, at their next packet either way. A flow already marked 2 is never
queued, so it goes on. When `up` makes the exit's namespace again, the checker leaves and its unit starts it in the
new one.

The checker writes `/run/qorpera-agent-exit/sni.json` (`{schema, at, queue, flows, held, kernel, refused, problems}`)
every 2 seconds, and reads the rules file again then. `held` is the packets its flows hold; `kernel` is the kernel's row
for queue 0 in `/proc/net/netfilter/nfnetlink_queue` (`queued`, and `queue_dropped` and `user_dropped`, the packets it
dropped as the queue or the checker's socket was full, since the checker bound the queue). `up` and the reload load the `sni` chain with the rules, and start the
unit, only while both modules are loaded; `check` ends with `server names checked`, or with `only listed by address
alone (no queue modules)`. With the modules, `verify` names:
- the `sni` chain not in the rules (the modules came after the rules: reload the exit);
- no checker on queue 0;
- the checker not running, or its status older than 30 seconds;
- the checker's own problems (`sni: …`): a rules file it cannot use, or the kernel's drops from the queue in 3 status
  writes in a row (2 seconds apart: the queue full again and again), for a minute after the last such write. Drops in
  one or two writes in a row (a burst) are counted in its status (`kernel`, `dropping`) and named in its journal only.

Limits:
- the node has one queue, of 8192 packets, for every company's flows being judged. When it is full, the kernel drops
  what the chain queues (it fails closed: new connections wait, hellos in progress may be refused). So that one machine
  cannot fill it, a machine's packets of flows being judged, both ways together, go to the queue at 1000 a second at
  most (250 at once): the ones over that are dropped before the queue, counted in `dropped_sni_rate`, and TCP sends
  them again. A flow is refused past 128 packets or 10 seconds without a whole hello,
  or 5 seconds after its pass without the server's acknowledgement; it holds at most 64 packets (a whole 16 KiB hello
  is 12 full segments), one machine's flows together at most 512, and a packet with no new byte is dropped, not held. A
  machine past its 512 has its next flow refused; other machines are judged as before. Some 30 machines that send
  their 250 at the same moment can still fill the queue: then the kernel drops, and TCP sends again. Only when they do
  it again and again (drops in 3 status writes in a row, as when they do it every 2 seconds) does `verify` report the
  exit unhealthy, for a minute after the last such write. A flow has its buffers (34 KiB) only while it holds a
  packet, so the queue's length bounds them; the checker forgets a flow not seen for 30 seconds, and its unit has
  `MemoryMax=2G` (past it the kernel ends the checker, which starts again: it fails closed);
- it reads the name the machine asks for, never the certificate or what follows, so domain fronting (a listed name
  carrying another site inside) is not caught. With encrypted ClientHello (ECH) the name read is the outer one; E6's
  browser policy keeps ECH off;
- a hello over 16 KiB, or not whole within 5 seconds, is refused (browsers send one of a few KiB at once);
- the held bytes are not acknowledged, so the machine's TCP sends a hello only as far as its first window goes: about
  14 KB (Linux's 10 segments) when it sends the hello at once, as TLS clients do. A machine that pauses between parts
  longer than its retransmission time (0.2 s at least) falls back to one segment in flight, and a hello longer than
  that segment is not whole in time;
- the connections made between step 11 and step 12 (marked 1, never judged) are refused at their next packet after
  step 12, and the machine reset. Older ones, made before step 11, go on.

### Adding E8c-2 to a node that runs the exit

Only on a node with E8c-1 (ROLLOUT.md, step 10). As root, from a checkout of the release head with the reader's
package built, in one go:

```bash
bash deploy/agent-exit/install-agent-exit.sh /tmp/agent-exit-rules
systemctl restart qorpera-agent-exit-names.service qorpera-agent-exit-log.service
systemctl reload qorpera-agent-exit.service
systemctl restart qorpera-agent-plug.service
```

This loads no kernel module. Without the queue modules the checker does not start, the reload loads no `sni` chain,
and "only listed" goes by address as before. The new `only_<port>` chains mark each port 443 flow 1 (the names
reconciler writes them). The logger reads `name_not_listed` from the mark. The plug gets the new code.

Check, within 30 seconds: `X verify` prints `qorpera-agent-exit: healthy`; `X check` ends with `only listed by address
alone (no queue modules)`; `systemctl is-active qorpera-agent-exit-sni.service` says `inactive`.

The check by name starts only with the modules, after Jonas's yes: ROLLOUT.md step 12.

Undo: from a checkout of the previous release, `install-agent-exit.sh` with its reader package, then
`systemctl reload qorpera-agent-exit.service` and
`systemctl restart qorpera-agent-exit-names.service qorpera-agent-plug.service qorpera-agent-exit-log.service`. The
checker's unit and files stay, unused.

## Our web edge (session computers, 20260930961000)

`*.qorpera.site` resolves to our own public address, 93.164.62.162, which `internal4` refuses. A member's session
computer (an app interface's "Try it on a desktop machine") opens the app's live site or track preview in the machine's
browser, so agent road machines may reach our web edge, and nothing else of ours:

- In the exit, `web_edge4` (93.164.62.162) on TCP 443 goes through the machine's company rules (`reach`: open, or
  "only listed" with `*.qorpera.site` listed), before `internal4` refuses the address on any other port. UDP 443
  (HTTP/3) stays refused; browsers fall back to TCP.
- On the node, the `web_edge` chain (nat prerouting) rewrites that flow, as it arrives on `qx-up` from the exit, to the
  edge's floating address on the office network, 192.168.1.250:443 (Caddy, `deploy/web-hosting`), so it never
  depends on the router looping our public address back. Only a flow so rewritten passes the forward and input
  checks to 192.168.1.250:443; on the node that holds the address it is delivered locally, on the other it is
  masqueraded to the node's own address like any office client. The exit's own uplink still reaches nothing on the
  office network, the edge's address included.
- `deploy/web-hosting/nftables-edge.nft` no longer marks SYNs from `qx-up` untracked (its SYN proxy is for the
  internet), so the rewrite can see them.

The floating address is written in `qorpera-agent-exit-host.nft`; if `keepalived-ha.conf` moves it, change both.

Every company's machines reach the edge from one of three addresses (the exit's uplink 10.209.255.2 on the node that
holds the floating address, else a node's office address), so the web router keeps their limits per site, not per
address: its general limit and the member pass and password limits already go by site and address; the WebSocket
limit (64 per address) goes by address and host for the addresses in `QORPERA_WEB_ROUTER_SHARED_SOURCES`, so one
company's machines cannot use up another's per site. Beside it each such address has one total of 512 WebSockets,
and that total is shared by all companies' machines that leave from it: one company's machines can use it up for
every other's. The router logs the parsed list at start (`qorpera-web-router: shared sources [...]`) and any entry it
could not read, and `qorpera-web-router: shared-source websocket limit <which> key=... source=...` to its journal each
time such a connection is refused, `<which>` being `per host`, `source total`, `per deployment` or `global`: watch for it
(`journalctl -u qorpera-web-router -g shared-source`). A per-machine identity at the router was not cheap: the exit
masquerades every machine to one address, a TLS connection carries no header the node could add, and a second node's
flow must be masqueraded again to reach the floating address.

### Adding the web edge to a node that runs the exit

On node 1 and node 2, as root, from a checkout of the release head with the reader's package built:

```bash
bash deploy/agent-exit/install-agent-exit.sh /tmp/agent-exit-rules
systemctl reload qorpera-agent-exit.service
bash -euo pipefail <<'EDGE'
edge=/etc/qorpera-web/nftables-edge.nft
saved="/root/nftables-edge.nft.before-$(date -u +%Y%m%dT%H%M%SZ)"
cp -p "$edge" "$saved"
endpoints() { nft -j list set inet qorpera_web_apps_egress company_data_endpoints | jq '[.nftables[] | .set? // empty | .elem // [] | length] | add // 0'; }
before=$(endpoints)
sed -i 's/iifname != { "lo", "tailscale0" } tcp dport { 80, 443 }/iifname != { "lo", "tailscale0", "qx-up" } tcp dport { 80, 443 }/' "$edge"
if [ "$(grep -c '"qx-up"' "$edge")" != 1 ]; then cp -p "$saved" "$edge"; echo "the edge file did not change as expected; restored" >&2; exit 1; fi
if ! nft -c -f "$edge"; then cp -p "$saved" "$edge"; echo "the patched edge file does not parse; restored" >&2; exit 1; fi
nft -f "$edge"
after=$(endpoints)
if [ "$after" != "$before" ] || { [ "$after" -eq 0 ] && [ -s /etc/qorpera-web/company-data-egress.conf ]; }; then
	echo "company_data_endpoints had $before elements and has $after: restore $saved and nft -f it" >&2; exit 1
fi
echo "edge rules patched; company_data_endpoints keeps $after elements"
EDGE
```

The installed edge file is patched in place, never replaced by the repository's: `install-web-hosting.sh` writes the
company data endpoints (`/etc/qorpera-web/company-data-egress.conf`) into its `company_data_endpoints` set, and the
repository's copy has none, so copying it over would cut every hosted app off from its company database. Re-running
`install-web-hosting.sh` from the release head fills the set again too.

Set `QORPERA_WEB_ROUTER_SHARED_SOURCES=10.209.255.2,192.168.1.27,192.168.1.42` in `/etc/qorpera-web/router.env` on both
nodes and restart `qorpera-web-router` once a router with it is installed.

Check: `X verify` prints `qorpera-agent-exit: healthy`; from a company machine on each node,
`curl -sS -o /dev/null -w '%{http_code}\n' https://<a site's slug>.qorpera.site/` answers (200, 401 or 404), not a
reset or a timeout. The web router must take `https://app.qorpera.com` as a member pass's Origin
(`QORPERA_WEB_ORIGINS`, its default); the machine host sends that one.

Undo: the previous release's `install-agent-exit.sh` and `systemctl reload qorpera-agent-exit.service`; copy the saved
edge file back from `/root` and `nft -f` it, then check `company_data_endpoints` as above.

## Test

`qorpera-agent-exit.test.mjs` checks the pins, the logger's parsers and pause decision, the logs' tender (a day sealed
and counted only once closed, a company carried from an earlier day, an address that changes company, parts by size, a
late part counted with the next day under its own day, a pass cut short after the counts file, a closed day that
cannot be counted, the DNS cut, a pass cut short while sealing, the report, the cap's order of deletion, the floor,
90 days), the shipper (a pass and its read-back, a file on the NAS with other content and its wait past a day, a NAS
folder that is no mount point or has no marker, a copy that reads back wrong, a shipped part's week on the node and its
turn under pressure, 90 days on the NAS), the lookup across two nodes (the company, machine and name behind a
connection, a refusal, and each kind of gap: lost events, a pause and the ways it ends, the DNS record not kept, a
pause begun before what was read, a deleted file, a node's days not shipped, a stretch with no alive line here and on
another node that stopped after it shipped, one across midnight at either edge of the days read, a paused logger's
other gap lines, which are no sign that it logged, a node whose logs begin later, a logger not running, paused or failing now, no NAS or one not mounted). The tests' NAS is a plain folder
(`--nas-any-folder`). Then the plug tool: allocation under the creators' umask, twelve plugs at once, quarantine, and the
reconciler against a stand-in for LXD (attribution only after a match, a forged claim, sleep, two misses before an unplug, a machine made again, an entry
removed by hand, plugs never created, unusable entries and links never followed, the bridge sets, the twins it finds).
Then the brake on a stand-in for the exit's rules: the levels (off until set, and any problem turns it off), the
braked map, the share chain and the counted sets as `nft -j` lists them, a company braked past either level, longer
while it goes on (its dropped connections counted once) and let go after, and a failed read or write and a restart
that keep the brake; and the counts and the report with the brake's lines. Then the rules reader's login script, with
stand-ins for `psql` and the root helpers: its login in the one form the tool takes, its verifier as RFC
7677's exchange proves it, the pinned direct TLS CA check and the role taken only as the migration makes
it, a run's order (checks, both files, the verifier, the readers), and a node not as this checkout or a file not as
sent stopping the run before the role changes, with nothing printed that holds the login. Then the names reconciler
against stand-ins for systemd, the exit's map and set and its sockets: a company with rules given a resolver, its
servers file and its machines once it answers; a resolver that does not answer (the main dnsmasq for 10 seconds, then
no DNS, restarted at most every 10 seconds); failing closed (no rules file, a company not known yet or with rules not
usable); the rules reader silent or failing; ports kept across restarts, the lowest free one, never one a unit still
holds; no view of systemd, a failed reload tried again and a changed map set right; and the elements `up` loads. And
the lookup on a `dns.log` where the main dnsmasq and a company's resolver give one query the same serial.
`packages/runtime/test/agent-exit-rules.test.ts` tests the reader itself (the companies of the client map, the rules
file and when it changes, a failing database or client map, rows refused, a restart), and
`scripts/package-agent-exit-rules.test.mjs` its package.
On Linux with Docker, `qorpera-agent-exit-proof.test.mjs` runs `test/proof.sh` in a privileged container with no
network of its own (`ubuntu:26.04` with the packages above, built once and cached). It is a file of its own so that
`node --test` runs it beside `qorpera-agent-exit.test.mjs`. The proof never leaves the container's namespaces and
never unloads a kernel module (the kernel loads nftables' own on demand).
The proof plays a node: an agent road machine plugged into `qagent0` by a creator (a member of the plug group, umask
077), the office network (router, NAS, node 1), a small internet (a site, a resolver, our public address) and node 1
on the tailnet. It checks:
- the rules reader's login (`database-url`): from stdin into a root-only file, its sha256 printed and never the login,
  and any other form refused with the file kept;
- DHCP, names, the DNS redirect and the query log;
- that a site sees the node's own address;
- that mail servers, the NAS, the router, both nodes, the uplink, Tailscale and our public address are refused at
  once, that the exit answers nothing else, and that its own uplink reaches neither the office network nor the node;
- the bridge rules: a source that is not the machine's own address (in the agent range or outside it) dropped and
  counted, DNS from a forged source ignored, and a card outside the client map without an address or internet;
- the per-client counts;
- a refusal of another protocol (253) next to a TCP one, which the logger survives;
- that the node routes nothing from the agents' bridge (the bridge's own MAC as next hop towards the NAS) and does
  not answer ARP there;
- the log's records (bytes each way, refused flows of any protocol, agent connections only);
- the bridge rules on their own (a static gateway neighbour takes ARP out of it): another address and another MAC
  seen nowhere in the exit, gratuitous ARP for another machine's address, an ARP sender MAC, a DHCPDECLINE naming
  another machine's MAC, another machine's MAC and the exit's taken by a machine (`bridge fdb`), an LLDP-addressed
  frame (nothing on the node, no MAC learnt), and a frame from the exit to a forgotten MAC (no other machine sees it);
- the agent plug with the reconciler running: lowest free addresses, twenty plugs at once, nothing for a plugged card
  until LXD backs it, then DHCP for it, problems for a wrong identity, a machine without an entry and a card off the
  bridge (and `health` saying so), a forged entry (unhealthy, a mismatch line, dropped and never attributed), a sleep
  that ends the machine's TCP, UDP and ICMP connections in the exit and their twins on the node, a removal
  (quarantine, no more DHCP, the address skipped), and plugs never created given up;
- the logs on the node: the day's counts per company from the live logs, the tender sealing the open files and cutting
  `dns.log` while dnsmasq and the logger write on into new ones, a line the logger cannot write (unhealthy at once,
  the lookup saying so, recovered by itself with a gap line), and the logger pausing past its cap (no lines, traffic
  and DNS on, `dns.log` emptied, `verify` failing, the lookup saying so) and going on with a gap line saying what it
  missed;
- the logs on the NAS (a tmpfs mounted in the container, with its marker): the shipper's copies, byte for byte, with their records, the
  logger's alive lines, and the lookup naming the company, machine and name behind a live connection;
- the brake, with levels in a settings file (5 new connections in 10 seconds, a share of 2, 5 minutes): a second
  company's machine past the level braked (a `braked` line, the machine in the map with its company's number), then
  of 10 new connections at once only 2 through and the rest dropped, each counted once however often resent, a
  dropped one let through on a later resend and counted in `resent`, the brake held longer, the agent machine's
  company never braked and `verify` healthy throughout; an unplug taking the machine's counts with it (destroying an
  element that is already gone is no error) and the machine out of the map at once with the logger down and for good
  after, its company still braked; a
  restart without levels ending the brake at once (an `unbraked` line with what it dropped); and a share as large as
  its level, or a level that looks like an option, leaving the brake off and `verify` failing;
- each company's names (E8b), with the names reconciler running against a stand-in for the rules reader and one for
  systemd's resolver units: a company with rules gets its own resolver, whose blocked names and the names under them
  (and only those under a `*.` name) are "no such name", asked of the exit or of any other address, while another
  company's machine gets the same name; a company that gets rules moves to its own resolver and its machines' DNS
  connections to the main dnsmasq end; a new block applies within seconds by a reload (the same dnsmasq), also to a
  name it had cached; a machine never reaches another company's resolver, only its own; "only listed" (E8c-1): a
  switch restarts the resolver and ends the machines' connections, unlisted names are "no such name" and never asked
  upstream, a listed name's address is reachable on TCP 443 only (another port, an unlisted address and ping refused,
  counted in `refused_not_listed` and logged as `not_listed`) while the other company's machine reaches it all, a
  wider list reloads the same resolver and keeps connections, a narrower one restarts it and ends them, and back to
  "open" removes the chain and set; a company whose rules are not usable, one not in the rules file yet, and no rules
  file at all leave machines without DNS (to the exit or elsewhere, counted in `refused_dns`) and without a way out
  (`rules_unknown`), a stopped resolver and its file gone and `verify` failing; a rules reader silent too long fails
  `verify` while its last rules stay; a resolver that dies is
  started again on its port; rules that block nothing; and an unplug taking the machine's elements out while the
  names reconciler is stopped, its company's resolver then stopped and its port given back. Every query is in
  `dns.log` under its dnsmasq's pid;
- the server name checker's judge (`test/sni-judge.py`, made-up packets, no queue): a listed name, one under a `*.`
  name and one in capitals go on, the flow unmarked once the server acknowledges the hello; a blocked or unlisted name
  (and a name an open company blocks), a machine not verified, a company not known or with unusable rules, other bytes
  sent again, a hello not whole in 5 seconds, urgent data, data before the flow's start, and any packet of a flow whose
  SYN it did not see (the machine's or the server's; the machine's reset goes on) are refused, and the refused flow's
  packets dropped both ways; a hello in two records and in pieces is held whole; a part sent again with no new byte is
  dropped, not held, and one past what a hello can take also gets the flow no buffers; a hello in more than 64 packets,
  and a flow of a machine holding 512, are refused while another machine goes on, and a pass, a refusal, a reset and the
  5 seconds let go of what a flow held; a flow past 128 packets (the machine's ACKs, or the server's packets after a
  pass), a pass the server does not acknowledge in 5 seconds (either side's next packet), a flow with no whole hello 10
  seconds after its SYN, and the 129th SYN of a flow are refused, and a SYN sent again starts the 10 seconds again; a
  packet with no machine on either side is dropped, and the checker's machine addresses are the exit's (`AGENTS`) and
  the `sni` chain's; the server's bytes are never judged as the machine's; a SYN on the ports of a flow judged (passed
  or refused) starts a new one; a machine's reset keeps its flow, whose later packets are dropped both ways until a new
  SYN; a flow idle 30 seconds is forgotten. With made-up kernel answers: the queue's config waits for the answer to it,
  not a verdict's, dropping a packet queued meanwhile; the status names the packets held and the kernel's row for the
  queue, and counts its drops: drops in 3 status writes in a row are a problem for a minute after the last, a burst (one
  or two) is not.
  And, as the container has no queue modules,
  that the exit loads no `sni` chain and no queue rule, `check` says "only listed by address alone", and "only
  listed" goes by address;
- an interrupted rebuild: the logger leaves the old namespace by itself, and `verify` fails until DNS follows;
- that `down` refuses with a machine plugged in, or only in the client map, and changes nothing; that with the
  exit's namespace gone the machine has no internet and no names; and that with nothing plugged in `down` removes
  everything while the name and log services run.

Where the kernel has br_netfilter loaded, the proof also checks that the node does not track the bridged leg; the
test machines do not load it, so it prints a SKIP line there. Not covered here: br_netfilter, LXD's own MAC and IPv6
filters and port isolation, LXD's API as the reconciler reads it, systemd's handling of the units, the live database,
a real NFS mount (the proofs' NAS is a tmpfs; the shipper reads each copy back), and running
beside the guest guard, LXD and Tailscale on a real node. E2b's proof, in a throwaway VM with its own LXD inside a
test machine, covers the first three; E8b's, in another, systemd's handling of the rules reader; E8b-2's, in another,
systemd's handling of the names reconciler and the resolver units, with real LXD machines of two companies, and the
server name check through the queue (the only place the proofs load the queue modules). The rollout script's last
step reads the live self-hosted database on each node.

`run-on-node.mjs changed` runs it on the node 2 test machine.

## E2b: the proof on real LXD

`test/prove-lxd-vm.sh` runs as root on a test machine, never on a node:

```
node scripts/run-on-node.mjs --machine node01 --sudo --no-install --no-status -- bash deploy/agent-exit/test/prove-lxd-vm.sh </dev/null
```

It changes nothing of the test machine's own network. It claims an LXD project, makes a throwaway VM with no
network card in it, pushes in LXD 6.9 rev 40424 (the nodes' revision), a container image and two packages (the VM is
offline), and runs `test/prove-lxd.sh` inside. That VM has its own kernel and LXD: it loads br_netfilter, builds the
exit and plugs real LXD containers in the creators' way. Afterwards the test machine's links (but Docker's), nft
tables, a few sysctls and the network modules a proof could load are compared with before; a difference fails the
run. (LXD loads `vhost_vsock` for any VM; it is not one of the watched modules.)

Result, 4 October, run 20261004T010449-27534-09ca610c on node 1's test machine (LXD 6.9 rev 40424 as on the nodes;
the VM's kernel 7.0.0-34, the nodes' 7.0.0-30), all passed:

| Check | Result |
| --- | --- |
| Plug | two containers plugged in the creators' way get their addresses by DHCP from the exit; the card carries only the MAC (LXD refuses `ipv4.address` on an unmanaged parent without its IPv4 filter) |
| Reach | the stand-in internet through the exit; our networks refused; the node holds no bridged leg (`notrack`) |
| LXD's own layers | each machine's port isolated; with the exit's rules opened for it, LXD's MAC filter alone stops SYNs sent from another MAC (counted leaving the machine; the exit, which counts the same SYNs from the machine's own MAC, counts none of them) and LXD's IPv6 filter alone stops IPv6 (counted leaving, never forwarded) |
| Spoofing | another address and another machine's address towards the internet (the exit forwards and counts nothing from them), another MAC, any IPv6, gratuitous ARP for another machine, a spoofed ARP sender MAC, a DHCPDECLINE from port 68 naming another machine's MAC (seen reaching the bridge, never dnsmasq), another machine's MAC or the exit's taken (`bridge fdb`): none gets through |
| Flooding | a frame from the exit to a MAC the bridge has forgotten reaches no other machine |
| Default deny | a new machine gets nothing until the reconciler has it in the rules; with the reconciler down and the pairs flushed nothing passes, and restarted it sets them right within a pass; an `up` reload keeps running machines' traffic by itself |
| Lifecycle | a sleeping machine loses its connections in both tables and wakes with its address; a deleted one goes into quarantine; a stray card makes the exit unhealthy until it is gone |

Floods from one machine, 20,000 each (each phase capped at 60 s), with `notrack` and without it:

| Flood | Time | Exit's table | Node's table | Over the machine's bound |
| --- | --- | --- | --- | --- |
| TCP open and close to a site | 13 s | +19,793 | +19,782 (+39,711 without `notrack`) | 0 |
| SYNs nobody answers | 13 s | +11,313 | +11,306 | 0 |
| SYNs the exit refuses | 0.6 s | 0 | 0 | 0 |
| UDP to 20,000 ports | 19 s | +16,392 | +16,388 (+36,386 without) | 3,616 refused |
| another protocol (253) | 0.3 s | +251 | +250 | 0 |
| spoofed sources | 0.1 s | 0 | −250 (earlier entries expiring meanwhile; none added) | 0 |
| IPv6 | 0.3 s | +2 (the exit's own lookups meanwhile; no IPv6 reaches it) | 0 | 0 |

What the numbers say:
- Refused, spoofed and IPv6 floods leave nothing in either table; the per-machine bound holds (UDP stopped at 16,384).
- `notrack` halves what a machine leaves in the node's table.
- The shared total's cost could not be told apart from load: 5,000 new connections took 9.7 s and then 11.9 s, 10.1 s
  and then 7.7 s, and 8.8 s and then 13.9 s in three runs, the second each time while another machine flooded and the
  exit held over 14,000 entries. At this scale it is below the noise.
- Closed connections are not bounded: one machine opening and closing about 1,300 connections a second leaves about
  20,000 entries in each table. At the kernel's default 120 s (TIME_WAIT), kept up towards many destinations, one
  machine could hold over 150,000 of the node's 262,144, and the same entries hold the exit's masqueraded source
  ports towards each destination, which every company on the node shares. So agent TCP connections are held 30 s
  once closed, in both tables (`ct timeout agent_tcp`, set for new agent connections only; the node's own traffic
  keeps the defaults): a quarter of that. Measured on 4 October (run 20261004T013618-56993-344f627b, the same
  throwaway VM): 5,000 connections left 4,995 TIME_WAIT entries in each table, and 35 seconds later none. The line
  guard's burst brake (E7) bounds the rate itself; phase 2 (E9) drops the node's leg altogether.

## E8b: the rules reader under systemd

`test/prove-rules-reader-vm.sh` runs as root on a test machine, never on a node (with the default install: it builds
the reader's package there):

```
node scripts/run-on-node.mjs --machine node01 --sudo --no-status -- bash deploy/agent-exit/test/prove-rules-reader-vm.sh </dev/null
```

It changes nothing of the test machine. It claims an LXD project, makes a throwaway VM with no network card, and pushes
in the reader's package built from the checkout, this folder, and the packages apt would install on the VM for the
nodes' Node (Ubuntu's `nodejs` 22.22.1+dfsg+~cs22.19.15-1ubuntu1 and its `libnode127`), dnsmasq and conntrack. Inside,
`test/prove-rules-reader.sh`:
- installs with `install-agent-exit.sh`: a package with one byte changed refused with nothing installed, then the
  package taken and nothing started or enabled;
- plugs two machines in as a creator does (umask 077), one of them for a company that is no UUID;
- starts the reader without its login: systemd refuses, and no status appears;
- places a login with `database-url` as the rollout script does (root-only, its sha256 printed), naming a stand-in
  server in the VM that answers Postgres's TLS request with a certificate of its own;
- runs `rules-start`: the reader runs as a dynamic user with both credentials, its state folder linked from
  `/var/lib/qorpera-agent-exit/rules` and empty (on disk 0700 under root's `/var/lib/private`; in the reader's own
  view its user's, and that user writes there), its runtime folder its own; it asks the stand-in for TLS, refuses the
  certificate before it sends anything, keeps no rules, says why in `status.json` (the client map read, the
  non-UUID company skipped) and in `rules-start`'s answer after 30 s, and does not restart;
- finds the login in no log, and the reader's journal with its one state line;
- undoes it as "Adding E8b to a node that runs the exit" says: the reader disabled and stopped, its credentials and
  runtime folder gone, and no start without a login.

Afterwards the test machine is compared with before, as for E2b. A read that succeeds needs the live database: the rollout
script's last step proves it on the nodes.

Result (9 October 2026, node 1's test machine, Ubuntu 26.04.1 with kernel 7.0.0-30; run
20261009T123312-96953-09e441db on 00a02c2de, 220 s): ALL PASSED. Inside an Ubuntu 26.04 VM with Node v22.22.1 from
`nodejs` 22.22.1+dfsg+~cs22.19.15-1ubuntu1, the reader ran as dynamic user 61859. Seen from outside its namespace,
its two credentials were 0440 and root's, and it read both. Its state folder was uid 65534 on disk and its own in its namespace. It refused
the stand-in's certificate (`DEPTH_ZERO_SELF_SIGNED_CERT`) after asking it for TLS. Its journal had its one state
line. The test machine's links, nft tables, sysctls and network modules were as before.

## E8b-2: each company's names on real LXD

`test/prove-names-vm.sh` runs as root on a test machine, never on a node (with the default install: it builds the
reader's package there):

```
node scripts/run-on-node.mjs --machine node01 --sudo --no-status -- bash deploy/agent-exit/test/prove-names-vm.sh </dev/null
```

With `-- env QORPERA_AGENT_EXIT_PROOF_PREVIOUS=<a previous release's deploy/agent-exit> bash …` it also proves the
step for nodes that already run the exit (if that previous release predates the pinned-CA package layout and expects
`supabase-prod-ca-2021.crt`, also pass `QORPERA_AGENT_EXIT_PROOF_PREVIOUS_PACKAGE=<package built from that release>`). It changes nothing of the test machine. As E2b's proof, it makes a throwaway
VM with no network card and sets up LXD inside, and as E8b's, it pushes in the reader's package and the packages for
the nodes' Node, dnsmasq and conntrack. Inside, `test/prove-names.sh` stands in for the internet (a web server and
two upstream name servers at 9.9.9.9 and 1.1.1.1 in a namespace of their own) and for the rules reader (a script that
writes the rules file from a list), and:
- installs with `install-agent-exit.sh` and switches the exit on as "Switching a node on" says: without a rules
  reader and a rules file, `verify` names exactly those two problems; with them, the exit is healthy;
- plugs two LXD machines of two companies in as a creator does; without rules both use the exit's own name server;
- gives company 1 rules: its resolver starts as `qorpera-agent-exit-resolver@10001.service` (not enabled, inside the
  exit's namespace, dnsmasq), its machine's names go through it, blocked names and names under a blocked wildcard
  are NXDOMAIN whether asked of 10.210.0.1 or of 9.9.9.9, and never reach the upstreams, while the other company's
  machine still gets them; each machine reaches only its own company's port;
- changes the rules: a reload, not a restart, and the change holds at once; gives company 2 rules while its machine
  keeps asking from one port, and the next answer already comes from its resolver (the old connection is flushed);
- runs the step for nodes that already run the exit on this node: the resolvers keep running;
- switches company 2 to "only listed" (E8c-1): its resolver restarts and its machine's connection made before ends;
  names off its list are NXDOMAIN and never reach the upstreams; the resolver unit's own dnsmasq puts each address it
  gives out in `allow_10002`, and the machine reaches TCP 443 on those only, never port 80 or another address, while
  company 1's machine reaches any; the exit's reload empties the set and the resolver is reloaded, and a listed name
  asked again reaches its address again; a narrower list restarts the resolver; back to open, `only_10002` and
  `allow_10002` go; rules that cannot be used leave the machine without a way out;
- the server name check (E8c-2): first without the queue modules (no checker, no `sni` chain, a ClientHello for a name
  not listed reaches a listed name's address, `verify` healthy); then it loads them, here only, and reloads the exit
  as ROLLOUT.md's step 12 says: a hello passes only with a listed name or one under it (also a 3 KB one in pieces), and
  the flow is marked 2; a blocked name under a listed one, an unlisted name, no name, plain HTTP, a hello over 16 KiB
  and one slower than 5 seconds are reset, marked 3, counted and logged as `name_not_listed`; the open company's
  machine is not checked. While one machine floods the queue (ACKs on 100 connections with no hello, as fast as it
  can, for 8 seconds), its packets past 1000 a second are dropped before the queue (`dropped_sni_rate`), the kernel
  drops none from the queue, the other machine's hellos are judged, and `verify` stays healthy. The queue full once:
  with the checker stopped (SIGSTOP), the machine floods 100 new connections for 10 seconds with 1400 bytes of data a
  packet, past what a hello can take; the kernel drops what does not fit in the queue, and the checker, continued, is
  the same process (a full socket does not end it), works the queue off, names the drops in its journal, judges the
  other machine's hellos as before, and `verify` stays healthy (drops in one status write). With the checker stopped,
  a judged flow goes on, a new one gets nowhere and `verify` says why; a killed checker comes back each time, and a
  flow it was judging is refused; back to open, nothing is queued;
- kills a resolver: systemd starts it again and the names hold;
- fails closed: unusable rules for a company and a missing rules file leave its machines (or all of them) with no
  answer, and `verify` says why;
- deletes the machines: the resolver of a company with no machine left stops and its port is given back, while the
  other company keeps its own in `ports.json`; the exit's stop stops the last resolver with it;
- with a previous release: installs it as its own "Switching a node on" says, then runs the step for nodes that run
  the exit and its undo, with a machine plugged in throughout. A release before E8b-2 takes ROLLOUT.md's step 9: the
  machine's flow opened before keeps its blocked names, `reach` sends it to `open`. A release with E8b-2 takes step
  10 with the machine's company "only listed": its resolver restarts into the list and the machine's connection made
  before ends; after the undo the previous release's resolver answers every name but the blocked ones again. A release
  with E8c-1 takes steps 11 and 12: step 11 keeps the resolver and loads no `sni` chain, the machine's connection from
  before goes on, and a hello for a name not listed still reaches a listed name's address; step 12 loads the modules
  and the check starts: a connection made after step 11 is reset at its next packet, the one from before step 11 goes
  on; the undo unloads the modules and the machine goes by address again.

Afterwards the test machine is compared with before, as for E2b. `test/prove-lxd.sh` (E2b) runs the names
reconciler too, with no rules.

Result (15 October 2026, node 1's test machine, Ubuntu 26.04.1 with kernel 7.0.0-30; run
20261014T222735-58135-6049135c, 465 s, with E8b-1's release as the previous one): ALL PASSED. The first run found
that a reload under systemd failed: dnsmasq runs as nobody, and signalling it takes CAP_KILL, which the units'
bounding set leaves out. The reload of the dns unit and of the resolvers now runs outside it (`ExecReload=+…`); the
proof reloads both. A resolver ran as dnsmasq in the exit's namespace, a rules change was a reload of the same
process, a killed resolver was back with one restart, and m2's open DNS flow was ended when its company got rules.
The test machine's links, nft tables, sysctls and network modules were as before.

Result with E8c-1 (15 October 2026, the same machine and kernel; dnsmasq 2.92): run 20261015T012958-81189-a3d1b220,
574 s, with E8b-2's release (#1080's head) as the previous one, so step 10: ALL PASSED. The unit's own dnsmasq, in
its sandbox and as nobody, filled `allow_10002`; the switch, the narrower list and step 10 each restarted the
resolver and ended the machine's connection made before; the exit's reload emptied the set and a listed name asked
again was reached again. Run 20261015T015036-6952-aa4e32b2, 552 s, with E8b-1's release as the previous one, so
step 9: ALL PASSED; `reach` sent the machine to `open`, and after the undo it went out as before. Both times the test
machine's links, nft tables, sysctls and network modules were as before.

## Notes for later steps

- E10 (each company's own log view) reads the NAS the way the lookup does: `<host>/<day>/`, the deletion records
  under `lost/`, each node's `status.json` for what is not there yet, and the same rule that a gap is unknown, never
  "no one".
- The per-machine connection bound counts per address; the bridge rules and LXD's MAC filter pin each machine to its
  address. A reload of the rules starts both counts again from zero, and recreates the 30 s timeout policy: the
  connections open at that moment close into the kernel's 120 s. The trade-off of 30 s: a site that closed first and
  still holds TIME_WAIT (60 s on Linux, up to 240 s elsewhere) may see the same public port again and delay or refuse
  that one connection, against a quarter of the entries and shared ports held. The node's table holds 262,144 entries
  (read on both nodes, 2 October); with `notrack` it holds only the masqueraded leg of each agent connection. Closed
  connections are not bounded but leave after 30 s (E2b's floods above; E7's brake bounds their rate). Proofs that
  change a kernel run in a throwaway VM inside a test machine, never bare on it: loading or unloading kernel modules
  there changes the whole test machine (`modprobe -r br_netfilter` also unloads `bridge`, which destroys every bridge
  on it).
- E2c: a creator calls `plug` right before each create, after the old instance (if any) is gone, and never reuses
  an address it stored (`plug` is the only source of a machine's address). Plugging while the old instance still
  exists, then deleting and making it again, can let the reconciler unplug the address in between. Its unit joins the
  group, may write `clients/` and `dhcp-hosts/`, and reads `plug.lock`, `quarantine/` and `seen/`. The node inventory
  pins a machine's devices when it first sees it, so the plug is never added to a machine that exists.
- The refused-flow log: a flow is logged when it is first refused and again each time it is added back after its hour
  runs out. Refusals the exit could not keep (a machine's share spent, or a set full) are counted in
  `refused_unlogged`, and the logger writes a gap line for them.
