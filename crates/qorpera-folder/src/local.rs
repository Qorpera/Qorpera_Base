use crate::cache::CacheList;
use crate::git;
use crate::ignore::Patterns;
use crate::records::{self, Kind, Record};
use crate::writer::Writer;
use fuser::{FileAttr, FileType, INodeNo};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::ops::{Deref, DerefMut};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const LOCAL: u64 = 1 << 63;

const CACHE: u64 = 1 << 62;

pub fn is_local(ino: u64) -> bool {
	ino & LOCAL != 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
	pub(crate) mtime: (i64, i64),
	pub(crate) ctime: (i64, i64),
	pub(crate) size: u64,
	pub(crate) generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Area {
	Git,
	Cache,
}

impl Area {
	fn dir(self) -> &'static str {
		match self {
			Area::Git => "git",
			Area::Cache => "caches",
		}
	}
}

const GONE: &str = "gone";

pub const UNUSABLE: &str = "FOLDER_CACHE_DIR_UNUSABLE";

pub const CACHE_DIR_MAX: usize = 80;

const WHOLE: &str = "w";

const REACHED: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Up {
	Mount(String),
	Local(u64),
}

pub fn git_file(path: &str) -> bool {
	matches!(git::place(path), git::Place::Git { rest, .. } if git::session_local(rest))
}

pub fn seed_of(path: &str) -> Option<String> {
	let git::Place::Git { area, rest } = git::place(path) else { return None };
	if rest.is_empty() || git::session_local(rest) && !rest.starts_with("worktrees/") {
		return Some(format!("{area}/repo.git"));
	}
	let worker = rest.strip_prefix("worktrees/")?.split('/').next().filter(|w| !w.is_empty())?;
	let below = &rest["worktrees/".len() + worker.len()..];
	(below.is_empty() || git::session_local(rest)).then(|| format!("{area}/repo.git/worktrees/{worker}"))
}

pub fn seeded_names(seed: &str) -> &'static [&'static str] {
	if seed.contains("/repo.git/worktrees/") {
		&["config.worktree"]
	} else {
		&["config", "hooks", "info"]
	}
}

pub const IGNORE_CACHE_MAX: usize = 4096;

pub struct IgnoreCache {
	entries: HashMap<String, (String, Option<Arc<Patterns>>, u64)>,
	order: VecDeque<(String, u64)>,
	next_seq: u64,
	max: usize,
}

impl Default for IgnoreCache {
	fn default() -> Self {
		Self::new(IGNORE_CACHE_MAX)
	}
}

impl IgnoreCache {
	pub fn new(max: usize) -> Self {
		Self { entries: HashMap::new(), order: VecDeque::new(), next_seq: 0, max: max.max(1) }
	}

	pub fn get_version(&mut self, key: &str, version: &str) -> Option<Option<Arc<Patterns>>> {
		let entry = self.entries.get_mut(key)?;
		if entry.0 != version {
			return None;
		}
		let seq = self.next_seq;
		self.next_seq = self.next_seq.wrapping_add(1);
		entry.2 = seq;
		let found = entry.1.clone();
		self.order.push_back((key.to_string(), seq));
		self.compact_order();
		Some(found)
	}

	pub fn insert(&mut self, key: String, value: (String, Option<Arc<Patterns>>)) {
		let seq = self.next_seq;
		self.next_seq = self.next_seq.wrapping_add(1);
		self.entries.insert(key.clone(), (value.0, value.1, seq));
		self.order.push_back((key, seq));
		while self.entries.len() > self.max {
			let Some((old_key, old_seq)) = self.order.pop_front() else { break };
			if self.entries.get(&old_key).is_some_and(|e| e.2 == old_seq) {
				self.entries.remove(&old_key);
			}
		}
		self.compact_order();
	}

	fn compact_order(&mut self) {
		if self.order.len() > self.max * 2 {
			let entries = &self.entries;
			self.order.retain(|(k, s)| entries.get(k).is_some_and(|e| e.2 == *s));
		}
	}

	#[cfg(test)]
	pub fn len(&self) -> usize {
		self.entries.len()
	}
}

#[derive(Default)]
struct CacheDirs {
	rooms: HashSet<String>,
	mirrors: HashSet<String>,
	synced_gen: u64,
}

fn note_cache_dir_in(dirs: &mut CacheDirs, dir: &str) {
	dirs.rooms.insert(dir.to_string());
	let mut cur = dir;
	while !cur.is_empty() {
		let (parent, _) = crate::proto::split(cur);
		if !dirs.mirrors.insert(parent.to_string()) {
			break;
		}
		cur = parent;
	}
}

fn note_mirror_ancestors(dirs: &mut CacheDirs, dir: &str) {
	let mut cur = dir;
	while !cur.is_empty() {
		let (parent, _) = crate::proto::split(cur);
		if !dirs.mirrors.insert(parent.to_string()) {
			break;
		}
		cur = parent;
	}
}

struct InodeEntry {
	names: Vec<(Up, String, Area)>,
	// WHY: AtomicU64 lets shared-read lookup paths increment kernel lookup refcounts atomically before releasing self.names.
	lookups: AtomicU64,
}

#[derive(Default)]
struct Names {
	by_ino: HashMap<u64, InodeEntry>,
	child_refs: HashMap<u64, usize>,
	deferred_forgets: HashSet<u64>,
	gen: u64,
}

fn add_child_ref(child_refs: &mut HashMap<u64, usize>, up: &Up) {
	if let Up::Local(parent) = up {
		*child_refs.entry(*parent).or_default() += 1;
	}
}

fn sub_child_ref(child_refs: &mut HashMap<u64, usize>, up: &Up) -> Option<u64> {
	let Up::Local(parent) = up else { return None };
	if let Some(count) = child_refs.get_mut(parent) {
		*count = count.saturating_sub(1);
		if *count == 0 {
			child_refs.remove(parent);
			return Some(*parent);
		}
	}
	None
}

impl Names {
	fn new() -> Self {
		Self::default()
	}

	fn get(&self, ino: &u64) -> Option<&Vec<(Up, String, Area)>> {
		self.by_ino.get(ino).map(|entry| &entry.names)
	}

	fn lookups_of(&self, ino: u64) -> u64 {
		self.by_ino.get(&ino).map_or(0, |entry| entry.lookups.load(Ordering::Relaxed))
	}

	fn add_lookups(&mut self, ino: u64, count: u64) {
		if count > 0 {
			if let Some(entry) = self.by_ino.get_mut(&ino) {
				*entry.lookups.get_mut() += count;
			}
		}
	}

	fn hold(&self, ino: u64) -> bool {
		if let Some(entry) = self.by_ino.get(&ino) {
			entry.lookups.fetch_add(1, Ordering::Relaxed);
			true
		} else {
			false
		}
	}

	fn bump_gen(&mut self) {
		self.gen = self.gen.wrapping_add(1);
	}

	#[cfg(test)]
	fn insert(&mut self, ino: u64, entries: Vec<(Up, String, Area)>) {
		self.deferred_forgets.remove(&ino);
		if let Some(old) = self.by_ino.insert(ino, InodeEntry { names: entries, lookups: AtomicU64::new(0) }) {
			for (up, _, _) in old.names {
				sub_child_ref(&mut self.child_refs, &up);
			}
		}
		if let Some(cur) = self.by_ino.get(&ino) {
			for (up, _, _) in &cur.names {
				add_child_ref(&mut self.child_refs, up);
			}
		}
	}

	fn already_known(&self, ino: u64, up: &Up, name: &str, area: Area, is_dir: bool, hold: bool) -> bool {
		if self.deferred_forgets.contains(&ino) {
			return false;
		}
		let Some(entry) = self.by_ino.get(&ino) else { return false };
		let matched = if is_dir {
			entry.names.len() == 1
				&& entry.names[0].0 == *up
				&& entry.names[0].1 == name
				&& entry.names[0].2 == area
		} else {
			entry.names.last().is_some_and(|(u, n, a)| u == up && n == name && *a == area)
		};
		if matched && hold {
			entry.lookups.fetch_add(1, Ordering::Relaxed);
		}
		matched
	}

	fn known(&mut self, ino: u64, up: Up, name: &str, area: Area, is_dir: bool, hold: bool) {
		self.deferred_forgets.remove(&ino);
		let entry = self
			.by_ino
			.entry(ino)
			.or_insert_with(|| InodeEntry { names: Vec::new(), lookups: AtomicU64::new(0) });
		if hold {
			*entry.lookups.get_mut() += 1;
		}
		let all = &mut entry.names;
		if is_dir {
			// WHY: Directories have a single parent on POSIX; retaining stale prior parents across cross-mount renames can create a cycle in chain().
			for (old_up, _, _) in all.drain(..) {
				sub_child_ref(&mut self.child_refs, &old_up);
			}
		} else {
			all.retain(|(u, n, _)| {
				if *u == up && n == name {
					sub_child_ref(&mut self.child_refs, u);
					false
				} else {
					true
				}
			});
		}
		add_child_ref(&mut self.child_refs, &up);
		all.push((up, name.to_string(), area));
	}

	fn forget(&mut self, ino: u64, up: &Up, name: &str) {
		if let Some(entry) = self.by_ino.get_mut(&ino) {
			entry.names.retain(|(u, n, _)| {
				if u == up && n == name {
					sub_child_ref(&mut self.child_refs, u);
					false
				} else {
					true
				}
			});
			if entry.names.is_empty() {
				self.by_ino.remove(&ino);
				self.deferred_forgets.remove(&ino);
			}
		}
	}

	fn forget_all(&mut self, gone: impl Fn(&Up, &str, Area) -> bool) {
		let mut any_empty = false;
		for entry in self.by_ino.values_mut() {
			entry.names.retain(|(up, name, area)| {
				if gone(up, name, *area) {
					sub_child_ref(&mut self.child_refs, up);
					false
				} else {
					true
				}
			});
			if entry.names.is_empty() {
				any_empty = true;
			}
		}
		if !any_empty {
			return;
		}
		loop {
			self.by_ino.retain(|ino, entry| {
				if entry.names.is_empty() {
					self.deferred_forgets.remove(ino);
					false
				} else {
					true
				}
			});
			let named: HashSet<u64> = self.by_ino.keys().copied().collect();
			let mut changed = false;
			for entry in self.by_ino.values_mut() {
				let len = entry.names.len();
				entry.names.retain(|(up, _, _)| {
					if matches!(up, Up::Local(ino) if !named.contains(ino)) {
						sub_child_ref(&mut self.child_refs, up);
						false
					} else {
						true
					}
				});
				if entry.names.len() != len {
					changed = true;
				}
			}
			if !changed {
				return;
			}
		}
	}

	fn rewrite_mount_prefix(&mut self, from: &str, to: &str) {
		for entry in self.by_ino.values_mut() {
			for (up, _, area) in entry.names.iter_mut() {
				if let (Up::Mount(p), Area::Cache) = (&*up, *area) {
					if under(p, from) {
						*up = Up::Mount(format!("{to}{}", &p[from.len()..]));
					}
				}
			}
		}
	}

	fn reparent_local(&mut self, old_parent: u64, new_mount: &str, joined: Option<&HashSet<String>>) {
		for entry in self.by_ino.values_mut() {
			for (up, n, area) in entry.names.iter_mut() {
				if *up == Up::Local(old_parent)
					&& *area == Area::Cache
					&& joined.is_none_or(|j| j.contains(n.as_str()))
				{
					sub_child_ref(&mut self.child_refs, up);
					*up = Up::Mount(new_mount.to_string());
				}
			}
		}
	}

	fn prune_inode(&mut self, ino: u64, count: u64, is_busy: impl Fn(u64) -> bool) -> Vec<u64> {
		let mut removed = Vec::new();
		let remaining = match self.by_ino.get_mut(&ino) {
			Some(entry) => {
				let lookups = entry.lookups.get_mut();
				*lookups = lookups.saturating_sub(count);
				*lookups
			}
			None => {
				self.deferred_forgets.remove(&ino);
				return removed;
			}
		};
		if remaining > 0 || is_busy(ino) {
			return removed;
		}
		if self.child_refs.get(&ino).copied().unwrap_or(0) > 0 {
			self.deferred_forgets.insert(ino);
			return removed;
		}
		let mut stack = vec![ino];
		while let Some(cur) = stack.pop() {
			if self.child_refs.get(&cur).copied().unwrap_or(0) > 0
				|| is_busy(cur)
				|| self.by_ino.get_mut(&cur).is_some_and(|e| *e.lookups.get_mut() > 0)
			{
				continue;
			}
			self.deferred_forgets.remove(&cur);
			if let Some(entry) = self.by_ino.remove(&cur) {
				removed.push(cur);
				for (up, _, _) in entry.names {
					if let Some(parent_zero) = sub_child_ref(&mut self.child_refs, &up) {
						if self.deferred_forgets.contains(&parent_zero) {
							stack.push(parent_zero);
						}
					}
				}
			}
		}
		if !removed.is_empty() {
			self.bump_gen();
		}
		removed
	}
}

struct Handle {
	file: Arc<File>,
	ino: u64,
	writes: bool,
	top: Option<u64>,
}

pub const IDLE_HOLD: Duration = Duration::from_secs(60);

struct HeldTop {
	record: File,
	count: usize,
	idle: Option<Instant>,
	used: std::time::SystemTime,
}

impl HeldTop {
	fn used_now(&mut self) {
		let now = std::time::SystemTime::now();
		if now.duration_since(self.used).is_ok_and(|d| d >= records::TOUCH_AFTER) && records::touch(&self.record).is_ok() {
			self.used = now;
		}
	}
}

struct Holding<'a> {
	local: &'a Local,
	key: Option<u64>,
}

impl Holding<'_> {
	fn keep(mut self) -> Option<u64> {
		self.key.take()
	}
}

impl Drop for Holding<'_> {
	fn drop(&mut self) {
		if let Some(key) = self.key {
			self.local.let_go_top(key);
		}
	}
}

fn stale(waited: bool) -> impl Fn(i32) -> i32 {
	move |e| if waited && e == libc::ENOENT { libc::ESTALE } else { e }
}

fn changes_bytes(flags: i32) -> bool {
	flags & libc::O_ACCMODE != libc::O_RDONLY || flags & libc::O_TRUNC != 0
}

enum Change {
	Failed(i32),
	Sealed(File),
}

impl From<i32> for Change {
	fn from(e: i32) -> Self {
		Change::Failed(e)
	}
}

fn writer(file: File) -> Result<File, Change> {
	match crate::viewfile::flock(&file, libc::LOCK_SH | libc::LOCK_NB) {
		Ok(()) => Ok(file),
		Err(e) if e.kind() == io::ErrorKind::WouldBlock => Err(Change::Sealed(file)),
		Err(e) => Err(Change::Failed(errno(e))),
	}
}

fn writer_at(file: File, disk: &Disk) -> Result<File, Change> {
	#[cfg(test)]
	tests::parked("open", &disk.at);
	let file = writer(file)?;
	let ino = file.metadata().map_err(errno)?.ino();
	match fs::symlink_metadata(disk.path()) {
		Ok(meta) if meta.ino() == ino => Ok(file),
		Err(e) if e.kind() != io::ErrorKind::NotFound => Err(Change::Failed(errno(e))),
		_ => Err(Change::Failed(libc::ESTALE)),
	}
}

fn named_file(disk: &Disk) -> Result<Option<File>, Change> {
	let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
	let file = match OpenOptions::new().read(true).custom_flags(flags).open(disk.path()) {
		Ok(file) => file,
		Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ELOOP | libc::EACCES | libc::ENXIO)) => return Ok(None),
		Err(e) => return Err(Change::Failed(errno(e))),
	};
	if !file.metadata().map_err(errno)?.is_file() {
		return Ok(None);
	}
	writer_at(file, disk).map(Some)
}

struct Disk {
	dir: File,
	name: OsString,
	at: PathBuf,
}

impl Disk {
	fn path(&self) -> PathBuf {
		fd_path(&self.dir).join(&self.name)
	}
}

fn fd_path(file: &File) -> PathBuf {
	PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn target_of(place: &File) -> Result<Vec<u8>, i32> {
	let mut target = vec![0u8; libc::PATH_MAX as usize];
	// SAFETY: a descriptor, an empty NUL-ended path (the link the descriptor is), and a buffer of its length.
	let read = unsafe { libc::readlinkat(place.as_raw_fd(), c"".as_ptr(), target.as_mut_ptr().cast(), target.len()) };
	if read < 0 {
		return Err(errno(io::Error::last_os_error()));
	}
	target.truncate(read as usize);
	Ok(target)
}

fn open_dir(dir: &File, name: &OsStr) -> Result<File, i32> {
	let name = CString::new(name.as_bytes()).map_err(|_| libc::EINVAL)?;
	let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
	// SAFETY: a descriptor and a NUL-ended name.
	let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
	if fd < 0 {
		return Err(errno(io::Error::last_os_error()));
	}
	// SAFETY: the descriptor openat just gave, owned by nothing else.
	Ok(unsafe { File::from_raw_fd(fd) })
}

fn make_dir(dir: &File, name: &OsStr) -> Result<(), i32> {
	let name = CString::new(name.as_bytes()).map_err(|_| libc::EINVAL)?;
	// SAFETY: a descriptor and a NUL-ended name.
	if unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o755) } < 0 {
		let e = errno(io::Error::last_os_error());
		if e != libc::EEXIST {
			return Err(e);
		}
	}
	Ok(())
}

struct NamesFlock {
	file: File,
	// WHY: Linux flock(2) attaches to the open file description; refcount concurrent in-process readers so one unlock cannot drop another reader's LOCK_SH.
	shared_readers: Mutex<usize>,
}

impl NamesFlock {
	fn new(file: File) -> Self {
		Self { file, shared_readers: Mutex::new(0) }
	}

	fn acquire_exclusive(&self) -> bool {
		match crate::viewfile::flock(&self.file, libc::LOCK_EX) {
			Ok(()) => true,
			Err(e) => {
				eprintln!("qorpera-folder: the names are held without their lock ({e})");
				false
			}
		}
	}

	fn release_exclusive(&self) {
		let _ = crate::viewfile::flock(&self.file, libc::LOCK_UN);
	}

	fn acquire_shared(&self) -> bool {
		let mut count = self.shared_readers.lock().unwrap();
		if *count == 0 {
			if let Err(e) = crate::viewfile::flock(&self.file, libc::LOCK_SH) {
				eprintln!("qorpera-folder: the names are held without their lock ({e})");
				return false;
			}
		}
		*count += 1;
		true
	}

	fn release_shared(&self) {
		let mut count = self.shared_readers.lock().unwrap();
		*count = count.saturating_sub(1);
		if *count == 0 {
			let _ = crate::viewfile::flock(&self.file, libc::LOCK_UN);
		}
	}
}

struct Held<'a> {
	names: RwLockWriteGuard<'a, Names>,
	lock: Option<&'a NamesFlock>,
	_turn: Turn<'a>,
}

struct HeldRead<'a> {
	names: RwLockReadGuard<'a, Names>,
	lock: Option<&'a NamesFlock>,
}

#[derive(Default)]
struct Turns {
	state: Mutex<TurnsState>,
}

#[derive(Default)]
struct TurnsState {
	held: bool,
	waiters: VecDeque<Arc<Condvar>>,
}

impl Turns {
	fn take(&self) -> Turn<'_> {
		let mut state = self.state.lock().unwrap();
		if !state.held && state.waiters.is_empty() {
			state.held = true;
			return Turn(self);
		}
		let my_cv = Arc::new(Condvar::new());
		state.waiters.push_back(my_cv.clone());
		while state.held || !state.waiters.front().is_some_and(|front| Arc::ptr_eq(front, &my_cv)) {
			state = my_cv.wait(state).unwrap();
		}
		state.waiters.pop_front();
		state.held = true;
		Turn(self)
	}
}

struct Turn<'a>(&'a Turns);

impl Drop for Turn<'_> {
	fn drop(&mut self) {
		let mut state = self.0.state.lock().unwrap();
		state.held = false;
		if let Some(next) = state.waiters.front() {
			next.notify_one();
		}
	}
}

impl Deref for Held<'_> {
	type Target = Names;
	fn deref(&self) -> &Names {
		&self.names
	}
}

impl DerefMut for Held<'_> {
	fn deref_mut(&mut self) -> &mut Names {
		&mut self.names
	}
}

impl Drop for Held<'_> {
	fn drop(&mut self) {
		if let Some(lock) = self.lock {
			lock.release_exclusive();
		}
	}
}

impl Deref for HeldRead<'_> {
	type Target = Names;
	fn deref(&self) -> &Names {
		&self.names
	}
}

impl Drop for HeldRead<'_> {
	fn drop(&mut self) {
		if let Some(lock) = self.lock {
			lock.release_shared();
		}
	}
}

fn set_mode(place: &File, mode: u32) -> Result<(), i32> {
	if place.metadata().map_err(errno)?.is_symlink() {
		return Err(libc::EOPNOTSUPP);
	}
	let at = format!("/proc/self/fd/{}", place.as_raw_fd());
	fs::set_permissions(at, fs::Permissions::from_mode(mode & 0o7777)).map_err(errno)
}

fn set_times(place: &File, times: (Option<std::time::SystemTime>, Option<std::time::SystemTime>)) -> Result<(), i32> {
	if times == (None, None) {
		return Ok(());
	}
	let spec = |t: Option<std::time::SystemTime>| {
		let (tv_sec, tv_nsec) = match t.map(|t| t.duration_since(UNIX_EPOCH)) {
			None => (0, libc::UTIME_OMIT),
			Some(Ok(d)) => (d.as_secs() as i64, d.subsec_nanos() as i64),
			Some(Err(e)) => match (e.duration().as_secs() as i64, e.duration().subsec_nanos() as i64) {
				(s, 0) => (-s, 0),
				(s, ns) => (-s - 1, 1_000_000_000 - ns),
			},
		};
		libc::timespec { tv_sec, tv_nsec }
	};
	let specs = [spec(times.0), spec(times.1)];
	// SAFETY: a descriptor, an empty NUL-ended path, and two timespecs.
	if unsafe { libc::utimensat(place.as_raw_fd(), c"".as_ptr(), specs.as_ptr(), libc::AT_EMPTY_PATH) } < 0 {
		return Err(errno(io::Error::last_os_error()));
	}
	Ok(())
}

fn known(names: &mut Names, ino: u64, up: Up, name: &str, area: Area, is_dir: bool) {
	names.known(ino, up, name, area, is_dir, false);
}

fn forget(names: &mut Names, ino: u64, up: &Up, name: &str) {
	names.forget(ino, up, name);
}

fn latest(names: &Names, ino: u64) -> Option<(Up, String, Area)> {
	names.get(&ino).and_then(|all| all.last()).cloned()
}

fn forget_all(names: &mut Names, gone: impl Fn(&Up, &str, Area) -> bool) {
	names.forget_all(gone);
}

