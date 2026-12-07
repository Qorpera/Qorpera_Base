use crate::frame::MAX_PAYLOAD;
use crate::proto::{valid_path, Authority, LoggedRead, ReadsAnswer, ReadsRequest};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

const JOURNAL: &str = "reads.jsonl";
const LOCK: &str = "reads.lock";
const LOST: &str = "reads.lost";
const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
enum Line {
	Start { log: String, released: u64 },
	Read { read: LoggedRead },
	Released { seq: u64 },
}

#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum LineRef<'a> {
	Start { log: &'a str, released: u64 },
	Read { read: &'a LoggedRead },
	Released { seq: u64 },
}

struct State {
	log: String,
	last: u64,
	released: u64,
	reads: VecDeque<LoggedRead>,
	lines: usize,
	lost: bool,
}

struct Local {
	lock: File,
	journal: Option<File>,
	dirty: bool,
	state: Option<State>,
	stamp: Option<(u64, u64, u64)>,
	append_buf: Vec<u8>,
}

pub struct ReadLog {
	dir: PathBuf,
	journal_path: PathBuf,
	lost_path: PathBuf,
	lost_cstr: Option<CString>,
	local: Mutex<Local>,
	created: bool,
	last_seq: AtomicU64,
	needs_sync: AtomicBool,
	lost_flag: AtomicBool,
}

impl Drop for ReadLog {
	fn drop(&mut self) {
		if let Ok(mut local) = self.local.lock() {
			if local.dirty {
				if let Some(file) = local.journal.as_ref() {
					let _ = file.sync_data();
				}
				local.dirty = false;
			}
		}
	}
}

pub struct Locked<'a> {
	log: &'a ReadLog,
	local: MutexGuard<'a, Local>,
}

impl ReadLog {
	pub fn open(dir: &Path, fresh: bool) -> io::Result<ReadLog> {
		if fresh {
			std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
		}
		let meta = std::fs::symlink_metadata(dir)?;
		// SAFETY: geteuid has no preconditions.
		if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				"read journal directory must be private to the daemon",
			));
		}
		let unused = std::fs::read_dir(dir)?.try_fold(true, |unused, entry| {
			Ok::<_, io::Error>(unused && entry?.file_name() == "daemon.lock")
		})?;
		let lock = private_file(&dir.join(LOCK), true)?;
		let journal_path = dir.join(JOURNAL);
		let lost_path = dir.join(LOST);
		let lost_cstr = CString::new(lost_path.as_os_str().as_bytes()).ok();
		let mut out = ReadLog {
			dir: dir.to_path_buf(),
			journal_path,
			lost_path,
			lost_cstr,
			local: Mutex::new(Local {
				lock,
				journal: None,
				dirty: false,
				state: None,
				stamp: None,
				append_buf: Vec::new(),
			}),
			created: false,
			last_seq: AtomicU64::new(0),
			needs_sync: AtomicBool::new(false),
			lost_flag: AtomicBool::new(false),
		};
		let created;
		{
			let mut held = out.acquire()?;
			created = !out.journal_path.exists() && fresh && unused;
			if created {
				let state = State {
					log: uuid()?,
					last: 0,
					released: 0,
					reads: VecDeque::new(),
					lines: 1,
					lost: false,
				};
				held.local.state = Some(state);
				held.rewrite()?;
			}
			held.refresh();
		}
		out.created = created;
		Ok(out)
	}

	pub fn created(&self) -> bool { self.created }

	pub fn is_lost(&self) -> bool {
		self.lost_flag.load(Ordering::Acquire)
	}

	pub fn needs_handover(&self, taken: u64) -> bool {
		if self.lost_flag.load(Ordering::Acquire)
			|| self.needs_sync.load(Ordering::Acquire)
			|| self.last_seq.load(Ordering::Acquire) > taken
		{
			return true;
		}
		self.lost_marker_exists()
	}

	fn lost_marker_exists(&self) -> bool {
		if let Some(cstr) = &self.lost_cstr {
			// SAFETY: cstr is a valid NUL-terminated path owned by self.
			if unsafe { libc::access(cstr.as_ptr(), libc::F_OK) } == 0 {
				return true;
			}
			return io::Error::last_os_error().kind() != io::ErrorKind::NotFound;
		}
		self.lost_path.try_exists().unwrap_or(true)
	}

	fn acquire(&self) -> io::Result<Locked<'_>> {
		let local = self.local.lock().unwrap();
		loop {
			// SAFETY: flock uses the live file descriptor owned by this guard.
			if unsafe { libc::flock(local.lock.as_raw_fd(), libc::LOCK_EX) } == 0 {
				return Ok(Locked { log: self, local });
			}
			let e = io::Error::last_os_error();
			if e.kind() != io::ErrorKind::Interrupted {
				return Err(e);
			}
		}
	}

	pub fn locked(&self) -> io::Result<Locked<'_>> {
		let mut held = self.acquire()?;
		held.refresh();
		Ok(held)
	}

	pub fn note(&self, path: &str, version: Option<&str>, authority: Option<&Authority>) -> io::Result<()> {
		if path.is_empty() {
			return Ok(());
		}
		if !valid_path(path) {
			return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid logged path"));
		}
		let mut held = self.locked()?;
		if held.lost() {
			return Err(unproven());
		}
		let seq = held.state().last.checked_add(1).filter(|n| *n <= MAX_SEQUENCE).ok_or_else(unproven)?;
		let read = LoggedRead {
			seq,
			path: path.to_string(),
			version: version.map(str::to_string),
			authority: authority.cloned(),
		};
		if let Err(e) = held.append(&LineRef::Read { read: &read }, false) {
			held.mark_lost();
			return Err(e);
		}
		let state = held.local.state.as_mut().unwrap();
		state.last = seq;
		state.reads.push_back(read);
		self.last_seq.store(seq, Ordering::Release);
		self.needs_sync.store(true, Ordering::Release);
		Ok(())
	}
}

