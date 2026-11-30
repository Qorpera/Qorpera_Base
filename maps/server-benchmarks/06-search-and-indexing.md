# 06 — Search & Indexing Metrics

Covers `crates/qorpera-folder/src/search.rs`, `re.rs`, `packages/object-gateway/src/folder-service/search*.ts`, `regex.ts`, `cloud-folder-search-tool.ts`, `cloud-skill-tools.ts`, and `prove-s4-folder-search.mjs`.

## 1. Rust Search Worker (`qorpera-folder search-worker` & `search-native.ts`)

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| ReDoS linear-time SLO (`205,000` `a`'s) | Node-level `(a\|aa)*(a*)*b`, `^(a+)+$`, `(x+x+)+y`: **`< 3,000 ms`**; end-to-end turn (`200,000` `a`'s): **`< 15,000 ms`** | Speed / Reliability | `scripts/prove-s4-folder-search.mjs:1360-1367,1581-1598` |
| Worker memory & threads | `--index-mib = 512` (`1..2048 MiB`), `--threads = 4` (`1..32`); budget split: `50%` CompactTree+DocInfo (`136 B + path len`/entry), `15%` inverted trigram postings, `15%` sharded LRU Bloom filters (`16` shards), `20%` verified chunks/manifests (`>= 4 MiB` shards) | Capacity | `crates/qorpera-folder/src/main.rs:597-604`, `search.rs:2122-2133`, `search-native.ts:10-24` |
| Inverted index vs. Bloom degradation | `SMALL_FILE_COLLECT = 16 KiB`, `MEDIUM_FILE_LIMIT = 1 MiB` (raised from `256 KiB`), `MAX_INVERTED_TRIGRAMS_PER_DOC = 16,384`, Bloom `32 KiB` (`262,144` bits), falls back to `MatchAll` `> 90%` fill; `SMALL_EXACT_TRIGRAM_LIMIT = 32`; `512`-entry stack inline pre-dedup + `64`-entry LRU `regex_cache` + streaming in-place varint posting intersection + Jump-to-Match ASCII scanner | Speed / Capacity | `crates/qorpera-folder/src/search.rs:32-34,412-442,620`, `re.rs` |
| Prefetch, compaction & delta merge | `PREFETCH_BATCH = 256` (`<= 8 MiB`/file, `<= 16 MiB`/batch, `4` threads, skips if `< 25 ms` left); doc-id compact `> entries*2.max(1024)`; delta merge `(base/4).max(256 KiB)`; `SYNC_CHUNK = 2,048` entries, `DELTA_COPY = 4,096` | Speed | `crates/qorpera-folder/src/search.rs:985,1606,3840`, `search-native.ts:18-24` |
| Thompson NFA regex bounds (`re.rs`) | `MAX_PATTERN = 16 KiB`, `MAX_NESTING = 64`, `MAX_QUANTIFIER = 64`, `MAX_NFA_INSTS = 2048` (JS fallback max quantifiers `16`); no lookaround/backrefs/`\p{...}`/`(?s)` | Reliability / Capability | `crates/qorpera-folder/src/re.rs:8-15`, `folder-service/regex.ts:61` |
| Page, snippet & frame limits | `MAX_MANIFEST = 32 KiB`, `HITS_BYTES = 6 KiB` (v1), `SHOWN_BYTES = 26 KiB` (v2), `HIT_CHARS = 200`, `READS_PER_ANSWER = 4,000`, `READS_BYTES = 1 MiB`, `BINARY_PROBE = 8 KiB`, `PIECE = 4 MiB` (`256 KiB` regex), `LONGEST_LINE = 1 MiB`, `MAX_FRAME = 64 MiB` | Capacity | `crates/qorpera-folder/src/search.rs:17-38`, `search-native.ts:16` |
| Native worker timeouts & concurrency | `SEARCH_RUNNING_NATIVE = 16`, `SEARCH_WAITING = 32`, `SEARCH_WAIT_MS = 20 s`, `FRAME_TIMEOUT = 60 s`, `STOP_KILL = 2 s`, `SEARCH_PATHS = 1,500,000` (~1 GiB), `ViewTree MAX_DELTAS = 512` (splices @ 1024) | Capacity / Speed | `packages/object-gateway/src/folder-service/service.ts:220-236`, `search-native.ts:12-24`, `view-tree.ts` |

