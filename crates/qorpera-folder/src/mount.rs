mod kernel;
mod on_disk;
mod pass;

use crate::link::{Fail, Link};
use crate::local::{self, Local};
use crate::proto::{
	code, join, valid_name, valid_path, EntryKind, LinkRequest, OpenRequest, RenameRequest, MAX_READ, MAX_TARGET,
};
use crate::tree::{find_child, Attr, Child, Inval, Tree, ROOT};
use crate::versions::VersionMap;
use crate::reads::ReadLog;
use crate::writer::Writer;
use fuser::{
	Config, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, InitFlags,
	KernelConfig, LockOwner, MountOption, Notifier, OpenAccMode, OpenFlags, RenameFlags, ReplyAttr, ReplyCreate,
	ReplyData, ReplyDirectory, ReplyDirectoryPlus, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite,
	Request, SessionACL, TimeOrNow, WriteFlags,
};
use std::collections::{BTreeSet, BinaryHeap, HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CHASE_STEPS: u32 = 15;
const CHASE_WINDOW: Duration = Duration::from_millis(1 << (CHASE_STEPS - 1));
const ANSWERED_MAX: usize = 1 << 16;
const CREATED: Duration = Duration::ZERO;

#[derive(Default)]
struct Answered {
	map: HashMap<(u64, String), (u64, Instant, u64)>,
	order: VecDeque<((u64, String), u64)>,
	next_seq: u64,
}

impl Answered {
	fn note(&mut self, dir: u64, name: &str, changes: u64, now: Instant) {
		while let Some((front_key, front_seq)) = self.order.front() {
			match self.map.get(front_key) {
				Some(&(_, at, cur_seq)) if cur_seq == *front_seq => {
					if now.saturating_duration_since(at) >= CHASE_WINDOW {
						let (k, _) = self.order.pop_front().unwrap();
						self.map.remove(&k);
					} else {
						break;
					}
				}
				_ => {
					self.order.pop_front();
				}
			}
		}
		let seq = self.next_seq;
		self.next_seq = self.next_seq.wrapping_add(1);
		let key = (dir, name.to_string());
		self.map.insert(key.clone(), (changes, now, seq));
		self.order.push_back((key, seq));
		while self.map.len() > ANSWERED_MAX {
			let Some((old_key, old_seq)) = self.order.pop_front() else { break };
			if self.map.get(&old_key).is_some_and(|&(_, _, cur_seq)| cur_seq == old_seq) {
				self.map.remove(&old_key);
			}
		}
		if self.order.len() > ANSWERED_MAX * 2 {
			let map = &self.map;
			self.order.retain(|(k, s)| map.get(k).is_some_and(|&(_, _, cur_seq)| cur_seq == *s));
		}
	}

	fn raced(&self, inval: &[Inval], changes: u64, now: Instant) -> Vec<(u64, String)> {
		inval
			.iter()
			.filter_map(|i| match i {
				Inval::Entry(parent, name) => Some((*parent, name.clone())),
				Inval::Inode(_) => None,
			})
			.filter(|key| {
				self.map
					.get(key)
					.is_some_and(|&(read, at, _)| read < changes && now.saturating_duration_since(at) < CHASE_WINDOW)
			})
			.collect()
	}
}

pub struct Options {
	pub mountpoint: PathBuf,
	pub threads: usize,
	pub ttl: Duration,
	pub allow_other: bool,
	pub owner: Option<(u32, u32)>,
	pub state: Option<PathBuf>,
	pub reads: Option<Arc<ReadLog>>,
	pub local: Option<PathBuf>,
	pub caches: Option<PathBuf>,
}

#[derive(Debug)]
pub enum Stop {
	Signal(i32),
	ViewClosed,
	Ended(std::io::Result<()>),
}

pub(super) enum DirPlus {
	Dot,
	Node { attr: Arc<Attr>, kept: bool },
	Local(FileAttr),
}

pub(super) struct DirItem {
	pub(super) ino: u64,
	pub(super) kind: FileType,
	pub(super) name: String,
	pub(super) plus: DirPlus,
}

enum Handle {
	Dir(Arc<Vec<DirItem>>, Option<u64>, Vec<u64>),
	File { ino: u64, path: String, version: String, size: u64 },
	Write { ino: u64, open: Arc<OpenFile>, opener: u32 },
}

impl Handle {
	fn ino(&self) -> Option<u64> {
		match self {
			Handle::Dir(entries, _, _) => entries.first().map(|e| e.ino),
			Handle::File { ino, .. } | Handle::Write { ino, .. } => Some(*ino),
		}
	}
}

struct Open {
	writer: Option<Writer>,
	closed: Option<(String, Writer)>,
	handles: u32,
}

const NOT_WRITING: u64 = u64::MAX;

struct OpenFile {
	open: Mutex<Open>,
	size: AtomicU64,
}

impl OpenFile {
	fn new() -> Arc<OpenFile> {
		let open = Mutex::new(Open { writer: None, closed: None, handles: 0 });
		Arc::new(OpenFile { open, size: AtomicU64::new(NOT_WRITING) })
	}

	fn lock(&self) -> OpenGuard<'_> {
		OpenGuard { size: &self.size, open: self.open.lock().unwrap() }
	}

	// WHY: Read without the lock, which a writer holds through its uploads; the kernel drops a size that raced a write.
	fn size(&self) -> Option<u64> {
		Some(self.size.load(Ordering::Acquire)).filter(|size| *size != NOT_WRITING)
	}
}

struct OpenGuard<'a> {
	size: &'a AtomicU64,
	open: MutexGuard<'a, Open>,
}

impl std::ops::Deref for OpenGuard<'_> {
	type Target = Open;
	fn deref(&self) -> &Open {
		&self.open
	}
}

impl std::ops::DerefMut for OpenGuard<'_> {
	fn deref_mut(&mut self) -> &mut Open {
		&mut self.open
	}
}

impl Drop for OpenGuard<'_> {
	fn drop(&mut self) {
		self.size.store(self.open.writer.as_ref().map_or(NOT_WRITING, Writer::size), Ordering::Release);
	}
}

#[derive(Default)]
struct Unpublished(BTreeSet<String>);

impl Unpublished {
	fn note(&mut self, path: &str) -> bool {
		self.0.insert(path.to_string())
	}

	fn forget(&mut self, path: &str) {
		self.0.remove(path);
		for p in self.below(path) {
			self.0.remove(&p);
		}
	}

	fn below(&self, path: &str) -> Vec<String> {
		let prefix = format!("{path}/");
		self.0.range(prefix.clone()..).take_while(|p| p.starts_with(&prefix)).cloned().collect()
	}

	fn renaming(&mut self, from: &str, to: &str, folder: bool, fresh: bool) -> (bool, bool) {
		let stays = !folder && self.0.contains(from) && (fresh || self.0.contains(to));
		(stays, stays && self.note(to))
	}

	fn renamed(&mut self, from: &str, to: &str, folder: bool, stays: bool) {
		if folder {
			self.forget(from);
			self.forget(to);
		}
		self.0.remove(from);
		if !stays {
			self.0.remove(to);
		}
	}
}

const RETRY_BASE: Duration = Duration::from_millis(100);
const RETRY_MAX: Duration = Duration::from_secs(10);
const RETRY_WORKERS: usize = 4;

enum RetryJob {
	Close { ino: u64, open: Arc<OpenFile> },
	Discard { handle: u32 },
}

struct RetryEntry<J> {
	due: Instant,
	seq: u64,
	wait: Duration,
	job: J,
}

impl<J> PartialEq for RetryEntry<J> {
	fn eq(&self, other: &Self) -> bool {
		self.due == other.due && self.seq == other.seq
	}
}
impl<J> Eq for RetryEntry<J> {}
impl<J> PartialOrd for RetryEntry<J> {
	fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
		Some(self.cmp(other))
	}
}
impl<J> Ord for RetryEntry<J> {
	fn cmp(&self, other: &Self) -> std::cmp::Ordering {
		other.due.cmp(&self.due).then_with(|| other.seq.cmp(&self.seq))
	}
}

type RetryRunner<J> = Arc<dyn Fn(&J) -> bool + Send + Sync>;

struct RetryState<J> {
	heap: BinaryHeap<RetryEntry<J>>,
	next_seq: u64,
	workers: usize,
	idle: usize,
	runner: Option<RetryRunner<J>>,
	stopped: bool,
}

struct RetryQueue<J> {
	state: Arc<(Mutex<RetryState<J>>, Condvar)>,
	initial_wait: Duration,
	max_wait: Duration,
	max_workers: usize,
}

impl<J: Send + 'static> RetryQueue<J> {
	fn new() -> Self {
		Self::with_config(RETRY_BASE, RETRY_MAX, RETRY_WORKERS)
	}

	fn with_config(initial_wait: Duration, max_wait: Duration, max_workers: usize) -> Self {
		Self {
			state: Arc::new((
				Mutex::new(RetryState {
					heap: BinaryHeap::new(),
					next_seq: 0,
					workers: 0,
					idle: 0,
					runner: None,
					stopped: false,
				}),
				Condvar::new(),
			)),
			initial_wait,
			max_wait,
			max_workers: max_workers.max(1),
		}
	}

	fn push<F>(&self, job: J, make_runner: impl FnOnce() -> F)
	where
		F: Fn(&J) -> bool + Send + Sync + 'static,
	{
		let (lock, wake) = &*self.state;
		let mut state = lock.lock().unwrap();
		if state.stopped {
			return;
		}
		if state.runner.is_none() {
			state.runner = Some(Arc::new(make_runner()));
		}
		let seq = state.next_seq;
		state.next_seq += 1;
		state.heap.push(RetryEntry { due: Instant::now() + self.initial_wait, seq, wait: self.initial_wait, job });
		let spawn_runner = if state.workers < self.max_workers && state.heap.len() > state.idle {
			state.workers += 1;
			state.runner.clone()
		} else {
			None
		};
		wake.notify_one();
		drop(state);
		if let Some(run) = spawn_runner {
			let max_wait = self.max_wait;
			let shared = self.state.clone();
			if let Err(e) = std::thread::Builder::new().name("close-retry".into()).spawn(move || {
				let (lock, wake) = &*shared;
				loop {
					let entry = {
						let mut state = lock.lock().unwrap();
						state.idle += 1;
						let picked = loop {
							if state.stopped {
								state.idle -= 1;
								state.workers -= 1;
								return;
							}
							match state.heap.peek() {
								None => {
									state = wake.wait(state).unwrap();
								}
								Some(top) => {
									let now = Instant::now();
									if top.due <= now {
										break state.heap.pop().unwrap();
									}
									let wait = top.due.saturating_duration_since(now);
									let (next, _) = wake.wait_timeout(state, wait).unwrap();
									state = next;
								}
							}
						};
						state.idle -= 1;
						if !state.heap.is_empty() {
							wake.notify_one();
						}
						picked
					};
					if !run(&entry.job) {
						let mut state = lock.lock().unwrap();
						if !state.stopped {
							let next_wait = (entry.wait * 2).min(max_wait);
							let seq = state.next_seq;
							state.next_seq += 1;
							state.heap.push(RetryEntry {
								due: Instant::now() + next_wait,
								seq,
								wait: next_wait,
								job: entry.job,
							});
							wake.notify_one();
						}
					}
				}
			}) {
				eprintln!("qorpera-folder: could not start close retry worker: {e}");
				let mut state = lock.lock().unwrap();
				state.workers -= 1;
			}
		}
	}
}