impl Locked<'_> {
	fn state(&self) -> &State {
		self.local.state.as_ref().expect("the journal was opened")
	}
	pub fn last(&self) -> u64 {
		self.state().last
	}
	pub fn released(&self) -> u64 {
		self.state().released
	}
	pub fn lost(&self) -> bool {
		self.state().lost
	}

	pub fn sync(&mut self) -> io::Result<()> {
		if self.local.dirty {
			if let Some(file) = self.local.journal.as_ref() {
				file.sync_data()?;
			}
			self.local.dirty = false;
			self.log.needs_sync.store(false, Ordering::Release);
		}
		Ok(())
	}

	pub fn request(&self, after: u64) -> ReadsRequest {
		let state = self.state();
		let mut reads = Vec::new();
		let mut bytes = 256;
		if !state.lost {
			let mut scratch = Vec::new();
			let start = after.saturating_sub(state.released).min(state.reads.len() as u64) as usize;
			for read in state.reads.range(start..) {
				scratch.clear();
				serde_json::to_writer(&mut scratch, read).expect("a read serializes");
				let size = scratch.len() + 1;
				if bytes + size > MAX_PAYLOAD || reads.len() == 10_000 {
					break;
				}
				bytes += size;
				reads.push(read.clone());
			}
		}
		ReadsRequest { log: state.log.clone(), reads, lost: state.lost }
	}

	pub fn request_payload(&self, after: u64) -> (Vec<u8>, Option<u64>, bool) {
		let state = self.state();
		let suffix: &[u8] = if state.lost { b"],\"lost\":true}" } else { b"]}" };
		let start = if state.lost {
			state.reads.len()
		} else {
			after.saturating_sub(state.released).min(state.reads.len() as u64) as usize
		};
		let remaining = state.reads.len().saturating_sub(start).min(10_000);
		let mut out = Vec::with_capacity((remaining.saturating_mul(96) + 128).min(MAX_PAYLOAD));
		out.extend_from_slice(b"{\"log\":");
		serde_json::to_writer(&mut out, &state.log).expect("log id serializes");
		out.extend_from_slice(b",\"reads\":[");
		let mut count = 0usize;
		let mut last_seq = None;
		if !state.lost {
			for read in state.reads.range(start..) {
				if count == 10_000 {
					break;
				}
				let mark = out.len();
				if count > 0 {
					out.push(b',');
				}
				serde_json::to_writer(&mut out, read).expect("a read serializes");
				if out.len() + suffix.len() > MAX_PAYLOAD {
					out.truncate(mark);
					break;
				}
				count += 1;
				last_seq = Some(read.seq);
			}
		}
		out.extend_from_slice(suffix);
		(out, last_seq, state.lost)
	}

	pub fn acknowledge(&mut self, answer: &ReadsAnswer) -> io::Result<()> {
		let state = self.state();
		if answer.log != state.log || answer.released > answer.taken || answer.taken > state.last {
			self.mark_lost();
			return Err(unproven());
		}
		if answer.released <= state.released {
			return Ok(());
		}
		self.append(&LineRef::Released { seq: answer.released }, true).inspect_err(|_| self.mark_lost())?;
		let state = self.local.state.as_mut().unwrap();
		state.released = answer.released;
		while state.reads.front().is_some_and(|r| r.seq <= state.released) {
			state.reads.pop_front();
		}
		if state.lines > 2 * state.reads.len() + 1024 {
			if let Err(e) = self.rewrite() {
				eprintln!("qorpera-folder: read journal compaction: {e}");
			}
		}
		Ok(())
	}

	fn refresh(&mut self) {
		if self.local.state.as_ref().is_some_and(|s| s.lost) {
			return;
		}
		if self.log.lost_marker_exists() || self.load().is_err() {
			self.mark_lost();
		}
	}

	fn load(&mut self) -> io::Result<()> {
		let meta = std::fs::symlink_metadata(&self.log.journal_path)?;
		// SAFETY: geteuid has no preconditions.
		if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
			self.local.journal = None;
			return Err(io::Error::new(io::ErrorKind::PermissionDenied, "read journal must be private to the daemon"));
		}
		let stamp = (meta.dev(), meta.ino(), meta.len());
		if self.local.stamp == Some(stamp) && self.local.journal.is_some() {
			return Ok(());
		}
		let mut file = private_append_file(&self.log.journal_path, false)?;
		let fmeta = file.metadata()?;
		let stamp = (fmeta.dev(), fmeta.ino(), fmeta.len());
		if self.local.stamp == Some(stamp) {
			self.local.journal = Some(file);
			return Ok(());
		}
		let offset = match self.local.stamp {
			Some((dev, ino, len)) if (dev, ino) == (stamp.0, stamp.1) && len <= stamp.2 => len,
			_ => 0,
		};
		file.seek(SeekFrom::Start(offset))?;
		let mut bytes = Vec::new();
		file.read_to_end(&mut bytes)?;
		let complete = memchr::memrchr(b'\n', &bytes).map_or(0, |n| n + 1);
		if complete < bytes.len() {
			file.set_len(offset + complete as u64)?;
			file.sync_data()?;
		}
		let old_last = self.local.state.as_ref().map_or(0, |s| s.last);
		let old_released = self.local.state.as_ref().map_or(0, |s| s.released);
		let old_log = self.local.state.as_ref().map(|s| s.log.clone());
		if offset == 0 {
			self.local.state = None;
		}
		for bytes in bytes[..complete].split_inclusive(|b| *b == b'\n') {
			let line: Line = serde_json::from_slice(bytes).map_err(|_| unproven())?;
			match line {
				Line::Start { log, released }
					if self.local.state.is_none() && valid_id(&log) && released <= MAX_SEQUENCE =>
				{
					self.local.state = Some(State {
						log,
						last: released,
						released,
						reads: VecDeque::new(),
						lines: 0,
						lost: false,
					});
				}
				Line::Read { read } => {
					let state = self.local.state.as_mut().ok_or_else(unproven)?;
					if read.seq != state.last + 1
						|| read.seq > MAX_SEQUENCE
						|| read.path.is_empty()
						|| !valid_path(&read.path)
					{
						return Err(unproven());
					}
					state.last = read.seq;
					state.reads.push_back(read);
				}
				Line::Released { seq } => {
					let state = self.local.state.as_mut().ok_or_else(unproven)?;
					if seq < state.released || seq > state.last {
						return Err(unproven());
					}
					state.released = seq;
					while state.reads.front().is_some_and(|r| r.seq <= seq) {
						state.reads.pop_front();
					}
				}
				_ => return Err(unproven()),
			}
			self.local.state.as_mut().unwrap().lines += 1;
		}
		let state = self.local.state.as_ref().ok_or_else(unproven)?;
		if state.last < old_last || state.released < old_released || old_log.is_some_and(|id| id != state.log) {
			return Err(unproven());
		}
		self.log.last_seq.store(state.last, Ordering::Release);
		self.local.stamp = Some((stamp.0, stamp.1, offset + complete as u64));
		self.local.journal = Some(file);
		Ok(())
	}

	fn append(&mut self, line: &LineRef<'_>, sync: bool) -> io::Result<()> {
		if self.local.journal.is_none() {
			let file = private_append_file(&self.log.journal_path, false)?;
			self.local.journal = Some(file);
		}
		let local = &mut *self.local;
		local.append_buf.clear();
		serde_json::to_writer(&mut local.append_buf, line)?;
		local.append_buf.push(b'\n');
		let written = local.append_buf.len() as u64;
		let need_stamp = local.stamp.is_none();
		let new_stamp = {
			let file = local.journal.as_mut().unwrap();
			file.write_all(&local.append_buf)?;
			if sync {
				file.sync_data()?;
			}
			if need_stamp {
				let meta = file.metadata()?;
				Some((meta.dev(), meta.ino(), meta.len()))
			} else {
				None
			}
		};
		local.dirty = !sync;
		if sync {
			self.log.needs_sync.store(false, Ordering::Release);
		}
		if let Some(stamp) = new_stamp {
			local.stamp = Some(stamp);
		} else if let Some((dev, ino, len)) = local.stamp {
			local.stamp = Some((dev, ino, len + written));
		}
		local.state.as_mut().unwrap().lines += 1;
		Ok(())
	}

	fn rewrite(&mut self) -> io::Result<()> {
		let path = self.log.dir.join("reads.jsonl.new");
		let file = private_file(&path, true)?;
		file.set_len(0)?;
		let state = self.state();
		{
			let mut writer = std::io::BufWriter::new(&file);
			serde_json::to_writer(&mut writer, &LineRef::Start { log: &state.log, released: state.released })?;
			writer.write_all(b"\n")?;
			for read in &state.reads {
				serde_json::to_writer(&mut writer, &LineRef::Read { read })?;
				writer.write_all(b"\n")?;
			}
			writer.flush()?;
		}
		file.sync_all()?;
		std::fs::rename(&path, &self.log.journal_path)?;
		File::open(&self.log.dir)?.sync_all()?;
		let meta = file.metadata()?;
		self.local.stamp = Some((meta.dev(), meta.ino(), meta.len()));
		self.local.journal = Some(private_append_file(&self.log.journal_path, false)?);
		self.local.dirty = false;
		self.log.needs_sync.store(false, Ordering::Release);
		let state = self.local.state.as_mut().unwrap();
		state.lines = state.reads.len() + 1;
		Ok(())
	}

	fn mark_lost(&mut self) {
		self.local.journal = None;
		self.local.dirty = false;
		self.log.needs_sync.store(false, Ordering::Release);
		self.log.lost_flag.store(true, Ordering::Release);
		if self.local.state.is_none() {
			let log = uuid().unwrap_or_else(|_| "00000000-0000-4000-8000-000000000000".into());
			self.local.state = Some(State {
				log,
				last: 0,
				released: 0,
				reads: VecDeque::new(),
				lines: 0,
				lost: true,
			});
		}
		self.local.state.as_mut().unwrap().lost = true;
		let persist = || -> io::Result<()> {
			private_file(&self.log.lost_path, true)?.sync_all()?;
			File::open(&self.log.dir)?.sync_all()
		};
		if let Err(e) = persist() {
			eprintln!("qorpera-folder: read proof is lost; could not persist its marker: {e}");
		}
	}
}

