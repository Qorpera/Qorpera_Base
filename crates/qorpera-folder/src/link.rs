use crate::frame::{kind, read_frame, write_frame, write_frame_parts};
use crate::proto::{
	code, Ack, Change, ChunkHeader, CloseRequest, Entry, ErrorReply, ExecutableRequest, GetChunk, Hello, HelloOk,
	LinkRequest, ListRequest, Listing, OpenRequest, Opened, PathRequest, PublishRequest, ReadRequest, ReadsAnswer,
	RemoveRequest, RenameRequest, Report, Role, Saved, SymlinkRequest, MAX_READ, PART, PROTOCOL,
};
use crate::reads::ReadLog;
use crate::transport::{connect, Stream};
use crate::viewfile::ViewFile;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub const FEED_TIMEOUT: Duration = Duration::from_secs(45);
const ASK_BEFORE_READS: u64 = 64;
const REFRESH_INTERVAL_NS: u64 = 250_000_000;

#[derive(Debug)]
pub enum Fail {
	Remote(ErrorReply),
	Link(io::Error),
}

impl Fail {
	pub fn errno(&self) -> i32 {
		match self {
			Fail::Remote(e) => e.errno(),
			Fail::Link(_) => libc::EIO,
		}
	}
	pub fn view_closed(&self) -> bool {
		matches!(self, Fail::Remote(e) if e.code == code::VIEW_CLOSED || e.code == code::VIEW_REFUSED)
	}
}

impl std::fmt::Display for Fail {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Fail::Remote(e) => write!(f, "{}: {}", e.code, e.message),
			Fail::Link(e) => write!(f, "link: {e}"),
		}
	}
}

#[derive(Debug)]
pub struct PublishFailure {
	pub failure: Fail,
	pub report: Option<Report>,
}

impl From<Fail> for PublishFailure {
	fn from(failure: Fail) -> Self {
		Self { failure, report: None }
	}
}

impl std::fmt::Display for PublishFailure {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		self.failure.fmt(f)
	}
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct View {
	pub environment_id: String,
	pub view_id: String,
	pub pass: String,
}

impl std::fmt::Debug for View {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("View")
			.field("environment_id", &self.environment_id)
			.field("view_id", &self.view_id)
			.finish_non_exhaustive()
	}
}

pub struct Link {
	addr: String,
	view: Mutex<Current>,
	view_file: Option<Arc<ViewFile>>,
	abandon: bool,
	grace: bool,
	feed: Mutex<Option<Connection>>,
	free: Mutex<Vec<Connection>>,
	ready: Condvar,
	open: Mutex<usize>,
	max: usize,
	closed: AtomicBool,
	epoch: AtomicU64,
	has_closed_at: AtomicBool,
	started: Instant,
	last_refresh_ns: AtomicU64,
	on_closed: Mutex<Option<Box<dyn FnOnce() + Send>>>,
	timeout: Duration,
	reads: Option<Arc<ReadLog>>,
	handover_lock: Mutex<()>,
}

struct Current {
	view: View,
	epoch: u64,
	accepted: bool,
	switchable: bool,
	closed_at: Option<Instant>,
}

struct Connection {
	stream: Stream,
	epoch: u64,
	taken: u64,
	intake_lost: Option<bool>,
	read_timeout: Option<Duration>,
	write_timeout: Option<Duration>,
}

impl Connection {
	fn ensure_timeouts(&mut self, read: Option<Duration>, write: Option<Duration>) -> io::Result<()> {
		if self.read_timeout == read && self.write_timeout == write {
			return Ok(());
		}
		self.stream.set_timeouts(read, write)?;
		self.read_timeout = read;
		self.write_timeout = write;
		Ok(())
	}
}
impl std::ops::Deref for Connection { type Target = Stream; fn deref(&self) -> &Stream { &self.stream } }
impl std::ops::DerefMut for Connection { fn deref_mut(&mut self) -> &mut Stream { &mut self.stream } }

impl Link {
	pub fn with_view_file(mut self, store: Arc<ViewFile>, grace: bool, abandon: bool) -> Link {
		self.view_file = Some(store);
		self.grace = grace;
		self.abandon = abandon;
		self
	}

	pub fn has_reads(&self) -> bool { self.reads.is_some() }

	pub fn reads_lost(&self) -> bool {
		self.reads.as_ref().is_some_and(|log| log.is_lost() || log.locked().is_ok_and(|l| l.lost()))
	}

	pub fn epoch(&self) -> u64 { self.epoch.load(Ordering::Acquire) }

	fn elapsed_ns(&self) -> u64 {
		(self.started.elapsed().as_nanos().min(u64::MAX as u128) as u64).max(1)
	}

	pub fn refresh(&self) -> Result<bool, Fail> {
		self.expire();
		if self.closed() {
			return Err(Fail::Remote(ErrorReply { code: code::VIEW_CLOSED.into(), message: "the view is closed".into() }));
		}
		let before = self.epoch();
		if let Some(store) = &self.view_file {
			let target = store.target().map_err(Fail::Link)?;
			let changed = target != self.view.lock().unwrap().view;
			if changed {
				let (connection, _) = self.hello(Role::Io, self.timeout)?;
				connection.shutdown();
			}
			self.last_refresh_ns.store(self.elapsed_ns(), Ordering::Release);
		}
		self.expire();
		Ok(before != self.epoch())
	}

	pub fn expire(&self) {
		let expired = self.view.lock().unwrap().closed_at.is_some_and(|at| at.elapsed() >= Duration::from_secs(60));
		if expired && !self.closed.swap(true, Ordering::SeqCst) {
			let _free = self.free.lock().unwrap();
			self.ready.notify_all();
			drop(_free);
			self.fire_closed();
		}
	}
	pub fn new(addr: String, view: View, max: usize) -> Link {
		Link {
			addr,
			view: Mutex::new(Current { view, epoch: 0, accepted: false, switchable: false, closed_at: None }),
			view_file: None,
			abandon: false,
			grace: false,
			feed: Mutex::new(None),
			free: Mutex::new(Vec::new()),
			ready: Condvar::new(),
			open: Mutex::new(0),
			max: max.max(1),
			closed: AtomicBool::new(false),
			epoch: AtomicU64::new(0),
			has_closed_at: AtomicBool::new(false),
			started: Instant::now(),
			last_refresh_ns: AtomicU64::new(0),
			on_closed: Mutex::new(None),
			timeout: REQUEST_TIMEOUT,
			reads: None,
			handover_lock: Mutex::new(()),
		}
	}

	pub fn with_reads(mut self, reads: Arc<ReadLog>) -> Link {
		self.reads = Some(reads);
		self
	}

	pub fn record_read(&self, path: &str, version: Option<&str>, authority: Option<&crate::proto::Authority>) -> io::Result<()> {
		self.reads.as_ref().map_or(Ok(()), |log| log.note(path, version, authority))
	}

	pub fn when_closed(&self, f: impl FnOnce() + Send + 'static) {
		*self.on_closed.lock().unwrap() = Some(Box::new(f));
		if self.closed() {
			self.fire_closed();
		}
	}

	fn fire_closed(&self) {
		let f = self.on_closed.lock().unwrap().take();
		if let Some(f) = f {
			f();
		}
	}

	pub fn closed(&self) -> bool {
		self.closed.load(Ordering::SeqCst)
	}

	pub fn abandon_earlier(&self) -> Result<(), Fail> {
		let (connection, _) = self.hello_as(Role::Io, self.timeout, true)?;
		connection.shutdown();
		Ok(())
	}

	fn hello(&self, role: Role, timeout: Duration) -> Result<(Connection, HelloOk), Fail> {
		self.hello_as(role, timeout, self.abandon)
	}

