use super::on_disk::{no_moves, settled};
use super::Shared;
use crate::link::Fail;
use crate::local::{Area, Local, Recorded, Removal};
use crate::peers::{Change, Parent};
use crate::records::{self, Kind, Record};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

const TEST_PASS_MS: &str = "QORPERA_FOLDER_TEST_PASS_MS";
const EVERY: Duration = Duration::from_secs(3600);

pub(super) fn start(shared: Arc<Shared>, watching: Arc<AtomicBool>) {
	let every = std::env::var(TEST_PASS_MS).ok().and_then(|n| n.parse().ok()).map_or(EVERY, Duration::from_millis);
	std::thread::spawn(move || {
		while watching.load(Ordering::SeqCst) {
			if let Some(local) = shared.local.as_ref() {
				shared.pass(local);
			}
			let until = Instant::now() + every;
			while watching.load(Ordering::SeqCst) {
				let Some(left) = until.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) else { break };
				std::thread::sleep(left.min(Duration::from_millis(200)));
			}
		}
	});
}

fn below(space: (u64, u64), percent: u64) -> bool {
	u128::from(space.0) * 100 < u128::from(space.1) * u128::from(percent)
}

fn found_gone<T>(listed: &Result<T, Fail>) -> bool {
	matches!(listed, Err(f) if matches!(f.errno(), libc::ENOENT | libc::ENOTDIR))
}

fn unused(record: &Record, now: SystemTime, unused: Duration) -> bool {
	now.duration_since(record.used).is_ok_and(|d| d > unused)
}