impl Drop for Locked<'_> {
	fn drop(&mut self) {
		// SAFETY: the guard still owns the live descriptor and mutex.
		unsafe { libc::flock(self.local.lock.as_raw_fd(), libc::LOCK_UN) };
	}
}

fn private_append_file(path: &Path, create: bool) -> io::Result<File> {
	let file = OpenOptions::new()
		.read(true)
		.append(true)
		.create(create)
		.mode(0o600)
		.custom_flags(libc::O_NOFOLLOW)
		.open(path)?;
	let meta = file.metadata()?;
	// SAFETY: geteuid has no preconditions.
	if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
		return Err(io::Error::new(io::ErrorKind::PermissionDenied, "read journal must be private to the daemon"));
	}
	Ok(file)
}

fn private_file(path: &Path, create: bool) -> io::Result<File> {
	let file = OpenOptions::new()
		.read(true)
		.write(true)
		.create(create)
		.mode(0o600)
		.custom_flags(libc::O_NOFOLLOW)
		.open(path)?;
	let meta = file.metadata()?;
	// SAFETY: geteuid has no preconditions.
	if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
		return Err(io::Error::new(
			io::ErrorKind::PermissionDenied,
			"read journal files must be private to the daemon",
		));
	}
	Ok(file)
}

fn unproven() -> io::Error {
	io::Error::other("the mount's read journal cannot be shown complete (unproven)")
}