	fn hello_as(&self, role: Role, timeout: Duration, abandon: bool) -> Result<(Connection, HelloOk), Fail> {
		// WHY: Hold only the interprocess view lock across hello/checkpoint so a stalled hello cannot deadlock pool or journal IO.
		let proof = self.view_file.as_ref().map(|store| store.prepare()).transpose().map_err(Fail::Link)?;
		let target = proof.as_ref().map(|p| p.target.clone()).unwrap_or_else(|| self.view.lock().unwrap().view.clone());
		let before = self.epoch();
		let remaining = self.view.lock().unwrap().closed_at.map(|at| Duration::from_secs(60).saturating_sub(at.elapsed()));
		let timeout = remaining.map_or(timeout, |left| timeout.min(left.max(Duration::from_millis(1))));
		let mut stream = connect(&self.addr).map_err(Fail::Link)?;
		stream.set_timeouts(Some(timeout), Some(self.timeout)).map_err(Fail::Link)?;
		let hello = Hello {
			protocol: PROTOCOL,
			environment_id: target.environment_id.clone(),
			view_id: target.view_id.clone(),
			pass: target.pass.clone(),
			role,
			previous: proof.as_ref().and_then(|p| p.previous.as_ref()).map(|old| crate::proto::Previous { view_id: old.view_id.clone(), pass: old.pass.clone() }),
			abandon: abandon && role == Role::Io,
		};
		let ok: HelloOk = match exchange(&mut stream, kind::HELLO, &json(&hello), kind::HELLO_OK).and_then(|b| parse(&b)) {
			Ok(ok) => ok,
			Err(f) => {
				// WHY: A refused successor must not close the already-accepted view or reset its grace deadline.
				let same = self.view.lock().unwrap().view == target;
				if same { self.note(before, &f); }
				return Err(f);
			}
		};
		if ok.protocol != PROTOCOL || ok.view_id != target.view_id {
			return Err(Fail::Link(io::Error::other("the node answered for another view or protocol")));
		}
		self.expire();
		if self.closed() && self.view.lock().unwrap().accepted {
			return Err(Fail::Remote(ErrorReply { code: code::VIEW_CLOSED.into(), message: "the closed view's grace expired".into() }));
		}
		if let Some(proof) = &proof { proof.accepted().map_err(Fail::Link)?; }
		let (epoch, changed) = {
			let mut current = self.view.lock().unwrap();
			let changed = current.view != target;
			if changed {
				current.view = target;
				current.epoch += 1;
				current.closed_at = None;
				self.epoch.store(current.epoch, Ordering::Release);
				self.has_closed_at.store(false, Ordering::Release);
				self.closed.store(false, Ordering::SeqCst);
			}
			current.accepted = true;
			current.switchable = ok.switchable;
			(current.epoch, changed)
		};
		if proof.is_some() {
			self.last_refresh_ns.store(self.elapsed_ns(), Ordering::Release);
		}
		if changed {
			self.drop_idle();
			if let Some(feed) = self.feed.lock().unwrap().take() { feed.shutdown(); }
		}
		Ok((
			Connection {
				stream,
				epoch,
				taken: 0,
				intake_lost: None,
				read_timeout: Some(timeout),
				write_timeout: Some(self.timeout),
			},
			ok,
		))
	}

	pub fn open_feed(&self) -> Result<(Feed, HelloOk), Fail> {
		let (connection, ok) = self.hello(Role::Feed, FEED_TIMEOUT)?;
		let mut active = self.feed.lock().unwrap();
		if connection.epoch != self.epoch() {
			return Err(Fail::Link(io::Error::other("the view changed while opening its feed")));
		}
		*active = Some(Connection {
			stream: connection.try_clone().map_err(Fail::Link)?,
			epoch: connection.epoch,
			taken: 0,
			intake_lost: None,
			read_timeout: connection.read_timeout,
			write_timeout: connection.write_timeout,
		});
		Ok((Feed { connection }, ok))
	}

	pub fn feed_failed(&self, feed: &Feed, fail: &Fail) { self.note(feed.connection.epoch, fail); }
	pub fn feed_current(&self, feed: &Feed) -> bool { self.epoch() == feed.connection.epoch }

	pub fn list(&self, path: &str) -> Result<Vec<Entry>, Fail> {
		let mut out = Vec::new();
		let mut after = None;
		let mut epoch = self.epoch();
		loop {
			let req = ListRequest { path: path.to_string(), after: after.take() };
			let page: Listing = self.call(kind::LIST, &json(&req), kind::LISTING).and_then(|b| parse(&b))?;
			let now = self.epoch();
			if now != epoch {
				epoch = now;
				out.clear();
				after = None;
				continue;
			}
			out.extend(page.entries);
			match page.next {
				Some(next) => after = Some(next),
				None => return Ok(out),
			}
		}
	}

	pub fn read(&self, path: &str, version: &str, offset: u64, length: u32) -> Result<Vec<u8>, Fail> {
		let req = ReadRequest { path: path.to_string(), version: version.to_string(), offset, length: length.min(MAX_READ) };
		let data = self.call(kind::READ, &json(&req), kind::DATA)?;
		if data.len() > req.length as usize {
			return Err(Fail::Link(io::Error::other("the node sent more than was asked for")));
		}
		Ok(data)
	}

	fn call(&self, request: u8, payload: &[u8], answer: u8) -> Result<Vec<u8>, Fail> {
		let mut attempt = 0;
		loop {
			attempt += 1;
			let mut s = match self.take() {
				Ok(s) => s,
				Err(Fail::Link(_)) if attempt == 1 => continue,
				Err(f) => return Err(f),
			};
			if let Err(e) = s.ensure_timeouts(Some(self.timeout), Some(self.timeout)) {
				s.shutdown();
				self.lost();
				if attempt == 1 {
					continue;
				}
				return Err(Fail::Link(e));
			}
			match exchange(&mut s, request, payload, answer) {
				Ok(data) => {
					let current = s.epoch == self.epoch();
					self.give(s);
					if current { return Ok(data); }
					continue;
				}
				Err(f @ Fail::Remote(_)) => {
					let epoch = s.epoch;
					self.answered(s, &f);
					if f.view_closed() && self.view_file.is_some() && !self.closed() {
						let _ = self.refresh();
					}
					if epoch != self.epoch() { continue; }
					return Err(f);
				}
				Err(Fail::Link(e)) => {
					self.lost();
					self.drop_idle();
					if attempt > 1 {
						return Err(Fail::Link(e));
					}
				}
			}
		}
	}

	fn change(&self, request: u8, payload: &[u8], answer: u8) -> Result<Vec<u8>, Fail> {
		self.change_parts(request, &[payload], answer)
	}

	fn change_parts(&self, request: u8, parts: &[&[u8]], answer: u8) -> Result<Vec<u8>, Fail> {
		let mut attempt = 0;
		loop {
			attempt += 1;
			let mut s = match self.take() {
				Ok(s) => s,
				Err(Fail::Link(_)) if attempt == 1 => continue,
				Err(f) => return Err(f),
			};
			if let Err(f) = self.send_change_parts(&mut s, request, parts) {
				if let Fail::Remote(_) = f {
					let epoch = s.epoch;
					self.answered(s, &f);
					if f.view_closed() && self.view_file.is_some() && !self.closed() {
						let _ = self.refresh();
					}
					if epoch != self.epoch() && f.view_closed() { continue; }
					return Err(f);
				}
				self.lost();
				self.drop_idle();
				if attempt == 1 {
					continue;
				}
				return Err(f);
			}
			return match read_answer(&mut s, answer) {
				Ok(data) => {
					self.give(s);
					Ok(data)
				}
				Err(f @ Fail::Remote(_)) => {
					let epoch = s.epoch;
					self.answered(s, &f);
					if f.view_closed() && self.view_file.is_some() && !self.closed() {
						let _ = self.refresh();
					}
					if epoch != self.epoch() && f.view_closed() { continue; }
					Err(f)
				}
				Err(Fail::Link(e)) => {
					self.lost();
					Err(Fail::Link(e))
				}
			};
		}
	}

