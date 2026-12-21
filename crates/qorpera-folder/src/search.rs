use crate::re::{
	find_subslice_ascii_icase, fold_char_utf8_len, fold_text, trigrams_of_bytes, PatternError, Regex, TrigramQuery,
};
use memchr::memmem::Finder;
use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs::OpenOptions;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, BufWriter, ErrorKind, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

static SEARCH_HASH_SEED: OnceLock<u64> = OnceLock::new();

#[derive(Clone, Default)]
struct FastSearchBuildHasher;

struct FastSearchHasher {
	state: u64,
}

impl BuildHasher for FastSearchBuildHasher {
	type Hasher = FastSearchHasher;

	#[inline]
	fn build_hasher(&self) -> Self::Hasher {
		let seed = *SEARCH_HASH_SEED.get_or_init(|| {
			use std::collections::hash_map::RandomState;
			let mut h = RandomState::new().build_hasher();
			h.write_u64(0x9e37_79b9_7f4a_7c15);
			h.finish()
		});
		FastSearchHasher { state: seed }
	}
}

impl Hasher for FastSearchHasher {
	#[inline]
	fn write_u32(&mut self, i: u32) {
		let x = (self.state ^ u64::from(i)).wrapping_mul(0x517c_c1b7_2722_0a95);
		self.state = x ^ (x >> 32);
	}

	#[inline]
	fn write(&mut self, bytes: &[u8]) {
		let mut s = self.state;
		let mut chunks = bytes.chunks_exact(8);
		for chunk in &mut chunks {
			let v = u64::from_ne_bytes(chunk.try_into().unwrap());
			s = (s ^ v).wrapping_mul(0x517c_c1b7_2722_0a95);
		}
		for &b in chunks.remainder() {
			s = (s ^ u64::from(b)).wrapping_mul(0x100_0000_01b3);
		}
		self.state = s ^ (s >> 32);
	}

	#[inline]
	fn finish(&self) -> u64 {
		self.state
	}
}

pub const CHUNK_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHUNKS: usize = 64;
const MAX_MANIFEST_BYTES: usize = 32 * 1024;
pub const HITS_BYTES: usize = 6 * 1024;
pub const SHOWN_BYTES: usize = 26 * 1024;
const HIT_CHARS: usize = 200;
pub const READS_PER_ANSWER: usize = 4_000;
pub const READS_BYTES: usize = 1024 * 1024;
const BINARY_PROBE: usize = 8 * 1024;
pub const DEFAULT_PIECE_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_REGEX_PIECE_BYTES: usize = 256 * 1024;
pub const DEFAULT_LONGEST_LINE: usize = 1024 * 1024;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
const INDEX_SHARDS: usize = 16;
const SMALL_EXACT_TRIGRAM_LIMIT: usize = 32;
const SMALL_FILE_COLLECT_LIMIT: u64 = 16 * 1024;
const MEDIUM_FILE_LIMIT: u64 = 1024 * 1024;
const MAX_INVERTED_TRIGRAMS_PER_DOC: usize = 16_384;
const PREFETCH_BATCH_SIZE: usize = 256;
const PREFETCH_MAX_FILE_BYTES: u64 = (CHUNK_BYTES as u64) * 2;
const PREFETCH_MAX_BATCH_BYTES: u64 = 16 * 1024 * 1024;
const PREFETCH_THREADS: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct ObjectKey {
	profile_uuid: [u8; 16],
	sha256: [u8; 32],
}

fn parse_hex_sha256(hex: &str) -> Option<[u8; 32]> {
	let bytes = hex.as_bytes();
	if bytes.len() != 64 {
		return None;
	}
	let mut out = [0u8; 32];
	for i in 0..32 {
		let hi = hex_nibble(bytes[i * 2])?;
		let lo = hex_nibble(bytes[i * 2 + 1])?;
		out[i] = (hi << 4) | lo;
	}
	Some(out)
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
	match b {
		b'0'..=b'9' => Some(b - b'0'),
		b'a'..=b'f' => Some(b - b'a' + 10),
		_ => None,
	}
}

const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";

fn hex_encode_32(bytes: &[u8; 32]) -> String {
	let mut out = [0u8; 64];
	for i in 0..32 {
		out[i * 2] = HEX_CHARS[(bytes[i] >> 4) as usize];
		out[i * 2 + 1] = HEX_CHARS[(bytes[i] & 0x0f) as usize];
	}
	String::from_utf8(out.to_vec()).unwrap()
}

fn format_uuid(bytes: &[u8; 16]) -> String {
	let mut out = [0u8; 36];
	let mut oi = 0usize;
	for (i, &b) in bytes.iter().enumerate() {
		if matches!(i, 4 | 6 | 8 | 10) {
			out[oi] = b'-';
			oi += 1;
		}
		out[oi] = HEX_CHARS[(b >> 4) as usize];
		out[oi + 1] = HEX_CHARS[(b & 0x0f) as usize];
		oi += 2;
	}
	String::from_utf8(out.to_vec()).unwrap()
}

fn parse_uuid(s: &str) -> Option<[u8; 16]> {
	let b = s.as_bytes();
	if b.len() != 36 {
		return None;
	}
	if b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
		return None;
	}
	if !(b'1'..=b'8').contains(&b[14]) || !matches!(b[19], b'8' | b'9' | b'a' | b'b') {
		return None;
	}
	let mut out = [0u8; 16];
	let mut oi = 0usize;
	let mut i = 0usize;
	while i < 36 {
		if matches!(i, 8 | 13 | 18 | 23) {
			i += 1;
			continue;
		}
		let hi = hex_nibble(b[i])?;
		let lo = hex_nibble(b[i + 1])?;
		out[oi] = (hi << 4) | lo;
		oi += 1;
		i += 2;
	}
	Some(out)
}

pub fn is_uuid(s: &str) -> bool {
	parse_uuid(s).is_some()
}

#[inline]
fn shard_of(key: &ObjectKey) -> usize {
	let a = u64::from_le_bytes(key.sha256[0..8].try_into().unwrap());
	let b = u64::from_le_bytes(key.profile_uuid[0..8].try_into().unwrap());
	((a ^ b.rotate_left(17)) as usize) & (INDEX_SHARDS - 1)
}

struct LruNode<K, V> {
	key: K,
	val: V,
	cost: usize,
	prev: usize,
	next: usize,
}

struct LruShard<K, V> {
	map: HashMap<K, usize, FastSearchBuildHasher>,
	nodes: Vec<Option<LruNode<K, V>>>,
	free: Vec<usize>,
	head: usize,
	tail: usize,
	bytes: usize,
	max_bytes: usize,
}

const NIL: usize = usize::MAX;

impl<K: Eq + std::hash::Hash + Clone, V: Clone> LruShard<K, V> {
	fn new(max_bytes: usize) -> Self {
		Self {
			map: HashMap::with_hasher(FastSearchBuildHasher),
			nodes: Vec::new(),
			free: Vec::new(),
			head: NIL,
			tail: NIL,
			bytes: 0,
			max_bytes,
		}
	}

	fn get(&mut self, key: &K) -> Option<V> {
		let &idx = self.map.get(key)?;
		self.move_to_front(idx);
		self.nodes[idx].as_ref().map(|n| n.val.clone())
	}

	fn get_with<R>(&mut self, key: &K, f: impl FnOnce(&V) -> R) -> Option<R> {
		let &idx = self.map.get(key)?;
		self.move_to_front(idx);
		self.nodes[idx].as_ref().map(|n| f(&n.val))
	}

	fn insert(&mut self, key: K, val: V, cost: usize) {
		if cost > self.max_bytes {
			return;
		}
		if let Some(&idx) = self.map.get(&key) {
			if let Some(node) = self.nodes[idx].as_mut() {
				self.bytes = self.bytes.saturating_sub(node.cost);
				node.val = val;
				node.cost = cost;
				self.bytes += cost;
			}
			self.move_to_front(idx);
		} else {
			let idx = match self.free.pop() {
				Some(slot) => slot,
				None => {
					self.nodes.push(None);
					self.nodes.len() - 1
				}
			};
			let old_head = self.head;
			self.nodes[idx] = Some(LruNode { key: key.clone(), val, cost, prev: NIL, next: old_head });
			if old_head != NIL {
				self.nodes[old_head].as_mut().unwrap().prev = idx;
			} else {
				self.tail = idx;
			}
			self.head = idx;
			self.map.insert(key, idx);
			self.bytes += cost;
		}
		while self.bytes > self.max_bytes && self.tail != NIL {
			self.evict_tail();
		}
	}

	fn move_to_front(&mut self, idx: usize) {
		if self.head == idx {
			return;
		}
		let (prev, next) = {
			let n = self.nodes[idx].as_ref().unwrap();
			(n.prev, n.next)
		};
		if prev != NIL {
			self.nodes[prev].as_mut().unwrap().next = next;
		}
		if next != NIL {
			self.nodes[next].as_mut().unwrap().prev = prev;
		} else {
			self.tail = prev;
		}
		let old_head = self.head;
		{
			let n = self.nodes[idx].as_mut().unwrap();
			n.prev = NIL;
			n.next = old_head;
		}
		if old_head != NIL {
			self.nodes[old_head].as_mut().unwrap().prev = idx;
		} else {
			self.tail = idx;
		}
		self.head = idx;
	}

	fn evict_tail(&mut self) {
		let idx = self.tail;
		if idx == NIL {
			return;
		}
		let node = self.nodes[idx].take().unwrap();
		self.map.remove(&node.key);
		self.bytes = self.bytes.saturating_sub(node.cost);
		self.tail = node.prev;
		if self.tail != NIL {
			self.nodes[self.tail].as_mut().unwrap().next = NIL;
		} else {
			self.head = NIL;
		}
		self.free.push(idx);
	}
}

struct ShardedLru<K, V> {
	shards: Vec<Mutex<LruShard<K, V>>>,
	mask: usize,
}

impl<K: Eq + std::hash::Hash + Clone, V: Clone> ShardedLru<K, V> {
	fn new(total_bytes: usize) -> Self {
		Self::with_shards(total_bytes, INDEX_SHARDS)
	}

	fn with_shards(total_bytes: usize, shard_count: usize) -> Self {
		let count = shard_count.max(1).next_power_of_two();
		let per_shard = (total_bytes / count).max(4096);
		let mut shards = Vec::with_capacity(count);
		for _ in 0..count {
			shards.push(Mutex::new(LruShard::new(per_shard)));
		}
		Self { shards, mask: count - 1 }
	}

	fn get(&self, shard: usize, key: &K) -> Option<V> {
		self.shards[shard & self.mask].lock().unwrap().get(key)
	}

	fn get_with<R>(&self, shard: usize, key: &K, f: impl FnOnce(&V) -> R) -> Option<R> {
		self.shards[shard & self.mask].lock().unwrap().get_with(key, f)
	}

	fn contains_key(&self, shard: usize, key: &K) -> bool {
		self.shards[shard & self.mask].lock().unwrap().map.contains_key(key)
	}

	fn insert(&self, shard: usize, key: K, val: V, cost: usize) {
		self.shards[shard & self.mask].lock().unwrap().insert(key, val, cost);
	}

	#[cfg(test)]
	fn total_bytes(&self) -> usize {
		self.shards.iter().map(|s| s.lock().unwrap().bytes).sum()
	}

	#[cfg(test)]
	fn total_entries(&self) -> usize {
		self.shards.iter().map(|s| s.lock().unwrap().map.len()).sum()
	}
}

#[inline]
fn trigram_hashes(t: u32) -> (u32, u32) {
	let mut h1 = t.wrapping_mul(0x9e37_79b1);
	h1 ^= h1 >> 16;
	h1 = h1.wrapping_mul(0x7feb_352d);
	h1 ^= h1 >> 15;
	let mut h2 = (t ^ 0x5a5a_a5a5).wrapping_mul(0x85eb_ca6b);
	h2 ^= h2 >> 13;
	h2 = h2.wrapping_mul(0xc2b2_ae35);
	h2 ^= h2 >> 16;
	(h1, h2 | 1)
}

#[derive(Debug, Clone)]
enum CompiledTrigramQuery {
	All,
	Exact { tri: u32, h1: u32, h2: u32 },
	And(Vec<CompiledTrigramQuery>),
	Or(Vec<CompiledTrigramQuery>),
}

impl CompiledTrigramQuery {
	fn from_query(q: &TrigramQuery) -> Self {
		match q {
			TrigramQuery::All => Self::All,
			TrigramQuery::Exact(tri) => {
				let (h1, h2) = trigram_hashes(*tri);
				Self::Exact { tri: *tri, h1, h2 }
			}
			TrigramQuery::And(xs) => Self::And(xs.iter().map(Self::from_query).collect()),
			TrigramQuery::Or(xs) => Self::Or(xs.iter().map(Self::from_query).collect()),
		}
	}

	fn matches_sorted_trigrams(&self, tris: &[u32]) -> bool {
		match self {
			Self::All => true,
			Self::Exact { tri, .. } => tris.binary_search(tri).is_ok(),
			Self::And(xs) => xs.iter().all(|c| c.matches_sorted_trigrams(tris)),
			Self::Or(xs) => xs.iter().any(|c| c.matches_sorted_trigrams(tris)),
		}
	}
}

#[derive(Clone)]
enum TrigramFilter {
	Empty,
	Exact(Arc<[u32]>),
	Bloom(Arc<[u64]>),
	MatchAll,
}

impl TrigramFilter {
	fn heap_bytes(&self) -> usize {
		match self {
			Self::Empty | Self::MatchAll => 0,
			Self::Exact(xs) => xs.len() * 4,
			Self::Bloom(words) => words.len() * 8,
		}
	}

	#[inline]
	fn has_trigram(&self, tri: u32, h1: u32, h2: u32) -> bool {
		match self {
			Self::Empty => false,
			Self::MatchAll => true,
			Self::Exact(xs) => xs.binary_search(&tri).is_ok(),
			Self::Bloom(words) => {
				let mask = ((words.len() * 64) - 1) as u32;
				let b0 = h1 & mask;
				if ((words[(b0 >> 6) as usize] >> (b0 & 63)) & 1) == 0 {
					return false;
				}
				let b1 = h1.wrapping_add(h2) & mask;
				if ((words[(b1 >> 6) as usize] >> (b1 & 63)) & 1) == 0 {
					return false;
				}
				let b2 = h1.wrapping_add(h2.wrapping_mul(2)) & mask;
				((words[(b2 >> 6) as usize] >> (b2 & 63)) & 1) != 0
			}
		}
	}

	fn might_match(&self, q: &CompiledTrigramQuery) -> bool {
		match q {
			CompiledTrigramQuery::All => true,
			CompiledTrigramQuery::Exact { tri, h1, h2 } => self.has_trigram(*tri, *h1, *h2),
			CompiledTrigramQuery::And(xs) => xs.iter().all(|c| self.might_match(c)),
			CompiledTrigramQuery::Or(xs) => xs.iter().any(|c| self.might_match(c)),
		}
	}
}

enum BuilderMode {
	Collect(Vec<u32>),
	Bloom(Vec<u64>),
}

struct TrigramBuilder {
	mode: BuilderMode,
	file_bytes: u64,
	last2: [u8; 2],
	have: usize,
	utf8_tail: [u8; 4],
	utf8_tail_len: u8,
	cur_line_bytes: u64,
	max_line_bytes: u64,
	long_lines_1m: u32,
}

impl TrigramBuilder {
	fn new(file_bytes: u64) -> Self {
		let mode = if file_bytes <= MEDIUM_FILE_LIMIT {
			BuilderMode::Collect(Vec::with_capacity((file_bytes as usize).min(4096)))
		} else {
			BuilderMode::Bloom(vec![0u64; 262_144 / 64])
		};
		Self {
			mode,
			file_bytes,
			last2: [0, 0],
			have: 0,
			utf8_tail: [0; 4],
			utf8_tail_len: 0,
			cur_line_bytes: 0,
			max_line_bytes: 0,
			long_lines_1m: 0,
		}
	}

	fn spill_collect_to_bloom(&mut self) {
		if let BuilderMode::Collect(v) = &mut self.mode {
			v.sort_unstable();
			v.dedup();
			if v.len() <= MAX_INVERTED_TRIGRAMS_PER_DOC {
				return;
			}
			let bits = if self.file_bytes <= SMALL_FILE_COLLECT_LIMIT {
				(v.len() * 12).next_power_of_two().clamp(512, 65536)
			} else if self.file_bytes <= MEDIUM_FILE_LIMIT {
				((self.file_bytes as usize) * 4).next_power_of_two().clamp(8192, 65536)
			} else {
				262_144
			};
			let mut words = vec![0u64; bits / 64];
			let mask = (bits - 1) as u32;
			for &tri in v.iter() {
				let (h1, h2) = trigram_hashes(tri);
				let b0 = h1 & mask;
				words[(b0 >> 6) as usize] |= 1u64 << (b0 & 63);
				let b1 = h1.wrapping_add(h2) & mask;
				words[(b1 >> 6) as usize] |= 1u64 << (b1 & 63);
				let b2 = h1.wrapping_add(h2.wrapping_mul(2)) & mask;
				words[(b2 >> 6) as usize] |= 1u64 << (b2 & 63);
			}
			self.mode = BuilderMode::Bloom(words);
		}
	}

	#[inline]
	fn add_tri(&mut self, tri: u32) {
		match &mut self.mode {
			BuilderMode::Collect(v) => {
				v.push(tri);
				if v.len() >= MAX_INVERTED_TRIGRAMS_PER_DOC * 2 {
					self.spill_collect_to_bloom();
				}
			}
			BuilderMode::Bloom(words) => {
				let mask = ((words.len() * 64) - 1) as u32;
				let (h1, h2) = trigram_hashes(tri);
				let b0 = h1 & mask;
				words[(b0 >> 6) as usize] |= 1u64 << (b0 & 63);
				let b1 = h1.wrapping_add(h2) & mask;
				words[(b1 >> 6) as usize] |= 1u64 << (b1 & 63);
				let b2 = h1.wrapping_add(h2.wrapping_mul(2)) & mask;
				words[(b2 >> 6) as usize] |= 1u64 << (b2 & 63);
			}
		}
	}

	fn push_folded_bytes(&mut self, bytes: &[u8]) {
		if bytes.is_empty() {
			return;
		}
		let mut i = 0usize;
		while self.have < 2 && i < bytes.len() {
			self.last2[self.have] = bytes[i];
			self.have += 1;
			i += 1;
		}
		if self.have < 2 || i >= bytes.len() {
			return;
		}
		let mut b0 = self.last2[0];
		let mut b1 = self.last2[1];
		let mut seen = [u32::MAX; 512];
		for &b2 in &bytes[i..] {
			let tri = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
			let slot = (tri.wrapping_mul(0x9e37_79b1) >> 23) as usize & 511;
			if seen[slot] != tri {
				seen[slot] = tri;
				self.add_tri(tri);
			}
			b0 = b1;
			b1 = b2;
		}
		self.last2 = [b0, b1];
	}

	fn push_ascii_folded_bytes(&mut self, bytes: &[u8]) {
		if bytes.is_empty() {
			return;
		}
		let mut i = 0usize;
		while self.have < 2 && i < bytes.len() {
			self.last2[self.have] = bytes[i].to_ascii_lowercase();
			self.have += 1;
			i += 1;
		}
		if self.have < 2 || i >= bytes.len() {
			return;
		}
		let mut b0 = self.last2[0];
		let mut b1 = self.last2[1];
		let mut seen = [u32::MAX; 512];
		for &raw in &bytes[i..] {
			let b2 = raw.to_ascii_lowercase();
			let tri = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
			let slot = (tri.wrapping_mul(0x9e37_79b1) >> 23) as usize & 511;
			if seen[slot] != tri {
				seen[slot] = tri;
				self.add_tri(tri);
			}
			b0 = b1;
			b1 = b2;
		}
		self.last2 = [b0, b1];
	}

	fn push_raw_chunk(&mut self, chunk: &[u8], is_last: bool) {
		let mut start = 0usize;
		for nl in memchr::memchr_iter(b'\n', chunk) {
			let line_len = self.cur_line_bytes + (nl - start) as u64;
			if line_len > self.max_line_bytes {
				self.max_line_bytes = line_len;
			}
			if line_len > DEFAULT_LONGEST_LINE as u64 {
				self.long_lines_1m = self.long_lines_1m.saturating_add(1);
			}
			self.cur_line_bytes = 0;
			start = nl + 1;
		}
		self.cur_line_bytes += (chunk.len() - start) as u64;
		if is_last && self.cur_line_bytes > 0 {
			if self.cur_line_bytes > self.max_line_bytes {
				self.max_line_bytes = self.cur_line_bytes;
			}
			if self.cur_line_bytes > DEFAULT_LONGEST_LINE as u64 {
				self.long_lines_1m = self.long_lines_1m.saturating_add(1);
			}
			self.cur_line_bytes = 0;
		}

		if self.utf8_tail_len == 0 && chunk.is_ascii() {
			self.push_ascii_folded_bytes(chunk);
			return;
		}
		let mut rem = chunk;
		if self.utf8_tail_len > 0 {
			let tail_len = self.utf8_tail_len as usize;
			let lead = self.utf8_tail[0];
			let expected: usize = if lead >= 0xf0 {
				4
			} else if lead >= 0xe0 {
				3
			} else if lead >= 0xc0 {
				2
			} else {
				1
			};
			let need = expected.saturating_sub(tail_len);
			let mut take = 0usize;
			while take < need && take < rem.len() && (rem[take] & 0xc0) == 0x80 {
				take += 1;
			}
			if take == rem.len() && take < need && !is_last {
				self.utf8_tail[tail_len..tail_len + take].copy_from_slice(&rem[..take]);
				self.utf8_tail_len = (tail_len + take) as u8;
				return;
			}
			let mut boundary = [0u8; 4];
			boundary[..tail_len].copy_from_slice(&self.utf8_tail[..tail_len]);
			boundary[tail_len..tail_len + take].copy_from_slice(&rem[..take]);
			self.utf8_tail_len = 0;
			let decoded = String::from_utf8_lossy(&boundary[..tail_len + take]);
			let folded = fold_text(&decoded);
			self.push_folded_bytes(folded.as_bytes());
			rem = &rem[take..];
		}
		if rem.is_empty() {
			return;
		}
		if rem.is_ascii() {
			self.push_ascii_folded_bytes(rem);
			return;
		}
		let cut = if is_last { rem.len() } else { whole_utf8(rem) };
		let head = &rem[..cut];
		if cut < rem.len() {
			let left = rem.len() - cut;
			self.utf8_tail[..left].copy_from_slice(&rem[cut..]);
			self.utf8_tail_len = left as u8;
		}
		if head.is_ascii() {
			self.push_ascii_folded_bytes(head);
		} else {
			let decoded = String::from_utf8_lossy(head);
			let folded = fold_text(&decoded);
			self.push_folded_bytes(folded.as_bytes());
		}
	}

	fn finish(self, meta: ManifestMeta) -> (IndexedEntry, Option<Vec<u32>>) {
		let mut exact_for_inverted: Option<Vec<u32>> = None;
		let filter = match self.mode {
			BuilderMode::Collect(mut v) => {
				if v.is_empty() {
					exact_for_inverted = Some(Vec::new());
					TrigramFilter::Empty
				} else {
					v.sort_unstable();
					v.dedup();
					if v.len() <= SMALL_EXACT_TRIGRAM_LIMIT {
						exact_for_inverted = Some(v.clone());
						TrigramFilter::Exact(Arc::from(v))
					} else {
						let bits = (v.len() * 12).next_power_of_two().clamp(512, 65536);
						let mut words = vec![0u64; bits / 64];
						let mask = (bits - 1) as u32;
						for &tri in &v {
							let (h1, h2) = trigram_hashes(tri);
							let b0 = h1 & mask;
							words[(b0 >> 6) as usize] |= 1u64 << (b0 & 63);
							let b1 = h1.wrapping_add(h2) & mask;
							words[(b1 >> 6) as usize] |= 1u64 << (b1 & 63);
							let b2 = h1.wrapping_add(h2.wrapping_mul(2)) & mask;
							words[(b2 >> 6) as usize] |= 1u64 << (b2 & 63);
						}
						if v.len() <= MAX_INVERTED_TRIGRAMS_PER_DOC {
							exact_for_inverted = Some(v);
						}
						TrigramFilter::Bloom(Arc::from(words))
					}
				}
			}
			BuilderMode::Bloom(words) => {
				let total_bits = words.len() * 64;
				let ones: usize = words.iter().map(|w| w.count_ones() as usize).sum();
				if ones == 0 {
					exact_for_inverted = Some(Vec::new());
					TrigramFilter::Empty
				} else if ones * 10 > total_bits * 9 {
					TrigramFilter::MatchAll
				} else {
					TrigramFilter::Bloom(Arc::from(words))
				}
			}
		};
		(
			IndexedEntry::Text { meta, filter, max_line_bytes: self.max_line_bytes, long_lines_1m: self.long_lines_1m },
			exact_for_inverted,
		)
	}
}

const MEDIA_NONE: u16 = 0;
const MEDIA_EXTRA: u16 = u16::MAX;
const EXTRA_NONE: u32 = u32::MAX;

const FLAG_EXEC: u32 = 1 << 2;
const FLAG_HAS_M_SHA: u32 = 1 << 3;
const FLAG_HAS_F_SHA: u32 = 1 << 4;
const FLAG_GM: u32 = 1 << 7;

struct MediaInternerState {
	by_str: HashMap<Box<str>, u16>,
	next_id: u16,
}

struct MediaInterner {
	inner: Mutex<MediaInternerState>,
}

impl MediaInterner {
	fn new() -> Self {
		Self { inner: Mutex::new(MediaInternerState { by_str: HashMap::new(), next_id: 1 }) }
	}

	fn intern_id(&self, s: &str) -> u16 {
		let mut guard = self.inner.lock().unwrap();
		if let Some(&id) = guard.by_str.get(s) {
			return id;
		}
		if guard.next_id == MEDIA_EXTRA {
			return MEDIA_EXTRA;
		}
		let id = guard.next_id;
		guard.next_id += 1;
		guard.by_str.insert(Box::from(s), id);
		id
	}
}

#[derive(Clone)]
struct ExtraMeta {
	version: Option<Box<str>>,
	target: Option<Box<str>>,
	media: Option<Box<str>>,
}

impl ExtraMeta {
	fn heap_bytes(&self) -> usize {
		self.version.as_deref().map_or(0, |s| s.len() + 16)
			+ self.target.as_deref().map_or(0, |s| s.len() + 16)
			+ self.media.as_deref().map_or(0, |s| s.len() + 16)
	}
}

#[derive(Clone, Copy)]
struct CompactEntry {
	path_off: u32,
	path_len: u32,
	rb: u32,
	flags: u32,
	bytes: u64,
	extra_idx: u32,
	inline_i: u32,
	doc_id: u32,
	version: [u8; 16],
	m_sha: [u8; 32],
	f_sha: [u8; 32],
}

impl CompactEntry {
	#[inline]
	fn kind_code(&self) -> u8 {
		(self.flags & 0b11) as u8
	}

	#[inline]
	fn executable(&self) -> bool {
		(self.flags & FLAG_EXEC) != 0
	}

	#[inline]
	fn has_m_sha(&self) -> bool {
		(self.flags & FLAG_HAS_M_SHA) != 0
	}

	#[inline]
	fn has_f_sha(&self) -> bool {
		(self.flags & FLAG_HAS_F_SHA) != 0
	}

	#[inline]
	fn ver_kind(&self) -> u8 {
		((self.flags >> 5) & 0b11) as u8
	}

	#[inline]
	fn gm(&self) -> bool {
		(self.flags & FLAG_GM) != 0
	}

	#[inline]
	fn media_id(&self) -> u16 {
		(self.flags >> 16) as u16
	}
}

#[derive(Clone)]
struct CompactTree {
	entries: Vec<CompactEntry>,
	paths: Vec<u8>,
	extras: Vec<ExtraMeta>,
	next_doc_id: u32,
}

enum DeltaOp {
	Remove(String),
	Upsert(WorkerEntry),
}

impl DeltaOp {
	fn path(&self) -> &str {
		match self {
			Self::Remove(p) => p.as_str(),
			Self::Upsert(w) => w.p.as_str(),
		}
	}
}

impl CompactTree {
	fn new() -> Self {
		Self { entries: Vec::new(), paths: Vec::new(), extras: Vec::new(), next_doc_id: 0 }
	}

	fn with_capacity(entries_cap: usize, paths_cap: usize) -> Self {
		Self {
			entries: Vec::with_capacity(entries_cap),
			paths: Vec::with_capacity(paths_cap),
			extras: Vec::new(),
			next_doc_id: 0,
		}
	}

	fn from_wire(incoming: &[WorkerEntry], media: &MediaInterner) -> Self {
		let path_bytes: usize = incoming.iter().map(|w| w.p.len()).sum();
		let mut tree = Self::with_capacity(incoming.len(), path_bytes);
		tree.extend_wire(incoming, media);
		tree
	}

	fn extend_wire(&mut self, incoming: &[WorkerEntry], media: &MediaInterner) {
		let extra_paths: usize = incoming.iter().map(|w| w.p.len()).sum();
		self.entries.reserve(incoming.len());
		self.paths.reserve(extra_paths);
		for w in incoming {
			let doc_id = self.next_doc_id;
			self.next_doc_id = self.next_doc_id.checked_add(1).expect("tree doc_id exceeds u32");
			self.push_wire_ref(w, media, doc_id);
		}
	}

