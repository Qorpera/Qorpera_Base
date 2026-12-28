use super::*;
use crate::local::{Stamp, Up};
use crate::peers::{self, Change, Heard, Listener, Parent, Teller};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::os::fd::{AsRawFd, OwnedFd};
use std::sync::OnceLock;

const NOTIFY_INC_EPOCH: i32 = 8;
// WHY: The kernel starts an entry's TTL when its task reads the reply, slightly after we write it.
const HELD_PAST: Duration = Duration::from_secs(60);
const NAMES_MAX: usize = 100_000;
const TEST_OFF: &str = "QORPERA_FOLDER_TEST_KERNEL_OFF";
const TEST_NOTIFY_FAILS: &str = "QORPERA_FOLDER_TEST_NOTIFY_FAILS";
const TEST_NAMES: &str = "QORPERA_FOLDER_TEST_NAMES";
const TEST_SLOW_LOOKUP: &str = "QORPERA_FOLDER_TEST_SLOW_LOOKUP";
const TEST_CLOSE_GATE: &str = "QORPERA_FOLDER_TEST_CLOSE_GATE";
const TEST_LATE_CREATE: &str = "QORPERA_FOLDER_TEST_LATE_CREATE";
const SLOW_LOOKUP: Duration = Duration::from_millis(300);
const TEST_SLOW_FALL_BACK: &str = "QORPERA_FOLDER_TEST_SLOW_FALL_BACK";
const SLOW_FALL_BACK: Duration = Duration::from_secs(2);
// WHY: Must finish inside systemd's 20s TimeoutStopSec between SIGTERM and SIGKILL.
const CLOSE_WAIT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, PartialEq, Eq)]
enum NotifyFail {
	None,
	Tell,
	All,
}

#[derive(Default)]
struct Opened {
	inodes: HashSet<u64>,
	active: HashMap<u64, usize>,
}

pub(super) struct Kernel {
	caches: bool,
	allowed: Result<(), String>,
	on: AtomicBool,
	init: Mutex<Option<Result<(), String>>>,
	off: OnceLock<String>,
	told: OnceLock<Told>,
	handed: Mutex<HashMap<u64, u64>>,
	stamps: Mutex<HashMap<u64, Stamp>>,
	names: Mutex<Names>,
	slow: Option<String>,
	notify_fails: NotifyFail,
	slow_fall_back: bool,
	peers: OnceLock<Peers>,
	closing: AtomicBool,
	opened: Mutex<Opened>,
	ending: Mutex<Ending>,
	ended: Condvar,
	dropped: Arc<AtomicBool>,
	gate: Option<PathBuf>,
	late: Option<String>,
}

enum Ending {
	Not,
	Dropping(Instant),
	Done,
}

pub(super) struct Held<'a> {
	kernel: &'a Kernel,
	key: Option<(u64, u64, Duration)>,
}

impl Drop for Held<'_> {
	fn drop(&mut self) {
		if let Some((key, era, ttl)) = self.key {
			self.kernel.names.lock().unwrap().done(key, era, Instant::now() + ttl + HELD_PAST);
		}
	}
}

struct Names {
	held: HashMap<u64, Name>,
	era: u64,
	max: usize,
}

struct Name {
	busy: u32,
	until: Instant,
}

fn key(dir: u64, name: &str) -> u64 {
	let mut hasher = DefaultHasher::new();
	(dir, name).hash(&mut hasher);
	hasher.finish()
}

impl Names {
	fn new(max: usize) -> Names {
		Names { held: HashMap::new(), era: 0, max: max.max(1) }
	}

	fn hold(&mut self, key: u64, now: Instant, until: Instant) -> (u64, bool) {
		let mut cleared = false;
		if self.held.len() >= self.max && !self.held.contains_key(&key) {
			self.held.retain(|_, name| name.busy > 0 || name.until > now);
			if self.held.len() > self.max / 2 {
				self.held.clear();
				self.era += 1;
				cleared = true;
			}
		}
		let name = self.held.entry(key).or_insert(Name { busy: 0, until });
		name.busy += 1;
		name.until = name.until.max(until);
		(self.era, cleared)
	}