	fn send_change(&self, s: &mut Connection, request: u8, payload: &[u8]) -> Result<u64, Fail> {
		self.send_change_parts(s, request, &[payload])
	}

	fn send_change_parts(&self, s: &mut Connection, request: u8, parts: &[&[u8]]) -> Result<u64, Fail> {
		let through = if let Some(reads) = &self.reads {
			if request != kind::PUBLISH && s.intake_lost == Some(false) && !reads.needs_handover(s.taken) {
				s.taken
			} else {
				let _handover = self.handover_lock.lock().unwrap();
				let (through, lost) = self.hand_over(s, reads)?;
				if lost && request != kind::PUBLISH {
					return Err(Fail::Remote(ErrorReply { code: code::DENIED.into(), message: "the read journal is unproven".into() }));
				}
				through
			}
		} else {
			0
		};
		// WHY: Mutations wait without a read timeout because the node may block on a boundary and still apply the write.
		s.ensure_timeouts(None, Some(self.timeout)).map_err(Fail::Link)?;
		write_frame_parts(&mut s.stream, request, parts).map_err(Fail::Link)?;
		Ok(through)
	}

	fn hand_over(&self, s: &mut Connection, reads: &ReadLog) -> Result<(u64, bool), Fail> {
		loop {
			let (payload, sent, lost) = {
				let mut log = reads.locked().map_err(Fail::Link)?;
				log.sync().map_err(Fail::Link)?;
				let after = log.released().max(s.taken);
				if after >= log.last() && s.intake_lost == Some(log.lost()) {
					return Ok((log.last(), log.lost()));
				}
				// WHY: An empty request returns what the service holds, so a new connection does not send it a long log again.
				let ask = s.intake_lost.is_none() && log.last().saturating_sub(after) > ASK_BEFORE_READS;
				log.request_payload(if ask { log.last() } else { after })
			};
			s.ensure_timeouts(Some(self.timeout), Some(self.timeout)).map_err(Fail::Link)?;
			let answer: ReadsAnswer = exchange(s, kind::READS, &payload, kind::READS_OK).and_then(|b| parse(&b))?;
			let done = {
				let mut log = reads.locked().map_err(Fail::Link)?;
				log.acknowledge(&answer).map_err(Fail::Link)?;
				if sent.is_some_and(|seq| answer.taken < seq) {
					return Err(Fail::Link(io::Error::other("the service did not take the complete read prefix")));
				}
				s.taken = s.taken.max(answer.taken);
				s.intake_lost = Some(lost);
				let after = s.taken.max(log.released());
				(lost || after >= log.last()).then(|| (log.last(), log.lost()))
			};
			if let Some(result) = done {
				return Ok(result);
			}
		}
	}

	fn drop_idle(&self) {
		let idle = std::mem::take(&mut *self.free.lock().unwrap());
		for s in idle {
			s.shutdown();
			self.lost();
		}
	}

	fn answered(&self, s: Connection, f: &Fail) {
		let epoch = s.epoch;
		match f {
			Fail::Remote(e) if e.code == code::UNAVAILABLE => {
				s.shutdown();
				self.lost();
			}
			_ => self.give(s),
		}
		self.note(epoch, f);
	}

	pub fn open_write(&self, request: &OpenRequest) -> Result<Opened, Fail> {
		self.change(kind::OPEN, &json(request), kind::OPENED).and_then(|b| parse(&b))
	}