	fn push_wire_ref(&mut self, w: &WorkerEntry, media: &MediaInterner, doc_id: u32) {
		let path_off = u32::try_from(self.paths.len()).expect("tree paths exceed 4 GiB");
		let path_len = u32::try_from(w.p.len()).expect("entry path exceeds u32");
		self.paths.extend_from_slice(w.p.as_bytes());
		let kind = w.k.min(2) as u32;
		let mut flags = kind;
		if w.gm {
			flags |= FLAG_GM;
		}
		let mut version = [0u8; 16];
		let mut extra_ver: Option<Box<str>> = None;
		if w.v.is_empty() {
		} else if let Some(uuid) = parse_uuid(&w.v) {
			version = uuid;
			flags |= 1 << 5;
		} else {
			flags |= 2 << 5;
			extra_ver = Some(Box::from(w.v.as_str()));
		}
		let mut m_sha = [0u8; 32];
		let mut f_sha = [0u8; 32];
		let mut bytes = 0u64;
		let mut extra_media: Option<Box<str>> = None;
		let mut extra_target: Option<Box<str>> = None;
		if w.k == 0 {
			bytes = w.b;
			if w.x {
				flags |= FLAG_EXEC;
			}
			if let Some(m) = w.m.as_deref().and_then(parse_hex_sha256) {
				m_sha = m;
				flags |= FLAG_HAS_M_SHA;
			}
			if let Some(f) = w.f.as_deref().and_then(parse_hex_sha256) {
				f_sha = f;
				flags |= FLAG_HAS_F_SHA;
			}
			if let Some(t) = w.t.as_deref() {
				let id = media.intern_id(t);
				flags |= (id as u32) << 16;
				if id == MEDIA_EXTRA {
					extra_media = Some(Box::from(t));
				}
			}
		} else if w.k == 2 {
			if let Some(tg) = w.tg.as_deref() {
				extra_target = Some(Box::from(tg));
			}
		}
		let extra_idx = if extra_ver.is_some() || extra_target.is_some() || extra_media.is_some() {
			let idx = self.extras.len() as u32;
			self.extras.push(ExtraMeta { version: extra_ver, target: extra_target, media: extra_media });
			idx
		} else {
			EXTRA_NONE
		};
		self.entries.push(CompactEntry {
			path_off,
			path_len,
			rb: w.rb.min(u32::MAX as usize) as u32,
			flags,
			bytes,
			extra_idx,
			inline_i: w.i,
			doc_id,
			version,
			m_sha,
			f_sha,
		});
	}

	fn push_from_base(&mut self, base: &CompactTree, idx: usize) {
		let mut raw = base.entries[idx];
		let p_start = raw.path_off as usize;
		let p_end = p_start + raw.path_len as usize;
		let new_off = u32::try_from(self.paths.len()).expect("tree paths exceed 4 GiB");
		self.paths.extend_from_slice(&base.paths[p_start..p_end]);
		raw.path_off = new_off;
		if raw.extra_idx != EXTRA_NONE {
			let new_extra = self.extras.len() as u32;
			self.extras.push(base.extras[raw.extra_idx as usize].clone());
			raw.extra_idx = new_extra;
		}
		self.entries.push(raw);
	}

	fn extend_tail_from_base(&mut self, base: &CompactTree, start: usize) {
		if start >= base.entries.len() {
			return;
		}
		if base.extras.is_empty() {
			let first_off = base.entries[start].path_off as usize;
			let new_base_off = self.paths.len();
			self.paths.extend_from_slice(&base.paths[first_off..]);
			let shift = new_base_off as isize - first_off as isize;
			self.entries.reserve(base.entries.len() - start);
			for raw in &base.entries[start..] {
				let mut copied = *raw;
				copied.path_off = (copied.path_off as isize + shift) as u32;
				self.entries.push(copied);
			}
			return;
		}
		for idx in start..base.entries.len() {
			self.push_from_base(base, idx);
		}
	}

	fn patch(
		base: &CompactTree,
		upserts: Vec<WorkerEntry>,
		removes: Vec<String>,
		media: &MediaInterner,
	) -> (Self, Vec<u32>, Option<Vec<u32>>) {
		let upserts_count = upserts.len();
		let upsert_path_bytes: usize = upserts.iter().map(|w| w.p.len()).sum();
		let mut ops: Vec<DeltaOp> = Vec::with_capacity(removes.len() + upserts_count);
		for rm in removes {
			ops.push(DeltaOp::Remove(rm));
		}
		for up in upserts {
			ops.push(DeltaOp::Upsert(up));
		}
		ops.sort_by(|a, b| tree_order(a.path(), b.path()));
		let mut deduped: Vec<DeltaOp> = Vec::with_capacity(ops.len());
		for op in ops {
			if deduped.last().is_some_and(|prev| prev.path() == op.path()) {
				*deduped.last_mut().unwrap() = op;
			} else {
				deduped.push(op);
			}
		}
		let mut reset_inverted = (base.next_doc_id as u64).saturating_add(upserts_count as u64) >= u32::MAX as u64;
		let mut out = Self::with_capacity(base.entries.len() + upserts_count, base.paths.len() + upsert_path_bytes);
		out.next_doc_id = if reset_inverted { 0 } else { base.next_doc_id };
		let mut removed_docs = Vec::new();
		let mut bi = 0usize;
		let mut oi = 0usize;
		while bi < base.entries.len() && oi < deduped.len() {
			match tree_order(base.path(bi), deduped[oi].path()) {
				Ordering::Less => {
					out.push_from_base(base, bi);
					bi += 1;
				}
				Ordering::Equal => {
					if !reset_inverted {
						removed_docs.push(base.entries[bi].doc_id);
					}
					if let DeltaOp::Upsert(w) = &deduped[oi] {
						let doc_id = out.next_doc_id;
						if !reset_inverted {
							out.next_doc_id = out.next_doc_id.checked_add(1).expect("tree doc_id exceeds u32");
						}
						out.push_wire_ref(w, media, doc_id);
					}
					bi += 1;
					oi += 1;
				}
				Ordering::Greater => {
					if let DeltaOp::Upsert(w) = &deduped[oi] {
						let doc_id = out.next_doc_id;
						if !reset_inverted {
							out.next_doc_id = out.next_doc_id.checked_add(1).expect("tree doc_id exceeds u32");
						}
						out.push_wire_ref(w, media, doc_id);
					}
					oi += 1;
				}
			}
		}
		if bi < base.entries.len() {
			out.extend_tail_from_base(base, bi);
		}
		while oi < deduped.len() {
			if let DeltaOp::Upsert(w) = &deduped[oi] {
				let doc_id = out.next_doc_id;
				if !reset_inverted {
					out.next_doc_id = out.next_doc_id.checked_add(1).expect("tree doc_id exceeds u32");
				}
				out.push_wire_ref(w, media, doc_id);
			}
			oi += 1;
		}
		// WHY: renumber densely once churn leaves more dead doc_ids than live entries so doc_info never grows unboundedly.
		if !reset_inverted && (out.next_doc_id as usize) > out.entries.len().saturating_mul(2).max(1024) {
			reset_inverted = true;
		}
		let new_ids = reset_inverted.then(|| {
			let kept = if out.next_doc_id >= base.next_doc_id { base.next_doc_id as usize } else { 0 };
			let mut new_ids = vec![NO_DOC; kept];
			for (idx, entry) in out.entries.iter_mut().enumerate() {
				let id = u32::try_from(idx).expect("tree entry count exceeds u32");
				if let Some(new_id) = new_ids.get_mut(entry.doc_id as usize) {
					*new_id = id;
				}
				entry.doc_id = id;
			}
			new_ids
		});
		if reset_inverted {
			out.next_doc_id = u32::try_from(out.entries.len()).expect("tree entry count exceeds u32");
			removed_docs.clear();
		}
		out.shrink_to_fit();
		(out, removed_docs, new_ids)
	}

	fn shrink_to_fit(&mut self) {
		self.entries.shrink_to_fit();
		self.paths.shrink_to_fit();
		self.extras.shrink_to_fit();
	}

	#[inline]
	fn len(&self) -> usize {
		self.entries.len()
	}

	#[inline]
	fn path(&self, idx: usize) -> &str {
		let e = &self.entries[idx];
		let s = e.path_off as usize;
		let bytes = &self.paths[s..s + e.path_len as usize];
		std::str::from_utf8(bytes).unwrap()
	}

	#[inline]
	fn entry(&self, idx: usize) -> EntryRef<'_> {
		EntryRef { tree: self, raw: &self.entries[idx] }
	}

	fn partition_point(&self, pred: impl Fn(&str) -> bool) -> usize {
		self.partition_point_in(0..self.entries.len(), pred)
	}

	fn partition_point_in(&self, range: std::ops::Range<usize>, pred: impl Fn(&str) -> bool) -> usize {
		let mut lo = 0usize;
		let mut hi = range.end - range.start;
		while lo < hi {
			let mid = lo + (hi - lo) / 2;
			if pred(self.path(range.start + mid)) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		lo
	}

	fn mem_bytes(&self) -> usize {
		let entries_b = self.entries.capacity() * (std::mem::size_of::<CompactEntry>() + std::mem::size_of::<DocInfo>());
		let paths_b = self.paths.capacity();
		let extras_b = self.extras.capacity() * std::mem::size_of::<ExtraMeta>()
			+ self.extras.iter().map(ExtraMeta::heap_bytes).sum::<usize>();
		entries_b + paths_b + extras_b + 64
	}
}

#[derive(Clone, Copy)]
struct EntryRef<'a> {
	tree: &'a CompactTree,
	raw: &'a CompactEntry,
}

impl<'a> EntryRef<'a> {
	#[inline]
	fn path(&self) -> &'a str {
		let s = self.raw.path_off as usize;
		std::str::from_utf8(&self.tree.paths[s..s + self.raw.path_len as usize]).unwrap()
	}

	#[inline]
	fn kind_code(&self) -> u8 {
		self.raw.kind_code()
	}

	#[inline]
	fn bytes(&self) -> u64 {
		self.raw.bytes
	}

	#[inline]
	fn rb(&self) -> usize {
		self.raw.rb as usize
	}

	#[inline]
	fn gm(&self) -> bool {
		self.raw.gm()
	}

	#[inline]
	fn inline_i(&self) -> u32 {
		self.raw.inline_i
	}

	#[inline]
	fn doc_id(&self) -> u32 {
		self.raw.doc_id
	}

	#[inline]
	fn executable(&self) -> bool {
		self.raw.executable()
	}

	#[inline]
	fn manifest_sha(&self) -> Option<[u8; 32]> {
		if self.raw.has_m_sha() { Some(self.raw.m_sha) } else { None }
	}

	#[inline]
	fn file_sha(&self) -> Option<[u8; 32]> {
		if self.raw.has_f_sha() { Some(self.raw.f_sha) } else { None }
	}

	#[inline]
	fn media_id(&self) -> u16 {
		self.raw.media_id()
	}

	fn extra_media(&self) -> Option<&'a str> {
		if self.raw.extra_idx == EXTRA_NONE {
			return None;
		}
		self.tree.extras[self.raw.extra_idx as usize].media.as_deref()
	}

	#[inline]
	fn version_is_empty(&self) -> bool {
		self.raw.ver_kind() == 0
	}

	fn version_string(&self) -> String {
		match self.raw.ver_kind() {
			0 => String::new(),
			1 => format_uuid(&self.raw.version),
			_ => self.tree.extras[self.raw.extra_idx as usize]
				.version
				.as_deref()
				.unwrap_or("")
				.to_string(),
		}
	}

	fn version_eq(&self, other: &str) -> bool {
		match self.raw.ver_kind() {
			0 => other.is_empty(),
			1 => parse_uuid(other) == Some(self.raw.version),
			_ => self.tree.extras[self.raw.extra_idx as usize].version.as_deref() == Some(other),
		}
	}

	fn target(&self) -> Option<&'a str> {
		if self.raw.extra_idx == EXTRA_NONE {
			return None;
		}
		self.tree.extras[self.raw.extra_idx as usize].target.as_deref()
	}
}

#[derive(Clone)]
struct ManifestMeta {
	v2: bool,
	file_sha256: [u8; 32],
	bytes: u64,
	media_id: u16,
	media_extra: Option<Arc<str>>,
	executable: Option<bool>,
}

impl ManifestMeta {
	fn from_manifest(m: &ParsedManifest) -> Self {
		let media_extra = if m.media_id == MEDIA_EXTRA {
			m.media_type.as_deref().map(Arc::from)
		} else {
			None
		};
		Self {
			v2: m.v2,
			file_sha256: m.file_sha256,
			bytes: m.bytes,
			media_id: m.media_id,
			media_extra,
			executable: m.executable,
		}
	}

	fn matches_entry(&self, entry: EntryRef<'_>) -> bool {
		if entry.file_sha() != Some(self.file_sha256) || self.bytes != entry.bytes() {
			return false;
		}
		if self.v2 {
			if self.media_id == MEDIA_NONE
				|| self.media_id != entry.media_id()
				|| self.executable != Some(entry.executable())
			{
				return false;
			}
			if self.media_id == MEDIA_EXTRA && self.media_extra.as_deref() != entry.extra_media() {
				return false;
			}
		}
		true
	}
}

#[derive(Clone)]
enum IndexedEntry {
	Binary { meta: ManifestMeta },
	Text { meta: ManifestMeta, filter: TrigramFilter, max_line_bytes: u64, long_lines_1m: u32 },
}

impl IndexedEntry {
	fn meta(&self) -> &ManifestMeta {
		match self {
			Self::Binary { meta } | Self::Text { meta, .. } => meta,
		}
	}

	fn cost(&self) -> usize {
		let base = 200;
		match self {
			Self::Binary { .. } => base,
			Self::Text { filter, .. } => base + filter.heap_bytes(),
		}
	}
}

#[derive(Debug, Clone)]
struct ManifestChunk {
	sha256: String,
	sha256_bytes: [u8; 32],
	bytes: usize,
	start: u64,
}

#[derive(Debug, Clone)]
struct ParsedManifest {
	v2: bool,
	file_sha256: [u8; 32],
	bytes: u64,
	media_id: u16,
	media_type: Option<String>,
	executable: Option<bool>,
	chunks: Vec<ManifestChunk>,
}

#[derive(Clone)]
enum CachedObject {
	Manifest(Arc<ParsedManifest>),
	Chunk(Arc<Vec<u8>>),
}

const NO_DOC: u32 = u32::MAX;
const DOC_UNINDEXED: u8 = 0;
const DOC_INDEXED: u8 = 1;
const DOC_BLOOM_ONLY: u8 = 2;
const DOC_BINARY: u8 = 3;

#[derive(Clone, Copy, Default)]
struct DocInfo {
	kind: u8,
	long_lines_1m: u32,
	max_line_bytes: u64,
}

const _: () = assert!(std::mem::size_of::<CompactEntry>() == 120 && std::mem::size_of::<DocInfo>() == 16);

struct InvertedBudget {
	used: AtomicUsize,
	limit: usize,
}

impl InvertedBudget {
	fn new(limit: usize) -> Self {
		Self { used: AtomicUsize::new(0), limit }
	}

	fn can_afford(&self, extra: usize) -> bool {
		self.used.load(AtomicOrdering::Relaxed).saturating_add(extra) <= self.limit
	}

	fn charge(&self, bytes: usize) {
		if bytes > 0 {
			self.used.fetch_add(bytes, AtomicOrdering::Relaxed);
		}
	}

	fn release(&self, bytes: usize) {
		if bytes > 0 {
			let _ = self.used.fetch_update(AtomicOrdering::Relaxed, AtomicOrdering::Relaxed, |cur| {
				Some(cur.saturating_sub(bytes))
			});
		}
	}

	#[cfg(test)]
	fn used(&self) -> usize {
		self.used.load(AtomicOrdering::Relaxed)
	}
}

#[derive(Clone, Default)]
struct PostingList {
	last_doc: u32,
	count: u32,
	bytes: Vec<u8>,
}

#[inline]
fn encode_varint(mut v: u32, out: &mut Vec<u8>) {
	while v >= 0x80 {
		out.push(((v as u8) & 0x7f) | 0x80);
		v >>= 7;
	}
	out.push(v as u8);
}

struct PostingIter<'a> {
	bytes: &'a [u8],
	pos: usize,
	cur: u32,
	started: bool,
}

impl<'a> Iterator for PostingIter<'a> {
	type Item = u32;

	#[inline]
	fn next(&mut self) -> Option<u32> {
		if self.pos >= self.bytes.len() {
			return None;
		}
		let mut shift = 0u32;
		let mut delta = 0u32;
		while self.pos < self.bytes.len() {
			let b = self.bytes[self.pos];
			self.pos += 1;
			delta |= ((b & 0x7f) as u32) << shift;
			if (b & 0x80) == 0 {
				break;
			}
			shift += 7;
		}
		if !self.started {
			self.started = true;
			self.cur = delta;
		} else {
			self.cur = self.cur.wrapping_add(delta);
		}
		Some(self.cur)
	}
}

impl PostingList {
	fn try_push_monotonic(&mut self, doc_id: u32) -> Option<usize> {
		let before = self.bytes.len();
		if self.count == 0 {
			encode_varint(doc_id, &mut self.bytes);
			self.last_doc = doc_id;
			self.count = 1;
		} else if doc_id > self.last_doc {
			encode_varint(doc_id - self.last_doc, &mut self.bytes);
			self.last_doc = doc_id;
			self.count += 1;
		} else if doc_id == self.last_doc {
			return Some(0);
		} else {
			return None;
		}
		Some(self.bytes.len().saturating_sub(before))
	}

	fn iter(&self) -> PostingIter<'_> {
		PostingIter { bytes: &self.bytes, pos: 0, cur: 0, started: false }
	}
}

struct InvertedBase {
	postings: HashMap<u32, PostingList, FastSearchBuildHasher>,
	doc_info: Vec<DocInfo>,
	postings_bytes: usize,
	extra_doc_info_bytes: usize,
	budget: Arc<InvertedBudget>,
}

impl Drop for InvertedBase {
	fn drop(&mut self) {
		self.budget.release(self.postings_bytes + self.extra_doc_info_bytes);
	}
}

impl InvertedBase {
	fn with_docs(doc_count: usize, live_docs: usize, budget: Arc<InvertedBudget>) -> Self {
		let doc_info = vec![DocInfo::default(); doc_count];
		// WHY: live DocInfo slots are charged in TS COMPACT_ENTRY_BYTES (136); charge any dead-slot overflow to InvertedBudget.
		let extra_doc_info_bytes = doc_count.saturating_sub(live_docs) * std::mem::size_of::<DocInfo>();
		budget.charge(extra_doc_info_bytes);
		Self {
			postings: HashMap::with_hasher(FastSearchBuildHasher),
			doc_info,
			postings_bytes: 0,
			extra_doc_info_bytes,
			budget,
		}
	}

	fn try_push_posting(&mut self, tri: u32, doc_id: u32) -> bool {
		let is_new = !self.postings.contains_key(&tri);
		let entry = self.postings.entry(tri).or_default();
		let Some(added) = entry.try_push_monotonic(doc_id) else {
			return false;
		};
		let delta = added + if is_new { 48 } else { 0 };
		self.postings_bytes += delta;
		self.budget.charge(delta);
		true
	}

	fn insert_postings(&mut self, tri: u32, list: PostingList) {
		if list.count > 0 {
			let cost = list.bytes.len() + 48;
			self.postings_bytes += cost;
			self.budget.charge(cost);
			self.postings.insert(tri, list);
		}
	}
}

struct CarriedIndex {
	index: InvertedIndex,
	new_ids: Vec<u32>,
}

struct InvertedIndex {
	profile_uuid: Option<[u8; 16]>,
	base: Arc<InvertedBase>,
	removed_docs: HashSet<u32>,
	added_docs: HashMap<u32, DocInfo>,
	added_postings: HashMap<u32, Vec<u32>, FastSearchBuildHasher>,
	delta_bytes: usize,
	budget: Arc<InvertedBudget>,
	live_docs: usize,
	indexed_docs: usize,
	next_doc_id: u32,
	generation: u64,
	carried: Option<Arc<CarriedIndex>>,
}

impl Drop for InvertedIndex {
	fn drop(&mut self) {
		self.budget.release(self.delta_bytes);
	}
}

impl InvertedIndex {
	fn new(doc_count: usize, budget: Arc<InvertedBudget>) -> Self {
		Self {
			profile_uuid: None,
			base: Arc::new(InvertedBase::with_docs(doc_count, doc_count, budget.clone())),
			removed_docs: HashSet::new(),
			added_docs: HashMap::new(),
			added_postings: HashMap::with_hasher(FastSearchBuildHasher),
			delta_bytes: 0,
			budget,
			live_docs: doc_count,
			indexed_docs: 0,
			next_doc_id: doc_count as u32,
			generation: 0,
			carried: None,
		}
	}

	fn renumbered(&self, new_ids: Vec<u32>, doc_count: usize) -> Self {
		let mut out = Self::new(doc_count, self.budget.clone());
		if self.indexed_docs > 0 && !new_ids.is_empty() {
			let index = self.patch_from(&[], self.next_doc_id, self.live_docs);
			out.carried = Some(Arc::new(CarriedIndex { index, new_ids }));
		}
		out
	}

	// WHY: Runs in a search worker like compaction; the tree_handle thread only renumbers. Call before reading generation.
	fn adopt_carried(&mut self) {
		let Some(carried) = self.carried.take() else { return };
		let old = &carried.index;
		let new_id = |id: u32| {
			carried.new_ids.get(id as usize).copied().filter(|id| *id != NO_DOC && !self.removed_docs.contains(id))
		};
		let doc_len = (self.next_doc_id as usize).max(self.base.doc_info.len());
		let mut base = InvertedBase::with_docs(doc_len, self.live_docs, self.budget.clone());
		let mut indexed_docs = 0;
		for old_id in 0..carried.new_ids.len() as u32 {
			let info = old.doc_info_of(old_id);
			if info.kind != DOC_UNINDEXED {
				if let Some(id) = new_id(old_id) {
					base.doc_info[id as usize] = info;
					indexed_docs += 1;
				}
			}
		}
		base.postings.reserve(old.base.postings.len());
		let added_only = old.added_postings.keys().filter(|tri| !old.base.postings.contains_key(*tri));
		for &tri in old.base.postings.keys().chain(added_only) {
			let mut ids: Vec<u32> = old.postings_for(tri).into_iter().filter_map(new_id).collect();
			ids.sort_unstable();
			let mut list = PostingList::default();
			for id in ids {
				let _ = list.try_push_monotonic(id);
			}
			base.insert_postings(tri, list);
		}
		self.profile_uuid = old.profile_uuid;
		self.base = Arc::new(base);
		self.removed_docs.clear();
		self.indexed_docs = indexed_docs;
		self.generation = self.generation.wrapping_add(1);
	}

	fn ensure_capacity(&mut self, doc_count: usize) {
		self.live_docs = doc_count;
		if doc_count as u32 > self.next_doc_id {
			self.next_doc_id = doc_count as u32;
		}
		if doc_count > self.base.doc_info.len() && self.removed_docs.is_empty() {
			if let Some(base) = Arc::get_mut(&mut self.base) {
				base.doc_info.resize(doc_count, DocInfo::default());
			}
		}
	}

	fn charge_delta(&mut self, bytes: usize) {
		self.delta_bytes += bytes;
		self.budget.charge(bytes);
	}

	#[inline]
	fn doc_info_of(&self, doc_id: u32) -> DocInfo {
		if self.removed_docs.contains(&doc_id) {
			return DocInfo::default();
		}
		if let Some(&info) = self.added_docs.get(&doc_id) {
			return info;
		}
		if let Some(&info) = self.base.doc_info.get(doc_id as usize) {
			return info;
		}
		DocInfo::default()
	}

fn insert_sorted_posting(list: &mut Vec<u32>, doc_id: u32) -> bool {
	match list.last().copied() {
		None => {
			list.push(doc_id);
			true
		}
		Some(last) if doc_id > last => {
			list.push(doc_id);
			true
		}
		Some(last) if doc_id == last => false,
		_ => match list.binary_search(&doc_id) {
			Ok(_) => false,
			Err(pos) => {
				list.insert(pos, doc_id);
				true
			}
		},
	}
}

	fn record_doc(&mut self, profile_uuid: [u8; 16], doc_id: u32, mut info: DocInfo, trigrams: Option<&[u32]>) -> Option<u8> {
		self.adopt_carried();
		if self.profile_uuid.is_none() {
			self.profile_uuid = Some(profile_uuid);
		}
		if self.profile_uuid != Some(profile_uuid) {
			return None;
		}
		if self.doc_info_of(doc_id).kind != DOC_UNINDEXED {
			return None;
		}
		if info.kind == DOC_INDEXED {
			match trigrams {
				Some(tris) => {
					let est = tris.len().saturating_mul(4).saturating_add(64);
					if !self.budget.can_afford(est) {
						info.kind = DOC_BLOOM_ONLY;
					}
				}
				None => {
					info.kind = DOC_BLOOM_ONLY;
				}
			}
		}
		let mut wrote_base = false;
		let mut overflowed = false;
		if (doc_id as usize) < self.base.doc_info.len() && self.removed_docs.is_empty() {
			if let Some(base) = Arc::get_mut(&mut self.base) {
				wrote_base = true;
				base.doc_info[doc_id as usize] = info;
				if info.kind == DOC_INDEXED {
					if let Some(tris) = trigrams {
						for &tri in tris {
							if !base.try_push_posting(tri, doc_id) {
								let is_new = !self.added_postings.contains_key(&tri);
								let list = self.added_postings.entry(tri).or_default();
								// WHY: Keep added_postings strictly sorted and deduped in overflow too so later binary_search lookups stay valid.
								if Self::insert_sorted_posting(list, doc_id) {
									let delta = 4 + if is_new { 48 } else { 0 };
									self.delta_bytes += delta;
									self.budget.charge(delta);
									overflowed = true;
								}
							}
						}
					}
				}
			}
		}
		if wrote_base {
			if overflowed {
				self.maybe_compact();
			}
		} else {
			self.removed_docs.remove(&doc_id);
			self.added_docs.insert(doc_id, info);
			self.charge_delta(std::mem::size_of::<DocInfo>() + 16);
			if info.kind == DOC_INDEXED {
				if let Some(tris) = trigrams {
					for &tri in tris {
						let is_new = !self.added_postings.contains_key(&tri);
						let list = self.added_postings.entry(tri).or_default();
						if Self::insert_sorted_posting(list, doc_id) {
							self.charge_delta(4 + if is_new { 48 } else { 0 });
						}
					}
				}
			}
			self.maybe_compact();
		}
		self.indexed_docs += 1;
		self.generation = self.generation.wrapping_add(1);
		Some(info.kind)
	}

	fn patch_from(&self, removed: &[u32], next_doc_id: u32, live_docs: usize) -> Self {
		self.budget.charge(self.delta_bytes);
		let mut out = Self {
			profile_uuid: self.profile_uuid,
			base: self.base.clone(),
			removed_docs: self.removed_docs.clone(),
			added_docs: self.added_docs.clone(),
			added_postings: self.added_postings.clone(),
			delta_bytes: self.delta_bytes,
			budget: self.budget.clone(),
			live_docs,
			indexed_docs: self.indexed_docs,
			next_doc_id,
			generation: self.generation.wrapping_add(1),
			carried: self.carried.clone(),
		};
		for &doc_id in removed {
			if let Some(prev) = out.added_docs.remove(&doc_id) {
				if prev.kind != DOC_UNINDEXED {
					out.indexed_docs = out.indexed_docs.saturating_sub(1);
				}
				out.removed_docs.insert(doc_id);
			} else if (doc_id as usize) < out.base.doc_info.len() {
				if out.removed_docs.insert(doc_id) && out.base.doc_info[doc_id as usize].kind != DOC_UNINDEXED {
					out.indexed_docs = out.indexed_docs.saturating_sub(1);
				}
			}
		}
		// WHY: Defer heavy compaction off the single shared tree_handle thread; search workers trigger compaction on record_doc.
		out
	}

	fn maybe_compact(&mut self) {
		let threshold = (self.base.doc_info.len() / 8).max(256);
		let byte_threshold = (self.base.postings_bytes / 4).max(256 * 1024);
		if self.removed_docs.len() + self.added_docs.len() > threshold || self.delta_bytes > byte_threshold {
			self.compact();
		}
	}

	fn compact(&mut self) {
		let doc_len = (self.next_doc_id as usize).max(self.base.doc_info.len());
		let mut new_base = InvertedBase::with_docs(doc_len, self.live_docs, self.budget.clone());
		new_base.postings.reserve(self.base.postings.len() + self.added_postings.len());
		for (idx, &info) in self.base.doc_info.iter().enumerate() {
			let doc_id = idx as u32;
			if !self.removed_docs.contains(&doc_id) {
				new_base.doc_info[idx] = info;
			}
		}
		for (&doc_id, &info) in &self.added_docs {
			if !self.removed_docs.contains(&doc_id) && (doc_id as usize) < new_base.doc_info.len() {
				new_base.doc_info[doc_id as usize] = info;
			}
		}
		for (&tri, plist) in &self.base.postings {
			let added = self.added_postings.get(&tri).map_or(&[][..], Vec::as_slice);
			let np = encode_merged_postings(plist.iter(), added, &self.removed_docs);
			new_base.insert_postings(tri, np);
		}
		for (&tri, added) in &self.added_postings {
			if self.base.postings.contains_key(&tri) {
				continue;
			}
			let np = encode_merged_postings(
				PostingIter { bytes: &[], pos: 0, cur: 0, started: false },
				added.as_slice(),
				&self.removed_docs,
			);
			new_base.insert_postings(tri, np);
		}
		self.base = Arc::new(new_base);
		self.removed_docs.clear();
		self.added_docs.clear();
		self.added_postings.clear();
		self.budget.release(self.delta_bytes);
		self.delta_bytes = 0;
		self.generation = self.generation.wrapping_add(1);
	}

