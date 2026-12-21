# The folder service and the folder program (F3 step 1: the read path)

Status: draft. Built ahead of the storage core so it can be reviewed and tested; it merges only after F1's C1–C3
are live, and it goes live only with the coordinator's rollout below. Design and decisions:
[RUNTIME-COMPANY-FOLDER.md, "Decided on 28 September 2026"](RUNTIME-COMPANY-FOLDER.md#decided-on-28-september-2026).
Install reference: [deploy/folder-service/README.md](../folder-service/README.md).

Step 1 shows one folder-v2 company, read-only, on the execution host, outside any box. Nothing an agent runs can
see it yet; step 2 (the run box) is the first user.

## The parts

| Part | Source | Runs | Holds |
| --- | --- | --- | --- |
| Folder program, `mount` | `crates/qorpera-folder` (Rust, `fuser` 0.18) | inside a machine, root | the view's id and pass; listings and attributes in memory; the kernel's page cache |
| Folder program, `bridge` | the same binary | node host, `qorpera-folder-bridge` (+ LXD's socket group) | nothing |
| Folder service | `packages/object-gateway/src/folder-service` (Node) | node host, `qorpera-objects` (the gateway's account, by a drop-in) | the service credential; each view's tree, chunks and manifests in memory |

The bridge exists because Node has no `AF_VSOCK`. It listens on vsock port 5250 and takes the peer's CID from the
kernel (LXD assigns it; a machine cannot choose it). For each connection, before any pass is checked, it asks LXD on
its local socket which running machine has that CID now, so asking stays cheap: a CID confirmed in the last two
seconds is answered from memory, a known one is confirmed with one single-instance request (one at a time per CID),
and otherwise the node's instances are listed, one listing at a time for the whole bridge and at most one a second.
A machine may get another CID when it starts again, so nothing older than two seconds is trusted; within those two
seconds a stopped machine's CID may still be named, and the view's pass is still required. The bridge sends what it
found as the first frame on the service's Unix socket, then passes bytes through untouched.
LXD's socket group is root-equivalent; the bridge holds it and reads nothing a machine sends, while the service,
which parses machine input, holds the database credential and never talks to LXD. Only the bridge's account can open
the service's socket (systemd socket, 0660, group `qorpera-folder-bridge`).

Nothing is written anywhere. A restart of either side refetches. A node's crash loses nothing that was saved (step
1 saves nothing).

## Protocol v1

A frame is a u32 big-endian length (of the type byte plus payload), one type byte, the payload; at most 2 MiB of
payload. Control messages are JSON; a read reply is the bytes. Rust: `crates/qorpera-folder/src/{frame,proto}.rs`;
TypeScript: `packages/object-gateway/src/folder-service/protocol.ts`.

| Type | Direction | Payload |
| --- | --- | --- |
| `B` | bridge → service, first and only once | `{cid, lookup: "found" \| "none" \| "unavailable", machine?: {project, name, physicalId}}` |
| `H` | machine → service, first from the machine | `{protocol: 1, environmentId, viewId, pass, role: "io" or "feed"}` |
| `h` | service → machine | `{protocol, viewId, asOfSeq, readOnly: true}` |
| `L` / `l` | io | `{path, after?}` / `{entries: [{name, kind, size, mtimeMs, executable, version}], next}` (`next` null on the last page), 1,000 per page, names in UTF-8 byte order; a name over 255 bytes is never listed |
| `R` / `d` | io | `{path, version, offset, length ≤ 1 MiB}` / the bytes |
| `c` | feed, service → machine | `{seq, resync, paths}`; no paths is a heartbeat (every 15 s) |
| `a` | feed, machine → service | `{seq}` |
| `e` | service → machine | `{code, message}` |

**Protocol 2 (writes, F3 step 3: `RUNTIME-FOLDER-WRITES.md`).** A hello may say `protocol: 2`; the answer echoes it and
says `readOnly: false` when the view takes writes (a writable operator mount). That is the view's, on either role: the
folder program learns it from its feed's hello and mounts read-write; writes are taken on `io` connections only (a
feed takes acknowledgements alone). A machine on protocol 1 reads only. On a writing connection frames may carry up to 2 MiB, and these requests are answered with `k` (`{}`, or
`{version}` for a close and the executable bit), `o`, `d` or `p`:

| Type | Request | Answer |
| --- | --- | --- |
| `O` | open for writing `{path, base?, create, exclusive, truncate, draft?}`: `draft` (with `truncate`) keeps the file out of the view until its close | `o` `{handle, size, version}` |
| `K` | one part of a chunk: `[u32 header length][{handle, index, sha256, bytes, offset}][≤ 1 MiB]`, in order from offset 0 | `k` once stored (the last part) |
| `G` | `{handle, index, offset, length ≤ 1 MiB}`: part of a pending chunk back | `d` the bytes |
| `C` | close `{handle, size, discard?}`: the chunks must tile `size` on the 4 MiB grid; a file whose bytes are still its origin's is cut to `size` from the origin's chunks; `discard` gives the handle up instead | `k` `{version}`; `k` `{}` for a discard |
| `M` | mkdir `{path}` | `k` |
| `U`, `D` | unlink, rmdir `{path, base?}` | `k` |
| `N` | rename `{from, fromBase?, to, toBase?, noReplace}` | `k` |
| `X` | the executable bit `{path, base?, executable}` | `k` `{version}` |
| `P` | publish `{final?}`: `final` only from a shell command's view, its last boundary (step 4b) | `p` the report `{commitId, seq, paths: [{path, outcome, reason?, receipt?, kept?}], closed?, refused?}`; `closed` when a final closed the view; `refused` (`denied`, `stopped` or `invalid`) when the core refused the change set whole, with `commitId` and `seq` null |

A truncate of a file not open is an open, the chunk that ends it when the cut is inside a chunk, and a close. A cut on
the 4 MiB grid, or to nothing, sends no chunk: the close cuts the file's chunks, from its origin's when none of it was
sent. A file whose manifest is not on the 4 MiB grid is changed whole (open it with truncate), not chunk by chunk. A write handle belongs to the view, not to
the connection that opened it (the folder program pools its connections); a file still open when the view's last
connection ends is abandoned, and what it held at its last close stays pending. A protocol-3 core view's handles
outlive its connections instead: they are abandoned only when a program holding the mount's `daemon.lock` says the
program before it is gone (a restarted mount, or a publisher), or when the view ends (Step 4c-3).

A draft's file joins the view only when its close lands it there (step 5d): until then the view keeps what it had at
the path, so no boundary publishes the draft half written. It lands as the view's newest change at the path: over what
this view itself did there since the open (a save, a removal or a move, published or not), and against what another
machine did there since, which is a conflict when it is published, not overwritten. Where the view's move of the
path's file away is still pending at the close, the draft lands as a new file there, as a create would; if the boundary
then lets that move go, the new file meets the file the move left and is a conflict (both are kept). A removal or move
the boundary lets go before the close leaves the draft landing against the file it would have taken away, as one opened
over that file. The draft takes the executable bit of what it lands over (none as a new file). Over the view's own unsaved file,
the draft holds that file unpublished, as an open handle does, and its close is the file's next save. A discard gives a
handle up as the end of its connection does; a draft's leaves nothing, and the quiet period then publishes a file it held.
A close that cannot land the draft (a folder is at its path now, say) gives it up the same way.
The mount writes a cache it moves into the folder as drafts, so a move it gives up leaves no file behind.

A save's base is the version the machine's version map holds: the newest it read of the path, or the version its own
save made (the `version` of `C` or `X`). Once that save is published, the service reads such a base as the version
the save's change set gave the path, so the machine's next save is based on its own published save and not on a
pending id the core never knew; a read naming it reads that version too, so a file held open since the save goes on
reading the same bytes. The same goes for a file this view moved: until the move is published its new path shows the
version it had before, which the machine may read and take as its base; once published, the service reads that
version as the one the move gave the file (the change set's `move_in` names both). A base naming any other version is
passed on as it is.

Error codes and what a program on the machine sees: `NOT_FOUND` ENOENT, `NOT_A_FOLDER` ENOTDIR, `NOT_A_FILE` EISDIR,
`STALE` ESTALE, `DENIED` EACCES, `BAD_REQUEST` EINVAL, `UNAVAILABLE` EIO; for writes `EXISTS` EEXIST, `NOT_EMPTY`
ENOTEMPTY, `NOT_PERMITTED` EPERM, `TOO_LARGE` EFBIG, `READ_ONLY` EROFS, `NOT_HERE` EXDEV and `BUSY` EBUSY.
`VIEW_CLOSED` and `VIEW_REFUSED` unmount the folder; the program exits 3 and its unit does not restart it.

**The `notices` role (protocol 4, F3 4f-2b-2: `RUNTIME-FOLDER-COMPANY-MACHINES.md`, "How 4f-2 carries the report").**
The office's folder helper, not the folder program, says `role: "notices"` in a protocol-4 hello with a view's id and
pass (no `previous`, no `abandon`), through the program's `relay`, so the service checks it as it would the machine
that holds the mount. `h` answers `{protocol, viewId}`. The connection then only asks `Q` `{after, nonce}` and is
answered `q` `{nonce, notices, last, more}`: what came of each change set the view's boundaries no machine asked for
asked (a quiet period's, the last connection's leaving, one a change needed first, or one with no answer asked again
before a change, whose notice comes before the boundary's own), each `{n, at, commitId, seq}` for a change set
committed or `{n, at, refused, paths, pathCount}` for one refused whole (at most 20 of its own paths, sorted). A view
keeps its last 32, and they go with it when the service lets it go. A `nonce` other
than the view's starts from its first; `last` is the next ask's `after`; `more` says the answer was cut at about
1 MiB. Such a connection never opens or holds a view: one the service does not hold, or whose pass the core has not
checked yet, answers `{nonce: null, notices: [], last: 0, more: false}`, and a pass, company folder or machine that
does not match is `VIEW_REFUSED`. Any other frame is `BAD_REQUEST`, and any error ends the connection. A service
before this role answers the hello `BAD_REQUEST` ("Bad role"), which the helper reads as no notices.

**The `data` role (protocol 5, company databases slice 8a and coding sessions: `RUNTIME-COMPANY-DATABASES.md` §9a).** A
company machine's or coding session's `data` command says `role: "data"` in a protocol-5 hello with the view id and
pass (no `previous`, no `abandon`). The service takes it only for a `test_machine` or `coding_session` view it holds
open now (a machine's folder program holds it, or did a moment ago), whose pass the core has checked, from the machine
the view is served to: anything else is `VIEW_REFUSED`, as for any hello. `h` answers `{protocol, viewId}`. The connection then only asks `T` `{verb, body}` (`describe`, `apply`,
`query` or `change`, and the body the data gateway takes for it, without a pass; a frame of up to 1 MiB) and is
answered `t` `{status, value}`: the gateway's status and JSON, or the service's own refusal in the same form
(`value.error` says why). For each call the service asks the core for a data pass as the view
(`qorpera_machine_data_pass`), sends the body with the pass to the gateway's run door, and, before the answer leaves,
records as reads served under the view the files the answer can show, as the core read them for the pass: each
database's `database.toml`, and the question's, the change's or the steps' files (for a describe, the questions' and
changes' files). They are released as every read served to the machine is. The service's own statuses: 400 no
database named, 403 the view may not ask now, 404 no such database, 413 a call or an answer past 1 MiB or a pass past
its bounds, 423 the company is stopped, 429 the machine's limits (4 calls at once, 120 a minute), 503 the databases
cannot be reached now, and 504 for an apply or a change that ended without an answer, whose outcome no one knows. A
call takes 30 s at most (an apply 120 s) and ends with its connection. Such a connection never opens or holds a
view; past the view's lease it is `UNAVAILABLE`; any other frame is `BAD_REQUEST`, and any error ends the connection.
A node whose configuration names no run door answers the hello `UNAVAILABLE`. The `io` and `feed` roles are at
protocol 5 what they are at 4.

`version` is the core's version id of the path (a uuid), opaque to the machine. A read names the version the machine
was shown, and the service serves exactly that version: the current one, or one of the last 16 replaced on the
feed, so a file opened before a change reads its own version to the end. Replaced versions go at the next full
listing if their path has left the view, and all at once on an access change; a read of one then is `STALE`.

On the machine, an inode is one version of a file. A newer version gets a new inode; the old one is detached (no
longer reachable by name, its attributes frozen) and stays readable by whoever opened it. So the kernel never mixes
pages of two versions in one file.

Memory per connection is bounded in the service: frames from a machine are at most 4 KiB until the hello is accepted
and 64 KiB after (2 MiB on a writing connection: a chunk part is up to 1 MiB, streamed on to the gateway, never
gathered; 1 MiB on a `data` connection, at most 4 of whose calls run at once for a machine), one request is handled
at a time with the socket paused, the next waits until the machine has
read the last answer, and a feed connection whose machine leaves 4 MiB unread is ended (the machine reconnects and
drops its caches).

## Who may connect

Step 1 has no view rows: the core's view kinds need a leased run, an office screen or a coding session (C1b-3a).
Its mounts are named in the node's configuration instead (`mounts` in `config.json`): an id, the company's folder-v2
environment, the actor (`{kind: "member", userId}` or `{kind: "platform"}`), the machine (LXD project, name and
`volatile.uuid`) and the sha256 of the pass. A hello opens the view only if:

- the pass hashes to the configured value (compared in constant time);
- the environment matches;
- the bridge found the configured machine behind the connection: LXD says it is Running, has the peer's CID as its
  `volatile.vsock_id`, and has the configured `volatile.uuid` (a rebuilt or recreated instance has another).

Every refusal is the same `VIEW_REFUSED`. When LXD could not be asked or answered badly, the answer is `UNAVAILABLE`
instead, so the machine tries again rather than taking it as its view's end. A request connection refused after the
view was accepted ends the mount (it never stays mounted and failing). The pass is made inside the machine and never
leaves it; the node keeps only its hash.

On the execution host the mount is root's alone: no `allow_other`, under `/srv/qorpera-folder` (0700 root). The slot
units cannot open vsock at all (`RestrictAddressFamilies` without `AF_VSOCK`).

## Reading

On a view's first connection the service lists the actor's whole tree: `qorpera_folder_list` with `p_recursive`,
1,000 entries a page, keeping the first page's `asOfSeq`. It then follows `qorpera_folder_feed` from there, so
pages listed later are caught up harmlessly. Listings are served from that tree. A folder that holds readable paths
but that the actor may not list itself is shown anyway, so the paths are reachable.

Bytes come from the storage server's share (`<storageRoot>/<profileId>/<sha256>`, where `storageRoot`,
`/srv/qorpera/objects`, is the object gateway's store bound read-only into the service's own mount namespace), never
through the gateway's byte routes. The service reads them as the gateway's account, `qorpera-objects`, the same uid
on both nodes, in a process namespace of its own so it cannot reach the gateway's processes, and sees nothing of
`/srv/qorpera` but the store (README: "Reading the objects"). The service reads the manifest the core named, checks
its hash and that it matches the entry (v2; v1 for fixtures), then reads each chunk it needs, opened with
`O_NOFOLLOW`, checked for size and hash before it is used or kept. Chunks and manifests are kept in a
least-recently-used memory cache (1 GiB by default, at most 2 GiB within the unit's 3 GiB). Sixteen reads run at
once; each has a 30 s deadline counted from the request, waiting included. Committed objects are never collected
(C1d-2a roots every path version), so a reader holds no lease.

The company's storage profile is not in list, read or feed answers. The service learns it once per company and
process through `qorpera_folder_authorize_object_download` on the first file read (P2 below proposes a direct way).
That check refuses a company being deleted, but only at that first read: a company that enters deletion later is
still served until P1 lands.

The core client speaks HTTPS through `node:https`, never `fetch`: under the unit's `node --jitless` (kept for
`MemoryDenyWriteExecute`) `fetch` has no WebAssembly and fails. The service is bundled as CommonJS for the same
reason (the ESM facade of `node:http` loads its WebSocket export).

The folder program fetches a folder's listing when the kernel first asks for one of its names, keeps it, and
answers from it until the feed says the folder changed. Inode numbers are never reused while it runs. The kernel
keeps names and attributes for an hour and file pages across opens, and is told to drop exactly what changed. There
is no kernel listing cache (`FOPEN_CACHE_DIR`): the kernel keeps it while the folder's time is unchanged, and
adding a file does not change it.

A lookup answered from the program's memory just before a change can land in the kernel after the change's drop:
the kernel does not find a name it is still making, so without more it would keep the old name, or the old
version's inode, for the hour (found on node 2's kernel 7.0: 1 or 2 of the stress test's 300 races each run). So the
program remembers each name it answered with a cacheable entry, and the tree's change count it read it at, for 16
s. A change that names one answered before it drops that name again at 1, 2, 4 … ms after the change, 15 times. A
drop of a name the kernel no longer holds does nothing; one it holds again costs one more lookup (from memory), and a
folder's drop unhashes it, so a process working inside it reads `getcwd` as gone until it looks the folder up again:
harmless for step 1's read-only mounts, to be revisited (an expire-only drop) before commands run inside the folder
on machines. At most 65,536 answers are remembered: past that, those older than the window go first, then the older
half. A resync (a feed lost and back, or more than 5,000 changed paths) chases every name answered in the last 16 s,
which costs the chase thread up to a few seconds of CPU at that bound. fuser 0.18 cannot send the kernel's own fix
for this (`FUSE_NOTIFY_INC_EPOCH`, kernel 6.16), which would also drop every other name at each change.

## Staying current

- The service reads `qorpera_folder_clocks` (service_role select, C1f) every 500 ms while any live view has a
  connected machine. When a clock moved, each view reads the feed from its position and pushes the changed paths.
  Once no live view has a connection (or on quiet ticks when an explicit `maxPollMs` opts into connected backoff),
  polling backs off adaptively (1 s → 2 s → 5 s) and resets immediately to 500 ms when a machine connects or activity
  arrives; a machine reconnecting to an idle kept view therefore resumes 500 ms polling on `hello`, after the kept
  tree (up to ~5 s behind while disconnected) has been attached.
- An access change on the feed (`{seq, kind: "authority"}`), or a position the core no longer serves, lists the
  view again; the difference is pushed. Until that listing is done the old tree serves: a path an access change
  took away goes when the new tree replaces it, a few seconds for tens of thousands of paths (P3 would narrow it to
  the changed resource). More than 5,000 changed paths, or a message too large for one frame, are sent as a resync.
- Grant expiry, member removal and agent archive are on no feed. Every 10 minutes each view checks
  `qorpera_folder_view_fingerprint` (catching up the feed first if `seq` advanced) and compares `seq`, `authoritySeq`,
  explicit `entryCount`, and the 128-bit XOR `entriesDigest` against its local `ViewTree` (the due check runs when the
  work starts, so a long check is not repeated). When everything matches, the full listing is skipped; on any mismatch
  the view runs a full listing, and a denial (42501) closes the view on every connection.
- The folder program treats 45 s without a frame as a dead link. While its feed is down it caches nothing and gives
  the kernel nothing to keep, so it never shows an older version than the node's. When the feed is back it drops
  everything once and carries on.

## Tests

`node scripts/run-on-node.mjs changed` runs the step `folder-program` on the node 2 test machine (it has no Rust):

- in `rust:1.95.0-slim-bookworm` (pinned by digest): the unit tests (frames, paths, the inode tree, the link, the
  bridge's LXD lookup against a stand-in LXD), and two FUSE tests that mount for real against a stand-in node
  (listing, reads, read-only refusals, the page cache, a file read on at its old version while a new reader sees
  only the new one, a change shown at once, a new file, a removal, a feed that breaks and comes back, a view closed,
  a view refused), and a third that races 300 lookups against removals and new versions and requires every one to
  show the change within a second;
- beside them, the release build in the same image and its check against the build record, then the built program
  in `node:24.21.0-bookworm` (not slim: it has git and python3) against this package's folder service with a
  stand-in core and share (`packages/object-gateway/test/folder-mount-e2e.test.ts`): a 3 MiB file across chunks, a
  member's edit shown in under a second, a folder taken away disappearing, SIGTERM unmounting, and links made, read
  and cloned by git, Python and Node.

`scripts/folder-program-step.mjs` runs the step. Compiled crates stay between runs in a volume of the runner user's
own, emptied when the image, `Cargo.toml` or `Cargo.lock` changes; the folder program itself is built again every
run.

The service's own tests (`packages/object-gateway/test/folder-service.test.ts`) cover the protocol checks, the tree,
the share reader (tampered chunks, links, mismatched manifests) and the service over its socket (refusals by pass,
machine and LXD, oversized frames before the hello, a second bridge frame, paging, replaced versions, access
changes, closing, a machine that does not read its answers, changes too large for one frame).

`scripts/test-folder-service-core-shapes.mjs` (in the hosted-db step) runs the real folder-core functions on the feed
test's history (636) and parses their answers with the service's parsers: listings (platform, member, paged), the
feed (from nothing and mid-change-set with a cursor) and a resync. The tree built from the feed alone, and the
listing caught up by the feed, both equal a fresh listing.

`scripts/package-folder-service.test.mjs` runs the packaged service and the core client's transport under `node
--jitless`.

Containers stand in for neither LXD nor vsock: the first live run on node 2 is the proof of those (step 0 measured
the link, 27 µs round trips).

## What step 1 needs from the core, and proposals

Uses, all live: `qorpera_folder_list` and `_feed` (C1a, C1f), `qorpera_folder_clocks` (C1f),
`qorpera_folder_authorize_object_download` (C1d-1a). Waits on: C1c's activation checks before a folder-v2 company
holds production data; C2–C4 for a member's edit of the proof company in the web app.

Proposed shapes (not built here; the core is F1's):

- **P1. A company being deleted is still listed for members and the platform.** `qorpera_folder_read_actor` refuses a
  deleting company only for runs. One guard at its top (55000 when a `qorpera_company_deletions` row exists for the
  environment's profile) closes it for list, read and feed. The download check already refuses everyone.
- **P2. `qorpera_folder_companies(p_environment_ids uuid[])`**: `{environmentId, profileId, lastSeq, paused,
  deleting}` per company, service_role only. One call per poll instead of the clock table plus a download check for
  the profile.
- **P3. Detail on authority events**: `{resourceId|grantId, revision}` per change (and the prefix for the platform),
  so a view drops only what a narrowing covers instead of listing everything again.
- **P4. Grant expiry**: the earliest expiry behind a listing, so the service lists again exactly then, not every 10
  minutes.
- **P5. Seeding a proof company**: the gateway's folder route accepts only run actors; the operator needs a platform
  route for a proof company's files.

For step 2 (the run box), recorded now so they are planned:

- **P6.** `qorpera_folder_view_open` for a `run_box` supersedes the run's open run box, so a folder-service restart
  can open it again (today the unique index refuses with 23505 and the old pass lived only in memory).
- **P7.** A run box view records its node (`node_id`), and `qorpera_runtime_node_drain_status` counts open views per
  node. For S3's drain read, the columns are `qorpera_folder_views.node_id` (text), `machine_id` (uuid),
  `unsaved_since` (timestamptz), with `state = 'open'` and `lease_until > now()` (20260928259230). Step 1 opens no
  view rows, so it gives the drain nothing to count; an in-place folder service update needs no drain.
- **P8.** The runtime releases a command's reads with the run actor (only run releases can be cited by a context
  view); a release over 10,000 reads is split, and a context output may need to cite several. On a company machine,
  step 4 replaces this: a command's reads are the folder program's, released with its view actor, and its output
  cites no read ([RUNTIME-FOLDER-COMPANY-MACHINES.md](RUNTIME-FOLDER-COMPANY-MACHINES.md), "Reads").

## Rollout (coordinator)

Changes: two new units and a socket on each node host; in the execution host, the folder program and its mount unit,
carried by the shared-execution package (step 2a), and `/srv/qorpera-folder` and `/etc/qorpera-folder` hidden from
both slot units. No runtime bundle, image, provider, SQL or LXD configuration change; the node inventory is
unaffected (no instance or device change). Safe for the running bundle. The coordinator's cut builds the folder
program in the pinned Rust image and passes it to the shared-execution packager (`--folder-program`).

1. Read-only prechecks, both nodes:
   - `ss -l --vsock` shows nothing on port 5250; `lsmod | grep vhost_vsock`.
   - As root, `findmnt --target <the store>` (the gateway's store as the host sees it, README) names
     `/srv/qorpera/canonical` from the storage server.
   - The coordinator's account change is done (README: "Reading the objects": the account, the gateway moved to it,
     its files chowned): as root, `stat -c '%U %a' <the store>/<a profile>/<an object>` shows `qorpera-objects 600`.
   - In the execution host: `ls -l /dev/fuse; grep fuse /proc/filesystems`.
   - `lxc config get qorpera-exec-node02 volatile.uuid --project qn25b2`.
2. Build and package on the node 2 test machine from the release commit (README); the build's record must equal the
   commit's `deploy/folder-service/folder-program-linux-x64.json`.
3. Node 2 host: install; write `config.json`, the key and the drop-in `read-objects.conf` (README: "Reading the
   objects"; without it the service runs as `qorpera-folder` and every read fails as unavailable); run the README's
   checks; enable the socket and the bridge. Node 1 host: the same, with an empty `mounts` list (node parity compares
   every `qorpera-*` unit).
4. Execution host on node 2: a full `rebuild-exec-host.sh` with the shared-execution package, as at any cut (drain the
   host, the current image, the orchestrator restarted as the script says); it installs the folder program and
   refuses an unpinned one before stopping anything. Then the view file and `systemctl start
   qorpera-folder-mount@proof`. Prove once, with the mount live and again with it hung (`kill -STOP` on the mount's
   process, so the kernel waits on it rather than failing fast), that a slot pair still starts:
   `InaccessiblePaths=/srv/qorpera-folder` over a FUSE submount must neither fail nor hang the start. Then `kill -CONT`.
5. Acceptance (the design's step 1 proof), as root in the execution host:
   - `find /srv/qorpera-folder/proof | wc -l` equals the proof company's path count, and
     `rg -l <word> /srv/qorpera-folder/proof` finds what the web app's search finds;
   - a member's edit in the web app shows in `cat` within about a second (waits on C2–C4);
   - a folder taken away from the mount's actor disappears within about a second;
   - a slot account gets `Permission denied` on `/srv/qorpera-folder`;
   - node 2 stays `ready`; the folder service's journal shows no integrity error.
6. Rollback: stop the mount unit (it unmounts), then disable the bridge, the socket and the service. Nothing else is
   kept.

## Step 2a: run box views and the package (draft, on top of step 1)

- **The shared-execution package carries the folder program** (pinned by `EXPECTED_FOLDER_PROGRAM_SHA256`, recorded in
  `deploy/folder-service/folder-program-linux-x64.json`) and `qorpera-folder-mount@.service`; both slot units hide
  `/srv/qorpera-folder` and `/etc/qorpera-folder`. A change to `crates/qorpera-folder` needs a new record (the
  scripts test fails until it is committed) built with `scripts/build-folder-program.mjs`, and the `folder-program`
  test step checks a fresh build gives the recorded bytes.
- **The folder service takes the core's run box views.** A hello whose view id is a uuid is a core view: its pass must
  have the core's shape (43 base64url characters), the calling machine must be one of this node's `runBoxHosts` (the
  execution host; from step 4a only for a view the core says is a run box, below), and the core checks the pass
  when the view is first listed and at every renewal (a wrong first pass closes it). The service renews the lease at
  once on the first listing, then every 40 s while a machine is connected (`qorpera_folder_view_renew`), and serves
  the view only until the lease the core confirmed: past it, during a database outage, every call is `UNAVAILABLE`
  until a renewal succeeds. A closed answer, or a refusal, closes the view on every connection and forgets its pass.
  Further connections must present the same pass and company folder; while a first hello is still being checked,
  another is asked to try again, and an unchecked view is replaced, so a wrong pass or company folder never locks out
  the right one. A core view no machine holds is dropped at once with its pass (its lease is not renewed while idle);
  a machine that comes back lists it again and renews at once. The run's end closes its run box in the core (and the
  next renewal tells the machines, within 40 s). What a machine already cached stays readable on it until the feed or
  the close says otherwise.
- `scripts/test-folder-service-core-shapes.mjs` also opens a run box view for a leased run on the views test's company
  (639) and checks its listing, feed replay, renewal, close, and that a closed view is refused.

## Server-side search (replaces step 2b's run box)

The founder's "Light threads" decision (2 October 2026): a chat turn has no shell. In a turn an agent lists, reads
and searches the company folder through server-side tools that act with the run's own view; commands run on machines
(the company machine, a coding machine, an agent machine; steps 4 to 6). Search runs here, on the node's folder
service, so the execution host stays small:

- **The run's view.** The native host opens it itself with the run actor (`qorpera_folder_run_view_open`, through
  G2's entry point, migration 20260929999970) and presents it like any core view, from the execution host, one of
  this node's `runBoxHosts`. It keeps the connection for the run, so the view's tree is listed once and kept current
  from the feed; the run's end closes the view.
- **Receipts.** For an agent's view the node's entries carry the core's read receipt `{resourceId, resourceRevision,
  grantId, grantRevision}`: from the core's listing, or, for a path the feed brought, the path's earlier receipt or
  the nearest folder's above it that has one. A new receipt (after an access change) counts as a change. A stale or
  missing receipt costs the core a per-path check at release, never a wrong record. Members and operator mounts get
  none.
- **`S` / `s` frames.** `{query, path, glob, namesOnly, caseSensitive, after}` answers `{hits: [{path, kind, line,
  text, version, offset}], searched, binary, unreadable, reads: [{path, kind, version, authority?}], next}`. Only a
  run's own view (a core view) searches; an operator mount's machine gets `BAD_REQUEST`.
  - **Search version 2 (keyholes S4, 12 Nov 2026).** The hello's answer to a run's own view says `search: {version: 2,
    regex}` (`regex: true` whenever the native Rust search worker is present, or when the JS fallback runs with V8's
    linear-time engine). A request with `version: 2` takes `{version,
    query, regex, path, glob, namesOnly, filesOnly, caseSensitive, context, after}`: `query` null (with `namesOnly`) is a
    find of the names the glob keeps; `filesOnly` answers each file with a match once, with how many of its lines match
    (`files: [{path, version, count, partial?}]`; a page that began inside a file gives it an entry at its end, count 0
    when nothing more matched, so the run can close a count it carried); `context` (0 to 5, text searches only) gives
    each hit `before` and
    `after`, the lines around it, and `from`, the byte the first line before starts at. Its answer also says `files`
    and `longLines`. A request without `version` is version 1, answered as before, so a runtime from before keeps
    working against this service; a runtime asks for version 2 only of a service whose hello said it.
  - **What it finds.** Literal text (version 2: or a regular expression) in the lines of text files (a NUL in a file's
    first 8 KiB makes it binary: passed over and counted), or with `namesOnly` in the names of files and folders. A hit
    names its version and the byte its line starts at (0 for a name; with context, `from`), so a run that shows a page in
    part goes on from the first hit it left out. A line longer than 1 MiB is searched as it comes, a stretch at a time,
    keeping the query's length of each stretch's end, so a match across two stretches is found; it keeps one line
    number and gives one hit. A regular expression sees whole lines only, so it never judges `$`, `^` or `\b` at a
    stretch's end: a line over 1 MiB is read past, unsearched by it, and the page counts such lines (`longLines`),
    which the run names (search them as text, or read them). An empty line is a line a pattern may match (`^$`).
  - **Context lines.** A hit's `before` are the lines just before it that no earlier hit showed, `after` those just
    after it up to the next hit, each its first 200 characters: no line is shown twice. A page that ends at a hit, or
    out of time, goes on from the first of the lines a next hit would show before it (`from`), and a page out of time
    stops only once that moves the search on, so pages show the same lines around each hit as one long page would.
  - **Native search worker & regular expressions (Wave-2 decision, 21 Nov 2026).** In v240 (13 Nov 2026), regular
    expressions shipped off as the founder's open engine choice: V8's linear-time engine (`l` flag) requires starting
    node with `--enable-experimental-regexp-engine` in `qorpera-folder-service.service`. On 21 Nov 2026 (Jonas,
    Wave-2), we chose an off-event-loop pure-Rust Thompson NFA + trigram search worker inside `qorpera-folder` so
    patterns run on every node with **no change to `qorpera-folder-service.service`** (no experimental V8 flag). When
    `/opt/qorpera-folder-service/qorpera-folder` is present, `folder-service` lazily spawns a persistent
    zero-credential child process (`qorpera-folder search-worker --storage-root <dir> --index-mib 512 --threads 4`)
    over 4-byte length-prefixed JSON frames on stdin/stdout and advertises `regex: true` in `hello`.
    - **Content-addressed index & linear-time regex.** All worker caches are budgeted inside `--index-mib` (default
      `512 MiB`, summing strictly to `100%`: `50%` / `256.0 MiB` arena-packed `CompactTree` synced views + per-doc
      metadata at `136 + path byte length` bytes/entry — `120 B` `CompactEntry` + `16 B` `DocInfo`; `15%` / `76.8 MiB`
      global shared delta-varint inverted trigram index with O(changed) `patchTree` delta overlays, generation-checked
      candidate evaluation across concurrent searches, and automatic byte release on drop; `15%` / `76.8 MiB` sharded
      LRU trigram filters; `20%` / `102.4 MiB` verified manifests/chunks with dynamic 4/2/1 shard sizing guaranteeing
      `per_shard >= 4 MiB + 4 KiB` whenever the object budget allows plus local active-chunk reuse across 256 KiB regex
      pieces and `SingleFlight` deduplication), keyed by `(profile_id, manifest_sha256)`. Cold scans prefetch unindexed
      files in bounded parallel batches (`4` threads, up to `256` entries / `16 MiB`, respecting per-answer read and
      deadline limits) and offload tree `syncTree`/`patchTree`/`dropTree` work to a dedicated queue off the stdin reader
      thread. On cache miss, objects are opened under `--storage-root/<profile_id>/<sha256>` with `O_NOFOLLOW` and
      verified against SHA-256 and manifest metadata before indexing; verified immutable objects share index entries
      across parallel views with zero cross-tenant leakage. Warm trigram and inverted-index skips check the company's
      profile directory once per search (catching an unmounted share without firing per-file `lstat` RPCs on NFS,
      matching `NasObjects`'s in-memory `ByteCache` semantics for immutable objects) and still record every skipped file
      in `reads` at its searched version so read-provenance accounting matches a full scan identically. Patterns run on
      a pure-Rust Thompson NFA engine (`crates/qorpera-folder/src/re.rs`, `O(m * n)` worst-case, zero backtracking) with
      exact `REGEX_*` refusal codes, Unicode case folding (`ς -> σ`), quantifier counts up to `64` (within the bounded
      NFA instruction cap), inline `(?i)` / `(?m)` flags, and case-sensitive literal prefiltering (the legacy JS V8
      linear-engine fallback in `regex.ts`, used when `folderProgram` is unset, stays capped at count `16` and refuses
      inline flags with `REGEX_TOO_LARGE` / `REGEX_FLAGS`).
    - **Incremental tree sync, budget back-pressure & event-loop budget.** Each `ViewTree` syncs to the worker once on
      first search via `2,048`-entry chunks, yielding to the Node event loop every `10 ms` (`setImmediate`) and
      checking `serving()` on each turn (measured on `node02` under `node --jitless`: 100,000 paths in `680.6 ms`,
      `12.6–32.1 ms` max lag; 1,000,000 paths in `7,025.2 ms`, `17.4 ms` max lag). Subsequent feed mutations apply an
      incremental `patchTree` delta from `ViewTree.changesSince(rev)` (retaining at least 512 newest revisions) using a
      yielding `O(N + K)` merge in Node and a single-pass `O(N + K)` linear merge in Rust (measured under `--jitless`:
      at 100,000 paths, 1-delta `16.0 ms` / `3.1 ms` lag and 512-delta `28.2 ms` / `13.0 ms` lag; at 1,000,000 paths,
      1-delta `115.3 ms` / `18.2 ms` lag and 512-delta `132.7 ms` / `18.9 ms` lag), falling back to a cooperative full
      sync on delta rollover, idle eviction when total tree bytes plus transient patch copies exceed the budget, or
      worker restart. Node owns snapshot lifetime, verifies worker generation across every yield and frame send so
      restarts never leak or install stale-generation trees, and enforces the `50%` tree budget via idle-only LRU
      eviction (`inUse === 0`) plus FIFO back-pressure bounded by `SEARCH_WAIT_MS` (20 s, failing with `UNAVAILABLE` /
      `SEARCH_BUSY` on timeout and draining any smaller waiters behind a timed-out head), so neither active nor mid-sync
      snapshots are ever silently evicted; the worker's reader thread resolves each snapshot `Arc` synchronously before
      a later `dropTree` frame can remove it.
    - **JS fallback.** When `folderProgram` is unset (legacy unit tests), `folder-service` falls back to in-process
      `search.ts` and `regex.ts` (`SEARCH_RUNNING = 4`, advertising `regex: true` only if node started with
      `--enable-experimental-regexp-engine`).
  - **Globs.** `glob` keeps to matching paths: `*` and `?` within a name, a whole `**` part for any number of folders
    (a `**` inside a name is a `*`; a trailing `**` also matches the folder itself, so `docs/**` keeps `docs`), and
    optional `!pattern` / comma-separated exclusions (e.g. `*.ts,!*.test.ts`, `!dist/**`) matched identically in both
    the Rust worker and the JS fallback; a glob without '/' is matched against the name. Matching walks the name and the
    pattern with one place to go back to: at most their lengths multiplied, never exponential, whatever the glob.
  - **One page per call.** It walks the view in the order a machine lists it, straight from the cursor (never past
    what came before it), and answers when its hits fill about 6 KiB (version 2: when what they show, each line's
    path, number and text, context lines and files' counts too, would pass 26 KiB, about one 32 KiB tool result less
    its envelope), when it has drawn on 4,000 paths or 1 MiB of them
    (so a page always fits one frame, however long its paths), or after about 2 s of work. It ends only once it has
    moved the search on (at least one entry, and inside a file only between lines), so no page repeats the last; a
    page that reaches a very long line finishes that line first, so it can run past 2 s by the time the line takes.
    About every 10 ms it gives the node's event loop a turn and checks the view is still served, so a page stops at the
    first turn after its view closes or its lease lapses (cutting the text around a hit in a stretch of a very long line
    can hold the loop longer, about 200 ms for 4 MiB). `next` is a path, and inside a file the byte and line to go on from, in the version it was
    searched at; a client never shows it (the run seals it). A page is never the search's end: there is no cap.
    A file that changed after the page that gave the cursor is searched again from its start at its new version, and a
    path gone by then is passed over (the walk goes on at the next path); every file a page goes on in is among its
    `reads` at the version it searched, which is how the runtime tells: it leaves out what the same call showed of an
    old version (and does not release it), and says so when an earlier answer showed part of it (which a cursor
    alone does not tell: the run keeps, with each cursor it seals, whether an answer showed part of that file at that
    version).
  - **Errors.** A path not in the view is `NOT_FOUND`; a run view the core ended is `VIEW_CLOSED` (the run opens
    another); an operator mount's view is `BAD_REQUEST`. A storage server that cannot be read now fails the page
    (`UNAVAILABLE`), and so does a share with no folder for the company's objects (an unmounted share shows an empty
    mountpoint), so a page never looks empty because the share is gone. A file whose bytes are missing from a share
    that is there, or fail their hash check, is passed over, counted in `unreadable`, logged and not read (on a cache
    miss; once verified and cached in `NasObjects` or the worker's content-addressed trigram index, immutable objects
    are served or skipped from memory after checking the company's profile directory once per search). A `path` that names a file may give an empty page; that only confirms what the
    model named.
- **What a page read.** `reads` names every folder whose names it walked, every file whose bytes it read (binary
  ones too), and every entry whose name is a hit, each with its receipt. A folder shown only because it holds readable
  paths (no version of its own) is never a name hit. A resumed page passes through the cursor's folders without
  reading them again: the page that gave the cursor drew on them. The run releases a page's reads with the run actor
  under the hash of the text it shows (`qorpera_folder_record_release`, P8), before the model sees it.
- **Memory.** A searching run holds its view's tree, about 670 bytes a path: 16 runs at once of a 100,000-path
  company take about 1 GiB of the service's memory beside its object cache (`cacheMiB`, 1 GiB by default). The
  Node-side `SyncedTreeSnapshot` holds only references to existing `TreeEntry` objects and builds `SearchRead` entries
  on demand for the `<= 4,000` returned read ranges (~12 MiB pointer overhead at `SEARCH_PATHS = 1,500,000`). The
  persistent Rust search worker budgets all three caches inside `--index-mib 512` (`332.8 MiB` / `349.0 MB`
  arena-packed `CompactTree` synced views at `112 + path byte length` bytes/entry — holding all `1,500,000`
  `SEARCH_PATHS` plus ~61 MB transient patch-copy headroom for average paths up to ~80 bytes, or falling back to
  idle-only LRU eviction + bounded FIFO back-pressure above that — `128.0 MiB` trigram filters, and `51.2 MiB` verified
  manifests/chunks; measured on `node02` at `47.3 MiB` `VmRSS` after indexing 10,000 files, `19.0 MiB` `VmRSS` for a
  100,000-path synced tree with ~24-byte paths, and `130.5 MiB` `VmRSS` for a 1,000,000-path synced tree, returning to
  `130.7 MiB` after a 512-delta `patchTree` + old-snapshot drop), keeping combined Node (~2.15 GiB) + Rust (~0.53 GiB)
  worst-case memory (~2.68 GiB) comfortably inside the unit's 3 GiB `MemoryMax`.
- **Bounds for search in every run (keyholes S4).** The unit's `MemoryMax` is 3 GiB.
  - The trees of the node's run views hold at most 1,500,000 paths in all (`SEARCH_PATHS`, about 1 GiB), counting the
    trees being listed for them page by page (a first listing, and a listing again, which holds the old tree and the
    new one at once). A run view is not listed while they hold that many. One whose trees take them past it is closed
    (its trees go at once): at the listing page or feed page that does, and at any connection's hello (the one that
    listed it and any that joined meanwhile). A hello to such a view is answered `UNAVAILABLE` with
    `SEARCH_FULL: …`; a request on a view closed so, `VIEW_CLOSED` with the same words, so the run opens another, which
    is refused while the node is full. The run tells the model the folder search is full now. Other views (desktops,
    coding machines) are not counted.
  - Up to 16 search pages run concurrently off the event loop when the native Rust search worker is enabled
    (`SEARCH_RUNNING_NATIVE = 16`, backed by 4 Rust worker threads); the in-process JS fallback remains capped at 4
    (`SEARCH_RUNNING = 4`), yielding every 10 ms. At most 32 more wait their turn, in order, each for at most 20 s;
    past either, `UNAVAILABLE` with `SEARCH_BUSY: …`.
  - Later step, not built: one tree per company per node, shared by its runs and filtered by each run's receipts, so
    memory grows with companies, not runs.
- **The relay.** A native host is a Node program and has no vsock, so the execution host carries its connection.
  - `qorpera-folder-relay@N.socket` (`/run/qorpera-folder-relay/N.sock`, the slot's native host account only, 0600)
    runs `qorpera-folder relay`. It copies bytes both ways to the node's bridge (vsock 2:5250), reads none of them, and
    goes on past an accept that fails for the moment. A listening socket that can never accept again (EBADF, EINVAL,
    ENOTSOCK, EOPNOTSUPP) ends it with a failure, and systemd starts it again.
  - The relay runs as a dynamic user with no capabilities, private devices and IPC, and only `AF_UNIX` and `AF_VSOCK`.
  - Unless `QORPERA_SHARED_EXECUTION_FOLDER_SEARCH=off` (on by default since keyholes S4; it was off unless `on`), the
    shared execution service asks for the slot's relay socket before its native host and names it in the host's
    environment (`QORPERA_FOLDER_SEARCH_SOCKET`). The host connects at its first search. A relay that does not start
    costs that run its search, never the run.
  - **Switching it off:** set the variable `off` and restart the service, end the warm slots, then
    `systemctl stop 'qorpera-folder-relay@*.socket' 'qorpera-folder-relay@*.service'`.
  - **Before switch-on (rollout), on each node:** one hello through `/run/qorpera-folder-relay/0.sock`, as the slot's
    host account, must reach the node's folder service (socket activation, the dynamic user and the vsock connect on
    the real host), and the node's `runBoxHosts` must name its own execution host: otherwise every run there gets
    `COMPANY_FOLDER_UNAVAILABLE` from search (never a failed run).
  - **Where runs have no route to search.** Only the shared execution hosts' slots have a relay. A run that the
    fresh-VM overflow path takes (`RUNTIME-IDENTICAL-NODES.md`, dispatch role `overflow`: a fast host refused it, none
    may take it, or it waited 10 s) runs its native host in a fresh LXD VM, whose image has no folder program and no
    relay unit, whose `native-provider.env` names no socket, and which no node's folder service admits (`runBoxHosts`
    names the execution hosts only). Such a run is offered no `company_search` (the tool is not in its catalog). Giving
    it one needs the folder program and relay socket in the runner guest image (an image rebuild), the LXD provider to
    start it and name it, and the folder service to admit a run view from that VM by its project and name pattern (a
    new admission rule, with its own review): a slice of its own.
  - **Releasing search version 2.** The folder service on each node first, while no company machine runs on the node
    (a restart of the service ends its machines' mounts: wait or pause them as on 11 Nov), its unit unchanged
    (patterns stayed off in v240 and turned on via the Rust `search-worker` on 21 Nov 2026 without changing the unit);
    then the runtime bundle (its `company_search` asks version 2 of a node that says it, version 1 of one that does
    not); then each node's shared execution service, after the hello check above (its new default turns search on
    unless the host's environment says `off`). Any order works for what is live: an old runtime asks version 1 of a
    new service, and a new runtime asks only version 1's parts of an old one, saying so for the rest.
- The `company_search` tool itself is the runtime's (its own PR).

## Step 4a: company machines' desktops

F3 step 4 puts the company folder on every company machine
([RUNTIME-FOLDER-COMPANY-MACHINES.md](RUNTIME-FOLDER-COMPANY-MACHINES.md)). In slice 4a the folder service serves a
computer desktop's view, which the core opens for an office screen (C1b-3a):

- **Which machine.** A core view's hello is also taken from a company machine: a machine in one of this node's
  `companyMachineProjects` (its office project; which ones is the plan's Q1) named `qorpera-office-<32 hex>`, as the
  node names a company machine after its allocation (`lxd-office-guest.ts`). The view's first renewal says its kind
  and machine allocation (#880), and from then on the service serves:
  - a run box only to a `runBoxHosts` machine, read-only;
  - a computer desktop only to the company machine named after its allocation, read-write;
  - any other kind to no machine yet (a coding session's and a code host's from step 5c, below).
  A hello from any other machine is `VIEW_REFUSED`, like every refusal, also when it joins a view that is open. The
  core never changes a view's kind or machine; a renewal that says otherwise closes the view, losing what it had
  pending.
- **Writes.** A desktop's view writes as an operator mount with `write` does (RUNTIME-FOLDER-WRITES.md), acting as the
  view. It publishes 2 s after its last change (`DESKTOP_QUIET_MS`, the desktop rule of RUNTIME-COMPANY-FOLDER.md §2),
  when its machine asks, and when its last connection leaves: what is pending then is published under the lease it
  still has, and the view is dropped after, unless that publish has no answer or a refusal that may lift (then it is
  kept: Step 4c, "Kept"). A machine that comes back meanwhile joins it. A file its program still holds open waits
  (Step 4c-3): what was closed publishes, and the view is kept for the open files.
- **The seat in use.** Each renewal tells the core since when the view has had changes not published
  (`p_unsaved_since`, C1b-3 §9), or null. Unsaved means what a boundary publishes: a removal, or a new, moved or
  changed file or folder. A lock, swap, backup or trash name a program holds is never published and is none, nor is a
  file opened but not changed. The first change not published renews the lease at once, so the core counts the
  desktop's seat in use from then, not up to 40 s later. A boundary that leaves nothing unsaved clears it at the next
  renewal, and a view its machine lets go, if the core last heard it had unsaved changes, renews once with null before
  it is dropped, so the seat is free then, not when the lease ends.
- **Parked changes.** A unit the core parks for review (`waiting_for_review`, reason `parked`: P40, an agent's change
  that needs a member's) is a proposal now, and the agent's next run reviews it. The view lets it go and shows the
  live folder, as for a unit saved. Until step 4's report reaches the desktop, the service logs every outcome of a
  boundary no machine asked for that did not save.
- **Tests.** `packages/object-gateway/test/folder-desktop-views.test.ts`, with the stand-in core; the core shapes script
  checks a run box's renewal says `run_box` on no machine.

## Step 4b: shell commands

In slice 4b the core opens a view of its own for an offline shell command (`computer_shell_command`, migration
`20260930183000`; RUNTIME-COMPANY-FOLDER-C1B.md §8), and from slice 4b-2 for a networked one too (migration
`20260930342000`), and the folder service serves it:

- **Which machine.** Like a desktop's: only to the company machine named after the view's allocation, read-write.
- **Publishing.** While the command runs, as a desktop's (slice 4b-2; the contract's 14 October 2026 amendment, item
  3): 2 s after its last change (`DESKTOP_QUIET_MS`), each boundary releasing the reads first (Step 4c), and when the
  machine asks, or before a change that needs what is pending published first. A view no machine holds publishes on
  no quiet period: a change that waited behind a boundary and lands after the last connection left starts none, and a
  quiet period that ended while the view was held, but waited behind a boundary while its last connection left,
  publishes nothing (not even a boundary that got no answer is asked again). Its changes wait for the boundary its
  machine asks. The command's last call sends `P` with `final: true`, and a quiet period still to come ends with
  it: a command that ends inside its quiet period publishes once, final. The final publishes everything the view has
  pending as one change set, or an empty one when nothing is, and the core closes the view with it, whether it saved
  anything or not: the report says `closed`, and the view is closed on every connection. A path still waiting (a file
  open for writing) holds the whole final back, with nothing committed: each path stays pending, and the machine asks
  again. A final from any other view is `BAD_REQUEST`; one on a view that has closed otherwise is `VIEW_CLOSED` with
  why it closed.
- **No answer.** A final whose commit got no answer is asked again, final, under its key and as the actor it was asked
  as, before anything else; until then the report says each path's save did not get through yet. The core may have
  applied it, and so closed the view, and a renewal may then close the view here before the answer comes, while the
  final is still being asked or after. The view then stays, with that final, until it has an answer or the view has
  been idle as long as any other: the next `P` with `final: true`, on the same connection or on a new one with the
  view's pass, asks the final again, and since the core answers a replay on a closed view, given its pass, its answer
  is the report (`closed`). If the core refuses it instead, the final did not close the view: the view goes, and the
  machine hears `VIEW_CLOSED` with why it closed. Such a view does nothing else (`VIEW_CLOSED`, a `P` without `final`
  included; it takes a read log's `I` and keeps none of it: Step 4c, "A final asked again"), and a hello with another
  pass is `VIEW_REFUSED`.
- **Refused whole.** The core may refuse a change set whole, a final included: `denied` (42501: among others, a read
  of the command's that is no longer readable, or a change set other than the final once the command has ended),
  `stopped` (55000: the company is paused) or `invalid` (22023: among others, more than the core's 1000 units in one
  change set). The report then has `refused` with that reason, `commitId` and `seq` null, and each path `refused` and
  kept pending. The view stays open, so a final refused while the company is paused can be asked again once the pause
  lifts; but a final refused after a renewal closed the view meanwhile did not close it, and the machine hears
  `VIEW_CLOSED` with why it closed. A final boundary is never split: a final carrying more than 1000 units (or exceeding
  the core's structured-file limits) is refused `invalid` every time, and, as after any final refused for good, the
  office service closes that view itself (slice 4d, RUNTIME-FOLDER-COMPANY-MACHINES.md). Non-final boundaries that
  exceed those limits split across consecutive dependency-preserving change sets (RUNTIME-FOLDER-WRITES.md,
  "A boundary").
- **The command's end.** Once the command's end is recorded (C1B §8), the core saves only the final. A change set it
  refuses whole (a quiet period's included) stays pending, so the final carries it.
- **Kept for the final.** A command's view that its own machine has held is kept when its last connection leaves: its
  pending changes stay, nothing is published (its quiet period ends with the connection), and its lease is still
  renewed, until the final closes it or the core does, or a boundary of it is refused for good (then it is dropped:
  Step 4c, "Kept"). Its renewals always say nothing is unsaved (no seat waits on a command).
- **Tests.** `packages/object-gateway/test/folder-command-views.test.ts`, with the stand-in core, which saves only the
  final of a view whose command ended, closes the view with the final, and answers a replay on a closed view given its
  pass, as the core does. Among them: a running command's changes published after its quiet period, its reads released
  first; a command that ends inside its quiet period, published once, final, its final held back or not; a view let go
  or kept with no connection, which its quiet period does not publish, nor a change or a quiet period that waited
  behind a boundary while its last connection left; a final refused whole, empty or not; a final
  whose answers were all lost while a renewal closed the view, after its tries or between them, asked again on the
  same connection and on a new one; and a final refused once a renewal closed the view between its ask and its answer.

## Step 4c: read releases

In slice 4c-1 the folder service takes the reads a company machine logs on a core view, and releases them to the core
with the view as the actor before anything made from them is published (RUNTIME-FOLDER-COMPANY-MACHINES.md, "Reads"):

- **Protocol 3.** A machine that logs its reads says protocol 3 in its hello. A core view (a desktop's or a command's)
  takes writes only from it: on protocol 2 its hello says `readOnly`. An operator mount's view still writes from
  protocol 2. On a writing connection the machine sends `I` with consecutive entries of its log,
  `{log, reads: [{seq, path, version, authority?}], lost?}`: `log` is the mount's (new each time the mount is made),
  `version` the version the read showed (null for a folder's listing) and `authority` the receipt the service gave the
  path. The answer, `i`, says how far the view holds the log: every entry up to `taken`, and up to `released` the core
  has them. A batch that leaves a gap is not taken, and the machine sends it again from `taken`. A path is never empty,
  so the program logs no listing of the root (slice 4c-2): a company-wide view opens only when its actor reads the
  root resource (C1b-3 §2).
- **Reads before writes.** The service releases only the entries it holds, and a desktop's view, or a running
  command's, publishes on its own quiet period. So a machine has a read's entry taken (an answer with `taken` at or past its `seq`) before it sends
  any change made after that read, on any of its connections, and before `P`: a change that arrived first could be
  published with the read not released.
- **Releases.** Each boundary (a quiet publish, a `P`, the last connection leaving) first releases the reads the core
  does not have yet, at most 10,000 in one release (`RELEASE_READS`, the core's bound), and publishes only once they are
  released (the log's rule 1). A read goes with its version only when that names bytes the core made that the view
  showed (a file the view saved and has not published goes with the live version under it, or none), and with no
  receipt when it was logged without one: the core then checks the path again. A release with no answer, or refused, is
  asked again first under the same id, and the core replays it. A member-held desktop view records no reads: the core
  refuses its release (22023), and its reads count as released. So do an operator mount's, which has no read set.
- **Refused.** A boundary whose release the core refuses publishes nothing, and its report has `refused` with the
  release's reason: `unreadable` (42501, "A released read is no longer readable": a read's access narrowed before it was
  released), `run_ended` (42501, "Run is unavailable": the run the view acts for has ended, or its deadline passed while
  its job is still leased), `denied` (any other 42501), `stopped` (55000, the pause) or `invalid`. A release with no
  answer after three tries leaves the boundary with none: each path's save did not get through yet. A change set refused
  because a read released earlier is no longer readable ("A read is no longer readable") is `denied`, as before.
- **A log that cannot be shown complete.** A batch with `lost: true` says the machine cannot show its log complete (the
  log's rule 4). From then on every boundary of the view is refused `unproven`, a boundary with no answer asked again
  included; the office service's way out (slice 4d) stops the mount's users and closes the view. The service keeps
  this with the view, in memory: a view dropped or closed, or a folder service restarted, forgets it. So after every
  new hello on the mount the machine's first `I`, before any change, says `lost: true` again, until the mount is made
  again.
- **Kept.** A desktop's view whose last connection leaves while its last boundary had no answer, or a refusal that may
  lift (the pause, the run check), is kept like a command's: its pending changes and unreleased reads stay and its lease
  is renewed, and a later publish from its machine publishes it; nothing else does (its quiet period ends with its last
  connection). Once a boundary hears another answer (a save, or a refusal for good) it is dropped like any other view
  no machine holds. A command's view is kept for its final unless its last boundary was refused for good. A boundary
  still running when the last connection leaves, or one that runs after it (a change that landed then), decides again
  when it ends: the view stays kept, or is let go. Until then the view is not forgotten as idle, however long the
  boundary takes. A desktop's change set refused by the pause or the run check stays
  pending, as a command's does, for a later boundary to carry.
- **A final asked again.** A command's view that closed while its final had no answer (Step 4b, "No answer") takes `I`
  and keeps none of it, a `lost` included: the core answers that view nothing but the final's replay, which publishes
  nothing new, so nothing can come of those reads. The answer says every entry taken and released. So a dead
  program's `qorpera-folder publish --state-dir --final` (slice 4c-2) hands its log over first, as for any view, then
  asks the final again.
- **Twice.** A view keeps its reads in memory only: after it connects again a machine sends every read it has not heard
  released. A view dropped, or a folder service restarted, may so have some released twice, which files nothing new. A
  view that goes takes its unreleased reads with it: they reached no save of it.
- **Tests.** `packages/object-gateway/test/folder-read-releases.test.ts`, with the stand-in core, which releases as the
  core does and refuses as it does; and the acceptance script's F3-4c lines on the hosted database: a desktop view's
  read released through the service before its save; after a narrowing of a read's path, every later save of the view
  refused (two in a row); and a read not yet released when a narrowing comes, every later boundary refused
  `unreadable`.

### Slice 4c-2: the program's durable log

The Rust program speaks protocol 3. Writable mounts log every file open, including cached and empty files, and every non-root
folder open before answering FUSE, with the version and receipt shown. `reads.jsonl` in its private `--state-dir`
keeps the mount UUID, consecutive entries and synced released markers. Threads and separate publishers take an OS
lock on `reads.lock`, whose inode stays fixed across journal compaction. A program restart reopens the same log; a
new mount starts with empty state. `/run` outlives these processes, not a VM restart.

Before each mutation and `P`, on that same connection, the program sends entries beyond both the durable released
prefix and that connection's `i.taken`. Each new connection starts without a taken watermark, and sends at least one
intake, including an empty log's lost flag. When more than 64 entries wait, that first intake is empty and the program
continues from the answered `taken`; a restarted service answers 0 and gets the whole log. Later empty intakes are skipped unless the journal becomes lost. The lock
spans that handover and the mutation's send, so no earlier completed open can be left behind. Batches index directly
into the consecutive retained suffix. A dropped acknowledgement is replayed before the mutation; `taken` is never durable proof. Only a synced
released marker permits prefix compaction. A missing or corrupt journal leaves a permanent lost marker, reports
`lost: true` after reconnects and refuses further opens; a torn unanswered last append alone can be trimmed.

`publish --view-file <file> --state-dir <dir> [--final] [--json]` reads that same journal, even after the mount died.
It never creates a missing state directory: that fails locally, without contacting or poisoning the healthy view.
Missing proof inside an existing state directory still marks the journal lost.
An ordinary boundary's report is followed by an empty `I` to prove the captured prefix released: an unanswered
no-write release otherwise has the same empty paths as a successful one. A final's success requires `closed: true`.
JSON mode prints only the report to stdout and diagnostics to stderr. Exit 0 is success, 1 failed/unknown, 2 usage,
3 closed/refused view and 4 a boundary or path refused. An answered report remains printed if a later release poll or
closure check fails, with exit 1: its receipts remain useful, but completion is unproven. Exit 1 or 3 can have no report;
the helper must use the code.

Tests: Rust journal, CLI, link and actual FUSE tests; `folder-mount-e2e.test.ts` runs the built program against the
actual service with a stand-in core and share. It covers cached/empty/listing receipts, a lost intake answer before a
write, durable released prefixes and unsubmitted reads across service restarts, automatic quiet saves, a dead mount's
publisher, unanswered/no-report boundaries, final closure, and permanently lost proof. Office helper lifecycle and
live deployment remain later slices.

### Slice 4c-3: a desktop's successor view

Protocol-3 hello can include `previous: {viewId, pass}`. The target and old view must name the same company and
machine, both desktop views, and the old pass must match the service's accepted hash. Each accepted move keeps a
tombstone pointing to its successor, so a repeated hello, including an older accepted proof after rapid file
replacements, cannot move an overlay twice. A service that restarted has no old pending overlay; the new view still
authenticates normally and the program replays its durable log before writing.

The service fences both views before waiting for admitted requests, publication, feed work and renewals. It then
moves pending nodes, open write handles, remembered versions, unreleased read logs and byte-retention roots as one
synchronous transition. New old-view requests are refused. Cached staged proofs, including an open handle's fixed
snapshot, are invalidated: successor writes need seals in their own upload scope. An uncertain commit keeps its
original actor, operation key and units; only a definitive old-view-ended answer permits replanning under the new
view. A closed desktop retains its pending state for a fixed minute without renewed authority, then is discarded.

The Rust program watches atomic replacement of its primary view file and checkpoints the last accepted credentials
in its private state directory under a fixed interprocess `view.lock`. It sends that proof until hello succeeds.
Every stream carries its accepted epoch and its own volatile read-intake watermark; idle old streams and feeds are
closed on acceptance, and late old reads/refusals cannot contaminate the successor. Inodes, open descriptors, the
version map and journal stay in place. A closed desktop waits one minute for an accepted replacement, then unmounts
with exit 3; an invalid replacement never restarts the deadline. Use the same explicit `--state-dir` for the mount,
all replacements, restarts and independent publishers.

A private fixed `daemon.lock` is held for the mounted program's full lifetime, before any state mutation or hello.
Stream loss alone no longer abandons a protocol-3 core view's handles. Holding the lock proves no earlier program on
the same state is alive, so a writable mount, once its feed has accepted the view and before it serves a file, sends
one IO hello with `abandon: true`: what a program systemd restarted after a crash left open goes back to its last
fixed save and publishes after the quiet period, as any change does. None of its later hellos carries it, so it never
abandons its own handles. A publisher unable to take the lock treats the mount as alive. If it acquires the lock, it
retains it through publication and sends `abandon: true` on its authenticated IO hello, restoring orphan writes to
their last fixed saves. This excludes a restart while publishing dead-program state. A publisher creates neither a
missing state directory nor its missing lifetime-lock file. A desktop view kept only for files still open publishes
what was closed when its last connection leaves; the open files wait.

Tests include actual FUSE descriptors across disconnection and replacement, lost hello answers, SIGKILL between
primary replacement and hello, a SIGKILLed mount restarted on the same state that abandons what it left open,
publication of closed files on last leave while one stays open, dead-program publication, strict successor-scoped
seals, uncertain-commit replay, fixed grace expiry, stale pooled replies and retained lost logs. This is implementation and test coverage, not a
live rollout record; the production helper remains slice 4d.

## Step 5c: coding views

In slice 5c the folder service serves coding machines' views (RUNTIME-FOLDER-CODING-MACHINES.md, "Views and machines",
"Reads" and "Boundaries"), against 5a's core (migration `20260930396000`):

- **Which machine.** A renewal's open answer also says the view's company (`companyId`, every kind) and coding machine
  (`codingMachineId`, a coding session's; null otherwise). A `coding_session` view is served only to the machine named
  after its coding machine, `qorpera-coding-machine-<its id without dashes>`, in one of the node's
  `codingMachineProjects`; a `code_host` view only to a machine in its company's code host project,
  `qorpera-codehost-<company id without dashes>`. Both write over protocol 3 and publish 2 s after their last change. A
  core view's hello is also taken from those machines; the first renewal decides, as in 4a. An open answer without a
  company is not one the service takes: it needs 5a's core.
- **Which service.** Every renewal names this run of the service (`p_service`, a random uuid new at each start). The
  core marks a coding or code host view with the first one (`served_by`) and closes it for any other
  (`service_crashed`): a run that did not stop cleanly may have served reads it never released, so its views end, and
  the executor restarts their machines and opens them again (the plan's rule 4). The core marks such a view's coding
  machine, closes its other coding views and refuses a new one until the executor has restarted it (5g-5).
- **The read record.** With root, one session can read through another session's mount, so the service, not the
  machine, records a coding session's reads, in memory, before the answer leaves (rule 1): a folder's listing (but the
  root's), a file's bytes, a search's reads, and an existing file opened for writing, each with the version and
  receipt shown. A read recorded once is not recorded again. The machine's `I` frames are taken and answered as in 4c
  and count for nothing, `lost` included: its root could rewrite that log. A code host's view records nothing; its
  reads reach no model (5a).
- **Releases.** Before any commit of a coding machine's view (a quiet publish, a `P`, a boundary) the service releases
  the recorded reads of every view of that machine, each with its own view as the actor, under 4c's rules (at most
  10,000 at a time, the same id asked again). The core fans each release out to the machine's read set and to every
  turn leased on the machine.
- **Boundaries.** The coding executor asks for a machine's boundary on a host-local control socket
  (`/run/qorpera-folder-control/control.sock`, `qorpera-folder-control.socket`), one JSON line each way, in order:
  `{"op":"boundary","machine":"<coding machine id>","final":["<view id>", …]}` answers
  `{"boundary":{"machine","reads","views":[{"viewId","report" or "error"}…]}}` or `{"error":{"code","message"}}`. Every view of
  the machine with something pending publishes, then the reads served meanwhile are released, and only then does the
  answer leave (rule 3). One view may be served more while another's release is out, so the release is asked again
  until, in the step that answers, no open view of the machine holds a read unreleased; after 8 rounds the boundary
  answers `unanswered`. `reads` is `released`, the release's refusal (4c's reasons), `unanswered`, or `unproven`;
  each view's report is 4c's, with its reasons. A view named final that this service does not hold open is a
  `VIEW_CLOSED` entry in `views`. `{"op":"restarted","machine":"<coding machine id>"}` answers
  `{"restarted":{"machine","dropped"}}`: the executor sends it once it has stopped the machine and before the machine
  starts again (below). `dropped` is true when a read the machine was served may have gone unreleased (the machine was
  lost, or not vouched for, or a view of it still held one): what it kept on its disk from before, a command's output,
  is then not kept (5g-5).
- **Held.** A coding view's refused boundary holds what it had pending, its bytes and folders alike, and the view stays
  kept until the core closes it: `stopped` and `run_ended` may lift, `denied` holds, `unreadable` (a release's, or a
  commit's "A read is no longer readable", which 4c calls `denied`) moves the machine. At a boundary that names the
  view final, a refusal is final: what has no bytes (a folder) is let go, and changed files stay pending for the
  executor to report.
- **A view that goes with reads unreleased.** Its reads reached its machine, where any session may save what was made
  of them, even once every view of it has closed. So the machine is lost: its boundaries answer `reads: "unproven"`,
  and every view of it open now or opened later answers its own boundaries `unproven`, until the executor says it
  restarted the machine (`restarted`). A view opened after that is proven again; one still open then stays
  `unproven`, and if one of those still held a read unreleased, all of them lose their logs. A boundary of the machine
  still out at the restart answers `unproven`: a view may have gone meanwhile with a read the restart cleared. The lost state is kept in
  memory only (the plan's durable read ledger, P3, is not built): a run that ends with a machine lost does not stop
  cleanly, so the next run's renewals close the machine's views (`service_crashed`), and the host stops a machine
  whose last attachment ended. A run starts with every machine lost but those its last clean stop vouched for (below):
  a run before may have served any other one a read it never released, with no view of it left to say so (5g-5).
- **Who may connect.** Node cannot read a Unix connection's peer credentials (`SO_PEERCRED`), so the kernel checks the
  uid: connecting needs write permission on the socket's file. The unit makes the file the executor's
  (`qorpera-coding-executor`), mode 0600, in a root-owned folder (0755). The service serves a connection only while the
  file is a socket of the configured `codingExecutorUid`, with no group or other bits, under folders only root or the
  executor may change (or sticky ones); otherwise it answers `VIEW_REFUSED`, closes the connection and logs why. No
  uid configured refuses every connection. Root may connect, as it may do anything on the host.
- **A clean stop.** On SIGTERM the service stops serving, waits for what is running, asks a boundary of every coding
  machine it serves and publishes every code host view, for up to 45 s (`TimeoutStopSec=60s`). When every such view
  has every read released and nothing pending, and no machine is lost, it calls `qorpera_folder_service_stopped` and
  the core clears `served_by`: the next run serves those views. Otherwise `served_by` stays and the next run's
  renewals close them (`service_crashed`). A lost machine counts even with none of its views open: a view this run let
  go may still be open in the core, marked as served by it. A machine not vouched for (below) does not: its views are
  unproven for that alone, and hold what they could never save.
- **The clean-stop note (5g-5).** A clean stop leaves the next run a note in the unit's `RuntimeDirectory=`
  (`/run/qorpera-folder-service/clean-stop.json`, 0600, kept across a stop and a start by
  `RuntimeDirectoryPreserve=yes`, gone at a reboot): the machines this run vouches for. A machine is vouched for once
  the executor said it restarted, or the note before named it, and until it loses a read; a clean stop leaves none with
  a read unreleased. The next run takes the note, and removes it, before it serves anything, so a run that crashes or
  stops otherwise leaves none, and the run after vouches for no machine. Every machine not vouched for is lost until the
  executor restarts it (`restarted` answers `dropped: true`), so the first run of this service on a node restarts
  every running coding and test machine once.
- **Tests.** `packages/object-gateway/test/folder-coding-views.test.ts`, against the stand-in core: a coding view is
  refused from another coding machine, an office, the execution host, an unlisted project and the code host, and a
  code host's from another company's code host and a coding machine; a read is recorded before its answer; a boundary
  is answered only after every read of the machine is released, one served during the last release included; a
  refused release holds, as do `unreadable` and `denied` until the final; a machine that lost a read stays `unproven`
  after its last view closes and until `restarted`, and keeps the service from stopping cleanly; a boundary a restart
  crossed answers `unproven`; a run without a note holds every machine unproven, views or not, until `restarted` (which
  answers `dropped`), and its note names only the machines vouched for (`folder-clean-stop.test.ts`: the note is taken
  and removed, whole or ignored); a clean stop clears
  `served_by` and an unclean one keeps it; the control socket refuses a file another uid could connect through and
  answers only boundaries and restarts. The core's side (the fan-out, `served_by`, `service_crashed`) is 5a's SQL
  tests.

## Step 6b: test machine views

In slice 6b the folder service serves agents' test machines' views (RUNTIME-FOLDER-TEST-MACHINES.md, "Views and
machines", "Commands and credit" and "Boundaries"), against 6a's core (migration slots `20260930420000`–`429000`):

- **Which machine.** A `test_machine` view's machine is its placement (`machineId`). It is served only to the instance
  named after it, `qorpera-machine-<placement id without dashes>`, in one of the node's `testMachineProjects`; an image
  builder (`qorpera-machine-build-…`) never is. It writes over protocol 3 and publishes 2 s after its last change. A
  project listed there and in `companyMachineProjects` or `codingMachineProjects` stops the service at start.
- **As a coding machine.** The control socket's `machine` is the placement id, and 5c's machine rules hold as they are:
  the read record, the releases before each commit, the boundaries, held refusals, a lost machine and `restarted`,
  `served_by` and the clean stop.
- **Command windows.** The executor opens a window when a command starts on the machine:
  `{"op":"open","machine":"<placement id>","commandId","runId","staffAgentId","requestedByUserId"}` answers
  `{"opened":{"machine","commandId"}}`. Opening it again is a no-op; the same command with other ids is `BAD_REQUEST`.
  `{"op":"close","machine","commandId"}` closes it, runs the machine's boundary (the command's end boundary) and answers
  as a boundary does. Closing a window that is not open is a no-op. Windows are kept in memory only: a restart of the
  service, `restarted` and the machine's final boundary close them all, and the executor opens them again (6d).
- **Tags and credits.** Each change a test machine's view takes (an open that creates or truncates, a write, a close
  that cuts a file, a folder made or removed, a file removed, the executable bit, a rename) is tagged, as it enters,
  with the commands whose windows are open, or with the starter when none is. Tags are kept on the two things a boundary
  publishes, and nowhere else. A pending file or folder keeps the tags of its changes through renames (a new folder's
  with what it has inside) until it is removed, settled, or left with nothing to publish (a move moved back, a file made
  and removed again). A pending removal of a live path is kept by that path, which no rename moves: it takes the
  remover's tags and those of the file or folder it took, and holds them only while it is the removal pending there.
  Chunks take the windows open as they arrive and become the file's in the step of the close that fixes them, so a
  change made after the close (a removal waiting behind the same boundary) takes them with the file; a file abandoned,
  or removed, with chunks unfixed loses them and their tags. A draft (5d) is out of the view until its close: its
  chunks' tags are kept on the draft, and its close, tagged with the windows open then, gives them to the file it lands
  as. Landed on the view's own unsaved file at its path, the draft's bytes are that file's next save: the file keeps its
  own tags and takes the draft's, and loses those of its chunks no close fixed, which the draft's bytes replace. A draft
  discarded, or one its close cannot land, leaves no tags; the view's own file it held, with no handle left on it, goes
  back to the bytes its last close fixed and loses the tags of the chunks no close fixed. Each change and its tags are
  made in one synchronous step, after the change's last wait, and so are a boundary's plan and its credits, and its
  settling: no other change sees one without the other. Each unit's `credits` are read from what it publishes as the
  boundary plans it: a removal's from the removals it names, any other unit's from its files and folders, and a new file
  published as the next version of a live file the view removed also from that removal. They are the sorted commands,
  and none when only the starter changed them. A unit that mixes both is credited to the commands alone: `credits`
  cannot name the starter, and leaving it out would credit the commands' changes to the starter. A commit tried again,
  or replayed under its key at the next boundary, sends the same credits. A new file the core refused and the boundary
  keeps pending takes the tags of the removal it carried as the settling drops that removal, so a unit kept pending goes
  again with the same credits. Every tag goes with the view.
- **`command_ended`.** A unit the core refuses because a command it is credited to has ended is kept, as any refused
  unit, and sent again at each boundary with the same credits, until the final. It is never credited to the starter
  instead.
- **The final.** A test machine's view named in a boundary's `final` clears its quiet period and publishes with `final`;
  the core closes the view.
- **Git (5d).** A test machine's view takes no git lock: creating a lock file in a `repo.git` is refused
  `NOT_PERMITTED` (`EPERM`), so git there changes no shared git file, and reads them as anywhere. A git publish carries
  no credits, and its changes would be the starter's. Credited git units need the core's git functions to take credits
  (a follow-up).
- **Tests.** `packages/object-gateway/test/folder-test-machine-views.test.ts`, against the stand-in core: a test
  machine's view is refused from another test machine, an office, a coding machine, an image builder, an unlisted
  project and the execution host, and an overlapping project stops the service; a change made in one window is credited
  to it, one made in two windows to both, one in none to the starter (no `credits`); a rename keeps its tags; a moved
  file's removal is credited at its origin, also when a new file made there replaces the moved one; a file removed and
  made again is credited to its maker alone, not to the command whose refused boundary left it pending; a file a command
  wrote, closed and removed by the starter while a boundary runs, both waiting for it, has its removal credited to the
  command; a refused new file that took in a command's removal is sent with the same credits at three boundaries; a cut
  takes the windows open at its close; an undone change's tags go; a retry sends the same credits; a `command_ended`
  refusal is kept and sent again; a draft is credited to the windows its chunks came under and the one its close landed
  it under; a draft landed over the view's own unsaved file keeps that file's credits too; a discarded draft is credited
  nothing; a file a draft held, the draft discarded or its close refused, publishes its own bytes with their credits
  alone; a git lock file's create is refused; a quiet publish comes about 2 s after the last change; a close publishes
  the command's changes before it answers; the final boundary publishes with `final`; the control socket refuses a
  window from another uid, and a malformed one. A seeded randomized test (400 sequences of 18 steps on three files:
  writes, renames, renames over a file, unlinks, windows opened and closed, boundaries accepted, refused whole or ended,
  several in a row, and boundaries held at their commit while the machine closes a file it wrote before the boundary
  began, may remove it, and writes, unlinks or renames, each waiting for the boundary) checks each boundary's units and
  credits against a model: a unit is credited to exactly the commands whose windows were open when a change now in it
  was made. It also checks that a unit a boundary kept pending, or refused whole, goes again with the same credits until
  a change is made to it. The model holds a file open only across a held boundary.

## Not here

The office service's side of a command's view (opening it, mounting it for the command, and the final
boundary at the command's end: slice 4d); a coding machine's flush of its folder programs before a boundary and git on
the mount (slice 5d); the executor's side of coding views (opening them, mounting them, asking boundaries: slice 5g);
the rest of step 6 (6a's core, 6c's image and folder program, 6d's executor). Each is a later slice.
