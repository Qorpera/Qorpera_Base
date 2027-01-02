# qorpera-folder

The company folder inside a Qorpera machine, and the node side of its link.

- `qorpera-folder mount`: shows one view of a company folder at a mount point (F3 step 1), over vsock to the folder
  service of the node the machine runs on. Memory and the kernel's page cache only. A view the node lets write is
  mounted read-write (F3 step 3, `deploy/first-node/RUNTIME-FOLDER-WRITES.md`): each change goes to the node as it is
  made and stays pending until a boundary publishes it; a file open for writing keeps only the chunk being written in
  memory (`src/writer.rs`); the mount's version map (`src/versions.rs`, in `--state-dir`, under `/run`) gives each save
  its base.
  Reading an existing empty file records its version at the read-only open, because the kernel can answer EOF
  without asking the program for bytes. A stale save still conflicts, both in place and through a temporary file.
  Writable files and folders belong to the mounting account by default. A root daemon can give their virtual
  attributes an explicit owner with `--owner-uid <uid> --owner-gid <gid>`; both are required together, and another
  account still needs `--allow-other yes` to access the mount. Only virtual ownership changes: the daemon keeps its
  identity and private view credentials and state files. Read-only views stay root-owned, with no writable bits.
- `qorpera-folder publish --view-file <file> --state-dir <dir> [--final] [--json]`: hands over the mount's retained
  read log, then asks the node to publish what the view has pending. This works after the mount program died too.
  Use the mount's exact existing state directory: a missing directory fails locally without contacting the node or
  creating lost proof. A missing or damaged journal inside an existing state directory still marks that mount lost.
  `--final` asks a command's last boundary, and success requires its answered `closed: true` report. By default each
  path's outcome is printed; `--json` prints only the service report on stdout, with diagnostics on stderr. Exit 0
  means every path saved and the captured read prefix was released, 1 is failed or unknown, 2 is usage, 3 means the
  node closed/refused the view, and 4 means a path or the boundary was refused (including an unproven read log).
  An answered report is preserved even if its release poll or final closure check fails (exit 1), so unique conflict
  receipts and parked outcomes reach the caller. Exit 1 or 3 may have no JSON report; the exit code remains authoritative. A boundary without an answer is retried
  by the caller, never silently treated as an empty success.
- `qorpera-folder bridge`: on a node host, takes machines' vsock connections and hands them to the folder service's
  Unix socket, naming each machine's CID.
- `qorpera-folder relay`: on the execution host, carries a native host's connection (a Node program, without vsock)
  from its slot's socket to the node's bridge, byte for byte (the node's folder search).
- `qorpera-folder data`: on a company machine, the command `data` (`/usr/local/bin/data` runs it): the company's
  databases as the machine's folder view (company databases slice 8a,
  `deploy/first-node/RUNTIME-COMPANY-DATABASES.md` §9a; `src/data.rs`).
  `data describe [<database>]`, `data apply <database> [--dry-run]`, `data query <database> <question> [name=value ...]`,
  `data query <database> (--sql '<one select>' | --sql - | --sql-file <path>) [name=value ...]`,
  `data change <database> <change> [--dry-run] [name=value ...]`,
  `data rows <database> <table> [--limit N] [--offset N] [--order col[:asc|:desc]]`, and
  `data changes <database>` do what the agents' data tools do, with an agent's limits. `--help`/`-h` prints usage on
  stdout (exit 0). A value is text; `name:=<JSON>` accepts any JSON value (numbers, booleans, `null`, arrays and objects
  for `jsonb`/SQL arrays/`pgvector`), and `--params-json <obj>` / `--params-file <path>` supply a JSON parameter object
  (overridable by positional `name=value` args). `--format json|table|csv|tsv|ndjson` selects output formatting (default
  one line of JSON). It reads the boot's view from `/run/qorpera-folder/view.json` (root's: the machine gets no new
  secret), says hello to the node's folder service in the `data` role (protocol 5; a mount keeps saying protocol 4,
  so a node from before the role still serves every mount), sends the call and prints the store's answer. When the store
  asks for a file's text, the command reads it under `/company` and sends it by its hash, so nothing it sends is trusted
  for more; a file written a moment ago is used once it is saved to the folder, and the command asks again for 10 s. Exit
  0 is an answer, 1 a refusal (its words on standard error), 2 a command line it cannot read, 3 the databases cannot be
  reached from this machine now (no `/company`, no answer from the node, or the store) or the answer could not be
  printed (a reader that left, a full disk): an apply or a change may then have run, and its words say so. Exit 1 always
  means nothing ran. A round of texts leaves room for the pass the node adds to the call. It holds no lock, mounts
  nothing and writes nothing on the machine. `--view-file`, `--root` and `--connect` before the verb name another
  view file, folder and node address (tests).