	fn estimate_cost(&self, q: &CompiledTrigramQuery) -> usize {
		match q {
			CompiledTrigramQuery::All => usize::MAX,
			CompiledTrigramQuery::Exact { tri, .. } => {
				let b = self.base.postings.get(tri).map_or(0, |p| p.count as usize);
				let a = self.added_postings.get(tri).map_or(0, Vec::len);
				b + a
			}
			CompiledTrigramQuery::And(xs) => xs.iter().map(|c| self.estimate_cost(c)).min().unwrap_or(usize::MAX),
			CompiledTrigramQuery::Or(xs) => {
				let mut sum = 0usize;
				for c in xs {
					let cost = self.estimate_cost(c);
					if cost == usize::MAX {
						return usize::MAX;
					}
					sum = sum.saturating_add(cost);
				}
				sum
			}
		}
	}

	fn postings_for(&self, tri: u32) -> Vec<u32> {
		let b_opt = self.base.postings.get(&tri);
		let a_opt = self.added_postings.get(&tri);
		let cap = b_opt.map_or(0, |p| p.count as usize) + a_opt.map_or(0, Vec::len);
		if cap == 0 {
			return Vec::new();
		}
		let mut out = Vec::with_capacity(cap);
		let has_removed = !self.removed_docs.is_empty();
		match (b_opt, a_opt) {
			(Some(plist), Some(added)) => {
				let mut b_iter = plist.iter();
				let mut b = b_iter.next();
				let mut ai = 0usize;
				while let (Some(bd), Some(&ad)) = (b, added.get(ai)) {
					let d = match bd.cmp(&ad) {
						Ordering::Less => {
							b = b_iter.next();
							bd
						}
						Ordering::Greater => {
							ai += 1;
							ad
						}
						Ordering::Equal => {
							b = b_iter.next();
							ai += 1;
							bd
						}
					};
					if !has_removed || !self.removed_docs.contains(&d) {
						out.push(d);
					}
				}
				while let Some(bd) = b {
					if !has_removed || !self.removed_docs.contains(&bd) {
						out.push(bd);
					}
					b = b_iter.next();
				}
				for &ad in &added[ai..] {
					if !has_removed || !self.removed_docs.contains(&ad) {
						out.push(ad);
					}
				}
			}
			(Some(plist), None) => {
				if has_removed {
					for d in plist.iter() {
						if !self.removed_docs.contains(&d) {
							out.push(d);
						}
					}
				} else {
					out.extend(plist.iter());
				}
			}
			(None, Some(added)) => {
				if has_removed {
					for &d in added {
						if !self.removed_docs.contains(&d) {
							out.push(d);
						}
					}
				} else {
					out.extend_from_slice(added);
				}
			}
			(None, None) => {}
		}
		out
	}

	fn intersect_trigram_in_place(&self, acc: &mut Vec<u32>, tri: u32) {
		if acc.is_empty() {
			return;
		}
		let b_opt = self.base.postings.get(&tri);
		let a_opt = self.added_postings.get(&tri);
		let est = b_opt.map_or(0, |p| p.count as usize) + a_opt.map_or(0, Vec::len);
		if est == 0 {
			acc.clear();
			return;
		}
		// WHY: Trigram prefiltering is a sound superset; skipping ubiquitous lists when acc is tiny avoids scanning tens of thousands of postings.
		if acc.len() <= 8 && est > 4096 {
			return;
		}
		let min_doc = acc[0];
		let max_doc = *acc.last().unwrap();
		let has_removed = !self.removed_docs.is_empty();
		let mut base_iter = b_opt.filter(|p| p.count > 0 && p.last_doc >= min_doc).map(PostingList::iter);
		let mut b_cur = base_iter.as_mut().and_then(Iterator::next);
		let added: &[u32] = a_opt.map_or(&[], Vec::as_slice);
		let mut a_idx = 0usize;
		let use_binary_added = acc.len().saturating_mul(8) < added.len();
		let mut write = 0usize;
		for read in 0..acc.len() {
			let target = acc[read];
			if has_removed && self.removed_docs.contains(&target) {
				continue;
			}
			let mut matched = false;
			if let Some(ref mut iter) = base_iter {
				while let Some(bd) = b_cur {
					if bd < target {
						b_cur = iter.next();
					} else {
						if bd == target {
							matched = true;
						}
						break;
					}
				}
			}
			if !matched && a_idx < added.len() {
				if use_binary_added {
					a_idx += added[a_idx..].partition_point(|&d| d < target);
				} else {
					while a_idx < added.len() && added[a_idx] < target {
						a_idx += 1;
					}
				}
				if a_idx < added.len() && added[a_idx] == target {
					matched = true;
				}
			}
			if matched {
				acc[write] = target;
				write += 1;
			}
			if b_cur.map_or(true, |d| d > max_doc) && (a_idx >= added.len() || added[a_idx] > max_doc) {
				break;
			}
		}
		acc.truncate(write);
	}

	fn eval_query(&self, q: &CompiledTrigramQuery) -> Option<Vec<u32>> {
		match q {
			CompiledTrigramQuery::All => None,
			CompiledTrigramQuery::Exact { tri, .. } => Some(self.postings_for(*tri)),
			CompiledTrigramQuery::And(xs) => {
				let mut small_order = [(0usize, 0usize); 32];
				let mut big_order: Vec<(usize, usize)>;
				let order: &mut [(usize, usize)] = if xs.len() <= 32 {
					for (i, c) in xs.iter().enumerate() {
						small_order[i] = (self.estimate_cost(c), i);
					}
					&mut small_order[..xs.len()]
				} else {
					big_order = xs.iter().enumerate().map(|(i, c)| (self.estimate_cost(c), i)).collect();
					&mut big_order
				};
				order.sort_unstable_by_key(|&(cost, _)| cost);
				let mut acc: Option<Vec<u32>> = None;
				for &(_, idx) in order.iter() {
					let child = &xs[idx];
					if let Some(ref mut prev) = acc {
						if let CompiledTrigramQuery::Exact { tri, .. } = child {
							self.intersect_trigram_in_place(prev, *tri);
							if prev.is_empty() {
								return Some(Vec::new());
							}
							continue;
						}
					}
					let Some(next) = self.eval_query(child) else {
						continue;
					};
					if next.is_empty() {
						return Some(Vec::new());
					}
					match acc {
						None => acc = Some(next),
						Some(ref mut prev) => {
							intersect_sorted_in_place(prev, &next);
							if prev.is_empty() {
								return Some(Vec::new());
							}
						}
					}
				}
				acc
			}
			CompiledTrigramQuery::Or(xs) => {
				let mut acc: Vec<u32> = Vec::new();
				for c in xs {
					let part = self.eval_query(c)?;
					if acc.is_empty() {
						acc = part;
					} else if !part.is_empty() {
						acc = union_sorted(&acc, &part);
					}
				}
				Some(acc)
			}
		}
	}
}

fn encode_merged_postings(
	mut base_iter: PostingIter<'_>,
	added: &[u32],
	removed: &HashSet<u32>,
) -> PostingList {
	let mut np = PostingList::default();
	let has_removed = !removed.is_empty();
	let mut b = base_iter.next();
	let mut ai = 0usize;
	while let (Some(bd), Some(&ad)) = (b, added.get(ai)) {
		let d = match bd.cmp(&ad) {
			Ordering::Less => {
				b = base_iter.next();
				bd
			}
			Ordering::Greater => {
				ai += 1;
				ad
			}
			Ordering::Equal => {
				b = base_iter.next();
				ai += 1;
				bd
			}
		};
		if !has_removed || !removed.contains(&d) {
			let _ = np.try_push_monotonic(d);
		}
	}
	while let Some(bd) = b {
		if !has_removed || !removed.contains(&bd) {
			let _ = np.try_push_monotonic(bd);
		}
		b = base_iter.next();
	}
	for &ad in &added[ai..] {
		if !has_removed || !removed.contains(&ad) {
			let _ = np.try_push_monotonic(ad);
		}
	}
	np
}

fn intersect_sorted_in_place(a: &mut Vec<u32>, b: &[u32]) {
	if a.is_empty() || b.is_empty() {
		a.clear();
		return;
	}
	let mut write = 0usize;
	if a.len().saturating_mul(8) < b.len() {
		let mut j = 0usize;
		for i in 0..a.len() {
			let x = a[i];
			j += b[j..].partition_point(|&y| y < x);
			if j >= b.len() {
				break;
			}
			if b[j] == x {
				a[write] = x;
				write += 1;
				j += 1;
			}
		}
		a.truncate(write);
		return;
	}
	if b.len().saturating_mul(8) < a.len() {
		let mut i = 0usize;
		for &y in b {
			i += a[i..].partition_point(|&x| x < y);
			if i >= a.len() {
				break;
			}
			if a[i] == y {
				a[write] = y;
				write += 1;
				i += 1;
			}
		}
		a.truncate(write);
		return;
	}
	let (mut i, mut j) = (0usize, 0usize);
	while i < a.len() && j < b.len() {
		match a[i].cmp(&b[j]) {
			Ordering::Less => i += 1,
			Ordering::Greater => j += 1,
			Ordering::Equal => {
				a[write] = a[i];
				write += 1;
				i += 1;
				j += 1;
			}
		}
	}
	a.truncate(write);
}

fn union_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
	let mut out = Vec::with_capacity(a.len() + b.len());
	let (mut i, mut j) = (0usize, 0usize);
	while i < a.len() && j < b.len() {
		match a[i].cmp(&b[j]) {
			Ordering::Less => {
				out.push(a[i]);
				i += 1;
			}
			Ordering::Greater => {
				out.push(b[j]);
				j += 1;
			}
			Ordering::Equal => {
				out.push(a[i]);
				i += 1;
				j += 1;
			}
		}
	}
	out.extend_from_slice(&a[i..]);
	out.extend_from_slice(&b[j..]);
	out
}

struct TreeSlot {
	tree: Arc<CompactTree>,
	inverted: Arc<RwLock<InvertedIndex>>,
	bytes: usize,
	deferred_drop: bool,
}

#[derive(Clone)]
struct ResolvedTree {
	tree: Arc<CompactTree>,
	inverted: Arc<RwLock<InvertedIndex>>,
}

struct TreeCacheState {
	slots: HashMap<u64, TreeSlot>,
	pins: HashMap<u64, usize>,
	total_bytes: usize,
	inverted_budget: Arc<InvertedBudget>,
}

struct TreeCache {
	inner: Mutex<TreeCacheState>,
}

impl TreeCache {
	fn new(inverted_budget: usize) -> Self {
		Self {
			inner: Mutex::new(TreeCacheState {
				slots: HashMap::new(),
				pins: HashMap::new(),
				total_bytes: 0,
				inverted_budget: Arc::new(InvertedBudget::new(inverted_budget)),
			}),
		}
	}

	#[cfg(test)]
	fn inverted_used_bytes(&self) -> usize {
		self.inner.lock().unwrap().inverted_budget.used()
	}

	fn pin(&self, snapshot_id: u64) {
		let mut guard = self.inner.lock().unwrap();
		*guard.pins.entry(snapshot_id).or_insert(0) += 1;
	}

	fn resolve_and_unpin(&self, snapshot_id: u64) -> Option<ResolvedTree> {
		let mut guard = self.inner.lock().unwrap();
		let resolved = guard
			.slots
			.get(&snapshot_id)
			.map(|s| ResolvedTree { tree: s.tree.clone(), inverted: s.inverted.clone() });
		let mut should_drop = false;
		if let Some(count) = guard.pins.get_mut(&snapshot_id) {
			*count = count.saturating_sub(1);
			if *count == 0 {
				guard.pins.remove(&snapshot_id);
				should_drop = true;
			}
		}
		if should_drop && guard.slots.get(&snapshot_id).is_some_and(|s| s.deferred_drop) {
			if let Some(removed) = guard.slots.remove(&snapshot_id) {
				guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes);
			}
		}
		resolved
	}

	fn sync(
		&self,
		snapshot_id: u64,
		incoming: Vec<WorkerEntry>,
		append: bool,
		complete: bool,
		media: &MediaInterner,
	) -> bool {
		if append {
			let mut guard = self.inner.lock().unwrap();
			let Some(slot) = guard.slots.get_mut(&snapshot_id) else {
				return false;
			};
			let old_bytes = slot.bytes;
			let tree = Arc::make_mut(&mut slot.tree);
			tree.extend_wire(&incoming, media);
			if complete {
				tree.shrink_to_fit();
			}
			let doc_count = tree.len();
			slot.inverted.write().unwrap().ensure_capacity(doc_count);
			let new_bytes = tree.mem_bytes();
			slot.bytes = new_bytes;
			guard.total_bytes = guard.total_bytes.saturating_sub(old_bytes) + new_bytes;
			return true;
		}
		let mut tree = CompactTree::from_wire(&incoming, media);
		if complete {
			tree.shrink_to_fit();
		}
		let doc_count = tree.len();
		let bytes = tree.mem_bytes();
		let mut guard = self.inner.lock().unwrap();
		let budget = guard.inverted_budget.clone();
		if let Some(old) = guard.slots.remove(&snapshot_id) {
			guard.total_bytes = guard.total_bytes.saturating_sub(old.bytes);
		}
		guard.slots.insert(
			snapshot_id,
			TreeSlot {
				tree: Arc::new(tree),
				inverted: Arc::new(RwLock::new(InvertedIndex::new(doc_count, budget))),
				bytes,
				deferred_drop: false,
			},
		);
		guard.total_bytes += bytes;
		true
	}

	fn patch(
		&self,
		base_snapshot_id: u64,
		snapshot_id: u64,
		upserts: Vec<WorkerEntry>,
		removes: Vec<String>,
		media: &MediaInterner,
	) -> bool {
		let base = {
			let guard = self.inner.lock().unwrap();
			guard.slots.get(&base_snapshot_id).map(|s| (s.tree.clone(), s.inverted.clone()))
		};
		let Some((base_tree, base_inv)) = base else {
			return false;
		};
		let (patched, removed_docs, new_ids) = CompactTree::patch(&base_tree, upserts, removes, media);
		let next_doc_id = patched.next_doc_id;
		let new_inv = match new_ids {
			Some(new_ids) => base_inv.read().unwrap().renumbered(new_ids, patched.len()),
			None => base_inv.read().unwrap().patch_from(&removed_docs, next_doc_id, patched.len()),
		};
		let bytes = patched.mem_bytes();
		let mut guard = self.inner.lock().unwrap();
		if let Some(old) = guard.slots.remove(&snapshot_id) {
			guard.total_bytes = guard.total_bytes.saturating_sub(old.bytes);
		}
		guard.slots.insert(
			snapshot_id,
			TreeSlot {
				tree: Arc::new(patched),
				inverted: Arc::new(RwLock::new(new_inv)),
				bytes,
				deferred_drop: false,
			},
		);
		guard.total_bytes += bytes;
		true
	}

	fn drop_tree(&self, snapshot_id: u64) {
		let mut guard = self.inner.lock().unwrap();
		if guard.pins.get(&snapshot_id).copied().unwrap_or(0) > 0 {
			if let Some(slot) = guard.slots.get_mut(&snapshot_id) {
				slot.deferred_drop = true;
			}
			return;
		}
		if let Some(removed) = guard.slots.remove(&snapshot_id) {
			guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes);
		}
	}

	fn get(&self, snapshot_id: u64) -> Option<ResolvedTree> {
		let guard = self.inner.lock().unwrap();
		guard
			.slots
			.get(&snapshot_id)
			.map(|s| ResolvedTree { tree: s.tree.clone(), inverted: s.inverted.clone() })
	}

	#[cfg(test)]
	fn total_bytes(&self) -> usize {
		self.inner.lock().unwrap().total_bytes
	}
}

#[derive(Clone, Copy)]
enum TrigramProbe {
	Miss,
	MetadataMismatch,
	Binary,
	Skip { extra_long_lines: u64 },
	MaybeMatch,
}

enum FlightState<T> {
	Running,
	Done(Result<T, ObjectError>),
}

struct SingleFlight<T> {
	slots: Mutex<HashMap<ObjectKey, Arc<(Mutex<FlightState<T>>, Condvar)>>>,
}

struct FlightCleanup<'a, T> {
	map: &'a Mutex<HashMap<ObjectKey, Arc<(Mutex<FlightState<T>>, Condvar)>>>,
	key: ObjectKey,
	slot: Arc<(Mutex<FlightState<T>>, Condvar)>,
	finished: bool,
}

impl<T> Drop for FlightCleanup<'_, T> {
	fn drop(&mut self) {
		if !self.finished {
			self.map.lock().unwrap().remove(&self.key);
			let mut st = self.slot.0.lock().unwrap();
			*st = FlightState::Done(Err(ObjectError::Unavailable("Object load aborted".to_string())));
			self.slot.1.notify_all();
		}
	}
}

impl<T: Clone> SingleFlight<T> {
	fn new() -> Self {
		Self { slots: Mutex::new(HashMap::new()) }
	}

	fn run(&self, key: ObjectKey, work: impl FnOnce() -> Result<T, ObjectError>) -> Result<T, ObjectError> {
		let existing = {
			let mut guard = self.slots.lock().unwrap();
			if let Some(slot) = guard.get(&key) {
				Some(slot.clone())
			} else {
				let slot = Arc::new((Mutex::new(FlightState::Running), Condvar::new()));
				guard.insert(key, slot.clone());
				drop(guard);
				let mut cleanup = FlightCleanup { map: &self.slots, key, slot: slot.clone(), finished: false };
				let result = work();
				self.slots.lock().unwrap().remove(&key);
				{
					let mut st = slot.0.lock().unwrap();
					*st = FlightState::Done(result.clone());
					slot.1.notify_all();
				}
				cleanup.finished = true;
				return result;
			}
		};
		let slot = existing.unwrap();
		let mut st = slot.0.lock().unwrap();
		loop {
			match &*st {
				FlightState::Running => st = slot.1.wait(st).unwrap(),
				FlightState::Done(res) => return res.clone(),
			}
		}
	}
}

const REGEX_CACHE_CAP: usize = 64;

struct CachedPattern {
	regex: Arc<Regex>,
	trigram_query: CompiledTrigramQuery,
}

struct RegexCache {
	entries: VecDeque<((String, bool), Arc<CachedPattern>)>,
}

impl RegexCache {
	fn new() -> Self {
		Self { entries: VecDeque::with_capacity(REGEX_CACHE_CAP) }
	}

	fn get(&mut self, pattern: &str, case_sensitive: bool) -> Option<Arc<CachedPattern>> {
		let pos = self
			.entries
			.iter()
			.position(|((p, cs), _)| *cs == case_sensitive && p == pattern)?;
		let entry = self.entries.remove(pos)?;
		let hit = Arc::clone(&entry.1);
		self.entries.push_back(entry);
		Some(hit)
	}

	fn insert(&mut self, pattern: String, case_sensitive: bool, val: Arc<CachedPattern>) {
		if let Some(pos) = self
			.entries
			.iter()
			.position(|((p, cs), _)| *cs == case_sensitive && p == &pattern)
		{
			self.entries.remove(pos);
		} else if self.entries.len() >= REGEX_CACHE_CAP {
			self.entries.pop_front();
		}
		self.entries.push_back(((pattern, case_sensitive), val));
	}
}

pub struct SharedIndex {
	storage_root: PathBuf,
	trigrams: ShardedLru<ObjectKey, IndexedEntry>,
	objects: ShardedLru<ObjectKey, CachedObject>,
	manifest_flight: SingleFlight<Arc<ParsedManifest>>,
	chunk_flight: SingleFlight<Arc<Vec<u8>>>,
	trees: TreeCache,
	media: MediaInterner,
	regex_cache: Mutex<RegexCache>,
}

#[derive(Debug, Clone)]
enum ObjectError {
	Integrity(String),
	Missing(String),
	Unavailable(String),
}

impl ObjectError {
	fn message(&self) -> &str {
		match self {
			Self::Integrity(m) | Self::Missing(m) | Self::Unavailable(m) => m,
		}
	}
}

impl SharedIndex {
	pub fn new(storage_root: PathBuf, index_mib: usize) -> Self {
		let total = index_mib.max(1) * 1024 * 1024;
		// WHY: budget sums to 100% of --index-mib: 50% trees+DocInfo (TS), 15% shared inverted, 15% trigrams, 20% objects.
		let trigram_bytes = (total * 15) / 100;
		let object_bytes = (total * 20) / 100;
		let inverted_bytes = (total * 15) / 100;
		let min_shard = CHUNK_BYTES + 4096;
		let object_shards = if object_bytes >= min_shard * 4 {
			4
		} else if object_bytes >= min_shard * 2 {
			2
		} else {
			1
		};
		Self {
			storage_root,
			trigrams: ShardedLru::new(trigram_bytes),
			objects: ShardedLru::with_shards(object_bytes, object_shards),
			manifest_flight: SingleFlight::new(),
			chunk_flight: SingleFlight::new(),
			trees: TreeCache::new(inverted_bytes),
			media: MediaInterner::new(),
			regex_cache: Mutex::new(RegexCache::new()),
		}
	}

	fn get_or_compile_regex(&self, pattern: &str, case_sensitive: bool) -> Result<Arc<CachedPattern>, PatternError> {
		if let Some(hit) = self.regex_cache.lock().unwrap().get(pattern, case_sensitive) {
			return Ok(hit);
		}
		let regex = Arc::new(Regex::compile(pattern, case_sensitive)?);
		let trigram_query = CompiledTrigramQuery::from_query(regex.trigram_query());
		let compiled = Arc::new(CachedPattern { regex, trigram_query });
		self.regex_cache.lock().unwrap().insert(pattern.to_string(), case_sensitive, Arc::clone(&compiled));
		Ok(compiled)
	}

	pub fn sync_tree(&self, snapshot_id: u64, entries: Vec<WorkerEntry>, append: bool, complete: bool) -> bool {
		self.trees.sync(snapshot_id, entries, append, complete, &self.media)
	}

	pub fn patch_tree(
		&self,
		base_snapshot_id: u64,
		snapshot_id: u64,
		upserts: Vec<WorkerEntry>,
		removes: Vec<String>,
	) -> bool {
		self.trees.patch(base_snapshot_id, snapshot_id, upserts, removes, &self.media)
	}

	pub fn drop_tree(&self, snapshot_id: u64) {
		self.trees.drop_tree(snapshot_id);
	}

	fn get_tree(&self, snapshot_id: u64) -> Option<ResolvedTree> {
		self.trees.get(snapshot_id)
	}

	fn pin_tree(&self, snapshot_id: u64) {
		self.trees.pin(snapshot_id);
	}

	fn resolve_and_unpin_tree(&self, snapshot_id: u64) -> Option<ResolvedTree> {
		self.trees.resolve_and_unpin(snapshot_id)
	}

	fn check_profile_dir(&self, profile_id: &str) -> Result<[u8; 16], ObjectError> {
		let Some(uuid) = parse_uuid(profile_id) else {
			return Err(ObjectError::Integrity("Object identity is invalid".to_string()));
		};
		let dir = self.storage_root.join(profile_id);
		match std::fs::metadata(&dir) {
			Ok(meta) if meta.is_dir() => Ok(uuid),
			_ => Err(ObjectError::Unavailable(
				"The company's objects are not on the storage server now".to_string(),
			)),
		}
	}

	fn read_verified_file(
		&self,
		profile_id: &str,
		hash_hex: &str,
		expected_sha: [u8; 32],
		maximum: usize,
		exact: Option<usize>,
	) -> Result<Vec<u8>, ObjectError> {
		if !is_uuid(profile_id) {
			return Err(ObjectError::Integrity("Object identity is invalid".to_string()));
		}
		let path = self.storage_root.join(profile_id).join(hash_hex);
		let mut file = match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&path) {
			Ok(f) => f,
			Err(e) => {
				if e.raw_os_error() == Some(libc::ELOOP) {
					return Err(ObjectError::Integrity("Object is a link".to_string()));
				}
				if e.kind() == ErrorKind::NotFound {
					let dir_ok = std::fs::metadata(self.storage_root.join(profile_id))
						.map(|m| m.is_dir())
						.unwrap_or(false);
					if !dir_ok {
						return Err(ObjectError::Unavailable(
							"The company's objects are not on the storage server now".to_string(),
						));
					}
					return Err(ObjectError::Missing("Object is not on the storage server".to_string()));
				}
				return Err(ObjectError::Unavailable(format!("Object could not be opened ({})", e.kind())));
			}
		};
		let meta = file
			.metadata()
			.map_err(|e| ObjectError::Unavailable(format!("Object could not be stated ({})", e.kind())))?;
		if !meta.file_type().is_file() {
			return Err(ObjectError::Integrity("Object is not a regular file".to_string()));
		}
		let size = meta.len() as usize;
		if meta.len() > maximum as u64 || exact.is_some_and(|ex| size != ex) {
			return Err(ObjectError::Integrity("Object has the wrong size".to_string()));
		}
		let mut bytes = vec![0u8; size];
		let mut read = 0usize;
		while read < size {
			match file.read(&mut bytes[read..]) {
				Ok(0) => break,
				Ok(n) => read += n,
				Err(e) if e.kind() == ErrorKind::Interrupted => continue,
				Err(e) => return Err(ObjectError::Unavailable(format!("Object could not be read ({})", e.kind()))),
			}
		}
		if read != size {
			return Err(ObjectError::Integrity("Object failed its hash check".to_string()));
		}
		let actual: [u8; 32] = Sha256::digest(&bytes).into();
		if actual != expected_sha {
			return Err(ObjectError::Integrity("Object failed its hash check".to_string()));
		}
		Ok(bytes)
	}

	fn load_manifest(
		&self,
		profile_id: &str,
		profile_uuid: [u8; 16],
		entry: EntryRef<'_>,
	) -> Result<Arc<ParsedManifest>, ObjectError> {
		let manifest_sha = entry
			.manifest_sha()
			.ok_or_else(|| ObjectError::Integrity("Object identity is invalid".to_string()))?;
		let key = ObjectKey { profile_uuid, sha256: manifest_sha };
		let shard = shard_of(&key);
		if let Some(CachedObject::Manifest(parsed)) = self.objects.get(shard, &key) {
			verify_manifest_against_entry(&parsed, entry)?;
			return Ok(parsed);
		}
		let parsed = self.manifest_flight.run(key, || {
			if let Some(CachedObject::Manifest(parsed)) = self.objects.get(shard, &key) {
				return Ok(parsed);
			}
			let manifest_hex = hex_encode_32(&manifest_sha);
			let raw = self.read_verified_file(profile_id, &manifest_hex, manifest_sha, MAX_MANIFEST_BYTES, None)?;
			let parsed = Arc::new(parse_manifest_raw(&raw, &self.media)?);
			let cost = 256 + parsed.chunks.len() * 128;
			self.objects.insert(shard, key, CachedObject::Manifest(parsed.clone()), cost);
			Ok(parsed)
		})?;
		verify_manifest_against_entry(&parsed, entry)?;
		Ok(parsed)
	}

	fn load_chunk(
		&self,
		profile_id: &str,
		profile_uuid: [u8; 16],
		chunk: &ManifestChunk,
	) -> Result<Arc<Vec<u8>>, ObjectError> {
		let key = ObjectKey { profile_uuid, sha256: chunk.sha256_bytes };
		let shard = shard_of(&key);
		if let Some(CachedObject::Chunk(bytes)) = self.objects.get(shard, &key) {
			if bytes.len() != chunk.bytes {
				return Err(ObjectError::Integrity("Object has the wrong size".to_string()));
			}
			return Ok(bytes);
		}
		let bytes = self.chunk_flight.run(key, || {
			if let Some(CachedObject::Chunk(bytes)) = self.objects.get(shard, &key) {
				return Ok(bytes);
			}
			let raw =
				self.read_verified_file(profile_id, &chunk.sha256, chunk.sha256_bytes, chunk.bytes, Some(chunk.bytes))?;
			let arc = Arc::new(raw);
			let cost = 128 + arc.len();
			self.objects.insert(shard, key, CachedObject::Chunk(arc.clone()), cost);
			Ok(arc)
		})?;
		if bytes.len() != chunk.bytes {
			return Err(ObjectError::Integrity("Object has the wrong size".to_string()));
		}
		Ok(bytes)
	}

	fn probe_trigram(
		&self,
		profile_uuid: [u8; 16],
		manifest_sha: [u8; 32],
		entry: EntryRef<'_>,
		trigram_query: &CompiledTrigramQuery,
		use_regex: bool,
		longest_line: usize,
	) -> (TrigramProbe, Option<(DocInfo, Option<Arc<[u32]>>)>) {
		let key = ObjectKey { profile_uuid, sha256: manifest_sha };
		self.trigrams
			.get_with(shard_of(&key), &key, |cached| {
				if !cached.meta().matches_entry(entry) {
					return (TrigramProbe::MetadataMismatch, None);
				}
				match cached {
					IndexedEntry::Binary { .. } => (
						TrigramProbe::Binary,
						Some((DocInfo { kind: DOC_BINARY, long_lines_1m: 0, max_line_bytes: 0 }, None)),
					),
					IndexedEntry::Text { filter, max_line_bytes, long_lines_1m, .. } => {
						let inv_meta = match filter {
							TrigramFilter::Empty => Some((
								DocInfo {
									kind: DOC_INDEXED,
									long_lines_1m: *long_lines_1m,
									max_line_bytes: *max_line_bytes,
								},
								Some(Arc::from([])),
							)),
							TrigramFilter::Exact(tris) => Some((
								DocInfo {
									kind: DOC_INDEXED,
									long_lines_1m: *long_lines_1m,
									max_line_bytes: *max_line_bytes,
								},
								Some(tris.clone()),
							)),
							TrigramFilter::Bloom(_) | TrigramFilter::MatchAll => Some((
								DocInfo {
									kind: DOC_BLOOM_ONLY,
									long_lines_1m: *long_lines_1m,
									max_line_bytes: *max_line_bytes,
								},
								None,
							)),
						};
						let long_lines_known = !use_regex
							|| *max_line_bytes <= longest_line as u64
							|| longest_line == DEFAULT_LONGEST_LINE;
						if long_lines_known && !filter.might_match(trigram_query) {
							let extra_long_lines = if use_regex && *max_line_bytes > longest_line as u64 {
								*long_lines_1m as u64
							} else {
								0
							};
							(TrigramProbe::Skip { extra_long_lines }, inv_meta)
						} else {
							(TrigramProbe::MaybeMatch, inv_meta)
						}
					}
				}
			})
			.unwrap_or((TrigramProbe::Miss, None))
	}

	fn put_trigram(&self, profile_uuid: [u8; 16], manifest_sha: [u8; 32], entry: IndexedEntry) {
		let key = ObjectKey { profile_uuid, sha256: manifest_sha };
		let cost = entry.cost();
		self.trigrams.insert(shard_of(&key), key, entry, cost);
	}

	fn has_trigram(&self, profile_uuid: [u8; 16], manifest_sha: [u8; 32]) -> bool {
		let key = ObjectKey { profile_uuid, sha256: manifest_sha };
		self.trigrams.contains_key(shard_of(&key), &key)
	}

	fn prefetch_and_index_entry(
		&self,
		profile_id: &str,
		profile_uuid: [u8; 16],
		entry: EntryRef<'_>,
	) -> Option<(u32, DocInfo, Option<Vec<u32>>)> {
		let manifest_sha = entry.manifest_sha()?;
		if self.has_trigram(profile_uuid, manifest_sha) {
			return None;
		}
		let manifest = self.load_manifest(profile_id, profile_uuid, entry).ok()?;
		let mut builder = TrigramBuilder::new(entry.bytes());
		let mut checked_binary = false;
		for (idx, chunk) in manifest.chunks.iter().enumerate() {
			let data = self.load_chunk(profile_id, profile_uuid, chunk).ok()?;
			if !checked_binary {
				checked_binary = true;
				if memchr::memchr(0, &data[..data.len().min(BINARY_PROBE)]).is_some() {
					self.put_trigram(
						profile_uuid,
						manifest_sha,
						IndexedEntry::Binary { meta: ManifestMeta::from_manifest(&manifest) },
					);
					return Some((
						entry.doc_id(),
						DocInfo { kind: DOC_BINARY, long_lines_1m: 0, max_line_bytes: 0 },
						None,
					));
				}
			}
			let is_last = idx + 1 == manifest.chunks.len();
			builder.push_raw_chunk(&data, is_last);
		}
		let max_line_bytes = builder.max_line_bytes;
		let long_lines_1m = builder.long_lines_1m;
		let (indexed_entry, exact_tris) = builder.finish(ManifestMeta::from_manifest(&manifest));
		self.put_trigram(profile_uuid, manifest_sha, indexed_entry);
		let kind = if exact_tris.is_some() { DOC_INDEXED } else { DOC_BLOOM_ONLY };
		Some((entry.doc_id(), DocInfo { kind, long_lines_1m, max_line_bytes }, exact_tris))
	}
}