	fn done(&mut self, key: u64, era: u64, until: Instant) {
		if era != self.era {
			return;
		}
		if let Some(name) = self.held.get_mut(&key) {
			name.busy = name.busy.saturating_sub(1);
			name.until = name.until.max(until);
		}
	}

	fn holds(&self, key: u64, now: Instant) -> bool {
		self.held.get(&key).is_some_and(|name| name.busy > 0 || name.until > now)
	}
}

struct Told {
	notifier: Notifier,
	fuse: OwnedFd,
	drops: Mutex<mpsc::Sender<u64>>,
}

struct Peers {
	listener: Listener,
	teller: Arc<Teller>,
}

impl Kernel {
	pub(super) fn new(local: Option<&Local>) -> Kernel {
		let allowed = match (local, std::env::var(TEST_OFF)) {
			(None, _) => Err("a read-only view has no caches".to_string()),
			(Some(_), Ok(why)) => Err(format!("{why} (test switch)")),
			(Some(local), Err(_)) => match local.probe() {
				Ok(true) => Ok(()),
				Ok(false) => Err("a write in the cache folder does not always change its file's times".to_string()),
				Err(e) => Err(format!("could not check the cache folder's times: {e}")),
			},
		};
		let notify_fails = match std::env::var(TEST_NOTIFY_FAILS).as_deref() {
			Ok("1") => NotifyFail::Tell,
			Ok("all") => NotifyFail::All,
			_ => NotifyFail::None,
		};
		Kernel {
			caches: local.is_some(),
			allowed,
			on: AtomicBool::new(false),
			init: Mutex::new(None),
			off: OnceLock::new(),
			told: OnceLock::new(),
			handed: Mutex::new(HashMap::new()),
			stamps: Mutex::new(HashMap::new()),
			names: Mutex::new(Names::new(std::env::var(TEST_NAMES).ok().and_then(|n| n.parse().ok()).unwrap_or(NAMES_MAX))),
			slow: std::env::var(TEST_SLOW_LOOKUP).ok(),
			notify_fails,
			slow_fall_back: std::env::var(TEST_SLOW_FALL_BACK).as_deref() == Ok("1"),
			peers: OnceLock::new(),
			closing: AtomicBool::new(false),
			opened: Mutex::new(Opened::default()),
			ending: Mutex::new(Ending::Not),
			ended: Condvar::new(),
			dropped: Arc::new(AtomicBool::new(false)),
			gate: std::env::var_os(TEST_CLOSE_GATE).map(PathBuf::from),
			late: std::env::var(TEST_LATE_CREATE).ok(),
		}
	}

	pub(super) fn start(s: &Arc<Shared>) -> std::io::Result<()> {
		let Some(dir) = s.local.as_ref().and_then(Local::programs) else { return Ok(()) };
		let heard = {
			let s = s.clone();
			move |h| {
				if let Some(local) = &s.local {
					match &h {
						Heard::Change(change) => {
							if let Some((Parent::Dir(dir), _)) = &change.name {
								local.note_cache_dir(dir);
							}
						}
						Heard::Late(_) | Heard::Malformed(_) => local.invalidate_cache_dirs(),
						Heard::Deaf(_) => local.disable_cache_dir_tracking(),
					}
					local.cache_gen.fetch_add(1, Ordering::Release);
				}
				s.kernel.heard(h);
			}
		};
		let listener = peers::listen(&dir, heard)?;
		let teller = Teller::new(&dir, listener.name())?;
		let _ = s.kernel.peers.set(Peers { listener, teller });
		if let Some(local) = &s.local {
			local.enable_cache_dir_tracking();
		}
		Ok(())
	}