impl<J> Drop for RetryQueue<J> {
	fn drop(&mut self) {
		let (lock, wake) = &*self.state;
		let mut state = lock.lock().unwrap();
		state.stopped = true;
		state.heap.clear();
		state.runner = None;
		wake.notify_all();
	}
}

struct Shared {
	tree: RwLock<Tree>,
	link: Link,
	feed_up: AtomicBool,
	listing: Mutex<HashSet<u64>>,
	listed: Condvar,
	handles: RwLock<HashMap<u64, Handle>>,
	next_fh: AtomicU64,
	ttl: Duration,
	answered: Mutex<Answered>,
	writable: bool,
	owner: (u32, u32),
	versions: Mutex<VersionMap>,
	writing: RwLock<HashMap<u64, Arc<OpenFile>>>,
	local: Option<Local>,
	code_host: bool,
	chased: mpsc::Sender<Vec<(u64, String)>>,
	unpublished: Mutex<Unpublished>,
	kernel: kernel::Kernel,
	retries: RetryQueue<RetryJob>,
	processes: ProcessCache,
}

impl Shared {
	fn ttl(&self, cacheable: bool) -> Duration {
		if cacheable && self.feed_up.load(Ordering::SeqCst) {
			self.ttl
		} else {
			Duration::ZERO
		}
	}

	fn children(&self, dir: u64, hold: Option<&str>) -> Result<(Arc<Vec<Child>>, bool), i32> {
		let (children, kept, _) = self.children_inner(dir, hold, false)?;
		Ok((children, kept))
	}

	fn children_for_dir(&self, dir: u64) -> Result<(Arc<Vec<Child>>, bool, Vec<u64>), i32> {
		self.children_inner(dir, None, true)
	}

	fn children_inner(&self, dir: u64, hold: Option<&str>, hold_all: bool) -> Result<(Arc<Vec<Child>>, bool, Vec<u64>), i32> {
		loop {
			let (path, started) = {
				// WHY: Node.lookups is atomic, so cached lookup and opendir hold paths stay on a shared read lock.
				let tree = self.tree.read().unwrap();
				let Some(path) = tree.path(dir).map(str::to_string) else { return Err(libc::ENOENT) };
				if tree.attr(dir).is_some_and(|a| a.kind != EntryKind::Folder) {
					return Err(libc::ENOTDIR);
				}
				if let Some(listing) = tree.listing(dir) {
					let mut held = Vec::new();
					if hold_all {
						held.reserve(listing.len());
						for c in listing.iter() {
							if tree.hold(c.ino) {
								held.push(c.ino);
							}
						}
					} else if let Some(c) = hold.and_then(|name| find_child(&listing, name)) {
						tree.hold(c.ino);
						self.answer(dir, &c.name, tree.changes());
					}
					return Ok((listing, true, held));
				}
				(path, tree.changes())
			};
			{
				let mut busy = self.listing.lock().unwrap();
				if busy.contains(&dir) {
					while busy.contains(&dir) {
						busy = self.listed.wait(busy).unwrap();
					}
					continue;
				}
				busy.insert(dir);
			}
			let fetched = self.link.list(&path).map_err(|f| f.errno()).map(|entries| {
				let entries = entries.into_iter().filter(|e| valid_name(&e.name)).collect();
				let keep = self.feed_up.load(Ordering::SeqCst);
				let mut tree = self.tree.write().unwrap();
				if hold_all {
					tree.install_dir(dir, entries, started, keep)
				} else {
					let (children, kept) = tree.install(dir, entries, started, keep, hold);
					if let Some(name) = hold.filter(|name| kept && find_child(&children, name).is_some()) {
						self.answer(dir, name, started);
					}
					(children, kept, Vec::new())
				}
			});
			{
				self.listing.lock().unwrap().remove(&dir);
				self.listed.notify_all();
			}
			if let (true, Ok((children, kept, _))) = (debug(), &fetched) {
				eprintln!("qorpera-folder: listed {path:?}: {} entries, kept {kept}", children.len());
			}
			return fetched;
		}
	}

	fn release_dir_holds(&self, inodes: &[u64]) {
		if inodes.is_empty() {
			return;
		}
		let mut local_inodes = Vec::new();
		let mut node_inodes = Vec::new();
		for &ino in inodes {
			if local::is_local(ino) {
				local_inodes.push(ino);
			} else {
				node_inodes.push(ino);
			}
		}
		if !node_inodes.is_empty() {
			let mut tree = self.tree.write().unwrap();
			let mut forgotten = Vec::new();
			for ino in node_inodes {
				if tree.forget(ino, 1) {
					forgotten.push(ino);
				}
			}
			self.kernel.forget_nodes(&forgotten);
		}
		if !local_inodes.is_empty() {
			if let Some(local) = &self.local {
				local.forget_inodes(&local_inodes);
			}
		}
	}

	fn attr(&self, ino: u64) -> Result<(Arc<Attr>, bool), i32> {
		let (parent, name) = {
			let tree = self.tree.read().unwrap();
			if let Some(a) = tree.attr(ino) {
				return Ok((a, true));
			}
			let (Some(parent), Some(path)) = (tree.parent(ino), tree.path(ino)) else { return Err(libc::ENOENT) };
			(parent, crate::proto::split(path).1.to_string())
		};
		let (children, kept) = self.children(parent, None)?;
		match find_child(&children, &name) {
			Some(c) if c.ino == ino => Ok((c.attr.clone(), kept)),
			_ => self.tree.read().unwrap().attr(ino).map(|a| (a, kept)).ok_or(libc::ENOENT),
		}
	}

	fn answer(&self, dir: u64, name: &str, changes: u64) {
		self.answered.lock().unwrap().note(dir, name, changes, Instant::now());
	}

	fn raced(&self, inval: &[Inval], changes: u64) -> Vec<(u64, String)> {
		if !inval.iter().any(|i| matches!(i, Inval::Entry(..))) {
			return Vec::new();
		}
		self.answered.lock().unwrap().raced(inval, changes, Instant::now())
	}

	fn handle(&self, h: Handle) -> FileHandle {
		if let Some(ino) = h.ino() {
			self.kernel.open_handle(ino);
		}
		let fh = self.next_fh.fetch_add(1, Ordering::SeqCst);
		self.handles.write().unwrap().insert(fh, h);
		FileHandle(fh)
	}

	fn path_of(&self, ino: u64) -> Result<String, i32> {
		self.tree.read().unwrap().path(ino).map(str::to_string).ok_or(libc::ENOENT)
	}

	fn shown(&self, ino: u64, mut attr: Arc<Attr>) -> Arc<Attr> {
		if let Some(size) = self.writing.read().unwrap().get(&ino).and_then(|open| open.size()) {
			Arc::make_mut(&mut attr).size = size;
		}
		attr
	}

	fn file_attr(&self, ino: u64, a: &Attr) -> FileAttr {
		let t = UNIX_EPOCH + Duration::from_millis(a.mtime_ms.max(0) as u64);
		let (kind, perm, size) = match (a.kind, self.writable) {
			(EntryKind::Folder, false) => (FileType::Directory, 0o555, 0),
			(EntryKind::File, false) => (FileType::RegularFile, if a.executable { 0o555 } else { 0o444 }, a.size),
			(EntryKind::Folder, true) => (FileType::Directory, 0o755, 0),
			(EntryKind::File, true) => (FileType::RegularFile, if a.executable { 0o755 } else { 0o644 }, a.size),
			(EntryKind::Symlink, _) => (FileType::Symlink, 0o777, a.size),
		};
		FileAttr {
			ino: INodeNo(ino),
			size,
			blocks: size.div_ceil(512),
			atime: t,
			mtime: t,
			ctime: t,
			crtime: t,
			kind,
			perm,
			nlink: if kind == FileType::Directory { 2 } else { 1 },
			uid: self.owner.0,
			gid: self.owner.1,
			rdev: 0,
			flags: 0,
			blksize: 128 * 1024,
		}
	}

	fn child(&self, dir: u64, name: &str) -> Result<Child, i32> {
		let (children, _) = self.children(dir, None)?;
		find_child(&children, name).cloned().ok_or(libc::ENOENT)
	}

	fn read_version(&self, ino: u64, path: &str, version: &str) {
		if !self.writable {
			return;
		}
		// WHY: release self.tree before self.versions so version-map disk compaction never stalls FUSE handlers.
		let current = {
			let tree = self.tree.read().unwrap();
			let its = tree.path(ino) == Some(path) && tree.last_seen(ino).is_some_and(|a| a.version == version);
			if !its {
				return;
			}
			if tree.current(ino) {
				true
			} else if !tree.removed_here(ino) {
				false
			} else {
				return;
			}
		};
		let mut versions = self.versions.lock().unwrap();
		if current || versions.get(path).is_none() {
			versions.read(path, version);
		}
	}

	fn open_write(&self, ino: u64, path: &str, attr: &Attr, truncate: bool) -> Result<Arc<OpenFile>, i32> {
		loop {
			let open = self.writing.write().unwrap().entry(ino).or_insert_with(OpenFile::new).clone();
			let mut o = open.lock();
			if !self.writes(ino, &open) {
				continue;
			}
			if o.handles > 0 || o.writer.is_some() {
				if truncate {
					self.writer(ino, &mut o)?.truncate(&self.link, 0).map_err(|f| f.errno())?;
				}
				o.handles += 1;
				drop(o);
				return Ok(open);
			}
			let base = self.versions.lock().unwrap().base(path);
			let request = OpenRequest { path: path.to_string(), base, create: false, exclusive: false, truncate, draft: false };
			let opened = match self.link.open_write(&request) {
				Ok(opened) => opened,
				Err(f) => {
					self.let_go(ino, &open);
					return Err(f.errno());
				}
			};
			o.writer = Some(Writer::new(opened.handle, opened.size));
			o.handles = 1;
			self.tree.write().unwrap().set_local(ino, Attr { size: opened.size, version: opened.version, ..attr.clone() });
			drop(o);
			return Ok(open);
		}
	}

	fn writes(&self, ino: u64, open: &Arc<OpenFile>) -> bool {
		self.writing.read().unwrap().get(&ino).is_some_and(|o| Arc::ptr_eq(o, open))
	}

	fn let_go(&self, ino: u64, open: &Arc<OpenFile>) {
		let mut writing = self.writing.write().unwrap();
		if writing.get(&ino).is_some_and(|o| Arc::ptr_eq(o, open)) {
			writing.remove(&ino);
		}
	}