- `qorpera-folder scan-pack --spec-fd <fd> [--exclude-idx <path> ...] [--exclude-oids-fd <fd>]` and
  `qorpera-folder scan-pack --diff-idx <path> [--exclude-idx <path> ...] [--exclude-oids-fd <fd>]`: on a node host,
  reads a `git cat-file --batch` / `--batch-all-objects --batch --unordered` stream on standard input, scans each
  object against the keyed secret-hash specification JSON read from `--spec-fd` (`>= 3`, never argv or environment),
  and prints one JSON result line on standard output (`{"status":"clean","rebuilt":...}`, `{"status":"secret"}`, or
  `{"status":"unchecked","reason":...}`). `--exclude-idx` (repeatable, native Git `.idx` v2 parser) and
  `--exclude-oids-fd` (`>= 3`, newline-separated 40-hex SHA-1 or 64-hex SHA-256 OIDs) skip already-scanned OIDs during
  incremental pack saves; `--diff-idx <path>` prints only delta OIDs in `<path>` absent from the exclude set. Wired in
  `folder-service` (`git-objects.ts`) with a bounded per-node clean-OID LRU cache keyed strictly by `SecretSet.digest`
  (pack-offset-sorted `cat-file --batch --buffer | scan-pack --spec-fd 3` for small/moderate deltas, and sequential
  `cat-file --batch-all-objects --batch --unordered | scan-pack --spec-fd 3 --exclude-oids-fd 4` for larger overlapping
  deltas). **Safety invariant for OID exclusion:** callers must only skip OIDs already verified clean under the exact
  same `SecretSet.digest`; whenever secret values are added or the key rotates, the digest changes and every object is
  re-scanned. Exit 0 means a result was printed, 1 means invalid specification or I/O failure, and 2 means usage.
- `qorpera-folder scan-stream --spec-fd <fd>`: on a node host, streams raw bytes from standard input in 256 KiB chunks
  with rolling boundary overlap against the keyed secret-hash specification on `--spec-fd` (`>= 3`) off Node's
  `--jitless` event loop, printing the same JSON outcome line (`clean`/`secret`/`unchecked`). Wired in `folder-service`
  (`git-objects.ts`) for all raw `.pack` streams (in parallel with `git index-pack --stdin`) and for plain files and
  loose objects (stored and inflated independently) of at least 64 KiB.
- `qorpera-folder search-worker --storage-root <dir> [--index-mib <N>] [--threads <N>]`: on a node host, persistent
  off-event-loop content-addressed inverted-trigram + linear-time Thompson NFA regex search worker spawned lazily by
  `folder-service` (`src/search.rs`, `src/re.rs`). Reads 4-byte big-endian length-prefixed JSON requests (`syncTree`,
  `patchTree`, `dropTree`, `search`) on stdin (offloading tree ops onto a dedicated worker queue), verifies objects
  under `--storage-root` with `O_NOFOLLOW` and SHA-256 with `SingleFlight` deduplication, budgets `100%` of
  `--index-mib` (default 512, range 1..2048; keyed by `(profile_id, manifest_sha256)`) across arena-packed `CompactTree`
  + `DocInfo` synced views (`50%`, `136 + path length` bytes/entry, managed by caller lifetime and
  `SEARCH_WAIT_MS`-bounded FIFO back-pressure with single-pass `O(N + K)` `patchTree` merges), a globally shared
  delta-varint inverted trigram index (`15%`, generation-checked across concurrent searches), sharded LRU trigram
  filters (`15%`), and verified manifests/chunks (`20%`, dynamic 4/2/1 shard sizing >= 4 MiB + local active-chunk reuse),
  prefetches cold batches across bounded parallel threads, supports `!pattern` exclude globs, quantifier counts up to
  64, and inline `(?i)`/`(?m)` flags, executes concurrent searches across `--threads` worker threads (default 4,
  range 1..32), preserves exact `reads` provenance on warm skips, and exits 0 cleanly on stdin EOF.