	pub fn put_chunk(&self, handle: u32, index: u32, data: &[u8]) -> Result<(), Fail> {
		let sha256 = hex(&Sha256::digest(data));
		let mut attempt = 0;
		'whole: loop {
			attempt += 1;
			let mut offset = 0;
			while offset < data.len() {
				let end = (offset + PART).min(data.len());
				let header = json(&ChunkHeader {
					handle,
					index,
					sha256: sha256.clone(),
					bytes: data.len() as u64,
					offset: offset as u64,
				});
				let hdr_len = (header.len() as u32).to_be_bytes();
				match self.change_parts(kind::CHUNK, &[&hdr_len, &header, &data[offset..end]], kind::DONE) {
					Ok(_) => offset = end,
					Err(Fail::Link(_)) if attempt == 1 => continue 'whole,
					Err(f) => return Err(f),
				}
			}
			return Ok(());
		}
	}

	pub fn get_chunk(&self, handle: u32, index: u32, offset: u64, length: u32) -> Result<Vec<u8>, Fail> {
		let request = GetChunk { handle, index, offset, length: length.min(MAX_READ) };
		let data = self.call(kind::GET_CHUNK, &json(&request), kind::DATA)?;
		if data.len() > request.length as usize {
			return Err(Fail::Link(io::Error::other("the node sent more than was asked for")));
		}
		Ok(data)
	}

	pub fn close_write(&self, handle: u32, size: u64) -> Result<String, Fail> {
		let request = CloseRequest { handle, size, discard: false };
		let saved: Saved = self.change(kind::CLOSE, &json(&request), kind::DONE).and_then(|b| parse(&b))?;
		Ok(saved.version)
	}

	pub fn discard_write(&self, handle: u32) -> Result<(), Fail> {
		self.change(kind::CLOSE, &json(&CloseRequest { handle, size: 0, discard: true }), kind::DONE).map(drop)
	}

	pub fn mkdir(&self, path: &str) -> Result<(), Fail> {
		self.change(kind::MKDIR, &json(&PathRequest { path: path.to_string() }), kind::DONE).map(drop)
	}

	pub fn unlink(&self, path: &str, base: Option<String>) -> Result<(), Fail> {
		self.change(kind::UNLINK, &json(&RemoveRequest { path: path.to_string(), base }), kind::DONE).map(drop)
	}

	pub fn rmdir(&self, path: &str, base: Option<String>) -> Result<(), Fail> {
		self.change(kind::RMDIR, &json(&RemoveRequest { path: path.to_string(), base }), kind::DONE).map(drop)
	}

	pub fn rename(&self, request: &RenameRequest) -> Result<(), Fail> {
		self.change(kind::RENAME, &json(request), kind::DONE).map(drop)
	}

	pub fn set_executable(&self, path: &str, base: Option<String>, executable: bool) -> Result<String, Fail> {
		let request = ExecutableRequest { path: path.to_string(), base, executable };
		let saved: Saved = self.change(kind::EXECUTABLE, &json(&request), kind::DONE).and_then(|b| parse(&b))?;
		Ok(saved.version)
	}

	pub fn symlink(&self, path: &str, target: &str) -> Result<String, Fail> {
		let request = SymlinkRequest { path: path.to_string(), target: target.to_string() };
		let saved: Saved = self.change(kind::SYMLINK, &json(&request), kind::DONE).and_then(|b| parse(&b))?;
		Ok(saved.version)
	}

	pub fn hard_link(&self, request: &LinkRequest) -> Result<String, Fail> {
		let saved: Saved = self.change(kind::LINK, &json(request), kind::DONE).and_then(|b| parse(&b))?;
		Ok(saved.version)
	}

	pub fn publish(&self) -> Result<Report, PublishFailure> {
		self.publish_final(false)
	}

	pub fn publish_final(&self, final_boundary: bool) -> Result<Report, PublishFailure> {
		let (mut s, _) = self.hello(Role::Io, self.timeout)?;
		let epoch = s.epoch;
		let mut received = None;
		let answer = (|| -> Result<(), Fail> {
			let through = self.send_change(&mut s, kind::PUBLISH, &json(&PublishRequest { final_boundary }))?;
			let bytes = read_answer(&mut s, kind::REPORT).map_err(|f| match f {
				Fail::Link(e) => Fail::Link(io::Error::new(
					e.kind(),
					format!("the request went out but no answer came ({e}), so whether the boundary ran is unknown"),
				)),
				f => f,
			})?;
			received = Some(parse::<Report>(&bytes)?);
			let report = received.as_ref().unwrap();
			if report.refused.is_none() && !report.closed {
				if let Some(reads) = &self.reads {
					let (payload, _, _) = {
						let log = reads.locked().map_err(Fail::Link)?;
						// WHY: Poll only without sending reads logged after the boundary; an empty report is not release proof.
						log.request_payload(log.last())
					};
					s.ensure_timeouts(Some(self.timeout), Some(self.timeout)).map_err(Fail::Link)?;
					let acknowledged: ReadsAnswer = exchange(&mut s, kind::READS, &payload, kind::READS_OK).and_then(|b| parse(&b))?;
					let mut log = reads.locked().map_err(Fail::Link)?;
					log.acknowledge(&acknowledged).map_err(Fail::Link)?;
					if log.lost() || log.released() < through {
						return Err(Fail::Link(io::Error::other("the boundary's read release did not complete; ask again")));
					}
				}
				if final_boundary && report.paths.iter().all(|entry| entry.outcome == "saved") {
					return Err(Fail::Link(io::Error::other("the final boundary did not close the view; ask again")));
				}
			}
			Ok(())
		})();
		s.shutdown();
		if let Err(f) = &answer {
			self.note(epoch, f);
		}
		match answer {
			Ok(()) => Ok(received.unwrap()),
			Err(failure) => Err(PublishFailure { failure, report: received }),
		}
	}

	fn note(&self, epoch: u64, f: &Fail) {
		if !f.view_closed() { return; }
		let defer = {
			let mut current = self.view.lock().unwrap();
			if current.epoch != epoch { return; }
			let defer = self.grace && current.accepted && current.switchable;
			if defer {
				current.closed_at.get_or_insert_with(Instant::now);
				self.has_closed_at.store(true, Ordering::Release);
			}
			defer
		};
		if !defer { self.closed.store(true, Ordering::SeqCst); }
		{
			let _free = self.free.lock().unwrap();
			self.ready.notify_all();
		}
		if !defer { self.fire_closed(); }
	}

	fn take(&self) -> Result<Connection, Fail> {
		if self.has_closed_at.load(Ordering::Acquire) {
			self.expire();
		}
		if self.closed() {
			return Err(Fail::Remote(ErrorReply { code: code::VIEW_CLOSED.into(), message: "the view is closed".into() }));
		}
		if self.view_file.is_some() {
			let now_ns = self.elapsed_ns();
			let last = self.last_refresh_ns.load(Ordering::Acquire);
			if last == 0 || now_ns.saturating_sub(last) >= REFRESH_INTERVAL_NS || self.has_closed_at.load(Ordering::Acquire) {
				self.refresh()?;
			}
		}
		let mut free = self.free.lock().unwrap();
		loop {
			if self.closed() {
				return Err(Fail::Remote(ErrorReply { code: code::VIEW_CLOSED.into(), message: "the view is closed".into() }));
			}
			if let Some(s) = free.pop() {
				if s.epoch == self.epoch() { return Ok(s); }
				s.shutdown();
				let mut open = self.open.lock().unwrap();
				*open = open.saturating_sub(1);
				continue;
			}
			{
				let mut open = self.open.lock().unwrap();
				if *open < self.max {
					*open += 1;
					drop(open);
					drop(free);
					return self.hello(Role::Io, self.timeout).map(|(s, _)| s).inspect_err(|_| {
						self.lost();
					});
				}
			}
			free = self.ready.wait(free).unwrap();
		}
	}

	fn give(&self, s: Connection) {
		let mut free = self.free.lock().unwrap();
		if s.epoch == self.epoch() {
			free.push(s);
		} else {
			s.shutdown();
			let mut open = self.open.lock().unwrap();
			*open = open.saturating_sub(1);
		}
		self.ready.notify_one();
	}

	fn lost(&self) {
		let _free = self.free.lock().unwrap();
		let mut open = self.open.lock().unwrap();
		*open = open.saturating_sub(1);
		self.ready.notify_one();
	}
}

pub struct Feed {
	connection: Connection,
}

impl Feed {
	pub fn next(&mut self) -> Result<Change, Fail> {
		let (k, payload) = read_frame(&mut self.connection.stream).map_err(Fail::Link)?;
		match k {
			kind::CHANGE => parse(&payload),
			kind::ERROR => Err(Fail::Remote(parse(&payload)?)),
			other => Err(Fail::Link(io::Error::other(format!("unexpected frame {other} on the feed")))),
		}
	}

	pub fn ack(&mut self, seq: u64) -> Result<(), Fail> {
		write_frame(&mut self.connection.stream, kind::ACK, &json(&Ack { seq })).map_err(Fail::Link)
	}

	pub fn close(&self) {
		self.connection.shutdown();
	}
}

fn exchange(s: &mut Stream, request: u8, payload: &[u8], answer: u8) -> Result<Vec<u8>, Fail> {
	write_frame(s, request, payload).map_err(Fail::Link)?;
	read_answer(s, answer)
}

fn read_answer(s: &mut Stream, answer: u8) -> Result<Vec<u8>, Fail> {
	let (k, body) = read_frame(s).map_err(Fail::Link)?;
	if k == answer {
		Ok(body)
	} else if k == kind::ERROR {
		Err(Fail::Remote(parse(&body)?))
	} else {
		Err(Fail::Link(io::Error::other(format!("unexpected frame {k}"))))
	}
}

fn json(v: &impl serde::Serialize) -> Vec<u8> {
	serde_json::to_vec(v).expect("protocol messages always serialize")
}

fn parse<T: DeserializeOwned>(b: &[u8]) -> Result<T, Fail> {
	serde_json::from_slice(b).map_err(|e| Fail::Link(io::Error::new(io::ErrorKind::InvalidData, e)))
}