	fn writer<'a>(&self, ino: u64, open: &'a mut Open) -> Result<&'a mut Writer, i32> {
		if open.writer.is_none() {
			let path = {
				let tree = self.tree.read().unwrap();
				if tree.removed_here(ino) {
					return Err(libc::ESTALE);
				}
				tree.path(ino).map(str::to_string).ok_or(libc::ENOENT)?
			};
			let base = self.versions.lock().unwrap().base(&path);
			let opened = self
				.link
				.open_write(&OpenRequest { path, base, create: false, exclusive: false, truncate: false, draft: false })
				.map_err(|f| f.errno())?;
			open.writer = Some(match open.closed.take() {
				Some((version, w)) if version == opened.version && w.size() == opened.size => w.reopened(opened.handle),
				_ => Writer::new(opened.handle, opened.size),
			});
		}
		Ok(open.writer.as_mut().expect("opened above"))
	}

	fn close_at_node(&self, ino: u64, open: &mut Open) -> Result<(), Fail> {
		let Some(writer) = open.writer.as_mut() else { return Ok(()) };
		let size = writer.finish(&self.link)?;
		let version = self.link.close_write(writer.handle, size)?;
		let writer = open.writer.take().expect("held above");
		let saved_path = {
			let mut tree = self.tree.write().unwrap();
			if tree.current(ino) {
				let path = tree.path(ino).map(str::to_string);
				if let Some(attr) = tree.last_seen(ino) {
					tree.set_local(ino, Attr { size, version: version.clone(), mtime_ms: now_ms(), ..Attr::clone(&attr) });
				}
				path
			} else {
				None
			}
		};
		if let Some(path) = saved_path {
			self.versions.lock().unwrap().saved(&path, &version);
		}
		open.closed = Some((version, writer));
		Ok(())
	}

	fn enqueue_retry(self: &Arc<Self>, job: RetryJob) {
		self.retries.push(job, || {
			let weak: Weak<Self> = Arc::downgrade(self);
			move |job: &RetryJob| {
				let Some(s) = weak.upgrade() else { return true };
				match job {
					RetryJob::Close { ino, open } => s.try_close(*ino, open).is_ok(),
					RetryJob::Discard { handle } => !matches!(s.link.discard_write(*handle), Err(ref f) if again(f, s.link.reads_lost())),
				}
			}
		});
	}

	fn leave(self: &Arc<Self>, ino: u64, open: Arc<OpenFile>) {
		{
			let mut o = open.lock();
			o.handles -= 1;
			if o.handles > 0 {
				return;
			}
		}
		let Err(f) = self.try_close(ino, &open) else { return };
		eprintln!("qorpera-folder: the node did not take a file's close now ({f}); trying again");
		self.enqueue_retry(RetryJob::Close { ino, open });
	}

	fn try_close(&self, ino: u64, open: &Arc<OpenFile>) -> Result<(), Fail> {
		let mut o = open.lock();
		if o.handles > 0 {
			return Ok(());
		}
		match self.close_at_node(ino, &mut o) {
			Ok(()) => {}
			Err(f) if again(&f, self.link.reads_lost()) => return Err(f),
			Err(f) => {
				eprintln!("qorpera-folder: a file could not be closed at the node: {f}");
				o.writer = None;
			}
		}
		self.let_go(ino, open);
		Ok(())
	}

	fn unwritten<T>(&self, ino: u64, f: impl FnOnce() -> Result<T, i32>) -> Result<T, i32> {
		loop {
			let open = self.writing.write().unwrap().entry(ino).or_insert_with(OpenFile::new).clone();
			let o = open.lock();
			if !self.writes(ino, &open) {
				continue;
			}
			if o.writer.is_some() {
				return Err(libc::EXDEV);
			}
			let done = f();
			if o.handles == 0 {
				self.let_go(ino, &open);
			}
			return done;
		}
	}

	fn give_up(self: &Arc<Self>, handle: u32) {
		let Err(f) = self.link.discard_write(handle) else { return };
		if !again(&f, self.link.reads_lost()) {
			return;
		}
		eprintln!("qorpera-folder: the node did not take a draft's discard now ({f}); trying again");
		self.enqueue_retry(RetryJob::Discard { handle });
	}
}

fn again(f: &Fail, reads_lost: bool) -> bool {
	match f {
		Fail::Link(_) => true,
		Fail::Remote(e) => match e.code.as_str() {
			code::BUSY | code::UNAVAILABLE => true,
			code::DENIED => !reads_lost,
			_ => false,
		},
	}
}

const PROCESS_CACHE_TTL: Duration = Duration::from_secs(5);
const PROCESS_CACHE_MAX: usize = 4096;

#[derive(Default)]
struct ProcessCache {
	map: Mutex<HashMap<u32, (u32, Instant)>>,
}

impl ProcessCache {
	fn of(&self, thread: u32) -> u32 {
		let now = Instant::now();
		let cached = {
			let map = self.map.lock().unwrap();
			map.get(&thread).copied().filter(|(_, at)| now.duration_since(*at) < PROCESS_CACHE_TTL)
		};
		if let Some((tgid, _)) = cached {
			if thread_alive(thread) {
				return tgid;
			}
			self.map.lock().unwrap().remove(&thread);
		}
		match read_tgid(thread) {
			Some(tgid) => {
				let mut map = self.map.lock().unwrap();
				if map.len() >= PROCESS_CACHE_MAX && !map.contains_key(&thread) {
					map.retain(|_, (_, at)| now.duration_since(*at) < PROCESS_CACHE_TTL);
					if map.len() >= PROCESS_CACHE_MAX {
						map.clear();
					}
				}
				map.insert(thread, (tgid, now));
				tgid
			}
			None => thread,
		}
	}
}