fn chain(names: &Names, ino: u64) -> Option<(String, Vec<String>, Area)> {
	let (mut up, name, area) = latest(names, ino)?;
	let mut parts = vec![name];
	let mut seen = HashSet::new();
	seen.insert(ino);
	loop {
		match up {
			Up::Mount(path) => {
				parts.reverse();
				return Some((path, parts, area));
			}
			Up::Local(parent_ino) => {
				// WHY: Guard against cycles or runaway parent chains while holding the shared names flock so stale cross-mount state yields ESTALE.
				if !seen.insert(parent_ino) || parts.len() >= 256 {
					return None;
				}
				let (next, name, _) = latest(names, parent_ino)?;
				parts.push(name);
				up = next;
			}
		}
	}
}

fn path_in(names: &Names, ino: u64) -> Option<(String, Area)> {
	let (dir, parts, area) = chain(names, ino)?;
	Some((parts.iter().fold(dir, |path, name| crate::proto::join(&path, name)), area))
}

fn under(path: &str, dir: &str) -> bool {
	path == dir || dir.is_empty() || path.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

fn room_in(dir: &str, area: Area) -> PathBuf {
	match area {
		Area::Git => PathBuf::from(dir),
		Area::Cache => mirror_in(dir).join("t"),
	}
}

fn mirror_in(dir: &str) -> PathBuf {
	let mut disk = PathBuf::new();
	for name in dir.split('/').filter(|n| !n.is_empty()) {
		disk.push("d");
		disk.push(name);
	}
	disk
}

fn trash(gone: &Path, disk: &Path) -> io::Result<()> {
	let to = aside(gone);
	fs::rename(disk, &to)?;
	take_off(to, None);
	Ok(())
}

fn aside(gone: &Path) -> PathBuf {
	static NEXT: AtomicU64 = AtomicU64::new(0);
	let started = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
	gone.join(format!("{started}-{}", NEXT.fetch_add(1, Ordering::SeqCst)))
}

fn remove_from_disk(disk: &Path) {
	let removed = match fs::symlink_metadata(disk) {
		Ok(m) if m.is_dir() => fs::remove_dir_all(disk),
		Ok(_) => fs::remove_file(disk),
		Err(e) => Err(e),
	};
	match removed {
		Err(e) if e.kind() != io::ErrorKind::NotFound => {
			eprintln!("qorpera-folder: {} could not be taken off the disk ({e})", disk.display())
		}
		_ => {}
	}
}

fn take_off(disk: PathBuf, held: Option<File>) {
	// WHY: Route async removals through one dedicated worker thread instead of spawning unbounded OS threads under delete bursts.
	static QUEUE: OnceLock<Option<mpsc::Sender<(PathBuf, Option<File>)>>> = OnceLock::new();
	let tx = QUEUE.get_or_init(|| {
		let (tx, rx) = mpsc::channel::<(PathBuf, Option<File>)>();
		std::thread::Builder::new()
			.name("qorpera-trash".into())
			.spawn(move || {
				for (disk, held) in rx {
					remove_from_disk(&disk);
					drop(held);
				}
			})
			.ok()
			.map(|_| tx)
	});
	match tx {
		Some(tx) => {
			if let Err(mpsc::SendError((disk, held))) = tx.send((disk, held)) {
				remove_from_disk(&disk);
				drop(held);
			}
		}
		None => {
			remove_from_disk(&disk);
			drop(held);
		}
	}
}

struct Gone {
	dir: PathBuf,
	_held: File,
}

impl Gone {
	fn open(gone: &Path) -> io::Result<Gone> {
		fs::DirBuilder::new().recursive(true).mode(0o700).create(gone)?;
		for left in fs::read_dir(gone)? {
			let path = left?.path();
			match hold(&path) {
				Ok(lock) => take_off(path, Some(lock)),
				Err(e) if matches!(e.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => take_off(path, None),
				Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::NotFound) => {}
				Err(e) => eprintln!("qorpera-folder: {} is left where it is ({e})", path.display()),
			}
		}
		static NEXT: AtomicU64 = AtomicU64::new(0);
		for _ in 0..100 {
			let started = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
			let dir = gone.join(format!("p-{started}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
			fs::DirBuilder::new().mode(0o700).create(&dir)?;
			let lock = match hold(&dir) {
				Ok(lock) => lock,
				Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::NotFound) => continue,
				Err(e) => return Err(e),
			};
			let (now, made) = (fs::symlink_metadata(&dir), lock.metadata()?);
			if now.is_ok_and(|m| m.dev() == made.dev() && m.ino() == made.ino()) {
				return Ok(Gone { dir, _held: lock });
			}
		}
		Err(io::Error::other(format!("no folder of its own in {}", gone.display())))
	}
}

fn hold(path: &Path) -> io::Result<File> {
	let file = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(path)?;
	crate::viewfile::flock(&file, libc::LOCK_EX | libc::LOCK_NB)?;
	Ok(file)
}

pub struct Local {
	root: PathBuf,
	caches: PathBuf,
	gone: Gone,
	caches_gone: Option<Gone>,
	names: RwLock<Names>,
	turns: Turns,
	names_lock: Option<NamesFlock>,
	seeded: Mutex<HashSet<String>>,
	pub seeding: Mutex<()>,
	handles: Mutex<HashMap<u64, Handle>>,
	released: Condvar,
	next_fh: AtomicU64,
	held: Mutex<HashMap<u64, HeldTop>>,
	sealed: Mutex<HashMap<u64, File>>,
	lifted: Condvar,
	pub cache: Mutex<CacheList>,
	pub moving: Mutex<HashMap<String, Writer>>,
	pub folders: Mutex<u64>,
	pub ignores: Mutex<IgnoreCache>,
	pub git_gen: AtomicU64,
	pub cache_gen: AtomicU64,
	cache_dirs: RwLock<CacheDirs>,
	cache_dirs_gen: AtomicU64,
	cache_dirs_tracked: AtomicBool,
	owner: (u32, u32),
	areas: (File, File),
	devs: (u64, u64),
	at: (PathBuf, PathBuf),
	reached: Mutex<HashMap<u64, File>>,
	view: String,
	_view_held: Option<File>,
	renames: Option<File>,
	moves: Mutex<HashMap<String, File>>,
	#[cfg(test)]
	paused: Mutex<HashMap<&'static str, Box<dyn FnOnce() + Send>>>,
}

pub struct Renaming<'a> {
	_shared: Option<Unlock<'a>>,
	folders: MutexGuard<'a, u64>,
}

impl Renaming<'_> {
	pub fn renamed(&mut self) {
		*self.folders += 1;
	}
}

struct Unlock<'a>(&'a File);

impl Drop for Unlock<'_> {
	fn drop(&mut self) {
		let _ = crate::viewfile::flock(self.0, libc::LOCK_UN);
	}
}

fn renames_file(caches: &Path) -> io::Result<File> {
	let mut options = OpenOptions::new();
	options.read(true).write(true).create(true).mode(0o600).custom_flags(libc::O_NOFOLLOW);
	options.open(caches.join("renames"))
}

fn moves_file(caches: &Path, worktree: &str) -> io::Result<File> {
	let dir = caches.join("moves");
	fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
	let mut options = OpenOptions::new();
	options.read(true).write(true).create(true).mode(0o600).custom_flags(libc::O_NOFOLLOW);
	options.open(dir.join(records::view_hash(worktree)))
}

pub struct Recorded {
	pub dir: String,
	pub name: String,
	pub top: bool,
	pub record: Option<Record>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Removal {
	Nothing,
	Record,
	Cache(PathBuf),
}

impl Local {
	pub fn open(root: &Path, caches: Option<&Path>, view: &str, owner: (u32, u32), marker: Option<PathBuf>) -> io::Result<Local> {
		fs::DirBuilder::new().recursive(true).mode(0o700).create(root)?;
		let caches = match caches {
			Some(dir) => {
				let unusable = |why: &str| io::Error::other(format!("{UNUSABLE}: {}: {why}", dir.display()));
				let meta = fs::symlink_metadata(dir).map_err(|e| unusable(&e.to_string()))?;
				if !dir.is_absolute() || dir.as_os_str().len() > CACHE_DIR_MAX {
					return Err(unusable(&format!("must be an absolute path of at most {CACHE_DIR_MAX} bytes")));
				}
				if !meta.is_dir() || !crate::viewfile::private(&meta) {
					return Err(unusable("must be a folder (not a link) only this account can use"));
				}
				let (a, b) = (fs::canonicalize(root)?, fs::canonicalize(dir)?);
				if a != b && (a.starts_with(&b) || b.starts_with(&a)) {
					return Err(unusable("must not be inside the local folder, nor hold it"));
				}
				(a != b).then_some(b)
			}
			None => None,
		};
		let mark = root.join("view");
		if fs::read_to_string(&mark).ok().as_deref() != Some(view) {
			for gone in [root.join("git"), root.join("seeded")] {
				match fs::symlink_metadata(&gone) {
					Ok(m) if m.is_dir() => fs::remove_dir_all(&gone)?,
					Ok(_) => fs::remove_file(&gone)?,
					Err(e) if e.kind() == io::ErrorKind::NotFound => {}
					Err(e) => return Err(e),
				}
			}
			let mut file = OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&mark)?;
			file.write_all(view.as_bytes())?;
		}
		let gone = Gone::open(&root.join(GONE))?;
		let mut old = vec![root.join("cache")];
		old.extend(caches.as_ref().map(|_| root.join(Area::Cache.dir())));
		for old in old {
			match trash(&gone.dir, &old) {
				Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
				_ => {}
			}
		}
		let caches_gone = caches.as_ref().map(|dir| Gone::open(&dir.join(GONE))).transpose()?;
		let shared = caches_gone.is_some();
		let names_lock = match &caches {
			Some(dir) => {
				let flags = libc::O_NOFOLLOW;
				let file = OpenOptions::new().read(true).write(true).create(true).mode(0o600).custom_flags(flags).open(dir.join("names"))?;
				Some(NamesFlock::new(file))
			}
			None => None,
		};
		let hash = records::view_hash(view);
		let view_held = caches.as_ref().map(|dir| records::hold_view(dir, &hash)).transpose()?;
		let renames = caches.as_deref().map(renames_file).transpose()?;
		let caches = caches.unwrap_or_else(|| root.to_path_buf());
		let (git, cache) = (root.join(Area::Git.dir()), caches.join(Area::Cache.dir()));
		let mut areas = Vec::new();
		for dir in [&git, &cache] {
			fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
			let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW;
			areas.push(OpenOptions::new().read(true).custom_flags(flags).open(dir)?);
		}
		let (cache, git) = (areas.pop().expect("two"), areas.pop().expect("two"));
		let devs = (git.metadata()?.dev(), cache.metadata()?.dev());
		let at = (fs::read_link(fd_path(&git))?, fs::read_link(fd_path(&cache))?);
		let seeded = match fs::read_to_string(root.join("seeded")) {
			Ok(text) => text.lines().map(str::to_string).collect(),
			Err(e) if e.kind() == io::ErrorKind::NotFound => HashSet::new(),
			Err(e) => return Err(e),
		};
		let local = Local {
			root: root.to_path_buf(),
			caches,
			gone,
			caches_gone,
			names: RwLock::new(Names::new()),
			turns: Turns::default(),
			names_lock,
			seeded: Mutex::new(seeded),
			seeding: Mutex::new(()),
			handles: Mutex::new(HashMap::new()),
			released: Condvar::new(),
			next_fh: AtomicU64::new(1),
			held: Mutex::new(HashMap::new()),
			sealed: Mutex::new(HashMap::new()),
			lifted: Condvar::new(),
			cache: Mutex::new(CacheList::open(&root.join("cache-left.jsonl"), marker)?),
			moving: Mutex::new(HashMap::new()),
			folders: Mutex::new(0),
			ignores: Mutex::new(IgnoreCache::default()),
			git_gen: AtomicU64::new(0),
			cache_gen: AtomicU64::new(0),
			cache_dirs: RwLock::new(CacheDirs::default()),
			cache_dirs_gen: AtomicU64::new(0),
			cache_dirs_tracked: AtomicBool::new(!shared),
			owner,
			areas: (git, cache),
			devs,
			at,
			reached: Mutex::new(HashMap::new()),
			view: hash,
			_view_held: view_held,
			renames,
			moves: Mutex::new(HashMap::new()),
			#[cfg(test)]
			paused: Mutex::new(HashMap::new()),
		};
		*local.cache_dirs.write().unwrap() = local.scan_cache_dirs(0);
		local.hold_moves();
		Ok(local)
	}