	pub(super) fn mounted(&self, notifier: Notifier, fuse: OwnedFd) {
		let (drops, inos) = mpsc::channel::<u64>();
		let dropper = notifier.clone();
		std::thread::Builder::new()
			.name("kernel-drops".into())
			.spawn(move || {
				while let Ok(ino) = inos.recv() {
					let mut batch = HashSet::from([ino]);
					batch.extend(inos.try_iter());
					for ino in batch {
						if let Err(e) = dropper.inval_inode(INodeNo(ino), 0, 0) {
							eprintln!("qorpera-folder: kernel cache: dropping the pages of {ino:#x}: {e}");
						}
					}
				}
			})
			.expect("spawn the page-drop thread");
		let _ = self.told.set(Told { notifier, fuse, drops: Mutex::new(drops) });
		self.decide();
	}

	pub(super) fn init(&self, config: &mut KernelConfig) {
		if !self.caches {
			return;
		}
		let granted = config.add_capabilities(InitFlags::FUSE_AUTO_INVAL_DATA).is_ok();
		let abi = config.kernel_abi();
		let why = self.allowed.clone().and_then(|()| {
			if !granted {
				Err("the kernel did not grant FUSE_AUTO_INVAL_DATA".to_string())
			} else if (abi.0, abi.1) < (7, 44) {
				Err(format!("the kernel's FUSE ABI {}.{} has no epoch notify (7.44)", abi.0, abi.1))
			} else {
				Ok(())
			}
		});
		*self.init.lock().unwrap() = Some(why);
		self.decide();
	}

	fn decide(&self) {
		if self.told.get().is_none() {
			return;
		}
		let mut init = self.init.lock().unwrap();
		let Some(why) = init.take() else { return };
		match why.and_then(|()| self.off.get().map_or(Ok(()), |why| Err(why.clone()))) {
			Ok(()) => {
				self.on.store(true, Ordering::SeqCst);
				eprintln!("qorpera-folder: kernel cache on");
			}
			Err(why) => eprintln!("qorpera-folder: kernel cache off: {why}"),
		}
	}

	pub(super) fn on(&self) -> bool {
		self.on.load(Ordering::SeqCst)
	}

	pub(super) fn hand(&self, ino: u64) {
		*self.handed.lock().unwrap().entry(ino).or_default() += 1;
	}

	pub(super) fn forget(&self, ino: u64, count: u64) -> bool {
		let gone = {
			let mut handed = self.handed.lock().unwrap();
			match handed.get_mut(&ino) {
				Some(n) => {
					*n = n.saturating_sub(count);
					if *n == 0 {
						handed.remove(&ino);
						true
					} else {
						false
					}
				}
				None => false,
			}
		};
		if gone {
			self.stamps.lock().unwrap().remove(&ino);
			let mut opened = self.opened.lock().unwrap();
			if !opened.active.contains_key(&ino) {
				opened.inodes.remove(&ino);
			}
		}
		gone
	}

	pub(super) fn forget_node(&self, ino: u64) {
		let mut opened = self.opened.lock().unwrap();
		if !opened.active.contains_key(&ino) {
			opened.inodes.remove(&ino);
		}
	}

	pub(super) fn forget_nodes(&self, inos: &[u64]) {
		if inos.is_empty() {
			return;
		}
		let mut opened = self.opened.lock().unwrap();
		for &ino in inos {
			if !opened.active.contains_key(&ino) {
				opened.inodes.remove(&ino);
			}
		}
	}

	pub(super) fn open_handle(&self, ino: u64) {
		let mut opened = self.opened.lock().unwrap();
		opened.inodes.insert(ino);
		*opened.active.entry(ino).or_default() += 1;
	}

	pub(super) fn close_handle(&self, ino: u64) {
		let mut opened = self.opened.lock().unwrap();
		if let Some(count) = opened.active.get_mut(&ino) {
			*count = count.saturating_sub(1);
			if *count == 0 {
				opened.active.remove(&ino);
			}
		}
	}