fn thread_alive(thread: u32) -> bool {
	if thread == 0 || thread > i32::MAX as u32 {
		return false;
	}
	// SAFETY: signal 0 only checks thread existence without sending any signal.
	let rc = unsafe { libc::kill(thread as libc::pid_t, 0) };
	if rc == 0 {
		return true;
	}
	std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

fn read_tgid(thread: u32) -> Option<u32> {
	std::fs::read_to_string(format!("/proc/{thread}/status"))
		.ok()
		.and_then(|status| status.lines().find_map(|l| l.strip_prefix("Tgid:")).and_then(|t| t.trim().parse().ok()))
}

fn now_ms() -> i64 {
	SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn name_of(name: &OsStr) -> Result<&str, Errno> {
	name.to_str().filter(|n| valid_name(n)).ok_or(Errno::EINVAL)
}

fn git_objects(path: &str) -> bool {
	let mut rest = path;
	while let Some((name, below)) = rest.split_once('/') {
		if name.ends_with(".git") && (below == "objects" || below.starts_with("objects/")) {
			return true;
		}
		rest = below;
	}
	false
}

fn debug() -> bool {
	static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
	*ON.get_or_init(|| std::env::var("QORPERA_FOLDER_DEBUG").as_deref() == Ok("1"))
}

fn file_type(kind: EntryKind) -> FileType {
	match kind {
		EntryKind::Folder => FileType::Directory,
		EntryKind::File => FileType::RegularFile,
		EntryKind::Symlink => FileType::Symlink,
	}
}

struct FolderFs {
	s: Arc<Shared>,
}

fn errno(f: Fail) -> Errno {
	Errno::from_i32(f.errno())
}

trait Refuse {
	fn refuse(self);
}

macro_rules! refuse {
	($($reply:ty),*) => {$(
		impl Refuse for $reply {
			fn refuse(self) {
				self.error(Errno::EIO)
			}
		}
	)*};
}

refuse!(ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyDirectoryPlus, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite);

fn unprimed_attr(ino: u64, kind: FileType) -> FileAttr {
	FileAttr {
		ino: INodeNo(ino),
		size: 0,
		blocks: 0,
		atime: UNIX_EPOCH,
		mtime: UNIX_EPOCH,
		ctime: UNIX_EPOCH,
		crtime: UNIX_EPOCH,
		kind,
		perm: 0,
		nlink: 0,
		uid: 0,
		gid: 0,
		rdev: 0,
		blksize: 0,
		flags: 0,
	}
}

impl FolderFs {
	fn served<R: Refuse>(&self, reply: R) -> Option<R> {
		if self.s.kernel.closing() {
			reply.refuse();
			return None;
		}
		Some(reply)
	}

	fn noted<R: Refuse>(&self, ino: u64, reply: R) -> Option<R> {
		self.s.kernel.opened(ino);
		self.served(reply)
	}

	fn place(&self, parent: INodeNo, name: &OsStr) -> Result<(String, String), Errno> {
		if !self.s.writable {
			return Err(Errno::EROFS);
		}
		let name = name_of(name)?;
		if local::is_local(parent.0) {
			return Ok((String::new(), name.to_string()));
		}
		let dir = self.s.path_of(parent.0).map_err(Errno::from_i32)?;
		Ok((join(&dir, name), name.to_string()))
	}

	fn reply_attr(&self, ino: u64, reply: ReplyAttr) {
		match self.s.attr(ino) {
			Ok((a, kept)) => {
				let a = self.s.shown(ino, a);
				let ttl = if self.s.fresh(ino) { Duration::ZERO } else { self.s.ttl(kept) };
				reply.attr(&ttl, &self.s.file_attr(ino, &a))
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
	}

	fn resize(&self, ino: u64, attr: &Attr, size: u64) -> Result<(), Errno> {
		let path = self.s.path_of(ino).map_err(Errno::from_i32)?;
		let open = self.s.open_write(ino, &path, attr, size == 0).map_err(Errno::from_i32)?;
		let cut = if size == 0 {
			Ok(())
		} else {
			let mut o = open.lock();
			self.s.writer(ino, &mut o).map_err(Errno::from_i32).and_then(|w| w.truncate(&self.s.link, size).map_err(errno))
		};
		self.s.leave(ino, open);
		cut
	}
}

impl Filesystem for FolderFs {
	fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> std::io::Result<()> {
		let _ = config.set_max_readahead(MAX_READ);
		let _ = config.set_max_write(MAX_READ);
		let _ = config.set_max_background(64);
		let _ = config.add_capabilities(InitFlags::FUSE_PARALLEL_DIROPS);
		let _ = config.add_capabilities(InitFlags::FUSE_BIG_WRITES);
		let _ = config.add_capabilities(InitFlags::FUSE_MAX_PAGES);
		let _ = config.add_capabilities(InitFlags::FUSE_DO_READDIRPLUS);
		let _ = config.add_capabilities(InitFlags::FUSE_READDIRPLUS_AUTO);
		if self.s.writable {
			let _ = config.add_capabilities(InitFlags::FUSE_ATOMIC_O_TRUNC);
		}
		eprintln!("qorpera-folder: kernel FUSE ABI {:?}", config.kernel_abi());
		self.s.kernel.init(config);
		Ok(())
	}

	fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
		let Some(reply) = self.served(reply) else { return };
		let Some(name) = name.to_str().filter(|n| valid_name(n)) else { return reply.error(Errno::ENOENT) };
		let Some(reply) = self.local_lookup(parent.0, name, reply) else { return };
		self.s.may_answer_top(parent.0, name);
		match self.s.children(parent.0, Some(name)) {
			Ok((children, kept)) => match find_child(&children, name) {
				Some(c) => {
					let a = self.s.shown(c.ino, c.attr.clone());
					let ttl = if self.s.fresh(c.ino) { Duration::ZERO } else { self.s.ttl(kept) };
					reply.entry(&ttl, &self.s.file_attr(c.ino, &a), Generation(0))
				}
				None => {
					if let Some(reply) = self.cache_lookup(parent.0, name, reply) {
						reply.error(Errno::ENOENT)
					}
				}
			},
			Err(e) => reply.error(Errno::from_i32(e)),
		}
	}

	fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
		if local::is_local(ino.0) {
			self.s.kernel.forget(ino.0, nlookup);
			if let Some(local) = &self.s.local {
				local.forget_inode(ino.0, nlookup);
			}
		} else {
			let mut tree = self.s.tree.write().unwrap();
			if tree.forget(ino.0, nlookup) {
				self.s.kernel.forget_node(ino.0);
			}
		}
	}

	fn getattr(&self, _req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_getattr(ino.0, fh.map(|fh| fh.0), reply) else { return };
		self.reply_attr(ino.0, reply);
	}

	fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
		struct DirHoldGuard<'a> {
			s: &'a Shared,
			inodes: Vec<u64>,
		}
		impl Drop for DirHoldGuard<'_> {
			fn drop(&mut self) {
				if !self.inodes.is_empty() {
					self.s.release_dir_holds(&self.inodes);
				}
			}
		}

		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.noted(ino.0, reply) else { return };
		let Some(reply) = self.local_opendir(ino.0, reply) else { return };
		let (children, kept, node_holds) = match self.s.children_for_dir(ino.0) {
			Ok(r) => r,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		let mut holds = DirHoldGuard { s: &self.s, inodes: node_holds };
		let (attr, _) = match self.s.attr(ino.0) {
			Ok(attr) => attr,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		let path = match self.s.path_of(ino.0) {
			Ok(path) => path,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if let Err(e) = self.s.link.record_read(&path, None, attr.authority.as_ref()) {
			eprintln!("qorpera-folder: could not record a directory read: {e}");
			return reply.error(Errno::EIO);
		}
		let parent = self.s.tree.read().unwrap().parent(ino.0).unwrap_or(ROOT);
		let mut entries = Vec::with_capacity(children.len() + 2);
		entries.push(DirItem { ino: ino.0, kind: FileType::Directory, name: ".".to_string(), plus: DirPlus::Dot });
		entries.push(DirItem { ino: parent, kind: FileType::Directory, name: "..".to_string(), plus: DirPlus::Dot });
		entries.extend(children.iter().map(|c| DirItem {
			ino: c.ino,
			kind: file_type(c.attr.kind),
			name: c.name.clone(),
			plus: DirPlus::Node { attr: c.attr.clone(), kept },
		}));
		if let Err(e) = self.merge_local(ino.0, &path, &mut entries, &mut holds.inodes) {
			return reply.error(Errno::from_i32(e));
		}
		let held = std::mem::take(&mut holds.inodes);
		reply.opened(self.s.handle(Handle::Dir(Arc::new(entries), None, held)), FopenFlags::empty());
	}

	fn readdir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: u64, reply: ReplyDirectory) {
		let Some(mut reply) = self.served(reply) else { return };
		let entries = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::Dir(entries, _, _)) => entries.clone(),
			_ => return reply.error(Errno::EBADF),
		};
		for (i, item) in entries.iter().enumerate().skip(offset as usize) {
			if reply.add(INodeNo(item.ino), (i + 1) as u64, item.kind, &item.name) {
				break;
			}
		}
		reply.ok();
	}

	fn readdirplus(&self, _req: &Request, dir: INodeNo, fh: FileHandle, offset: u64, reply: ReplyDirectoryPlus) {
		const READDIRPLUS_BATCH: usize = 64;
		enum Prepared<'a> {
			Dot,
			Local(&'a FileAttr),
			Node { held: bool, attr: Arc<Attr>, ttl: Duration },
		}

		let Some(mut reply) = self.served(reply) else { return };
		let entries = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::Dir(entries, _, _)) => entries.clone(),
			_ => return reply.error(Errno::EBADF),
		};
		let prime_node = !local::is_local(dir.0);
		let node_ttl = self.s.ttl(true);
		let mut start = offset as usize;
		while start < entries.len() {
			let end = (start + READDIRPLUS_BATCH).min(entries.len());
			let slice = &entries[start..end];
			let has_node = slice.iter().any(|item| matches!(item.plus, DirPlus::Node { .. }));
			let mut prepared = Vec::with_capacity(slice.len());
			let mut primed_indices = Vec::new();
			let mut changes = 0u64;
			if has_node {
				let tree = self.s.tree.read().unwrap();
				changes = tree.changes();
				for (j, item) in slice.iter().enumerate() {
					match &item.plus {
						DirPlus::Dot => prepared.push(Prepared::Dot),
						DirPlus::Local(file_attr) => prepared.push(Prepared::Local(file_attr)),
						DirPlus::Node { attr, kept } => {
							let held = tree.hold(item.ino);
							let (use_attr, ttl) = if held && prime_node && *kept && !node_ttl.is_zero() {
								let fresh = self.s.writable && tree.path(item.ino).is_some_and(on_disk::fresh);
								if !fresh && tree.current(item.ino) && tree.parent(item.ino) == Some(dir.0) {
									if let Some(current_attr) = tree.attr(item.ino) {
										primed_indices.push(j);
										(current_attr, node_ttl)
									} else {
										(attr.clone(), Duration::ZERO)
									}
								} else {
									(tree.attr(item.ino).unwrap_or_else(|| attr.clone()), Duration::ZERO)
								}
							} else {
								(tree.attr(item.ino).unwrap_or_else(|| attr.clone()), Duration::ZERO)
							};
							prepared.push(Prepared::Node { held, attr: use_attr, ttl });
						}
					}
				}
			} else {
				for item in slice {
					match &item.plus {
						DirPlus::Dot => prepared.push(Prepared::Dot),
						DirPlus::Local(file_attr) => prepared.push(Prepared::Local(file_attr)),
						DirPlus::Node { .. } => unreachable!(),
					}
				}
			}
			if !primed_indices.is_empty() {
				let now = Instant::now();
				{
					let mut answered = self.s.answered.lock().unwrap();
					for &idx in &primed_indices {
						answered.note(dir.0, &slice[idx].name, changes, now);
					}
				}
				// WHY: Downgrade batch TTL to zero if tree changed between reading attrs and recording in Answered.
				if self.s.tree.read().unwrap().changes() != changes {
					for &idx in &primed_indices {
						if let Prepared::Node { ttl, .. } = &mut prepared[idx] {
							*ttl = Duration::ZERO;
						}
					}
				}
			}
			if has_node {
				let open_writers: Vec<(usize, Arc<OpenFile>)> = {
					let writing = self.s.writing.read().unwrap();
					if writing.is_empty() {
						Vec::new()
					} else {
						slice
							.iter()
							.enumerate()
							.filter_map(|(j, item)| {
								matches!(item.plus, DirPlus::Node { .. })
									.then(|| writing.get(&item.ino).cloned().map(|open| (j, open)))
									.flatten()
							})
							.collect()
					}
				};
				for (j, open) in open_writers {
					if let Some(size) = open.size() {
						if let Prepared::Node { attr, .. } = &mut prepared[j] {
							Arc::make_mut(attr).size = size;
						}
					}
				}
			}
			let mut full = false;
			let mut unused_holds = Vec::new();
			for (j, (item, prep)) in slice.iter().zip(prepared.into_iter()).enumerate() {
				if full {
					if let Prepared::Node { held: true, .. } = prep {
						unused_holds.push(item.ino);
					}
					continue;
				}
				let next_off = (start + j + 1) as u64;
				match prep {
					Prepared::Dot => {
						if reply.add(
							INodeNo(item.ino),
							next_off,
							&item.name,
							&Duration::ZERO,
							&unprimed_attr(item.ino, item.kind),
							Generation(0),
						) {
							full = true;
						}
					}
					Prepared::Local(file_attr) => {
						// WHY: fuser sets dirent.ino = attr.ino so nodeid must stay non-zero; ttl=0 prevents caching dentry/attrs.
						let held = self.s.local.as_ref().is_some_and(|local| local.hold_inode(item.ino));
						self.s.kernel.hand(item.ino);
						if reply.add(INodeNo(item.ino), next_off, &item.name, &Duration::ZERO, file_attr, Generation(0)) {
							self.s.kernel.forget(item.ino, 1);
							if held {
								if let Some(local) = &self.s.local {
									local.forget_inode(item.ino, 1);
								}
							}
							full = true;
						}
					}
					Prepared::Node { held, attr, ttl } => {
						let file_attr = self.s.file_attr(item.ino, &attr);
						if reply.add(INodeNo(item.ino), next_off, &item.name, &ttl, &file_attr, Generation(0)) {
							if held {
								unused_holds.push(item.ino);
							}
							full = true;
						}
					}
				}
			}
			if !unused_holds.is_empty() {
				self.s.release_dir_holds(&unused_holds);
			}
			if full {
				break;
			}
			start = end;
		}
		reply.ok();
	}

	fn releasedir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, reply: ReplyEmpty) {
		let Some(reply) = self.served(reply) else { return };
		let handle = self.s.handles.write().unwrap().remove(&fh.0);
		if let Some(handle) = handle {
			if let Some(ino) = handle.ino() {
				self.s.kernel.close_handle(ino);
			}
			if let Handle::Dir(_, local_key, node_holds) = handle {
				self.s.release_dir_holds(&node_holds);
				if let (Some(key), Some(local)) = (local_key, &self.s.local) {
					local.let_go_top(key);
				}
			}
		}
		reply.ok();
	}

	fn open(&self, req: &Request, ino: INodeNo, flags: OpenFlags, reply: ReplyOpen) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.noted(ino.0, reply) else { return };
		let write = flags.acc_mode() != OpenAccMode::O_RDONLY || flags.0 & libc::O_TRUNC != 0;
		if write && !self.s.writable {
			return reply.error(Errno::EROFS);
		}
		let Some(reply) = self.local_open(ino.0, flags.0, write, reply) else { return };
		if self.s.tree.read().unwrap().in_cache(ino.0) {
			return reply.error(Errno::ESTALE);
		}
		let (attr, kept) = match self.s.attr(ino.0) {
			Ok(r) => r,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		match attr.kind {
			EntryKind::Folder => return reply.error(Errno::EISDIR),
			EntryKind::Symlink => return reply.error(Errno::ELOOP),
			EntryKind::File => {}
		}
		let path = match self.s.path_of(ino.0) {
			Ok(p) => p,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if let Err(e) = self.s.link.record_read(&path, Some(&attr.version), attr.authority.as_ref()) {
			eprintln!("qorpera-folder: could not record a file open: {e}");
			return reply.error(Errno::EIO);
		}
		if write {
			return match self.s.open_write(ino.0, &path, &attr, flags.0 & libc::O_TRUNC != 0) {
				Ok(open) => {
					let handle = Handle::Write { ino: ino.0, open, opener: self.s.processes.of(req.pid()) };
					reply.opened(self.s.handle(handle), FopenFlags::empty())
				}
				Err(e) => reply.error(Errno::from_i32(e)),
			};
		}
		let writing = self.s.writing.read().unwrap().contains_key(&ino.0);
		if attr.size == 0 && !writing {
			self.s.read_version(ino.0, &path, &attr.version);
		}
		let fresh = self.s.ttl(kept).is_zero() || self.s.fresh(ino.0);
		let flags = if fresh || writing { FopenFlags::empty() } else { FopenFlags::FOPEN_KEEP_CACHE };
		reply.opened(self.s.handle(Handle::File { ino: ino.0, path, version: attr.version.clone(), size: attr.size }), flags);
	}

	fn create(&self, req: &Request, parent: INodeNo, name: &OsStr, mode: u32, umask: u32, flags: i32, reply: ReplyCreate) {
		let Some(reply) = self.served(reply) else { return };
		let (path, name) = match self.place(parent, name) {
			Ok(p) => p,
			Err(e) => return reply.error(e),
		};
		let Some(reply) = self.local_create(parent.0, &name, mode & !umask, flags, reply) else { return };
		let base = self.s.versions.lock().unwrap().base(&path);
		let request = OpenRequest {
			path: path.clone(),
			base,
			create: true,
			exclusive: flags & libc::O_EXCL != 0,
			truncate: flags & libc::O_TRUNC != 0,
			draft: false,
		};
		let fresh = request.exclusive || {
			let tree = self.s.tree.read().unwrap();
			tree.listing(parent.0).is_some_and(|l| find_child(&l, &name).is_none())
		};
		let noted = fresh && self.s.unpublished.lock().unwrap().note(&path);
		let opened = match self.s.link.open_write(&request) {
			Ok(o) => o,
			Err(f) => {
				if noted {
					self.s.unpublished.lock().unwrap().forget(&path);
				}
				return reply.error(errno(f));
			}
		};
		let mut attr =
			Attr { kind: EntryKind::File, size: opened.size, mtime_ms: now_ms(), executable: false, version: opened.version, authority: None };
		let ino = {
			let mut tree = self.s.tree.write().unwrap();
			if request.exclusive {
				on_disk::locked(&mut tree, &path);
			}
			tree.add_local(parent.0, &name, attr.clone())
		};
		let open = OpenFile::new();
		{
			let mut o = open.lock();
			o.writer = Some(Writer::new(opened.handle, opened.size));
			o.handles = 1;
		}
		self.s.writing.write().unwrap().insert(ino, open.clone());
		if mode & !umask & 0o100 != 0 {
			match self.s.link.set_executable(&path, None, true) {
				Ok(version) => {
					attr.executable = true;
					attr.version = version;
					self.s.tree.write().unwrap().set_local(ino, attr.clone());
				}
				Err(f) => {
					self.s.leave(ino, open);
					let mut tree = self.s.tree.write().unwrap();
					if tree.forget(ino, 1) {
						self.s.kernel.forget_node(ino);
					}
					return reply.error(errno(f));
				}
			}
		}
		let Some(reply) = self.noted(ino, reply) else {
			self.s.leave(ino, open);
			let mut tree = self.s.tree.write().unwrap();
			if tree.forget(ino, 1) {
				self.s.kernel.forget_node(ino);
			}
			return;
		};
		let fh = self.s.handle(Handle::Write { ino, open, opener: self.s.processes.of(req.pid()) });
		self.s.kernel.late("create", &name);
		reply.created(&CREATED, &self.s.file_attr(ino, &attr), Generation(0), fh, FopenFlags::empty());
	}

	fn read(
		&self,
		_req: &Request,
		_ino: INodeNo,
		fh: FileHandle,
		offset: u64,
		size: u32,
		_flags: OpenFlags,
		_lock_owner: Option<LockOwner>,
		reply: ReplyData,
	) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_read(fh.0, offset, size, reply) else { return };
		let (ino, file, written) = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::File { ino, path, version, size }) => (*ino, Some((path.clone(), version.clone(), *size)), None),
			Some(Handle::Write { ino, open, .. }) => (*ino, None, Some(open.clone())),
			_ => return reply.error(Errno::EBADF),
		};
		let writing = written.or_else(|| self.s.writing.read().unwrap().get(&ino).cloned());
		if let Some(open) = writing {
			let mut o = open.lock();
			if let Some(writer) = o.writer.as_mut() {
				let length = size.min(MAX_READ) as u64;
				return match writer.read(&self.s.link, offset, length) {
					Ok(data) => reply.data(&data),
					Err(f) => reply.error(errno(f)),
				};
			}
		}
		let current = {
			let tree = self.s.tree.read().unwrap();
			match (tree.path(ino), tree.attr(ino)) {
				(Some(p), Some(a)) if a.kind == EntryKind::File => Some((p.to_string(), a.version.clone(), a.size)),
				_ => None,
			}
		};
		let (path, version, file_size) = match current.or(file) {
			Some(f) => f,
			None => match self.s.attr(ino) {
				Ok((a, _)) if a.kind == EntryKind::File => match self.s.path_of(ino) {
					Ok(path) => (path, a.version.clone(), a.size),
					Err(e) => return reply.error(Errno::from_i32(e)),
				},
				Ok(_) => return reply.error(Errno::EISDIR),
				Err(e) => return reply.error(Errno::from_i32(e)),
			},
		};
		if offset >= file_size {
			return reply.data(&[]);
		}
		let len = (file_size - offset).min(size.min(MAX_READ) as u64) as u32;
		match self.s.link.read(&path, &version, offset, len) {
			Ok(data) => {
				self.s.read_version(ino, &path, &version);
				reply.data(&data)
			}
			Err(f) => {
				if matches!(&f, Fail::Remote(e) if e.code == code::STALE) {
					self.s.tree.write().unwrap().invalidate([path.as_str()]);
				} else {
					eprintln!("qorpera-folder: read failed: {f}");
				}
				reply.error(errno(f))
			}
		}
	}

	fn write(
		&self,
		_req: &Request,
		_ino: INodeNo,
		fh: FileHandle,
		offset: u64,
		data: &[u8],
		write_flags: WriteFlags,
		_flags: OpenFlags,
		_lock_owner: Option<LockOwner>,
		reply: ReplyWrite,
	) {
		let Some(reply) = self.served(reply) else { return };
		let cache = write_flags.contains(WriteFlags::FUSE_WRITE_CACHE);
		let Some(reply) = self.local_write(fh.0, offset, data, cache, reply) else { return };
		let (ino, open) = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::Write { ino, open, .. }) => (*ino, open.clone()),
			_ => return reply.error(Errno::EBADF),
		};
		let result = {
			let mut o = open.lock();
			self.s
				.writer(ino, &mut o)
				.map_err(Errno::from_i32)
				.and_then(|w| w.write(&self.s.link, offset, data).map_err(errno))
		};
		match result {
			Ok(()) => reply.written(data.len() as u32),
			Err(e) => reply.error(e),
		}
	}

	fn flush(&self, req: &Request, _ino: INodeNo, fh: FileHandle, _lock_owner: LockOwner, reply: ReplyEmpty) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_handle(fh.0, false, false, reply) else { return };
		let (ino, open, opener) = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::Write { ino, open, opener }) => (*ino, open.clone(), *opener),
			_ => return reply.ok(),
		};
		if self.s.processes.of(req.pid()) != opener {
			return reply.ok();
		}
		let mut o = open.lock();
		let result = if o.handles == 1 {
			self.s.close_at_node(ino, &mut o)
		} else {
			o.writer.as_mut().map_or(Ok(()), |w| w.flush(&self.s.link))
		};
		match result {
			Ok(()) => reply.ok(),
			Err(f) => reply.error(errno(f)),
		}
	}

	fn fsync(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _datasync: bool, reply: ReplyEmpty) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_handle(fh.0, true, false, reply) else { return };
		let open = match self.s.handles.read().unwrap().get(&fh.0) {
			Some(Handle::Write { open, .. }) => open.clone(),
			_ => return reply.ok(),
		};
		let result = open.lock().writer.as_mut().map_or(Ok(()), |w| w.flush(&self.s.link));
		match result {
			Ok(()) => reply.ok(),
			Err(f) => reply.error(errno(f)),
		}
	}

	fn release(
		&self,
		_req: &Request,
		_ino: INodeNo,
		fh: FileHandle,
		_flags: OpenFlags,
		_lock_owner: Option<LockOwner>,
		_flush: bool,
		reply: ReplyEmpty,
	) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_handle(fh.0, false, true, reply) else { return };
		let handle = self.s.handles.write().unwrap().remove(&fh.0);
		if let Some(handle) = handle {
			if let Some(ino) = handle.ino() {
				self.s.kernel.close_handle(ino);
			}
			if let Handle::Write { ino, open, .. } = handle {
				self.s.leave(ino, open);
			}
		}
		reply.ok();
	}

	#[allow(clippy::too_many_arguments)]
	fn setattr(
		&self,
		_req: &Request,
		ino: INodeNo,
		mode: Option<u32>,
		uid: Option<u32>,
		gid: Option<u32>,
		size: Option<u64>,
		atime: Option<TimeOrNow>,
		mtime: Option<TimeOrNow>,
		_ctime: Option<SystemTime>,
		fh: Option<FileHandle>,
		_crtime: Option<SystemTime>,
		_chgtime: Option<SystemTime>,
		_bkuptime: Option<SystemTime>,
		_flags: Option<fuser::BsdFileFlags>,
		reply: ReplyAttr,
	) {
		let Some(reply) = self.served(reply) else { return };
		if !self.s.writable && (mode.is_some() || size.is_some() || uid.is_some() || gid.is_some()) {
			return reply.error(Errno::EROFS);
		}
		if uid.is_some_and(|u| u != self.s.owner.0) || gid.is_some_and(|g| g != self.s.owner.1) {
			return reply.error(Errno::EPERM);
		}
		let Some(reply) = self.local_setattr(ino.0, fh.map(|fh| fh.0), mode, size, (atime, mtime), reply) else { return };
		let attr = match self.s.attr(ino.0) {
			Ok((a, _)) => a,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if attr.kind == EntryKind::Symlink {
			return self.reply_attr(ino.0, reply);
		}
		if let Some(size) = size {
			if attr.kind == EntryKind::Folder {
				return reply.error(Errno::EISDIR);
			}
			if let Err(e) = self.resize(ino.0, &attr, size) {
				return reply.error(e);
			}
		}
		if let Some(mode) = mode {
			let executable = mode & 0o100 != 0;
			let current = self.s.attr(ino.0).map(|(a, _)| a).unwrap_or(attr);
			if current.kind == EntryKind::File && executable != current.executable {
				let path = match self.s.path_of(ino.0) {
					Ok(p) => p,
					Err(e) => return reply.error(Errno::from_i32(e)),
				};
				let base = self.s.versions.lock().unwrap().base(&path);
				match self.s.link.set_executable(&path, base, executable) {
					Ok(version) => {
						self.s.versions.lock().unwrap().saved(&path, &version);
						self.s.tree.write().unwrap().set_local(ino.0, Attr { executable, version, ..Attr::clone(&current) });
					}
					Err(f) => return reply.error(errno(f)),
				}
			}
		}
		self.reply_attr(ino.0, reply);
	}

	fn mkdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, mode: u32, umask: u32, reply: ReplyEntry) {
		let Some(reply) = self.served(reply) else { return };
		let (path, name) = match self.place(parent, name) {
			Ok(p) => p,
			Err(e) => return reply.error(e),
		};
		let Some(reply) = self.local_mkdir(parent.0, &name, mode & !umask, reply) else { return };
		if let Err(f) = self.s.link.mkdir(&path) {
			return reply.error(errno(f));
		}
		self.caches_gone(&path);
		let attr = Attr { kind: EntryKind::Folder, size: 0, mtime_ms: now_ms(), executable: false, version: String::new(), authority: None };
		let ino = self.s.tree.write().unwrap().add_local(parent.0, &name, attr.clone());
		reply.entry(&self.s.ttl(true), &self.s.file_attr(ino, &attr), Generation(0));
	}

	fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
		self.remove(parent, name, false, reply);
	}

	fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
		self.remove(parent, name, true, reply);
	}

	fn rename(
		&self,
		_req: &Request,
		parent: INodeNo,
		name: &OsStr,
		newparent: INodeNo,
		newname: &OsStr,
		flags: RenameFlags,
		reply: ReplyEmpty,
	) {
		let Some(reply) = self.served(reply) else { return };
		let ((from, from_name), (to, to_name)) = match (self.place(parent, name), self.place(newparent, newname)) {
			(Ok(a), Ok(b)) => (a, b),
			(Err(e), _) | (_, Err(e)) => return reply.error(e),
		};
		let Some(reply) = self.local_rename((parent.0, &from_name), (newparent.0, &to_name), flags, reply) else {
			return;
		};
		if flags.intersects(RenameFlags::RENAME_EXCHANGE | RenameFlags::RENAME_WHITEOUT) {
			return reply.error(Errno::EINVAL);
		}
		let source = match self.s.child(parent.0, &from_name) {
			Ok(c) => c,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		let folder = source.attr.kind == EntryKind::Folder;
		let held = match folder.then(|| self.folder_renaming((parent.0, &from_name), (newparent.0, &to_name))) {
			Some(Err(e)) => return reply.error(Errno::from_i32(e)),
			Some(Ok(held)) => held,
			None => None,
		};
		let from_base = (!folder).then(|| source.attr.version.clone());
		let to_base = self.s.versions.lock().unwrap().base(&to);
		let request = RenameRequest {
			from: from.clone(),
			from_base,
			to: to.clone(),
			to_base,
			no_replace: flags.contains(RenameFlags::RENAME_NOREPLACE),
		};
		let index = self.index_before(&from, &to, &source);
		let fresh = {
			let tree = self.s.tree.read().unwrap();
			tree.listing(newparent.0).is_some_and(|l| find_child(&l, &to_name).is_none())
		};
		let (stays, noted) = self.s.unpublished.lock().unwrap().renaming(&from, &to, folder, fresh);
		if let Err(f) = self.s.link.rename(&request) {
			if noted {
				self.s.unpublished.lock().unwrap().0.remove(&to);
			}
			return reply.error(errno(f));
		}
		self.s.unpublished.lock().unwrap().renamed(&from, &to, folder, stays);
		self.s.versions.lock().unwrap().renamed(&from, &to, folder);
		self.s.tree.write().unwrap().renamed_local(&from, &to, newparent.0);
		let told = if folder { self.caches_renamed(held, &from, &to) } else { Ok(()) };
		self.index_after(&to, index);
		match told {
			Ok(()) => reply.ok(),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
	}

	fn mknod(&self, _req: &Request, _parent: INodeNo, _name: &OsStr, _mode: u32, _umask: u32, _rdev: u32, reply: ReplyEntry) {
		let Some(reply) = self.served(reply) else { return };
		reply.error(if self.s.writable { Errno::EPERM } else { Errno::EROFS });
	}

	fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
		let Some(reply) = self.served(reply) else { return };
		let Some(reply) = self.local_readlink(ino.0, reply) else { return };
		let (attr, _) = match self.s.attr(ino.0) {
			Ok(r) => r,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if attr.kind != EntryKind::Symlink {
			return reply.error(Errno::EINVAL);
		}
		let path = match self.s.path_of(ino.0) {
			Ok(p) => p,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if let Err(e) = self.s.link.record_read(&path, Some(&attr.version), attr.authority.as_ref()) {
			eprintln!("qorpera-folder: could not record a link read: {e}");
			return reply.error(Errno::EIO);
		}
		match self.s.link.read(&path, &attr.version, 0, MAX_TARGET) {
			Ok(target) => {
				self.s.read_version(ino.0, &path, &attr.version);
				reply.data(&target)
			}
			Err(f) => {
				if matches!(&f, Fail::Remote(e) if e.code == code::STALE) {
					self.s.tree.write().unwrap().invalidate([path.as_str()]);
				}
				reply.error(errno(f))
			}
		}
	}

	fn symlink(&self, _req: &Request, parent: INodeNo, link_name: &OsStr, target: &Path, reply: ReplyEntry) {
		let Some(reply) = self.served(reply) else { return };
		let (path, name) = match self.place(parent, link_name) {
			Ok(p) => p,
			Err(e) => return reply.error(e),
		};
		let Some(reply) = self.local_symlink(parent.0, &name, target, reply) else { return };
		let Some(target) = target.to_str() else { return reply.error(Errno::EINVAL) };
		let version = match self.s.link.symlink(&path, target) {
			Ok(v) => v,
			Err(f) => return reply.error(errno(f)),
		};
		self.s.versions.lock().unwrap().saved(&path, &version);
		let attr =
			Attr { kind: EntryKind::Symlink, size: target.len() as u64, mtime_ms: now_ms(), executable: false, version, authority: None };
		let ino = self.s.tree.write().unwrap().add_local(parent.0, &name, attr.clone());
		reply.entry(&self.s.ttl(true), &self.s.file_attr(ino, &attr), Generation(0));
	}

	fn link(&self, _req: &Request, ino: INodeNo, newparent: INodeNo, newname: &OsStr, reply: ReplyEntry) {
		let Some(reply) = self.served(reply) else { return };
		let (to, name) = match self.place(newparent, newname) {
			Ok(p) => p,
			Err(e) => return reply.error(e),
		};
		let Some(reply) = self.local_link(ino.0, (newparent.0, &name), reply) else { return };
		let (attr, _) = match self.s.attr(ino.0) {
			Ok(r) => r,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		let from = match self.s.path_of(ino.0) {
			Ok(p) => p,
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		if git_objects(&from) || git_objects(&to) {
			return reply.error(Errno::EXDEV);
		}
		if let Err(e) = self.s.link.record_read(&from, Some(&attr.version), attr.authority.as_ref()) {
			eprintln!("qorpera-folder: could not record a hard link's read: {e}");
			return reply.error(Errno::EIO);
		}
		let request = LinkRequest { from: from.clone(), from_base: Some(attr.version.clone()), to: to.clone() };
		let version = match self.s.link.hard_link(&request) {
			Ok(v) => v,
			Err(f) => {
				if matches!(&f, Fail::Remote(e) if e.code == code::STALE) {
					self.s.tree.write().unwrap().invalidate([from.as_str()]);
				}
				return reply.error(errno(f));
			}
		};
		self.s.read_version(ino.0, &from, &attr.version);
		self.s.versions.lock().unwrap().saved(&to, &version);
		let attr = Attr { version, mtime_ms: now_ms(), authority: None, ..Attr::clone(&attr) };
		let new = self.s.tree.write().unwrap().add_local(newparent.0, &name, attr.clone());
		reply.entry(&self.s.ttl(true), &self.s.file_attr(new, &attr), Generation(0));
	}

	fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
		let Some(reply) = self.served(reply) else { return };
		let files = self.s.tree.read().unwrap().known() as u64;
		let (blocks, free) = if self.s.writable { (1 << 32, 1 << 31) } else { (0, 0) };
		reply.statfs(blocks, free, free, files, 0, 128 * 1024, 255, 128 * 1024);
	}
}

impl FolderFs {
	fn remove(&self, parent: INodeNo, name: &OsStr, folder: bool, reply: ReplyEmpty) {
		let Some(reply) = self.served(reply) else { return };
		let (path, name) = match self.place(parent, name) {
			Ok(p) => p,
			Err(e) => return reply.error(e),
		};
		let Some(reply) = self.local_remove(parent.0, &name, folder, reply) else { return };
		let base = match self.s.child(parent.0, &name) {
			Ok(c) if folder && c.attr.kind != EntryKind::Folder => return reply.error(Errno::ENOTDIR),
			Ok(c) if !folder && c.attr.kind == EntryKind::Folder => return reply.error(Errno::EISDIR),
			Ok(c) => (!c.attr.version.is_empty()).then(|| c.attr.version.clone()),
			Err(e) => return reply.error(Errno::from_i32(e)),
		};
		let result = if folder { self.s.link.rmdir(&path, base) } else { self.s.link.unlink(&path, base) };
		if let Err(f) = result {
			return reply.error(errno(f));
		}
		self.s.versions.lock().unwrap().removed(&path);
		self.s.unpublished.lock().unwrap().forget(&path);
		self.s.tree.write().unwrap().removed_local(&path);
		if folder {
			self.caches_gone(&path);
		}
		reply.ok();
	}
}

fn tell_kernel(notifier: &Notifier, inval: Vec<Inval>) {
	for i in inval {
		let result = match &i {
			Inval::Inode(ino) => notifier.inval_inode(INodeNo(*ino), 0, 0),
			Inval::Entry(parent, name) => notifier.inval_entry(INodeNo(*parent), OsStr::new(name)),
		};
		if let Err(e) = result {
			if e.raw_os_error() != Some(libc::ENOENT) {
				eprintln!("qorpera-folder: could not tell the kernel about {i:?}: {e}");
			}
		}
	}
}

fn follow(
	s: Arc<Shared>,
	notifier: Notifier,
	mut feed: crate::link::Feed,
	stop: mpsc::Sender<Stop>,
	chased: mpsc::Sender<Vec<(u64, String)>>,
) {
	let apply = |inval: Vec<Inval>, raced: Vec<(u64, String)>| {
		tell_kernel(&notifier, inval);
		if !raced.is_empty() {
			let _ = chased.send(raced);
		}
	};
	let mut wait = Duration::from_secs(1);
	loop {
		loop {
			let change = match feed.next() {
				Ok(c) => c,
				Err(f) => {
					s.link.feed_failed(&feed, &f);
					if s.link.closed() {
						let _ = stop.send(Stop::ViewClosed);
						return;
					}
					eprintln!("qorpera-folder: feed lost ({f}); nothing is cached until it is back");
					break;
				}
			};
			if !s.link.feed_current(&feed) { break; }
			{
				let mut unpublished = s.unpublished.lock().unwrap();
				if change.resync {
					*unpublished = Unpublished::default();
				}
				for path in change.paths.iter().filter(|p| valid_path(p)) {
					unpublished.forget(path.strip_suffix("/\u{1}").unwrap_or(path));
				}
			}
			let (inval, raced) = {
				let mut tree = s.tree.write().unwrap();
				let inval = if change.resync {
					tree.resync()
				} else if change.paths.is_empty() {
					Vec::new()
				} else {
					let paths: Vec<&str> = change.paths.iter().map(String::as_str).filter(|p| valid_path(p)).collect();
					tree.invalidate(paths)
				};
				let raced = s.raced(&inval, tree.changes());
				(inval, raced)
			};
			if debug() {
				eprintln!("qorpera-folder: change {} resync {} paths {:?}: {inval:?}", change.seq, change.resync, change.paths);
			}
			apply(inval, raced);
			if change.resync {
				s.kernel.own();
			}
			if feed.ack(change.seq).is_err() {
				break;
			}
		}
		feed.close();
		s.feed_up.store(false, Ordering::SeqCst);
		let (inval, raced) = {
			let mut tree = s.tree.write().unwrap();
			let inval = tree.resync();
			let raced = s.raced(&inval, tree.changes());
			(inval, raced)
		};
		apply(inval, raced);
		s.kernel.own();
		feed = loop {
			std::thread::sleep(wait);
			match s.link.open_feed() {
				Ok((f, ok)) => {
					wait = Duration::from_secs(1);
					eprintln!("qorpera-folder: feed back at change {}", ok.as_of_seq);
					let (inval, raced) = {
						let mut tree = s.tree.write().unwrap();
						let inval = tree.resync();
						let raced = s.raced(&inval, tree.changes());
						(inval, raced)
					};
					*s.unpublished.lock().unwrap() = Unpublished::default();
					s.feed_up.store(true, Ordering::SeqCst);
					apply(inval, raced);
					s.kernel.own();
					break f;
				}
				Err(_) if s.link.closed() => {
					let _ = stop.send(Stop::ViewClosed);
					return;
				}
				Err(f) => {
					eprintln!("qorpera-folder: feed still down: {f}");
					wait = (wait * 2).min(Duration::from_secs(10));
				}
			}
		};
	}
}

const MAX_CHASE_ENTRIES: usize = 8192;

#[derive(Default)]
struct ChaseQueue {
	state: HashMap<(u64, String), (u64, u32)>,
	heap: BinaryHeap<std::cmp::Reverse<(Instant, u64, (u64, String))>>,
	next_seq: u64,
}

impl ChaseQueue {
	fn push(&mut self, key: (u64, String), at: Instant) -> Option<(u64, String)> {
		if self.state.contains_key(&key) || self.state.len() < MAX_CHASE_ENTRIES {
			let seq = self.next_seq;
			self.next_seq = self.next_seq.wrapping_add(1);
			self.state.insert(key.clone(), (seq, 0));
			self.heap.push(std::cmp::Reverse((at, seq, key)));
			self.compact_heap();
			None
		} else {
			Some(key)
		}
	}

	fn next_due(&mut self) -> Option<Instant> {
		while let Some(std::cmp::Reverse((at, seq, key))) = self.heap.peek() {
			if self.state.get(key).is_some_and(|&(cur_seq, _)| cur_seq == *seq) {
				return Some(*at);
			}
			self.heap.pop();
		}
		None
	}

	fn pop_ready(&mut self, now: Instant, out: &mut Vec<(u64, String)>) {
		out.clear();
		while let Some(std::cmp::Reverse((at, _, _))) = self.heap.peek() {
			if *at > now {
				break;
			}
			let std::cmp::Reverse((_, seq, key)) = self.heap.pop().unwrap();
			let Some(&(cur_seq, step)) = self.state.get(&key) else { continue };
			if cur_seq != seq {
				continue;
			}
			if step + 1 < CHASE_STEPS {
				out.push(key.clone());
				let next_seq = self.next_seq;
				self.next_seq = self.next_seq.wrapping_add(1);
				let next_at = now + Duration::from_millis(1 << step);
				self.state.insert(key.clone(), (next_seq, step + 1));
				self.heap.push(std::cmp::Reverse((next_at, next_seq, key)));
			} else {
				self.state.remove(&key);
				out.push(key);
			}
		}
		self.compact_heap();
	}

	fn compact_heap(&mut self) {
		if self.heap.len() > MAX_CHASE_ENTRIES * 4 {
			let state = &self.state;
			let mut next = BinaryHeap::with_capacity(self.state.len());
			for item in self.heap.drain() {
				if state.get(&item.0 .2).is_some_and(|&(cur_seq, _)| cur_seq == item.0 .1) {
					next.push(item);
				}
			}
			self.heap = next;
		}
	}
}

fn chase(notifier: Notifier, names: mpsc::Receiver<Vec<(u64, String)>>) {
	let mut queue = ChaseQueue::default();
	let mut ready = Vec::new();
	loop {
		let got = match queue.next_due() {
			Some(at) => names.recv_timeout(at.saturating_duration_since(Instant::now())),
			None => names.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
		};
		match got {
			Ok(batch) => {
				let at = Instant::now() + Duration::from_millis(1);
				for key in batch {
					if let Some(overflow) = queue.push(key, at) {
						tell_kernel(&notifier, vec![Inval::Entry(overflow.0, overflow.1)]);
					}
				}
			}
			Err(mpsc::RecvTimeoutError::Timeout) => {}
			Err(mpsc::RecvTimeoutError::Disconnected) => return,
		}
		queue.pop_ready(Instant::now(), &mut ready);
		if !ready.is_empty() {
			let inval = ready.drain(..).map(|(dir, name)| Inval::Entry(dir, name)).collect();
			tell_kernel(&notifier, inval);
		}
	}
}

fn block_stop_signals() -> libc::sigset_t {
	// SAFETY: plain libc calls on a local, zero-initialised signal set.
	unsafe {
		let mut set: libc::sigset_t = std::mem::zeroed();
		libc::sigemptyset(&mut set);
		for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
			libc::sigaddset(&mut set, sig);
		}
		libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
		set
	}
}

#[derive(Debug)]
pub enum Failed {
	View(String),
	Other(String),
}

pub fn run(mut link: Link, mut options: Options) -> Result<Stop, Failed> {
	let signals = block_stop_signals();
	let (feed, ok) = link.open_feed().map_err(|f| {
		if f.view_closed() {
			Failed::View(f.to_string())
		} else {
			Failed::Other(format!("could not reach the node's folder service: {f}"))
		}
	})?;
	let writable = !ok.read_only;
	if writable && !link.has_reads() {
		let reads = match options.reads.take() {
			Some(reads) => reads,
			None => {
				let dir = options.state.as_ref().ok_or_else(|| Failed::Other("a writable mount needs its private state directory".into()))?;
				Arc::new(ReadLog::open(dir, true).map_err(|e| Failed::Other(format!("read journal: {e}")))?)
			}
		};
		link = link.with_reads(reads);
	}
	if writable {
		link.abandon_earlier().map_err(|f| {
			if f.view_closed() {
				Failed::View(f.to_string())
			} else {
				Failed::Other(format!("could not tell the node the earlier program is gone: {f}"))
			}
		})?;
	}
	eprintln!(
		"qorpera-folder: view {} accepted at change {}, {}",
		ok.view_id,
		ok.as_of_seq,
		if writable { "read-write" } else { "read-only" }
	);
	let versions = match (&options.state, writable) {
		(Some(dir), true) => VersionMap::open(dir)
			.map_err(|e| Failed::Other(format!("the version map in {}: {e}", dir.display())))?,
		_ => VersionMap::memory(),
	};
	let owner = if writable {
		// SAFETY: geteuid and getegid have no preconditions. This affects virtual attributes only.
		options.owner.unwrap_or_else(|| unsafe { (libc::geteuid(), libc::getegid()) })
	} else {
		(0, 0)
	};
	let local = match (options.local.take().or_else(|| options.state.as_ref().map(|s| s.join("local"))), writable) {
		(Some(dir), true) => {
			let marker = options.state.as_ref().map(|s| s.join(crate::cache::MOVING));
			Some(
				Local::open(&dir, options.caches.as_deref(), &ok.view_id, owner, marker).map_err(|e| {
					let e = e.to_string();
					Failed::Other(if e.starts_with(crate::local::UNUSABLE) { e } else { format!("the local folder {}: {e}", dir.display()) })
				})?,
			)
		}
		_ => None,
	};
	let (chased, names) = mpsc::channel();
	let kernel = kernel::Kernel::new(local.as_ref());
	let shared = Arc::new(Shared {
		tree: RwLock::new(Tree::new()),
		link,
		feed_up: AtomicBool::new(true),
		listing: Mutex::new(HashSet::new()),
		listed: Condvar::new(),
		handles: RwLock::new(HashMap::new()),
		next_fh: AtomicU64::new(1),
		ttl: options.ttl,
		answered: Mutex::new(Answered::default()),
		writable,
		owner,
		versions: Mutex::new(versions),
		writing: RwLock::new(HashMap::new()),
		local,
		code_host: ok.code_host,
		chased: chased.clone(),
		unpublished: Mutex::new(Unpublished::default()),
		kernel,
		retries: RetryQueue::new(),
		processes: ProcessCache::default(),
	});
	kernel::Kernel::start(&shared)
		.map_err(|e| Failed::Other(format!("listening for the other programs on the cache folder: {e}")))?;
	let mut config = Config::default();
	config.mount_options = vec![
		if writable { MountOption::RW } else { MountOption::RO },
		MountOption::NoSuid,
		MountOption::NoDev,
		MountOption::NoAtime,
		MountOption::DefaultPermissions,
		MountOption::FSName("qorpera-company".into()),
		MountOption::Subtype("qorpera".into()),
	];
	config.acl = if options.allow_other { SessionACL::All } else { SessionACL::Owner };
	config.n_threads = Some(options.threads.max(1));
	config.clone_fd = true;
	let mut session = fuser::Session::new(FolderFs { s: shared.clone() }, &options.mountpoint, &config)
		.map_err(|e| Failed::Other(format!("mount {}: {e}", options.mountpoint.display())))?;
	let notifier = session.notifier();
	{
		use std::os::fd::AsFd;
		let fuse = session.as_fd().try_clone_to_owned().map_err(|e| Failed::Other(format!("the mount's /dev/fuse: {e}")))?;
		shared.kernel.mounted(notifier.clone(), fuse);
	}
	let mut unmount = session.unmount_callable();
	let (stop_tx, stop_rx) = mpsc::channel();
	{
		let stop = stop_tx.clone();
		std::thread::spawn(move || {
			let mut sig = 0;
			// SAFETY: waits on the set blocked above; writes only `sig`.
			unsafe { libc::sigwait(&signals, &mut sig) };
			let _ = stop.send(Stop::Signal(sig));
		});
	}
	{
		let stop = stop_tx.clone();
		std::thread::spawn(move || {
			let _ = stop.send(Stop::Ended(session.run()));
		});
	}
	{
		let stop = stop_tx.clone();
		shared.link.when_closed(move || {
			let _ = stop.send(Stop::ViewClosed);
		});
	}
	{
		let shared = shared.clone();
		let chaser = notifier.clone();
		std::thread::spawn(move || chase(chaser, names));
		std::thread::spawn(move || follow(shared, notifier, feed, stop_tx, chased));
	}
	let watching = Arc::new(AtomicBool::new(true));
	let watcher = {
		let shared = shared.clone();
		let watching = watching.clone();
		std::thread::spawn(move || {
			while watching.load(Ordering::SeqCst) {
				let _ = shared.link.refresh();
				shared.link.expire();
				std::thread::sleep(Duration::from_millis(250));
			}
		})
	};
	if shared.local.is_some() {
		pass::start(shared.clone(), watching.clone());
		let shared = shared.clone();
		let watching = watching.clone();
		std::thread::spawn(move || {
			while watching.load(Ordering::SeqCst) {
				std::thread::sleep(Duration::from_secs(5));
				if let Some(local) = shared.local.as_ref() {
					shared.move_caches(local, None);
					local.let_go_idle_tops(crate::local::IDLE_HOLD);
				}
			}
		});
	}
	eprintln!("qorpera-folder: mounted at {} with {} threads", options.mountpoint.display(), options.threads);
	let why = stop_rx.recv().map_err(|_| Failed::Other("every stop channel closed".into()))?;
	shared.kernel.stop();
	shared.kernel.close();
	if !matches!(why, Stop::Ended(_)) {
		if let Err(e) = unmount.unmount() {
			eprintln!("qorpera-folder: unmount {}: {e}", options.mountpoint.display());
		}
	}
	watching.store(false, Ordering::SeqCst);
	let _ = watcher.join();
	Ok(why)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_size_is_read_while_the_writer_is_busy() {
		let file = OpenFile::new();
		assert_eq!(file.size(), None);
		file.lock().writer = Some(Writer::new(1, 7));
		let busy = file.lock();
		assert_eq!(file.size(), Some(7));
		drop(busy);
		file.lock().writer = None;
		assert_eq!(file.size(), None);
	}

	#[test]
	fn what_this_view_made_moves_with_its_renames_onto_a_name_of_its_own_or_none_and_not_with_its_folder() {
		let mut unpublished = Unpublished::default();
		for path in ["a", "d/x", "d/e/y", "dd/z", "k"] {
			assert!(unpublished.note(path));
		}
		assert!(!unpublished.note("a"));
		let noted = |u: &Unpublished| u.0.iter().cloned().collect::<Vec<_>>();
		assert_eq!(unpublished.renaming("a", "b", false, true), (true, true));
		unpublished.renamed("a", "b", false, true);
		assert_eq!(unpublished.renaming("b", "k", false, false), (true, false));
		unpublished.renamed("b", "k", false, true);
		assert_eq!(noted(&unpublished), ["d/e/y", "d/x", "dd/z", "k"]);
		unpublished.note("c");
		assert_eq!(unpublished.renaming("c", "readme", false, false), (false, false));
		unpublished.renamed("c", "readme", false, false);
		assert_eq!(noted(&unpublished), ["d/e/y", "d/x", "dd/z", "k"]);
		assert_eq!(unpublished.renaming("k", "m", false, true), (true, true));
		unpublished.0.remove("m");
		assert_eq!(noted(&unpublished), ["d/e/y", "d/x", "dd/z", "k"]);
		assert_eq!(unpublished.renaming("d", "f", true, true), (false, false));
		unpublished.note("f/w");
		unpublished.renamed("d", "f", true, false);
		assert_eq!(noted(&unpublished), ["dd/z", "k"]);
	}

	#[test]
	fn a_change_races_only_the_names_answered_before_it_and_lately() {
		let mut answered = Answered::default();
		let t0 = Instant::now();
		answered.note(1, "a.md", 4, t0);
		answered.note(1, "b.md", 5, t0);
		answered.note(2, "a.md", 3, t0);
		let inval = vec![
			Inval::Inode(7),
			Inval::Entry(1, "a.md".into()),
			Inval::Entry(1, "b.md".into()),
			Inval::Entry(1, "c.md".into()),
		];
		assert_eq!(answered.raced(&inval, 5, t0), vec![(1, "a.md".to_string())]);
		assert!(answered.raced(&inval, 5, t0 + CHASE_WINDOW).is_empty());
	}

	#[test]
	fn a_full_record_evicts_oldest_and_keeps_newest() {
		let mut answered = Answered::default();
		let t0 = Instant::now();
		for i in 0..ANSWERED_MAX {
			answered.note(1, &format!("{i}"), 1, t0 + Duration::from_micros(i as u64));
		}
		let newest = format!("{}", ANSWERED_MAX - 1);
		answered.note(1, "next", 1, t0 + Duration::from_secs(1));
		assert_eq!(answered.map.len(), ANSWERED_MAX);
		assert!(answered.map.contains_key(&(1, newest)) && answered.map.contains_key(&(1, "next".into())));
		assert!(!answered.map.contains_key(&(1, "0".into())));
		answered.note(1, "after_window", 1, t0 + CHASE_WINDOW + Duration::from_secs(2));
		assert_eq!(answered.map.len(), 1);
		assert!(answered.map.contains_key(&(1, "after_window".into())));
	}

	#[test]
	fn chase_queue_schedules_heap_wakeups_and_caps_entries() {
		let mut queue = ChaseQueue::default();
		let t0 = Instant::now();
		for i in 0..MAX_CHASE_ENTRIES {
			assert!(queue.push((1, format!("f{i}")), t0 + Duration::from_micros(i as u64)).is_none());
		}
		assert_eq!(queue.push((1, "overflow".into()), t0), Some((1, "overflow".into())));
		assert_eq!(queue.next_due(), Some(t0));

		let mut ready = Vec::new();
		queue.pop_ready(t0 + Duration::from_micros(9), &mut ready);
		assert_eq!(ready.len(), 10);
		assert_eq!(ready[0], (1, "f0".into()));
		assert_eq!(ready[9], (1, "f9".into()));

		let mut single = ChaseQueue::default();
		single.push((2, "x".into()), t0);
		let mut now = t0;
		let mut fired = 0u32;
		while let Some(due) = single.next_due() {
			now = now.max(due);
			single.pop_ready(now, &mut ready);
			fired += ready.len() as u32;
		}
		assert_eq!(fired, CHASE_STEPS);
	}

	#[test]
	fn knows_a_git_object_store_in_any_repository() {
		for path in [
			"code/app/.git/objects",
			"code/app/.git/objects/ab/cdef",
			"code/app/.git/objects/pack/tmp_pack_x",
			"code/site.git/objects/ab/cdef",
			"code/qorpera/app/repo.git/objects/ab/cdef",
		] {
			assert!(git_objects(path), "{path}");
		}
		for path in [
			"docs/plan.md",
			"code/app/.git/refs/heads/main",
			"code/app/.git/objects.lock",
			"code/app/objects/ab/cdef",
			"code/app/.github/objects/ab",
			"code/qorpera/app/repo.git/refs/heads/main",
		] {
			assert!(!git_objects(path), "{path}");
		}
	}

	#[test]
	fn retry_queue_runs_many_jobs_on_a_bounded_worker_pool_without_head_of_line_blocking() {
		use std::sync::atomic::AtomicUsize;
		let queue = RetryQueue::with_config(Duration::from_millis(5), Duration::from_millis(20), RETRY_WORKERS);
		let attempts = Arc::new(AtomicUsize::new(0));
		let completed = Arc::new(AtomicUsize::new(0));
		let threads = Arc::new(Mutex::new(HashSet::new()));
		let done_tx = Arc::new(Mutex::new(None::<mpsc::Sender<()>>));
		let (tx, rx) = mpsc::channel();
		*done_tx.lock().unwrap() = Some(tx);
		for id in 0..64usize {
			let attempts = attempts.clone();
			let completed = completed.clone();
			let threads = threads.clone();
			let done_tx = done_tx.clone();
			let seen = Arc::new(AtomicUsize::new(0));
			queue.push((id, seen), move || {
				move |(_, seen): &(usize, Arc<AtomicUsize>)| {
					threads.lock().unwrap().insert(std::thread::current().id());
					attempts.fetch_add(1, Ordering::SeqCst);
					if seen.fetch_add(1, Ordering::SeqCst) == 0 {
						return false;
					}
					if completed.fetch_add(1, Ordering::SeqCst) + 1 == 64 {
						if let Some(tx) = done_tx.lock().unwrap().take() {
							let _ = tx.send(());
						}
					}
					true
				}
			});
		}
		rx.recv_timeout(Duration::from_secs(5)).expect("all 64 retry jobs finish");
		assert_eq!(completed.load(Ordering::SeqCst), 64);
		assert_eq!(attempts.load(Ordering::SeqCst), 128);
		assert!(!threads.lock().unwrap().is_empty() && threads.lock().unwrap().len() <= RETRY_WORKERS);
		drop(queue);

		let concurrent = RetryQueue::with_config(Duration::from_millis(5), Duration::from_millis(20), 2);
		let (entered_tx, entered_rx) = mpsc::channel();
		let (release_tx, release_rx) = mpsc::channel();
		let release_rx = Arc::new(Mutex::new(release_rx));
		let (fast_tx, fast_rx) = mpsc::channel();
		let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
		let fast_tx = Arc::new(Mutex::new(Some(fast_tx)));
		concurrent.push(true, move || {
			let release_rx = release_rx.clone();
			let entered_tx = entered_tx.clone();
			let fast_tx = fast_tx.clone();
			move |slow: &bool| {
				if *slow {
					if let Some(tx) = entered_tx.lock().unwrap().take() {
						let _ = tx.send(());
					}
					let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(5));
				} else if let Some(tx) = fast_tx.lock().unwrap().take() {
					let _ = tx.send(());
				}
				true
			}
		});
		entered_rx.recv_timeout(Duration::from_secs(5)).expect("slow job entered");
		concurrent.push(false, || |_: &bool| unreachable!());
		fast_rx.recv_timeout(Duration::from_secs(2)).expect("fast job finishes while slow job blocks");
		let _ = release_tx.send(());
		drop(concurrent);
	}

	#[test]
	fn process_cache_resolves_current_process_and_bounds_entries() {
		let cache = ProcessCache::default();
		let pid = std::process::id();
		assert_eq!(cache.of(pid), pid);
		assert_eq!(cache.of(pid), pid);
		assert_eq!(cache.of(0), 0);
	}

	#[test]
	fn retry_again_retries_denied_during_pause_unless_read_journal_is_lost() {
		let denied = Fail::Remote(crate::proto::ErrorReply { code: code::DENIED.into(), message: "denied".into() });
		let busy = Fail::Remote(crate::proto::ErrorReply { code: code::BUSY.into(), message: "busy".into() });
		let link_err = Fail::Link(std::io::Error::other("broken pipe"));
		assert!(again(&denied, false));
		assert!(!again(&denied, true));
		assert!(again(&busy, false));
		assert!(again(&busy, true));
		assert!(again(&link_err, true));
	}
}