fn verify_manifest_against_entry(m: &ParsedManifest, entry: EntryRef<'_>) -> Result<(), ObjectError> {
	if entry.file_sha() != Some(m.file_sha256) || m.bytes != entry.bytes() {
		return Err(ObjectError::Integrity("Manifest does not match its entry".to_string()));
	}
	if m.v2 {
		if m.media_id == MEDIA_NONE
			|| m.media_id != entry.media_id()
			|| m.executable != Some(entry.executable())
		{
			return Err(ObjectError::Integrity("Manifest does not match its entry".to_string()));
		}
		if m.media_id == MEDIA_EXTRA && m.media_type.as_deref() != entry.extra_media() {
			return Err(ObjectError::Integrity("Manifest does not match its entry".to_string()));
		}
	}
	Ok(())
}

struct RawManifestChunk {
	sha256: String,
	bytes: u64,
}

impl<'de> Deserialize<'de> for RawManifestChunk {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ChunkVisitor;
		impl<'de> Visitor<'de> for ChunkVisitor {
			type Value = RawManifestChunk;

			fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
				formatter.write_str("Manifest chunk is invalid")
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				let mut sha256: Option<String> = None;
				let mut bytes: Option<u64> = None;
				while let Some(key) = map.next_key::<Cow<'de, str>>()? {
					match key.as_ref() {
						"sha256" => {
							if sha256.is_some() {
								return Err(de::Error::custom("Manifest chunk is invalid"));
							}
							sha256 = Some(map.next_value::<String>()?);
						}
						"bytes" => {
							if bytes.is_some() {
								return Err(de::Error::custom("Manifest chunk is invalid"));
							}
							bytes = Some(map.next_value::<u64>()?);
						}
						_ => return Err(de::Error::custom("Manifest chunk is invalid")),
					}
				}
				match (sha256, bytes) {
					(Some(sha256), Some(bytes)) => Ok(RawManifestChunk { sha256, bytes }),
					_ => Err(de::Error::custom("Manifest chunk is invalid")),
				}
			}
		}
		deserializer.deserialize_map(ChunkVisitor)
	}
}

struct RawManifestChunks(Vec<RawManifestChunk>);

impl<'de> Deserialize<'de> for RawManifestChunks {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ChunksVisitor;
		impl<'de> Visitor<'de> for ChunksVisitor {
			type Value = RawManifestChunks;

			fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
				formatter.write_str("Manifest does not match its entry")
			}

			fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(MAX_CHUNKS));
				while let Some(chunk) = seq.next_element::<RawManifestChunk>()? {
					if out.len() >= MAX_CHUNKS {
						return Err(de::Error::custom("Manifest does not match its entry"));
					}
					out.push(chunk);
				}
				Ok(RawManifestChunks(out))
			}
		}
		deserializer.deserialize_seq(ChunksVisitor)
	}
}

struct RawManifest {
	v2: bool,
	file_sha256: String,
	bytes: u64,
	media_type: Option<String>,
	executable: Option<bool>,
	chunks: Vec<RawManifestChunk>,
}

impl<'de> Deserialize<'de> for RawManifest {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ManifestVisitor;
		impl<'de> Visitor<'de> for ManifestVisitor {
			type Value = RawManifest;

			fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
				formatter.write_str("Manifest is not an object")
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				let mut schema: Option<String> = None;
				let mut file_sha256: Option<String> = None;
				let mut bytes: Option<u64> = None;
				let mut media_type: Option<Option<String>> = None;
				let mut executable: Option<Option<bool>> = None;
				let mut chunks: Option<RawManifestChunks> = None;
				while let Some(key) = map.next_key::<Cow<'de, str>>()? {
					match key.as_ref() {
						"schema" => {
							if schema.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							schema = Some(map.next_value::<String>()?);
						}
						"fileSha256" => {
							if file_sha256.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							file_sha256 = Some(map.next_value::<String>()?);
						}
						"bytes" => {
							if bytes.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							bytes = Some(map.next_value::<u64>()?);
						}
						"mediaType" => {
							if media_type.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							media_type = Some(map.next_value::<Option<String>>()?);
						}
						"executable" => {
							if executable.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							executable = Some(map.next_value::<Option<bool>>()?);
						}
						"chunks" => {
							if chunks.is_some() {
								return Err(de::Error::custom("Manifest has an unknown shape"));
							}
							chunks = Some(map.next_value::<RawManifestChunks>()?);
						}
						_ => return Err(de::Error::custom("Manifest has an unknown shape")),
					}
				}
				let v2 = match schema.as_deref() {
					Some("qorpera.cloud-file-manifest/v2") => {
						if executable.is_none() {
							return Err(de::Error::custom("Manifest has an unknown shape"));
						}
						true
					}
					Some("qorpera.cloud-file-manifest/v1") => {
						if executable.is_some() {
							return Err(de::Error::custom("Manifest has an unknown shape"));
						}
						false
					}
					_ => return Err(de::Error::custom("Manifest has an unknown shape")),
				};
				let (Some(file_sha256), Some(bytes), Some(media_type), Some(chunks)) =
					(file_sha256, bytes, media_type, chunks)
				else {
					return Err(de::Error::custom("Manifest has an unknown shape"));
				};
				Ok(RawManifest {
					v2,
					file_sha256,
					bytes,
					media_type,
					executable: executable.flatten(),
					chunks: chunks.0,
				})
			}
		}
		deserializer.deserialize_map(ManifestVisitor)
	}
}