fn room_ino(local: &Local, dir: &str) -> Option<u64> {
	fs::symlink_metadata(local.room(dir, Area::Cache)).ok().map(|m| m.ino())
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct DirState {
	folders: u64,
	cache_gen: u64,
	room_ino: Option<u64>,
}

impl DirState {
	fn capture(local: &Local, dir: &str) -> DirState {
		let folders = *local.folders.lock().unwrap();
		let cache_gen = local.cache_gen.load(Ordering::Acquire);
		DirState { folders, cache_gen, room_ino: room_ino(local, dir) }
	}

	fn unchanged(&self, local: &Local, dir: &str, folders: u64) -> bool {
		folders == self.folders
			&& local.cache_gen.load(Ordering::Acquire) == self.cache_gen
			&& room_ino(local, dir) == self.room_ino
	}
}

#[derive(Default)]
struct Removed {
	left: usize,
	gone: usize,
	unused: usize,
	room: usize,
}

impl Shared {
	fn pass(&self, local: &Local) {
		let started = Instant::now();
		let now = SystemTime::now();
		let mut removed = Removed::default();
		local.let_go_idle_tops(Duration::ZERO);
		let found = local.recorded();
		let shared = local.cache_folder();
		let mine = |record: &Record| shared.is_none() || record.view.as_deref() == Some(local.view());
		let left = |record: &Record| {
			shared.is_some_and(|dir| record.view.as_deref().is_some_and(|view| !records::running(dir, view)))
		};
		let left_alone = |record: &Record, there: bool| !there && unused(record, now, records::TOUCH_AFTER);
		for entry in found.iter().filter(|e| !e.top && e.record.as_ref().is_some_and(|r| left_alone(r, false))) {
			if self.remove(local, entry, false, left_alone) {
				removed.left += 1;
			}
		}
		let mut dirs: BTreeMap<&str, Vec<&Recorded>> = BTreeMap::new();
		for entry in found.iter().filter(|e| e.top && !e.dir.is_empty()) {
			dirs.entry(&entry.dir).or_default().push(entry);
		}
		for (dir, entries) in dirs {
			if !entries.iter().any(|e| e.record.as_ref().map_or(shared.is_none(), mine)) {
				continue;
			}
			if !found_gone(&self.link.list(dir)) {
				continue;
			}
			let old = |record: &Record, there: bool| there && mine(record);
			for entry in entries {
				if self.remove(local, entry, true, old) {
					removed.gone += 1;
				}
			}
		}
		let by_name = |record: &Record| record.kind == Kind::Name;
		for entry in &found {
			let old = |record: &Record, there: bool| {
				there && by_name(record) && (mine(record) || left(record)) && unused(record, now, records::UNUSED)
			};
			if entry.top && entry.record.as_ref().is_some_and(|r| old(r, true)) && self.remove(local, entry, false, old) {
				removed.unused += 1;
			}
		}
		let space = || records::space(&local.caches_disk());
		match space() {
			Ok(free) if below(free, 10) => {
				let mut lru: Vec<&Recorded> =
					found.iter().filter(|e| e.top && e.record.as_ref().is_some_and(by_name)).collect();
				lru.sort_by_key(|e| e.record.as_ref().map(|r| r.used));
				for entry in lru {
					if space().is_ok_and(|free| !below(free, 15)) {
						break;
					}
					let old = |record: &Record, there: bool| there && by_name(record);
					if self.remove(local, entry, false, old) {
						removed.room += 1;
					}
				}
			}
			Ok(_) => {}
			Err(e) => eprintln!("qorpera-folder: removing old caches: the caches' disk's free space is not known ({e})"),
		}
		let free = match space() {
			Ok((free, whole)) => format!("{free} of {whole} bytes free"),
			Err(e) => format!("free space not known ({e})"),
		};
		eprintln!(
			"qorpera-folder: removing old caches: {} with their folder gone, {} unused, {} for room, {} records left \
			 without one; {free}, in {} ms",
			removed.gone,
			removed.unused,
			removed.room,
			removed.left,
			started.elapsed().as_millis()
		);
	}

	fn remove(
		&self,
		local: &Local,
		entry: &Recorded,
		listed: bool,
		old: impl Fn(&Record, bool) -> bool,
	) -> bool {
		let (dir, name) = (entry.dir.as_str(), entry.name.as_str());
		// WHY: Re-confirm folder absence outside locks and check DirState once locked so RPCs never stall FUSE ops.
		let before = if listed {
			let snapshot = DirState::capture(local, dir);
			if !found_gone(&self.link.list(dir)) {
				return false;
			}
			Some(snapshot)
		} else {
			None
		};
		let gone = {
			let _moving = local.moving.lock().unwrap();
			let folders = local.folders.lock().unwrap();
			let _renames = match local.no_renames() {
				Ok(held) => held,
				Err(e) if e.kind() == io::ErrorKind::WouldBlock => return false,
				Err(e) => {
					eprintln!("qorpera-folder: removing old caches: the renames' lock ({e})");
					return false;
				}
			};
			let moves = if entry.top { no_moves(local, dir) } else { Ok(None) };
			let _moves = match moves {
				Ok(held) => held,
				Err(e) if e.kind() == io::ErrorKind::WouldBlock => return false,
				Err(e) => {
					eprintln!("qorpera-folder: removing old caches: the moves' lock ({e})");
					return false;
				}
			};
			if entry.top && (!settled(local, dir) || local.whole(dir)) {
				return false;
			}
			if let Some(before) = before {
				if !before.unchanged(local, dir, *folders) {
					return false;
				}
			}
			match local.remove_old(dir, name, old) {
				Ok(Removal::Nothing) => return false,
				Ok(Removal::Record) => return true,
				Ok(Removal::Cache(gone)) => gone,
				Err(e) => {
					eprintln!("qorpera-folder: removing old caches: the cache {name} in {dir:?} ({e})");
					return false;
				}
			}
		};
		let changes = vec![Change::name(Parent::Dir(dir.to_string()), name)];
		let _ = self.kernel.tell(&changes);
		self.kernel.moved(changes);
		take_off(&gone);
		true
	}
}

fn take_off(disk: &Path) {
	let removed = match fs::symlink_metadata(disk) {
		Ok(m) if m.is_dir() => fs::remove_dir_all(disk),
		Ok(_) => fs::remove_file(disk),
		Err(e) => Err(e),
	};
	if let Err(e) = removed {
		eprintln!("qorpera-folder: removing old caches: {} could not be taken off the disk ({e})", disk.display());
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::local::Up;
	use crate::proto::{code, ErrorReply};

	#[test]
	fn short_is_below_the_share_of_the_whole() {
		assert!(below((9, 100), 10));
		assert!(!below((10, 100), 10));
		assert!(below((14, 100), 15));
		assert!(!below((15, 100), 15));
		assert!(!below((u64::MAX, u64::MAX), 15));
		assert!(!below((0, 0), 10));
	}

	#[test]
	fn only_the_nodes_not_found_says_a_folder_is_gone() {
		let answer = |code: &str| Err::<(), _>(Fail::Remote(ErrorReply { code: code.into(), message: String::new() }));
		assert!(found_gone(&answer(code::NOT_FOUND)));
		assert!(found_gone(&answer(code::NOT_A_FOLDER)));
		assert!(!found_gone(&answer(code::BUSY)));
		assert!(!found_gone(&answer(code::UNAVAILABLE)));
		assert!(!found_gone(&Err::<(), _>(Fail::Link(io::Error::other("the link broke")))));
		assert!(!found_gone(&Ok::<_, Fail>(())));
	}

	#[test]
	fn dir_state_detects_concurrent_renames_and_cache_updates() {
		let root = std::env::temp_dir().join(format!("qorpera-pass-state-{}", std::process::id()));
		let _ = fs::remove_dir_all(&root);
		let local = Local::open(&root, None, "v1", (1000, 1000), None).unwrap();
		let dir = "code/o/n/worktrees/w";
		local.mkdir(Up::Mount(dir.to_string()), "node_modules", Area::Cache, 0o755, Some(Kind::Name)).unwrap();
		let before = DirState::capture(&local, dir);
		assert!(before.room_ino.is_some());
		assert!(before.unchanged(&local, dir, 0));
		assert!(!before.unchanged(&local, dir, 1));

		local.cache_gen.fetch_add(1, Ordering::Release);
		assert!(!before.unchanged(&local, dir, 0));

		let fresh = DirState::capture(&local, dir);
		assert!(fresh.unchanged(&local, dir, 0));
		fs::remove_dir_all(local.room(dir, Area::Cache)).unwrap();
		assert!(!fresh.unchanged(&local, dir, 0));

		let _ = fs::remove_dir_all(&root);
	}
}