	fn names(&self) -> Held<'_> {
		let turn = self.turns.take();
		let mut names = self.names.write().unwrap();
		names.bump_gen();
		let lock = self.names_lock.as_ref().filter(|lock| lock.acquire_exclusive());
		Held { names, lock, _turn: turn }
	}

	fn names_shared(&self) -> HeldRead<'_> {
		let names = self.names.read().unwrap();
		let lock = self.names_lock.as_ref().filter(|lock| lock.acquire_shared());
		HeldRead { names, lock }
	}

	pub fn hold_inode(&self, ino: u64) -> bool {
		self.names.read().unwrap().hold(ino)
	}

	pub fn forget_inode(&self, ino: u64, count: u64) {
		self.forget_inodes_counts(&[(ino, count)]);
	}

	pub fn forget_inodes(&self, inodes: &[u64]) {
		if inodes.is_empty() {
			return;
		}
		let counts: Vec<(u64, u64)> = inodes.iter().map(|&ino| (ino, 1)).collect();
		self.forget_inodes_counts(&counts);
	}

	fn forget_inodes_counts(&self, inodes: &[(u64, u64)]) {
		let removed = {
			let mut names = self.names.write().unwrap();
			let mut all_removed = Vec::new();
			for &(ino, count) in inodes {
				all_removed.extend(names.prune_inode(ino, count, |id| {
					self.sealed.lock().unwrap().contains_key(&id)
						|| self.handles.lock().unwrap().values().any(|h| h.ino == id)
				}));
			}
			all_removed
		};
		if !removed.is_empty() {
			let mut reached = self.reached.lock().unwrap();
			for id in removed {
				reached.remove(&id);
			}
		}
	}

	fn scan_cache_dirs(&self, synced_gen: u64) -> CacheDirs {
		let mut dirs = CacheDirs { rooms: HashSet::new(), mirrors: HashSet::new(), synced_gen };
		let mut todo = vec![String::new()];
		while let Some(dir) = todo.pop() {
			let mirror = mirror_in(&dir);
			if self.folder(Area::Cache, &mirror.join("t"), false).is_ok() {
				dirs.rooms.insert(dir.clone());
			}
			let children = self.listed(Area::Cache, &mirror.join("d"));
			if !children.is_empty() {
				dirs.mirrors.insert(dir.clone());
				for (name, _) in children {
					if let Ok(name) = name.into_string() {
						todo.push(crate::proto::join(&dir, &name));
					}
				}
			}
		}
		dirs
	}

	fn resync_cache_dirs(&self, target_gen: u64) {
		let scanned = self.scan_cache_dirs(target_gen);
		let mut dirs = self.cache_dirs.write().unwrap();
		if dirs.synced_gen != target_gen {
			*dirs = scanned;
		}
	}

	pub fn enable_cache_dir_tracking(&self) {
		let gen = self.cache_dirs_gen.load(Ordering::Acquire);
		*self.cache_dirs.write().unwrap() = self.scan_cache_dirs(gen);
		self.cache_dirs_tracked.store(true, Ordering::Release);
	}

	pub fn disable_cache_dir_tracking(&self) {
		self.cache_dirs_tracked.store(false, Ordering::Release);
	}

	pub fn invalidate_cache_dirs(&self) {
		self.cache_dirs_gen.fetch_add(1, Ordering::Release);
	}

	pub fn note_cache_dir(&self, dir: &str) {
		if self.cache_dirs.read().unwrap().rooms.contains(dir) {
			return;
		}
		note_cache_dir_in(&mut self.cache_dirs.write().unwrap(), dir);
	}

	pub fn may_have_cache_room(&self, dir: &str) -> bool {
		if self.shared() {
			if !self.cache_dirs_tracked.load(Ordering::Acquire) {
				return true;
			}
			let gen = self.cache_dirs_gen.load(Ordering::Acquire);
			{
				let dirs = self.cache_dirs.read().unwrap();
				if dirs.synced_gen == gen {
					return dirs.rooms.contains(dir);
				}
			}
			self.resync_cache_dirs(gen);
		}
		self.cache_dirs.read().unwrap().rooms.contains(dir)
	}

	pub fn may_have_cache_mirror(&self, dir: &str) -> bool {
		if self.shared() {
			if !self.cache_dirs_tracked.load(Ordering::Acquire) {
				return true;
			}
			let gen = self.cache_dirs_gen.load(Ordering::Acquire);
			{
				let dirs = self.cache_dirs.read().unwrap();
				if dirs.synced_gen == gen {
					return dirs.mirrors.contains(dir);
				}
			}
			self.resync_cache_dirs(gen);
		}
		self.cache_dirs.read().unwrap().mirrors.contains(dir)
	}

	fn area_path(&self, area: Area) -> PathBuf {
		match area {
			Area::Git => self.root.join(Area::Git.dir()),
			Area::Cache => self.caches.join(Area::Cache.dir()),
		}
	}

	fn folder(&self, area: Area, rel: &Path, make: bool) -> Result<File, i32> {
		let (dir, dev) = match area {
			Area::Git => (&self.areas.0, self.devs.0),
			Area::Cache => (&self.areas.1, self.devs.1),
		};
		let mut found = dir.try_clone().map_err(errno)?;
		for part in rel.components() {
			let Component::Normal(name) = part else { return Err(libc::EINVAL) };
			found = match open_dir(&found, name) {
				Err(libc::ENOENT) if make => make_dir(&found, name).and_then(|()| open_dir(&found, name))?,
				opened => opened?,
			};
		}
		if found.metadata().map_err(errno)?.dev() != dev {
			return Err(libc::EXDEV);
		}
		Ok(found)
	}

	fn beneath(&self, area: Area, disk: &Path) -> Result<Disk, i32> {
		let rel = disk.strip_prefix(self.area_path(area)).map_err(|_| libc::EINVAL)?;
		let name = rel.file_name().ok_or(libc::EINVAL)?;
		let dir = self.folder(area, rel.parent().unwrap_or(Path::new("")), false)?;
		Ok(Disk { dir, name: name.to_os_string(), at: disk.to_path_buf() })
	}

	fn reach(&self, area: Area, rel: &Path, ino: u64) -> Result<File, i32> {
		let at = match area {
			Area::Git => self.at.0.join(rel),
			Area::Cache => self.at.1.join(rel),
		};
		{
			let reached = self.reached.lock().unwrap();
			if let Some(dir) = reached.get(&ino) {
				if fs::read_link(fd_path(dir)).is_ok_and(|now| now == at) {
					return dir.try_clone().map_err(errno);
				}
			}
		}
		let stale = |e: i32| if matches!(e, libc::ENOENT | libc::ENOTDIR | libc::ELOOP) { libc::ESTALE } else { e };
		let dir = self.folder(area, rel, false).map_err(stale)?;
		if self.id(area, &dir.metadata().map_err(errno)?) != Ok(ino) {
			return Err(libc::ESTALE);
		}
		let cloned = dir.try_clone().map_err(errno)?;
		let mut reached = self.reached.lock().unwrap();
		if reached.len() >= REACHED {
			reached.clear();
		}
		reached.insert(ino, cloned);
		Ok(dir)
	}

	fn id(&self, area: Area, meta: &fs::Metadata) -> Result<u64, i32> {
		let (dev, bit) = match area {
			Area::Git => (self.devs.0, 0),
			Area::Cache => (self.devs.1, CACHE),
		};
		if meta.dev() != dev {
			return Err(libc::EXDEV);
		}
		if meta.ino() & (LOCAL | CACHE) != 0 {
			return Err(libc::EOVERFLOW);
		}
		Ok(meta.ino() | LOCAL | bit)
	}

	fn gone(&self, area: Area) -> &Path {
		match (area, &self.caches_gone) {
			(Area::Cache, Some(gone)) => &gone.dir,
			_ => &self.gone.dir,
		}
	}

	pub fn disk(&self, area: Area, path: &str) -> PathBuf {
		let (dir, name) = crate::proto::split(path);
		self.room(dir, area).join(name)
	}

	pub fn room(&self, dir: &str, area: Area) -> PathBuf {
		self.area_path(area).join(room_in(dir, area))
	}

	fn mirror(&self, dir: &str) -> PathBuf {
		self.area_path(Area::Cache).join(mirror_in(dir))
	}

	fn listed(&self, area: Area, rel: &Path) -> Vec<(OsString, fs::Metadata)> {
		let Ok(dir) = self.folder(area, rel, false) else { return Vec::new() };
		let Ok(read) = fs::read_dir(fd_path(&dir)) else { return Vec::new() };
		read.flatten().filter_map(|e| Some((e.file_name(), e.metadata().ok()?))).collect()
	}

	fn stat_in(&self, area: Area, rel: &Path, name: &str) -> Result<fs::Metadata, i32> {
		let dir = self.folder(area, rel, false)?;
		fs::symlink_metadata(fd_path(&dir).join(name)).map_err(errno)
	}

	pub fn is_top(&self, dir: &str, name: &str) -> bool {
		self.stat_in(Area::Cache, &room_in(dir, Area::Cache), name).is_ok()
	}

	pub fn tops(&self, dir: &str) -> bool {
		!self.listed(Area::Cache, &room_in(dir, Area::Cache)).is_empty()
	}

	pub fn tops_in(&self, dir: &str) -> Vec<(String, fs::Metadata)> {
		let listed = self.listed(Area::Cache, &room_in(dir, Area::Cache)).into_iter();
		listed.filter_map(|(name, meta)| Some((name.into_string().ok()?, meta))).collect()
	}

	pub fn has_caches(&self, dir: &str) -> bool {
		!self.listed(Area::Cache, &mirror_in(dir)).is_empty()
	}

	pub fn mirrors(&self, dir: &str) -> Vec<String> {
		let listed = self.listed(Area::Cache, &mirror_in(dir).join("d")).into_iter();
		listed.filter_map(|(name, _)| name.into_string().ok()).collect()
	}

	pub fn whole(&self, dir: &str) -> bool {
		self.stat_in(Area::Cache, &mirror_in(dir), WHOLE).is_ok()
	}

	pub fn mark_whole(&self, dir: &str, whole: bool) -> io::Result<()> {
		let _names = self.names();
		self.mark(dir, whole).map_err(io::Error::from_raw_os_error)
	}

	fn mark(&self, dir: &str, whole: bool) -> Result<(), i32> {
		let folder = match self.folder(Area::Cache, &mirror_in(dir), whole) {
			Ok(folder) => folder,
			Err(libc::ENOENT) if !whole => return Ok(()),
			Err(e) => return Err(e),
		};
		let mark = fd_path(&folder).join(WHOLE);
		if whole {
			let options = OpenOptions::new().create(true).write(true).mode(0o644).custom_flags(libc::O_NOFOLLOW).open(mark);
			return options.map(drop).map_err(errno);
		}
		match fs::remove_file(mark) {
			Err(e) if e.kind() != io::ErrorKind::NotFound => Err(errno(e)),
			_ => Ok(()),
		}
	}

	pub fn moving_below(&self, path: &str, names: &[String]) -> bool {
		let mut todo = vec![mirror_in(path)];
		while let Some(rel) = todo.pop() {
			let named = |n: &String| self.stat_in(Area::Cache, &rel.join("t"), n).is_ok_and(|m| m.is_dir());
			if self.stat_in(Area::Cache, &rel, WHOLE).is_ok() || names.iter().any(named) {
				return true;
			}
			todo.extend(self.listed(Area::Cache, &rel.join("d")).into_iter().map(|(name, _)| rel.join("d").join(name)));
		}
		false
	}

	pub fn gone_top(&self, dir: &str, name: &str) {
		let mut names = self.names();
		let top = self.beneath(Area::Cache, &self.disk(Area::Cache, &crate::proto::join(dir, name)));
		match top.map_err(io::Error::from_raw_os_error).and_then(|top| trash(self.gone(Area::Cache), &top.path())) {
			Ok(()) => {}
			Err(e) if e.kind() == io::ErrorKind::NotFound => return,
			Err(e) => return eprintln!("qorpera-folder: the cache {name} in {dir:?} could not go ({e})"),
		}
		let up = Up::Mount(dir.to_string());
		forget_all(&mut names, |u, n, area| area == Area::Cache && *u == up && n == name);
	}

	pub fn shared(&self) -> bool {
		self.caches_gone.is_some()
	}

	pub fn programs(&self) -> Option<PathBuf> {
		self.shared().then(|| self.caches.join("programs"))
	}

	pub fn cache_folder(&self) -> Option<&Path> {
		self.shared().then_some(self.caches.as_path())
	}

	pub fn caches_disk(&self) -> PathBuf {
		self.caches.join(Area::Cache.dir())
	}

	pub fn view(&self) -> &str {
		&self.view
	}

	pub fn record(&self, dir: &str, name: &str) -> PathBuf {
		self.mirror(dir).join("r").join(name)
	}

	fn record_at(&self, dir: &str, name: &str, make: bool) -> io::Result<Disk> {
		let found = self.folder(Area::Cache, &mirror_in(dir).join("r"), make).map_err(io::Error::from_raw_os_error)?;
		Ok(Disk { dir: found, name: name.into(), at: self.record(dir, name) })
	}

	fn record_new(
		&self,
		up: &Up,
		name: &str,
		disk: &Disk,
		area: Area,
		kind: Option<Kind>,
	) -> Result<Option<File>, Change> {
		let (Up::Mount(dir), Area::Cache) = (up, area) else { return Ok(None) };
		match fs::symlink_metadata(disk.path()) {
			Err(e) if e.kind() == io::ErrorKind::NotFound => {}
			Err(e) => return Err(Change::Failed(errno(e))),
			Ok(_) => return Ok(None),
		}
		let Some(kind) = kind else {
			return if self.found_gone(up, name, area) { Err(Change::Failed(libc::ESTALE)) } else { Ok(None) };
		};
		let failed = |e: io::Error| -> Result<Option<File>, Change> {
			eprintln!("qorpera-folder: the record of the cache {name} in {dir:?} could not be written ({e})");
			Ok(None)
		};
		let record = match self.record_at(dir, name, true) {
			Ok(record) => record,
			Err(e) => return failed(e),
		};
		let file = match records::open(&record.path()) {
			Ok(file) => file,
			Err(e) => return failed(e),
		};
		match crate::viewfile::flock(&file, libc::LOCK_SH | libc::LOCK_NB) {
			Ok(()) => {}
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(Change::Sealed(file)),
			Err(e) => return failed(e),
		}
		if fs::symlink_metadata(record.path()).map(|m| m.ino()).ok() != Some(file.metadata().map_err(errno)?.ino()) {
			return Err(Change::Sealed(file));
		}
		if let Err(e) = records::write(&file, kind, &self.view) {
			return failed(e);
		}
		self.pause("record_new");
		Ok(Some(file))
	}

	fn found_gone(&self, up: &Up, name: &str, area: Area) -> bool {
		let (Up::Mount(dir), Area::Cache) = (up, area) else { return false };
		let left = self.record_at(dir, name, false).ok().and_then(|record| records::read_path(&record.path()));
		left.is_some_and(|record| record.view.is_some())
	}

	fn records_renamed(&self, from: (&Up, &str), to: (&Up, &str), kind: Option<Kind>, exchange: bool) {
		let record = |up: &Up, name: &str| match up {
			Up::Mount(dir) => Some(self.record_at(dir, name, true)),
			Up::Local(_) => None,
		};
		let (source, Some(target), Up::Mount(dir)) = (record(from.0, from.1), record(to.0, to.1), to.0) else { return };
		let done = source.transpose().and_then(|source_at| {
			let target_at = target?;
			let (source, target) = (source_at.as_ref().map(Disk::path), target_at.path());
			if exchange {
				return match &source {
					Some(source) => records::exchange(source, &target),
					None => records::open(&target).and_then(|file| records::touch(&file)),
				};
			}
			let kind = kind.unwrap_or_else(|| records::read_path(&target).map_or(Kind::Kept, |r| r.kind));
			let moved = match source.map(|source| fs::rename(source, &target)) {
				Some(Err(e)) if e.kind() != io::ErrorKind::NotFound => Err(e),
				_ => Ok(()),
			};
			moved.and_then(|()| records::open(&target)).and_then(|file| records::write(&file, kind, &self.view))
		});
		if let Err(e) = done {
			eprintln!("qorpera-folder: the record of the cache {} in {dir:?} could not follow its rename ({e})", to.1);
		}
	}

	pub fn renames_lock(&self) -> io::Result<Renaming<'_>> {
		let folders = self.folders.lock().unwrap();
		let shared = match &self.renames {
			Some(file) => {
				crate::viewfile::flock(file, libc::LOCK_SH)?;
				Some(Unlock(file))
			}
			None => None,
		};
		Ok(Renaming { _shared: shared, folders })
	}

	pub fn no_renames(&self) -> io::Result<Option<File>> {
		if !self.shared() {
			return Ok(None);
		}
		let file = renames_file(&self.caches)?;
		crate::viewfile::flock(&file, libc::LOCK_EX | libc::LOCK_NB)?;
		Ok(Some(file))
	}

	pub fn hold_moves(&self) {
		let Some(caches) = self.cache_folder() else { return };
		let mut held = self.moves.lock().unwrap();
		let moving: HashSet<String> = self.cache.lock().unwrap().moves(None).into_iter().map(|(w, _)| w).collect();
		self.pause("hold_moves");
		held.retain(|worktree, _| moving.contains(worktree));
		for worktree in moving {
			if held.contains_key(&worktree) {
				continue;
			}
			let file = moves_file(caches, &worktree);
			match file.and_then(|file| crate::viewfile::flock(&file, libc::LOCK_SH).map(|()| file)) {
				Ok(file) => {
					held.insert(worktree, file);
				}
				Err(e) => eprintln!("qorpera-folder: the moves' lock of {worktree} could not be held ({e})"),
			}
		}
	}

	#[cfg(test)]
	fn pause(&self, at: &'static str) {
		let paused = self.paused.lock().unwrap().remove(at);
		if let Some(paused) = paused {
			paused();
		}
	}

	#[cfg(not(test))]
	fn pause(&self, _at: &'static str) {}

	pub fn no_moves(&self, worktree: &str) -> io::Result<Option<File>> {
		let Some(caches) = self.cache_folder() else { return Ok(None) };
		let file = moves_file(caches, worktree)?;
		crate::viewfile::flock(&file, libc::LOCK_EX | libc::LOCK_NB)?;
		Ok(Some(file))
	}

	pub fn recorded(&self) -> Vec<Recorded> {
		let mut found = Vec::new();
		let mut todo = vec![String::new()];
		while let Some(dir) = todo.pop() {
			let mirror = mirror_in(&dir);
			let names = |sub: &str| -> HashSet<String> {
				let listed = self.listed(Area::Cache, &mirror.join(sub));
				listed.into_iter().filter_map(|(name, _)| name.into_string().ok()).collect()
			};
			let (tops, written) = (names("t"), names("r"));
			let r = self.folder(Area::Cache, &mirror.join("r"), false).ok();
			for name in tops.union(&written) {
				let record = r.as_ref().filter(|_| written.contains(name));
				let record = record.and_then(|r| records::read_path(&fd_path(r).join(name)));
				found.push(Recorded { dir: dir.clone(), name: name.clone(), top: tops.contains(name), record });
			}
			for name in names("d") {
				todo.push(crate::proto::join(&dir, &name));
			}
		}
		found
	}

	pub fn remove_old(&self, dir: &str, name: &str, old: impl Fn(&Record, bool) -> bool) -> io::Result<Removal> {
		let top = match self.beneath(Area::Cache, &self.disk(Area::Cache, &crate::proto::join(dir, name))) {
			Ok(top) => Some(top),
			Err(libc::ENOENT) => None,
			Err(e) => return Err(io::Error::from_raw_os_error(e)),
		};
		let there = || top.as_ref().is_some_and(|top| fs::symlink_metadata(top.path()).is_ok());
		let opened = self.record_at(dir, name, false).and_then(|record| {
			let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(record.path())?;
			Ok((record, file))
		});
		let (record, file) = match opened {
			Ok(opened) => opened,
			Err(e) if e.kind() == io::ErrorKind::NotFound && there() => {
				let record = self.record_at(dir, name, true)?;
				let file = records::open(&record.path())?;
				(record, file)
			}
			Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Removal::Nothing),
			Err(e) => return Err(e),
		};
		match crate::viewfile::flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(Removal::Nothing),
			done => done?,
		}
		self.pause("removing");
		let mut names = self.names();
		if fs::symlink_metadata(record.path()).map(|m| m.ino()).ok() != Some(file.metadata()?.ino()) {
			return Ok(Removal::Nothing);
		}
		let there = there();
		if !old(&records::read(&file)?, there) {
			return Ok(Removal::Nothing);
		}
		let gone = there.then(|| aside(self.gone(Area::Cache)));
		if let (Some(gone), Some(top)) = (&gone, &top) {
			fs::rename(top.path(), gone)?;
			let up = Up::Mount(dir.to_string());
			forget_all(&mut names, |u, n, area| area == Area::Cache && *u == up && n == name);
		}
		fs::remove_file(record.path())?;
		Ok(gone.map_or(Removal::Record, Removal::Cache))
	}

	pub fn probe(&self) -> io::Result<bool> {
		use std::os::unix::fs::FileExt;
		let path = self.gone(Area::Cache).join(format!("probe-{}", std::process::id()));
		let file = OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&path);
		let _ = fs::remove_file(&path);
		let file = file?;
		file.write_all_at(b"0", 0)?;
		let mut before = file.metadata()?;
		for round in 0..50u8 {
			file.write_all_at(&[b'0' + round % 10], 0)?;
			let after = file.metadata()?;
			let times = |m: &fs::Metadata| ((m.mtime(), m.mtime_nsec()), (m.ctime(), m.ctime_nsec()));
			let (was, now) = (times(&before), times(&after));
			if now.0 == was.0 || now.1 == was.1 {
				return Ok(false);
			}
			before = after;
		}
		Ok(true)
	}

	pub fn stamp(&self, fh: u64) -> Result<Stamp, i32> {
		const FS_IOC_GETVERSION: libc::c_ulong = 0x8008_7601;
		let file = self.handles.lock().unwrap().get(&fh).ok_or(libc::EBADF)?.file.clone();
		let meta = file.metadata().map_err(errno)?;
		let mut generation: libc::c_long = 0;
		// SAFETY: the ioctl writes at most a long to `generation`; on a disk without generations it fails and writes nothing.
		unsafe { libc::ioctl(std::os::fd::AsRawFd::as_raw_fd(&*file), FS_IOC_GETVERSION as _, &mut generation) };
		Ok(Stamp {
			mtime: (meta.mtime(), meta.mtime_nsec()),
			ctime: (meta.ctime(), meta.ctime_nsec()),
			size: meta.size(),
			generation: generation as u64,
		})
	}

	pub fn drop_mirror(&self, path: &str) {
		if self.shared() {
			return;
		}
		let mut names = self.names();
		let mirror = self.beneath(Area::Cache, &self.mirror(path)).map_err(io::Error::from_raw_os_error);
		match mirror.and_then(|mirror| trash(self.gone(Area::Cache), &mirror.path())) {
			Ok(()) => {}
			Err(e) if e.kind() == io::ErrorKind::NotFound => return,
			Err(e) => return eprintln!("qorpera-folder: the caches in {path:?} could not go ({e})"),
		}
		forget_all(&mut names, |u, _, area| area == Area::Cache && matches!(u, Up::Mount(p) if under(p, path)));
		let mut dirs = self.cache_dirs.write().unwrap();
		dirs.rooms.retain(|p| !under(p, path));
		dirs.mirrors.retain(|p| !under(p, path));
	}

	pub fn renamed(&self, from: &str, to: &str) -> bool {
		let mirror = |dir: &str| self.beneath(Area::Cache, &self.mirror(dir)).map_err(io::Error::from_raw_os_error);
		let there = || mirror(from).is_ok_and(|source| fs::symlink_metadata(source.path()).is_ok());
		if from == to || !there() {
			return false;
		}
		let _renaming = self.renaming();
		let mut names = self.names();
		if !there() {
			return false;
		}
		match mirror(to).and_then(|target| trash(self.gone(Area::Cache), &target.path())) {
			Err(e) if e.kind() != io::ErrorKind::NotFound => eprintln!("qorpera-folder: the caches in {to:?} could not go ({e})"),
			_ => {}
		}
		let into_git = matches!(git::place(to), git::Place::Git { .. });
		let moved = if into_git {
			mirror(from).and_then(|source| trash(self.gone(Area::Cache), &source.path()))
		} else {
			let target = mirror_in(to);
			let (above, name) = target.parent().zip(target.file_name()).expect("a folder's caches are in its folder's");
			let into = self.folder(Area::Cache, above, true).map_err(io::Error::from_raw_os_error);
			into.and_then(|into| mirror(from).and_then(|source| fs::rename(source.path(), fd_path(&into).join(name))))
		};
		if let Err(e) = moved {
			eprintln!("qorpera-folder: the caches in {from:?} could not move to {to:?} ({e})");
		}
		forget_all(&mut names, |u, _, area| area == Area::Cache && matches!(u, Up::Mount(p) if under(p, to)));
		if into_git {
			forget_all(&mut names, |u, _, area| area == Area::Cache && matches!(u, Up::Mount(p) if under(p, from)));
			let mut dirs = self.cache_dirs.write().unwrap();
			dirs.rooms.retain(|p| !under(p, to) && !under(p, from));
			dirs.mirrors.retain(|p| !under(p, to) && !under(p, from));
			return true;
		}
		names.rewrite_mount_prefix(from, to);
		{
			let mut dirs = self.cache_dirs.write().unwrap();
			let rewrite = |set: &mut HashSet<String>| {
				let old: Vec<String> = set.drain().collect();
				for p in old {
					if under(&p, to) {
						continue;
					}
					if under(&p, from) {
						set.insert(format!("{to}{}", &p[from.len()..]));
					} else {
						set.insert(p);
					}
				}
			};
			rewrite(&mut dirs.rooms);
			rewrite(&mut dirs.mirrors);
			note_mirror_ancestors(&mut dirs, to);
		}
		true
	}

	fn renaming(&self) -> Option<File> {
		let locked = OpenOptions::new()
			.read(true)
			.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
			.open(self.mirror(""))
			.and_then(|dir| crate::viewfile::flock(&dir, libc::LOCK_EX).map(|()| dir));
		locked.inspect_err(|e| eprintln!("qorpera-folder: the caches move without their lock ({e})")).ok()
	}

	pub fn convert(&self, dir: &str, name: &str, whole: bool) -> io::Result<bool> {
		let mut names = self.names();
		let path = crate::proto::join(dir, name);
		let failed = io::Error::from_raw_os_error;
		let top = self.beneath(Area::Cache, &self.disk(Area::Cache, &path)).map_err(failed)?;
		let meta = fs::symlink_metadata(top.path())?;
		if !meta.is_dir() {
			return Err(failed(libc::ENOTDIR));
		}
		let ino = self.id(Area::Cache, &meta).map_err(failed)?;
		let mirror = self.folder(Area::Cache, &mirror_in(&path), true).map_err(failed)?;
		let into = fd_path(&mirror).join("t");
		let joined = match fs::remove_dir(&into) {
			Err(e) if e.raw_os_error() == Some(libc::ENOTEMPTY) || e.raw_os_error() == Some(libc::EEXIST) => {
				if whole {
					return Ok(false);
				}
				let (from, to) = (open_dir(&top.dir, &top.name).map_err(failed)?, open_dir(&mirror, OsStr::new("t")).map_err(failed)?);
				if self.id(Area::Cache, &from.metadata()?) != Ok(ino) {
					return Err(failed(libc::ESTALE));
				}
				let mut joined = HashSet::new();
				for entry in fs::read_dir(fd_path(&from))? {
					let entry = entry?;
					let to = fd_path(&to).join(entry.file_name());
					if fs::symlink_metadata(&to).is_err() {
						fs::rename(entry.path(), to)?;
						joined.extend(entry.file_name().into_string());
					}
				}
				Some(joined)
			}
			Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
			_ => None,
		};
		if whole {
			self.mark(&path, true).map_err(failed)?;
		}
		if joined.is_none() {
			fs::rename(top.path(), &into)?;
		}
		self.note_cache_dir(&path);
		names.reparent_local(ino, &path, joined.as_ref());
		let up = Up::Mount(dir.to_string());
		if joined.is_some() {
			trash(self.gone(Area::Cache), &top.path())?;
			forget_all(&mut names, |u, n, area| area == Area::Cache && *u == up && n == name);
		} else {
			forget(&mut names, ino, &up, name);
		}
		Ok(true)
	}

	pub fn seeded(&self, seed: &str) -> bool {
		self.seeded.lock().unwrap().contains(seed)
	}

	pub fn mark_seeded(&self, seed: &str) {
		self.seeded.lock().unwrap().insert(seed.to_string());
		let written = OpenOptions::new()
			.create(true)
			.append(true)
			.mode(0o600)
			.open(self.root.join("seeded"))
			.and_then(|mut f| f.write_all(format!("{seed}\n").as_bytes()));
		if let Err(e) = written {
			eprintln!("qorpera-folder: a seed could not be noted ({e})");
		}
	}

	pub fn put(&self, path: &str, bytes: Option<&[u8]>, executable: bool) -> io::Result<()> {
		let Some(bytes) = bytes else {
			return self.folder(Area::Git, Path::new(path), true).map(drop).map_err(io::Error::from_raw_os_error);
		};
		let disk = self.seed_at(path)?;
		let mode = if executable { 0o755 } else { 0o644 };
		let mut options = OpenOptions::new();
		options.create(true).write(true).truncate(true).mode(mode).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
		options.open(disk.path())?.write_all(bytes)
	}

	fn seed_at(&self, path: &str) -> io::Result<Disk> {
		let (dir, name) = crate::proto::split(path);
		let found = self.folder(Area::Git, Path::new(dir), true).map_err(io::Error::from_raw_os_error)?;
		Ok(Disk { dir: found, name: name.into(), at: self.disk(Area::Git, path) })
	}

	pub fn put_link(&self, path: &str, target: &[u8]) -> io::Result<()> {
		let disk = self.seed_at(path)?;
		match fs::remove_file(disk.path()) {
			Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
			_ => {}
		}
		std::os::unix::fs::symlink(OsStr::from_bytes(target), disk.path())
	}

	pub fn name(&self, ino: u64) -> Option<(Up, String, Area)> {
		latest(&self.names.read().unwrap(), ino)
	}

	pub fn path(&self, ino: u64) -> Option<(String, Area)> {
		path_in(&self.names.read().unwrap(), ino)
	}

	fn disk_at(&self, names: &Names, ino: u64) -> Result<(Disk, Area), i32> {
		let (up, name, area) = latest(names, ino).ok_or(libc::ESTALE)?;
		self.disk_under(names, &up, &name, area)
	}

	fn disk_under(&self, names: &Names, up: &Up, name: &str, area: Area) -> Result<(Disk, Area), i32> {
		let (dir, area, at) = match up {
			Up::Mount(path) => {
				let dir = self.folder(area, &room_in(path, area), false)?;
				let at = self.disk(area, &crate::proto::join(path, name));
				(dir, area, at)
			}
			Up::Local(ino) => {
				let (top, parts, area) = chain(names, *ino).ok_or(libc::ESTALE)?;
				let mut rel = room_in(&top, area);
				for part in &parts {
					rel.push(part);
				}
				let dir = self.reach(area, &rel, *ino)?;
				let mut at = self.area_path(area).join(&rel);
				at.push(name);
				(dir, area, at)
			}
		};
		Ok((Disk { dir, name: name.into(), at }, area))
	}

	fn at_under(&self, names: &Names, up: &Up, name: &str, area: Area) -> Option<PathBuf> {
		match up {
			Up::Mount(path) => Some(self.disk(area, &crate::proto::join(path, name))),
			Up::Local(ino) => {
				let (dir, parts, area) = chain(names, *ino)?;
				let mut disk = self.room(&dir, area);
				disk.extend(&parts);
				Some(disk.join(name))
			}
		}
	}

	pub fn entry(&self, up: Up, name: &str, area: Area) -> Result<FileAttr, i32> {
		self.entry_inner(up, name, area, false)
	}

	pub fn entry_held(&self, up: Up, name: &str, area: Area) -> Result<FileAttr, i32> {
		self.entry_inner(up, name, area, true)
	}

	fn entry_inner(&self, up: Up, name: &str, area: Area, hold: bool) -> Result<FileAttr, i32> {
		let (ino, is_dir, attr, gen, resolved_area, needs_insert) = {
			let names = self.names_shared();
			let gen = names.gen;
			let (disk, resolved_area) = self.disk_under(&names, &up, name, area)?;
			let meta = fs::symlink_metadata(disk.path()).map_err(errno)?;
			let ino = self.id(resolved_area, &meta)?;
			let is_dir = meta.is_dir();
			let needs_insert = !names.already_known(ino, &up, name, resolved_area, is_dir, hold);
			(ino, is_dir, self.attr(ino, &meta), gen, resolved_area, needs_insert)
		};
		if needs_insert {
			if !self.shared() {
				let mut names = self.names.write().unwrap();
				if names.gen == gen {
					names.known(ino, up, name, resolved_area, is_dir, hold);
					return Ok(attr);
				}
			}
			let mut names = self.names();
			let (disk, resolved_area) = self.disk_under(&names, &up, name, area)?;
			return self.known_at(&mut names, up, name, resolved_area, &disk, hold);
		}
		Ok(attr)
	}

	fn known_at(&self, names: &mut Names, up: Up, name: &str, area: Area, disk: &Disk, hold: bool) -> Result<FileAttr, i32> {
		let meta = fs::symlink_metadata(disk.path()).map_err(errno)?;
		let ino = self.id(area, &meta)?;
		names.known(ino, up, name, area, meta.is_dir(), hold);
		Ok(self.attr(ino, &meta))
	}

	pub fn getattr(&self, ino: u64, fh: Option<u64>) -> Result<FileAttr, i32> {
		if let Some(file) = self.handle_of(fh, ino, false) {
			return file.metadata().map(|m| self.attr(ino, &m)).map_err(errno);
		}
		let names = self.names_shared();
		let (disk, area) = self.disk_at(&names, ino)?;
		let meta = fs::symlink_metadata(disk.path()).map_err(errno)?;
		if self.id(area, &meta) != Ok(ino) {
			return Err(libc::ESTALE);
		}
		Ok(self.attr(ino, &meta))
	}

	fn attr(&self, ino: u64, meta: &fs::Metadata) -> FileAttr {
		let time = |s: i64, ns: i64| {
			if s >= 0 {
				UNIX_EPOCH + Duration::new(s as u64, ns as u32)
			} else {
				UNIX_EPOCH
			}
		};
		FileAttr {
			ino: INodeNo(ino),
			size: meta.size(),
			blocks: meta.blocks(),
			atime: time(meta.atime(), meta.atime_nsec()),
			mtime: time(meta.mtime(), meta.mtime_nsec()),
			ctime: time(meta.ctime(), meta.ctime_nsec()),
			crtime: time(meta.mtime(), meta.mtime_nsec()),
			kind: kind(&meta.file_type()),
			perm: (meta.mode() & 0o7777) as u16,
			nlink: meta.nlink() as u32,
			uid: self.owner.0,
			gid: self.owner.1,
			rdev: 0,
			flags: 0,
			blksize: 4096,
		}
	}

	pub fn entries_of(&self, dir: &str, area: Area) -> Vec<(u64, FileType, String)> {
		self.entries_of_plus(dir, area).into_iter().map(|(ino, kind, name, _)| (ino, kind, name)).collect()
	}

	pub fn entries_of_plus(&self, dir: &str, area: Area) -> Vec<(u64, FileType, String, FileAttr)> {
		self.entries_of_plus_inner(dir, area, false)
	}

	pub fn entries_of_plus_held(&self, dir: &str, area: Area) -> Vec<(u64, FileType, String, FileAttr)> {
		self.entries_of_plus_inner(dir, area, true)
	}

	fn entries_of_plus_inner(&self, dir: &str, area: Area, hold: bool) -> Vec<(u64, FileType, String, FileAttr)> {
		let (out, to_insert, gen) = {
			let names = self.names_shared();
			let gen = names.gen;
			let Ok(room) = self.folder(area, &room_in(dir, area), false) else { return Vec::new() };
			let Ok(read) = fs::read_dir(fd_path(&room)) else { return Vec::new() };
			let up = Up::Mount(dir.to_string());
			let mut out = Vec::new();
			let mut to_insert = Vec::new();
			for entry in read.flatten() {
				let (Ok(meta), Some(name)) = (entry.metadata(), entry.file_name().to_str().map(str::to_string)) else {
					continue;
				};
				let Ok(ino) = self.id(area, &meta) else { continue };
				let is_dir = meta.is_dir();
				if !names.already_known(ino, &up, &name, area, is_dir, false) {
					to_insert.push((ino, name.clone(), is_dir));
				}
				out.push((ino, kind(&meta.file_type()), name, self.attr(ino, &meta)));
			}
			if to_insert.is_empty() {
				if hold {
					for (ino, _, _, _) in &out {
						names.hold(*ino);
					}
				}
				return out;
			}
			(out, to_insert, gen)
		};
		if !self.shared() {
			let mut names = self.names.write().unwrap();
			if names.gen == gen {
				let up = Up::Mount(dir.to_string());
				for (ino, name, is_dir) in to_insert {
					names.known(ino, up.clone(), &name, area, is_dir, false);
				}
				if hold {
					for (ino, _, _, _) in &out {
						names.hold(*ino);
					}
				}
				return out;
			}
		}
		let mut names = self.names();
		let Ok(room) = self.folder(area, &room_in(dir, area), false) else { return Vec::new() };
		let Ok(read) = fs::read_dir(fd_path(&room)) else { return Vec::new() };
		let mut out = Vec::new();
		for entry in read.flatten() {
			let (Ok(meta), Some(name)) = (entry.metadata(), entry.file_name().to_str().map(str::to_string)) else {
				continue;
			};
			let Ok(ino) = self.id(area, &meta) else { continue };
			names.known(ino, Up::Mount(dir.to_string()), &name, area, meta.is_dir(), hold);
			out.push((ino, kind(&meta.file_type()), name, self.attr(ino, &meta)));
		}
		out
	}

	pub fn children_plus_held(&self, ino: u64) -> Result<Vec<(u64, FileType, String, FileAttr)>, i32> {
		let (out, to_insert, gen, area) = {
			let names = self.names_shared();
			let gen = names.gen;
			let (disk, area) = self.disk_at(&names, ino)?;
			let stale = |e: i32| if matches!(e, libc::ENOENT | libc::ENOTDIR | libc::ELOOP) { libc::ESTALE } else { e };
			let dir = open_dir(&disk.dir, &disk.name).map_err(stale)?;
			if self.id(area, &dir.metadata().map_err(errno)?) != Ok(ino) {
				return Err(libc::ESTALE);
			}
			let up = Up::Local(ino);
			let mut out = Vec::new();
			let mut to_insert = Vec::new();
			for entry in fs::read_dir(fd_path(&dir)).map_err(errno)?.flatten() {
				let (Ok(meta), Some(name)) = (entry.metadata(), entry.file_name().to_str().map(str::to_string)) else {
					continue;
				};
				let Ok(child) = self.id(area, &meta) else { continue };
				let is_dir = meta.is_dir();
				if !names.already_known(child, &up, &name, area, is_dir, false) {
					to_insert.push((child, name.clone(), is_dir));
				}
				out.push((child, kind(&meta.file_type()), name, self.attr(child, &meta)));
			}
			if to_insert.is_empty() {
				for (child, _, _, _) in &out {
					names.hold(*child);
				}
				return Ok(out);
			}
			(out, to_insert, gen, area)
		};
		if !self.shared() {
			let mut names = self.names.write().unwrap();
			if names.gen == gen {
				for (child, name, is_dir) in to_insert {
					names.known(child, Up::Local(ino), &name, area, is_dir, false);
				}
				for (child, _, _, _) in &out {
					names.hold(*child);
				}
				return Ok(out);
			}
		}
		let mut out = Vec::new();
		let mut names = self.names();
		let (disk, area) = self.disk_at(&names, ino)?;
		let stale = |e: i32| if matches!(e, libc::ENOENT | libc::ENOTDIR | libc::ELOOP) { libc::ESTALE } else { e };
		let dir = open_dir(&disk.dir, &disk.name).map_err(stale)?;
		if self.id(area, &dir.metadata().map_err(errno)?) != Ok(ino) {
			return Err(libc::ESTALE);
		}
		for entry in fs::read_dir(fd_path(&dir)).map_err(errno)?.flatten() {
			let (Ok(meta), Some(name)) = (entry.metadata(), entry.file_name().to_str().map(str::to_string)) else {
				continue;
			};
			let Ok(child) = self.id(area, &meta) else { continue };
			names.known(child, Up::Local(ino), &name, area, meta.is_dir(), true);
			out.push((child, kind(&meta.file_type()), name, self.attr(child, &meta)));
		}
		Ok(out)
	}

	fn make_room(&self, up: &Up, area: Area) -> Result<(), i32> {
		if let Up::Mount(path) = up {
			self.folder(area, &room_in(path, area), true)?;
			if area == Area::Cache {
				self.note_cache_dir(path);
			}
		}
		Ok(())
	}

	pub fn create(
		&self,
		up: Up,
		name: &str,
		area: Area,
		mode: u32,
		flags: i32,
		kind: Option<Kind>,
	) -> Result<(FileAttr, u64), i32> {
		let mut options = open_options(flags & !libc::O_TRUNC);
		options.create(true).mode(mode & 0o7777).custom_flags(libc::O_NOFOLLOW);
		if flags & libc::O_EXCL != 0 {
			options.create_new(true);
		}
		self.changing(
			|names| self.ino_under(names, &up, name, area),
			|mut names, waited| {
				if waited && self.ino_under(&names, &up, name, area).is_none() {
					return Err(Change::Failed(libc::ESTALE));
				}
				self.make_room(&up, area)?;
				let (disk, area) = self.disk_under(&names, &up, name, area)?;
				let _record = self.record_new(&up, name, &disk, area, kind)?;
				let top = self.hold_top(&names, &up, name, area)?;
				let file = options.open(disk.path()).map_err(errno)?;
				let file = if changes_bytes(flags) { writer_at(file, &disk)? } else { file };
				let ino = self.id(area, &file.metadata().map_err(errno)?)?;
				if flags & libc::O_TRUNC != 0 {
					file.set_len(0).map_err(errno)?;
				}
				let meta = file.metadata().map_err(errno)?;
				names.known(ino, up.clone(), name, area, meta.is_dir(), true);
				let fh = self.hold(file, ino, flags, top.keep());
				drop(names);
				Ok((self.attr(ino, &meta), fh))
			},
		)
	}

	pub fn mkdir(&self, up: Up, name: &str, area: Area, mode: u32, kind: Option<Kind>) -> Result<FileAttr, i32> {
		self.changing(
			|_| None,
			|mut names, _| {
				self.make_room(&up, area)?;
				let (disk, area) = self.disk_under(&names, &up, name, area)?;
				let _record = self.record_new(&up, name, &disk, area, kind)?;
				fs::DirBuilder::new().mode(mode & 0o7777).create(disk.path()).map_err(errno)?;
				Ok(self.known_at(&mut names, up.clone(), name, area, &disk, true)?)
			},
		)
	}

	pub fn symlink(&self, up: Up, name: &str, area: Area, target: &Path, kind: Option<Kind>) -> Result<FileAttr, i32> {
		self.changing(
			|_| None,
			|mut names, _| {
				self.make_room(&up, area)?;
				let (disk, area) = self.disk_under(&names, &up, name, area)?;
				let _record = self.record_new(&up, name, &disk, area, kind)?;
				std::os::unix::fs::symlink(target, disk.path()).map_err(errno)?;
				Ok(self.known_at(&mut names, up.clone(), name, area, &disk, true)?)
			},
		)
	}

	pub fn readlink(&self, ino: u64) -> Result<Vec<u8>, i32> {
		let names = self.names_shared();
		let place = self.place_of(&names, ino)?;
		drop(names);
		target_of(&place)
	}

	pub fn link(&self, ino: u64, up: Up, name: &str, area: Area, kind: Option<Kind>) -> Result<FileAttr, i32> {
		self.changing(
			|_| None,
			|mut names, _| {
				let (from, from_area) = self.disk_at(&names, ino)?;
				if from_area != area {
					return Err(Change::Failed(libc::EXDEV));
				}
				if self.id(area, &fs::symlink_metadata(from.path()).map_err(errno)?) != Ok(ino) {
					return Err(Change::Failed(libc::ESTALE));
				}
				self.make_room(&up, area)?;
				let (to, area) = self.disk_under(&names, &up, name, area)?;
				let _record = self.record_new(&up, name, &to, area, kind)?;
				fs::hard_link(from.path(), to.path()).map_err(errno)?;
				Ok(self.known_at(&mut names, up.clone(), name, area, &to, true)?)
			},
		)
	}

	pub fn unlink(&self, up: &Up, name: &str, area: Area) -> Result<u64, i32> {
		self.changing(
			|names| self.ino_under(names, up, name, area),
			|mut names, waited| {
				let (disk, area) = self.disk_under(&names, up, name, area).map_err(stale(waited))?;
				let _locked = named_file(&disk)?;
				let ino = self.id(area, &fs::symlink_metadata(disk.path()).map_err(errno).map_err(stale(waited))?)?;
				fs::remove_file(disk.path()).map_err(errno)?;
				forget(&mut names, ino, up, name);
				Ok(ino)
			},
		)
	}

	pub fn rmdir(&self, up: &Up, name: &str, area: Area) -> Result<u64, i32> {
		let mut names = self.names();
		let (disk, area) = self.disk_under(&names, up, name, area)?;
		let ino = self.id(area, &fs::symlink_metadata(disk.path()).map_err(errno)?)?;
		fs::remove_dir(disk.path()).map_err(errno)?;
		forget(&mut names, ino, up, name);
		Ok(ino)
	}

	pub fn moved_out(&self, disk: &Path) -> Result<(), i32> {
		let mut names = self.names();
		let disk = self.beneath(Area::Cache, disk)?;
		let meta = fs::symlink_metadata(disk.path()).map_err(errno)?;
		self.take_off(&mut names, &disk, &meta)
	}

	pub fn moved_file_out(&self, disk: &Path, ino: u64) -> Result<(), i32> {
		let mut names = self.names();
		let found = self.beneath(Area::Cache, disk)?;
		let meta = fs::symlink_metadata(found.path()).map_err(errno)?;
		if self.id(Area::Cache, &meta) != Ok(ino) {
			return Err(libc::EBUSY);
		}
		#[cfg(test)]
		tests::parked("remove", disk);
		self.take_off(&mut names, &found, &meta)
	}

	fn take_off(&self, names: &mut Names, disk: &Disk, meta: &fs::Metadata) -> Result<(), i32> {
		let ino = self.id(Area::Cache, meta)?;
		let removed = if meta.is_dir() { fs::remove_dir(disk.path()) } else { fs::remove_file(disk.path()) };
		removed.map_err(errno)?;
		let gone: Vec<(Up, String)> = names
			.get(&ino)
			.into_iter()
			.flatten()
			.filter(|(up, name, area)| self.at_under(names, up, name, *area).is_some_and(|at| at == disk.at))
			.map(|(up, name, _)| (up.clone(), name.clone()))
			.collect();
		for (up, name) in gone {
			forget(names, ino, &up, &name);
		}
		Ok(())
	}

	pub fn seal(&self, disk: &Path) -> Result<(File, u64), i32> {
		let names = self.names();
		let disk = self.beneath(Area::Cache, disk)?;
		self.seal_at(&names, Area::Cache, &disk)?.map_err(|_| libc::EBUSY)
	}

	pub fn seal_name(&self, up: &Up, name: &str, area: Area, wait: Duration) -> Result<(File, u64, PathBuf), i32> {
		let until = Instant::now() + wait;
		loop {
			let names = self.names();
			let (disk, area) = self.disk_under(&names, up, name, area)?;
			let handles = match self.seal_at(&names, area, &disk)? {
				Ok((file, ino)) => return Ok((file, ino, disk.at)),
				Err(handles) => handles,
			};
			drop(names);
			let left = until.saturating_duration_since(Instant::now());
			if left.is_zero() {
				return Err(libc::EBUSY);
			}
			drop(self.released.wait_timeout(handles, left).unwrap());
		}
	}

	#[allow(clippy::type_complexity)]
	fn seal_at(
		&self,
		_names: &Names,
		area: Area,
		disk: &Disk,
	) -> Result<Result<(File, u64), MutexGuard<'_, HashMap<u64, Handle>>>, i32> {
		let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
		let file = OpenOptions::new().read(true).custom_flags(flags).open(disk.path()).map_err(errno)?;
		let meta = file.metadata().map_err(errno)?;
		let ino = self.id(area, &meta)?;
		if !meta.is_file() || self.sealed.lock().unwrap().contains_key(&ino) {
			return Err(libc::EBUSY);
		}
		let handles = self.handles.lock().unwrap();
		if handles.values().any(|h| h.writes && h.ino == ino) {
			return Ok(Err(handles));
		}
		drop(handles);
		match crate::viewfile::flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(libc::EBUSY),
			locked => locked.map_err(errno)?,
		}
		self.sealed.lock().unwrap().insert(ino, file.try_clone().map_err(errno)?);
		Ok(Ok((file, ino)))
	}

	pub fn unseal(&self, ino: u64) {
		if let Some(file) = self.sealed.lock().unwrap().remove(&ino) {
			let _ = crate::viewfile::flock(&file, libc::LOCK_UN);
		}
		self.lifted.notify_all();
	}

	fn unsealed(&self, changed: impl Fn(&Names) -> Option<u64>) -> (Held<'_>, bool) {
		let mut waited = false;
		loop {
			let names = self.names();
			let Some(ino) = changed(&names) else { return (names, waited) };
			let mut sealed = self.sealed.lock().unwrap();
			if !sealed.contains_key(&ino) {
				drop(sealed);
				return (names, waited);
			}
			drop(names);
			while sealed.contains_key(&ino) {
				sealed = self.lifted.wait(sealed).unwrap();
			}
			waited = true;
		}
	}

	fn changing<'a, T>(
		&'a self,
		changed: impl Fn(&Names) -> Option<u64>,
		change: impl Fn(Held<'a>, bool) -> Result<T, Change>,
	) -> Result<T, i32> {
		let mut waited = false;
		loop {
			let (names, unsealed) = self.unsealed(&changed);
			match change(names, waited || unsealed) {
				Ok(done) => return Ok(done),
				Err(Change::Failed(e)) => return Err(e),
				Err(Change::Sealed(file)) => {
					crate::viewfile::flock(&file, libc::LOCK_SH).map_err(errno)?;
					waited = true;
				}
			}
		}
	}

	fn changing_shared<'a, T>(&'a self, op: impl Fn(HeldRead<'a>, bool) -> Result<T, Change>) -> Result<T, i32> {
		let mut waited = false;
		loop {
			let names = self.names_shared();
			match op(names, waited) {
				Ok(done) => return Ok(done),
				Err(Change::Failed(e)) => return Err(e),
				Err(Change::Sealed(file)) => {
					crate::viewfile::flock(&file, libc::LOCK_SH).map_err(errno)?;
					waited = true;
				}
			}
		}
	}

	fn ino_under(&self, names: &Names, up: &Up, name: &str, area: Area) -> Option<u64> {
		let (disk, area) = self.disk_under(names, up, name, area).ok()?;
		fs::symlink_metadata(disk.path()).ok().and_then(|m| self.id(area, &m).ok())
	}

	pub fn rename(
		&self,
		from: (&Up, &str),
		to: (&Up, &str),
		area: Area,
		no_replace: bool,
		exchange: bool,
		kind: Option<Kind>,
	) -> Result<(Option<u64>, Option<u64>), i32> {
		self.changing(
			|names| self.ino_under(names, from.0, from.1, area),
			|mut names, waited| {
				let (source, from_area) = self.disk_under(&names, from.0, from.1, area).map_err(stale(waited))?;
				self.make_room(to.0, area)?;
				let (target, to_area) = self.disk_under(&names, to.0, to.1, area).map_err(stale(waited))?;
				if from_area != to_area {
					return Err(Change::Failed(libc::EXDEV));
				}
				let _tops = (self.hold_top(&names, from.0, from.1, area)?, self.hold_top(&names, to.0, to.1, area)?);
				let _locked = (named_file(&source)?, named_file(&target)?);
				let flags = if exchange {
					libc::RENAME_EXCHANGE
				} else if no_replace {
					libc::RENAME_NOREPLACE
				} else {
					0
				};
				let ino_at = |d: &Disk| {
					fs::symlink_metadata(d.path()).ok().map(|m| self.id(area, &m).map(|ino| (ino, m.is_dir()))).transpose()
				};
				let (moved_info, replaced_info) = (ino_at(&source)?, ino_at(&target)?);
				let moved = moved_info.map(|(ino, _)| ino);
				let replaced = replaced_info.map(|(ino, _)| ino);
				if kind.is_none() && replaced.is_none() && !exchange && self.found_gone(to.0, to.1, area) {
					return Err(Change::Failed(libc::ESTALE));
				}
				#[cfg(test)]
				tests::parked("rename", &target.at);
				renameat2(&source.path(), &target.path(), flags).map_err(stale(waited))?;
				if moved.is_some() && moved == replaced {
					return Ok((moved, replaced));
				}
				if area == Area::Cache {
					self.pause("records_renamed");
					self.records_renamed(from, to, kind, exchange);
				}
				if let Some((ino, is_dir)) = replaced_info {
					if exchange {
						known(&mut names, ino, from.0.clone(), from.1, area, is_dir);
					}
					if !exchange || !is_dir {
						forget(&mut names, ino, to.0, to.1);
					}
				}
				if let Some((ino, is_dir)) = moved_info {
					known(&mut names, ino, to.0.clone(), to.1, area, is_dir);
					if !is_dir {
						forget(&mut names, ino, from.0, from.1);
					}
				}
				Ok((moved, replaced))
			},
		)
	}

	pub fn setattr(
		&self,
		ino: u64,
		fh: Option<u64>,
		mode: Option<u32>,
		size: Option<u64>,
		times: (Option<std::time::SystemTime>, Option<std::time::SystemTime>),
	) -> Result<FileAttr, i32> {
		let meta = self.changing(
			|_| Some(ino),
			|names, waited| {
				let (place, truncate) = match self.handle_of(fh, ino, size.is_some()) {
					Some(file) => (file.clone(), size.map(|size| (file, size))),
					None => {
						let place = Arc::new(self.place_of(&names, ino).map_err(stale(waited))?);
						let truncate = match size {
							Some(size) => {
								let (disk, area) = self.disk_at(&names, ino)?;
								let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
								let file = OpenOptions::new().write(true).custom_flags(flags).open(disk.path());
								let file = file.map_err(errno).map_err(stale(waited))?;
								if self.id(area, &file.metadata().map_err(errno)?) != Ok(ino) {
									return Err(Change::Failed(libc::ESTALE));
								}
								Some((Arc::new(writer_at(file, &disk)?), size))
							}
							None => None,
						};
						(place, truncate)
					}
				};
				if let Some(mode) = mode {
					set_mode(&place, mode)?;
				}
				if let Some((file, size)) = truncate {
					file.set_len(size).map_err(errno)?;
				}
				set_times(&place, times)?;
				drop(names);
				place.metadata().map_err(|e| Change::Failed(errno(e)))
			},
		)?;
		Ok(self.attr(ino, &meta))
	}

	fn handle_of(&self, fh: Option<u64>, ino: u64, bytes: bool) -> Option<Arc<File>> {
		let handles = self.handles.lock().unwrap();
		let handle = handles.get(&fh?).filter(|h| h.ino == ino && (h.writes || !bytes))?;
		Some(handle.file.clone())
	}

	fn place_of(&self, names: &Names, ino: u64) -> Result<File, i32> {
		let (disk, area) = self.disk_at(names, ino)?;
		let flags = libc::O_PATH | libc::O_NOFOLLOW;
		let place = OpenOptions::new().read(true).custom_flags(flags).open(disk.path()).map_err(errno)?;
		if self.id(area, &place.metadata().map_err(errno)?) != Ok(ino) {
			return Err(libc::ESTALE);
		}
		Ok(place)
	}

	pub fn open_file(&self, ino: u64, flags: i32) -> Result<u64, i32> {
		let changes = changes_bytes(flags);
		if !changes {
			return self.changing_shared(|names, waited| {
				let (up, name, area) = latest(&names, ino).ok_or(libc::ESTALE)?;
				let top = self.hold_top(&names, &up, &name, area)?;
				let (disk, area) = self.disk_at(&names, ino).map_err(stale(waited))?;
				let options = open_options(flags).custom_flags(libc::O_NOFOLLOW).open(disk.path());
				let file = options.map_err(errno).map_err(stale(waited))?;
				if self.id(area, &file.metadata().map_err(errno)?) != Ok(ino) {
					return Err(Change::Failed(libc::ESTALE));
				}
				let fh = self.hold(file, ino, flags, top.keep());
				drop(names);
				Ok(fh)
			});
		}
		self.changing(
			|_| Some(ino),
			|names, waited| {
				let (up, name, area) = latest(&names, ino).ok_or(libc::ESTALE)?;
				let top = self.hold_top(&names, &up, &name, area)?;
				let (disk, area) = self.disk_at(&names, ino).map_err(stale(waited))?;
				let options = open_options(flags & !libc::O_TRUNC).custom_flags(libc::O_NOFOLLOW).open(disk.path());
				let file = options.map_err(errno).map_err(stale(waited))?;
				if self.id(area, &file.metadata().map_err(errno)?) != Ok(ino) {
					return Err(Change::Failed(libc::ESTALE));
				}
				let file = writer_at(file, &disk)?;
				if flags & libc::O_TRUNC != 0 {
					file.set_len(0).map_err(errno)?;
				}
				let fh = self.hold(file, ino, flags, top.keep());
				drop(names);
				Ok(fh)
			},
		)
	}

	fn hold(&self, file: File, ino: u64, flags: i32, top: Option<u64>) -> u64 {
		let fh = self.next_fh.fetch_add(1, Ordering::SeqCst) | LOCAL;
		self.handles.lock().unwrap().insert(fh, Handle { file: Arc::new(file), ino, writes: changes_bytes(flags), top });
		fh
	}

	fn hold_top(&self, names: &Names, up: &Up, name: &str, area: Area) -> Result<Holding<'_>, Change> {
		let none = Holding { local: self, key: None };
		let (dir, top) = match up {
			Up::Mount(dir) if area == Area::Cache => (dir.clone(), name.to_string()),
			Up::Local(ino) => match chain(names, *ino).ok_or(libc::ESTALE)? {
				(dir, mut parts, Area::Cache) => (dir, parts.swap_remove(0)),
				_ => return Ok(none),
			},
			Up::Mount(_) => return Ok(none),
		};
		let failed = |e: io::Error| eprintln!("qorpera-folder: the cache {top} in {dir:?} is not held ({e})");
		let at = match self.record_at(&dir, &top, true) {
			Ok(at) => at,
			Err(e) => {
				failed(e);
				return Ok(none);
			}
		};
		let path = at.path();
		let mut held = self.held.lock().unwrap();
		let known = fs::symlink_metadata(&path).ok().map(|m| m.ino()).filter(|ino| held.contains_key(ino));
		if let Some(key) = known {
			let entry = held.get_mut(&key).expect("a held top entry");
			entry.count += 1;
			entry.idle = None;
			entry.used_now();
			return Ok(Holding { local: self, key: Some(key) });
		}
		let record = match records::open(&path) {
			Ok(file) => file,
			Err(e) => {
				failed(e);
				return Ok(none);
			}
		};
		match crate::viewfile::flock(&record, libc::LOCK_SH | libc::LOCK_NB) {
			Ok(()) => {}
			Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Err(Change::Sealed(record)),
			Err(e) => {
				failed(e);
				return Ok(none);
			}
		}
		let key = record.metadata().map_err(errno)?.ino();
		if fs::symlink_metadata(&path).map(|m| m.ino()).ok() != Some(key) {
			return Err(Change::Sealed(record));
		}
		let used = records::read(&record).map_or(UNIX_EPOCH, |r| r.used);
		let mut entry = HeldTop { record, count: 1, idle: None, used };
		entry.used_now();
		held.insert(key, entry);
		Ok(Holding { local: self, key: Some(key) })
	}

	pub fn let_go_top(&self, key: u64) {
		let mut held = self.held.lock().unwrap();
		let Some(entry) = held.get_mut(&key) else { return };
		entry.count -= 1;
		if entry.count == 0 {
			entry.idle = Some(Instant::now());
			entry.used_now();
		}
	}

	pub fn let_go_idle_tops(&self, after: Duration) {
		self.held.lock().unwrap().retain(|_, entry| entry.idle.is_none_or(|since| since.elapsed() < after));
	}

	pub fn hold_dir(&self, ino: u64) -> Result<Option<u64>, i32> {
		self.changing_shared(|names, _| {
			let (up, name, area) = latest(&names, ino).ok_or(libc::ESTALE)?;
			Ok(self.hold_top(&names, &up, &name, area)?.keep())
		})
	}

	pub fn read(&self, fh: u64, offset: u64, size: u32) -> Result<Vec<u8>, i32> {
		use std::os::unix::fs::FileExt;
		let file = self.handles.lock().unwrap().get(&fh).ok_or(libc::EBADF)?.file.clone();
		let mut buf = vec![0; size as usize];
		let mut read = 0;
		while read < buf.len() {
			match file.read_at(&mut buf[read..], offset + read as u64) {
				Ok(0) => break,
				Ok(n) => read += n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
				Err(e) => return Err(errno(e)),
			}
		}
		buf.truncate(read);
		Ok(buf)
	}

	pub fn write(&self, fh: u64, offset: u64, data: &[u8]) -> Result<u32, i32> {
		use std::os::unix::fs::FileExt;
		let (file, ino) = {
			let handles = self.handles.lock().unwrap();
			let handle = handles.get(&fh).ok_or(libc::EBADF)?;
			(handle.file.clone(), handle.ino)
		};
		if let Some(size) = records::test_disk_bytes() {
			self.test_disk_full(&file, ino, offset + data.len() as u64, size)?;
		}
		file.write_all_at(data, offset).map_err(errno)?;
		Ok(data.len() as u32)
	}

	fn test_disk_full(&self, file: &File, ino: u64, end: u64, size: u64) -> Result<(), i32> {
		if self.name(ino).is_none_or(|(_, _, area)| area != Area::Cache) {
			return Ok(());
		}
		let grows = end.saturating_sub(file.metadata().map_err(errno)?.len());
		if grows > 0 && records::bytes_under(&self.caches_disk()).map_err(errno)? + grows > size {
			return Err(libc::ENOSPC);
		}
		Ok(())
	}

	pub fn fsync(&self, fh: u64) -> Result<(), i32> {
		let file = self.handles.lock().unwrap().get(&fh).ok_or(libc::EBADF)?.file.clone();
		file.sync_data().map_err(errno)
	}

	pub fn opened(&self, fh: u64) -> Option<u64> {
		self.handles.lock().unwrap().get(&fh).map(|h| h.ino)
	}

	pub fn release(&self, fh: u64) {
		let top = self.handles.lock().unwrap().remove(&fh).and_then(|h| h.top);
		self.released.notify_all();
		self.pause("released");
		if let Some(key) = top {
			self.let_go_top(key);
		}
	}

	#[allow(clippy::too_many_arguments)]
	pub fn place(
		&self,
		up: &Up,
		name: &str,
		area: Area,
		bytes: &[u8],
		executable: bool,
		no_replace: bool,
		kind: Option<Kind>,
	) -> Result<Placed<'_>, i32> {
		static NEXT: AtomicU64 = AtomicU64::new(0);
		let started = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
		let temp = self.gone(area).join(format!("in-{started}-{}", NEXT.fetch_add(1, Ordering::SeqCst)));
		let written = (|| {
			let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
			file.write_all(bytes)?;
			file.set_permissions(fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 }))?;
			self.id(area, &file.metadata()?).map_err(io::Error::from_raw_os_error)
		})();
		let placed = written.map_err(errno).and_then(|ino| {
			self.changing(
				|names| self.ino_under(names, up, name, area),
				|mut names, waited| {
					self.make_room(up, area)?;
					let (target, _) = self.disk_under(&names, up, name, area).map_err(stale(waited))?;
					let _locked = named_file(&target)?;
					let replaced = match fs::symlink_metadata(target.path()) {
						Ok(m) if m.is_dir() => return Err(Change::Failed(libc::EISDIR)),
						Ok(_) if no_replace => return Err(Change::Failed(libc::EEXIST)),
						Ok(m) => Some(self.id(area, &m)?),
						Err(e) if e.kind() == io::ErrorKind::NotFound && waited => return Err(Change::Failed(libc::ESTALE)),
						Err(e) if e.kind() == io::ErrorKind::NotFound => None,
						Err(e) => return Err(Change::Failed(errno(e))),
					};
					let _record = self.record_new(up, name, &target, area, kind)?;
					let flags = if replaced.is_some() { libc::RENAME_EXCHANGE } else { libc::RENAME_NOREPLACE };
					renameat2(&temp, &target.path(), flags)?;
					let replaced_lookups = replaced.map_or(0, |old| names.lookups_of(old));
					if let Some(old) = replaced {
						forget(&mut names, old, up, name);
					}
					known(&mut names, ino, up.clone(), name, area, false);
					Ok((ino, replaced, replaced_lookups))
				},
			)
		});
		match placed {
			Ok((ino, replaced, replaced_lookups)) => Ok(Placed {
				local: self,
				up: up.clone(),
				name: name.to_string(),
				area,
				aside: temp,
				ino,
				replaced,
				replaced_lookups,
			}),
			Err(e) => {
				let _ = fs::remove_file(&temp);
				Err(e)
			}
		}
	}

	pub fn walk(&self, disk: &Path) -> io::Result<Vec<(String, fs::Metadata)>> {
		let base = disk.strip_prefix(self.area_path(Area::Cache)).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
		let mut out = Vec::new();
		let mut todo = vec![String::new()];
		while let Some(rel) = todo.pop() {
			let dir = self.folder(Area::Cache, &base.join(&rel), false).map_err(io::Error::from_raw_os_error)?;
			for entry in fs::read_dir(fd_path(&dir))? {
				let entry = entry?;
				let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
				let rel = crate::proto::join(&rel, &name);
				let meta = entry.metadata()?;
				self.id(Area::Cache, &meta).map_err(io::Error::from_raw_os_error)?;
				if meta.is_dir() {
					todo.push(rel.clone());
				}
				out.push((rel, meta));
			}
		}
		Ok(out)
	}

	pub fn open_in(&self, area: Area, path: &str) -> io::Result<File> {
		let disk = self.beneath(area, &self.disk(area, path)).map_err(io::Error::from_raw_os_error)?;
		OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(disk.path())
	}

	pub fn read_link(&self, disk: &Path) -> Result<(PathBuf, u64, File), i32> {
		let disk = self.beneath(Area::Cache, disk)?;
		let flags = libc::O_PATH | libc::O_NOFOLLOW;
		let place = OpenOptions::new().read(true).custom_flags(flags).open(disk.path()).map_err(errno)?;
		let ino = self.id(Area::Cache, &place.metadata().map_err(errno)?)?;
		#[cfg(test)]
		tests::parked("link", &disk.at);
		let target = target_of(&place)?;
		Ok((PathBuf::from(OsStr::from_bytes(&target)), ino, place))
	}
}