Design, protocol and rollout: `deploy/first-node/RUNTIME-FOLDER-SERVICE.md`. The node side of the protocol is
`packages/object-gateway/src/folder-service/`.

Writable mounts on protocol 3 log each file open (including cached and empty files) and each non-root directory open before FUSE
answers it, with the version and authority receipt the mount showed. A failed append returns EIO. `src/reads.rs`
keeps one UUID and consecutive sequence in the private state folder via a persistent `O_APPEND` file descriptor
(checking `lstat` inode/size for external compaction or appends) and syncs durably on `hand_over`, `publish`,
`Released` markers, and drop (since `/run` sits in RAM and page cache survives a daemon crash). A fixed lock file excludes
mount threads and separate publishers across processes. The journal lock covers the same-connection `I`/`i` exchange
and every subsequent mutation's send, so every earlier completed open is taken before any save derived from it.

Each connection sends only the reads beyond both its own `taken` watermark and the journal's released prefix. A new
connection with more than 64 such reads first sends none, to learn from the answer what the service already holds. It
sends an initial intake even when empty, then skips empty intakes unless the journal becomes lost. Batches jump
directly to their consecutive suffix. `taken` is only service memory: after a service restart
the answer is 0 and every retained entry is sent again. Only a synced `released` marker permits
forgetting a prefix; compaction replaces the journal while preserving the lock inode. After an ordinary `P`, an empty
`I` polls the released watermark before reporting success, including no-write boundaries. A torn unanswered final
append is trimmed, but a missing or damaged journal is permanently marked lost and sent as `lost: true` after each
reconnect. No later boundary can rehabilitate that mount. A fresh mount needs a new empty state folder; restarting
its program keeps the old one. `/run` survives program and service restarts, not a VM restart.

For desktop view changes (F3 4c-3), keep one explicit `--state-dir` across atomic replacements of `--view-file`,
restarts and publisher calls. A private `view.json` beside the journal records the last accepted credentials. The
next hello proves that old view before checkpointing its successor; a crash between the primary file's replacement
and hello therefore retains the proof needed to move pending work. The node accepts only a same-company,
same-machine desktop transfer. Open handles, conflict bases and unreleased reads stay; every connection belongs to
one accepted epoch, so old replies and refusals cannot enter or close its successor. A closed desktop enters a fixed
one-minute grace awaiting an accepted successor, then exits 3. A bad replacement does not extend that grace.

The daemon holds a fixed private `daemon.lock` for its entire lifetime, before any state or connection mutation.
A publisher that finds it busy leaves open writers alone, even if all service streams disconnected. A publisher
that acquires it holds the lock through its authenticated `abandon` hello and boundary, excluding a daemon restart
while orphan handles are abandoned back to their last fixed saves. A writable mount sends the same request once, on
one IO hello after its feed accepts the view and before it serves a file, so what a program before it on the same
state left open (one systemd restarted after a crash) goes back too; no later hello of its own carries it.
Protocol-3 handles survive stream loss; only this explicit request abandons them. A publisher never creates missing
state or lock files. The service fences and
drains admitted old work before moving pending state, keeps a closed desktop for its fixed minute, restages files
under the successor's upload scope, and replays any unanswered commit with its original actor and operation key.
The office helper and live activation remain separate slices of `RUNTIME-FOLDER-COMPANY-MACHINES.md`.

The mount speaks protocol 4 (folder links LK4, `deploy/first-node/RUNTIME-FOLDER-LINKS.md`), so the company folder
holds links. `readlink` reads the target with `R` at the link's version and logs it as a read, as an open is; the
kernel caches no target (`FUSE_CACHE_SYMLINKS` stays off), so every readlink is logged. `symlink` keeps the target
exactly as written and refuses one that is not UTF-8 (`EINVAL`). `link` (a hard link) logs a read of the source at the
version shown and sends `J` with it; the new name is an inode of its own with one link, so the names are never joined.
A link shows as `l` with mode `0777`; `chmod` and `touch -h` on one change nothing. `mknod`, `mkfifo` and a socket's
bind stay `EPERM`.