fn hex(bytes: &[u8]) -> String {
	bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl crate::writer::Chunks for Link {
	fn put(&self, handle: u32, index: u32, data: &[u8]) -> Result<(), Fail> {
		self.put_chunk(handle, index, data)
	}
	fn get(&self, handle: u32, index: u32, offset: u64, length: u64) -> Result<Vec<u8>, Fail> {
		self.get_chunk(handle, index, offset, length.min(MAX_READ as u64) as u32)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::frame::{read_frame, write_frame};
	use crate::proto::{Entry, EntryKind};
	use std::os::unix::net::UnixListener;
	use std::sync::atomic::AtomicUsize;
	use std::sync::Arc;

	fn entry(name: &str) -> Entry {
		Entry { name: name.into(), kind: EntryKind::File, size: 3, mtime_ms: 0, executable: false, version: "v1".into(), authority: None }
	}

	fn fake_node(dir: &std::path::Path, drop_after: usize, hellos: Arc<AtomicUsize>) -> String {
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		std::thread::spawn(move || {
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				let hellos = hellos.clone();
				std::thread::spawn(move || {
					let (k, body) = read_frame(&mut s).unwrap();
					assert_eq!(k, kind::HELLO);
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					hellos.fetch_add(1, Ordering::SeqCst);
					if hello.pass != "right" {
						let e = ErrorReply { code: code::VIEW_REFUSED.into(), message: "no".into() };
						write_frame(&mut s, kind::ERROR, &serde_json::to_vec(&e).unwrap()).unwrap();
						return;
					}
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 7, read_only: true, switchable: false, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &serde_json::to_vec(&ok).unwrap()).unwrap();
					for _ in 0..drop_after {
						let Ok((k, body)) = read_frame(&mut s) else { return };
						match k {
							kind::LIST => {
								let req: ListRequest = serde_json::from_slice(&body).unwrap();
								let names = ["a", "b", "c", "d", "e"];
								let start = req.after.map_or(0, |a| names.iter().position(|n| *n == a).unwrap() + 1);
								let page: Vec<Entry> = names[start..].iter().take(2).map(|n| entry(n)).collect();
								let next = (start + 2 < names.len()).then(|| page.last().unwrap().name.clone());
								let listing = Listing { entries: page, next };
								write_frame(&mut s, kind::LISTING, &serde_json::to_vec(&listing).unwrap()).unwrap();
							}
							kind::READ => {
								let req: ReadRequest = serde_json::from_slice(&body).unwrap();
								if req.path == "a" && req.version == "v1" {
									let data = &b"abc"[req.offset as usize..];
									write_frame(&mut s, kind::DATA, &data[..data.len().min(req.length as usize)]).unwrap();
								} else {
									let e = ErrorReply { code: code::STALE.into(), message: String::new() };
									write_frame(&mut s, kind::ERROR, &serde_json::to_vec(&e).unwrap()).unwrap();
								}
							}
							_ => panic!("unexpected frame {k}"),
						}
					}
				});
			}
		});
		format!("unix:{}", path.display())
	}

	fn tempdir() -> std::path::PathBuf {
		let dir = std::env::temp_dir().join(format!("qorpera-folder-test-{}-{}", std::process::id(), rand_suffix()));
		std::fs::create_dir(&dir).unwrap();
		dir
	}

	fn rand_suffix() -> u64 {
		static N: AtomicUsize = AtomicUsize::new(0);
		N.fetch_add(1, Ordering::SeqCst) as u64 * 1_000_003 + std::time::UNIX_EPOCH.elapsed().unwrap().subsec_nanos() as u64
	}

	fn view(pass: &str) -> View {
		View { environment_id: "env-1".into(), view_id: "view-1".into(), pass: pass.into() }
	}

	#[test]
	fn each_connection_takes_only_new_reads_and_still_reports_later_lost_proof() {
		for count in [0, 40] {
			let dir = tempdir();
			let state = dir.join("state");
			let reads = Arc::new(ReadLog::open(&state, true).unwrap());
			for n in 0..count { reads.note(&format!("input/{n}"), Some("v1"), None).unwrap(); }
			let path = dir.join("node.sock");
			let listener = UnixListener::bind(&path).unwrap();
			let received = Arc::new(Mutex::new(Vec::<crate::proto::ReadsRequest>::new()));
			let received_by_node = received.clone();
			std::thread::spawn(move || {
				for conn in listener.incoming() {
					let mut s = conn.unwrap();
					let received = received_by_node.clone();
					std::thread::spawn(move || {
						let (_, body) = read_frame(&mut s).unwrap();
						let hello: Hello = serde_json::from_slice(&body).unwrap();
						let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
						write_frame(&mut s, kind::HELLO_OK, &json(&ok)).unwrap();
						let mut taken = 0;
						while let Ok((kind, body)) = read_frame(&mut s) {
							if kind == kind::READS {
								let request: crate::proto::ReadsRequest = serde_json::from_slice(&body).unwrap();
								taken = request.reads.last().map_or(taken, |read| read.seq);
								let answer = ReadsAnswer { log: request.log.clone(), taken, released: 0 };
								received.lock().unwrap().push(request);
								if write_frame(&mut s, kind::READS_OK, &json(&answer)).is_err() { break; }
							} else {
								assert_eq!(kind, kind::MKDIR);
								if write_frame(&mut s, kind::DONE, b"{}").is_err() { break; }
							}
						}
					});
				}
			});
			let link = Link::new(format!("unix:{}", path.display()), view("right"), 1).with_reads(reads.clone());
			link.mkdir("first").unwrap();
			link.mkdir("second").unwrap();
			assert_eq!(received.lock().unwrap().len(), 1, "no repeated intake, including an empty log");
			assert_eq!(received.lock().unwrap()[0].reads.len(), count);
			reads.note("new", Some("v2"), None).unwrap();
			link.mkdir("third").unwrap();
			assert_eq!(received.lock().unwrap()[1].reads.len(), 1);
			assert_eq!(received.lock().unwrap()[1].reads[0].seq, count as u64 + 1);
			link.drop_idle();
			link.mkdir("after-reconnect").unwrap();
			assert_eq!(received.lock().unwrap()[2].reads.len(), count + 1);
			std::fs::write(state.join("reads.lost"), b"").unwrap();
			assert!(link.mkdir("must-not-go-out").is_err());
			let got = received.lock().unwrap();
			assert_eq!(got.len(), 4);
			assert!(got[3].lost && got[3].reads.is_empty(), "a live stream must hear newly lost proof");
			drop(got);
			link.drop_idle();
			std::fs::remove_dir_all(dir).unwrap();
		}
	}

	#[test]
	fn a_new_connection_sends_a_long_read_log_only_to_a_service_without_it() {
		let dir = tempdir();
		let reads = Arc::new(ReadLog::open(&dir.join("state"), true).unwrap());
		for n in 0..200 { reads.note(&format!("input/{n}"), Some("v1"), None).unwrap(); }
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let held = Arc::new(AtomicU64::new(0));
		let sent = Arc::new(Mutex::new(Vec::<usize>::new()));
		let (held_by_node, sent_to_node) = (held.clone(), sent.clone());
		std::thread::spawn(move || {
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				let (held, sent) = (held_by_node.clone(), sent_to_node.clone());
				std::thread::spawn(move || {
					let (_, body) = read_frame(&mut s).unwrap();
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &json(&ok)).unwrap();
					while let Ok((kind, body)) = read_frame(&mut s) {
						if kind == kind::READS {
							let request: crate::proto::ReadsRequest = serde_json::from_slice(&body).unwrap();
							if let Some(last) = request.reads.last() { held.store(last.seq, Ordering::SeqCst); }
							sent.lock().unwrap().push(request.reads.len());
							let answer = ReadsAnswer { log: request.log, taken: held.load(Ordering::SeqCst), released: 0 };
							if write_frame(&mut s, kind::READS_OK, &json(&answer)).is_err() { break; }
						} else {
							assert_eq!(kind, kind::MKDIR);
							if write_frame(&mut s, kind::DONE, b"{}").is_err() { break; }
						}
					}
				});
			}
		});
		let link = Link::new(format!("unix:{}", path.display()), view("right"), 1).with_reads(reads.clone());
		link.mkdir("first").unwrap();
		link.drop_idle();
		reads.note("new", Some("v2"), None).unwrap();
		link.mkdir("same-service").unwrap();
		link.drop_idle();
		held.store(0, Ordering::SeqCst);
		link.mkdir("restarted-service").unwrap();
		assert_eq!(*sent.lock().unwrap(), [0, 200, 0, 1, 0, 201]);
		link.drop_idle();
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn only_the_mounts_first_io_hello_says_the_earlier_program_is_gone() {
		let dir = tempdir();
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let hellos: Arc<Mutex<Vec<(Role, bool)>>> = Arc::default();
		let seen = hellos.clone();
		std::thread::spawn(move || {
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				let seen = seen.clone();
				std::thread::spawn(move || {
					let (_, body) = read_frame(&mut s).unwrap();
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					seen.lock().unwrap().push((hello.role, hello.abandon));
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: true, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &json(&ok)).unwrap();
					while let Ok((k, _)) = read_frame(&mut s) {
						assert_eq!(k, kind::MKDIR);
						if write_frame(&mut s, kind::DONE, b"{}").is_err() { return; }
					}
				});
			}
		});
		let link = Link::new(format!("unix:{}", path.display()), view("right"), 2);
		let (_feed, _) = link.open_feed().unwrap();
		link.abandon_earlier().unwrap();
		link.mkdir("mine").unwrap();
		link.drop_idle();
		link.mkdir("also-mine").unwrap();
		assert_eq!(*hellos.lock().unwrap(), [(Role::Feed, false), (Role::Io, true), (Role::Io, false), (Role::Io, false)]);
		link.drop_idle();
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn lists_every_page_and_reads() {
		let dir = tempdir();
		let addr = fake_node(&dir, 100, Arc::new(AtomicUsize::new(0)));
		let link = Link::new(addr, view("right"), 4);
		let names: Vec<String> = link.list("").unwrap().into_iter().map(|e| e.name).collect();
		assert_eq!(names, ["a", "b", "c", "d", "e"]);
		assert_eq!(link.read("a", "v1", 1, 10).unwrap(), b"bc");
		match link.read("a", "v2", 0, 3) {
			Err(Fail::Remote(e)) => assert_eq!(e.errno(), libc::ESTALE),
			other => panic!("{other:?}"),
		}
		assert!(!link.closed());
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_broken_connection_is_replaced_once() {
		let dir = tempdir();
		let hellos = Arc::new(AtomicUsize::new(0));
		let addr = fake_node(&dir, 1, hellos.clone());
		let link = Link::new(addr, view("right"), 1);
		assert_eq!(link.read("a", "v1", 0, 3).unwrap(), b"abc");
		assert_eq!(link.read("a", "v1", 0, 3).unwrap(), b"abc");
		assert_eq!(hellos.load(Ordering::SeqCst), 2);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_refused_view_closes_the_link() {
		let dir = tempdir();
		let addr = fake_node(&dir, 100, Arc::new(AtomicUsize::new(0)));
		let link = Link::new(addr, view("wrong"), 2);
		let told = Arc::new(AtomicUsize::new(0));
		let counter = told.clone();
		link.when_closed(move || {
			counter.fetch_add(1, Ordering::SeqCst);
		});
		let err = link.list("").unwrap_err();
		assert!(err.view_closed(), "{err}");
		assert!(link.closed());
		assert_eq!(told.load(Ordering::SeqCst), 1, "the mount hears of it once");
		assert!(link.read("a", "v1", 0, 1).unwrap_err().view_closed());
		assert_eq!(told.load(Ordering::SeqCst), 1);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn the_feed_reports_a_refused_view() {
		let dir = tempdir();
		let addr = fake_node(&dir, 100, Arc::new(AtomicUsize::new(0)));
		let link = Link::new(addr, view("wrong"), 2);
		match link.open_feed() {
			Err(f) => assert!(f.view_closed(), "{f}"),
			Ok(_) => panic!("a refused view opened a feed"),
		}
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn the_pass_never_prints() {
		assert!(!format!("{:?}", view("secret-pass")).contains("secret-pass"));
	}

	type Stored = Arc<std::sync::Mutex<std::collections::HashMap<(u32, u32), Vec<u8>>>>;

	fn fake_writer_node(dir: &std::path::Path) -> (String, Stored) {
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let stored: Stored = Arc::default();
		let chunks = stored.clone();
		std::thread::spawn(move || {
			let partial: Arc<std::sync::Mutex<Vec<u8>>> = Arc::default();
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				let (chunks, partial) = (chunks.clone(), partial.clone());
				std::thread::spawn(move || {
					let (_, body) = read_frame(&mut s).unwrap();
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					assert_eq!(hello.protocol, PROTOCOL);
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &serde_json::to_vec(&ok).unwrap()).unwrap();
					let done = |s: &mut std::os::unix::net::UnixStream, body: &str| write_frame(s, kind::DONE, body.as_bytes()).unwrap();
					while let Ok((k, body)) = read_frame(&mut s) {
						match k {
							kind::OPEN => {
								let req: OpenRequest = serde_json::from_slice(&body).unwrap();
								assert_eq!(req.base.as_deref(), Some("v1"));
								let o = Opened { handle: 7, size: 0, version: "p0".into() };
								write_frame(&mut s, kind::OPENED, &serde_json::to_vec(&o).unwrap()).unwrap();
							}
							kind::CHUNK => {
								let len = u32::from_be_bytes(body[..4].try_into().unwrap()) as usize;
								let header: ChunkHeader = serde_json::from_slice(&body[4..4 + len]).unwrap();
								let data = &body[4 + len..];
								assert!(data.len() <= PART);
								let mut sofar = partial.lock().unwrap();
								if header.offset == 0 {
									sofar.clear();
								}
								assert_eq!(header.offset as usize, sofar.len(), "parts in order");
								sofar.extend_from_slice(data);
								if sofar.len() as u64 == header.bytes {
									assert_eq!(hex(&Sha256::digest(&sofar[..])), header.sha256);
									chunks.lock().unwrap().insert((header.handle, header.index), sofar.clone());
								}
								done(&mut s, "{}");
							}
							kind::GET_CHUNK => {
								let req: GetChunk = serde_json::from_slice(&body).unwrap();
								let chunks = chunks.lock().unwrap();
								let c = &chunks[&(req.handle, req.index)];
								let end = (req.offset as usize + req.length as usize).min(c.len());
								write_frame(&mut s, kind::DATA, &c[req.offset as usize..end]).unwrap();
							}
							kind::CLOSE => done(&mut s, r#"{"version":"p1"}"#),
							kind::EXECUTABLE => done(&mut s, r#"{"version":"p2"}"#),
							kind::MKDIR => {
								let e = ErrorReply { code: code::EXISTS.into(), message: "taken".into() };
								write_frame(&mut s, kind::ERROR, &serde_json::to_vec(&e).unwrap()).unwrap();
							}
							kind::RENAME | kind::UNLINK | kind::RMDIR => done(&mut s, "{}"),
							kind::PUBLISH => {
								let report = r#"{"commitId":"c","seq":3,"paths":[{"path":"a","outcome":"saved"}]}"#;
								write_frame(&mut s, kind::REPORT, report.as_bytes()).unwrap();
							}
							other => panic!("unexpected frame {other}"),
						}
					}
				});
			}
		});
		(format!("unix:{}", path.display()), stored)
	}

	fn dropping_node(
		dir: &std::path::Path,
		drop: impl Fn(u8, &[u8]) -> bool + Send + Sync + 'static,
	) -> (String, Arc<std::sync::Mutex<Vec<(u8, u64)>>>, Stored) {
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let got: Arc<std::sync::Mutex<Vec<(u8, u64)>>> = Arc::default();
		let stored: Stored = Arc::default();
		let (seen, chunks, drop) = (got.clone(), stored.clone(), Arc::new(drop));
		let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
		std::thread::spawn(move || {
			let partial: Arc<std::sync::Mutex<Vec<u8>>> = Arc::default();
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				let (seen, chunks, drop, dropped, partial) =
					(seen.clone(), chunks.clone(), drop.clone(), dropped.clone(), partial.clone());
				std::thread::spawn(move || {
					let (_, body) = read_frame(&mut s).unwrap();
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &serde_json::to_vec(&ok).unwrap()).unwrap();
					while let Ok((k, body)) = read_frame(&mut s) {
						let mut offset = 0;
						if k == kind::CHUNK {
							let len = u32::from_be_bytes(body[..4].try_into().unwrap()) as usize;
							let header: ChunkHeader = serde_json::from_slice(&body[4..4 + len]).unwrap();
							offset = header.offset;
							let mut sofar = partial.lock().unwrap();
							if header.offset == 0 {
								sofar.clear();
							}
							assert_eq!(header.offset as usize, sofar.len(), "parts in order");
							sofar.extend_from_slice(&body[4 + len..]);
							if sofar.len() as u64 == header.bytes {
								chunks.lock().unwrap().insert((header.handle, header.index), sofar.clone());
							}
						}
						seen.lock().unwrap().push((k, offset));
						if !dropped.load(Ordering::SeqCst) && drop(k, &body) {
							dropped.store(true, Ordering::SeqCst);
							return;
						}
						write_frame(&mut s, kind::DONE, b"{}").unwrap();
					}
				});
			}
		});
		(format!("unix:{}", path.display()), got, stored)
	}

	struct ClosingNode {
		addr: String,
		streams: Arc<std::sync::Mutex<Vec<std::os::unix::net::UnixStream>>>,
		made: Arc<std::sync::Mutex<Vec<String>>>,
	}

	impl ClosingNode {
		fn start(dir: &std::path::Path) -> ClosingNode {
			let path = dir.join("node.sock");
			let listener = UnixListener::bind(&path).unwrap();
			let streams: Arc<std::sync::Mutex<Vec<std::os::unix::net::UnixStream>>> = Arc::default();
			let made: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
			let (all, got) = (streams.clone(), made.clone());
			std::thread::spawn(move || {
				for conn in listener.incoming() {
					let mut s = conn.unwrap();
					all.lock().unwrap().push(s.try_clone().unwrap());
					let got = got.clone();
					std::thread::spawn(move || {
						let Ok((_, body)) = read_frame(&mut s) else { return };
						let hello: Hello = serde_json::from_slice(&body).unwrap();
						let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
						write_frame(&mut s, kind::HELLO_OK, &serde_json::to_vec(&ok).unwrap()).unwrap();
						while let Ok((k, body)) = read_frame(&mut s) {
							assert_eq!(k, kind::MKDIR);
							got.lock().unwrap().push(serde_json::from_slice::<PathRequest>(&body).unwrap().path);
							std::thread::sleep(Duration::from_millis(100));
							if write_frame(&mut s, kind::DONE, b"{}").is_err() {
								return;
							}
						}
					});
				}
			});
			ClosingNode { addr: format!("unix:{}", path.display()), streams, made }
		}

		fn close_all(&self) {
			for s in self.streams.lock().unwrap().drain(..) {
				let _ = s.shutdown(std::net::Shutdown::Both);
			}
		}
	}

	#[test]
	fn a_change_after_the_node_ended_every_pooled_connection_goes_out_once() {
		let dir = tempdir();
		let node = ClosingNode::start(&dir);
		let link = Arc::new(Link::new(node.addr.clone(), view("right"), 4));
		let threads: Vec<_> = ["a", "b", "c"]
			.into_iter()
			.map(|p| {
				let link = link.clone();
				std::thread::spawn(move || link.mkdir(p).unwrap())
			})
			.collect();
		for t in threads {
			t.join().unwrap();
		}
		assert_eq!(link.free.lock().unwrap().len(), 3);
		node.close_all();
		std::thread::sleep(Duration::from_millis(50));
		link.mkdir("d").unwrap();
		assert_eq!(node.made.lock().unwrap().iter().filter(|p| *p == "d").count(), 1);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_change_whose_answer_is_lost_is_never_sent_twice() {
		let dir = tempdir();
		let (addr, got, _) = dropping_node(&dir, |k, _| k == kind::MKDIR);
		let link = Link::new(addr, view("right"), 2);
		let err = link.mkdir("made").unwrap_err();
		assert!(matches!(err, Fail::Link(_)), "{err}");
		assert_eq!(err.errno(), libc::EIO);
		assert_eq!(got.lock().unwrap().iter().filter(|(k, _)| *k == kind::MKDIR).count(), 1);
		link.mkdir("next").unwrap();
		std::fs::remove_dir_all(dir).unwrap();
	}

	fn slow_node(dir: &std::path::Path, delay: Duration) -> String {
		let path = dir.join("node.sock");
		let listener = UnixListener::bind(&path).unwrap();
		std::thread::spawn(move || {
			for conn in listener.incoming() {
				let mut s = conn.unwrap();
				std::thread::spawn(move || {
					let (_, body) = read_frame(&mut s).unwrap();
					let hello: Hello = serde_json::from_slice(&body).unwrap();
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: false, code_host: false };
					write_frame(&mut s, kind::HELLO_OK, &serde_json::to_vec(&ok).unwrap()).unwrap();
					while let Ok((k, _)) = read_frame(&mut s) {
						std::thread::sleep(delay);
						let (k, body) = if k == kind::LIST {
							(kind::LISTING, serde_json::to_vec(&Listing { entries: Vec::new(), next: None }).unwrap())
						} else {
							(kind::DONE, b"{}".to_vec())
						};
						if write_frame(&mut s, k, &body).is_err() {
							return;
						}
					}
				});
			}
		});
		format!("unix:{}", path.display())
	}

	#[test]
	fn a_change_waits_for_its_answer_as_long_as_the_node_takes() {
		let dir = tempdir();
		let mut link = Link::new(slow_node(&dir, Duration::from_millis(600)), view("right"), 2);
		link.timeout = Duration::from_millis(200);
		assert!(matches!(link.list(""), Err(Fail::Link(_))));
		link.mkdir("slow").unwrap();
		assert_eq!(link.free.lock().unwrap().len(), 1);
		assert!(matches!(link.list(""), Err(Fail::Link(_))));
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_publish_whose_answer_is_lost_is_never_sent_twice() {
		let dir = tempdir();
		let (addr, got, _) = dropping_node(&dir, |k, _| k == kind::PUBLISH);
		let link = Link::new(addr, view("right"), 2);
		let err = link.publish().unwrap_err();
		assert!(matches!(err.failure, Fail::Link(_)) && err.to_string().contains("unknown"), "{err}");
		assert!(err.report.is_none());
		assert_eq!(got.lock().unwrap().iter().filter(|(k, _)| *k == kind::PUBLISH).count(), 1);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_chunk_whose_sending_broke_off_is_sent_again_whole() {
		let dir = tempdir();
		let (addr, got, stored) = dropping_node(&dir, |k, body| {
			k == kind::CHUNK && {
				let len = u32::from_be_bytes(body[..4].try_into().unwrap()) as usize;
				serde_json::from_slice::<ChunkHeader>(&body[4..4 + len]).unwrap().offset == PART as u64
			}
		});
		let link = Link::new(addr, view("right"), 2);
		let data: Vec<u8> = (0..2 * PART + 7).map(|i| (i % 253) as u8).collect();
		link.put_chunk(3, 0, &data).unwrap();
		let offsets: Vec<u64> = got.lock().unwrap().iter().map(|(_, o)| *o).collect();
		assert_eq!(offsets, [0, PART as u64, 0, PART as u64, 2 * PART as u64]);
		assert_eq!(stored.lock().unwrap()[&(3, 0)], data);
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn writes_go_out_and_chunks_come_back() {
		let dir = tempdir();
		let (addr, stored) = fake_writer_node(&dir);
		let link = Link::new(addr, view("right"), 3);
		let open =
			OpenRequest { path: "a".into(), base: Some("v1".into()), create: true, exclusive: false, truncate: true, draft: false };
		assert_eq!(link.open_write(&open).unwrap(), Opened { handle: 7, size: 0, version: "p0".into() });
		let data: Vec<u8> = (0..2 * PART + 10).map(|i| (i % 251) as u8).collect();
		link.put_chunk(7, 0, &data).unwrap();
		assert_eq!(stored.lock().unwrap()[&(7, 0)], data);
		assert_eq!(link.get_chunk(7, 0, PART as u64 - 2, 5).unwrap(), &data[PART - 2..PART + 3]);
		assert_eq!(link.close_write(7, data.len() as u64).unwrap(), "p1");
		assert_eq!(link.set_executable("a", None, true).unwrap(), "p2");
		assert_eq!(link.mkdir("taken").unwrap_err().errno(), libc::EEXIST);
		let rename = RenameRequest { from: "a".into(), from_base: None, to: "b".into(), to_base: None, no_replace: false };
		link.rename(&rename).unwrap();
		link.unlink("b", Some("p1".into())).unwrap();
		let report = link.publish().unwrap();
		assert_eq!((report.commit_id.as_deref(), report.seq), (Some("c"), Some(3)));
		assert_eq!(report.paths[0].outcome, "saved");
		assert!(!link.closed(), "an error about one request leaves the view open");
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn old_read_replies_and_refusals_cannot_enter_or_close_a_successor_epoch() {
		use std::os::unix::fs::PermissionsExt;
		use std::sync::mpsc;
		for refused in [false, true] {
			let dir = tempdir();
			std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
			let state = dir.join("state");
			let log = Arc::new(ReadLog::open(&state, true).unwrap());
			let primary = dir.join("primary.json");
			let first = View { environment_id: "company".into(), view_id: "first".into(), pass: "private-first".into() };
			let second = View { environment_id: "company".into(), view_id: "second".into(), pass: "private-second".into() };
			std::fs::write(&primary, json(&first)).unwrap();
			std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o600)).unwrap();
			let store = Arc::new(ViewFile::open(primary.clone(), &state, &first, log.created()).unwrap());
			let socket = dir.join("switch.sock");
			let listener = UnixListener::bind(&socket).unwrap();
			let (entered, started) = mpsc::channel();
			let gate = Arc::new((Mutex::new(false), Condvar::new()));
			let server_gate = gate.clone();
			std::thread::spawn(move || {
				for connection in listener.incoming() {
					let mut stream = connection.unwrap();
					let gate = server_gate.clone();
					let entered = entered.clone();
					std::thread::spawn(move || {
						let (_, bytes) = read_frame(&mut stream).unwrap();
						let hello: Hello = serde_json::from_slice(&bytes).unwrap();
						let old = hello.view_id == "first";
						let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: true, code_host: false };
						write_frame(&mut stream, kind::HELLO_OK, &json(&ok)).unwrap();
						while let Ok((request, _)) = read_frame(&mut stream) {
							assert_eq!(request, kind::READ);
							if old {
								entered.send(()).unwrap();
								let mut open = gate.0.lock().unwrap();
								while !*open { open = gate.1.wait(open).unwrap(); }
							}
							let answer = if old && refused {
								write_frame(&mut stream, kind::ERROR, &json(&ErrorReply { code: code::VIEW_CLOSED.into(), message: "old view closed".into() }))
							} else { write_frame(&mut stream, kind::DATA, if old { b"stale" } else { b"fresh" }) };
							if answer.is_err() { break; }
						}
					});
				}
			});
			let link = Arc::new(Link::new(format!("unix:{}", socket.display()), first, 2).with_reads(log).with_view_file(store, true, false));
			let reading = { let link = link.clone(); std::thread::spawn(move || link.read("file", "version", 0, 5)) };
			started.recv_timeout(Duration::from_secs(3)).unwrap();
			let replacement = dir.join("next.json");
			std::fs::write(&replacement, json(&second)).unwrap();
			std::fs::set_permissions(&replacement, std::fs::Permissions::from_mode(0o600)).unwrap();
			std::fs::rename(replacement, primary).unwrap();
			assert!(link.refresh().unwrap());
			*gate.0.lock().unwrap() = true;
			gate.1.notify_all();
			assert_eq!(reading.join().unwrap().unwrap(), b"fresh");
			assert!(!link.closed());
			assert_eq!(link.read("file", "version", 0, 5).unwrap(), b"fresh");
			link.drop_idle();
			std::fs::remove_dir_all(dir).unwrap();
		}
	}

	#[test]
	fn expire_wakes_caller_waiting_for_pool_slot() {
		let view = View { environment_id: "company".into(), view_id: "v1".into(), pass: "p".into() };
		let link = Arc::new(Link::new("unix:/nonexistent".into(), view, 1));
		*link.open.lock().unwrap() = 1;
		let (tx, rx) = std::sync::mpsc::channel();
		let waiter = {
			let link = link.clone();
			std::thread::spawn(move || {
				let _ = tx.send(link.take().err().map(|e| format!("{e}")));
			})
		};
		std::thread::sleep(Duration::from_millis(40));
		link.view.lock().unwrap().closed_at = Some(Instant::now() - Duration::from_secs(61));
		link.expire();
		let msg = rx.recv_timeout(Duration::from_secs(2)).expect("expire wakes blocked take()");
		assert!(msg.is_some());
		waiter.join().unwrap();
	}

	#[test]
	fn hot_take_skips_view_file_stat_until_interval_or_view_closed() {
		use std::os::unix::fs::PermissionsExt;
		let dir = tempdir();
		std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
		let state = dir.join("state");
		let log = Arc::new(ReadLog::open(&state, true).unwrap());
		let primary = dir.join("primary.json");
		let first = View { environment_id: "company".into(), view_id: "first".into(), pass: "private-first".into() };
		let second = View { environment_id: "company".into(), view_id: "second".into(), pass: "private-second".into() };
		std::fs::write(&primary, json(&first)).unwrap();
		std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o600)).unwrap();
		let store = Arc::new(ViewFile::open(primary.clone(), &state, &first, log.created()).unwrap());
		let socket = dir.join("switch-fast.sock");
		let listener = UnixListener::bind(&socket).unwrap();
		let close_first = Arc::new(AtomicBool::new(false));
		let server_close = Arc::clone(&close_first);
		std::thread::spawn(move || {
			for connection in listener.incoming() {
				let mut stream = connection.unwrap();
				let close_first = Arc::clone(&server_close);
				std::thread::spawn(move || {
					let (_, bytes) = read_frame(&mut stream).unwrap();
					let hello: Hello = serde_json::from_slice(&bytes).unwrap();
					let old = hello.view_id == "first";
					let ok = HelloOk { protocol: PROTOCOL, view_id: hello.view_id, as_of_seq: 1, read_only: false, switchable: true, code_host: false };
					write_frame(&mut stream, kind::HELLO_OK, &json(&ok)).unwrap();
					while let Ok((request, _)) = read_frame(&mut stream) {
						assert_eq!(request, kind::READ);
						let res = if old && close_first.load(Ordering::Acquire) {
							write_frame(&mut stream, kind::ERROR, &json(&ErrorReply { code: code::VIEW_CLOSED.into(), message: "closed".into() }))
						} else {
							write_frame(&mut stream, kind::DATA, if old { b"old" } else { b"new" })
						};
						if res.is_err() { break; }
					}
				});
			}
		});
		let link = Link::new(format!("unix:{}", socket.display()), first, 2).with_reads(log).with_view_file(store, true, false);
		assert_eq!(link.read("f", "v1", 0, 3).unwrap(), b"old");
		let stamp_before = link.last_refresh_ns.load(Ordering::Acquire);
		assert!(stamp_before > 0);
		assert_eq!(link.read("f", "v1", 0, 3).unwrap(), b"old");
		assert_eq!(link.last_refresh_ns.load(Ordering::Acquire), stamp_before);
		let replacement = dir.join("next.json");
		std::fs::write(&replacement, json(&second)).unwrap();
		std::fs::set_permissions(&replacement, std::fs::Permissions::from_mode(0o600)).unwrap();
		std::fs::rename(replacement, primary).unwrap();
		close_first.store(true, Ordering::Release);
		assert_eq!(link.read("f", "v1", 0, 3).unwrap(), b"new");
		assert_eq!(link.epoch(), 1);
		link.drop_idle();
		std::fs::remove_dir_all(dir).unwrap();
	}
}