pub struct Placed<'a> {
	local: &'a Local,
	up: Up,
	name: String,
	area: Area,
	aside: PathBuf,
	ino: u64,
	replaced: Option<u64>,
	replaced_lookups: u64,
}

impl Placed<'_> {
	pub fn keep(self) {
		if self.replaced.is_some() {
			take_off(self.aside, None);
		}
	}

	pub fn undo(self) {
		let local = self.local;
		let (up, name, area) = (&self.up, self.name.as_str(), self.area);
		let _ = local.changing(
			|names| local.ino_under(names, up, name, area),
			|mut names, _| {
				let target = local.disk_under(&names, up, name, area).map(|(disk, _)| disk);
				let _locked = target.as_ref().map(named_file).unwrap_or(Ok(None))?;
				let here = target.as_ref().ok().and_then(|t| local.id(area, &fs::symlink_metadata(t.path()).ok()?).ok());
				let back = match (&target, self.replaced) {
					(Ok(target), Some(_)) if here == Some(self.ino) => {
						renameat2(&self.aside, &target.path(), libc::RENAME_EXCHANGE)
					}
					(Ok(target), None) if here == Some(self.ino) => fs::remove_file(target.path()).map_err(errno),
					_ => Err(libc::ESTALE),
				};
				if back.is_ok() {
					forget(&mut names, self.ino, up, name);
					if let Some(old) = self.replaced {
						known(&mut names, old, up.clone(), name, area, false);
						names.add_lookups(old, self.replaced_lookups);
					}
				}
				Ok(())
			},
		);
		if self.replaced.is_some() {
			take_off(self.aside, None);
		}
	}
}