fn parse_manifest_raw(raw: &[u8], media: &MediaInterner) -> Result<ParsedManifest, ObjectError> {
	let text = std::str::from_utf8(raw).map_err(|_| ObjectError::Integrity("Manifest is not JSON".to_string()))?;
	let parsed: RawManifest = serde_json::from_str(text).map_err(|err| {
		if err.is_syntax() || err.is_eof() {
			return ObjectError::Integrity("Manifest is not JSON".to_string());
		}
		let msg = err.to_string();
		if msg.contains("Manifest is not an object") {
			ObjectError::Integrity("Manifest is not an object".to_string())
		} else if msg.contains("Manifest has an unknown shape") {
			ObjectError::Integrity("Manifest has an unknown shape".to_string())
		} else if msg.contains("Manifest chunk is invalid") {
			ObjectError::Integrity("Manifest chunk is invalid".to_string())
		} else {
			ObjectError::Integrity("Manifest does not match its entry".to_string())
		}
	})?;
	let file_sha256 = parse_hex_sha256(&parsed.file_sha256)
		.ok_or_else(|| ObjectError::Integrity("Manifest does not match its entry".to_string()))?;
	let mut start = 0u64;
	let total_chunks = parsed.chunks.len();
	let mut chunks = Vec::with_capacity(total_chunks);
	for (idx, item) in parsed.chunks.into_iter().enumerate() {
		let sha_bytes =
			parse_hex_sha256(&item.sha256).ok_or_else(|| ObjectError::Integrity("Manifest chunk is invalid".to_string()))?;
		if item.bytes < 1 || item.bytes > CHUNK_BYTES as u64 {
			return Err(ObjectError::Integrity("Manifest chunk is invalid".to_string()));
		}
		if !parsed.v2 && idx + 1 < total_chunks && item.bytes != CHUNK_BYTES as u64 {
			return Err(ObjectError::Integrity("Manifest chunk is invalid".to_string()));
		}
		chunks.push(ManifestChunk { sha256: item.sha256, sha256_bytes: sha_bytes, bytes: item.bytes as usize, start });
		start = start
			.checked_add(item.bytes)
			.ok_or_else(|| ObjectError::Integrity("Manifest chunks do not add up to the file".to_string()))?;
	}
	if start != parsed.bytes {
		return Err(ObjectError::Integrity("Manifest chunks do not add up to the file".to_string()));
	}
	let media_id = match parsed.media_type.as_deref() {
		Some(s) => media.intern_id(s),
		None => MEDIA_NONE,
	};
	Ok(ParsedManifest {
		v2: parsed.v2,
		file_sha256,
		bytes: parsed.bytes,
		media_id,
		media_type: parsed.media_type,
		executable: parsed.executable,
		chunks,
	})
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchCursor {
	pub path: String,
	pub version: String,
	pub offset: u64,
	pub line: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
	pub path: String,
	pub kind: String,
	pub line: u64,
	pub text: String,
	pub version: String,
	pub offset: u64,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub target: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub before: Option<Vec<String>>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub after: Option<Vec<String>>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub from: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchFile {
	pub path: String,
	pub version: String,
	pub count: u64,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub partial: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PageState {
	pub hit_bytes: usize,
	pub hits_count: usize,
	pub reads_count: usize,
	pub read_bytes: usize,
	pub examined: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WorkerEntry {
	#[serde(default)]
	pub i: u32,
	pub k: u8,
	pub p: String,
	pub v: String,
	#[serde(default)]
	pub m: Option<String>,
	#[serde(default)]
	pub f: Option<String>,
	#[serde(default)]
	pub b: u64,
	#[serde(default)]
	pub t: Option<String>,
	#[serde(default)]
	pub x: bool,
	#[serde(default)]
	pub tg: Option<String>,
	pub rb: usize,
	#[serde(default)]
	pub gm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRequest {
	pub id: u64,
	#[serde(default)]
	pub snapshot_id: Option<u64>,
	#[serde(default)]
	pub profile_id: Option<String>,
	pub version: u8,
	pub query: Option<String>,
	pub regex: bool,
	pub path: String,
	#[serde(default)]
	pub glob: Option<String>,
	pub names_only: bool,
	pub files_only: bool,
	pub case_sensitive: bool,
	pub context: usize,
	pub links: bool,
	pub after: Option<SearchCursor>,
	pub slice_ms: u64,
	#[serde(default)]
	pub longest_line: Option<usize>,
	#[serde(default)]
	pub piece_bytes: Option<usize>,
	#[serde(default)]
	pub state: PageState,
	#[serde(default)]
	pub entries: Vec<WorkerEntry>,
}

fn default_true() -> bool {
	true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncTreeMessage {
	id: u64,
	snapshot_id: u64,
	#[serde(default)]
	append: bool,
	#[serde(default = "default_true")]
	complete: bool,
	entries: Vec<WorkerEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchTreeMessage {
	id: u64,
	base_snapshot_id: u64,
	snapshot_id: u64,
	#[serde(default)]
	upserts: Vec<WorkerEntry>,
	#[serde(default)]
	removes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DropTreeMessage {
	#[serde(default)]
	id: u64,
	snapshot_id: u64,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum TaggedWorkerMessage {
	SyncTree(SyncTreeMessage),
	PatchTree(PatchTreeMessage),
	DropTree(DropTreeMessage),
	Search(WorkerRequest),
}

enum WorkerMessage {
	SyncTree(SyncTreeMessage),
	PatchTree(PatchTreeMessage),
	DropTree(DropTreeMessage),
	Search(WorkerRequest),
}

fn parse_worker_message(bytes: &[u8]) -> Result<WorkerMessage, serde_json::Error> {
	let head = &bytes[..bytes.len().min(256)];
	if memchr::memmem::find(head, b"\"op\"").is_some() {
		if let Ok(tagged) = serde_json::from_slice::<TaggedWorkerMessage>(bytes) {
			return Ok(match tagged {
				TaggedWorkerMessage::SyncTree(m) => WorkerMessage::SyncTree(m),
				TaggedWorkerMessage::PatchTree(m) => WorkerMessage::PatchTree(m),
				TaggedWorkerMessage::DropTree(m) => WorkerMessage::DropTree(m),
				TaggedWorkerMessage::Search(m) => WorkerMessage::Search(m),
			});
		}
		return serde_json::from_slice::<WorkerRequest>(bytes).map(WorkerMessage::Search);
	}
	match serde_json::from_slice::<WorkerRequest>(bytes) {
		Ok(req) => Ok(WorkerMessage::Search(req)),
		Err(err) => match serde_json::from_slice::<TaggedWorkerMessage>(bytes) {
			Ok(TaggedWorkerMessage::SyncTree(m)) => Ok(WorkerMessage::SyncTree(m)),
			Ok(TaggedWorkerMessage::PatchTree(m)) => Ok(WorkerMessage::PatchTree(m)),
			Ok(TaggedWorkerMessage::DropTree(m)) => Ok(WorkerMessage::DropTree(m)),
			Ok(TaggedWorkerMessage::Search(m)) => Ok(WorkerMessage::Search(m)),
			Err(_) => Err(err),
		},
	}
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerOk {
	pub hits: Vec<SearchHit>,
	pub files: Vec<SearchFile>,
	pub searched: u64,
	pub binary: u64,
	pub unreadable: u64,
	pub long_lines: u64,
	#[serde(skip_serializing_if = "Vec::is_empty")]
	pub read_indices: Vec<u32>,
	#[serde(skip_serializing_if = "Vec::is_empty")]
	pub read_ranges: Vec<u32>,
	pub logs: Vec<String>,
	pub next: Option<SearchCursor>,
	pub done: bool,
	pub state: PageState,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerError {
	pub kind: &'static str,
	pub message: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub entry_index: Option<u32>,
}

impl WorkerError {
	fn simple(kind: &'static str, message: impl Into<String>) -> Self {
		Self { kind, message: message.into(), entry_index: None }
	}
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResponse {
	pub id: u64,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub synced: Option<bool>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub ok: Option<WorkerOk>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub error: Option<WorkerError>,
}

fn tree_order(a: &str, b: &str) -> Ordering {
	if a == b {
		return Ordering::Equal;
	}
	if a.is_empty() {
		return Ordering::Less;
	}
	if b.is_empty() {
		return Ordering::Greater;
	}
	let ab = a.as_bytes();
	let bb = b.as_bytes();
	let mut ai = 0usize;
	let mut bi = 0usize;
	loop {
		let a_slash = memchr::memchr(b'/', &ab[ai..]).map(|p| ai + p);
		let b_slash = memchr::memchr(b'/', &bb[bi..]).map(|p| bi + p);
		let a_end = a_slash.unwrap_or(ab.len());
		let b_end = b_slash.unwrap_or(bb.len());
		let ord = ab[ai..a_end].cmp(&bb[bi..b_end]);
		if ord != Ordering::Equal {
			return ord;
		}
		match (a_slash, b_slash) {
			(None, None) => return Ordering::Equal,
			(None, Some(_)) => return Ordering::Less,
			(Some(_), None) => return Ordering::Greater,
			(Some(as_), Some(bs_)) => {
				ai = as_ + 1;
				bi = bs_ + 1;
			}
		}
	}
}

#[inline]
fn is_descendant(entry_path: &str, dir_path: &str) -> bool {
	if dir_path.is_empty() {
		return true;
	}
	entry_path.len() > dir_path.len()
		&& entry_path.as_bytes()[dir_path.len()] == b'/'
		&& entry_path.as_bytes().starts_with(dir_path.as_bytes())
}

fn slice_tree(tree: &CompactTree, path: &str, from: Option<&str>) -> std::ops::Range<usize> {
	let n = tree.len();
	let (lo, hi) = if path.is_empty() {
		(0usize, n)
	} else {
		let start = tree.partition_point(|p| tree_order(p, path) == Ordering::Less);
		if start >= n || tree.path(start) != path {
			return 0..0;
		}
		if tree.entries[start].kind_code() != 1 {
			(start, start + 1)
		} else {
			let rel_end = tree.partition_point_in(start + 1..n, |p| is_descendant(p, path));
			(start, start + 1 + rel_end)
		}
	};
	if lo >= hi {
		return 0..0;
	}
	let Some(f) = from else {
		return lo..hi;
	};
	if f == path {
		return lo..hi;
	}
	let under_path = if path.is_empty() { true } else { is_descendant(f, path) };
	if !under_path {
		if !path.is_empty() && tree_order(f, path) == Ordering::Less {
			return lo..hi;
		}
		return 0..0;
	}
	if !path.is_empty() && tree.entries[lo].kind_code() != 1 {
		return 0..0;
	}
	let search_start = if !path.is_empty() || tree.path(lo).is_empty() { lo + 1 } else { lo };
	let rel = tree.partition_point_in(search_start..hi, |p| tree_order(p, f) == Ordering::Less);
	(search_start + rel)..hi
}

enum GlobPart {
	DoubleStar,
	Pattern(String),
}

enum SimpleNameGlob {
	Exact(String),
	Affix { prefix: String, suffix: String },
}

struct SingleGlob {
	parts: Vec<GlobPart>,
	name_only: bool,
	simple_name: Option<SimpleNameGlob>,
}

impl SingleGlob {
	fn parse(glob: &str) -> Self {
		let name_only = !glob.contains('/');
		let mut simple_name = None;
		if name_only && !glob.contains('?') {
			if let Some(first_star) = glob.find('*') {
				let bytes = glob.as_bytes();
				let mut star_end = first_star;
				while star_end < bytes.len() && bytes[star_end] == b'*' {
					star_end += 1;
				}
				if !glob[star_end..].contains('*') {
					simple_name = Some(SimpleNameGlob::Affix {
						prefix: glob[..first_star].to_string(),
						suffix: glob[star_end..].to_string(),
					});
				}
			} else {
				simple_name = Some(SimpleNameGlob::Exact(glob.to_string()));
			}
		}
		let parts = glob
			.split('/')
			.map(|part| {
				if part == "**" {
					GlobPart::DoubleStar
				} else {
					GlobPart::Pattern(part.to_string())
				}
			})
			.collect();
		Self { parts, name_only, simple_name }
	}

	fn matches_entry(&self, entry_path: &str, request_path: &str) -> bool {
		if entry_path == request_path {
			return self.matches_rel(basename(entry_path));
		}
		let rel = if request_path.is_empty() {
			entry_path
		} else if entry_path.len() > request_path.len() {
			&entry_path[request_path.len() + 1..]
		} else {
			entry_path
		};
		self.matches_rel(rel)
	}

	fn matches_rel(&self, rel: &str) -> bool {
		if self.name_only {
			let name = basename(rel);
			if let Some(simple) = &self.simple_name {
				return match simple {
					SimpleNameGlob::Exact(v) => name == v,
					SimpleNameGlob::Affix { prefix, suffix } => {
						name.len() >= prefix.len() + suffix.len()
							&& name.starts_with(prefix.as_str())
							&& name.ends_with(suffix.as_str())
					}
				};
			}
			return match &self.parts[0] {
				GlobPart::DoubleStar => true,
				GlobPart::Pattern(pat) => glob_name_matches_str(pat, name),
			};
		}
		let mut stack_segs = [""; 32];
		let mut count = 0usize;
		let mut overflow: Option<Vec<&str>> = None;
		for seg in rel.split('/') {
			if let Some(v) = overflow.as_mut() {
				v.push(seg);
			} else if count < stack_segs.len() {
				stack_segs[count] = seg;
				count += 1;
			} else {
				let mut v = Vec::with_capacity(64);
				v.extend_from_slice(&stack_segs);
				v.push(seg);
				overflow = Some(v);
			}
		}
		let names: &[&str] = match &overflow {
			Some(v) => v.as_slice(),
			None => &stack_segs[..count],
		};
		let mut p = 0usize;
		let mut n = 0usize;
		let mut star: Option<usize> = None;
		let mut mark = 0usize;
		while n < names.len() {
			match self.parts.get(p) {
				Some(GlobPart::Pattern(pat)) if glob_name_matches_str(pat, names[n]) => {
					p += 1;
					n += 1;
				}
				Some(GlobPart::DoubleStar) => {
					star = Some(p);
					p += 1;
					mark = n;
				}
				_ => {
					if let Some(st) = star {
						p = st + 1;
						mark += 1;
						n = mark;
					} else {
						return false;
					}
				}
			}
		}
		while matches!(self.parts.get(p), Some(GlobPart::DoubleStar)) {
			p += 1;
		}
		p == self.parts.len()
	}
}

struct CompiledGlob {
	includes: Vec<SingleGlob>,
	excludes: Vec<SingleGlob>,
}

impl CompiledGlob {
	fn parse(glob: &str) -> Option<Self> {
		let mut includes = Vec::new();
		let mut excludes = Vec::new();
		if glob.starts_with('!') || glob.contains(",!") {
			for raw in glob.split(',') {
				let token = raw.trim();
				if token.is_empty() {
					continue;
				}
				if let Some(neg) = token.strip_prefix('!') {
					if !neg.is_empty() {
						excludes.push(SingleGlob::parse(neg));
					}
				} else {
					includes.push(SingleGlob::parse(token));
				}
			}
		} else if !glob.is_empty() {
			includes.push(SingleGlob::parse(glob));
		}
		if includes.is_empty() && excludes.is_empty() {
			None
		} else {
			Some(Self { includes, excludes })
		}
	}

	fn matches_entry(&self, entry_path: &str, request_path: &str) -> bool {
		if !self.includes.is_empty() && !self.includes.iter().any(|g| g.matches_entry(entry_path, request_path)) {
			return false;
		}
		!self.excludes.iter().any(|g| g.matches_entry(entry_path, request_path))
	}
}

fn glob_name_matches_ascii(pattern: &[u8], name: &[u8]) -> bool {
	let mut p = 0usize;
	let mut n = 0usize;
	let mut star: Option<usize> = None;
	let mut mark = 0usize;
	while n < name.len() {
		if p < pattern.len() && pattern[p] != b'*' && (pattern[p] == b'?' || pattern[p] == name[n]) {
			p += 1;
			n += 1;
		} else if p < pattern.len() && pattern[p] == b'*' {
			star = Some(p);
			p += 1;
			mark = n;
		} else if let Some(st) = star {
			p = st + 1;
			mark += 1;
			n = mark;
		} else {
			return false;
		}
	}
	while p < pattern.len() && pattern[p] == b'*' {
		p += 1;
	}
	p == pattern.len()
}

fn glob_name_matches_str(pattern: &str, name: &str) -> bool {
	if pattern.is_ascii() && name.is_ascii() {
		return glob_name_matches_ascii(pattern.as_bytes(), name.as_bytes());
	}
	let mut p = 0usize;
	let mut n = 0usize;
	let mut star: Option<usize> = None;
	let mut mark = 0usize;
	while n < name.len() {
		let n_ch = name[n..].chars().next().unwrap();
		if p < pattern.len() {
			let p_ch = pattern[p..].chars().next().unwrap();
			if p_ch == '*' {
				star = Some(p);
				p += 1;
				mark = n;
				continue;
			}
			if p_ch == '?' || p_ch == n_ch {
				p += p_ch.len_utf8();
				n += n_ch.len_utf8();
				continue;
			}
		}
		if let Some(st) = star {
			p = st + 1;
			let m_ch = name[mark..].chars().next().unwrap();
			mark += m_ch.len_utf8();
			n = mark;
		} else {
			return false;
		}
	}
	while p < pattern.len() && pattern.as_bytes()[p] == b'*' {
		p += 1;
	}
	p == pattern.len()
}

#[inline]
fn push_read_range(ranges: &mut Vec<u32>, idx: u32) {
	let len = ranges.len();
	if len >= 2 {
		let start = ranges[len - 2];
		let count = ranges[len - 1];
		if start.wrapping_add(count) == idx {
			ranges[len - 1] = count + 1;
			return;
		}
	}
	ranges.push(idx);
	ranges.push(1);
}

#[inline]
fn decimal_digits(mut n: u64) -> usize {
	if n == 0 {
		return 1;
	}
	let mut d = 0;
	while n > 0 {
		d += 1;
		n /= 10;
	}
	d
}

#[inline]
fn shown_line(path: &str, line: u64, text: &str) -> usize {
	path.len() + decimal_digits(line) + text.len() + 4
}

fn whole_utf8(bytes: &[u8]) -> usize {
	let len = bytes.len();
	let mut start = len;
	while start > 0 && len - start < 3 && (bytes[start - 1] & 0xc0) == 0x80 {
		start -= 1;
	}
	if start == 0 {
		return len;
	}
	let lead = bytes[start - 1];
	let size = if lead >= 0xf0 {
		4
	} else if lead >= 0xe0 {
		3
	} else if lead >= 0xc0 {
		2
	} else {
		1
	};
	if len - (start - 1) >= size { len } else { start - 1 }
}

#[inline]
fn sanitize_char(ch: char) -> char {
	let c = ch as u32;
	if c <= 0x08 || (0x0a..=0x1f).contains(&c) || c == 0x7f { ' ' } else { ch }
}

fn context_text(bytes: &[u8]) -> String {
	let cut = bytes.len().min(HIT_CHARS * 4 + 4);
	let slice = &bytes[..whole_utf8(&bytes[..cut])];
	let decoded = String::from_utf8_lossy(slice);
	let mut out = String::with_capacity(decoded.len().min(HIT_CHARS * 4));
	let mut count = 0usize;
	for ch in decoded.chars() {
		if count == HIT_CHARS {
			out.push('…');
			return out;
		}
		out.push(sanitize_char(ch));
		count += 1;
	}
	out
}

fn around(line: &str, found_folded_byte: usize, raw_byte_offset: bool) -> String {
	if line.is_ascii() {
		let bytes = line.as_bytes();
		if bytes.len() <= HIT_CHARS {
			let mut out = String::with_capacity(bytes.len());
			for &b in bytes {
				out.push(sanitize_char(b as char));
			}
			return out;
		}
		let at = found_folded_byte.min(bytes.len());
		let start = at.saturating_sub(HIT_CHARS / 4).min(bytes.len() - HIT_CHARS);
		let mut out = String::with_capacity(HIT_CHARS + 6);
		if start > 0 {
			out.push('…');
		}
		for &b in &bytes[start..start + HIT_CHARS] {
			out.push(sanitize_char(b as char));
		}
		if start + HIT_CHARS < bytes.len() {
			out.push('…');
		}
		return out;
	}
	if line.len() <= HIT_CHARS {
		return line.chars().map(sanitize_char).collect();
	}
	if raw_byte_offset {
		let mut target = found_folded_byte.min(line.len());
		while target > 0 && !line.is_char_boundary(target) {
			target -= 1;
		}
		let mut start_byte = target;
		let mut back = 0usize;
		for (idx, _) in line[..target].char_indices().rev() {
			start_byte = idx;
			back += 1;
			if back >= HIT_CHARS / 4 {
				break;
			}
		}
		let mut taken = 0usize;
		let mut end_byte = start_byte;
		for (rel, ch) in line[start_byte..].char_indices() {
			taken += 1;
			end_byte = start_byte + rel + ch.len_utf8();
			if taken == HIT_CHARS {
				break;
			}
		}
		if taken < HIT_CHARS && start_byte > 0 {
			let mut need = HIT_CHARS - taken;
			for (idx, _) in line[..start_byte].char_indices().rev() {
				start_byte = idx;
				need -= 1;
				if need == 0 {
					break;
				}
			}
			end_byte = line.len();
		}
		if start_byte == 0 && end_byte == line.len() {
			return line.chars().map(sanitize_char).collect();
		}
		let mut out = String::with_capacity(HIT_CHARS * 2 + 6);
		if start_byte > 0 {
			out.push('…');
		}
		for ch in line[start_byte..end_byte].chars() {
			out.push(sanitize_char(ch));
		}
		if end_byte < line.len() {
			out.push('…');
		}
		return out;
	}
	let mut ring: VecDeque<char> = VecDeque::with_capacity(HIT_CHARS + 1);
	let mut folded_bytes = 0usize;
	let mut found_at: Option<usize> = None;
	let mut chars_seen = 0usize;
	let mut iter = line.chars();
	while let Some(ch) = iter.next() {
		if found_at.is_none() && folded_bytes >= found_folded_byte {
			found_at = Some(chars_seen);
		}
		folded_bytes += fold_char_utf8_len(ch);
		if ring.len() == HIT_CHARS {
			ring.pop_front();
		}
		ring.push_back(sanitize_char(ch));
		chars_seen += 1;
		if let Some(at) = found_at {
			let want_start = at.saturating_sub(HIT_CHARS / 4);
			if chars_seen >= want_start + HIT_CHARS {
				let has_more = iter.next().is_some();
				let mut out = String::with_capacity(HIT_CHARS * 2 + 6);
				if want_start > 0 {
					out.push('…');
				}
				for c in ring {
					out.push(c);
				}
				if has_more {
					out.push('…');
				}
				return out;
			}
		}
	}
	if chars_seen <= HIT_CHARS {
		return ring.into_iter().collect();
	}
	let mut out = String::with_capacity(HIT_CHARS * 2 + 6);
	out.push('…');
	for c in ring {
		out.push(c);
	}
	out
}

#[derive(Clone, Copy)]
enum ChunkJump<'a> {
	RawBytes,
	AsciiIcase,
	RegexUtf8(&'a str),
	RegexAsciiFolded,
}

enum Matcher {
	Always,
	Literal {
		query_folded: String,
		raw_finder: Option<Finder<'static>>,
		folded_finder: Option<Finder<'static>>,
		case_sensitive: bool,
	},
	Pattern {
		regex: Arc<Regex>,
	},
}

impl Matcher {
	fn build_cached(
		index: &SharedIndex,
		query: Option<&str>,
		regex: bool,
		case_sensitive: bool,
	) -> Result<(Self, CompiledTrigramQuery), PatternError> {
		let Some(q) = query else {
			return Ok((Self::Always, CompiledTrigramQuery::All));
		};
		if regex {
			let cached = index.get_or_compile_regex(q, case_sensitive)?;
			return Ok((Self::Pattern { regex: Arc::clone(&cached.regex) }, cached.trigram_query.clone()));
		}
		let folded = fold_text(q);
		let tq = CompiledTrigramQuery::from_query(&trigrams_of_bytes(folded.as_bytes()));
		let raw_finder = if case_sensitive && !q.is_empty() && !q.contains('\u{fffd}') {
			Some(Finder::new(q.as_bytes()).into_owned())
		} else {
			None
		};
		let query_match = if case_sensitive { q.to_string() } else { folded };
		let folded_finder = if raw_finder.is_none() && !query_match.is_empty() {
			Some(Finder::new(query_match.as_bytes()).into_owned())
		} else {
			None
		};
		Ok((Self::Literal { query_folded: query_match, raw_finder, folded_finder, case_sensitive }, tq))
	}

	fn uses_raw_byte_offsets(&self) -> bool {
		match self {
			Self::Always => true,
			Self::Literal { case_sensitive, .. } => *case_sensitive,
			Self::Pattern { regex } => !regex.runs_on_folded(),
		}
	}

	fn literal_single_line_needle_len(&self) -> Option<usize> {
		match self {
			Self::Literal { query_folded, raw_finder, case_sensitive, .. }
				if (raw_finder.is_some() || (!*case_sensitive && query_folded.is_ascii()))
					&& !query_folded.is_empty()
					&& !query_folded.as_bytes().contains(&b'\n') =>
			{
				Some(query_folded.len())
			}
			_ => None,
		}
	}

	fn find_str(&self, text: &str) -> Option<usize> {
		match self {
			Self::Always => Some(0),
			Self::Literal { query_folded, raw_finder, folded_finder, case_sensitive } => {
				if *case_sensitive {
					if query_folded.is_empty() {
						Some(0)
					} else if let Some(finder) = raw_finder {
						finder.find(text.as_bytes())
					} else if let Some(finder) = folded_finder {
						finder.find(text.as_bytes())
					} else {
						text.find(query_folded.as_str())
					}
				} else if text.is_ascii() && query_folded.is_ascii() {
					find_subslice_ascii_icase(text.as_bytes(), query_folded.as_bytes())
				} else if query_folded.is_empty() {
					Some(0)
				} else {
					let folded = fold_text(text);
					if let Some(finder) = folded_finder {
						finder.find(folded.as_bytes())
					} else {
						folded.find(query_folded.as_str())
					}
				}
			}
			Self::Pattern { regex } => regex.find_in_text(text),
		}
	}

	fn prepare_chunk_jump<'a>(&self, whole: &'a [u8]) -> Option<ChunkJump<'a>> {
		match self {
			Self::Always => None,
			Self::Literal { raw_finder, case_sensitive, query_folded, .. } => {
				if raw_finder.is_some() {
					Some(ChunkJump::RawBytes)
				} else if !*case_sensitive && !query_folded.is_empty() && query_folded.is_ascii() && whole.is_ascii() {
					Some(ChunkJump::AsciiIcase)
				} else {
					None
				}
			}
			Self::Pattern { regex } => {
				if regex.has_text_anchor() {
					None
				} else if !regex.runs_on_folded() {
					std::str::from_utf8(whole).ok().map(ChunkJump::RegexUtf8)
				} else if whole.is_ascii() {
					Some(ChunkJump::RegexAsciiFolded)
				} else {
					None
				}
			}
		}
	}

	fn find_in_chunk_from(&self, whole: &[u8], jump: ChunkJump<'_>, from: usize) -> Option<usize> {
		match (self, jump) {
			(Self::Literal { raw_finder: Some(finder), .. }, ChunkJump::RawBytes) => finder.find(&whole[from..]),
			(Self::Literal { query_folded, .. }, ChunkJump::AsciiIcase) => {
				find_subslice_ascii_icase(&whole[from..], query_folded.as_bytes())
			}
			(Self::Pattern { regex }, ChunkJump::RegexUtf8(s)) => regex.find_in_text(&s[from..]),
			(Self::Pattern { regex }, ChunkJump::RegexAsciiFolded) => regex.find_in_ascii_folded(&whole[from..]),
			_ => None,
		}
	}

	fn chunk_has_match(&self, whole: &[u8]) -> bool {
		match self {
			Self::Always => true,
			Self::Literal { query_folded, raw_finder, folded_finder, case_sensitive } => {
				if let Some(finder) = raw_finder {
					return finder.find(whole).is_some();
				}
				if *case_sensitive {
					let decoded = String::from_utf8_lossy(whole);
					return match folded_finder {
						Some(finder) => finder.find(decoded.as_bytes()).is_some(),
						None => decoded.contains(query_folded.as_str()),
					};
				}
				if whole.is_ascii() && query_folded.is_ascii() {
					return find_subslice_ascii_icase(whole, query_folded.as_bytes()).is_some();
				}
				let folded = fold_text(&String::from_utf8_lossy(whole));
				match folded_finder {
					Some(finder) => finder.find(folded.as_bytes()).is_some(),
					None => folded.contains(query_folded.as_str()),
				}
			}
			Self::Pattern { regex } => {
				if regex.has_text_anchor() {
					// WHY: StartText/EndText evaluate per line in find_str; matching them against a multi-line chunk skips interior lines.
					return true;
				}
				if !regex.runs_on_folded() {
					let decoded = String::from_utf8_lossy(whole);
					return regex.find_in_text(&decoded).is_some();
				}
				if whole.is_ascii() {
					return regex.find_in_ascii_folded(whole).is_some();
				}
				let folded = fold_text(&String::from_utf8_lossy(whole));
				regex.find_in_folded(&folded).is_some()
			}
		}
	}
}

fn count_skipped_lines(slice: &[u8], use_regex: bool, longest_line: usize, line: &mut u64, long_lines: &mut u64) {
	if !use_regex {
		*line += memchr::memchr_iter(b'\n', slice).count() as u64;
		return;
	}
	let mut prev = 0usize;
	for nl in memchr::memchr_iter(b'\n', slice) {
		if nl - prev > longest_line {
			*long_lines += 1;
		}
		*line += 1;
		prev = nl + 1;
	}
}

fn push_context_tail(
	ring: &mut VecDeque<ContextLine>,
	whole: &[u8],
	start: usize,
	end: usize,
	base: u64,
	context: usize,
) {
	if context == 0 || end <= start {
		return;
	}
	let mut tail: Vec<ContextLine> = Vec::with_capacity(context);
	let mut stop = end - 1;
	while tail.len() < context {
		let begin = if stop <= start {
			start
		} else {
			memchr::memrchr(b'\n', &whole[start..stop]).map_or(start, |p| start + p + 1)
		};
		tail.push(ContextLine { text: context_text(&whole[begin..stop]), start: base + begin as u64 });
		if begin <= start {
			break;
		}
		stop = begin - 1;
	}
	if tail.len() >= context {
		ring.clear();
	}
	for item in tail.into_iter().rev() {
		ring.push_back(item);
		if ring.len() > context {
			ring.pop_front();
		}
	}
}

struct ContextLine {
	text: String,
	start: u64,
}

fn basename(path: &str) -> &str {
	match path.rfind('/') {
		Some(i) => &path[i + 1..],
		None => path,
	}
}

fn kind_name(k: u8) -> &'static str {
	match k {
		0 => "file",
		1 => "folder",
		_ => "symlink",
	}
}

fn at_cursor(entry: EntryRef<'_>, offset: u64, line: u64) -> SearchCursor {
	SearchCursor { path: entry.path().to_string(), version: entry.version_string(), offset, line }
}

fn hit_measure(shown: &SearchHit, v2: bool) -> usize {
	if !v2 {
		return serde_json::to_string(shown).unwrap().len();
	}
	if shown.line == 0 {
		let extra = match &shown.target {
			None => 2,
			Some(t) => serde_json::to_string(t).unwrap().len() + 6,
		};
		shown.path.len() + extra
	} else {
		let base = shown_line(&shown.path, shown.line, &shown.text);
		let ctx = match &shown.before {
			None => 0,
			Some(before) => before.iter().fold(3usize, |sum, t| sum + shown_line(&shown.path, shown.line, t)),
		};
		base + ctx
	}
}

struct ActiveChunk {
	chunk_idx: usize,
	sha256: [u8; 32],
	data: Arc<Vec<u8>>,
}

enum PieceSlice {
	Empty,
	Borrowed { data: Arc<Vec<u8>>, start: usize, end: usize },
	Owned(Vec<u8>),
}

impl PieceSlice {
	#[inline]
	fn as_slice(&self) -> &[u8] {
		match self {
			Self::Empty => &[],
			Self::Borrowed { data, start, end } => &data[*start..*end],
			Self::Owned(v) => v.as_slice(),
		}
	}
}

fn read_manifest_slice(
	index: &SharedIndex,
	profile_id: &str,
	profile_uuid: [u8; 16],
	manifest: &ParsedManifest,
	offset: u64,
	length: usize,
	active: &mut Option<ActiveChunk>,
) -> Result<PieceSlice, ObjectError> {
	let end = manifest.bytes.min(offset.saturating_add(length as u64));
	if offset >= end {
		return Ok(PieceSlice::Empty);
	}
	let first = manifest.chunks.partition_point(|c| c.start + c.bytes as u64 <= offset);
	if let Some(chunk) = manifest.chunks.get(first) {
		if chunk.start < end && end <= chunk.start + chunk.bytes as u64 {
			let data = if let Some(cached) =
				active.as_ref().filter(|a| a.chunk_idx == first && a.sha256 == chunk.sha256_bytes)
			{
				cached.data.clone()
			} else {
				let loaded = index.load_chunk(profile_id, profile_uuid, chunk)?;
				*active = Some(ActiveChunk { chunk_idx: first, sha256: chunk.sha256_bytes, data: loaded.clone() });
				loaded
			};
			let from = offset.saturating_sub(chunk.start) as usize;
			let to = (end - chunk.start).min(chunk.bytes as u64) as usize;
			return Ok(PieceSlice::Borrowed { data, start: from, end: to });
		}
	}
	let mut out = Vec::with_capacity((end - offset) as usize);
	for (rel, chunk) in manifest.chunks[first..].iter().enumerate() {
		if chunk.start >= end {
			break;
		}
		let chunk_idx = first + rel;
		let data = if let Some(cached) =
			active.as_ref().filter(|a| a.chunk_idx == chunk_idx && a.sha256 == chunk.sha256_bytes)
		{
			cached.data.clone()
		} else {
			let loaded = index.load_chunk(profile_id, profile_uuid, chunk)?;
			*active = Some(ActiveChunk { chunk_idx, sha256: chunk.sha256_bytes, data: loaded.clone() });
			loaded
		};
		let from = offset.saturating_sub(chunk.start) as usize;
		let to = (end - chunk.start).min(chunk.bytes as u64) as usize;
		out.extend_from_slice(&data[from..to]);
	}
	Ok(PieceSlice::Owned(out))
}

struct InvUpdate {
	doc_id: u32,
	info: DocInfo,
	trigrams: Option<Vec<u32>>,
}

struct InvFlushGuard<'a> {
	inverted: Option<&'a RwLock<InvertedIndex>>,
	profile_uuid: Option<[u8; 16]>,
	updates: Vec<InvUpdate>,
}

impl<'a> InvFlushGuard<'a> {
	fn flush(&mut self) {
		if self.updates.is_empty() {
			return;
		}
		if let (Some(inv), Some(uuid)) = (self.inverted, self.profile_uuid) {
			// WHY: parallel prefetch workers collect updates out of doc_id order; sorting preserves O(1) monotonic varint appends.
			self.updates.sort_unstable_by_key(|u| u.doc_id);
			let mut guard = inv.write().unwrap();
			for upd in self.updates.drain(..) {
				let _ = guard.record_doc(uuid, upd.doc_id, upd.info, upd.trigrams.as_deref());
			}
		} else {
			self.updates.clear();
		}
	}

	fn flush_incremental(
		&mut self,
		trigram_query: &CompiledTrigramQuery,
		inv_candidates_gen: &mut Option<u64>,
		inv_active: &mut bool,
		inv_candidates: &mut Option<Vec<u32>>,
	) {
		if self.updates.is_empty() {
			return;
		}
		let (Some(inv), Some(uuid)) = (self.inverted, self.profile_uuid) else {
			self.updates.clear();
			return;
		};
		// WHY: parallel prefetch workers collect updates out of doc_id order; sorting preserves O(1) monotonic varint appends.
		self.updates.sort_unstable_by_key(|u| u.doc_id);
		let mut guard = inv.write().unwrap();
		guard.adopt_carried();
		let can_update = *inv_candidates_gen == Some(guard.generation);
		let had_indexed = guard.indexed_docs > 0;
		let query_is_all = matches!(trigram_query, CompiledTrigramQuery::All);
		let mut new_hits: Vec<u32> = Vec::new();
		for upd in self.updates.drain(..) {
			let doc_id = upd.doc_id;
			let tris = upd.trigrams;
			let recorded_kind = guard.record_doc(uuid, doc_id, upd.info, tris.as_deref());
			if can_update && recorded_kind == Some(DOC_INDEXED) && !query_is_all {
				if let Some(ref ts) = tris {
					if trigram_query.matches_sorted_trigrams(ts) {
						new_hits.push(doc_id);
					}
				}
			}
		}
		if can_update && guard.profile_uuid == Some(uuid) {
			if guard.indexed_docs > 0 {
				if !*inv_active {
					if !had_indexed {
						*inv_active = true;
						*inv_candidates = if query_is_all {
							None
						} else {
							new_hits.dedup();
							Some(new_hits)
						};
						*inv_candidates_gen = Some(guard.generation);
					}
				} else {
					if !new_hits.is_empty() {
						if let Some(ref mut cands) = inv_candidates {
							new_hits.dedup();
							*cands = union_sorted(cands, &new_hits);
						}
					}
					*inv_candidates_gen = Some(guard.generation);
				}
			} else {
				*inv_candidates_gen = Some(guard.generation);
			}
		}
	}
}

impl Drop for InvFlushGuard<'_> {
	fn drop(&mut self) {
		self.flush();
	}
}

fn sync_inv_candidates(
	guard: &InvertedIndex,
	profile_uuid: [u8; 16],
	trigram_query: &CompiledTrigramQuery,
	inv_candidates_gen: &mut Option<u64>,
	inv_active: &mut bool,
	inv_candidates: &mut Option<Vec<u32>>,
) {
	// WHY: concurrent searches on the same snapshot can record new docs between guard drops; re-evaluate whenever generation advances.
	if *inv_candidates_gen != Some(guard.generation) {
		*inv_candidates_gen = Some(guard.generation);
		if guard.profile_uuid == Some(profile_uuid) && guard.indexed_docs > 0 {
			*inv_active = true;
			*inv_candidates = guard.eval_query(trigram_query);
		} else {
			*inv_active = false;
			*inv_candidates = None;
		}
	}
}

pub fn execute_search(index: &SharedIndex, req: &WorkerRequest) -> Result<WorkerOk, WorkerError> {
	let resolved_tree = req.snapshot_id.and_then(|sid| index.get_tree(sid));
	execute_search_with_tree(index, req, resolved_tree)
}

fn execute_search_with_tree(
	index: &SharedIndex,
	req: &WorkerRequest,
	resolved_tree: Option<ResolvedTree>,
) -> Result<WorkerOk, WorkerError> {
	let v2 = req.version == 2;
	let use_regex = v2 && req.regex;
	let files_only = v2 && req.files_only;
	let context = if v2 { req.context.min(5) } else { 0 };
	let (matcher, trigram_query) =
		Matcher::build_cached(index, req.query.as_deref(), use_regex, req.case_sensitive)
			.map_err(|e| WorkerError::simple("pattern", e.0))?;
	let raw_offsets = matcher.uses_raw_byte_offsets();
	let use_ranges = req.snapshot_id.is_some();
	let synced_tree = if use_ranges {
		Some(resolved_tree.ok_or_else(|| WorkerError::simple("missing_tree", "Synced tree snapshot not found"))?)
	} else {
		None
	};
	let inline_tree = if use_ranges { CompactTree::new() } else { CompactTree::from_wire(&req.entries, &index.media) };
	let glob = if use_ranges { req.glob.as_deref().and_then(CompiledGlob::parse) } else { None };
	let tree_ref: &CompactTree = match &synced_tree {
		Some(resolved) => resolved.tree.as_ref(),
		None => &inline_tree,
	};
	let synced_inv: Option<&RwLock<InvertedIndex>> = synced_tree.as_ref().map(|r| r.inverted.as_ref());
	let entry_range = if use_ranges {
		slice_tree(tree_ref, &req.path, req.after.as_ref().map(|a| a.path.as_str()))
	} else {
		0..tree_ref.len()
	};
	let range_end = entry_range.end;
	let deadline = Instant::now() + Duration::from_millis(req.slice_ms);
	let piece_bytes = req
		.piece_bytes
		.unwrap_or(if use_regex { DEFAULT_REGEX_PIECE_BYTES } else { DEFAULT_PIECE_BYTES })
		.max(1);
	let longest_line = req.longest_line.unwrap_or(DEFAULT_LONGEST_LINE).max(1);
	let overlap = req.query.as_deref().map_or(0, str::len) * 3 + 4;
	let budget = if v2 { SHOWN_BYTES } else { HITS_BYTES };

	let mut state = req.state.clone();
	let mut hits: Vec<SearchHit> = Vec::new();
	let mut files: Vec<SearchFile> = Vec::new();
	let mut read_indices: Vec<u32> = Vec::new();
	let mut read_ranges: Vec<u32> = Vec::new();
	let mut logs: Vec<String> = Vec::new();
	let mut searched: u64 = 0;
	let mut binary: u64 = 0;
	let mut unreadable: u64 = 0;
	let mut long_lines: u64 = 0;
	let mut profile_uuid_checked: Option<[u8; 16]> = None;
	let mut inv_candidates_gen: Option<u64> = None;
	let mut inv_candidates: Option<Vec<u32>> = None;
	let mut inv_active = false;
	let mut prefetched_until: usize = 0;
	let mut inv_flush = InvFlushGuard { inverted: synced_inv, profile_uuid: None, updates: Vec::new() };

	let record_read = |entry: EntryRef<'_>,
	                   entry_idx: u32,
	                   state: &mut PageState,
	                   read_indices: &mut Vec<u32>,
	                   read_ranges: &mut Vec<u32>| {
		if entry.version_is_empty() {
			return;
		}
		if use_ranges {
			push_read_range(read_ranges, entry_idx);
		} else {
			read_indices.push(entry_idx);
		}
		state.reads_count += 1;
		state.read_bytes += entry.rb();
	};

	let push_hit = |shown: SearchHit, state: &mut PageState, hits: &mut Vec<SearchHit>| -> bool {
		let bytes = hit_measure(&shown, v2);
		if state.hits_count > 0 && state.hit_bytes + bytes > budget {
			return false;
		}
		hits.push(shown);
		state.hits_count += 1;
		state.hit_bytes += bytes;
		true
	};

	let mut inv_read_guard: Option<std::sync::RwLockReadGuard<'_, InvertedIndex>> = None;

	for tree_idx in entry_range {
		let entry = tree_ref.entry(tree_idx);
		let entry_idx = if use_ranges { tree_idx as u32 } else { entry.inline_i() };
		let entry_path = entry.path();
		let kind = entry.kind_code();
		let entry_bytes = entry.bytes();
		if kind == 2 && !req.links {
			continue;
		}
		let glob_matched = if use_ranges {
			glob.as_ref().map_or(true, |g| g.matches_entry(entry_path, &req.path))
		} else {
			entry.gm()
		};
		let is_text = !req.names_only && kind == 0 && entry_bytes > 0 && glob_matched;
		if state.examined > 0
			&& (state.reads_count >= READS_PER_ANSWER
				|| state.read_bytes >= READS_BYTES
				|| Instant::now() >= deadline
				|| (files_only && is_text && state.hit_bytes + shown_line(entry_path, 0, "") + 8 > budget))
		{
			drop(inv_read_guard);
			return Ok(WorkerOk {
				hits,
				files,
				searched,
				binary,
				unreadable,
				long_lines,
				read_indices,
				read_ranges,
				logs,
				next: Some(at_cursor(entry, 0, 0)),
				done: true,
				state,
			});
		}
		state.examined += 1;
		if kind == 1 {
			record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
			if req.names_only
				&& entry_path != req.path.as_str()
				&& !entry.version_is_empty()
				&& glob_matched
				&& matcher.find_str(basename(entry_path)).is_some()
			{
				let hit = SearchHit {
					path: entry_path.to_string(),
					kind: "folder".to_string(),
					line: 0,
					text: String::new(),
					version: entry.version_string(),
					offset: 0,
					target: None,
					before: None,
					after: None,
					from: None,
				};
				if !push_hit(hit, &mut state, &mut hits) {
					drop(inv_read_guard);
					return Ok(WorkerOk {
						hits,
						files,
						searched,
						binary,
						unreadable,
						long_lines,
						read_indices,
						read_ranges,
						logs,
						next: Some(at_cursor(entry, 0, 0)),
						done: true,
						state,
					});
				}
			}
			continue;
		}
		if req.names_only {
			if glob_matched && matcher.find_str(basename(entry_path)).is_some() {
				let hit = SearchHit {
					path: entry_path.to_string(),
					kind: kind_name(kind).to_string(),
					line: 0,
					text: String::new(),
					version: entry.version_string(),
					offset: 0,
					target: if kind == 2 { entry.target().map(str::to_string) } else { None },
					before: None,
					after: None,
					from: None,
				};
				if !push_hit(hit, &mut state, &mut hits) {
					drop(inv_read_guard);
					return Ok(WorkerOk {
						hits,
						files,
						searched,
						binary,
						unreadable,
						long_lines,
						read_indices,
						read_ranges,
						logs,
						next: Some(at_cursor(entry, 0, 0)),
						done: true,
						state,
					});
				}
				record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
			}
			continue;
		}
		if !is_text {
			continue;
		}
		let Some(profile_id) = req.profile_id.as_deref() else {
			drop(inv_read_guard);
			if use_ranges {
				return Err(WorkerError {
					kind: "need_profile",
					message: "Storage profile lookup required".to_string(),
					entry_index: Some(entry_idx),
				});
			}
			return Err(WorkerError::simple(
				"unavailable",
				"The company's objects are not on the storage server now",
			));
		};
		let profile_uuid = match profile_uuid_checked {
			Some(uuid) => uuid,
			None => {
				drop(inv_read_guard.take());
				match index.check_profile_dir(profile_id) {
					Ok(uuid) => {
						profile_uuid_checked = Some(uuid);
						inv_flush.profile_uuid = Some(uuid);
						uuid
					}
					Err(err) => {
						if matches!(err, ObjectError::Unavailable(_)) {
							return Err(WorkerError::simple("unavailable", err.message()));
						}
						logs.push(format!(
							"folder-service: search passed over {} ({}): {}",
							entry_path,
							entry.version_string(),
							err.message()
						));
						unreadable += 1;
						continue;
					}
				}
			}
		};

		let resume = req
			.after
			.as_ref()
			.filter(|a| a.path.as_str() == entry_path && entry.version_eq(&a.version));
		let manifest_sha = entry.manifest_sha();
		let doc_id = entry.doc_id();
		let mut already_indexed = false;

		if resume.is_none() && piece_bytes >= BINARY_PROBE {
			if let Some(inv_lock) = synced_inv {
				if inv_read_guard.is_none() {
					let guard = inv_lock.read().unwrap();
					sync_inv_candidates(
						&guard,
						profile_uuid,
						&trigram_query,
						&mut inv_candidates_gen,
						&mut inv_active,
						&mut inv_candidates,
					);
					if inv_active {
						inv_read_guard = Some(guard);
					}
				}
				if let Some(guard) = inv_read_guard.as_ref() {
					let info = guard.doc_info_of(doc_id);
					match info.kind {
						DOC_BINARY => {
							record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
							binary += 1;
							continue;
						}
						DOC_INDEXED => {
							let long_lines_known = !use_regex
								|| info.max_line_bytes <= longest_line as u64
								|| longest_line == DEFAULT_LONGEST_LINE;
							if long_lines_known
								&& inv_candidates.as_ref().is_some_and(|cands| cands.binary_search(&doc_id).is_err())
							{
								record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
								if use_regex && info.max_line_bytes > longest_line as u64 {
									long_lines += info.long_lines_1m as u64;
								}
								searched += 1;
								continue;
							}
							already_indexed = true;
						}
						_ => {}
					}
				}
			}
		}

		drop(inv_read_guard.take());

		if resume.is_none() && piece_bytes >= BINARY_PROBE && !already_indexed {
			if let Some(m_sha) = manifest_sha {
				let (probe, inv_meta) =
					index.probe_trigram(profile_uuid, m_sha, entry, &trigram_query, use_regex, longest_line);
				if let Some((doc_info, exact_tris)) = inv_meta {
					if synced_inv.is_some() {
						inv_flush.updates.push(InvUpdate {
							doc_id,
							info: doc_info,
							trigrams: exact_tris.map(|t| t.to_vec()),
						});
						if inv_flush.updates.len() >= 64 {
							inv_flush.flush_incremental(
								&trigram_query,
								&mut inv_candidates_gen,
								&mut inv_active,
								&mut inv_candidates,
							);
						}
					}
				}
				match probe {
					TrigramProbe::Miss => {
						if use_ranges
							&& tree_idx >= prefetched_until
							&& entry_bytes <= PREFETCH_MAX_FILE_BYTES
							&& deadline.saturating_duration_since(Instant::now()) >= Duration::from_millis(25)
						{
							let mut batch: Vec<usize> = Vec::with_capacity(PREFETCH_BATCH_SIZE);
							let mut batch_bytes = 0u64;
							let mut rem_reads = READS_PER_ANSWER.saturating_sub(state.reads_count);
							let mut rem_read_bytes = READS_BYTES.saturating_sub(state.read_bytes);
							let mut scan_end = tree_idx;
							let scan_limit = range_end.min(tree_idx.saturating_add(4096));
							for (scanned, cand_idx) in (tree_idx..scan_limit).enumerate() {
								if (scanned & 63) == 0 && Instant::now() >= deadline {
									break;
								}
								if batch.len() >= PREFETCH_BATCH_SIZE
									|| batch_bytes >= PREFETCH_MAX_BATCH_BYTES
									|| rem_reads == 0
									|| rem_read_bytes == 0
								{
									break;
								}
								scan_end = cand_idx + 1;
								let ce = tree_ref.entry(cand_idx);
								if ce.kind_code() != 0 || ce.bytes() == 0 || ce.bytes() > PREFETCH_MAX_FILE_BYTES {
									continue;
								}
								let c_glob = glob.as_ref().map_or(true, |g| g.matches_entry(ce.path(), &req.path));
								if !c_glob {
									continue;
								}
								let Some(cm_sha) = ce.manifest_sha() else {
									continue;
								};
								if !index.has_trigram(profile_uuid, cm_sha) {
									batch.push(cand_idx);
									batch_bytes += ce.bytes();
									rem_reads = rem_reads.saturating_sub(1);
									rem_read_bytes = rem_read_bytes.saturating_sub(ce.rb());
								}
							}
							prefetched_until = scan_end;
							if batch.len() >= 4 {
								let max_workers = std::thread::available_parallelism()
									.map_or(PREFETCH_THREADS, |n| n.get().clamp(PREFETCH_THREADS, 8));
								let workers = max_workers.min(batch.len());
								let cursor = AtomicUsize::new(0);
								let prefetch_deadline = deadline.checked_sub(Duration::from_millis(15)).unwrap_or(deadline);
								let batch_ref = batch.as_slice();
								let collected: Mutex<Vec<InvUpdate>> = Mutex::new(Vec::with_capacity(batch.len()));
								let run_worker = || {
									let mut local = Vec::new();
									loop {
										if Instant::now() >= prefetch_deadline {
											break;
										}
										let pos = cursor.fetch_add(1, AtomicOrdering::Relaxed);
										if pos >= batch_ref.len() {
											break;
										}
										let ce = tree_ref.entry(batch_ref[pos]);
										if let Some((cid, cinfo, ctris)) =
											index.prefetch_and_index_entry(profile_id, profile_uuid, ce)
										{
											local.push(InvUpdate { doc_id: cid, info: cinfo, trigrams: ctris });
										}
									}
									if !local.is_empty() {
										collected.lock().unwrap().extend(local);
									}
								};
								std::thread::scope(|scope| {
									let mut spawned = 0usize;
									for _ in 0..workers {
										// WHY: Fall back to inline prefetch on thread-spawn EAGAIN instead of panicking and aborting search-worker.
										if std::thread::Builder::new().spawn_scoped(scope, run_worker).is_ok() {
											spawned += 1;
										} else {
											break;
										}
									}
									if spawned == 0 {
										run_worker();
									}
								});
								let updates = collected.into_inner().unwrap();
								if !updates.is_empty() {
									inv_flush.updates.extend(updates);
									inv_flush.flush_incremental(
										&trigram_query,
										&mut inv_candidates_gen,
										&mut inv_active,
										&mut inv_candidates,
									);
								}
								let (reprobe, _) = index.probe_trigram(
									profile_uuid,
									m_sha,
									entry,
									&trigram_query,
									use_regex,
									longest_line,
								);
								match reprobe {
									TrigramProbe::Miss => {}
									TrigramProbe::MetadataMismatch => {
										logs.push(format!(
											"folder-service: search passed over {} ({}): Manifest does not match its entry",
											entry_path,
											entry.version_string()
										));
										unreadable += 1;
										continue;
									}
									TrigramProbe::Binary => {
										record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
										binary += 1;
										continue;
									}
									TrigramProbe::Skip { extra_long_lines } => {
										record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
										long_lines += extra_long_lines;
										searched += 1;
										continue;
									}
									TrigramProbe::MaybeMatch => {
										already_indexed = true;
									}
								}
							}
						}
					}
					TrigramProbe::MetadataMismatch => {
						logs.push(format!(
							"folder-service: search passed over {} ({}): Manifest does not match its entry",
							entry_path,
							entry.version_string()
						));
						unreadable += 1;
						continue;
					}
					TrigramProbe::Binary => {
						record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
						binary += 1;
						continue;
					}
					TrigramProbe::Skip { extra_long_lines } => {
						record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
						long_lines += extra_long_lines;
						searched += 1;
						continue;
					}
					TrigramProbe::MaybeMatch => {
						already_indexed = true;
					}
				}
			}
		}

		let manifest = match index.load_manifest(profile_id, profile_uuid, entry) {
			Ok(m) => m,
			Err(ObjectError::Unavailable(msg)) => return Err(WorkerError::simple("unavailable", msg)),
			Err(err) => {
				logs.push(format!(
					"folder-service: search passed over {} ({}): {}",
					entry_path,
					entry.version_string(),
					err.message()
				));
				unreadable += 1;
				continue;
			}
		};

		let mut offset: u64 = resume.map_or(0, |r| r.offset);
		let mut line: u64 = resume.map_or(0, |r| r.line);
		let mut line_start: u64 = offset;
		let floor: i64 = if state.examined == 1 { offset as i64 } else { -1 };
		let continued = resume.is_some_and(|r| r.offset > 0 || r.line > 0);
		let mut carry: Vec<u8> = Vec::new();
		let mut long = false;
		let mut line_hit = false;
		let mut unsearched = false;
		let mut head = String::new();
		let mut started = false;
		let mut skipped = false;
		let mut count: u64 = 0;
		let mut ring: VecDeque<ContextLine> = VecDeque::with_capacity(context + 1);
		let mut open_hit_idx: Option<usize> = None;
		let mut wanted: usize = 0;
		let mut active_chunk: Option<ActiveChunk> = None;
		let mut builder: Option<TrigramBuilder> =
			if offset == 0 && piece_bytes >= BINARY_PROBE && !already_indexed && manifest_sha.is_some() {
				Some(TrigramBuilder::new(entry_bytes))
			} else {
				None
			};

		loop {
			let piece = match read_manifest_slice(
				index,
				profile_id,
				profile_uuid,
				&manifest,
				offset,
				piece_bytes,
				&mut active_chunk,
			) {
				Ok(p) => p,
				Err(ObjectError::Unavailable(msg)) => return Err(WorkerError::simple("unavailable", msg)),
				Err(err) => {
					logs.push(format!(
						"folder-service: search passed over {} ({}): {}",
						entry_path,
						entry.version_string(),
						err.message()
					));
					unreadable += 1;
					skipped = true;
					builder = None;
					break;
				}
			};
			let piece_slice = piece.as_slice();
			if !started {
				started = true;
				record_read(entry, entry_idx, &mut state, &mut read_indices, &mut read_ranges);
				if offset == 0 && memchr::memchr(0, &piece_slice[..piece_slice.len().min(BINARY_PROBE)]).is_some() {
					if piece_bytes >= BINARY_PROBE {
						if let Some(m_sha) = manifest_sha {
							index.put_trigram(
								profile_uuid,
								m_sha,
								IndexedEntry::Binary { meta: ManifestMeta::from_manifest(&manifest) },
							);
							if synced_inv.is_some() {
								inv_flush.updates.push(InvUpdate {
									doc_id,
									info: DocInfo { kind: DOC_BINARY, long_lines_1m: 0, max_line_bytes: 0 },
									trigrams: None,
								});
							}
						}
					}
					binary += 1;
					skipped = true;
					builder = None;
					break;
				}
			}
			let end = offset + piece_slice.len() as u64;
			let last = end >= entry_bytes || piece_slice.is_empty();
			if let Some(b) = builder.as_mut() {
				b.push_raw_chunk(piece_slice, last);
			}
			let bytes: Cow<'_, [u8]> = if carry.is_empty() {
				Cow::Borrowed(piece_slice)
			} else {
				let mut merged = Vec::with_capacity(carry.len() + piece_slice.len());
				merged.extend_from_slice(&carry);
				merged.extend_from_slice(piece_slice);
				Cow::Owned(merged)
			};
			let base = offset - carry.len() as u64;
			let cut_at = memchr::memrchr(b'\n', &bytes).map_or(0, |p| p + 1);
			let whole = &bytes[..cut_at];
			let rest_non_empty = cut_at < bytes.len();

			let chunk_jump = if cut_at > 0 { matcher.prepare_chunk_jump(whole) } else { None };
			let literal_single_line_len = matcher.literal_single_line_needle_len();
			if cut_at > 0
				&& chunk_jump.is_none()
				&& !line_hit
				&& !long
				&& !unsearched
				&& wanted == 0
				&& !matcher.chunk_has_match(whole)
			{
				count_skipped_lines(whole, use_regex, longest_line, &mut line, &mut long_lines);
				if context > 0 && (!last || rest_non_empty) {
					push_context_tail(&mut ring, whole, 0, cut_at, base, context);
				}
				line_start = base + cut_at as u64;
			} else {
				let mut start = 0usize;
				while start < cut_at {
					let mut jumped_literal_offset: Option<usize> = None;
					let stop = if let Some(jump) =
						chunk_jump.filter(|_| !line_hit && !long && !unsearched && wanted == 0)
					{
						let Some(rel_match) = matcher.find_in_chunk_from(whole, jump, start) else {
							count_skipped_lines(
								&whole[start..cut_at],
								use_regex,
								longest_line,
								&mut line,
								&mut long_lines,
							);
							if context > 0 && (!last || rest_non_empty) {
								push_context_tail(&mut ring, whole, start, cut_at, base, context);
							}
							line_start = base + cut_at as u64;
							break;
						};
						let abs_match = start + rel_match;
						if abs_match >= cut_at {
							count_skipped_lines(
								&whole[start..cut_at],
								use_regex,
								longest_line,
								&mut line,
								&mut long_lines,
							);
							if context > 0 && (!last || rest_non_empty) {
								push_context_tail(&mut ring, whole, start, cut_at, base, context);
							}
							line_start = base + cut_at as u64;
							break;
						}
						let line_begin =
							memchr::memrchr(b'\n', &whole[start..abs_match]).map_or(start, |p| start + p + 1);
						let line_end = memchr::memchr(b'\n', &whole[abs_match..cut_at]).map_or(cut_at, |p| abs_match + p);
						if line_begin > start {
							count_skipped_lines(
								&whole[start..line_begin],
								use_regex,
								longest_line,
								&mut line,
								&mut long_lines,
							);
							push_context_tail(&mut ring, whole, start, line_begin, base, context);
							line_start = base + line_begin as u64;
							start = line_begin;
						}
						if let Some(needle_len) = literal_single_line_len {
							if abs_match + needle_len <= line_end {
								jumped_literal_offset = Some(abs_match - line_begin);
							}
						}
						line_end
					} else {
						let Some(rel) = memchr::memchr(b'\n', &bytes[start..cut_at]) else {
							break;
						};
						start + rel
					};
					let line_bytes = &bytes[start..stop];
					if use_regex && !unsearched && line_bytes.len() > longest_line {
						unsearched = true;
						long_lines += 1;
					}
					if !line_hit && !unsearched && (!line_bytes.is_empty() || use_regex) {
						let text_line = String::from_utf8_lossy(line_bytes);
						let found = if let Some(jump_off) =
							jumped_literal_offset.filter(|_| matches!(text_line, Cow::Borrowed(_)))
						{
							Some(jump_off)
						} else {
							matcher.find_str(&text_line)
						};
						if let Some(found) = found {
							line_hit = true;
							if files_only {
								count += 1;
							} else {
								let shown = SearchHit {
									path: entry_path.to_string(),
									kind: "file".to_string(),
									line: line + 1,
									text: around(&text_line, found, raw_offsets),
									version: entry.version_string(),
									offset: line_start,
									target: None,
									before: if context > 0 {
										Some(ring.iter().map(|r| r.text.clone()).collect())
									} else {
										None
									},
									after: if context > 0 { Some(Vec::new()) } else { None },
									from: if context > 0 {
										Some(ring.front().map_or(line_start, |r| r.start))
									} else {
										None
									},
								};
								if !push_hit(shown, &mut state, &mut hits) {
									let cursor = match ring.front() {
										Some(first) => at_cursor(entry, first.start, line - ring.len() as u64),
										None => at_cursor(entry, line_start, line),
									};
									if count > 0 {
										files.push(SearchFile {
											path: entry_path.to_string(),
											version: entry.version_string(),
											count,
											partial: Some(true),
										});
									}
									return Ok(WorkerOk {
										hits,
										files,
										searched,
										binary,
										unreadable,
										long_lines,
										read_indices,
										read_ranges,
										logs,
										next: Some(cursor),
										done: true,
										state,
									});
								}
								if context > 0 {
									ring.clear();
									open_hit_idx = Some(hits.len() - 1);
									wanted = context;
								}
							}
						}
					}
					if !line_hit && context > 0 {
						let line_text = if long { head.clone() } else { context_text(line_bytes) };
						if let Some(idx) = open_hit_idx.filter(|_| wanted > 0) {
							state.hit_bytes += shown_line(&hits[idx].path, line + 1, &line_text);
							hits[idx].after.as_mut().unwrap().push(line_text);
							wanted -= 1;
						} else {
							ring.push_back(ContextLine { text: line_text, start: line_start });
							if ring.len() > context {
								ring.pop_front();
							}
						}
					}
					line += 1;
					line_start = base + stop as u64 + 1;
					long = false;
					line_hit = false;
					unsearched = false;
					start = stop + 1;
				}
			}

			let rest = &bytes[cut_at..];
			if last {
				if !rest.is_empty() {
					if use_regex && !unsearched && rest.len() > longest_line {
						unsearched = true;
						long_lines += 1;
					}
					if !line_hit && !unsearched {
						let text_line = String::from_utf8_lossy(rest);
						if let Some(found) = matcher.find_str(&text_line) {
							line_hit = true;
							if files_only {
								count += 1;
							} else {
								let shown = SearchHit {
									path: entry_path.to_string(),
									kind: "file".to_string(),
									line: line + 1,
									text: around(&text_line, found, raw_offsets),
									version: entry.version_string(),
									offset: line_start,
									target: None,
									before: if context > 0 {
										Some(ring.iter().map(|r| r.text.clone()).collect())
									} else {
										None
									},
									after: if context > 0 { Some(Vec::new()) } else { None },
									from: if context > 0 {
										Some(ring.front().map_or(line_start, |r| r.start))
									} else {
										None
									},
								};
								if !push_hit(shown, &mut state, &mut hits) {
									let cursor = match ring.front() {
										Some(first) => at_cursor(entry, first.start, line - ring.len() as u64),
										None => at_cursor(entry, line_start, line),
									};
									if count > 0 {
										files.push(SearchFile {
											path: entry_path.to_string(),
											version: entry.version_string(),
											count,
											partial: Some(true),
										});
									}
									return Ok(WorkerOk {
										hits,
										files,
										searched,
										binary,
										unreadable,
										long_lines,
										read_indices,
										read_ranges,
										logs,
										next: Some(cursor),
										done: true,
										state,
									});
								}
							}
						}
					}
					if !line_hit && context > 0 {
						if let Some(idx) = open_hit_idx.filter(|_| wanted > 0) {
							let line_text = if long { head.clone() } else { context_text(rest) };
							state.hit_bytes += shown_line(&hits[idx].path, line + 1, &line_text);
							hits[idx].after.as_mut().unwrap().push(line_text);
						}
					}
				}
				break;
			}

			if rest.len() >= longest_line + usize::from(use_regex) {
				let whole_len = whole_utf8(rest);
				if !long && context > 0 {
					head = context_text(&rest[..whole_len]);
				}
				long = true;
				if use_regex {
					if !unsearched && rest.len() > longest_line {
						unsearched = true;
						long_lines += 1;
					}
					carry = Vec::new();
				} else {
					if !line_hit && !unsearched && whole_len > 0 {
						let text_line = String::from_utf8_lossy(&rest[..whole_len]);
						if let Some(found) = matcher.find_str(&text_line) {
							line_hit = true;
							if files_only {
								count += 1;
							} else {
								let shown = SearchHit {
									path: entry_path.to_string(),
									kind: "file".to_string(),
									line: line + 1,
									text: around(&text_line, found, raw_offsets),
									version: entry.version_string(),
									offset: line_start,
									target: None,
									before: if context > 0 {
										Some(ring.iter().map(|r| r.text.clone()).collect())
									} else {
										None
									},
									after: if context > 0 { Some(Vec::new()) } else { None },
									from: if context > 0 {
										Some(ring.front().map_or(line_start, |r| r.start))
									} else {
										None
									},
								};
								if !push_hit(shown, &mut state, &mut hits) {
									let cursor = match ring.front() {
										Some(first) => at_cursor(entry, first.start, line - ring.len() as u64),
										None => at_cursor(entry, line_start, line),
									};
									if count > 0 {
										files.push(SearchFile {
											path: entry_path.to_string(),
											version: entry.version_string(),
											count,
											partial: Some(true),
										});
									}
									return Ok(WorkerOk {
										hits,
										files,
										searched,
										binary,
										unreadable,
										long_lines,
										read_indices,
										read_ranges,
										logs,
										next: Some(cursor),
										done: true,
										state,
									});
								}
								if context > 0 {
									ring.clear();
									open_hit_idx = Some(hits.len() - 1);
									wanted = context;
								}
							}
						}
					}
					let mut keep = whole_len.saturating_sub(overlap);
					while keep < whole_len && (rest[keep] & 0xc0) == 0x80 {
						keep += 1;
					}
					carry = rest[keep..].to_vec();
				}
			} else {
				carry = rest.to_vec();
			}
			offset = end;
			let resume_start = ring.front().map_or(line_start, |r| r.start) as i64;
			if !long && cut_at > 0 && wanted == 0 && resume_start > floor && Instant::now() >= deadline {
				let cursor = match ring.front() {
					Some(first) => at_cursor(entry, first.start, line - ring.len() as u64),
					None => at_cursor(entry, line_start, line),
				};
				if count > 0 {
					files.push(SearchFile {
						path: entry_path.to_string(),
						version: entry.version_string(),
						count,
						partial: Some(true),
					});
				}
				return Ok(WorkerOk {
					hits,
					files,
					searched,
					binary,
					unreadable,
					long_lines,
					read_indices,
					read_ranges,
					logs,
					next: Some(cursor),
					done: true,
					state,
				});
			}
		}

		if let (Some(m_sha), Some(b)) = (manifest_sha, builder) {
			if !skipped {
				let max_line_bytes = b.max_line_bytes;
				let long_lines_1m = b.long_lines_1m;
				let (indexed_entry, exact_tris) = b.finish(ManifestMeta::from_manifest(&manifest));
				index.put_trigram(profile_uuid, m_sha, indexed_entry);
				if synced_inv.is_some() {
					let kind = if exact_tris.is_some() { DOC_INDEXED } else { DOC_BLOOM_ONLY };
					inv_flush.updates.push(InvUpdate {
						doc_id,
						info: DocInfo { kind, long_lines_1m, max_line_bytes },
						trigrams: exact_tris,
					});
					if inv_flush.updates.len() >= 64 {
						inv_flush.flush_incremental(
							&trigram_query,
							&mut inv_candidates_gen,
							&mut inv_active,
							&mut inv_candidates,
						);
					}
				}
			}
		}

		if count > 0 || (files_only && continued && !skipped) {
			files.push(SearchFile {
				path: entry_path.to_string(),
				version: entry.version_string(),
				count,
				partial: None,
			});
			state.hit_bytes += shown_line(entry_path, count, "");
		}
		if !skipped {
			searched += 1;
		}
	}

	drop(inv_read_guard);
	inv_flush.flush();

	Ok(WorkerOk {
		hits,
		files,
		searched,
		binary,
		unreadable,
		long_lines,
		read_indices,
		read_ranges,
		logs,
		next: None,
		done: use_ranges,
		state,
	})
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
	let mut head = [0u8; 4];
	let mut got = 0usize;
	while got < 4 {
		match reader.read(&mut head[got..]) {
			Ok(0) => {
				if got == 0 {
					return Ok(None);
				}
				return Err(io::Error::new(ErrorKind::UnexpectedEof, "truncated frame header"));
			}
			Ok(n) => got += n,
			Err(e) if e.kind() == ErrorKind::Interrupted => continue,
			Err(e) => return Err(e),
		}
	}
	let len = u32::from_be_bytes(head) as usize;
	if len == 0 || len > MAX_FRAME_BYTES {
		return Err(io::Error::new(ErrorKind::InvalidData, "invalid frame length"));
	}
	let mut buf = vec![0u8; len];
	reader.read_exact(&mut buf)?;
	Ok(Some(buf))
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
	let len = u32::try_from(payload.len())
		.map_err(|_| io::Error::new(ErrorKind::InvalidData, "response exceeds frame limit"))?;
	writer.write_all(&len.to_be_bytes())?;
	writer.write_all(payload)?;
	writer.flush()
}

enum TreeOp {
	Sync(SyncTreeMessage, u64),
	Patch(PatchTreeMessage, u64),
	Drop(DropTreeMessage, u64),
}

struct TreeOpQueue {
	queue: Mutex<(VecDeque<TreeOp>, bool)>,
	ready: Condvar,
	completed_seq: Mutex<(u64, bool)>,
	seq_done: Condvar,
}

impl TreeOpQueue {
	fn new() -> Self {
		Self {
			queue: Mutex::new((VecDeque::new(), false)),
			ready: Condvar::new(),
			completed_seq: Mutex::new((0, false)),
			seq_done: Condvar::new(),
		}
	}

	fn push(&self, op: TreeOp) {
		let mut guard = self.queue.lock().unwrap();
		guard.0.push_back(op);
		self.ready.notify_one();
	}

	fn pop(&self) -> Option<TreeOp> {
		let mut guard = self.queue.lock().unwrap();
		loop {
			if let Some(op) = guard.0.pop_front() {
				return Some(op);
			}
			if guard.1 {
				return None;
			}
			guard = self.ready.wait(guard).unwrap();
		}
	}

	fn mark_done(&self, seq: u64) {
		let mut guard = self.completed_seq.lock().unwrap();
		if seq > guard.0 {
			guard.0 = seq;
		}
		self.seq_done.notify_all();
	}

	fn mark_stopped(&self) {
		let mut guard = self.completed_seq.lock().unwrap();
		guard.1 = true;
		self.seq_done.notify_all();
	}

	fn completed(&self) -> u64 {
		self.completed_seq.lock().unwrap().0
	}

	fn wait_for(&self, seq: u64) {
		let mut guard = self.completed_seq.lock().unwrap();
		while guard.0 < seq && !guard.1 {
			guard = self.seq_done.wait(guard).unwrap();
		}
	}

	fn close(&self) {
		let mut guard = self.queue.lock().unwrap();
		guard.1 = true;
		self.ready.notify_all();
	}
}

struct SearchJob {
	req: WorkerRequest,
	synced_tree: Option<ResolvedTree>,
	wait_tree_seq: Option<(u64, u64)>,
}

struct JobQueue {
	queue: Mutex<(VecDeque<SearchJob>, bool)>,
	ready: Condvar,
}

impl JobQueue {
	fn new() -> Self {
		Self { queue: Mutex::new((VecDeque::new(), false)), ready: Condvar::new() }
	}

	fn push(&self, job: SearchJob) {
		let mut guard = self.queue.lock().unwrap();
		guard.0.push_back(job);
		self.ready.notify_one();
	}

	fn pop(&self) -> Option<SearchJob> {
		let mut guard = self.queue.lock().unwrap();
		loop {
			if let Some(job) = guard.0.pop_front() {
				return Some(job);
			}
			if guard.1 {
				return None;
			}
			guard = self.ready.wait(guard).unwrap();
		}
	}

	fn close(&self) {
		let mut guard = self.queue.lock().unwrap();
		guard.1 = true;
		self.ready.notify_all();
	}
}

pub fn run_worker_io<R: Read, W: Write + Send + 'static>(
	storage_root: PathBuf,
	index_mib: usize,
	threads: usize,
	mut reader: R,
	writer: W,
) -> Result<(), String> {
	let index = Arc::new(SharedIndex::new(storage_root, index_mib));
	let tree_queue = Arc::new(TreeOpQueue::new());
	let queue = Arc::new(JobQueue::new());
	let out = Arc::new(Mutex::new(BufWriter::new(writer)));

	let tree_handle = {
		let idx = index.clone();
		let tq = tree_queue.clone();
		let w = out.clone();
		std::thread::spawn(move || {
			while let Some(op) = tq.pop() {
				match op {
					TreeOp::Sync(msg, seq) => {
						let resp = if idx.sync_tree(msg.snapshot_id, msg.entries, msg.append, msg.complete) {
							WorkerResponse { id: msg.id, synced: Some(true), ok: None, error: None }
						} else {
							WorkerResponse {
								id: msg.id,
								synced: None,
								ok: None,
								error: Some(WorkerError::simple("missing_tree", "Synced tree snapshot not found")),
							}
						};
						tq.mark_done(seq);
						let payload = serde_json::to_vec(&resp).expect("sync response serializes");
						let mut guard = w.lock().unwrap();
						if write_frame(&mut *guard, &payload).is_err() {
							break;
						}
					}
					TreeOp::Patch(msg, seq) => {
						let resp = if idx.patch_tree(msg.base_snapshot_id, msg.snapshot_id, msg.upserts, msg.removes) {
							WorkerResponse { id: msg.id, synced: Some(true), ok: None, error: None }
						} else {
							WorkerResponse {
								id: msg.id,
								synced: None,
								ok: None,
								error: Some(WorkerError::simple("missing_tree", "Base snapshot not found")),
							}
						};
						tq.mark_done(seq);
						let payload = serde_json::to_vec(&resp).expect("patch response serializes");
						let mut guard = w.lock().unwrap();
						if write_frame(&mut *guard, &payload).is_err() {
							break;
						}
					}
					TreeOp::Drop(msg, seq) => {
						idx.drop_tree(msg.snapshot_id);
						tq.mark_done(seq);
						if msg.id != 0 {
							let resp = WorkerResponse { id: msg.id, synced: Some(true), ok: None, error: None };
							let payload = serde_json::to_vec(&resp).expect("drop response serializes");
							let mut guard = w.lock().unwrap();
							if write_frame(&mut *guard, &payload).is_err() {
								break;
							}
						}
					}
				}
			}
			tq.mark_stopped();
		})
	};

	let mut handles = Vec::with_capacity(threads);
	for _ in 0..threads {
		let idx = index.clone();
		let tq = tree_queue.clone();
		let q = queue.clone();
		let w = out.clone();
		handles.push(std::thread::spawn(move || {
			while let Some(job) = q.pop() {
				let id = job.req.id;
				let resolved = match job.wait_tree_seq {
					Some((sid, seq)) => {
						tq.wait_for(seq);
						idx.resolve_and_unpin_tree(sid)
					}
					None => job.synced_tree,
				};
				let resp = match execute_search_with_tree(&idx, &job.req, resolved) {
					Ok(ok) => WorkerResponse { id, synced: None, ok: Some(ok), error: None },
					Err(error) => WorkerResponse { id, synced: None, ok: None, error: Some(error) },
				};
				let payload = serde_json::to_vec(&resp).expect("search response serializes");
				let mut guard = w.lock().unwrap();
				if write_frame(&mut *guard, &payload).is_err() {
					break;
				}
			}
		}));
	}
	let mut next_tree_seq = 0u64;
	let mut snapshot_state: HashMap<u64, u64> = HashMap::new();
	let mut read_err: Option<String> = None;
	loop {
		match read_frame(&mut reader) {
			Ok(None) => break,
			Ok(Some(bytes)) => match parse_worker_message(&bytes) {
				Ok(WorkerMessage::SyncTree(msg)) => {
					next_tree_seq += 1;
					snapshot_state.insert(msg.snapshot_id, next_tree_seq);
					tree_queue.push(TreeOp::Sync(msg, next_tree_seq));
				}
				Ok(WorkerMessage::PatchTree(msg)) => {
					next_tree_seq += 1;
					snapshot_state.insert(msg.snapshot_id, next_tree_seq);
					tree_queue.push(TreeOp::Patch(msg, next_tree_seq));
				}
				Ok(WorkerMessage::DropTree(msg)) => {
					next_tree_seq += 1;
					snapshot_state.remove(&msg.snapshot_id);
					tree_queue.push(TreeOp::Drop(msg, next_tree_seq));
				}
				Ok(WorkerMessage::Search(req)) => {
					if let Some(sid) = req.snapshot_id {
						match snapshot_state.get(&sid).copied() {
							Some(need_seq) if need_seq > tree_queue.completed() => {
								// WHY: pin snapshot before queueing wait so a later dropTree cannot evict it before resolution.
								index.pin_tree(sid);
								queue.push(SearchJob {
									req,
									synced_tree: None,
									wait_tree_seq: Some((sid, need_seq)),
								});
							}
							Some(_) => {
								let synced_tree = index.get_tree(sid);
								queue.push(SearchJob { req, synced_tree, wait_tree_seq: None });
							}
							None => {
								queue.push(SearchJob { req, synced_tree: None, wait_tree_seq: None });
							}
						}
					} else {
						queue.push(SearchJob { req, synced_tree: None, wait_tree_seq: None });
					}
				}
				Err(e) => {
					read_err = Some(format!("bad search request json: {e}"));
					break;
				}
			},
			Err(e) => {
				read_err = Some(format!("search worker stdin failed: {e}"));
				break;
			}
		}
	}
	tree_queue.close();
	let _ = tree_handle.join();
	queue.close();
	for h in handles {
		let _ = h.join();
	}
	match read_err {
		Some(e) => Err(e),
		None => Ok(()),
	}
}

fn clear_nonblock(fd: libc::c_int) -> io::Result<()> {
	// SAFETY: fcntl F_GETFL inspects descriptor flags without dereferencing memory.
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	if flags < 0 {
		return Err(io::Error::last_os_error());
	}
	if (flags & libc::O_NONBLOCK) != 0 {
		// SAFETY: clearing O_NONBLOCK on an open pipe descriptor ensures blocking reads/writes.
		if unsafe { libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) } < 0 {
			return Err(io::Error::last_os_error());
		}
	}
	Ok(())
}

pub fn run_worker(storage_root: &Path, index_mib: usize, threads: usize) -> Result<(), String> {
	if !storage_root.is_dir() {
		return Err(format!("storage root {} is not a directory", storage_root.display()));
	}
	clear_nonblock(libc::STDIN_FILENO).map_err(|_| "stdin flags could not be updated".to_string())?;
	clear_nonblock(libc::STDOUT_FILENO).map_err(|_| "stdout flags could not be updated".to_string())?;
	let stdin = io::stdin();
	let stdout = io::stdout();
	run_worker_io(storage_root.to_path_buf(), index_mib, threads, stdin.lock(), stdout)
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::fs;
	use std::io::Cursor;

	const TEST_PROFILE: &str = "9ec79fc8-a1a7-4eb6-a764-4bc704d4103f";

	fn hex_sha256(bytes: &[u8]) -> String {
		let d = Sha256::digest(bytes);
		let mut s = String::with_capacity(64);
		for b in d {
			use std::fmt::Write as _;
			let _ = write!(&mut s, "{b:02x}");
		}
		s
	}

	fn temp_dir(label: &str) -> PathBuf {
		let dir = std::env::temp_dir().join(format!(
			"qorpera-search-test-{}-{}-{}",
			label,
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		fs::create_dir_all(dir.join(TEST_PROFILE)).unwrap();
		dir
	}

	fn write_object_file(root: &Path, path: &str, version: &str, content: &[u8], chunk_size: usize, idx: u32) -> WorkerEntry {
		let profile_dir = root.join(TEST_PROFILE);
		let mut chunks = Vec::new();
		let mut off = 0usize;
		while off < content.len() {
			let end = (off + chunk_size).min(content.len());
			let slice = &content[off..end];
			let sha = hex_sha256(slice);
			fs::write(profile_dir.join(&sha), slice).unwrap();
			chunks.push(serde_json::json!({ "sha256": sha, "bytes": slice.len() }));
			off = end;
		}
		let file_sha = hex_sha256(content);
		let manifest = serde_json::json!({
			"schema": "qorpera.cloud-file-manifest/v2",
			"fileSha256": file_sha,
			"bytes": content.len(),
			"mediaType": "text/plain",
			"executable": false,
			"chunks": chunks,
		})
		.to_string();
		let manifest_sha = hex_sha256(manifest.as_bytes());
		fs::write(profile_dir.join(&manifest_sha), manifest.as_bytes()).unwrap();
		WorkerEntry {
			i: idx,
			k: 0,
			p: path.to_string(),
			v: version.to_string(),
			m: Some(manifest_sha),
			f: Some(file_sha),
			b: content.len() as u64,
			t: Some("text/plain".to_string()),
			x: false,
			tg: None,
			rb: 120 + path.len(),
			gm: true,
		}
	}

	fn base_request(entries: Vec<WorkerEntry>, query: Option<&str>) -> WorkerRequest {
		WorkerRequest {
			id: 1,
			snapshot_id: None,
			profile_id: Some(TEST_PROFILE.to_string()),
			version: 2,
			query: query.map(str::to_string),
			regex: false,
			path: String::new(),
			glob: None,
			names_only: false,
			files_only: false,
			case_sensitive: false,
			context: 0,
			links: true,
			after: None,
			slice_ms: 2_000,
			longest_line: None,
			piece_bytes: None,
			state: PageState::default(),
			entries,
		}
	}

	#[test]
	fn trigram_index_preserves_reads_provenance_and_skips_disk_on_warm_misses() {
		let dir = temp_dir("warm");
		let e0 = write_object_file(&dir, "a.md", "00000000-0000-4000-8000-000000000001", b"alpha beta gamma\n", 1024, 0);
		let e1 = write_object_file(&dir, "b.md", "00000000-0000-4000-8000-000000000002", b"delta epsilon zeta\n", 1024, 1);
		let e2 = write_object_file(&dir, "bin.dat", "00000000-0000-4000-8000-000000000003", b"alpha\0binary", 1024, 2);
		let index = SharedIndex::new(dir.clone(), 8);

		let r1 = execute_search(&index, &base_request(vec![e0.clone(), e1.clone(), e2.clone()], Some("alpha"))).unwrap();
		assert_eq!(r1.hits.len(), 1);
		assert_eq!(r1.hits[0].path, "a.md");
		assert_eq!(r1.searched, 2);
		assert_eq!(r1.binary, 1);
		assert_eq!(r1.read_indices, vec![0, 1, 2]);
		assert_eq!(index.trigrams.total_entries(), 3);

		let r2 = execute_search(&index, &base_request(vec![e0.clone(), e1.clone(), e2.clone()], Some("nonexistent_token"))).unwrap();
		assert!(r2.hits.is_empty());
		assert_eq!(r2.searched, 2);
		assert_eq!(r2.binary, 1);
		assert_eq!(r2.read_indices, vec![0, 1, 2]);

		let mut re_req = base_request(vec![e0, e1, e2], Some("eps[a-z]+\\s+zeta"));
		re_req.regex = true;
		let r3 = execute_search(&index, &re_req).unwrap();
		assert_eq!(r3.hits.len(), 1);
		assert_eq!(r3.hits[0].path, "b.md");
		assert_eq!(r3.read_indices, vec![0, 1, 2]);

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn lru_eviction_respects_index_mib_budget() {
		let dir = temp_dir("evict");
		let index = SharedIndex::new(dir.clone(), 1);
		let mut entries = Vec::new();
		for i in 0..400u32 {
			let body = format!("file_{i:04}_content_{}_end\n", "abcdefghij".repeat(60));
			entries.push(write_object_file(
				&dir,
				&format!("f{i:04}.txt"),
				&format!("00000000-0000-4000-8000-{i:012x}"),
				body.as_bytes(),
				4096,
				i,
			));
		}
		let r = execute_search(&index, &base_request(entries, Some("file_0399_content"))).unwrap();
		assert_eq!(r.hits.len(), 1);
		assert!(index.trigrams.total_bytes() <= (1024 * 1024 * 15) / 100 + 65536);
		assert!(index.objects.total_bytes() <= (1024 * 1024 * 20) / 100 + 65536);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn handles_context_files_only_long_lines_unreadable_and_missing_profile() {
		let dir = temp_dir("parity");
		let text = (1..=14)
			.map(|i| if [4, 5, 10].contains(&i) { format!("line {i} plan") } else { format!("line {i}") })
			.collect::<Vec<_>>()
			.join("\n")
			+ "\n";
		let e0 = write_object_file(&dir, "a.md", "00000000-0000-4000-8000-000000000001", text.as_bytes(), 16, 0);
		let index = SharedIndex::new(dir.clone(), 8);

		let mut ctx_req = base_request(vec![e0.clone()], Some("plan"));
		ctx_req.context = 2;
		ctx_req.piece_bytes = Some(16);
		let r = execute_search(&index, &ctx_req).unwrap();
		assert_eq!(r.hits.len(), 3);
		assert_eq!(r.hits[0].before.as_deref(), Some(&["line 2".to_string(), "line 3".to_string()][..]));
		assert_eq!(r.hits[0].after.as_deref(), Some(&[][..]));
		assert_eq!(r.hits[1].before.as_deref(), Some(&[][..]));
		assert_eq!(r.hits[1].after.as_deref(), Some(&["line 6".to_string(), "line 7".to_string()][..]));
		assert_eq!(r.hits[2].before.as_deref(), Some(&["line 8".to_string(), "line 9".to_string()][..]));
		assert_eq!(r.hits[2].after.as_deref(), Some(&["line 11".to_string(), "line 12".to_string()][..]));

		let long_content = format!("{}\n{}\nb\n{}", "x".repeat(41), "x".repeat(40), "x".repeat(41));
		let e_long = write_object_file(
			&dir,
			"long.txt",
			"00000000-0000-4000-8000-000000000002",
			long_content.as_bytes(),
			16,
			0,
		);
		let mut long_req = base_request(vec![e_long.clone()], Some("^x+$"));
		long_req.regex = true;
		long_req.longest_line = Some(40);
		long_req.piece_bytes = Some(16);
		let r_long = execute_search(&index, &long_req).unwrap();
		assert_eq!(r_long.hits.iter().map(|h| h.line).collect::<Vec<_>>(), vec![2]);
		assert_eq!(r_long.long_lines, 2);

		let mut none_long_req = base_request(vec![e_long], Some("^zzz_no_match$"));
		none_long_req.regex = true;
		none_long_req.longest_line = Some(40);
		let r_none_long = execute_search(&index, &none_long_req).unwrap();
		assert!(r_none_long.hits.is_empty());
		assert_eq!(r_none_long.long_lines, 2);

		let mut tampered = write_object_file(&dir, "bad.md", "00000000-0000-4000-8000-000000000003", b"hello plan\n", 1024, 0);
		fs::write(dir.join(TEST_PROFILE).join(tampered.m.as_ref().unwrap()), b"corrupt").unwrap();
		tampered.i = 0;
		let mut good_entry = e0;
		good_entry.i = 1;
		let r_bad = execute_search(&index, &base_request(vec![tampered, good_entry], Some("plan"))).unwrap();
		assert_eq!(r_bad.unreadable, 1);
		assert_eq!(r_bad.searched, 1);
		assert_eq!(r_bad.logs.len(), 1);
		assert_eq!(r_bad.read_indices, vec![1]);

		fs::remove_dir_all(dir.join(TEST_PROFILE)).unwrap();
		let e_gone = WorkerEntry {
			i: 0,
			k: 0,
			p: "a.md".to_string(),
			v: "00000000-0000-4000-8000-000000000001".to_string(),
			m: Some("a".repeat(64)),
			f: Some("b".repeat(64)),
			b: 10,
			t: Some("text/plain".to_string()),
			x: false,
			tg: None,
			rb: 120,
			gm: true,
		};
		let err = execute_search(&index, &base_request(vec![e_gone], Some("plan"))).unwrap_err();
		assert_eq!(err.kind, "unavailable");

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn worker_io_multiplexes_concurrent_requests_over_length_prefixed_frames() {
		let dir = temp_dir("mux");
		let e0 = write_object_file(&dir, "one.rs", "00000000-0000-4000-8000-000000000001", b"fn alpha() {}\n", 1024, 0);
		let e1 = write_object_file(&dir, "two.rs", "00000000-0000-4000-8000-000000000002", b"fn beta() {}\n", 1024, 1);
		let mut input = Vec::new();
		for (id, q) in [(1u64, "alpha"), (2, "beta"), (3, "fn\\s+\\w+"), (4, "(a)\\1")] {
			let payload = serde_json::json!({
				"id": id,
				"profileId": TEST_PROFILE,
				"version": 2,
				"query": q,
				"regex": id >= 3,
				"path": "",
				"namesOnly": false,
				"filesOnly": false,
				"caseSensitive": false,
				"context": 0,
				"links": true,
				"after": null,
				"sliceMs": 2000,
				"entries": [
					{ "i": 0, "k": 0, "p": e0.p, "v": e0.v, "m": e0.m, "f": e0.f, "b": e0.b, "t": e0.t, "x": false, "rb": 120, "gm": true },
					{ "i": 1, "k": 0, "p": e1.p, "v": e1.v, "m": e1.m, "f": e1.f, "b": e1.b, "t": e1.t, "x": false, "rb": 120, "gm": true },
				]
			})
			.to_string();
			input.extend_from_slice(&(payload.len() as u32).to_be_bytes());
			input.extend_from_slice(payload.as_bytes());
		}

		let (tx_writer, mut rx_reader) = pipe_buffer();
		run_worker_io(dir.clone(), 8, 4, Cursor::new(input), tx_writer).unwrap();
		let mut by_id: HashMap<u64, serde_json::Value> = HashMap::new();
		while let Some(frame) = read_frame(&mut rx_reader).unwrap() {
			let v: serde_json::Value = serde_json::from_slice(&frame).unwrap();
			by_id.insert(v["id"].as_u64().unwrap(), v);
		}
		assert_eq!(by_id.len(), 4);
		assert_eq!(by_id[&1]["ok"]["hits"][0]["path"], "one.rs");
		assert_eq!(by_id[&2]["ok"]["hits"][0]["path"], "two.rs");
		assert_eq!(by_id[&3]["ok"]["hits"].as_array().unwrap().len(), 2);
		assert_eq!(by_id[&4]["error"]["kind"], "pattern");
		assert!(by_id[&4]["error"]["message"].as_str().unwrap().starts_with("REGEX_BACKREFERENCE: "));

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn synced_tree_supports_slice_glob_read_ranges_need_profile_and_drop() {
		let dir = temp_dir("synced");
		let folder_entry = |i: u32, p: &str, v: &str| WorkerEntry {
			i,
			k: 1,
			p: p.to_string(),
			v: v.to_string(),
			m: None,
			f: None,
			b: 0,
			t: None,
			x: false,
			tg: None,
			rb: if v.is_empty() { 0 } else { 100 },
			gm: false,
		};
		let entries = vec![
			folder_entry(0, "", ""),
			folder_entry(1, "docs", "00000000-0000-4000-8000-000000000010"),
			write_object_file(&dir, "docs/a.md", "00000000-0000-4000-8000-000000000011", b"needle one\n", 1024, 2),
			write_object_file(&dir, "docs/b.ts", "00000000-0000-4000-8000-000000000012", b"needle two\n", 1024, 3),
			folder_entry(4, "docs-other", "00000000-0000-4000-8000-000000000013"),
			write_object_file(&dir, "docs-other/c.ts", "00000000-0000-4000-8000-000000000014", b"needle three\n", 1024, 5),
		];
		let media = MediaInterner::new();
		let compact = CompactTree::from_wire(&entries, &media);
		assert_eq!(tree_order("docs/b.ts", "docs-other"), Ordering::Less);
		assert_eq!(slice_tree(&compact, "docs", None), 1..4);
		let sub_range = slice_tree(&compact, "docs", Some("docs/b.ts"));
		assert_eq!(sub_range, 3..4);
		assert_eq!(compact.path(sub_range.start), "docs/b.ts");
		let g = CompiledGlob::parse("**/*.ts").unwrap();
		assert!(!g.matches_entry("docs/a.md", ""));
		assert!(g.matches_entry("docs/b.ts", ""));
		assert!(g.matches_entry("docs/b.ts", "docs"));

		let index = SharedIndex::new(dir.clone(), 8);
		assert!(!index.sync_tree(999, entries[..1].to_vec(), true, true));
		assert!(index.sync_tree(42, entries[..3].to_vec(), false, false));
		assert!(index.sync_tree(42, entries[3..].to_vec(), true, true));

		let mut need_prof = base_request(Vec::new(), Some("needle"));
		need_prof.snapshot_id = Some(42);
		need_prof.profile_id = None;
		let err = execute_search(&index, &need_prof).unwrap_err();
		assert_eq!(err.kind, "need_profile");
		assert_eq!(err.entry_index, Some(2));

		let mut req = base_request(Vec::new(), Some("needle"));
		req.snapshot_id = Some(42);
		req.glob = Some("*.ts".to_string());
		let ok = execute_search(&index, &req).unwrap();
		assert_eq!(ok.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), vec!["docs/b.ts", "docs-other/c.ts"]);
		assert_eq!(ok.read_ranges, vec![1, 1, 3, 3]);
		assert!(ok.read_indices.is_empty());

		let added = write_object_file(
			&dir,
			"docs/a2.ts",
			"00000000-0000-4000-8000-000000000015",
			b"needle patched\n",
			1024,
			0,
		);
		assert!(!index.patch_tree(999, 43, vec![added.clone()], vec![]));
		assert!(index.patch_tree(42, 43, vec![added], vec!["docs/b.ts".to_string()]));
		let mut patched_req = base_request(Vec::new(), Some("needle"));
		patched_req.snapshot_id = Some(43);
		patched_req.glob = Some("*.ts".to_string());
		let patched_ok = execute_search(&index, &patched_req).unwrap();
		assert_eq!(
			patched_ok.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
			vec!["docs/a2.ts", "docs-other/c.ts"]
		);
		assert_eq!(patched_ok.read_ranges, vec![1, 1, 3, 3]);

		index.drop_tree(42);
		let missing = execute_search(&index, &req).unwrap_err();
		assert_eq!(missing.kind, "missing_tree");

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn reader_thread_resolves_snapshot_before_subsequent_drop_tree_and_bounds_tree_budget() {
		let dir = temp_dir("drop-race");
		let e0 = write_object_file(&dir, "a.rs", "00000000-0000-4000-8000-000000000001", b"alpha_one\n", 1024, 0);
		let e1 = write_object_file(&dir, "b.rs", "00000000-0000-4000-8000-000000000002", b"beta_two\n", 1024, 1);

		let mut input = Vec::new();
		let mut push_msg = |v: serde_json::Value| {
			let s = v.to_string();
			input.extend_from_slice(&(s.len() as u32).to_be_bytes());
			input.extend_from_slice(s.as_bytes());
		};
		push_msg(serde_json::json!({
			"op": "syncTree",
			"id": 1,
			"snapshotId": 10,
			"append": false,
			"entries": [
				{ "i": 0, "k": 0, "p": e0.p, "v": e0.v, "m": e0.m, "f": e0.f, "b": e0.b, "t": e0.t, "x": false, "rb": 120 }
			]
		}));
		push_msg(serde_json::json!({
			"op": "search",
			"id": 2,
			"snapshotId": 10,
			"profileId": TEST_PROFILE,
			"version": 2,
			"query": "alpha_one",
			"regex": false,
			"path": "",
			"namesOnly": false,
			"filesOnly": false,
			"caseSensitive": false,
			"context": 0,
			"links": true,
			"after": null,
			"sliceMs": 2000
		}));
		push_msg(serde_json::json!({
			"op": "patchTree",
			"id": 3,
			"baseSnapshotId": 10,
			"snapshotId": 11,
			"upserts": [
				{ "i": 0, "k": 0, "p": e1.p, "v": e1.v, "m": e1.m, "f": e1.f, "b": e1.b, "t": e1.t, "x": false, "rb": 120 }
			],
			"removes": []
		}));
		push_msg(serde_json::json!({ "op": "dropTree", "id": 0, "snapshotId": 10 }));
		push_msg(serde_json::json!({
			"op": "search",
			"id": 4,
			"snapshotId": 11,
			"profileId": TEST_PROFILE,
			"version": 2,
			"query": "beta_two",
			"regex": false,
			"path": "",
			"namesOnly": false,
			"filesOnly": false,
			"caseSensitive": false,
			"context": 0,
			"links": true,
			"after": null,
			"sliceMs": 2000
		}));

		let (tx_writer, mut rx_reader) = pipe_buffer();
		run_worker_io(dir.clone(), 1, 1, Cursor::new(input), tx_writer).unwrap();
		let mut by_id: HashMap<u64, serde_json::Value> = HashMap::new();
		while let Some(frame) = read_frame(&mut rx_reader).unwrap() {
			let v: serde_json::Value = serde_json::from_slice(&frame).unwrap();
			by_id.insert(v["id"].as_u64().unwrap(), v);
		}
		assert_eq!(by_id[&1]["synced"], true);
		assert_eq!(by_id[&2]["ok"]["hits"][0]["path"], "a.rs");
		assert_eq!(by_id[&3]["synced"], true);
		assert_eq!(by_id[&4]["ok"]["hits"][0]["path"], "b.rs");

		let index = SharedIndex::new(dir.clone(), 1);
		let batch: Vec<WorkerEntry> = (0..2_000u32)
			.map(|i| WorkerEntry {
				i,
				k: 1,
				p: format!("folder_{i:04}/nested/subpath"),
				v: format!("00000000-0000-4000-8000-{i:012x}"),
				m: None,
				f: None,
				b: 0,
				t: None,
				x: false,
				tg: None,
				rb: 120,
				gm: false,
			})
			.collect();
		assert!(index.sync_tree(1, batch, false, true));
		let before_bytes = index.trees.total_bytes();
		assert!(before_bytes < 2_000 * 170, "compact tree was {before_bytes} bytes");

		let mut upserts = Vec::new();
		let mut removes = Vec::new();
		for i in 0..256u32 {
			removes.push(format!("folder_{:04}/nested/subpath", i * 4));
			upserts.push(WorkerEntry {
				i: 0,
				k: 1,
				p: format!("folder_{:04}/nested/subpath", i * 4 + 1),
				v: format!("00000000-0000-4000-8000-10000000{i:04x}"),
				m: None,
				f: None,
				b: 0,
				t: None,
				x: false,
				tg: None,
				rb: 120,
				gm: false,
			});
			upserts.push(WorkerEntry {
				i: 0,
				k: 1,
				p: format!("folder_{:04}/nested/added", i * 4 + 2),
				v: format!("00000000-0000-4000-8000-20000000{i:04x}"),
				m: None,
				f: None,
				b: 0,
				t: None,
				x: false,
				tg: None,
				rb: 120,
				gm: false,
			});
		}
		assert!(index.patch_tree(1, 2, upserts, removes));
		let patched = index.get_tree(2).unwrap();
		assert_eq!(patched.tree.len(), 2_000);
		for i in 1..patched.tree.len() {
			assert_eq!(tree_order(patched.tree.path(i - 1), patched.tree.path(i)), Ordering::Less);
		}
		index.drop_tree(1);
		index.drop_tree(2);
		assert_eq!(index.trees.total_bytes(), 0);

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn caches_full_4mib_chunks_and_reuses_active_chunk_across_regex_pieces() {
		let dir = temp_dir("chunk4m");
		let mut content = vec![b'a'; CHUNK_BYTES];
		for i in (0..CHUNK_BYTES).step_by(64) {
			if i + 1 < CHUNK_BYTES {
				content[i + 63.min(CHUNK_BYTES - 1 - i)] = b'\n';
			}
		}
		let tail = b"needle_at_chunk_end\n";
		let start = CHUNK_BYTES - tail.len();
		content[start..].copy_from_slice(tail);
		let entry = write_object_file(
			&dir,
			"big.txt",
			"00000000-0000-4000-8000-000000000099",
			&content,
			CHUNK_BYTES,
			0,
		);
		let index = SharedIndex::new(dir.clone(), 512);
		let mut req = base_request(vec![entry.clone()], Some("needle_at_chunk_end"));
		req.regex = true;
		req.piece_bytes = Some(DEFAULT_REGEX_PIECE_BYTES);
		let ok = execute_search(&index, &req).unwrap();
		assert_eq!(ok.hits.len(), 1);
		assert!(
			index.objects.total_bytes() >= CHUNK_BYTES,
			"expected 4 MiB chunk to stay cached at index_mib=512, got {} bytes",
			index.objects.total_bytes()
		);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn inverted_index_handles_warm_queries_incremental_patch_and_compaction() {
		let dir = temp_dir("inverted");
		let mut entries = Vec::new();
		for i in 0..80u32 {
			let body = if i == 17 {
				"unique_alpha_marker_17\n".to_string()
			} else if i == 53 {
				"unique_beta_marker_53\n".to_string()
			} else {
				format!("common filler line number {i:03}\n")
			};
			entries.push(write_object_file(
				&dir,
				&format!("src/f{i:03}.ts"),
				&format!("00000000-0000-4000-8000-{i:012x}"),
				body.as_bytes(),
				4096,
				i,
			));
		}
		let index = SharedIndex::new(dir.clone(), 32);
		assert!(index.sync_tree(1, entries, false, true));

		let mut req = base_request(Vec::new(), Some("unique_alpha_marker_17"));
		req.snapshot_id = Some(1);
		let r1 = execute_search(&index, &req).unwrap();
		assert_eq!(r1.hits.len(), 1);
		assert_eq!(r1.hits[0].path, "src/f017.ts");
		assert_eq!(r1.searched, 80);

		let mut req_warm = base_request(Vec::new(), Some("unique_beta_marker_53"));
		req_warm.snapshot_id = Some(1);
		let r2 = execute_search(&index, &req_warm).unwrap();
		assert_eq!(r2.hits.len(), 1);
		assert_eq!(r2.hits[0].path, "src/f053.ts");
		assert_eq!(r2.searched, 80);

		let replacement = write_object_file(
			&dir,
			"src/f017.ts",
			"00000000-0000-4000-8000-000000009999",
			b"replaced_gamma_token\n",
			4096,
			0,
		);
		let added = write_object_file(
			&dir,
			"src/f099.ts",
			"00000000-0000-4000-8000-000000009998",
			b"unique_alpha_marker_17\n",
			4096,
			0,
		);
		assert!(index.patch_tree(1, 2, vec![replacement, added], vec!["src/f053.ts".to_string()]));

		let mut p1 = base_request(Vec::new(), Some("unique_alpha_marker_17"));
		p1.snapshot_id = Some(2);
		let pr1 = execute_search(&index, &p1).unwrap();
		assert_eq!(pr1.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), vec!["src/f099.ts"]);

		let mut p2 = base_request(Vec::new(), Some("unique_beta_marker_53"));
		p2.snapshot_id = Some(2);
		let pr2 = execute_search(&index, &p2).unwrap();
		assert!(pr2.hits.is_empty());

		let mut p3 = base_request(Vec::new(), Some("replaced_gamma_token"));
		p3.snapshot_id = Some(2);
		let pr3 = execute_search(&index, &p3).unwrap();
		assert_eq!(pr3.hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), vec!["src/f017.ts"]);

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn supports_negative_globs_and_bounded_around() {
		let dir = temp_dir("ergo");
		let e0 = write_object_file(
			&dir,
			"src/app.ts",
			"00000000-0000-4000-8000-000000000001",
			b"plan planning PLAN\nsecond plan line\n",
			1024,
			0,
		);
		let e1 = write_object_file(
			&dir,
			"src/app.test.ts",
			"00000000-0000-4000-8000-000000000002",
			b"PLAN in test\n",
			1024,
			1,
		);
		let e2 = write_object_file(
			&dir,
			"src/other.ts",
			"00000000-0000-4000-8000-000000000003",
			b"planning only\n",
			1024,
			2,
		);
		let index = SharedIndex::new(dir.clone(), 8);
		assert!(index.sync_tree(1, vec![e0, e1, e2], false, true));

		let mut req = base_request(Vec::new(), Some("plan"));
		req.snapshot_id = Some(1);
		req.glob = Some("*.ts,!*.test.ts".to_string());
		let r = execute_search(&index, &req).unwrap();
		assert_eq!(r.hits.len(), 3);
		assert!(r.hits.iter().all(|h| h.path != "src/app.test.ts"));

		let mut excl_only = base_request(Vec::new(), Some("PLAN"));
		excl_only.snapshot_id = Some(1);
		excl_only.case_sensitive = true;
		excl_only.glob = Some("!*.test.ts".to_string());
		excl_only.files_only = true;
		let r_upper = execute_search(&index, &excl_only).unwrap();
		assert!(r_upper.hits.is_empty());
		assert_eq!(r_upper.files.len(), 1);
		assert_eq!(r_upper.files[0].path, "src/app.ts");
		assert_eq!(r_upper.files[0].count, 1);

		let naive_around = |line: &str, found_folded_byte: usize, cs: bool| -> String {
			let chars: Vec<char> = line.chars().map(sanitize_char).collect();
			if chars.len() <= HIT_CHARS {
				return chars.into_iter().collect();
			}
			let mut at = 0usize;
			let mut folded_bytes = 0usize;
			for ch in line.chars() {
				if folded_bytes >= found_folded_byte {
					break;
				}
				folded_bytes += if cs { ch.len_utf8() } else { fold_char_utf8_len(ch) };
				at += 1;
			}
			let start = at.saturating_sub(HIT_CHARS / 4).min(chars.len() - HIT_CHARS);
			let mut out = String::new();
			if start > 0 {
				out.push('…');
			}
			for &ch in &chars[start..start + HIT_CHARS] {
				out.push(ch);
			}
			if start + HIT_CHARS < chars.len() {
				out.push('…');
			}
			out
		};

		let long_ascii = format!("{}NEEDLE{}", "x".repeat(500), "y".repeat(500));
		for pos in [0usize, 10, 50, 500, 950, 1005] {
			assert_eq!(around(&long_ascii, pos, true), naive_around(&long_ascii, pos, true));
			assert_eq!(around(&long_ascii, pos, false), naive_around(&long_ascii, pos, false));
		}
		let long_utf8 = format!("{}ΣΤΡΑ{}", "é".repeat(300), "Ω".repeat(300));
		for pos in [0usize, 40, 200, 600, 1150] {
			assert_eq!(around(&long_utf8, pos, true), naive_around(&long_utf8, pos, true));
			assert_eq!(around(&long_utf8, pos, false), naive_around(&long_utf8, pos, false));
		}
		let _ = fs::remove_dir_all(&dir);
	}

	struct SharedBuf(Arc<Mutex<Vec<u8>>>);

	impl Write for SharedBuf {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			self.0.lock().unwrap().extend_from_slice(buf);
			Ok(buf.len())
		}
		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	struct SharedReader {
		buf: Arc<Mutex<Vec<u8>>>,
		pos: usize,
	}

	impl Read for SharedReader {
		fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
			let guard = self.buf.lock().unwrap();
			if self.pos >= guard.len() {
				return Ok(0);
			}
			let n = out.len().min(guard.len() - self.pos);
			out[..n].copy_from_slice(&guard[self.pos..self.pos + n]);
			self.pos += n;
			Ok(n)
		}
	}

	#[test]
	fn inverted_index_handles_out_of_order_inserts_and_compaction() {
		let profile = [7u8; 16];
		let budget = Arc::new(InvertedBudget::new(1024 * 1024));
		let mut inv = InvertedIndex::new(100, budget.clone());
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 16 };
		let tri_a: u32 = 0x616263;
		let tri_b: u32 = 0x78797a;
		inv.record_doc(profile, 50, info, Some(&[tri_a, tri_b]));
		inv.record_doc(profile, 10, info, Some(&[tri_a]));
		inv.record_doc(profile, 30, info, Some(&[tri_a, tri_b]));
		assert_eq!(inv.postings_for(tri_a), vec![10, 30, 50]);
		assert_eq!(inv.postings_for(tri_b), vec![30, 50]);
		let gen_before = inv.generation;
		inv.compact();
		assert_ne!(inv.generation, gen_before);
		assert_eq!(inv.postings_for(tri_a), vec![10, 30, 50]);
		assert_eq!(inv.postings_for(tri_b), vec![30, 50]);
		let mut patched = inv.patch_from(&[50], 120, 100);
		assert_eq!(patched.postings_for(tri_a), vec![10, 30]);
		assert_eq!(patched.postings_for(tri_b), vec![30]);
		patched.compact();
		assert!(patched.base.extra_doc_info_bytes >= 20 * std::mem::size_of::<DocInfo>());
		drop(patched);
		drop(inv);
		assert_eq!(budget.used(), 0);
	}

	#[test]
	fn generation_bump_forces_candidate_re_evaluation_for_concurrent_readers() {
		let profile = [9u8; 16];
		let budget = Arc::new(InvertedBudget::new(1024 * 1024));
		let inv = Arc::new(RwLock::new(InvertedIndex::new(16, budget.clone())));
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 32 };
		let other_tri: u32 = 0x6f7468;
		let needle_tri: u32 = 0x6e6565;
		let (h1, h2) = trigram_hashes(needle_tri);
		let query = CompiledTrigramQuery::Exact { tri: needle_tri, h1, h2 };

		inv.write().unwrap().record_doc(profile, 1, info, Some(&[other_tri]));

		let mut inv_candidates_gen: Option<u64> = None;
		let mut inv_active = false;
		let mut inv_candidates: Option<Vec<u32>> = None;
		{
			let guard = inv.read().unwrap();
			sync_inv_candidates(
				&guard,
				profile,
				&query,
				&mut inv_candidates_gen,
				&mut inv_active,
				&mut inv_candidates,
			);
			assert!(inv_active);
			assert_eq!(inv_candidates_gen, Some(1));
			assert_eq!(inv_candidates.as_deref(), Some(&[][..]));
		}

		// WHY: simulate a second concurrent search flushing a matching doc while the first search dropped its read guard.
		let second_handle = inv.clone();
		second_handle.write().unwrap().record_doc(profile, 5, info, Some(&[needle_tri]));

		{
			let guard = inv.read().unwrap();
			assert_eq!(guard.doc_info_of(5).kind, DOC_INDEXED);
			assert!(inv_candidates.as_ref().unwrap().binary_search(&5).is_err());
			sync_inv_candidates(
				&guard,
				profile,
				&query,
				&mut inv_candidates_gen,
				&mut inv_active,
				&mut inv_candidates,
			);
			assert_eq!(inv_candidates_gen, Some(2));
			assert_eq!(inv_candidates.as_deref(), Some(&[5][..]));
			assert!(inv_candidates.as_ref().unwrap().binary_search(&5).is_ok());
		}
		drop(second_handle);
		drop(inv);
		assert_eq!(budget.used(), 0);
	}

	fn make_folder_entry(path: &str, idx: u32) -> WorkerEntry {
		WorkerEntry {
			i: idx,
			k: 1,
			p: path.to_string(),
			v: String::new(),
			m: None,
			f: None,
			b: 0,
			t: None,
			x: false,
			tg: None,
			rb: 0,
			gm: true,
		}
	}

	#[test]
	fn concurrent_interleaved_searches_do_not_miss_newly_indexed_matches() {
		let dir = temp_dir("concurrent-inv");
		let mut entries = vec![make_folder_entry("", 0), make_folder_entry("src", 1)];
		for i in 0..80u32 {
			let body = if i % 2 == 0 {
				format!("export const alpha_{i} = 'CONCURRENT_ALPHA_HIT';\n")
			} else {
				format!("export const beta_{i} = 'CONCURRENT_BETA_HIT';\n")
			};
			entries.push(write_object_file(
				&dir,
				&format!("src/f{i:03}.ts"),
				&format!("00000000-0000-4000-8000-00000000{:04x}", i + 1),
				body.as_bytes(),
				1024,
				i + 2,
			));
		}
		let index = Arc::new(SharedIndex::new(dir.clone(), 16));
		assert!(index.sync_tree(1, entries, false, true));

		// WHY: seed doc 2 first so concurrent searches start with indexed_docs > 0 and must observe generation bumps.
		let mut seed = base_request(Vec::new(), Some("CONCURRENT_ALPHA_HIT"));
		seed.snapshot_id = Some(1);
		seed.glob = Some("f000.ts".to_string());
		assert_eq!(execute_search(&index, &seed).unwrap().hits.len(), 1);

		let barrier = Arc::new(std::sync::Barrier::new(2));
		let idx_a = index.clone();
		let bar_a = barrier.clone();
		let t_a = std::thread::spawn(move || {
			let mut req = base_request(Vec::new(), Some("CONCURRENT_ALPHA_HIT"));
			req.snapshot_id = Some(1);
			bar_a.wait();
			execute_search(&idx_a, &req).unwrap()
		});
		let idx_b = index.clone();
		let bar_b = barrier.clone();
		let t_b = std::thread::spawn(move || {
			let mut req = base_request(Vec::new(), Some("CONCURRENT_BETA_HIT"));
			req.snapshot_id = Some(1);
			bar_b.wait();
			execute_search(&idx_b, &req).unwrap()
		});
		let res_a = t_a.join().unwrap();
		let res_b = t_b.join().unwrap();
		assert_eq!(res_a.hits.len(), 40);
		assert_eq!(res_b.hits.len(), 40);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn shared_inverted_budget_caps_across_trees_and_releases_on_drop() {
		let dir = temp_dir("shared-budget");
		let mut entries = vec![make_folder_entry("", 0), make_folder_entry("src", 1)];
		for i in 0..32u32 {
			let body = format!("module_{i} unique_token_{i}_alpha_{i} beta_{i}_gamma_{i}\n");
			entries.push(write_object_file(
				&dir,
				&format!("src/b{i:02}.ts"),
				&format!("00000000-0000-4000-8000-00000001{:04x}", i + 1),
				body.as_bytes(),
				1024,
				i + 2,
			));
		}
		let index = SharedIndex::new(dir.clone(), 1);
		let limit = (1024 * 1024 * 15) / 100;
		for sid in 1..=6u64 {
			assert!(index.sync_tree(sid, entries.clone(), false, true));
			let mut req = base_request(Vec::new(), Some("unique_token_15_alpha_15"));
			req.snapshot_id = Some(sid);
			let res = execute_search(&index, &req).unwrap();
			assert_eq!(res.hits.len(), 1);
			assert!(
				index.trees.inverted_used_bytes() <= limit + 65536,
				"shared inverted bytes {} exceeded limit {}",
				index.trees.inverted_used_bytes(),
				limit
			);
		}
		assert!(index.trees.inverted_used_bytes() > 0);
		for sid in 1..=6u64 {
			index.drop_tree(sid);
		}
		assert_eq!(index.trees.inverted_used_bytes(), 0);
		assert_eq!(index.trees.total_bytes(), 0);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn patch_resets_doc_ids_when_next_doc_id_nears_u32_max() {
		let dir = temp_dir("docid-reset");
		let e0 = write_object_file(&dir, "a.ts", "00000000-0000-4000-8000-000000000001", b"alpha\n", 1024, 0);
		let e1 = write_object_file(&dir, "b.ts", "00000000-0000-4000-8000-000000000002", b"beta\n", 1024, 1);
		let media = MediaInterner::new();
		let mut base = CompactTree::from_wire(&[e0], &media);
		base.next_doc_id = u32::MAX - 1;
		let (patched, removed, reset) = CompactTree::patch(&base, vec![e1.clone()], Vec::new(), &media);
		assert_eq!(reset, Some(Vec::new()));
		assert!(removed.is_empty());
		assert_eq!(patched.len(), 2);
		assert_eq!(patched.entries[0].doc_id, 0);
		assert_eq!(patched.entries[1].doc_id, 1);
		assert_eq!(patched.next_doc_id, 2);

		let mut churned = patched;
		churned.next_doc_id = 1025;
		let (dense, dense_removed, dense_reset) = CompactTree::patch(&churned, vec![e1], Vec::new(), &media);
		let new_ids = dense_reset.unwrap();
		assert_eq!((new_ids[0], new_ids[1]), (0, NO_DOC), "b.ts was written again");
		assert!(dense_removed.is_empty());
		assert_eq!(dense.len(), 2);
		assert_eq!(dense.entries[0].doc_id, 0);
		assert_eq!(dense.entries[1].doc_id, 1);
		assert_eq!(dense.next_doc_id, 2);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn non_multiline_anchors_match_interior_lines_past_chunk_prefilter() {
		let dir = temp_dir("non-multiline-anchors");
		let entry = write_object_file(
			&dir,
			"lines.txt",
			"00000000-0000-4000-8000-000000000091",
			b"alpha\nfoo\nbar\n",
			1024,
			0,
		);
		let index = SharedIndex::new(dir.clone(), 4);
		for pattern in ["(?-m)^foo", "(?-m)foo$"] {
			for piece_bytes in [256 * 1024usize, 4usize] {
				let mut req = base_request(vec![entry.clone()], Some(pattern));
				req.regex = true;
				req.piece_bytes = Some(piece_bytes);
				let res = execute_search(&index, &req).unwrap();
				assert_eq!(res.hits.len(), 1, "pattern={pattern} piece_bytes={piece_bytes}");
				assert_eq!(res.hits[0].line, 2);
				assert_eq!(res.hits[0].text, "foo");
			}
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn slice_tree_handles_rootless_trees_and_tree_order_cursors() {
		let dir = temp_dir("slice-tree-order");
		let media = MediaInterner::new();
		let e_a = write_object_file(&dir, "a.ts", "00000000-0000-4000-8000-0000000000a1", b"a\n", 1024, 0);
		let e_b = write_object_file(&dir, "src/f010.ts", "00000000-0000-4000-8000-0000000000a2", b"b\n", 1024, 1);
		let e_c = write_object_file(&dir, "src/f020.ts", "00000000-0000-4000-8000-0000000000a3", b"c\n", 1024, 2);
		let rootless = CompactTree::from_wire(&[e_a, e_b, e_c], &media);
		let slice = slice_tree(&rootless, "", Some("src/f010.ts"));
		let paths: Vec<&str> = slice.map(|i| rootless.path(i)).collect();
		assert_eq!(paths, vec!["src/f010.ts", "src/f020.ts"]);

		let d1 = make_folder_entry("docs", 0);
		let f1 = write_object_file(&dir, "docs/b.ts", "00000000-0000-4000-8000-0000000000a4", b"d\n", 1024, 1);
		let d2 = make_folder_entry("docs-other", 2);
		let f2 = write_object_file(&dir, "docs-other/x.ts", "00000000-0000-4000-8000-0000000000a5", b"e\n", 1024, 3);
		let tree = CompactTree::from_wire(&[d1, f1, d2, f2], &media);
		let other_slice = slice_tree(&tree, "docs-other", Some("docs/b.ts"));
		let other_paths: Vec<&str> = other_slice.map(|i| tree.path(i)).collect();
		assert_eq!(other_paths, vec!["docs-other", "docs-other/x.ts"]);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn inverted_index_overflow_preserves_sorted_added_postings() {
		let budget = Arc::new(InvertedBudget::new(4 * 1024 * 1024));
		let mut inv = InvertedIndex::new(32, budget);
		let profile = [7u8; 16];
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 32 };
		let tri = 0x616263u32;
		for doc_id in [10u32, 5, 2, 8, 5] {
			inv.record_doc(profile, doc_id, info, Some(&[tri]));
		}
		if let Some(list) = inv.added_postings.get(&tri) {
			assert!(list.windows(2).all(|w| w[0] < w[1]), "unsorted overflow postings: {list:?}");
		}
		let mut patched = inv.patch_from(&[], 32, 32);
		for doc_id in [9u32, 3, 1, 7] {
			patched.record_doc(profile, doc_id, info, Some(&[tri]));
		}
		if let Some(list) = patched.added_postings.get(&tri) {
			assert!(list.windows(2).all(|w| w[0] < w[1]), "unsorted patched postings: {list:?}");
		}
		let compiled = CompiledTrigramQuery::from_query(&TrigramQuery::Exact(tri));
		let got = patched.eval_query(&compiled).unwrap();
		assert_eq!(got, vec![1, 2, 3, 5, 7, 8, 9, 10]);
	}

	#[test]
	fn a_renumbered_index_keeps_what_was_indexed() {
		let budget = Arc::new(InvertedBudget::new(4 * 1024 * 1024));
		let profile = [7u8; 16];
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 32 };
		let (common, late) = (0x616263u32, 0x646566u32);
		let hits = |inv: &InvertedIndex, tri: u32| {
			inv.eval_query(&CompiledTrigramQuery::from_query(&TrigramQuery::Exact(tri))).unwrap()
		};
		{
			let mut old = InvertedIndex::new(4, budget.clone());
			for doc_id in 0..4 {
				old.record_doc(profile, doc_id, info, Some(&[common]));
			}
			let mut old = old.patch_from(&[1], 6, 5);
			old.record_doc(profile, 5, info, Some(&[common, late]));

			let new_ids = vec![3, NO_DOC, 0, 2, 4, 1];
			let renumbered = old.renumbered(new_ids, 5);
			drop(old);
			assert_eq!(renumbered.indexed_docs, 0);
			let mut patched = renumbered.patch_from(&[2], 6, 5);
			let bloom = DocInfo { kind: DOC_BLOOM_ONLY, ..info };
			assert_eq!(patched.record_doc(profile, 3, bloom, None), None, "an exact entry is not downgraded");
			assert_eq!(patched.record_doc(profile, 5, info, Some(&[common])), Some(DOC_INDEXED));
			assert_eq!(hits(&patched, common), vec![0, 1, 3, 5]);
			assert_eq!(hits(&patched, late), vec![1]);
			assert_eq!(patched.indexed_docs, 4);
			assert_eq!(patched.doc_info_of(2).kind, DOC_UNINDEXED);
			assert_eq!(patched.doc_info_of(4).kind, DOC_UNINDEXED);
		}
		assert_eq!(budget.used(), 0);
	}

	#[test]
	fn inverted_index_streaming_intersection_and_merge_compact() {
		let budget = Arc::new(InvertedBudget::new(8 * 1024 * 1024));
		let mut inv = InvertedIndex::new(5000, budget);
		let profile = [9u8; 16];
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 64 };
		let tri_rare = 0x726172u32;
		let tri_mid = 0x6d6964u32;
		let tri_ubiq = 0x756269u32;
		for d in [10u32, 20, 30, 40, 50] {
			inv.record_doc(profile, d, info, Some(&[tri_rare, tri_mid, tri_ubiq]));
		}
		for d in [15u32, 25, 35, 45, 55, 65, 75, 85, 95, 105] {
			inv.record_doc(profile, d, info, Some(&[tri_mid, tri_ubiq]));
		}
		let mut patched = inv.patch_from(&[20, 40], 5000, 4998);
		patched.record_doc(profile, 22, info, Some(&[tri_rare, tri_mid, tri_ubiq]));
		patched.record_doc(profile, 5, info, Some(&[tri_rare, tri_ubiq]));
		let and_q = CompiledTrigramQuery::from_query(&TrigramQuery::And(vec![
			TrigramQuery::Exact(tri_rare),
			TrigramQuery::Exact(tri_mid),
		]));
		assert_eq!(patched.eval_query(&and_q).unwrap(), vec![10, 22, 30, 50]);

		patched.compact();
		assert_eq!(patched.eval_query(&and_q).unwrap(), vec![10, 22, 30, 50]);

		for d in 110u32..4300 {
			patched.record_doc(profile, d, info, Some(&[tri_ubiq]));
		}
		let ubiq_and = CompiledTrigramQuery::from_query(&TrigramQuery::And(vec![
			TrigramQuery::Exact(tri_rare),
			TrigramQuery::Exact(tri_ubiq),
		]));
		let cands = patched.eval_query(&ubiq_and).unwrap();
		for expected in [5u32, 10, 22, 30, 50] {
			assert!(cands.binary_search(&expected).is_ok());
		}
	}

	#[test]
	fn trigram_builder_handles_split_multibyte_utf8_without_chunk_clone() {
		let sample = "alpha café €100 Straße 😀 omega\nsecond line\n".as_bytes();
		let meta = ManifestMeta {
			v2: true,
			file_sha256: [0u8; 32],
			bytes: sample.len() as u64,
			media_id: 0,
			media_extra: None,
			executable: Some(false),
		};
		let mut whole = TrigramBuilder::new(sample.len() as u64);
		whole.push_raw_chunk(sample, true);
		let whole_max = whole.max_line_bytes;
		let (_, expected_tris) = whole.finish(meta.clone());
		let expected = expected_tris.unwrap();

		for split in 1..sample.len() {
			let mut b = TrigramBuilder::new(sample.len() as u64);
			b.push_raw_chunk(&sample[..split], false);
			b.push_raw_chunk(&sample[split..], true);
			assert_eq!(b.max_line_bytes, whole_max, "split={split}");
			let (_, tris) = b.finish(meta.clone());
			assert_eq!(tris.unwrap(), expected, "split={split}");
		}

		let mut one_byte = TrigramBuilder::new(sample.len() as u64);
		for (i, ch) in sample.chunks(1).enumerate() {
			one_byte.push_raw_chunk(ch, i + 1 == sample.len());
		}
		assert_eq!(one_byte.max_line_bytes, whole_max);
		let (_, one_byte_tris) = one_byte.finish(meta);
		assert_eq!(one_byte_tris.unwrap(), expected);
	}

	#[test]
	fn chunk_jump_matches_literal_and_regex_with_context_and_long_lines() {
		let dir = temp_dir("chunk-jump");
		let mut body = String::new();
		for i in 1..=120 {
			if i == 10 || i == 11 || i == 80 {
				body.push_str(&format!("line {i} NEEDLE_{i} tail\n"));
			} else if i == 40 {
				body.push_str(&"x".repeat(80));
				body.push_str(" NEEDLE_LONG\n");
			} else if i == 60 {
				body.push('\n');
			} else {
				body.push_str(&format!("filler line number {i} content\n"));
			}
		}
		let entry = write_object_file(
			&dir,
			"big.txt",
			"00000000-0000-4000-8000-0000000000b1",
			body.as_bytes(),
			64 * 1024,
			0,
		);
		let index = SharedIndex::new(dir.clone(), 8);

		for (query, regex, case_sensitive, context, files_only, longest_line) in [
			("NEEDLE_", false, true, 2, false, None),
			("needle_", false, false, 2, false, None),
			("NEEDLE_[0-9]+", true, true, 2, false, Some(60)),
			("needle_[0-9]+", true, false, 1, false, Some(60)),
			("^$", true, true, 0, false, Some(60)),
			("NEEDLE_", false, true, 0, true, None),
		] {
			let mut large = base_request(vec![entry.clone()], Some(query));
			large.regex = regex;
			large.case_sensitive = case_sensitive;
			large.context = context;
			large.files_only = files_only;
			large.longest_line = longest_line;
			large.piece_bytes = Some(256 * 1024);

			let mut small = base_request(vec![entry.clone()], Some(query));
			small.regex = regex;
			small.case_sensitive = case_sensitive;
			small.context = context;
			small.files_only = files_only;
			small.longest_line = longest_line;
			small.piece_bytes = Some(64);

			let r_large = execute_search(&index, &large).unwrap();
			let r_small = execute_search(&index, &small).unwrap();
			assert_eq!(r_large.hits, r_small.hits, "query={query} regex={regex} cs={case_sensitive}");
			assert_eq!(r_large.files, r_small.files, "query={query} regex={regex} cs={case_sensitive}");
			assert_eq!(r_large.long_lines, r_small.long_lines, "query={query} regex={regex} cs={case_sensitive}");
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn regex_non_word_boundary_across_chunk_boundary_has_no_phantom_hit() {
		let dir = temp_dir("non-word-boundary-chunk");
		let entry = write_object_file(
			&dir,
			"lines.txt",
			"00000000-0000-4000-8000-000000000092",
			b"a\nbb\nc\n",
			1024,
			0,
		);
		let index = SharedIndex::new(dir.clone(), 4);
		let mut expected: Option<Vec<(u64, String)>> = None;
		for piece_bytes in [256 * 1024usize, 2usize, 3usize] {
			let mut req = base_request(vec![entry.clone()], Some(r"\B"));
			req.regex = true;
			req.piece_bytes = Some(piece_bytes);
			let res = execute_search(&index, &req).unwrap();
			let got: Vec<(u64, String)> = res.hits.into_iter().map(|h| (h.line, h.text)).collect();
			assert_eq!(got, vec![(2, "bb".to_string())], "piece_bytes={piece_bytes}");
			if let Some(ref prev) = expected {
				assert_eq!(&got, prev, "piece_bytes={piece_bytes}");
			} else {
				expected = Some(got);
			}
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn typed_manifest_parser_validates_v1_v2_and_rejects_malformed_shapes() {
		let media = MediaInterner::new();
		let sha = "a".repeat(64);
		let v1_null = format!(
			r#"{{"schema":"qorpera.cloud-file-manifest/v1","fileSha256":"{sha}","bytes":10,"mediaType":null,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
		);
		let parsed_v1 = parse_manifest_raw(v1_null.as_bytes(), &media).unwrap();
		assert!(!parsed_v1.v2);
		assert_eq!(parsed_v1.media_id, MEDIA_NONE);
		assert_eq!(parsed_v1.media_type, None);
		assert_eq!(parsed_v1.executable, None);
		assert_eq!(parsed_v1.chunks.len(), 1);

		let v2_ok = format!(
			r#"{{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"{sha}","bytes":10,"mediaType":"text/plain","executable":true,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
		);
		let parsed_v2 = parse_manifest_raw(v2_ok.as_bytes(), &media).unwrap();
		assert!(parsed_v2.v2);
		assert_ne!(parsed_v2.media_id, MEDIA_NONE);
		assert_eq!(parsed_v2.media_type.as_deref(), Some("text/plain"));
		assert_eq!(parsed_v2.executable, Some(true));

		let bad_cases: Vec<(String, &str)> = vec![
			("{broken".to_string(), "Manifest is not JSON"),
			("[]".to_string(), "Manifest is not an object"),
			(
				format!(
					r#"{{"schema":"qorpera.cloud-file-manifest/v1","fileSha256":"{sha}","bytes":10,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
				),
				"Manifest has an unknown shape",
			),
			(
				format!(
					r#"{{"schema":"qorpera.cloud-file-manifest/v1","fileSha256":"{sha}","bytes":10,"mediaType":null,"executable":false,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
				),
				"Manifest has an unknown shape",
			),
			(
				format!(
					r#"{{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"{sha}","bytes":10,"mediaType":"text/plain","executable":false,"extra":1,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
				),
				"Manifest has an unknown shape",
			),
			(
				format!(
					r#"{{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"{sha}","bytes":10,"mediaType":"text/plain","executable":false,"chunks":[{{"sha256":"{sha}","bytes":10,"extra":1}}]}}"#
				),
				"Manifest chunk is invalid",
			),
			(
				format!(
					r#"{{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"{sha}","bytes":12,"mediaType":"text/plain","executable":false,"chunks":[{{"sha256":"{sha}","bytes":10}}]}}"#
				),
				"Manifest chunks do not add up to the file",
			),
		];
		for (raw, expected_msg) in bad_cases {
			let err = parse_manifest_raw(raw.as_bytes(), &media).err().expect("expected integrity error");
			assert_eq!(err.message(), expected_msg);
		}
	}

	#[test]
	fn incremental_flush_updates_candidates_and_re_evaluates_on_concurrent_writes() {
		let budget = Arc::new(InvertedBudget::new(4 * 1024 * 1024));
		let inv = RwLock::new(InvertedIndex::new(16, budget));
		let profile = [4u8; 16];
		let info = DocInfo { kind: DOC_INDEXED, long_lines_1m: 0, max_line_bytes: 32 };
		let tri_a = 0x616263u32;
		let tri_b = 0x646566u32;
		let query = CompiledTrigramQuery::from_query(&TrigramQuery::Exact(tri_a));

		let mut cand_gen: Option<u64> = None;
		let mut active = false;
		let mut cands: Option<Vec<u32>> = None;
		{
			let guard = inv.read().unwrap();
			sync_inv_candidates(&guard, profile, &query, &mut cand_gen, &mut active, &mut cands);
		}
		assert!(!active);
		assert_eq!(cand_gen, Some(0));

		let mut flush = InvFlushGuard { inverted: Some(&inv), profile_uuid: Some(profile), updates: Vec::new() };
		flush.updates.push(InvUpdate { doc_id: 1, info, trigrams: Some(vec![tri_a]) });
		flush.updates.push(InvUpdate { doc_id: 2, info, trigrams: Some(vec![tri_b]) });
		flush.flush_incremental(&query, &mut cand_gen, &mut active, &mut cands);
		assert!(active);
		assert_eq!(cands, Some(vec![1]));
		assert_eq!(cand_gen, Some(inv.read().unwrap().generation));

		flush.updates.push(InvUpdate { doc_id: 3, info, trigrams: Some(vec![tri_a, tri_b]) });
		flush.flush_incremental(&query, &mut cand_gen, &mut active, &mut cands);
		assert_eq!(cands, Some(vec![1, 3]));
		let gen_before_concurrent = inv.read().unwrap().generation;
		assert_eq!(cand_gen, Some(gen_before_concurrent));

		inv.write().unwrap().record_doc(profile, 4, info, Some(&[tri_a]));
		flush.updates.push(InvUpdate { doc_id: 5, info, trigrams: Some(vec![tri_b]) });
		flush.flush_incremental(&query, &mut cand_gen, &mut active, &mut cands);
		assert_eq!(cand_gen, Some(gen_before_concurrent));
		{
			let guard = inv.read().unwrap();
			sync_inv_candidates(&guard, profile, &query, &mut cand_gen, &mut active, &mut cands);
		}
		assert_eq!(cands, Some(vec![1, 3, 4]));
	}

	#[test]
	fn parse_worker_message_handles_tagged_and_untagged_frames() {
		let drop_msg = br#"{"op":"dropTree","id":7,"snapshotId":99}"#;
		assert!(matches!(parse_worker_message(drop_msg).unwrap(), WorkerMessage::DropTree(m) if m.snapshot_id == 99));

		let untagged_search = br#"{"id":1,"version":2,"query":"abc","regex":false,"path":"","namesOnly":false,"filesOnly":false,"caseSensitive":false,"context":0,"links":true,"after":null,"sliceMs":1000}"#;
		assert!(matches!(parse_worker_message(untagged_search).unwrap(), WorkerMessage::Search(r) if r.id == 1));

		let pad = " ".repeat(300);
		let late_op = format!(r#"{{"id":8,{pad}"snapshotId":42,"op":"dropTree"}}"#);
		assert!(matches!(parse_worker_message(late_op.as_bytes()).unwrap(), WorkerMessage::DropTree(m) if m.snapshot_id == 42));
	}
	fn pipe_buffer() -> (SharedBuf, SharedReader) {
		let arc = Arc::new(Mutex::new(Vec::new()));
		(SharedBuf(arc.clone()), SharedReader { buf: arc, pos: 0 })
	}
}