## 2. Folder-Service JS Fallback & Agent/Member Search Tools

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| Folder-service JS search slice | `SEARCH_SLICE_MS = 2,000 ms`, `TURN_MS = 10 ms`, `SEARCH_RUNNING = 4`, `AHEAD = 8`, `FOLD_BUDGET = 4096` | Speed / Capacity | `packages/object-gateway/src/folder-service/search.ts:31-57`, `service.ts:220` |
| Protocol & `cloud-folder-search-tool` | `MAX_QUERY = 256` chars, `MAX_CONTEXT = 5` lines, `MAX_PAYLOAD = 2 MiB`, `HELLO_MS = 10 m`, `PAGE_MS = 60 s`, `CALL_PAGES = 6`, `CALL_MS = 10 s`, `CALL_FILL = 20 KiB`, `MAX_RELEASED = 10,000`, `MAX_TARGET = 4095 B`; `prove-s4` paging guard `< 60` pages | Speed / Capacity | `protocol.ts:472-473`, `cloud-folder-search-tool.ts:41-69,133`, `prove-s4-folder-search.mjs:1562` |
| Member folder search (`cloud-member-folder`) | `SEARCH = 50` results, `SEARCH_QUERY = 200` chars (max `8` words) | Capacity | `packages/cloud-client/src/cloud-member-folder.ts:27,1003` |
| Skill, memory & mail search bounds | Skills: `1..50` (def `20`), `SEARCH_MAX_FILES = 400`, conc `16`, query `<= 512 B`; Memory recall: `20` (`<= 50`), conc `8`; Mail `find_mail`: `1..50`, `waitSeconds 0..120` (poll `3 s`) | Capacity / Speed | `cloud-skill-tools.ts:64-82`, `cloud-memory-tools.ts:52-68`, `cloud-event-tools.ts:100-102` |

## Branch Measured Results (30 Nov 2026)

| Benchmark | Pre-`#2535` (`b7539e1855`) | `origin/master` (`7cabf4ca9e`) | Neon HEAD | Neon vs Pre-`#2535` | Source |
| --- | --- | --- | --- | --- | --- |
| `folder_search_text_fit_600_hits_x20` (TS binary fit) | `1082.57 ms` | `28.52 ms` | `36.96 ms` (`31,334 B`) | **29.29x** | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `packages/runtime/src/cloud-folder-search-tool.ts` |
| `qorpera-folder` `sync_and_cold_search` (`200 x 8 KiB`, `--release`) | `7.34 ms` | `6.62 ms` | `2.55 ms` | **2.88x** (**2.60x** vs Hydrogen) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `crates/qorpera-folder/tests/bench.rs` |
| `qorpera-folder` `warm_200_substr` (`--release`) | `73.72 ms` (`2,713 QPS`) | `67.66 ms` (`2,956 QPS`) | `11.54 ms` (`17,325 QPS`) | **6.39x** (**5.86x** vs Hydrogen) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `crates/qorpera-folder/src/search.rs` |
| `qorpera-folder` `warm_100_regex` (`--release`) | `42.79 ms` (`2,337 QPS`) | `38.92 ms` (`2,569 QPS`) | `4.14 ms` (`24,170 QPS`) | **10.34x** (**9.41x** vs Hydrogen) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `crates/qorpera-folder/src/search.rs` |
| `qorpera-folder` `large_sparse_20x10mb` substr / regex (`--release`) | `577.55 ms` / `352.56 ms` | `523.21 ms` / `301.83 ms` | `88.39 ms` / `84.13 ms` | **6.53x** / **4.19x** | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `crates/qorpera-folder/src/search.rs` |