fn renameat2(from: &Path, to: &Path, flags: u32) -> Result<(), i32> {
	let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes()).map_err(|_| libc::EINVAL);
	let (from, to) = (c(from)?, c(to)?);
	// SAFETY: two valid C strings; renameat2 reads them only.
	if unsafe { libc::renameat2(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), flags) } != 0 {
		return Err(io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO));
	}
	Ok(())
}

fn kind(t: &fs::FileType) -> FileType {
	use std::os::unix::fs::FileTypeExt;
	if t.is_dir() {
		FileType::Directory
	} else if t.is_symlink() {
		FileType::Symlink
	} else if t.is_fifo() {
		FileType::NamedPipe
	} else if t.is_socket() {
		FileType::Socket
	} else {
		FileType::RegularFile
	}
}

fn open_options(flags: i32) -> OpenOptions {
	let mut o = OpenOptions::new();
	match flags & libc::O_ACCMODE {
		libc::O_WRONLY => o.write(true),
		libc::O_RDWR => o.read(true).write(true),
		_ => o.read(true),
	};
	if flags & libc::O_APPEND != 0 {
		o.append(true);
	}
	if flags & libc::O_TRUNC != 0 {
		o.truncate(true);
	}
	o
}

pub fn errno(e: io::Error) -> i32 {
	e.raw_os_error().unwrap_or(libc::EIO)
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::atomic::AtomicBool;
	use std::sync::mpsc;

	fn local(tag: &str, view: &str) -> (Local, PathBuf) {
		let dir = std::env::temp_dir().join(format!("qorpera-local-{tag}-{}", std::process::id()));
		(Local::open(&dir, None, view, (1000, 1000), None).unwrap(), dir)
	}

	struct Sealed<'a>(&'a Local, u64);

	impl Drop for Sealed<'_> {
		fn drop(&mut self) {
			self.0.unseal(self.1);
		}
	}

	type Park = (&'static str, PathBuf, std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

	static PARK: Mutex<Vec<Park>> = Mutex::new(Vec::new());

	pub(super) fn parked(point: &str, disk: &Path) {
		let mut parks = PARK.lock().unwrap();
		let Some(at) = parks.iter().position(|(p, at, _, _)| *p == point && at == disk) else { return };
		let (_, _, parked, go) = parks.remove(at);
		drop(parks);
		let _ = parked.send(());
		let _ = go.recv();
	}

	struct Parked {
		point: &'static str,
		disk: PathBuf,
		stopped: std::sync::mpsc::Receiver<()>,
		go: Option<std::sync::mpsc::Sender<()>>,
	}

	impl Parked {
		fn stopped(&self, wait: Duration) -> bool {
			self.stopped.recv_timeout(wait).is_ok()
		}

		fn go(&mut self) {
			self.go.take();
		}
	}

	impl Drop for Parked {
		fn drop(&mut self) {
			PARK.lock().unwrap().retain(|(p, at, _, _)| !(*p == self.point && *at == self.disk));
		}
	}

	fn park(point: &'static str, disk: &Path) -> Parked {
		let (parked, stopped) = std::sync::mpsc::channel();
		let (go, until) = std::sync::mpsc::channel();
		PARK.lock().unwrap().push((point, disk.to_path_buf(), parked, until));
		Parked { point, disk: disk.to_path_buf(), stopped, go: Some(go) }
	}

	#[test]
	fn seeds_and_git_files() {
		assert!(git_file("code/o/n/repo.git/config") && git_file("code/o/n/repo.git/hooks/pre-commit"));
		assert!(git_file("code/o/n/repo.git/worktrees/w/config.worktree"));
		assert!(!git_file("code/o/n/repo.git/refs/heads/x") && !git_file("code/o/n/worktrees/w/config"));
		assert_eq!(seed_of("code/o/n/repo.git/hooks/x").as_deref(), Some("code/o/n/repo.git"));
		let worktree = Some("code/o/n/repo.git/worktrees/w");
		assert_eq!(seed_of("code/o/n/repo.git/worktrees/w/config.worktree").as_deref(), worktree);
		assert_eq!(seed_of("code/o/n/repo.git/worktrees/w").as_deref(), worktree);
		assert_eq!(seed_of("code/o/n/repo.git").as_deref(), Some("code/o/n/repo.git"));
		assert_eq!(seed_of("code/o/n/repo.git/worktrees"), None);
		assert_eq!(seed_of("code/o/n/repo.git/worktrees/w/HEAD"), None);
		assert_eq!(seed_of("code/o/n/repo.git/refs/heads"), None);
		assert_eq!(seed_of("code/o/n/worktrees/w/x"), None);
	}

	#[test]
	fn files_live_on_the_disk_by_path() {
		let (l, dir) = local("files", "v1");
		let up = Up::Mount("code/o/n/repo.git".to_string());
		let hooks = l.mkdir(up.clone(), "hooks", Area::Git, 0o755, None).unwrap();
		let hooks_ino = hooks.ino.0;
		assert!(is_local(hooks_ino) && hooks.kind == FileType::Directory);
		let (attr, fh) = l.create(Up::Local(hooks_ino), "pre-commit", Area::Git, 0o755, libc::O_WRONLY, None).unwrap();
		assert_eq!(l.write(fh, 0, b"#!/bin/sh\n").unwrap(), 10);
		l.release(fh);
		assert_eq!(l.path(attr.ino.0), Some(("code/o/n/repo.git/hooks/pre-commit".to_string(), Area::Git)));
		assert_eq!(fs::read(dir.join("git/code/o/n/repo.git/hooks/pre-commit")).unwrap(), b"#!/bin/sh\n");
		assert_eq!(l.getattr(attr.ino.0, None).unwrap().perm, 0o755);
		assert_eq!(
			l.create(Up::Local(hooks_ino), "pre-commit", Area::Git, 0o644, libc::O_WRONLY | libc::O_EXCL, None).unwrap_err(),
			libc::EEXIST
		);
		let fh = l.open_file(attr.ino.0, libc::O_RDONLY).unwrap();
		assert_eq!(l.read(fh, 2, 100).unwrap(), b"/bin/sh\n");
		l.release(fh);
		l.rename((&Up::Local(hooks_ino), "pre-commit"), (&Up::Local(hooks_ino), "post-commit"), Area::Git, true, false, None)
			.unwrap();
		assert_eq!(l.path(attr.ino.0).unwrap().0, "code/o/n/repo.git/hooks/post-commit");
		let names: Vec<String> = l.children_plus_held(hooks_ino).unwrap().into_iter().map(|c| c.2).collect();
		assert_eq!(names, ["post-commit"]);
		let roots: Vec<String> = l.entries_of("code/o/n/repo.git", Area::Git).into_iter().map(|c| c.2).collect();
		assert_eq!(roots, ["hooks"]);
		let cache = Up::Mount("code/o/n/worktrees/w".to_string());
		assert_eq!(
			l.rename((&Up::Local(hooks_ino), "post-commit"), (&cache, "x"), Area::Cache, false, false, None),
			Err(libc::EXDEV)
		);
		l.unlink(&Up::Local(hooks_ino), "post-commit", Area::Git).unwrap();
		l.rmdir(&up, "hooks", Area::Git).unwrap();
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_local_inode_is_its_areas_and_never_one_on_another_disk() {
		let (mut l, dir) = local("ids", "v1");
		let git = l.mkdir(Up::Mount("code/o/n/repo.git".to_string()), "hooks", Area::Git, 0o755, None).unwrap();
		let top = Up::Mount("p".to_string());
		let cache = l.mkdir(top.clone(), "node_modules", Area::Cache, 0o755, None).unwrap();
		assert_eq!((git.ino.0 & (LOCAL | CACHE), cache.ino.0 & (LOCAL | CACHE)), (LOCAL, LOCAL | CACHE));
		assert_eq!(l.getattr(cache.ino.0, None).unwrap().ino, cache.ino);
		let disk = dir.join("caches/d/p/t/node_modules");
		let meta = fs::symlink_metadata(&disk).unwrap();
		assert_eq!((l.id(Area::Git, &meta), l.id(Area::Cache, &meta)), (Ok(meta.ino() | LOCAL), Ok(cache.ino.0)));
		assert_eq!(l.id(Area::Git, &fs::symlink_metadata("/proc/self").unwrap()), Err(libc::EXDEV));
		fs::create_dir(disk.join("x")).unwrap();
		l.devs.1 = !l.devs.1;
		assert!(l.entries_of("p", Area::Cache).is_empty());
		assert_eq!(l.entry(top, "node_modules", Area::Cache).unwrap_err(), libc::EXDEV);
		assert_eq!(l.walk(&disk).unwrap_err().raw_os_error(), Some(libc::EXDEV));
		assert_eq!(l.entries_of("code/o/n/repo.git", Area::Git).len(), 1);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_hard_link_keeps_the_names_left() {
		let (l, dir) = local("links", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let made = |name: &str| {
			let (attr, fh) = l.create(up.clone(), name, Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
			assert_eq!(l.write(fh, 0, name.as_bytes()).unwrap() as usize, name.len());
			l.release(fh);
			attr.ino.0
		};
		let a = made("a");
		l.link(a, up.clone(), "b", Area::Cache, None).unwrap();
		l.unlink(&up, "b", Area::Cache).unwrap();
		let b = made("b");
		assert_eq!(l.path(a).unwrap().0, "code/o/n/worktrees/w/target/a");
		let fh = l.open_file(a, libc::O_RDONLY).unwrap();
		assert_eq!(l.read(fh, 0, 100).unwrap(), b"a");
		l.release(fh);
		l.link(a, up.clone(), "c", Area::Cache, None).unwrap();
		l.rename((&up, "b"), (&up, "c"), Area::Cache, false, false, None).unwrap();
		assert_eq!(l.path(a).unwrap().0, "code/o/n/worktrees/w/target/a");
		assert_eq!(l.path(b).unwrap().0, "code/o/n/worktrees/w/target/c");
		l.link(a, up.clone(), "d", Area::Cache, None).unwrap();
		l.rename((&up, "a"), (&up, "d"), Area::Cache, false, false, None).unwrap();
		assert!(l.disk(Area::Cache, "code/o/n/worktrees/w/target/a").exists());
		assert_eq!(l.path(a).unwrap().0, "code/o/n/worktrees/w/target/d");
		l.unlink(&up, "d", Area::Cache).unwrap();
		assert_eq!(l.path(a).unwrap().0, "code/o/n/worktrees/w/target/a");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn an_open_by_a_hard_links_name_never_reaches_the_file_that_took_its_place() {
		let (l, dir) = local("link-race", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let (attr, fh) = l.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.release(fh);
		let a = attr.ino.0;
		let sub = Up::Local(l.mkdir(up.clone(), "subdir", Area::Cache, 0o755, None).unwrap().ino.0);
		let victim = l.disk(Area::Cache, "code/o/n/worktrees/w/target/subdir").join("b");
		let stop = AtomicBool::new(false);
		std::thread::scope(|s| {
			let other = s.spawn(|| {
				while !stop.load(Ordering::SeqCst) {
					l.link(a, sub.clone(), "b", Area::Cache, None).unwrap();
					l.unlink(&sub, "b", Area::Cache).unwrap();
					let (_, fh) = l.create(sub.clone(), "b", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
					assert_eq!(l.write(fh, 0, b"other").unwrap(), 5);
					l.release(fh);
					assert_eq!(fs::read(&victim).unwrap(), b"other", "an open of a reached the file that took b");
					l.unlink(&sub, "b", Area::Cache).unwrap();
				}
			});
			let opens = (0..2000).try_for_each(|_| {
				let fh = l.open_file(a, libc::O_WRONLY | libc::O_TRUNC)?;
				let wrote = l.write(fh, 0, b"a");
				l.release(fh);
				wrote.map(drop)
			});
			stop.store(true, Ordering::SeqCst);
			other.join().unwrap();
			assert_eq!(opens, Ok(()));
		});
		assert_eq!(fs::read(l.disk(Area::Cache, "code/o/n/worktrees/w/target/a")).unwrap(), b"a");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_stat_or_readlink_by_a_hard_links_name_never_reaches_the_link_that_took_its_place() {
		let (l, dir) = local("stat-race", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let a = l.symlink(up.clone(), "a", Area::Cache, Path::new("to-a"), None).unwrap().ino.0;
		let sub = Up::Local(l.mkdir(up.clone(), "subdir", Area::Cache, 0o755, None).unwrap().ino.0);
		let stop = AtomicBool::new(false);
		std::thread::scope(|s| {
			let other = s.spawn(|| {
				while !stop.load(Ordering::SeqCst) {
					l.link(a, sub.clone(), "b", Area::Cache, None).unwrap();
					l.unlink(&sub, "b", Area::Cache).unwrap();
					l.symlink(sub.clone(), "b", Area::Cache, Path::new("to-other"), None).unwrap();
					l.unlink(&sub, "b", Area::Cache).unwrap();
				}
			});
			let reads = (0..2000).try_for_each(|_| {
				let attr = l.getattr(a, None)?;
				let target = l.readlink(a)?;
				if attr.ino.0 != a || attr.size != 4 || target != b"to-a" {
					return Err(-1);
				}
				Ok(())
			});
			stop.store(true, Ordering::SeqCst);
			other.join().unwrap();
			assert_eq!(reads, Ok(()), "a stat or readlink of a reached the link that took b");
		});
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn the_names_go_to_the_thread_that_waited_for_them_first() {
		let (l, dir) = local("turns", "v1");
		let held = l.names();
		let order = Mutex::new(Vec::new());
		std::thread::scope(|s| {
			let waiting = s.spawn(|| {
				let _names = l.names();
				order.lock().unwrap().push("waiting");
			});
			std::thread::sleep(Duration::from_millis(200));
			assert!(!waiting.is_finished());
			drop(held);
			let names = l.names();
			order.lock().unwrap().push("again");
			drop(names);
			waiting.join().unwrap();
		});
		assert_eq!(*order.lock().unwrap(), ["waiting", "again"]);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_hard_link_a_cache_move_leaves_on_the_disk_keeps_its_own_names() {
		let (l, dir) = local("moved-out", "v1");
		let target = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let (attr, fh) = l.create(target, "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.release(fh);
		let a = attr.ino.0;
		let modules = l.mkdir(Up::Mount("code/o/n/worktrees/w".to_string()), "node_modules", Area::Cache, 0o755, None).unwrap();
		l.link(a, Up::Local(modules.ino.0), "b", Area::Cache, None).unwrap();
		assert_eq!(l.path(a), Some(("code/o/n/worktrees/w/node_modules/b".to_string(), Area::Cache)));
		let modules = l.disk(Area::Cache, "code/o/n/worktrees/w/node_modules");
		l.moved_out(&modules.join("b")).unwrap();
		l.moved_out(&modules).unwrap();
		assert_eq!(l.path(a), Some(("code/o/n/worktrees/w/target/a".to_string(), Area::Cache)));
		assert_eq!(l.getattr(a, None).map(|attr| attr.nlink), Ok(1));
		l.release(l.open_file(a, libc::O_RDONLY).unwrap());
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_file_a_cache_move_has_sealed_changes_only_once_the_move_is_done() {
		use std::io::Read;
		let (l, dir) = local("sealed", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let (attr, fh) = l.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		let (a, disk) = (attr.ino.0, l.disk(Area::Cache, "code/o/n/worktrees/w/target/a"));
		assert_eq!(l.seal(&disk).map(|(_, ino)| ino), Err(libc::EBUSY));
		assert_eq!(l.write(fh, 0, b"ab").unwrap(), 2);
		l.release(fh);
		let (mut file, ino) = l.seal(&disk).unwrap();
		assert_eq!(ino, a);
		std::thread::scope(|s| {
			let sealed = Sealed(&l, ino);
			let opened = s.spawn(|| l.open_file(a, libc::O_WRONLY).map(drop));
			let truncated = s.spawn(|| l.setattr(a, None, None, Some(0), (None, None)).map(drop));
			let made = s.spawn(|| l.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).map(drop));
			let removed = s.spawn(|| l.unlink(&up, "a", Area::Cache).map(drop));
			let renamed = s.spawn(|| l.rename((&up, "a"), (&up, "z"), Area::Cache, false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			let waiting = [&opened, &truncated, &removed, &renamed].iter().all(|t| !t.is_finished());
			assert!(waiting && !made.is_finished());
			let fh = l.open_file(a, libc::O_RDONLY).unwrap();
			assert_eq!(l.read(fh, 0, 100).unwrap(), b"ab");
			l.release(fh);
			let mut read = Vec::new();
			file.read_to_end(&mut read).unwrap();
			assert_eq!(read, b"ab");
			l.moved_file_out(&disk, ino).unwrap();
			drop(sealed);
			for waited in [opened, truncated, made, removed, renamed] {
				assert_eq!(waited.join().unwrap(), Err(libc::ESTALE));
			}
		});
		assert!(!disk.exists() && !l.disk(Area::Cache, "code/o/n/worktrees/w/target/z").exists());
		let (attr, fh) = l.create(up.clone(), "b", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.release(fh);
		let disk = l.disk(Area::Cache, "code/o/n/worktrees/w/target/b");
		let (_, ino) = l.seal(&disk).unwrap();
		std::thread::scope(|s| {
			let sealed = Sealed(&l, ino);
			let opened = s.spawn(|| l.open_file(attr.ino.0, libc::O_WRONLY | libc::O_TRUNC));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!opened.is_finished());
			drop(sealed);
			let fh = opened.join().unwrap().unwrap();
			assert_eq!(l.seal(&disk).map(|(_, ino)| ino), Err(libc::EBUSY));
			l.release(fh);
		});
		let (_, ino) = l.seal(&disk).unwrap();
		let (_, fh) = l.create(up.clone(), "c", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.write(fh, 0, b"c").unwrap();
		l.release(fh);
		std::thread::scope(|s| {
			let sealed = Sealed(&l, ino);
			let over = s.spawn(|| l.rename((&up, "c"), (&up, "b"), Area::Cache, false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!over.is_finished());
			l.moved_file_out(&disk, ino).unwrap();
			drop(sealed);
			over.join().unwrap().unwrap();
		});
		assert_eq!(fs::read(&disk).unwrap(), b"c");
		let (_, ino) = l.seal(&disk).unwrap();
		fs::write(disk.with_file_name("d"), "d").unwrap();
		fs::rename(disk.with_file_name("d"), &disk).unwrap();
		assert_eq!(l.moved_file_out(&disk, ino), Err(libc::EBUSY));
		l.unseal(ino);
		assert_eq!(fs::read(&disk).unwrap(), b"d");
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_cache_file_open_for_writing_is_sealed_once_it_is_let_go_of_or_not_at_all() {
		let (l, dir) = local("seal-name", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/node_modules".to_string());
		let (attr, fh) = l.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		let a = attr.ino.0;
		let started = Instant::now();
		assert_eq!(l.seal_name(&up, "a", Area::Cache, Duration::from_millis(200)).map(|s| s.1), Err(libc::EBUSY));
		assert!(started.elapsed() >= Duration::from_millis(200));
		std::thread::scope(|s| {
			let sealing = s.spawn(|| l.seal_name(&up, "a", Area::Cache, Duration::from_secs(10)).map(|(_, ino, disk)| (ino, disk)));
			std::thread::sleep(Duration::from_millis(300));
			let waiting = !sealing.is_finished();
			l.release(fh);
			assert!(waiting);
			let disk = l.disk(Area::Cache, "code/o/n/worktrees/w/node_modules/a");
			assert_eq!(sealing.join().unwrap(), Ok((a, disk)));
		});
		let started = Instant::now();
		assert_eq!(l.seal_name(&up, "a", Area::Cache, Duration::from_secs(10)).map(|s| s.1), Err(libc::EBUSY));
		assert!(started.elapsed() < Duration::from_secs(5));
		l.unseal(a);
		assert_eq!(l.seal_name(&up, "a", Area::Cache, Duration::ZERO).map(|s| s.1), Ok(a));
		assert_eq!(l.seal_name(&up, "b", Area::Cache, Duration::ZERO).map(|s| s.1), Err(libc::ENOENT));
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_placed_file_takes_its_name_whole_and_one_undone_gives_it_back() {
		let (l, dir) = local("place", "v1");
		let up = Up::Mount("code/o/n/worktrees/w".to_string());
		let disk = |name: &str| l.disk(Area::Cache, &format!("code/o/n/worktrees/w/{name}"));
		let ino = |name: &str| l.entry(up.clone(), name, Area::Cache).map(|a| a.ino.0);
		l.place(&up, "a.log", Area::Cache, b"new", true, false, None).unwrap().keep();
		assert_eq!(fs::read(disk("a.log")).unwrap(), b"new");
		assert_eq!(fs::metadata(disk("a.log")).unwrap().permissions().mode() & 0o777, 0o755);
		l.place(&up, "c.log", Area::Cache, b"new", false, false, None).unwrap().undo();
		assert_eq!(ino("c.log"), Err(libc::ENOENT));
		let (old, fh) = l.create(up.clone(), "b.log", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.write(fh, 0, b"old").unwrap();
		l.release(fh);
		l.mkdir(up.clone(), "d", Area::Cache, 0o755, None).unwrap();
		assert_eq!(l.place(&up, "b.log", Area::Cache, b"x", false, true, None).map(drop), Err(libc::EEXIST));
		assert_eq!(l.place(&up, "d", Area::Cache, b"x", false, false, None).map(drop), Err(libc::EISDIR));
		let placed = l.place(&up, "b.log", Area::Cache, b"newer", false, false, None).unwrap();
		assert_eq!(fs::read(disk("b.log")).unwrap(), b"newer");
		assert_ne!(ino("b.log"), Ok(old.ino.0));
		placed.undo();
		assert_eq!(fs::read(disk("b.log")).unwrap(), b"old");
		assert_eq!(ino("b.log"), Ok(old.ino.0));
		l.place(&up, "b.log", Area::Cache, b"newer", false, false, None).unwrap().keep();
		assert_eq!(fs::read(disk("b.log")).unwrap(), b"newer");
		assert_ne!(ino("b.log"), Ok(old.ino.0));
		let (e, fh) = l.create(up.clone(), "e.log", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		l.release(fh);
		let (_, sealed, at) = l.seal_name(&up, "e.log", Area::Cache, Duration::ZERO).unwrap();
		assert_eq!(sealed, e.ino.0);
		std::thread::scope(|s| {
			let sealed = Sealed(&l, sealed);
			let placing = s.spawn(|| l.place(&up, "e.log", Area::Cache, b"x", false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!placing.is_finished());
			l.moved_file_out(&at, sealed.1).unwrap();
			drop(sealed);
			assert_eq!(placing.join().unwrap(), Err(libc::ESTALE));
		});
		assert!(!disk("e.log").exists());
		let gone = || fs::read_dir(&l.gone.dir).unwrap().count() == 0;
		let started = Instant::now();
		while !gone() && started.elapsed() < Duration::from_secs(5) {
			std::thread::sleep(Duration::from_millis(20));
		}
		assert!(gone());
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn another_views_git_files_go_and_its_caches_stay() {
		let (l, dir) = local("views", "v1");
		l.put("code/o/n/repo.git/config", Some(b"[core]\n"), false).unwrap();
		l.mark_seeded("code/o/n/repo.git");
		l.mkdir(Up::Mount("code/o/n/worktrees/w".to_string()), "node_modules", Area::Cache, 0o755, None).unwrap();
		drop(l);
		let again = Local::open(&dir, None, "v1", (0, 0), None).unwrap();
		assert!(again.seeded("code/o/n/repo.git") && dir.join("git/code/o/n/repo.git/config").exists());
		drop(again);
		let other = Local::open(&dir, None, "v2", (0, 0), None).unwrap();
		assert!(!other.seeded("code/o/n/repo.git") && !dir.join("git/code/o/n/repo.git/config").exists());
		assert!(other.disk(Area::Cache, "code/o/n/worktrees/w/node_modules").is_dir());
		let tops: Vec<String> = other.entries_of("code/o/n/worktrees/w", Area::Cache).into_iter().map(|e| e.2).collect();
		assert_eq!(tops, ["node_modules"]);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn caches_live_by_the_folder_they_are_in_and_move_or_go_with_it() {
		let (l, dir) = local("mirrors", "v1");
		let made = |up: Up, name: &str| l.mkdir(up, name, Area::Cache, 0o755, None).unwrap().ino.0;
		let file = |up: Up, name: &str| {
			let (attr, fh) = l.create(up, name, Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
			l.release(fh);
			attr.ino.0
		};
		let store = made(Up::Mount(String::new()), ".pnpm-store");
		assert_eq!(l.path(store), Some((".pnpm-store".to_string(), Area::Cache)));
		assert!(dir.join("caches/t/.pnpm-store").is_dir());
		let modules = made(Up::Mount("a/b".to_string()), "node_modules");
		let x = file(Up::Local(modules), "x.js");
		assert!(dir.join("caches/d/a/d/b/t/node_modules/x.js").is_file());
		assert!(l.is_top("a/b", "node_modules") && !l.is_top("a", "b") && !l.is_top("a/b", "x.js"));
		assert!(l.tops("a/b") && !l.tops("a") && l.has_caches("a") && !l.has_caches("c"));
		assert_eq!(l.mirrors("a"), ["b"]);
		let moving = |path: &str, name: &str| l.moving_below(path, &[name.to_string()]);
		file(Up::Mount("e".to_string()), "dist");
		assert!(moving("a", "node_modules") && moving("a/b", "node_modules") && !moving("a", "dist") && !moving("e", "dist"));
		made(Up::Mount("c/old".to_string()), "dist");
		l.renamed("a", "c");
		assert!(!l.has_caches("a") && !l.is_top("c/old", "dist") && l.mirrors("c") == ["b"]);
		assert_eq!(l.path(x), Some(("c/b/node_modules/x.js".to_string(), Area::Cache)));
		assert!(l.getattr(x, None).is_ok());
		let built = made(Up::Mount("c/b".to_string()), "dist");
		let y = file(Up::Local(built), "y.js");
		assert_eq!(l.convert("c/b", "dist", true).unwrap(), true);
		assert!(!l.is_top("c/b", "dist") && l.is_top("c/b/dist", "y.js"));
		assert_eq!(l.name(y), Some((Up::Mount("c/b/dist".to_string()), "y.js".to_string(), Area::Cache)));
		assert!(l.whole("c/b/dist") && l.moving_below("c", &[]) && !l.moving_below("e", &[]));
		let again = made(Up::Mount("c/b".to_string()), "dist");
		assert_eq!(l.convert("c/b", "dist", true).unwrap(), false);
		assert!(l.is_top("c/b", "dist") && l.is_top("c/b/dist", "y.js"));
		let tracked = made(Up::Mount("e".to_string()), "logs");
		let kept = file(Up::Local(tracked), "keep.log");
		assert_eq!(l.convert("e", "logs", false).unwrap(), true);
		assert!(l.is_top("e/logs", "keep.log") && !l.whole("e/logs") && !l.moving_below("e", &[]));
		let more = made(Up::Mount("e".to_string()), "logs");
		let (twin, new) = (file(Up::Local(more), "keep.log"), file(Up::Local(more), "new.log"));
		assert_eq!(l.convert("e", "logs", false).unwrap(), true);
		assert!(!l.is_top("e", "logs") && l.is_top("e/logs", "keep.log") && l.is_top("e/logs", "new.log"));
		assert_eq!(l.name(new), Some((Up::Mount("e/logs".to_string()), "new.log".to_string(), Area::Cache)));
		assert!(l.name(kept).is_some() && l.name(twin).is_none() && l.name(more).is_none());
		assert!(!l.whole("e/logs") && !dir.join("caches/d/e/t/logs").exists());
		l.gone_top("c/b", "dist");
		assert!(!l.is_top("c/b", "dist") && l.name(again).is_none() && l.getattr(again, None) == Err(libc::ESTALE));
		l.drop_mirror("c");
		assert!(!l.has_caches("c") && l.name(x).is_none() && l.name(modules).is_none() && l.name(y).is_none());
		let z = file(Up::Mount("d".to_string()), "out");
		l.renamed("d", "code/o/n/repo.git/d");
		assert!(!l.has_caches("d") && !l.has_caches("code/o/n/repo.git/d") && l.name(z).is_none());
		assert_eq!(l.path(store), Some((".pnpm-store".to_string(), Area::Cache)));
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn the_caches_of_5ds_program_go_at_the_start() {
		let dir = std::env::temp_dir().join(format!("qorpera-local-old-cache-{}", std::process::id()));
		fs::create_dir_all(dir.join("cache/code/o/n/worktrees/w/node_modules")).unwrap();
		fs::create_dir_all(dir.join("gone/1-0/x")).unwrap();
		let l = Local::open(&dir, None, "v1", (0, 0), None).unwrap();
		assert!(!dir.join("cache").exists());
		assert!(l.entries_of("code/o/n/worktrees/w", Area::Cache).is_empty());
		drop(l);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn programs_given_one_cache_folder_share_its_caches_and_each_keeps_its_own_gone() {
		let base = std::env::temp_dir().join(format!("qorpera-local-shared-{}", std::process::id()));
		let shared = base.join("cache");
		fs::DirBuilder::new().recursive(true).mode(0o700).create(&shared).unwrap();
		fs::create_dir_all(base.join("a/caches/t/node_modules")).unwrap();
		fs::create_dir_all(shared.join("gone/1-0/x")).unwrap();
		fs::create_dir_all(shared.join("gone/p-1-1-0/y")).unwrap();
		let a = Local::open(&base.join("a"), Some(&shared), "v1", (0, 0), None).unwrap();
		assert!(!base.join("a/caches").exists());
		a.mkdir(Up::Mount("p".to_string()), "node_modules", Area::Cache, 0o755, None).unwrap();
		assert!(shared.join("caches/d/p/t/node_modules").is_dir());
		assert!(a.gone(Area::Cache).starts_with(&shared) && a.gone(Area::Git).starts_with(base.join("a")));
		let b = Local::open(&base.join("b"), Some(&shared), "v2", (0, 0), None).unwrap();
		let tops = |l: &Local| l.entries_of("p", Area::Cache).into_iter().map(|e| e.2).collect::<Vec<_>>();
		assert_eq!(tops(&b), ["node_modules"]);
		assert!(a.gone(Area::Cache).is_dir() && b.gone(Area::Cache).is_dir());
		let left = || shared.join("gone/1-0").exists() || shared.join("gone/p-1-1-0").exists();
		let started = Instant::now();
		while left() && started.elapsed() < Duration::from_secs(5) {
			std::thread::sleep(Duration::from_millis(20));
		}
		assert!(!left());
		b.gone_top("p", "node_modules");
		assert!(tops(&a).is_empty() && a.gone(Area::Cache).is_dir());
		a.mkdir(Up::Mount("p".to_string()), "dist", Area::Cache, 0o755, None).unwrap();
		drop(a);
		let again = Local::open(&base.join("a"), Some(&shared), "v1", (0, 0), None).unwrap();
		assert_eq!(tops(&again), ["dist"]);
		let open = |root: &str, caches: &str| Local::open(&base.join(root), Some(&base.join(caches)), "v1", (0, 0), None);
		let unusable = |r: io::Result<Local>| r.err().is_some_and(|e| e.to_string().starts_with(UNUSABLE));
		assert!(unusable(open("c", "missing")) && !base.join("missing").exists());
		fs::DirBuilder::new().recursive(true).mode(0o700).create(base.join("c/caches")).unwrap();
		assert!(unusable(open("c", "c/caches")) && unusable(open("d/local", "d")));
		fs::DirBuilder::new().mode(0o755).create(base.join("wide")).unwrap();
		fs::set_permissions(base.join("wide"), fs::Permissions::from_mode(0o755)).unwrap();
		std::os::unix::fs::symlink(&shared, base.join("link")).unwrap();
		assert!(unusable(open("e", "wide")) && unusable(open("e", "link")));
		let long = base.join("l".repeat(CACHE_DIR_MAX));
		fs::DirBuilder::new().mode(0o700).create(&long).unwrap();
		assert!(unusable(Local::open(&base.join("e"), Some(&long), "v1", (0, 0), None)));
		assert!(unusable(Local::open(&base.join("e"), Some(Path::new("cache")), "v1", (0, 0), None)));
		let same = open("f", "f").unwrap();
		same.mkdir(Up::Mount(String::new()), ".pnpm-store", Area::Cache, 0o755, None).unwrap();
		assert!(base.join("f/caches/t/.pnpm-store").is_dir());
		drop((b, again, same));
		fs::remove_dir_all(&base).unwrap();
	}

	fn sharing(tag: &str) -> (Local, Local, PathBuf) {
		let base = std::env::temp_dir().join(format!("qorpera-local-{tag}-{}", std::process::id()));
		let shared = base.join("cache");
		fs::DirBuilder::new().recursive(true).mode(0o700).create(&shared).unwrap();
		let a = Local::open(&base.join("a"), Some(&shared), "v1", (0, 0), None).unwrap();
		let b = Local::open(&base.join("b"), Some(&shared), "v2", (0, 0), None).unwrap();
		(a, b, base)
	}

	#[test]
	fn no_program_takes_off_caches_another_shares_for_a_folder_its_own_view_has_not() {
		let (a, b, base) = sharing("shared-keep");
		assert!(a.shared() && b.shared());
		b.mkdir(Up::Mount("p/q".to_string()), "node_modules", Area::Cache, 0o755, None).unwrap();
		a.drop_mirror("p");
		assert!(a.has_caches("p") && a.is_top("p/q", "node_modules"));
		assert!(!a.renamed("r", "p"));
		assert!(b.is_top("p/q", "node_modules"));
		a.mkdir(Up::Mount("s".to_string()), "dist", Area::Cache, 0o755, None).unwrap();
		assert!(a.renamed("s", "t"));
		assert!(b.is_top("t", "dist") && !b.has_caches("s"));
		assert!(!b.renamed("s", "t"));
		let (alone, dir) = local("shared-alone", "v1");
		alone.mkdir(Up::Mount("p".to_string()), "node_modules", Area::Cache, 0o755, None).unwrap();
		assert!(!alone.shared());
		alone.drop_mirror("p");
		assert!(!alone.has_caches("p"));
		drop((a, b, alone));
		fs::remove_dir_all(&base).unwrap();
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_folders_caches_another_program_moved_while_this_one_waited_are_not_moved_again() {
		let (a, b, base) = sharing("shared-renaming");
		a.mkdir(Up::Mount("s".to_string()), "dist", Area::Cache, 0o755, None).unwrap();
		let held = File::open(a.mirror("")).unwrap();
		crate::viewfile::flock(&held, libc::LOCK_EX).unwrap();
		std::thread::scope(|s| {
			let renamed = s.spawn(|| a.renamed("s", "t"));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!renamed.is_finished());
			fs::rename(b.mirror("s"), b.mirror("t")).unwrap();
			drop(held);
			assert!(!renamed.join().unwrap());
		});
		assert!(b.is_top("t", "dist") && a.is_top("t", "dist") && !a.has_caches("s"));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_cache_another_program_holds_is_not_removed_and_a_removal_that_has_its_record_is_waited_for() {
		let (a, b, base) = sharing("shared-held");
		let up = Up::Mount("p".to_string());
		let modules = b.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, None).unwrap().ino.0;
		let (attr, fh) = b.create(Up::Local(modules), "x.js", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		let any = |_: &Record, there: bool| there;
		assert_eq!(a.remove_old("p", "node_modules", any).unwrap(), Removal::Nothing);
		b.release(fh);
		assert_eq!(a.remove_old("p", "node_modules", any).unwrap(), Removal::Nothing);
		assert!(a.is_top("p", "node_modules"));
		b.let_go_idle_tops(Duration::ZERO);
		let record = a.record("p", "node_modules");
		let old = std::time::SystemTime::now() - 2 * records::TOUCH_AFTER;
		File::options().write(true).open(&record).unwrap().set_modified(old).unwrap();
		let fh = b.open_file(attr.ino.0, libc::O_RDONLY).unwrap();
		assert!(records::read_path(&record).unwrap().used > old);
		b.release(fh);
		b.let_go_idle_tops(Duration::ZERO);
		let removing = File::open(&record).unwrap();
		crate::viewfile::flock(&removing, libc::LOCK_EX).unwrap();
		std::thread::scope(|s| {
			let held = s.spawn(|| b.hold_dir(modules));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!held.is_finished());
			drop(removing);
			b.let_go_top(held.join().unwrap().unwrap().expect("a held top entry"));
		});
		b.let_go_idle_tops(Duration::ZERO);
		let Removal::Cache(gone) = a.remove_old("p", "node_modules", any).unwrap() else { panic!("a removed cache") };
		assert!(!a.is_top("p", "node_modules") && !record.exists());
		fs::remove_dir_all(gone).unwrap();
		let dist = a.record("p", "dist");
		records::write(&records::open(&dist).unwrap(), Kind::Name, a.view()).unwrap();
		let removing = File::open(&dist).unwrap();
		crate::viewfile::flock(&removing, libc::LOCK_EX).unwrap();
		std::thread::scope(|s| {
			let made = s.spawn(|| b.mkdir(up.clone(), "dist", Area::Cache, 0o755, Some(Kind::Kept)).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!made.is_finished());
			fs::remove_file(&dist).unwrap();
			drop(removing);
			made.join().unwrap().unwrap();
		});
		let written = records::read_path(&dist).unwrap();
		assert_eq!((written.kind, written.view.as_deref()), (Kind::Kept, Some(b.view())));
		assert!(a.is_top("p", "dist"));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_rename_onto_a_cache_another_program_is_removing_waits_for_the_removal() {
		let (a, b, base) = sharing("shared-rename-removed");
		let up = Up::Mount("p".to_string());
		let modules = a.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, None).unwrap().ino.0;
		let (_, fh) = a.create(Up::Local(modules), "x.js", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		a.write(fh, 0, b"x").unwrap();
		a.release(fh);
		a.mkdir(up.clone(), "dist", Area::Cache, 0o755, None).unwrap();
		a.let_go_idle_tops(Duration::ZERO);
		let any = |_: &Record, there: bool| there;
		let (got_there, go_on) = pause_at(&b, "removing");
		let gone = std::thread::scope(|s| {
			let go_on = go_on;
			let removed = s.spawn(|| b.remove_old("p", "dist", any));
			got_there.recv_timeout(Duration::from_secs(10)).expect("the removal paused");
			let rename = || a.rename((&up, "node_modules"), (&up, "dist"), Area::Cache, false, false, None).map(drop);
			let renamed = s.spawn(rename);
			std::thread::sleep(Duration::from_millis(300));
			assert!(!renamed.is_finished());
			drop(go_on);
			let Removal::Cache(gone) = removed.join().unwrap().unwrap() else { panic!("a removed cache") };
			renamed.join().unwrap().unwrap();
			gone
		});
		assert_eq!(fs::read(a.disk(Area::Cache, "p/dist").join("x.js")).unwrap(), b"x");
		assert!(a.is_top("p", "dist") && !a.is_top("p", "node_modules") && !a.record("p", "node_modules").exists());
		fs::remove_dir_all(gone).unwrap();
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn an_exchange_of_two_caches_swaps_their_records_and_the_holds_on_them() {
		let (a, b, base) = sharing("shared-exchange");
		let up = Up::Mount("p".to_string());
		let modules = b.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, Some(Kind::Name)).unwrap().ino.0;
		b.mkdir(up.clone(), "dist", Area::Cache, 0o755, Some(Kind::Kept)).unwrap();
		let (_, fh) = b.create(Up::Local(modules), "x.js", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.rename((&up, "node_modules"), (&up, "dist"), Area::Cache, false, true, None).unwrap();
		b.let_go_idle_tops(Duration::ZERO);
		let any = |_: &Record, there: bool| there;
		assert_eq!(a.remove_old("p", "dist", any).unwrap(), Removal::Nothing);
		assert_eq!(records::read_path(&a.record("p", "dist")).unwrap().kind, Kind::Kept);
		assert_eq!(records::read_path(&a.record("p", "node_modules")).unwrap().kind, Kind::Name);
		let Removal::Cache(gone) = a.remove_old("p", "node_modules", any).unwrap() else { panic!("a removed cache") };
		assert!(a.is_top("p", "dist") && !a.is_top("p", "node_modules"));
		assert!(b.disk(Area::Cache, "p/dist").join("x.js").exists());
		fs::remove_dir_all(gone).unwrap();
		b.release(fh);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_new_caches_record_never_takes_the_place_of_one_another_program_made_at_its_name_meanwhile() {
		let (a, b, base) = sharing("shared-made");
		let up = Up::Mount("p".to_string());
		let recorded = |name: &str| records::read_path(&a.record("p", name)).map(|r| (r.kind, r.view));
		let (_, fh) = b.create(up.clone(), "dist", Area::Cache, 0o644, libc::O_WRONLY, Some(Kind::Kept)).unwrap();
		assert_eq!(a.mkdir(up.clone(), "dist", Area::Cache, 0o755, Some(Kind::Name)).map(drop), Err(libc::EEXIST));
		assert_eq!(recorded("dist"), Some((Kind::Kept, Some(b.view().to_string()))));
		b.release(fh);
		let (got_there, go_on) = pause_at(&a, "record_new");
		std::thread::scope(|s| {
			let go_on = go_on;
			let made = s.spawn(|| a.mkdir(up.clone(), "out", Area::Cache, 0o755, Some(Kind::Name)).map(drop));
			got_there.recv_timeout(Duration::from_secs(10)).expect("the mkdir paused");
			let created = s.spawn(|| {
				let created = b.create(up.clone(), "out", Area::Cache, 0o644, libc::O_WRONLY, Some(Kind::Kept));
				created.map(|(_, fh)| b.release(fh))
			});
			std::thread::sleep(Duration::from_millis(300));
			assert!(!created.is_finished());
			drop(go_on);
			made.join().unwrap().unwrap();
			assert_eq!(created.join().unwrap(), Err(libc::EISDIR));
		});
		assert_eq!(recorded("out"), Some((Kind::Name, Some(a.view().to_string()))));
		assert!(a.is_top("p", "out"));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_new_entry_where_the_mount_found_a_cache_gone_since_is_judged_again_and_never_takes_its_record() {
		let (a, b, base) = sharing("shared-gone");
		let up = Up::Mount("p".to_string());
		let recorded = |name: &str| records::read_path(&a.record("p", name)).map(|r| (r.kind, r.view));
		let modules = a.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, Some(Kind::Name)).unwrap().ino.0;
		let (attr, fh) = a.create(Up::Local(modules), "x.js", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		a.release(fh);
		b.mkdir(up.clone(), "dist", Area::Cache, 0o755, Some(Kind::Name)).unwrap();
		assert!(a.is_top("p", "dist"));
		b.rmdir(&up, "dist", Area::Cache).unwrap();
		let stale = [
			a.create(up.clone(), "dist", Area::Cache, 0o644, libc::O_WRONLY, None).map(|(_, fh)| a.release(fh)),
			a.mkdir(up.clone(), "dist", Area::Cache, 0o755, None).map(drop),
			a.symlink(up.clone(), "dist", Area::Cache, Path::new("x"), None).map(drop),
			a.link(attr.ino.0, up.clone(), "dist", Area::Cache, None).map(drop),
			a.place(&up, "dist", Area::Cache, b"x", false, false, None).map(Placed::keep),
			a.rename((&up, "node_modules"), (&up, "dist"), Area::Cache, false, false, None).map(drop),
		];
		assert_eq!(stale, [Err(libc::ESTALE); 6]);
		assert!(!a.is_top("p", "dist") && a.is_top("p", "node_modules"));
		assert_eq!(recorded("dist"), Some((Kind::Name, Some(b.view().to_string()))));
		let (_, fh) = a.create(up.clone(), "dist", Area::Cache, 0o644, libc::O_WRONLY, Some(Kind::Kept)).unwrap();
		a.release(fh);
		assert_eq!(recorded("dist"), Some((Kind::Kept, Some(a.view().to_string()))));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_removal_tells_whether_it_took_the_cache_its_record_alone_or_nothing() {
		let (a, b, base) = sharing("shared-removal");
		b.mkdir(Up::Mount("p".to_string()), "node_modules", Area::Cache, 0o755, Some(Kind::Name)).unwrap();
		let left = a.record("p", "dist");
		records::write(&records::open(&left).unwrap(), Kind::Name, a.view()).unwrap();
		let any = |_: &Record, _: bool| true;
		assert_eq!(a.remove_old("p", "dist", any).unwrap(), Removal::Record);
		assert!(!left.exists());
		assert_eq!(a.remove_old("p", "dist", any).unwrap(), Removal::Nothing);
		let Removal::Cache(gone) = a.remove_old("p", "node_modules", any).unwrap() else { panic!("a removed cache") };
		assert!(!a.is_top("p", "node_modules") && !a.record("p", "node_modules").exists());
		fs::remove_dir_all(gone).unwrap();
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_worktrees_caches_a_program_has_to_move_are_not_removed() {
		let (a, b, base) = sharing("shared-moves");
		let worktree = "code/o/n/worktrees/w";
		assert!(a.no_moves(worktree).unwrap().is_some());
		a.cache.lock().unwrap().track(worktree);
		a.hold_moves();
		for program in [&a, &b] {
			assert_eq!(program.no_moves(worktree).map(drop).map_err(|e| e.kind()), Err(io::ErrorKind::WouldBlock));
		}
		let generation = a.cache.lock().unwrap().generation(worktree);
		a.cache.lock().unwrap().moved(worktree, crate::cache::TRACKED, generation);
		a.hold_moves();
		assert!(b.no_moves(worktree).unwrap().is_some());
		let (alone, dir) = local("moves-alone", "v1");
		assert!(alone.no_moves(worktree).unwrap().is_none());
		drop((a, b, alone));
		fs::remove_dir_all(&base).unwrap();
		fs::remove_dir_all(&dir).unwrap();
	}

	fn pause_at(local: &Local, at: &'static str) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
		let ((there, got_there), (go_on, going_on)) = (mpsc::channel(), mpsc::channel());
		let paused = move || {
			there.send(()).unwrap();
			let _ = going_on.recv();
		};
		local.paused.lock().unwrap().insert(at, Box::new(paused));
		(got_there, go_on)
	}

	#[test]
	fn a_refresh_of_the_moves_locks_from_before_a_move_was_asked_for_keeps_the_lock_taken_for_it() {
		let (a, b, base) = sharing("shared-moves-refresh");
		let worktree = "code/o/n/worktrees/w";
		let (got_there, go_on) = pause_at(&a, "hold_moves");
		std::thread::scope(|s| {
			let go_on = go_on;
			let refresh = s.spawn(|| a.hold_moves());
			got_there.recv_timeout(Duration::from_secs(10)).expect("the refresh paused");
			let asked = s.spawn(|| {
				a.cache.lock().unwrap().track(worktree);
				a.hold_moves();
			});
			std::thread::sleep(Duration::from_millis(300));
			drop(go_on);
			refresh.join().unwrap();
			asked.join().unwrap();
		});
		assert_eq!(b.no_moves(worktree).map(drop).map_err(|e| e.kind()), Err(io::ErrorKind::WouldBlock));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn an_open_in_another_program_waits_for_a_rename_of_caches_to_move_their_records() {
		let (a, b, base) = sharing("shared-rename-open");
		let up = Up::Mount("p".to_string());
		let modules = a.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, None).unwrap().ino.0;
		let (_, fh) = a.create(Up::Local(modules), "x.js", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		a.release(fh);
		a.mkdir(up.clone(), "dist", Area::Cache, 0o755, None).unwrap();
		a.let_go_idle_tops(Duration::ZERO);
		let opened_between = |top: &str, rename: &(dyn Fn() + Sync)| {
			let (got_there, go_on) = pause_at(&a, "records_renamed");
			std::thread::scope(|s| {
				let go_on = go_on;
				let renamed = s.spawn(move || rename());
				got_there.recv_timeout(Duration::from_secs(10)).expect("the rename paused");
				let opened = s.spawn(|| {
					let top = b.entry(up.clone(), top, Area::Cache).unwrap().ino.0;
					b.open_file(b.entry(Up::Local(top), "x.js", Area::Cache).unwrap().ino.0, libc::O_RDONLY).unwrap()
				});
				std::thread::sleep(Duration::from_millis(300));
				assert!(!opened.is_finished());
				drop(go_on);
				renamed.join().unwrap();
				opened.join().unwrap()
			})
		};
		let any = |_: &Record, there: bool| there;
		let fh = opened_between("dist", &|| {
			a.rename((&up, "node_modules"), (&up, "dist"), Area::Cache, false, true, None).unwrap();
		});
		a.let_go_idle_tops(Duration::ZERO);
		assert_eq!(a.remove_old("p", "dist", any).unwrap(), Removal::Nothing);
		b.release(fh);
		b.let_go_idle_tops(Duration::ZERO);
		let fh = opened_between("out", &|| {
			a.rename((&up, "dist"), (&up, "out"), Area::Cache, false, false, None).unwrap();
		});
		a.let_go_idle_tops(Duration::ZERO);
		assert_eq!(a.remove_old("p", "out", any).unwrap(), Removal::Nothing);
		b.release(fh);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_seal_a_release_wakes_finds_the_writers_lock_let_go_of() {
		let (l, dir) = local("seal-woken", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/node_modules".to_string());
		let (attr, fh) = l.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		let (got_there, go_on) = pause_at(&l, "released");
		std::thread::scope(|s| {
			let go_on = go_on;
			let sealing = s.spawn(|| l.seal_name(&up, "a", Area::Cache, Duration::from_secs(10)).map(|s| s.1));
			std::thread::sleep(Duration::from_millis(300));
			let released = s.spawn(|| l.release(fh));
			got_there.recv_timeout(Duration::from_secs(10)).expect("the release paused");
			assert_eq!(sealing.join().unwrap(), Ok(attr.ino.0));
			drop(go_on);
			released.join().unwrap();
		});
		l.unseal(attr.ino.0);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn another_programs_renames_and_removals_of_a_file_a_cache_move_has_wait_for_it() {
		let (a, b, base) = sharing("shared-names");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = |name: &str| a.disk(Area::Cache, &format!("code/o/n/worktrees/w/target/{name}"));
		for (name, bytes) in [("x", "mine"), ("y", "peer"), ("u", "gone"), ("v", "away")] {
			let (_, fh) = b.create(up.clone(), name, Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
			b.write(fh, 0, bytes.as_bytes()).unwrap();
			b.release(fh);
		}
		let (_, ino) = a.seal(&disk("x")).unwrap();
		std::thread::scope(|s| {
			let sealed = Sealed(&a, ino);
			let over = s.spawn(|| b.rename((&up, "y"), (&up, "x"), Area::Cache, false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!over.is_finished());
			a.moved_file_out(&disk("x"), ino).unwrap();
			drop(sealed);
			over.join().unwrap().unwrap();
		});
		assert_eq!(fs::read(disk("x")).unwrap(), b"peer");
		let (_, u) = a.seal(&disk("u")).unwrap();
		let (_, v) = a.seal(&disk("v")).unwrap();
		std::thread::scope(|s| {
			let sealed = (Sealed(&a, u), Sealed(&a, v));
			let removed = s.spawn(|| b.unlink(&up, "u", Area::Cache).map(drop));
			let renamed = s.spawn(|| b.rename((&up, "v"), (&up, "w"), Area::Cache, false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!removed.is_finished() && !renamed.is_finished());
			a.moved_file_out(&disk("u"), u).unwrap();
			a.moved_file_out(&disk("v"), v).unwrap();
			drop(sealed);
			assert_eq!(removed.join().unwrap(), Err(libc::ESTALE));
			assert_eq!(renamed.join().unwrap(), Err(libc::ESTALE));
		});
		assert!(!disk("w").exists());
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_cache_move_and_another_programs_writes_to_the_file_wait_for_each_other() {
		use std::io::Read;
		let (a, b, base) = sharing("shared-seal");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = |name: &str| a.disk(Area::Cache, &format!("code/o/n/worktrees/w/target/{name}"));
		let (attr, fh) = b.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		let ino = attr.ino.0;
		assert_eq!(a.seal(&disk("a")).map(|(_, ino)| ino), Err(libc::EBUSY));
		let started = Instant::now();
		assert_eq!(a.seal_name(&up, "a", Area::Cache, Duration::from_secs(10)).map(|s| s.1), Err(libc::EBUSY));
		assert!(started.elapsed() < Duration::from_secs(5));
		assert_eq!(b.write(fh, 0, b"ab").unwrap(), 2);
		b.release(fh);
		let (mut file, sealed) = a.seal(&disk("a")).unwrap();
		assert_eq!(sealed, ino);
		std::thread::scope(|s| {
			let sealed = Sealed(&a, ino);
			let opened = s.spawn(|| b.open_file(ino, libc::O_WRONLY).map(drop));
			let emptied = s.spawn(|| b.open_file(ino, libc::O_WRONLY | libc::O_TRUNC).map(drop));
			let truncated = s.spawn(|| b.setattr(ino, None, None, Some(0), (None, None)).map(drop));
			let made = s.spawn(|| b.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY | libc::O_TRUNC, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!([&opened, &emptied, &truncated, &made].iter().all(|t| !t.is_finished()));
			let fh = b.open_file(ino, libc::O_RDONLY).unwrap();
			assert_eq!(b.read(fh, 0, 100).unwrap(), b"ab");
			b.release(fh);
			let mut read = Vec::new();
			file.read_to_end(&mut read).unwrap();
			assert_eq!(read, b"ab");
			a.moved_file_out(&disk("a"), ino).unwrap();
			drop(sealed);
			for waited in [opened, emptied, truncated, made] {
				assert_eq!(waited.join().unwrap(), Err(libc::ESTALE));
			}
		});
		assert!(!disk("a").exists());
		let (attr, fh) = b.create(up.clone(), "b", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		assert_eq!(b.write(fh, 0, b"xy").unwrap(), 2);
		b.release(fh);
		let (_, sealed) = a.seal(&disk("b")).unwrap();
		std::thread::scope(|s| {
			let unsealed = Sealed(&a, sealed);
			let opened = s.spawn(|| b.open_file(attr.ino.0, libc::O_WRONLY | libc::O_TRUNC));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!opened.is_finished());
			assert_eq!(fs::read(disk("b")).unwrap(), b"xy");
			drop(unsealed);
			let fh = opened.join().unwrap().unwrap();
			assert!(fs::read(disk("b")).unwrap().is_empty());
			assert_eq!(a.seal(&disk("b")).map(|(_, ino)| ino), Err(libc::EBUSY));
			b.release(fh);
		});
		let (_, sealed) = a.seal(&disk("b")).unwrap();
		assert_eq!(b.seal(&disk("b")).map(|(_, ino)| ino), Err(libc::EBUSY));
		a.unseal(sealed);
		let (_, sealed) = b.seal(&disk("b")).unwrap();
		b.unseal(sealed);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn another_programs_cache_move_waits_for_a_file_between_its_open_and_its_lock() {
		let (a, b, base) = sharing("shared-park");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = a.disk(Area::Cache, "code/o/n/worktrees/w/target/a");
		let (attr, fh) = b.create(up.clone(), "a", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.release(fh);
		std::thread::scope(|s| {
			let mut parked = park("open", &disk);
			let opened = s.spawn(|| b.open_file(attr.ino.0, libc::O_WRONLY));
			assert!(parked.stopped(Duration::from_secs(10)));
			let sealed = s.spawn(|| a.seal(&disk).map(|(_, ino)| Sealed(&a, ino)));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!sealed.is_finished());
			parked.go();
			let fh = opened.join().unwrap().unwrap();
			assert_eq!(sealed.join().unwrap().map(|sealed| sealed.1), Err(libc::EBUSY));
			b.release(fh);
		});
		let (_, sealed) = a.seal(&disk).unwrap();
		a.unseal(sealed);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn nothing_reaches_past_a_cache_folder_another_program_put_a_link_or_another_folder_in_the_place_of() {
		let (a, b, base) = sharing("shared-swap");
		let up = Up::Mount("c".to_string());
		let d = a.mkdir(up.clone(), "d", Area::Cache, 0o755, None).unwrap().ino.0;
		let (_, fh) = a.create(Up::Local(d), "x", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		a.write(fh, 0, b"keep").unwrap();
		a.release(fh);
		let outside = base.join("outside");
		fs::create_dir(&outside).unwrap();
		fs::write(outside.join("x"), "host bytes").unwrap();
		b.rename((&up, "d"), (&up, "e"), Area::Cache, false, false, None).unwrap();
		b.symlink(up.clone(), "d", Area::Cache, &outside, None).unwrap();
		let made = |name: &str, flags: i32| a.create(Up::Local(d), name, Area::Cache, 0o644, flags, None).map(drop);
		assert_eq!(made("x", libc::O_WRONLY | libc::O_TRUNC), Err(libc::ESTALE));
		assert_eq!(made("new", libc::O_WRONLY), Err(libc::ESTALE));
		assert_eq!(a.mkdir(Up::Local(d), "f", Area::Cache, 0o755, None).map(drop), Err(libc::ESTALE));
		assert_eq!(a.entry(Up::Local(d), "x", Area::Cache).map(drop), Err(libc::ESTALE));
		assert_eq!(a.children_plus_held(d).map(drop), Err(libc::ESTALE));
		assert_eq!(fs::read(outside.join("x")).unwrap(), b"host bytes");
		assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
		fs::remove_file(a.disk(Area::Cache, "c/d")).unwrap();
		b.mkdir(up.clone(), "d", Area::Cache, 0o755, None).unwrap();
		assert_eq!(made("new", libc::O_WRONLY), Err(libc::ESTALE));
		assert_eq!(a.children_plus_held(d).map(drop), Err(libc::ESTALE));
		assert_eq!(fs::read_dir(a.disk(Area::Cache, "c/d")).unwrap().count(), 0);
		assert_eq!(fs::read(a.disk(Area::Cache, "c/e").join("x")).unwrap(), b"keep");
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_folder_reached_before_another_program_moved_it_or_put_a_link_or_another_folder_in_its_place_is_walked_to_again() {
		let (a, b, base) = sharing("shared-reached");
		let up = Up::Mount("c".to_string());
		let d = a.mkdir(up.clone(), "d", Area::Cache, 0o755, None).unwrap().ino.0;
		let made = |name: &str| a.create(Up::Local(d), name, Area::Cache, 0o644, libc::O_WRONLY, None).map(|(_, fh)| a.release(fh));
		made("x").unwrap();
		assert!(a.reached.lock().unwrap().contains_key(&d));
		made("y").unwrap();
		b.rename((&up, "d"), (&up, "e"), Area::Cache, false, false, None).unwrap();
		assert_eq!(made("z"), Err(libc::ESTALE));
		assert_eq!(a.entry(Up::Local(d), "x", Area::Cache).map(drop), Err(libc::ESTALE));
		b.rename((&up, "e"), (&up, "d"), Area::Cache, false, false, None).unwrap();
		made("z").unwrap();
		let outside = base.join("outside");
		fs::create_dir(&outside).unwrap();
		b.rename((&up, "d"), (&up, "e"), Area::Cache, false, false, None).unwrap();
		b.symlink(up.clone(), "d", Area::Cache, &outside, None).unwrap();
		assert_eq!(made("w"), Err(libc::ESTALE));
		assert_eq!(a.entry(Up::Local(d), "x", Area::Cache).map(drop), Err(libc::ESTALE));
		assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
		fs::remove_file(a.disk(Area::Cache, "c/d")).unwrap();
		b.mkdir(up.clone(), "d", Area::Cache, 0o755, None).unwrap();
		assert_eq!(made("w"), Err(libc::ESTALE));
		assert_eq!(fs::read_dir(a.disk(Area::Cache, "c/d")).unwrap().count(), 0);
		let mut kept: Vec<_> = fs::read_dir(a.disk(Area::Cache, "c/e")).unwrap().map(|e| e.unwrap().file_name()).collect();
		kept.sort();
		assert_eq!(kept, ["x", "y", "z"]);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn another_programs_rename_over_a_name_and_a_cache_move_of_a_file_made_there_meanwhile_lose_nothing() {
		let (a, b, base) = sharing("shared-race");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = |name: &str| a.disk(Area::Cache, &format!("code/o/n/worktrees/w/target/{name}"));
		let (_, fh) = b.create(up.clone(), "y", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.write(fh, 0, b"peer").unwrap();
		b.release(fh);
		std::thread::scope(|s| {
			let (mut renaming, mut removing) = (park("rename", &disk("x")), park("remove", &disk("x")));
			let over = s.spawn(|| b.rename((&up, "y"), (&up, "x"), Area::Cache, false, false, None).map(drop));
			assert!(renaming.stopped(Duration::from_secs(10)));
			let mine = s.spawn(|| {
				let (_, fh) = a.create(up.clone(), "x", Area::Cache, 0o644, libc::O_WRONLY | libc::O_EXCL, None)?;
				a.write(fh, 0, b"mine")?;
				a.release(fh);
				let (_, ino, at) = a.seal_name(&up, "x", Area::Cache, Duration::ZERO)?;
				let out = a.moved_file_out(&at, ino);
				a.unseal(ino);
				out
			});
			let removed = removing.stopped(Duration::from_secs(2));
			renaming.go();
			removing.go();
			assert!(!removed);
			assert_eq!(over.join().unwrap(), Ok(()));
			assert_eq!(mine.join().unwrap(), Err(libc::EEXIST));
		});
		assert_eq!(fs::read(disk("x")).unwrap(), b"peer");
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_file_put_in_place_or_undone_waits_for_another_programs_cache_move() {
		let (a, b, base) = sharing("shared-place");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = |name: &str| a.disk(Area::Cache, &format!("code/o/n/worktrees/w/target/{name}"));
		let (_, fh) = b.create(up.clone(), "x", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.write(fh, 0, b"peer").unwrap();
		b.release(fh);
		let (_, ino) = b.seal(&disk("x")).unwrap();
		std::thread::scope(|s| {
			let sealed = Sealed(&b, ino);
			let placed = s.spawn(|| a.place(&up, "x", Area::Cache, b"mine", false, false, None).map(drop));
			std::thread::sleep(Duration::from_millis(300));
			assert!(!placed.is_finished());
			assert_eq!(fs::read(disk("x")).unwrap(), b"peer");
			b.moved_file_out(&disk("x"), ino).unwrap();
			drop(sealed);
			assert_eq!(placed.join().unwrap(), Err(libc::ESTALE));
		});
		assert!(!disk("x").exists());
		let placed = a.place(&up, "z", Area::Cache, b"new", false, false, None).unwrap();
		let (_, ino) = b.seal(&disk("z")).unwrap();
		std::thread::scope(|s| {
			let sealed = Sealed(&b, ino);
			let undone = s.spawn(move || placed.undo());
			std::thread::sleep(Duration::from_millis(300));
			assert!(!undone.is_finished());
			assert_eq!(b.moved_file_out(&disk("z"), ino), Ok(()));
			drop(sealed);
			undone.join().unwrap();
		});
		assert!(!disk("z").exists());
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_change_through_a_handle_reaches_the_file_it_opened_not_one_another_program_renamed_over_it() {
		let (a, b, base) = sharing("shared-setattr");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let disk = |name: &str| a.disk(Area::Cache, &format!("code/o/n/worktrees/w/target/{name}"));
		let (x, fh) = a.create(up.clone(), "x", Area::Cache, 0o644, libc::O_RDWR, None).unwrap();
		a.write(fh, 0, b"old").unwrap();
		let (_, y) = b.create(up.clone(), "y", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.write(y, 0, b"peer").unwrap();
		b.release(y);
		b.rename((&up, "y"), (&up, "x"), Area::Cache, false, false, None).unwrap();
		assert_eq!(a.setattr(x.ino.0, Some(fh), None, Some(0), (None, None)).map(|attr| attr.size), Ok(0));
		assert_eq!(fs::read(disk("x")).unwrap(), b"peer");
		assert_eq!(a.setattr(x.ino.0, None, Some(0o600), None, (None, None)).map(drop), Err(libc::ESTALE));
		assert_eq!(a.getattr(x.ino.0, None).map(drop), Err(libc::ESTALE));
		assert_eq!(a.getattr(x.ino.0, Some(fh)).map(|attr| attr.size), Ok(0));
		assert_eq!(fs::metadata(disk("x")).unwrap().mode() & 0o777, 0o644);
		let victim = base.join("victim");
		fs::write(&victim, "v").unwrap();
		fs::set_permissions(&victim, fs::Permissions::from_mode(0o644)).unwrap();
		let mtime = fs::metadata(&victim).unwrap().modified().unwrap();
		let (z, zfh) = a.create(up.clone(), "z", Area::Cache, 0o644, libc::O_RDWR, None).unwrap();
		b.symlink(up.clone(), "s", Area::Cache, &victim, None).unwrap();
		b.rename((&up, "s"), (&up, "z"), Area::Cache, false, false, None).unwrap();
		let epoch = Some(UNIX_EPOCH);
		assert_eq!(a.setattr(z.ino.0, None, Some(0o666), None, (None, None)).map(drop), Err(libc::ESTALE));
		assert_eq!(a.setattr(z.ino.0, None, None, Some(0), (None, None)).map(drop), Err(libc::ESTALE));
		assert_eq!(a.setattr(z.ino.0, None, None, None, (epoch, epoch)).map(drop), Err(libc::ESTALE));
		assert_eq!(a.readlink(z.ino.0), Err(libc::ESTALE));
		a.setattr(z.ino.0, Some(zfh), None, Some(0), (None, None)).unwrap();
		let made = a.create(up.clone(), "z", Area::Cache, 0o644, libc::O_WRONLY | libc::O_TRUNC, None);
		assert_eq!(made.map(drop), Err(libc::ELOOP));
		let meta = fs::metadata(&victim).unwrap();
		assert_eq!((fs::read(&victim).unwrap(), meta.mode() & 0o777, meta.modified().unwrap()), (b"v".to_vec(), 0o644, mtime));
		let s = b.symlink(up.clone(), "t", Area::Cache, &victim, None).unwrap();
		let before = Some(UNIX_EPOCH - Duration::from_millis(1_500));
		let set = b.setattr(s.ino.0, None, None, None, (before, before)).unwrap();
		assert_eq!(set.kind, FileType::Symlink);
		let link = fs::symlink_metadata(disk("t")).unwrap();
		assert_eq!((link.mtime(), link.mtime_nsec(), link.atime()), (-2, 500_000_000, -2));
		assert_eq!(b.setattr(s.ino.0, None, Some(0o600), None, (None, None)).map(drop), Err(libc::EOPNOTSUPP));
		assert_eq!(b.readlink(s.ino.0), Ok(victim.as_os_str().as_bytes().to_vec()));
		assert_eq!(fs::metadata(&victim).unwrap().modified().unwrap(), mtime);
		let (w, wfh) = b.create(up.clone(), "w", Area::Cache, 0o644, libc::O_WRONLY, None).unwrap();
		b.write(wfh, 0, b"abc").unwrap();
		b.release(wfh);
		let at = Some(UNIX_EPOCH + Duration::from_secs(1_000));
		let set = b.setattr(w.ino.0, None, Some(0o600), Some(1), (at, at)).unwrap();
		assert_eq!((set.perm, set.size, set.mtime), (0o600, 1, at.unwrap()));
		assert_eq!(fs::read(disk("w")).unwrap(), b"a");
		a.release(fh);
		a.release(zfh);
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_link_a_cache_move_reads_while_another_program_exchanges_it_gives_its_own_target() {
		let (a, b, base) = sharing("shared-link");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let x = b.symlink(up.clone(), "x", Area::Cache, Path::new("old"), None).unwrap();
		b.symlink(up.clone(), "y", Area::Cache, Path::new("new"), None).unwrap();
		let disk = a.disk(Area::Cache, "code/o/n/worktrees/w/target/x");
		std::thread::scope(|s| {
			let mut parked = park("link", &disk);
			let read = s.spawn(|| a.read_link(&disk));
			assert!(parked.stopped(Duration::from_secs(10)));
			b.rename((&up, "x"), (&up, "y"), Area::Cache, false, true, None).unwrap();
			parked.go();
			assert_eq!(read.join().unwrap().map(|(target, ino, _)| (target, ino)), Ok((PathBuf::from("old"), x.ino.0)));
		});
		assert_eq!(a.read_link(&disk).map(|(target, ..)| target), Ok(PathBuf::from("new")));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_link_a_cache_move_read_keeps_its_inode_from_one_another_program_makes_in_its_place() {
		let (a, b, base) = sharing("shared-link-again");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		b.symlink(up.clone(), "x", Area::Cache, Path::new("old"), None).unwrap();
		let disk = a.disk(Area::Cache, "code/o/n/worktrees/w/target/x");
		let (target, ino, link) = a.read_link(&disk).unwrap();
		assert_eq!(target, PathBuf::from("old"));
		for _ in 0..20 {
			b.unlink(&up, "x", Area::Cache).unwrap();
			let held = link.metadata().unwrap();
			assert_eq!((a.id(Area::Cache, &held), held.nlink()), (Ok(ino), 0));
			let made = b.symlink(up.clone(), "x", Area::Cache, Path::new("new"), None).unwrap();
			assert_ne!(made.ino.0, ino);
		}
		assert_eq!(a.moved_file_out(&disk, ino), Err(libc::EBUSY));
		drop(link);
		assert_eq!(a.read_link(&disk).map(|(target, ..)| target), Ok(PathBuf::from("new")));
		drop((a, b));
		fs::remove_dir_all(&base).unwrap();
	}

	#[test]
	fn a_seeded_link_is_a_link_on_the_disk_in_place_of_one_an_earlier_seed_left() {
		let (l, dir) = local("seeded-link", "v1");
		let disk = dir.join("git/code/o/n/repo.git/hooks/pre-commit");
		l.put_link("code/o/n/repo.git/hooks/pre-commit", b"/bin/false").unwrap();
		l.put_link("code/o/n/repo.git/hooks/pre-commit", b"../../tools/check").unwrap();
		assert_eq!(fs::read_link(&disk).unwrap(), Path::new("../../tools/check"));
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn concurrent_reads_writes_and_fsync_reuse_shared_handle_without_blocking() {
		let (l, dir) = local("arc-handle", "v1");
		let up = Up::Mount("code/o/n/worktrees/w/target".to_string());
		let (attr, fh) = l.create(up, "blob.bin", Area::Cache, 0o600, libc::O_RDWR, None).unwrap();
		l.write(fh, 0, b"0123456789abcdef").unwrap();
		std::thread::scope(|s| {
			let mut workers = Vec::new();
			for i in 0..8usize {
				let l = &l;
				workers.push(s.spawn(move || {
					for round in 0..64u64 {
						let got = l.read(fh, 0, 16).unwrap();
						assert_eq!(got.len(), 16);
						let _ = l.getattr(attr.ino.0, Some(fh)).unwrap();
						let _ = l.stamp(fh).unwrap();
						if (round as usize + i) % 16 == 0 {
							l.fsync(fh).unwrap();
						}
					}
				}));
			}
			for w in workers {
				w.join().unwrap();
			}
		});
		l.release(fh);
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn directory_reparent_clears_prior_parents_and_chain_breaks_cycles() {
		let mut names = Names::new();
		known(&mut names, 10, Up::Mount("a".into()), "dir", Area::Cache, true);
		known(&mut names, 10, Up::Mount("b".into()), "dir", Area::Cache, true);
		assert_eq!(names.get(&10).unwrap().len(), 1);
		assert_eq!(chain(&names, 10).unwrap().0, "b");

		let mut cyclic = Names::new();
		cyclic.insert(100, vec![(Up::Local(200), "a".into(), Area::Cache)]);
		cyclic.insert(200, vec![(Up::Local(100), "b".into(), Area::Cache)]);
		assert_eq!(chain(&cyclic, 100), None);
	}

	#[test]
	fn forget_inode_prunes_leaf_and_cascades_deferred_parent_while_keeping_open_handles() {
		let (l, dir) = local("forget-prune", "v1");
		let up = Up::Mount("code/o/n/worktrees/w".to_string());
		let top = l.mkdir(up.clone(), "node_modules", Area::Cache, 0o755, None).unwrap();
		let sub = l.mkdir(Up::Local(top.ino.0), "pkg", Area::Cache, 0o755, None).unwrap();
		let (file, fh) = l.create(Up::Local(sub.ino.0), "index.js", Area::Cache, 0o644, libc::O_RDWR, None).unwrap();

		l.forget_inode(file.ino.0, 1);
		assert!(l.name(file.ino.0).is_some());

		l.forget_inode(sub.ino.0, 1);
		assert!(l.name(sub.ino.0).is_some());

		l.release(fh);
		l.forget_inode(file.ino.0, 1);
		assert!(l.name(file.ino.0).is_none());
		assert!(l.name(sub.ino.0).is_none());
		assert!(l.name(top.ino.0).is_some());

		l.forget_inode(top.ino.0, 1);
		assert!(l.name(top.ino.0).is_none());
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn forget_inode_respects_concurrent_entry_held_and_preserves_lookups_across_rename() {
		let (l, dir) = local("forget-race", "v1");
		let up = Up::Mount("code/o/n/worktrees/w".to_string());
		let placed = l.place(&up, "out.log", Area::Cache, b"built", false, false, None).unwrap();
		placed.keep();

		let first = l.entry_held(up.clone(), "out.log", Area::Cache).unwrap();
		let second = l.entry_held(up.clone(), "out.log", Area::Cache).unwrap();
		assert_eq!(first.ino.0, second.ino.0);

		l.forget_inode(first.ino.0, 1);
		assert!(l.name(first.ino.0).is_some());

		l.rename((&up, "out.log"), (&up, "moved.log"), Area::Cache, false, false, None).unwrap();
		let again = l.entry_held(up.clone(), "moved.log", Area::Cache).unwrap();
		assert_eq!(again.ino.0, first.ino.0);

		l.forget_inode(first.ino.0, 1);
		assert!(l.name(first.ino.0).is_some());
		l.forget_inode(first.ino.0, 1);
		assert!(l.name(first.ino.0).is_none());
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn ignore_cache_enforces_fixed_capacity_lru() {
		let mut cache = IgnoreCache::new(4);
		for i in 0..4usize {
			cache.insert(format!("dir/{i}/.gitignore"), (format!("v{i}"), None));
		}
		assert_eq!(cache.len(), 4);
		assert_eq!(cache.get_version("dir/0/.gitignore", "v0"), Some(None));
		cache.insert("dir/4/.gitignore".to_string(), ("v4".to_string(), None));
		assert_eq!(cache.len(), 4);
		assert_eq!(cache.get_version("dir/0/.gitignore", "v0"), Some(None));
		assert_eq!(cache.get_version("dir/1/.gitignore", "v1"), None);
		assert_eq!(cache.get_version("dir/4/.gitignore", "v4"), Some(None));
	}

	#[test]
	fn cache_dirs_track_active_rooms_and_short_circuit_non_cached_dirs() {
		let (l, dir) = local("cache-dirs", "v1");
		let wt = "code/o/n/worktrees/w";
		assert!(!l.may_have_cache_room(wt));
		assert!(!l.may_have_cache_room("src/components"));
		assert!(!l.may_have_cache_mirror("code/o/n"));

		l.mkdir(Up::Mount(wt.to_string()), "node_modules", Area::Cache, 0o755, Some(Kind::Name)).unwrap();
		assert!(l.may_have_cache_room(wt));
		assert!(l.may_have_cache_mirror("code/o/n/worktrees"));
		assert!(l.may_have_cache_mirror(""));
		assert!(!l.may_have_cache_room("src/components"));

		assert!(l.renamed(wt, "code/o/n/worktrees/w2"));
		assert!(!l.may_have_cache_room(wt));
		assert!(l.may_have_cache_room("code/o/n/worktrees/w2"));

		l.drop_mirror("code/o/n/worktrees/w2");
		assert!(!l.may_have_cache_room("code/o/n/worktrees/w2"));
		fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn shared_readers_run_concurrently_under_rwlock_names() {
		let (l, dir) = local("rwlock-read", "v1");
		let up = Up::Mount("code/o/n/worktrees/w".to_string());
		let top = l.mkdir(up, "node_modules", Area::Cache, 0o755, None).unwrap();
		let (file, fh) = l.create(Up::Local(top.ino.0), "a.js", Area::Cache, 0o644, libc::O_RDWR, None).unwrap();
		l.release(fh);

		let hold1 = l.names_shared();
		let entered = Arc::new(AtomicBool::new(false));
		let entered2 = entered.clone();
		std::thread::scope(|s| {
			let t = s.spawn(|| {
				let hold2 = l.names_shared();
				entered2.store(true, Ordering::SeqCst);
				drop(hold2);
				assert!(l.getattr(file.ino.0, None).is_ok());
			});
			let start = Instant::now();
			while !entered.load(Ordering::SeqCst) && start.elapsed() < Duration::from_secs(2) {
				std::thread::sleep(Duration::from_millis(1));
			}
			assert!(entered.load(Ordering::SeqCst));
			drop(hold1);
			t.join().unwrap();
		});
		fs::remove_dir_all(&dir).unwrap();
	}
}