Git on the mount (F3 step 5d; `RUNTIME-COMPANY-FOLDER.md` §6, `RUNTIME-FOLDER-CODING-MACHINES.md`). In a code area's
`code/<owner>/<name>/repo.git`, the session's own git files (`config`, `hooks/**`, `info/**` and each worktree's
`config.worktree`) live on the machine's disk under `--local-dir` (default `<state-dir>/local`, `src/local.rs`): seeded
from the published copy when first used, never published, so a hook one session writes runs in that session alone.
The company's code host keeps none of them on its disk: its `code_host` view (the node says so in its hello answer)
writes and publishes the copies the sessions seed theirs from. It writes the other shared files no lease guards
(`HEAD`, the probe files `git init` makes) as plain files too, so `git init` makes a new `repo.git` there; a ref,
`packed-refs` (and the `packed-refs.new` `git pack-refs` renames onto it), `shallow` and a ref's log change under their
lease for it, as for a session. A new `repo.git` reaches the folder at a boundary before its first ref's lease
publishes (the core makes only the folders below `repo.git`).
Cache folders in a worker's worktree (`node_modules`, `target`, `dist`, `build` and the rest of `src/git.rs`'s list)
live there too, kept out of the company folder. The program reads the worktree's index (`src/index.rs`) each time git
renames a new one into place; a name the index holds as a folder leaves that worktree's list for good
(`src/cache.rs`, kept in `local/cache-left.jsonl`), and its files move into the mount as pending files (its links as
the folder's links), each file written as a draft: in the folder only once its close lands it. A move
that fails is tried again every few seconds and at the worktree's next index, after a restart too; until none is left,
`<state-dir>/caches.moving` is there and `publish` refuses. Under
`repo.git`, objects aside, every lookup asks the node (no kernel cache), and an exclusive create of a ref's,
`packed-refs`' or `shallow`'s lock drops what the kernel holds of that file, its log and `packed-refs`, so git reads the
versions the node's lease answered with; under `packed-refs`' lock the mount also forgets its listings of `refs/` and
the folders below it, as git then walks the loose refs, which the node read the feed for (`src/mount/on_disk.rs`).
`objects/info/alternates` and changing an object's times answer EPERM. The lock protocol itself (the lease on a lock's
create, the publish on its rename or removal) is the folder service's
(`packages/object-gateway/src/folder-service/git.ts`).