fn valid_id(id: &str) -> bool {
	id.len() == 36
		&& id.bytes().enumerate().all(
			|(n, b)| {
				if [8, 13, 18, 23].contains(&n) {
					b == b'-'
				} else {
					b.is_ascii_hexdigit()
				}
			},
		)
}

fn uuid() -> io::Result<String> {
	let mut bytes = [0u8; 16];
	let mut at = 0;
	while at < bytes.len() {
		// SAFETY: getrandom writes only into the remaining valid bytes of this local array.
		let n = unsafe { libc::getrandom(bytes[at..].as_mut_ptr().cast(), bytes.len() - at, 0) };
		if n < 0 {
			let e = io::Error::last_os_error();
			if e.kind() == io::ErrorKind::Interrupted {
				continue;
			}
			return Err(e);
		}
		if n == 0 {
			return Err(io::Error::other("getrandom returned no bytes"));
		}
		at += n as usize;
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	let h: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
	Ok(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::Arc;

	struct Temp(PathBuf);
	impl Temp {
		fn new() -> Temp {
			Temp(std::env::temp_dir().join(format!("qorpera-read-log-{}", uuid().unwrap())))
		}
	}
	impl Drop for Temp {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	#[test]
	fn restart_replays_only_the_durably_released_prefixs_successors() {
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		log.note("", None, None).unwrap();
		let receipt =
			Authority { resource_id: uuid().unwrap(), resource_revision: 9, grant_id: None, grant_revision: None };
		log.note("docs", None, Some(&receipt)).unwrap();
		log.note("docs/a", Some("abcdef"), Some(&receipt)).unwrap();
		let id;
		{
			let mut held = log.locked().unwrap();
			let request = held.request(0);
			id = request.log.clone();
			assert_eq!(request.reads.iter().map(|r| r.seq).collect::<Vec<_>>(), [1, 2]);
			assert_eq!(request.reads[0].version, None);
			assert_eq!(request.reads[1].authority, Some(receipt));
			held.acknowledge(&ReadsAnswer { log: id.clone(), taken: 2, released: 1 }).unwrap();
		}
		drop(log);
		let log = ReadLog::open(&dir.0, false).unwrap();
		let mut held = log.locked().unwrap();
		assert_eq!(held.request(0).log, id);
		assert_eq!(held.request(0).reads.iter().map(|r| r.seq).collect::<Vec<_>>(), [2]);
		held.acknowledge(&ReadsAnswer { log: id, taken: 0, released: 0 }).unwrap();
		assert_eq!(held.released(), 1);
	}

	#[test]
	fn separate_publishers_and_mount_threads_share_one_sequence_through_compaction() {
		let dir = Temp::new();
		let mount = Arc::new(ReadLog::open(&dir.0, true).unwrap());
		let publisher = ReadLog::open(&dir.0, false).unwrap();
		let threads: Vec<_> = (0..4)
			.map(|n| {
				let mount = mount.clone();
				std::thread::spawn(move || {
					for i in 0..100 {
						mount.note(&format!("{n}/{i}"), Some("a"), None).unwrap();
					}
				})
			})
			.collect();
		for thread in threads {
			thread.join().unwrap();
		}
		{
			let mut held = publisher.locked().unwrap();
			assert_eq!(held.last(), 400);
			assert_eq!(held.request(0).reads.iter().map(|r| r.seq).collect::<Vec<_>>(), (1..=400).collect::<Vec<_>>());
			let id = held.request(0).log;
			held.acknowledge(&ReadsAnswer { log: id, taken: 400, released: 399 }).unwrap();
			held.rewrite().unwrap();
		}
		mount.note("after", None, None).unwrap();
		let held = publisher.locked().unwrap();
		assert_eq!(held.request(0).reads.iter().map(|r| r.seq).collect::<Vec<_>>(), [400, 401]);
		assert_eq!(held.last(), 401);
	}

	#[test]
	fn a_torn_unanswered_append_is_trimmed_but_complete_bad_records_poison_the_mount() {
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		log.note("kept", Some("a"), None).unwrap();
		drop(log);
		let path = dir.0.join(JOURNAL);
		OpenOptions::new().append(true).open(&path).unwrap().write_all(b"{\"t\":\"read\"").unwrap();
		let log = ReadLog::open(&dir.0, false).unwrap();
		assert!(!log.locked().unwrap().lost());
		log.note("next", Some("b"), None).unwrap();
		assert_eq!(log.locked().unwrap().last(), 2);
		OpenOptions::new().append(true).open(&path).unwrap().write_all(b"not-json\n").unwrap();
		assert!(log.locked().unwrap().lost());
		assert!(log.note("refused", None, None).is_err());
		std::fs::remove_file(&path).unwrap();
		drop(log);
		assert!(ReadLog::open(&dir.0, true).unwrap().locked().unwrap().lost());
	}

	#[test]
	fn missing_journals_and_impossible_acknowledgements_are_never_an_empty_success() {
		for existing_versions in [false, true] {
			let dir = Temp::new();
			std::fs::DirBuilder::new().mode(0o700).create(&dir.0).unwrap();
			if existing_versions {
				std::fs::write(dir.0.join("versions.jsonl"), b"").unwrap();
			}
			let log = ReadLog::open(&dir.0, existing_versions).unwrap();
			assert!(log.locked().unwrap().request(0).lost);
		}
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		log.note("a", Some("a"), None).unwrap();
		let mut held = log.locked().unwrap();
		let id = held.request(0).log;
		assert!(held.acknowledge(&ReadsAnswer { log: id, taken: 1, released: 2 }).is_err());
		assert!(held.lost());
	}

	#[test]
	fn a_publisher_never_creates_missing_state_or_a_lost_marker_there() {
		let dir = Temp::new();
		assert!(matches!(ReadLog::open(&dir.0, false), Err(e) if e.kind() == io::ErrorKind::NotFound));
		assert!(!dir.0.exists());
		let nested = dir.0.join("wrong/state");
		assert!(ReadLog::open(&nested, false).is_err());
		assert!(!dir.0.exists());
	}

	#[test]
	fn a_failed_append_is_unproven_and_a_new_mount_uses_an_independent_empty_log() {
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		log.note("a", Some("a"), None).unwrap();
		let id = log.locked().unwrap().request(0).log;
		std::fs::remove_file(dir.0.join(JOURNAL)).unwrap();
		std::fs::create_dir(dir.0.join(JOURNAL)).unwrap();
		assert!(log.note("b", Some("b"), None).is_err());
		assert!(log.locked().unwrap().lost());
		drop(log);
		assert!(ReadLog::open(&dir.0, false).unwrap().locked().unwrap().lost());
		let fresh = Temp::new();
		let next = ReadLog::open(&fresh.0, true).unwrap();
		let next = next.locked().unwrap();
		assert_ne!(next.request(0).log, id);
		assert_eq!(next.last(), 0);
		assert!(!next.lost());
	}

	#[test]
	fn state_and_journal_files_must_be_owned_by_the_daemon_and_private() {
		use std::os::unix::fs::{symlink, PermissionsExt};
		let dir = Temp::new();
		std::fs::create_dir(&dir.0).unwrap();
		std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).unwrap();
		assert!(ReadLog::open(&dir.0, true).is_err());
		std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o700)).unwrap();
		let log = ReadLog::open(&dir.0, true).unwrap();
		std::fs::set_permissions(dir.0.join(JOURNAL), std::fs::Permissions::from_mode(0o644)).unwrap();
		assert!(log.note("not-served", Some("a"), None).is_err());
		let alias = Temp::new();
		symlink(&dir.0, &alias.0).unwrap();
		assert!(ReadLog::open(&alias.0, false).is_err());
	}

	#[test]
	fn batches_fit_frames_even_for_paths_with_expensive_json_escaping() {
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		let tail = vec!["\u{0001}".repeat(240); 16].join("/");
		for i in 0..100 {
			log.note(&format!("{i}/{tail}"), None, None).unwrap();
		}
		let held = log.locked().unwrap();
		let request = held.request(0);
		assert!(request.reads.len() < 100 && !request.reads.is_empty());
		assert!(serde_json::to_vec(&request).unwrap().len() <= MAX_PAYLOAD);
		assert_eq!(held.request(request.reads.last().unwrap().seq).reads.last().unwrap().seq, 100);
	}

	#[test]
	fn persistent_append_fd_preserves_every_read_and_syncs_on_handover_and_drop() {
		let dir = Temp::new();
		let auth =
			Authority { resource_id: uuid().unwrap(), resource_revision: 1, grant_id: None, grant_revision: None };
		{
			let log = ReadLog::open(&dir.0, true).unwrap();
			for _ in 0..50 {
				log.note("docs/plan.md", Some("v1"), Some(&auth)).unwrap();
			}
			let mut held = log.locked().unwrap();
			assert!(held.local.dirty);
			assert_eq!(held.last(), 50);
			held.sync().unwrap();
			assert!(!held.local.dirty);
			drop(held);
			log.note("docs/plan.md", Some("v1"), Some(&auth)).unwrap();
		}
		let reopened = ReadLog::open(&dir.0, false).unwrap();
		let held = reopened.locked().unwrap();
		assert_eq!(held.last(), 51);
		assert_eq!(held.request(0).reads.len(), 51);
	}

	#[test]
	fn request_payload_serializes_exact_wire_json_and_tracks_handover_dirty_state() {
		let dir = Temp::new();
		let log = ReadLog::open(&dir.0, true).unwrap();
		assert!(!log.needs_handover(0));
		let (empty_bytes, empty_last, empty_lost) = log.locked().unwrap().request_payload(0);
		assert_eq!(empty_last, None);
		assert!(!empty_lost);
		assert_eq!(serde_json::from_slice::<ReadsRequest>(&empty_bytes).unwrap(), log.locked().unwrap().request(0));

		let auth =
			Authority { resource_id: uuid().unwrap(), resource_revision: 3, grant_id: None, grant_revision: None };
		log.note("docs/a.md", Some("v1"), Some(&auth)).unwrap();
		log.note("docs/b.md", None, None).unwrap();
		assert!(log.needs_handover(0));
		assert!(log.needs_handover(2));

		{
			let mut held = log.locked().unwrap();
			held.sync().unwrap();
			let (payload, last_seq, lost) = held.request_payload(0);
			assert_eq!(last_seq, Some(2));
			assert!(!lost);
			let decoded: ReadsRequest = serde_json::from_slice(&payload).unwrap();
			assert_eq!(decoded, held.request(0));
		}
		assert!(!log.needs_handover(2));
		assert!(log.needs_handover(1));

		std::fs::write(dir.0.join(LOST), b"").unwrap();
		assert!(log.needs_handover(2));
		let (lost_bytes, lost_last, lost_flag) = log.locked().unwrap().request_payload(0);
		assert_eq!(lost_last, None);
		assert!(lost_flag);
		let decoded: ReadsRequest = serde_json::from_slice(&lost_bytes).unwrap();
		assert!(decoded.lost && decoded.reads.is_empty());
	}
}