	pub(super) fn keep(&self, ino: u64, stamp: Stamp) -> bool {
		self.on() && self.stamps.lock().unwrap().insert(ino, stamp) == Some(stamp)
	}

	pub(super) fn hold(&self, up: &Up, name: &str, ttl: Duration) -> Held<'_> {
		let Up::Local(dir) = up else { return Held { kernel: self, key: None } };
		if ttl.is_zero() || !self.on() {
			return Held { kernel: self, key: None };
		}
		let key = key(*dir, name);
		let now = Instant::now();
		// WHY: Release self.names before /dev/fuse I/O or fall_back to avoid lock-order cycles with heard().
		let (era, cleared) = {
			let mut names = self.names.lock().unwrap();
			names.hold(key, now, now + ttl + HELD_PAST)
		};
		if cleared {
			if let Err(e) = self.epoch() {
				self.fall_back(&format!("an epoch for a full table of names failed: {e}"));
			}
		}
		Held { kernel: self, key: Some((key, era, ttl)) }
	}

	fn holds(&self, parent: &Parent, name: &str) -> bool {
		match parent {
			Parent::Local(dir) => self.names.lock().unwrap().holds(key(*dir, name), Instant::now()),
			Parent::Dir(_) => true,
		}
	}

	pub(super) fn slow(&self, name: &str) {
		if self.slow.as_deref() == Some(name) {
			eprintln!("qorpera-folder: test switch: a lookup of {name} read the disk and waits");
			std::thread::sleep(SLOW_LOOKUP);
		}
	}

	pub(super) fn tell(&self, changes: &[Change]) -> Result<(), i32> {
		let Some(peers) = self.peers.get() else { return Ok(()) };
		peers.teller.tell(changes).map_err(|e| {
			eprintln!("qorpera-folder: telling the other programs on the cache folder: {e}");
			libc::EIO
		})
	}

	pub(super) fn moved(&self, changes: Vec<Change>) {
		self.own();
		self.later(changes);
	}

	pub(super) fn later(&self, changes: Vec<Change>) {
		if let Some(peers) = self.peers.get() {
			peers.teller.later(changes);
		}
	}

	pub(super) fn own(&self) {
		if self.on() {
			if let Err(e) = self.epoch() {
				self.fall_back(&format!("an epoch on this mount failed: {e}"));
			}
		}
	}

	fn heard(&self, h: Heard) {
		match h {
			Heard::Change(change) => {
				if !self.on() {
					drop(self.init.lock().unwrap());
				} else if let Err(e) = self.drop_change(&change) {
					self.fall_back(&format!("a told change's notify failed: {e}"));
				}
			}
			Heard::Late(_) => self.fall_back("a change was told later than the teller waits"),
			Heard::Malformed(why) => {
				eprintln!("qorpera-folder: kernel cache: a malformed message from another program: {why}");
				if !self.on() {
					drop(self.init.lock().unwrap());
				} else if let Err(e) = self.drop_all() {
					self.fall_back(&format!("dropping all after a malformed message failed: {e}"));
				}
			}
			Heard::Deaf(why) => self.fall_back(&format!("this program no longer hears the others: {why}")),
		}
	}

	fn drop_change(&self, change: &Change) -> std::io::Result<()> {
		if self.notify_fails != NotifyFail::None {
			return Err(std::io::Error::other("test switch"));
		}
		let told = self.told()?;
		if let Some(ino) = change.ino {
			told.notifier.inval_inode(INodeNo(ino), -1, 0)?;
			self.stamps.lock().unwrap().remove(&ino);
			let _ = told.drops.lock().unwrap().send(ino);
		}
		if let Some((parent, name)) = &change.name {
			if let Parent::Local(dir) = parent {
				told.notifier.inval_inode(INodeNo(*dir), -1, 0)?;
			}
			if self.holds(parent, name) {
				self.epoch()?;
			}
		}
		Ok(())
	}

	fn drop_all(&self) -> std::io::Result<()> {
		if self.notify_fails == NotifyFail::All {
			return Err(std::io::Error::other("test switch"));
		}
		let told = self.told()?;
		let inos: Vec<u64> = self.handed.lock().unwrap().keys().copied().collect();
		self.stamps.lock().unwrap().clear();
		self.epoch()?;
		for ino in inos {
			told.notifier.inval_inode(INodeNo(ino), -1, 0)?;
			let _ = told.drops.lock().unwrap().send(ino);
		}
		Ok(())
	}

	fn fall_back(&self, why: &str) {
		let dropped = {
			// WHY: Hold self.init until drop_all completes so concurrent peer notifications wait before replying.
			let _init = self.init.lock().unwrap();
			let _ = self.off.set(why.to_string());
			if !self.on.swap(false, Ordering::SeqCst) {
				return;
			}
			eprintln!("qorpera-folder: kernel cache off: {why}");
			if self.slow_fall_back {
				std::thread::sleep(SLOW_FALL_BACK);
			}
			self.drop_all()
		};
		if let Err(e) = dropped {
			eprintln!("qorpera-folder: kernel cache: could not drop what the kernel holds ({e}); stopping");
			self.stop();
			self.close();
			std::process::exit(1);
		}
		eprintln!("qorpera-folder: kernel cache: dropped what the kernel held");
	}

	pub(super) fn stop(&self) {
		if let Some(peers) = self.peers.get() {
			peers.listener.remove();
		}
	}

	pub(super) fn opened(&self, ino: u64) {
		self.opened.lock().unwrap().inodes.insert(ino);
	}

	pub(super) fn closing(&self) -> bool {
		self.closing.load(Ordering::SeqCst)
	}

	pub(super) fn close(&self) {
		{
			let mut ending = self.ending.lock().unwrap();
			let until = match &*ending {
				Ending::Done => return,
				Ending::Dropping(until) => Some(*until),
				Ending::Not => None,
			};
			if let Some(until) = until {
				eprintln!("qorpera-folder: closing: the end already began; waiting for its drop");
				let left = until.saturating_duration_since(Instant::now());
				let _ = self.ended.wait_timeout_while(ending, left, |e| !matches!(e, Ending::Done)).unwrap();
				return;
			}
			*ending = Ending::Dropping(Instant::now() + CLOSE_WAIT);
			self.closing.store(true, Ordering::SeqCst);
		}
		self.drop_opened();
		*self.ending.lock().unwrap() = Ending::Done;
		self.ended.notify_all();
	}

	fn close_order(&self) -> Vec<u64> {
		let opened = self.opened.lock().unwrap();
		// WHY: Invalidate live open handles first so closed lookup-held inodes cannot starve them under CLOSE_WAIT.
		let mut inos = Vec::with_capacity(opened.inodes.len().max(opened.active.len()));
		for &ino in opened.active.keys() {
			inos.push(ino);
		}
		for &ino in &opened.inodes {
			if !opened.active.contains_key(&ino) {
				inos.push(ino);
			}
		}
		inos
	}

	fn drop_opened(&self) {
		let Some(told) = self.told.get() else { return };
		let inos = self.close_order();
		let files = inos.len();
		let notifier = told.notifier.clone();
		let (all, gate) = (self.dropped.clone(), self.gate.clone());
		let (done, dropped) = mpsc::channel();
		let spawned = std::thread::Builder::new().name("kernel-close".into()).spawn(move || {
			let start = Instant::now();
			let mut failed = 0;
			for ino in inos {
				if let Err(e) = notifier.inval_inode(INodeNo(ino), 0, 0) {
					if failed == 0 {
						eprintln!("qorpera-folder: closing: dropping the kernel's pages of {ino:#x}: {e}");
					}
					failed += 1;
				}
			}
			let took = start.elapsed();
			all.store(true, Ordering::SeqCst);
			if let Some(gate) = gate {
				eprintln!("qorpera-folder: test switch: the drop waits for {}", gate.display());
				while !gate.exists() {
					std::thread::sleep(Duration::from_millis(10));
				}
			}
			let _ = done.send((failed, took));
		});
		if let Err(e) = spawned {
			eprintln!("qorpera-folder: closing: could not start the page drop: {e}");
			return;
		}
		match dropped.recv_timeout(CLOSE_WAIT) {
			Ok((0, took)) => {
				eprintln!("qorpera-folder: closing: dropped the kernel's pages of {files} files in {} ms", took.as_millis())
			}
			Ok((failed, took)) => eprintln!(
				"qorpera-folder: closing: dropped the kernel's pages of {} of {files} files in {} ms; {failed} failed",
				files - failed,
				took.as_millis()
			),
			Err(_) => eprintln!(
				"qorpera-folder: closing: the kernel had not dropped the pages of {files} files after {} s; ending anyway",
				CLOSE_WAIT.as_secs()
			),
		}
	}

	pub(super) fn late(&self, request: &str, name: &str) {
		if self.late.as_deref() != Some(name) {
			return;
		}
		eprintln!("qorpera-folder: test switch: a {request} of {name} was let through and waits for the end's drop");
		let start = Instant::now();
		while !self.dropped.load(Ordering::SeqCst) && start.elapsed() < CLOSE_WAIT {
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	fn told(&self) -> std::io::Result<&Told> {
		self.told.get().ok_or_else(|| std::io::Error::other("the mount is not made yet"))
	}

	fn epoch(&self) -> std::io::Result<()> {
		let told = self.told()?;
		let mut header = [0u8; 16];
		header[..4].copy_from_slice(&16u32.to_ne_bytes());
		header[4..8].copy_from_slice(&NOTIFY_INC_EPOCH.to_ne_bytes());
		// SAFETY: writes 16 bytes from a live buffer to the mount's own descriptor.
		let n = unsafe { libc::write(told.fuse.as_raw_fd(), header.as_ptr().cast(), header.len()) };
		match n {
			16 => Ok(()),
			n if n < 0 => Err(std::io::Error::last_os_error()),
			n => Err(std::io::Error::other(format!("the epoch notify wrote {n} of 16 bytes"))),
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_name_is_held_until_its_time_passed_after_the_last_reply() {
		let now = Instant::now();
		let at = |s: u64| now + Duration::from_secs(s);
		let mut names = Names::new(10);
		assert!(!names.holds(key(1, "x.js"), now));
		let (era, cleared) = names.hold(key(1, "x.js"), now, at(5));
		assert!(!cleared);
		assert!(names.holds(key(1, "x.js"), at(100)));
		names.done(key(1, "x.js"), era, at(150));
		assert!(names.holds(key(1, "x.js"), at(149)));
		assert!(!names.holds(key(1, "x.js"), at(150)));
		assert!(!names.holds(key(2, "x.js"), now));
		assert!(!names.holds(key(1, "y.js"), now));
		let first = names.hold(key(1, "y.js"), now, at(5)).0;
		let second = names.hold(key(1, "y.js"), now, at(50)).0;
		names.done(key(1, "y.js"), second, at(50));
		assert!(names.holds(key(1, "y.js"), at(60)), "a request still between its hold and reply");
		names.done(key(1, "y.js"), first, at(5));
		assert!(names.holds(key(1, "y.js"), at(49)));
		assert!(!names.holds(key(1, "y.js"), at(50)));
	}

	#[test]
	fn a_full_table_lets_go_of_names_whose_time_passed_then_of_all() {
		let now = Instant::now();
		let at = |s: u64| now + Duration::from_secs(s);
		let mut names = Names::new(4);
		for k in 0..3 {
			let (era, _) = names.hold(k, now, at(1));
			names.done(k, era, at(1));
		}
		let (era, _) = names.hold(3, now, at(10));
		names.done(3, era, at(10));
		assert_eq!(names.hold(3, now, at(10)), (0, false));
		names.done(3, 0, at(10));
		assert_eq!(names.hold(4, at(2), at(10)), (0, false));
		assert!(names.holds(3, at(2)) && names.holds(4, at(2)) && !names.holds(0, at(2)));
		assert_eq!(names.held.len(), 2);
		for k in 5..7 {
			names.hold(k, at(2), at(10));
		}
		assert_eq!(names.hold(7, at(2), at(10)), (1, true));
		assert!(!names.holds(3, at(2)) && !names.holds(4, at(2)) && names.holds(7, at(2)));
		let (era, _) = names.hold(5, at(2), at(3));
		names.done(5, 0, at(3));
		assert!(names.holds(5, at(100)));
		names.done(5, era, at(3));
		assert!(!names.holds(5, at(3)));
		for k in 100..1000 {
			names.hold(k, at(2), at(10));
			assert!(names.held.len() <= 4);
		}
	}

	#[test]
	fn forget_drops_cached_stamp_when_last_lookup_goes() {
		let kernel = Kernel::new(None);
		kernel.on.store(true, Ordering::SeqCst);
		let stamp = Stamp { mtime: (1, 2), ctime: (1, 2), size: 42, generation: 7 };
		kernel.hand(99);
		kernel.hand(99);
		assert!(!kernel.keep(99, stamp));
		assert!(kernel.keep(99, stamp));
		assert!(!kernel.forget(99, 1));
		assert!(kernel.stamps.lock().unwrap().contains_key(&99));
		assert!(kernel.forget(99, 1));
		assert!(!kernel.stamps.lock().unwrap().contains_key(&99));
		assert!(!kernel.keep(99, stamp));
	}

	#[test]
	fn forgotten_node_inodes_prune_opened_and_active_handles_invalidate_first() {
		let kernel = Kernel::new(None);
		for ino in 100..100_100u64 {
			kernel.opened(ino);
			kernel.open_handle(ino);
			kernel.close_handle(ino);
			kernel.forget_node(ino);
		}
		assert!(kernel.opened.lock().unwrap().inodes.is_empty());

		let mut live = HashSet::new();
		for ino in 1..=10u64 {
			kernel.opened(ino);
			kernel.open_handle(ino);
			live.insert(ino);
		}
		for ino in 20..25u64 {
			kernel.opened(ino);
		}
		kernel.forget_node(1);
		assert!(kernel.opened.lock().unwrap().inodes.contains(&1));

		let order = kernel.close_order();
		assert_eq!(order.len(), 15);
		let first_ten: HashSet<u64> = order[..10].iter().copied().collect();
		assert_eq!(first_ten, live);
		let rest: HashSet<u64> = order[10..].iter().copied().collect();
		assert_eq!(rest, (20..25u64).collect());
	}

	#[test]
	fn hold_overflow_releases_names_lock_before_epoch_fallback() {
		let kernel = Arc::new(Kernel::new(None));
		*kernel.names.lock().unwrap() = Names::new(2);
		kernel.on.store(true, Ordering::SeqCst);
		let _h1 = kernel.hold(&Up::Local(1), "a", Duration::from_secs(5));
		let _h2 = kernel.hold(&Up::Local(1), "b", Duration::from_secs(5));
		let init_guard = kernel.init.lock().unwrap();
		let k = kernel.clone();
		let handle = std::thread::spawn(move || {
			let _h3 = k.hold(&Up::Local(1), "c", Duration::from_secs(5));
		});
		let start = Instant::now();
		while start.elapsed() < Duration::from_millis(50) {
			if kernel.names.lock().unwrap().era == 1 {
				break;
			}
			std::thread::sleep(Duration::from_millis(1));
		}
		assert_eq!(kernel.names.lock().unwrap().era, 1);
		kernel.on.store(false, Ordering::SeqCst);
		drop(init_guard);
		handle.join().unwrap();
	}
}