The machine's caches (`deploy/first-node/RUNTIME-FOLDER-MACHINE-CACHES.md`) live in `<local-dir>/caches`, or, given
`--cache-dir <dir>`, in `<dir>/caches`, shared by every mount on the machine given that folder. Its starter makes the
folder: an absolute path of at most 80 bytes, a folder (not a link) only the mounting account can use, neither inside
the local folder nor holding it. The program never makes it; a writable mount given one it cannot use exits 1 with a
line starting `qorpera-folder: FOLDER_CACHE_DIR_UNUSABLE: <dir>:`. Every mount sharing it runs as the same account.
Each mount takes what it removes off the disk through its own `<dir>/gone/p-…` folder, which it holds locked; one that
starts takes off those no mount holds. A mount sharing the folder keeps the caches of a folder its own view has not,
as another view may have made that folder and not published it yet: they go when removing old caches finds the folder
gone ("Removing old caches"). A cache move seals its file for every mount sharing it: each handle that changes a cache
file's bytes holds a shared lock on it, which the seal takes exclusively, without waiting; a rename or removal of the
file in another mount waits for the seal, and so do a placed file and its undo. Every check and change of names in the
caches (a create, rename or removal, a cache move and the removal after it) holds an exclusive lock on `<dir>/names`,
so no mount changes a name between another's look and its change. A local file's folder is reached from its area's top
one folder at a time, never through a link, each checked to be the folder the kernel asked of (`ESTALE` if not), and
the change is made in that folder. Up to 64 folders reached lately are held open and used again only while the kernel
names each where the mount's names say (`/proc/self/fd`); one moved, or with a link or another folder in its place,
is walked to again. A local file's mode, size and times change, and a link's target is read, on
the file itself: through the handle the change came with, else by its name checked to be the inode the kernel asked of
(`ESTALE` if not), never through a link (a link's mode is `EOPNOTSUPP`); a create never follows a link (`ELOOP`). A
file on another disk than its area's (one mounted in the folder) is not shown (`EXDEV`). A node folder's rename moves
its caches under an exclusive lock on `<dir>/caches`, which a mount takes before it looks again for caches another
mount may have moved meanwhile, and the mount that moved them tells the others before its reply (`EIO` if one does not
answer).

Cache files have a kernel cache (`src/mount/kernel.rs`, the plan's "The kernel cache"): names, absent names and
attributes for `--ttl-seconds` (a cache top's while the feed is up), and the pages of a read-only open of a file as
this mount last opened it. A mount's own changes the kernel did not see raise its epoch. Every other mount on the
cache folder listens on `<dir>/programs/<pid>.<nonce>`, and each change is told to all of them before its reply; a
told mount drops the inode's attributes, raises its epoch for a name its kernel may hold, and answers, then drops the
pages on another thread. A mount keeps a table of the names in local folders it handed its kernel (lookups found and
absent, its own renames and removals; a create hands the kernel no name or attributes to keep, so the open asks for
them again), each from before the disk read until 60 seconds past the time-out it
handed; a cache top's name always raises the epoch. The table holds at most 100 000 names (about 4.3 MB); full, it
lets go of the expired ones, or of all of them with an epoch. `QORPERA_FOLDER_TEST_NAMES=<n>` makes it smaller and
`QORPERA_FOLDER_TEST_SLOW_LOOKUP=<name>` holds a lookup of that name for 300 ms after its disk read, in tests. The
program uses the kernel cache only when the kernel granted `FUSE_AUTO_INVAL_DATA` and has the epoch
notify (FUSE 7.44), on a writable mount whose cache folder changes a file's times at each write; otherwise, and for
good after a notify fails, a told change comes late or a mount no longer hears the others, it runs without (zero
time-outs for cache tops, and for every cache name on a shared cache folder), and drops all it handed the kernel. Its
log says `qorpera-folder: kernel cache on` or `kernel cache off: <why>`. `QORPERA_FOLDER_TEST_KERNEL_OFF=<why>` turns
it off in tests. A mapping in another mount sees a change shortly after it (the page drop), not at once.

At its end (the view's close, a SIGTERM, a fall-back that exits, or the kernel ending the session; with or without the
kernel cache) the program first refuses every request (`EIO`, before any lock), then has the kernel drop the attributes
and pages of every inode ever opened through the mount (each open, of a file or a folder, and each create notes its
inode, then checks again before its reply), on a thread of its own while its loops go on answering, for at most 15
seconds; then it unmounts and exits. Its log says `qorpera-folder: closing: dropped the kernel's pages of <n> files in
<ms> ms`. A process holding the view then reads, stats and opens nothing more through the fds it holds, and a
mapping's next touch gets `SIGBUS`. A page a process pinned before the end stays its own, a shared mapping's pages not
written back are lost (`msync` and `fsync` give `EIO`), and a folder or file held without an open (a working folder,
an `O_PATH` fd) keeps its attributes until their time-out. A SIGKILL before the drop is done ends the session with the
pages not yet dropped still held. The end has one owner, its first caller; a second waits for its drop (at most the
same 15 seconds), so neither unmounts nor exits before it is done. A create answered after the drop opens nothing: its
open asks for the attributes, and is refused. A hard link of a cache file answered after it hands a fd held on the
file no attributes either: its next stat asks, and is refused. In tests, `QORPERA_FOLDER_TEST_CLOSE_GATE=<path>` holds
the drop, once done, until that file exists, and `QORPERA_FOLDER_TEST_LATE_CREATE=<name>` holds a create of that name,
or a link to it, after its check, until the drop is done.

Tests run in the pinned Rust image on the node 2 test machine (`node scripts/run-on-node.mjs changed`, step
`folder-program`); the FUSE tests need `QORPERA_FOLDER_FUSE_TESTS=1`, root and `/dev/fuse`. Release builds:
`node scripts/build-folder-program.mjs --out <file>`. Build output never goes in this folder (`CARGO_TARGET_DIR`).
