use super::kernel::Held;
use super::*;
use crate::cache;
use crate::git::{self, Place};
use crate::ignore::{self, Patterns};
use crate::index;
use crate::local::{self, is_local, Area, Renaming, Up};
use crate::peers::{Change, Parent};
use crate::proto::{split, Entry, CHUNK, MAX_CHUNKS};
use crate::records::Kind;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, PermissionsExt};

const SEAL_WAIT: Duration = Duration::from_secs(1);

const UNLINK_WAIT: Duration = Duration::from_secs(5);

pub(super) fn fresh(path: &str) -> bool {
	matches!(git::place(path), Place::Git { rest, .. } if git::shared(rest))
}

pub(super) fn alternates(path: &str) -> bool {
	let path = path.strip_suffix(".lock").unwrap_or(path);
	matches!(git::place(path), Place::Git { rest, .. } if git::alternates(rest))
}

pub(super) fn locked(tree: &mut Tree, path: &str) {
	if let Place::Git { area, rest } = git::place(path) {
		if let Some(target) = git::locked(rest) {
			let paths = git::refreshed(area, target);
			drop(tree.invalidate(paths.iter().map(String::as_str)));
			if target == "packed-refs" {
				tree.drop_listings(&git::refs(area));
			}
		}
	}
}

fn when(t: Option<TimeOrNow>) -> Option<SystemTime> {
	t.map(|t| match t {
		TimeOrNow::SpecificTime(t) => t,
		TimeOrNow::Now => SystemTime::now(),
	})
}

impl Shared {
	pub(super) fn fresh(&self, ino: u64) -> bool {
		self.writable && self.tree.read().unwrap().path(ino).is_some_and(fresh)
	}

	fn here(&self, local: &Local, parent: u64, name: &str) -> Result<Option<(Up, Area)>, i32> {
		if is_local(parent) {
			let (_, _, area) = local.name(parent).ok_or(libc::ENOENT)?;
			return Ok(Some((Up::Local(parent), area)));
		}
		let Some(dir) = self.code_dir(parent) else { return Ok(None) };
		let path = join(&dir, name);
		if self.code_host || !local::git_file(&path) {
			return Ok(None);
		}
		if let Some(seed) = local::seed_of(&path) {
			self.seed(local, &seed)?;
		}
		Ok(Some((Up::Mount(dir), Area::Git)))
	}

	fn code_dir(&self, dir: u64) -> Option<String> {
		let tree = self.tree.read().unwrap();
		tree.path(dir).filter(|p| p.starts_with("code/")).map(str::to_string)
	}

	fn cache_dir(&self, dir: u64) -> Option<String> {
		if self.code_host {
			return None;
		}
		let tree = self.tree.read().unwrap();
		tree.path(dir).filter(|p| !matches!(git::place(p), Place::Git { .. })).map(str::to_string)
	}

	pub(super) fn may_answer_top(&self, dir: u64, name: &str) {
		if self.local.is_none() || self.code_host || !self.kernel.on() {
			return;
		}
		let tree = self.tree.read().unwrap();
		if tree.path(dir).is_some_and(|p| !matches!(git::place(p), Place::Git { .. })) {
			self.answer(dir, name, tree.changes());
		}
	}

	fn found(&self, local: &Local, parent: u64, name: &str) -> Result<Option<(Up, Area)>, i32> {
		if let Some(found) = self.here(local, parent, name)? {
			return Ok(Some(found));
		}
		let Some(dir) = self.cache_dir(parent) else { return Ok(None) };
		if !local.is_top(&dir, name) || self.child(parent, name).is_ok() {
			return Ok(None);
		}
		Ok(Some((Up::Mount(dir), Area::Cache)))
	}

	fn target(
		&self,
		local: &Local,
		parent: u64,
		name: &str,
		area: Area,
		folder: bool,
	) -> Result<Option<(Up, Area, Option<Kind>)>, i32> {
		if let Some((up, area)) = self.here(local, parent, name)? {
			return Ok(Some((up, area, None)));
		}
		if area != Area::Cache {
			return Ok(None);
		}
		let Some(dir) = self.cache_dir(parent) else { return Ok(None) };
		if self.child(parent, name).is_ok() {
			return Ok(None);
		}
		if local.is_top(&dir, name) {
			return Ok(Some((Up::Mount(dir), Area::Cache, None)));
		}
		let kind = self.cache(local, parent, &dir, name, folder);
		Ok(kind.map(|kind| (Up::Mount(dir), Area::Cache, Some(kind))))
	}

	fn cache(&self, local: &Local, parent: u64, dir: &str, name: &str, folder: bool) -> Option<Kind> {
		match git::place(dir) {
			Place::Git { .. } => None,
			Place::Worktree { area, worker, rest } => {
				let (worktree, index) = git::worktree(area, worker);
				let path = join(rest, name);
				if path.split('/').any(|n| n == ".git") {
					return None;
				}
				let named = folder && cache::on_worktree_list(name);
				if !named && !self.ignored(local, area, &worktree, parent, &path, folder) {
					return None;
				}
				if !local.cache.lock().unwrap().read(&worktree) {
					self.read_index(local, &worktree, &index);
				}
				let list = local.cache.lock().unwrap();
				if list.tracks(&worktree, &path, folder) {
					return None;
				}
				if !named {
					return Some(Kind::Kept);
				}
				if list.listed(&worktree, name) {
					return Some(Kind::Name);
				}
				drop(list);
				self.ignored(local, area, &worktree, parent, &path, folder).then_some(Kind::Kept)
			}
			Place::Other if dir == "code" || dir.starts_with("code/") => None,
			Place::Other => (folder && cache::outside(name, || self.project(parent))).then_some(Kind::Name),
		}
	}

	fn ignored(&self, local: &Local, area: &str, worktree: &str, parent: u64, path: &str, folder: bool) -> bool {
		let mut dirs = HashMap::new();
		{
			let tree = self.tree.read().unwrap();
			let (mut ino, mut rel) = (parent, split(path).0);
			loop {
				if tree.path(ino) != Some(below(worktree, rel).as_str()) {
					return false;
				}
				dirs.insert(rel.to_string(), ino);
				if rel.is_empty() {
					break;
				}
				let Some(up) = tree.parent(ino) else { return false };
				(ino, rel) = (up, split(rel).0);
			}
		}
		let exclude = self.exclude(local, area);
		let gitignore = |dir: &str| self.gitignore(local, *dirs.get(dir)?, &below(worktree, dir));
		ignore::ignored(path, folder, gitignore, exclude.as_deref())
	}

	fn gitignore(&self, local: &Local, dir: u64, path: &str) -> Option<Arc<Patterns>> {
		let file = join(path, ".gitignore");
		let (version, size, disk) = match self.child(dir, ".gitignore") {
			Ok(child) if child.attr.kind == EntryKind::File => (child.attr.version.clone(), child.attr.size, None),
			Err(libc::ENOENT) => {
				if !local.may_have_cache_room(path) {
					return None;
				}
				let cache_gen = local.cache_gen.load(Ordering::Acquire);
				let absent_ver = if !local.shared() {
					format!("absent:{cache_gen}")
				} else {
					let room = local.room(path, Area::Cache);
					match fs::symlink_metadata(&room) {
						Ok(m) => format!(
							"absent-dir:{cache_gen}:{}:{}.{}:{}.{}",
							m.ino(),
							m.mtime(),
							m.mtime_nsec(),
							m.ctime(),
							m.ctime_nsec()
						),
						Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
						Err(_) => String::new(),
					}
				};
				if !absent_ver.is_empty() {
					if let Some(None) = local.ignores.lock().unwrap().get_version(&file, &absent_ver) {
						return None;
					}
				}
				let disk = match local.open_in(Area::Cache, &file) {
					Ok(disk) => disk,
					Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR)) => {
						if !absent_ver.is_empty() {
							local.ignores.lock().unwrap().insert(file, (absent_ver, None));
						}
						return None;
					}
					Err(_) => return None,
				};
				let Some(meta) = disk.metadata().ok().filter(|m| m.is_file()) else {
					if !absent_ver.is_empty() {
						local.ignores.lock().unwrap().insert(file, (absent_ver, None));
					}
					return None;
				};
				let (ino, len) = (meta.ino(), meta.len());
				let version = format!("disk:{ino}:{len}:{}.{}:{}.{}", meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec());
				(version, len, Some(disk))
			}
			_ => return None,
		};
		if let Some(patterns) = local.ignores.lock().unwrap().get_version(&file, &version) {
			return patterns;
		}
		let patterns = if size >= ignore::MAX_FILE as u64 {
			Patterns::default()
		} else {
			let text = match disk {
				Some(disk) => {
					let mut text = Vec::new();
					disk.take(ignore::MAX_FILE as u64).read_to_end(&mut text).map(|_| text).map_err(local::errno)
				}
				None => self.read_all(&file, &version, size),
			};
			match text {
				Ok(text) => Patterns::parse(&text),
				Err(e) => {
					eprintln!("qorpera-folder: {file} could not be read (errno {e}); it leaves nothing out");
					return None;
				}
			}
		};
		let patterns = Arc::new(patterns);
		local.ignores.lock().unwrap().insert(file, (version, Some(patterns.clone())));
		Some(patterns)
	}

	fn exclude(&self, local: &Local, area: &str) -> Option<Arc<Patterns>> {
		let seed = format!("{area}/repo.git");
		self.seed(local, &seed).ok()?;
		// WHY: load git_gen before open_in so an in-place same-length rewrite within one coarse fs timestamp tick misses cache.
		let git_gen = local.git_gen.load(Ordering::Acquire);
		let key = format!("\0exclude:{seed}");
		let absent_ver = format!("absent:{git_gen}");
		if let Some(None) = local.ignores.lock().unwrap().get_version(&key, &absent_ver) {
			return None;
		}
		let rel = format!("{seed}/info/exclude");
		let disk = match local.open_in(Area::Git, &rel) {
			Ok(disk) => disk,
			Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR)) => {
				local.ignores.lock().unwrap().insert(key, (absent_ver, None));
				return None;
			}
			Err(_) => return None,
		};
		let Some(meta) = disk.metadata().ok().filter(|m| m.is_file()) else {
			local.ignores.lock().unwrap().insert(key, (absent_ver, None));
			return None;
		};
		if meta.len() >= ignore::MAX_FILE as u64 {
			return None;
		}
		let version = format!(
			"disk:{git_gen}:{}:{}:{}:{}.{}:{}.{}",
			meta.dev(),
			meta.ino(),
			meta.len(),
			meta.mtime(),
			meta.mtime_nsec(),
			meta.ctime(),
			meta.ctime_nsec()
		);
		if let Some(patterns) = local.ignores.lock().unwrap().get_version(&key, &version) {
			return patterns;
		}
		let mut text = Vec::new();
		disk.take(ignore::MAX_FILE as u64 + 1).read_to_end(&mut text).ok()?;
		if text.len() >= ignore::MAX_FILE {
			return None;
		}
		let patterns = Arc::new(Patterns::parse(&text));
		local.ignores.lock().unwrap().insert(key, (version, Some(patterns.clone())));
		Some(patterns)
	}

	fn project(&self, dir: u64) -> bool {
		self.children(dir, None).is_ok_and(|(children, _)| {
			cache::PROJECT_FILES
				.iter()
				.any(|name| find_child(&children, name).is_some_and(|c| c.attr.kind != EntryKind::Folder))
		})
	}

	fn seed(&self, local: &Local, seed: &str) -> Result<(), i32> {
		if local.seeded(seed) {
			return Ok(());
		}
		let _held = local.seeding.lock().unwrap();
		if local.seeded(seed) {
			return Ok(());
		}
		let entries = match self.link.list(seed) {
			Ok(entries) => entries,
			Err(f) if f.errno() == libc::ENOENT => Vec::new(),
			Err(f) => return Err(f.errno()),
		};
		for entry in entries.iter().filter(|e| local::seeded_names(seed).contains(&e.name.as_str())) {
			self.copy_in(local, &join(seed, &entry.name), entry)?;
		}
		local.git_gen.fetch_add(1, Ordering::Release);
		local.mark_seeded(seed);
		Ok(())
	}

	fn copy_in(&self, local: &Local, path: &str, entry: &Entry) -> Result<(), i32> {
		match entry.kind {
			EntryKind::File => {
				let bytes = self.read_all(path, &entry.version, entry.size)?;
				local.put(path, Some(&bytes), entry.executable).map_err(local::errno)
			}
			EntryKind::Folder => {
				local.put(path, None, false).map_err(local::errno)?;
				for child in self.link.list(path).map_err(|f| f.errno())? {
					self.copy_in(local, &join(path, &child.name), &child)?;
				}
				Ok(())
			}
			EntryKind::Symlink => {
				let target = self.read_all(path, &entry.version, entry.size)?;
				local.put_link(path, &target).map_err(local::errno)
			}
		}
	}

	fn read_all(&self, path: &str, version: &str, size: u64) -> Result<Vec<u8>, i32> {
		let mut out = Vec::with_capacity(size as usize);
		while (out.len() as u64) < size {
			let length = (size - out.len() as u64).min(MAX_READ as u64) as u32;
			let chunk = self.link.read(path, version, out.len() as u64, length).map_err(|f| f.errno())?;
			if chunk.is_empty() {
				break;
			}
			out.extend_from_slice(&chunk);
		}
		Ok(out)
	}

	fn read_index(&self, local: &Local, worktree: &str, index: &str) {
		for _ in 0..3 {
			let as_of = local.cache.lock().unwrap().reads(worktree);
			let Some(paths) = self.index_paths(index) else { return };
			if self.indexed(local, worktree, &paths, Some(as_of)) || local.cache.lock().unwrap().read(worktree) {
				return;
			}
		}
	}

	fn index_paths(&self, index: &str) -> Option<Vec<String>> {
		let (dir, name) = split(index);
		let entry = match self.link.list(dir) {
			Ok(entries) => entries.into_iter().find(|e| e.name == name && e.kind == EntryKind::File),
			Err(f) if f.errno() == libc::ENOENT => None,
			Err(f) => {
				eprintln!("qorpera-folder: {index} could not be listed (errno {})", f.errno());
				return None;
			}
		};
		let Some(e) = entry else { return Some(Vec::new()) };
		match self.read_all(index, &e.version, e.size) {
			Ok(data) => parsed_index(index, &data),
			Err(e) => {
				eprintln!("qorpera-folder: {index} could not be read (errno {e})");
				None
			}
		}
	}

	fn indexed_data(&self, local: &Local, worktree: &str, index: &str, data: &[u8]) {
		if let Some(paths) = parsed_index(index, data) {
			self.indexed(local, worktree, &paths, None);
		}
	}

	fn indexed(&self, local: &Local, worktree: &str, paths: &[String], as_of: Option<u64>) -> bool {
		let taken = {
			let mut list = local.cache.lock().unwrap();
			match as_of {
				Some(as_of) => list.indexed_as_of(worktree, paths, as_of).is_some(),
				None => {
					list.indexed(worktree, paths);
					true
				}
			}
		};
		if !taken {
			return false;
		}
		if self.tracks_a_cache(local, worktree) {
			local.cache.lock().unwrap().track(worktree);
		}
		local.hold_moves();
		self.move_caches(local, Some(worktree));
		true
	}

	fn tracks_a_cache(&self, local: &Local, worktree: &str) -> bool {
		let list = local.cache.lock().unwrap();
		let mut todo = vec![String::new()];
		while let Some(rel) = todo.pop() {
			let dir = below(worktree, &rel);
			let mut tops = local.tops_in(&dir).into_iter();
			if tops.any(|(n, meta)| list.tracks(worktree, &join(&rel, &n), meta.is_dir())) {
				return true;
			}
			todo.extend(local.mirrors(&dir).iter().map(|m| join(&rel, m)).filter(|r| list.tracks(worktree, r, true)));
		}
		false
	}

	fn made(&self, local: &Local, parent: u64, name: &str, folder: bool) {
		let Some(dir) = self.cache_dir(parent) else { return };
		let Place::Worktree { area, worker, rest } = git::place(&dir) else { return };
		let worktree = git::worktree(area, worker).0;
		let mut list = local.cache.lock().unwrap();
		if !list.read(&worktree) || list.tracks(&worktree, &join(rest, name), folder) {
			list.track(&worktree);
			drop(list);
			local.hold_moves();
		}
	}

	pub(super) fn move_caches(&self, local: &Local, worktree: Option<&str>) {
		let unread: Vec<String> = {
			let list = local.cache.lock().unwrap();
			let moves = list.moves(worktree).into_iter();
			moves.filter(|(w, n)| n == cache::TRACKED && !list.read(w)).map(|(w, _)| w).collect()
		};
		for worktree in unread {
			if let Place::Worktree { area, worker, .. } = git::place(&worktree) {
				self.read_index(local, &worktree, &git::worktree(area, worker).1);
			}
		}
		let mut held = local.moving.lock().unwrap();
		let moves = local.cache.lock().unwrap().moves(worktree);
		local.hold_moves();
		for (worktree, name) in moves {
			let started = {
				let list = local.cache.lock().unwrap();
				if name == cache::TRACKED && !list.read(&worktree) {
					continue;
				}
				list.generation(&worktree)
			};
			let mut moved = false;
			let done = self.move_in(local, &mut held, &worktree, &name, &mut moved);
			if moved {
				local.cache_gen.fetch_add(1, Ordering::Release);
				let (parent, last) = split(&worktree);
				self.kernel.moved(vec![Change::name(Parent::Dir(parent.to_string()), last)]);
			}
			match done {
				Ok(()) => local.cache.lock().unwrap().moved(&worktree, &name, started),
				Err(e) => eprintln!("qorpera-folder: the {name} caches in {worktree} could not move into the folder yet (errno {e})"),
			}
		}
		let moves = local.cache.lock().unwrap().moves(None);
		local.hold_moves();
		let left: Vec<String> =
			held.keys().filter(|path| !moves.iter().any(|(w, _)| in_worktree(path, w))).cloned().collect();
		for path in left {
			let writer = held.remove(&path).expect("held");
			let Err(f) = self.link.discard_write(writer.handle) else { continue };
			if again(&f, self.link.reads_lost()) {
				eprintln!("qorpera-folder: the kept write of {path} could not be given up yet (errno {})", f.errno());
				held.insert(path, writer);
			}
		}
	}

	fn move_in(
		&self,
		local: &Local,
		held: &mut HashMap<String, Writer>,
		worktree: &str,
		name: &str,
		moved: &mut bool,
	) -> Result<(), i32> {
		let tracked = name == cache::TRACKED;
		let tracks = |path: &str, folder: bool| local.cache.lock().unwrap().tracks(worktree, within(path, worktree), folder);
		let start = *local.folders.lock().unwrap();
		let mut todo = vec![(worktree.to_string(), false)];
		while let Some((dir, whole)) = todo.pop() {
			let renames = local.folders.lock().unwrap();
			if *renames != start {
				return Err(libc::EAGAIN);
			}
			let whole = whole || local.whole(&dir);
			let tops = local.tops_in(&dir);
			if tops.is_empty() && local.mirrors(&dir).is_empty() {
				local.mark_whole(&dir, false).map_err(local::errno)?;
				continue;
			}
			let folders: Vec<String> = match self.link.list(&dir) {
				Ok(entries) => entries.into_iter().filter(|e| e.kind == EntryKind::Folder).map(|e| e.name).collect(),
				Err(f) => return Err(f.errno()),
			};
			let mut made = Vec::new();
			for (child, meta) in tops {
				let path = join(&dir, &child);
				let disk = local.disk(Area::Cache, &path);
				let picked = if tracked { tracks(&path, meta.is_dir()) } else { child == name && meta.is_dir() };
				if !whole && !picked {
					continue;
				}
				*moved = true;
				if meta.is_dir() {
					let fresh = match self.link.mkdir(&path) {
						Ok(()) => true,
						Err(f) if f.errno() == libc::EEXIST => false,
						Err(f) => return Err(f.errno()),
					};
					if fresh {
						local.drop_mirror(&path);
					}
					let all = whole || !tracked || local.cache.lock().unwrap().covers(worktree, within(&path, worktree));
					if local.convert(&dir, &child, all).map_err(local::errno)? {
						made.push(child);
					} else {
						self.move_folder(local, held, &path, &disk)?;
					}
				} else if meta.is_file() {
					self.write_in(local, held, &path, &disk)?;
				} else if meta.file_type().is_symlink() {
					if let Some((ino, _link)) = self.link_in(local, &path, &disk)? {
						local.moved_file_out(&disk, ino)?;
					}
				} else {
					eprintln!("qorpera-folder: {path} is not a file, a folder or a link, and stays out of the folder");
				}
			}
			for child in local.mirrors(&dir) {
				let path = join(&dir, &child);
				if (folders.contains(&child) || made.contains(&child)) && (whole || !tracked || tracks(&path, true)) {
					let whole = whole || child == name;
					if whole {
						local.mark_whole(&path, true).map_err(local::errno)?;
					}
					todo.push((path, whole));
				}
			}
			local.mark_whole(&dir, false).map_err(local::errno)?;
			self.tree.write().unwrap().invalidate([dir.as_str()]);
			drop(renames);
		}
		Ok(())
	}

	fn move_folder(&self, local: &Local, held: &mut HashMap<String, Writer>, path: &str, disk: &Path) -> Result<(), i32> {
		let made = |p: &str| match self.link.mkdir(p) {
			Err(f) if f.errno() != libc::EEXIST => Err(f.errno()),
			_ => Ok(()),
		};
		made(path)?;
		let walked = local.walk(disk).map_err(local::errno)?;
		for (rel, meta) in &walked {
			let to = join(path, rel);
			if meta.is_dir() {
				made(&to)?;
			} else if meta.is_file() {
				self.write_in(local, held, &to, &disk.join(rel))?;
			} else if meta.file_type().is_symlink() {
				if let Some((ino, _link)) = self.link_in(local, &to, &disk.join(rel))? {
					local.moved_file_out(&disk.join(rel), ino)?;
				}
			} else {
				eprintln!("qorpera-folder: {to} is not a file, a folder or a link, and stays out of the folder");
			}
		}
		for (rel, _) in walked.iter().rev().filter(|(_, m)| m.is_dir()) {
			let _ = local.moved_out(&disk.join(rel));
		}
		let _ = local.moved_out(disk);
		Ok(())
	}

	fn link_in(&self, local: &Local, path: &str, disk: &Path) -> Result<Option<(u64, fs::File)>, i32> {
		let (target, ino, link) = local.read_link(disk)?;
		let Some(target) = target.to_str() else {
			eprintln!("qorpera-folder: the link {path} stays out of the folder: its target is not UTF-8");
			return Ok(None);
		};
		match self.link.symlink(path, target) {
			Ok(version) => {
				self.versions.lock().unwrap().saved(path, &version);
				Ok(Some((ino, link)))
			}
			Err(f) if again(&f, self.link.reads_lost()) => Err(f.errno()),
			Err(f) => {
				eprintln!("qorpera-folder: the link {path} stays out of the folder: {f}");
				Ok(None)
			}
		}
	}

	fn write_in(&self, local: &Local, held: &mut HashMap<String, Writer>, path: &str, disk: &Path) -> Result<(), i32> {
		let (file, ino) = local.seal(disk)?;
		let moved = self.write_sealed(local, held, path, disk, file, ino);
		local.unseal(ino);
		moved
	}

	fn write_sealed(
		&self,
		local: &Local,
		held: &mut HashMap<String, Writer>,
		path: &str,
		disk: &Path,
		mut file: fs::File,
		ino: u64,
	) -> Result<(), i32> {
		let executable = file.metadata().map_err(local::errno)?.permissions().mode() & 0o100 != 0;
		let mut writer = match held.remove(path) {
			Some(writer) => writer,
			None => {
				let request =
					OpenRequest { path: path.to_string(), base: None, create: true, exclusive: false, truncate: true, draft: true };
				let opened = self.link.open_write(&request).map_err(|f| f.errno())?;
				Writer::new(opened.handle, opened.size)
			}
		};
		let mut version = match self.send(&mut writer, &mut file) {
			Ok(version) => version,
			Err(Sent::Disk(e)) => {
				held.insert(path.to_string(), writer);
				return Err(e);
			}
			Err(Sent::Node(f)) => {
				if again(&f, self.link.reads_lost()) {
					held.insert(path.to_string(), writer);
				}
				return Err(f.errno());
			}
		};
		if executable {
			version = self.link.set_executable(path, Some(version), true).map_err(|f| f.errno())?;
		}
		self.versions.lock().unwrap().saved(path, &version);
		local.moved_file_out(disk, ino)
	}

	fn send(&self, writer: &mut Writer, file: &mut fs::File) -> Result<String, Sent> {
		writer.truncate(&self.link, 0).map_err(Sent::Node)?;
		let mut buf = vec![0; MAX_READ as usize];
		let mut at = 0;
		loop {
			let n = file.read(&mut buf).map_err(|e| Sent::Disk(local::errno(e)))?;
			if n == 0 {
				break;
			}
			if at + n as u64 > MAX_CHUNKS * CHUNK {
				return Err(Sent::Disk(libc::EFBIG));
			}
			writer.write(&self.link, at, &buf[..n]).map_err(Sent::Node)?;
			at += n as u64;
		}
		let size = writer.finish(&self.link).map_err(Sent::Node)?;
		self.link.close_write(writer.handle, size).map_err(Sent::Node)
	}
}

enum Sent {
	Disk(i32),
	Node(Fail),
}

fn parsed_index(index: &str, data: &[u8]) -> Option<Vec<String>> {
	match index::paths(data) {
		Ok(paths) => Some(paths),
		Err(e) => {
			eprintln!("qorpera-folder: {index} could not be read ({e:?}); its worktree's cache list stays");
			None
		}
	}
}

fn below(worktree: &str, rel: &str) -> String {
	if rel.is_empty() {
		worktree.to_string()
	} else {
		join(worktree, rel)
	}
}

fn within<'a>(path: &'a str, worktree: &str) -> &'a str {
	path.strip_prefix(worktree).map_or(path, |rest| rest.trim_start_matches('/'))
}

fn in_worktree(path: &str, worktree: &str) -> bool {
	path.strip_prefix(worktree).is_some_and(|rest| rest.starts_with('/'))
}

fn worktree_of(path: &str) -> Option<String> {
	match git::place(path) {
		Place::Worktree { area, worker, .. } => Some(git::worktree(area, worker).0),
		_ => None,
	}
}

pub(super) fn settled(local: &Local, dir: &str) -> bool {
	worktree_of(dir).is_none_or(|worktree| local.cache.lock().unwrap().moves(Some(&worktree)).is_empty())
}

pub(super) fn no_moves(local: &Local, dir: &str) -> std::io::Result<Option<fs::File>> {
	worktree_of(dir).map_or(Ok(None), |worktree| local.no_moves(&worktree))
}

fn told_parent(up: &Up) -> Parent {
	match up {
		Up::Local(ino) => Parent::Local(*ino),
		Up::Mount(path) => Parent::Dir(path.clone()),
	}
}

fn nothing() -> FileAttr {
	FileAttr {
		ino: INodeNo(0),
		size: 0,
		blocks: 0,
		atime: UNIX_EPOCH,
		mtime: UNIX_EPOCH,
		ctime: UNIX_EPOCH,
		crtime: UNIX_EPOCH,
		kind: FileType::RegularFile,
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
	fn local(&self) -> Result<&Local, i32> {
		self.s.local.as_ref().ok_or(libc::ENOENT)
	}

	fn ttl(&self, up: &Up, area: Area) -> Duration {
		match (area, up) {
			(Area::Cache, Up::Mount(_)) if self.s.kernel.on() => self.s.ttl(true),
			(Area::Cache, Up::Mount(_)) => Duration::ZERO,
			(Area::Cache, Up::Local(_)) if !self.s.kernel.on() && self.s.local.as_ref().is_some_and(Local::shared) => {
				Duration::ZERO
			}
			_ => self.s.ttl,
		}
	}

	fn attr_ttl(&self, ino: u64) -> Duration {
		let Some(local) = self.s.local.as_ref().filter(|l| l.shared() && !self.s.kernel.on()) else { return self.s.ttl };
		match local.name(ino) {
			Some((_, _, Area::Cache)) => Duration::ZERO,
			_ => self.s.ttl,
		}
	}

	fn entry(&self, reply: ReplyEntry, ttl: &Duration, attr: &FileAttr) {
		self.s.kernel.hand(attr.ino.0);
		reply.entry(ttl, attr, Generation(0))
	}

	fn tell(&self, area: Area, changes: impl FnOnce() -> Vec<Change>) -> Result<(), i32> {
		if area != Area::Cache {
			if let Some(local) = &self.s.local {
				local.git_gen.fetch_add(1, Ordering::Release);
			}
			return Ok(());
		}
		if let Some(local) = &self.s.local {
			local.cache_gen.fetch_add(1, Ordering::Release);
		}
		self.s.kernel.tell(&changes())
	}

	pub(super) fn local_lookup(&self, parent: u64, name: &str, reply: ReplyEntry) -> Option<ReplyEntry> {
		let Some(local) = &self.s.local else { return Some(reply) };
		match self.s.here(local, parent, name) {
			Ok(None) => return Some(reply),
			Ok(Some((up, area))) => {
				let ttl = self.ttl(&up, area);
				let absent = area == Area::Cache && matches!(up, Up::Local(_)) && self.s.kernel.on();
				let _held = self.s.kernel.hold(&up, name, ttl);
				let found = local.entry_held(up, name, area);
				self.s.kernel.slow(name);
				match found {
					Ok(attr) => self.entry(reply, &ttl, &attr),
					Err(libc::ENOENT) if absent => reply.entry(&ttl, &nothing(), Generation(0)),
					Err(e) => reply.error(Errno::from_i32(e)),
				}
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn cache_lookup(&self, parent: u64, name: &str, reply: ReplyEntry) -> Option<ReplyEntry> {
		let Some(local) = &self.s.local else { return Some(reply) };
		let Some(dir) = self.s.cache_dir(parent) else { return Some(reply) };
		let up = Up::Mount(dir);
		let ttl = self.ttl(&up, Area::Cache);
		match local.entry_held(up, name, Area::Cache) {
			Ok(attr) => self.entry(reply, &ttl, &attr),
			Err(_) => return Some(reply),
		}
		None
	}

	pub(super) fn local_getattr(&self, ino: u64, fh: Option<u64>, reply: ReplyAttr) -> Option<ReplyAttr> {
		if !is_local(ino) {
			return Some(reply);
		}
		match self.local().and_then(|l| l.getattr(ino, fh)) {
			Ok(attr) => reply.attr(&self.attr_ttl(ino), &attr),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_opendir(&self, ino: u64, reply: ReplyOpen) -> Option<ReplyOpen> {
		if !is_local(ino) {
			return Some(reply);
		}
		let listed = self.local().and_then(|l| {
			let top = l.hold_dir(ino)?;
			let children = l.children_plus_held(ino);
			if let (Err(_), Some(key)) = (&children, top) {
				l.let_go_top(key);
			}
			children.map(|c| (c, top))
		});
		match listed {
			Ok((children, top)) => {
				let mut entries = Vec::with_capacity(children.len() + 2);
				let mut held = Vec::with_capacity(children.len());
				entries.push(DirItem { ino, kind: FileType::Directory, name: ".".to_string(), plus: DirPlus::Dot });
				entries.push(DirItem { ino, kind: FileType::Directory, name: "..".to_string(), plus: DirPlus::Dot });
				for (c_ino, kind, name, attr) in children {
					held.push(c_ino);
					entries.push(DirItem { ino: c_ino, kind, name, plus: DirPlus::Local(attr) });
				}
				reply.opened(self.s.handle(Handle::Dir(Arc::new(entries), top, held)), FopenFlags::empty());
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn merge_local(
		&self,
		ino: u64,
		dir: &str,
		entries: &mut Vec<DirItem>,
		holds: &mut Vec<u64>,
	) -> Result<(), i32> {
		let Some(local) = &self.s.local else { return Ok(()) };
		if let Some(seed) = local::seed_of(dir).filter(|_| !self.s.code_host) {
			self.s.seed(local, &seed)?;
			entries.retain(|e| !local::git_file(&join(dir, &e.name)));
			let git_entries = local.entries_of_plus_held(dir, Area::Git);
			holds.extend(git_entries.iter().map(|(c_ino, ..)| *c_ino));
			entries.extend(
				git_entries
					.into_iter()
					.map(|(c_ino, kind, name, attr)| DirItem { ino: c_ino, kind, name, plus: DirPlus::Local(attr) }),
			);
			return Ok(());
		}
		if self.s.cache_dir(ino).is_none() {
			return Ok(());
		}
		let has_room = local.may_have_cache_room(dir);
		let has_mirror = !local.shared() && local.may_have_cache_mirror(dir);
		if !has_room && !has_mirror {
			return Ok(());
		}
		let gone = |dir: &str| {
			if local.shared() {
				return Vec::new();
			}
			let no_folder = |child: &String| match self.s.child(ino, child) {
				Ok(c) => c.attr.kind != EntryKind::Folder,
				Err(e) => e == libc::ENOENT,
			};
			local.mirrors(dir).into_iter().filter(no_folder).collect::<Vec<_>>()
		};
		let holds_start = holds.len();
		let mut cached = if has_room { local.entries_of_plus_held(dir, Area::Cache) } else { Vec::new() };
		holds.extend(cached.iter().map(|(c_ino, ..)| *c_ino));
		let collides = !cached.is_empty() && {
			let entry_names: HashSet<&str> = entries.iter().map(|e| e.name.as_str()).collect();
			cached.iter().any(|c| entry_names.contains(c.2.as_str()))
		};
		let mut changed = false;
		if settled(local, dir) && (collides || (has_mirror && !gone(dir).is_empty())) {
			let mut moved = Vec::new();
			{
				let _held = local.folders.lock().unwrap();
				let Ok(dir) = self.s.path_of(ino) else { return Ok(()) };
				if settled(local, &dir) {
					for child in gone(&dir) {
						local.drop_mirror(&join(&dir, &child));
						moved.push(Change::name(Parent::Dir(dir.clone()), &child));
					}
					if local.may_have_cache_room(&dir) {
						for cache in local.entries_of(&dir, Area::Cache) {
							if self.s.child(ino, &cache.2).is_ok() {
								local.gone_top(&dir, &cache.2);
								moved.push(Change::name(Parent::Dir(dir.clone()), &cache.2));
							}
						}
					}
				}
			}
			if !moved.is_empty() {
				local.cache_gen.fetch_add(1, Ordering::Release);
				self.s.kernel.moved(moved);
				changed = true;
			}
		}
		if changed {
			let old_holds: Vec<u64> = holds.drain(holds_start..).collect();
			local.forget_inodes(&old_holds);
			let Ok(dir) = self.s.path_of(ino) else { return Ok(()) };
			cached = if local.may_have_cache_room(&dir) {
				local.entries_of_plus_held(&dir, Area::Cache)
			} else {
				Vec::new()
			};
			holds.extend(cached.iter().map(|(c_ino, ..)| *c_ino));
		}
		if !cached.is_empty() {
			let to_add: Vec<DirItem> = {
				let entry_names: HashSet<&str> = entries.iter().map(|e| e.name.as_str()).collect();
				cached
					.into_iter()
					.filter(|(_, _, name, _)| !entry_names.contains(name.as_str()))
					.map(|(c_ino, kind, name, attr)| DirItem { ino: c_ino, kind, name, plus: DirPlus::Local(attr) })
					.collect()
			};
			entries.extend(to_add);
		}
		Ok(())
	}

	pub(super) fn local_open(&self, ino: u64, flags: i32, write: bool, reply: ReplyOpen) -> Option<ReplyOpen> {
		if is_local(ino) {
			match self.local().and_then(|l| self.open_local(l, ino, flags, write)) {
				Ok((fh, open)) => {
					self.s.kernel.open_handle(ino);
					reply.opened(FileHandle(fh), open);
				}
				Err(e) => reply.error(Errno::from_i32(e)),
			}
			return None;
		}
		if write && self.s.tree.read().unwrap().path(ino).is_some_and(alternates) {
			reply.error(Errno::EPERM);
			return None;
		}
		Some(reply)
	}

	fn open_local(&self, local: &Local, ino: u64, flags: i32, write: bool) -> Result<(u64, FopenFlags), i32> {
		let fh = local.open_file(ino, flags)?;
		let area = local.name(ino).map_or(Area::Git, |(_, _, area)| area);
		if flags & libc::O_TRUNC != 0 {
			if let Err(e) = self.tell(area, || vec![Change::ino(ino)]) {
				local.release(fh);
				return Err(e);
			}
		}
		if write || area != Area::Cache || !self.s.kernel.on() {
			return Ok((fh, FopenFlags::empty()));
		}
		let keep = local.stamp(fh).is_ok_and(|stamp| self.s.kernel.keep(ino, stamp));
		Ok((fh, if keep { FopenFlags::FOPEN_KEEP_CACHE | FopenFlags::FOPEN_NOFLUSH } else { FopenFlags::FOPEN_NOFLUSH }))
	}

	pub(super) fn local_create(
		&self,
		parent: u64,
		name: &str,
		mode: u32,
		flags: i32,
		reply: ReplyCreate,
	) -> Option<ReplyCreate> {
		let Some(local) = &self.s.local else { return Some(reply) };
		match self.s.target(local, parent, name, Area::Cache, false) {
			Ok(None) => {
				if self.s.code_dir(parent).is_some_and(|d| alternates(&join(&d, name))) {
					reply.error(Errno::EPERM);
					return None;
				}
				return Some(reply);
			}
			Ok(Some((up, area, kind))) => {
				let dir = told_parent(&up);
				match local.create(up, name, area, mode, flags, kind) {
					Ok((attr, fh)) => {
						self.s.made(local, parent, name, false);
						let change = Change { ino: Some(attr.ino.0), name: Some((dir, name.to_string())) };
						match self.tell(area, || vec![change]) {
							Ok(()) => {
								let Some(reply) = self.noted(attr.ino.0, reply) else {
									local.release(fh);
									local.forget_inode(attr.ino.0, 1);
									return None;
								};
								self.s.kernel.hand(attr.ino.0);
								self.s.kernel.open_handle(attr.ino.0);
								self.s.kernel.late("create", name);
								reply.created(&CREATED, &attr, Generation(0), FileHandle(fh), FopenFlags::empty())
							}
							Err(e) => {
								local.release(fh);
								local.forget_inode(attr.ino.0, 1);
								reply.error(Errno::from_i32(e))
							}
						}
					}
					Err(e) => reply.error(Errno::from_i32(e)),
				}
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_read(&self, fh: u64, offset: u64, size: u32, reply: ReplyData) -> Option<ReplyData> {
		if !is_local(fh) {
			return Some(reply);
		}
		match self.local().and_then(|l| l.read(fh, offset, size.min(MAX_READ))) {
			Ok(data) => reply.data(&data),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_write(
		&self,
		fh: u64,
		offset: u64,
		data: &[u8],
		writeback: bool,
		reply: ReplyWrite,
	) -> Option<ReplyWrite> {
		if !is_local(fh) {
			return Some(reply);
		}
		let written = self.local().and_then(|l| {
			let n = l.write(fh, offset, data)?;
			if let Some(ino) = l.opened(fh) {
				match l.name(ino).map(|(_, _, area)| area) {
					Some(Area::Cache) => {
						l.cache_gen.fetch_add(1, Ordering::Release);
						if l.shared() {
							if writeback {
								self.s.kernel.later(vec![Change::ino(ino)]);
							} else {
								self.tell(Area::Cache, || vec![Change::ino(ino)])?;
							}
						}
					}
					_ => {
						l.git_gen.fetch_add(1, Ordering::Release);
					}
				}
			}
			Ok(n)
		});
		match written {
			Ok(n) => reply.written(n),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_handle(&self, fh: u64, sync: bool, release: bool, reply: ReplyEmpty) -> Option<ReplyEmpty> {
		if !is_local(fh) {
			return Some(reply);
		}
		match self.local() {
			Ok(local) if sync => match local.fsync(fh) {
				Ok(()) => reply.ok(),
				Err(e) => reply.error(Errno::from_i32(e)),
			},
			Ok(local) => {
				if release {
					if let Some(ino) = local.opened(fh) {
						self.s.kernel.close_handle(ino);
					}
					local.release(fh);
				}
				reply.ok()
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_setattr(
		&self,
		ino: u64,
		fh: Option<u64>,
		mode: Option<u32>,
		size: Option<u64>,
		(atime, mtime): (Option<TimeOrNow>, Option<TimeOrNow>),
		reply: ReplyAttr,
	) -> Option<ReplyAttr> {
		if is_local(ino) {
			let set = self.local().and_then(|l| {
				let attr = l.setattr(ino, fh, mode, size, (when(atime), when(mtime)))?;
				self.tell(l.name(ino).map_or(Area::Git, |(_, _, area)| area), || vec![Change::ino(ino)])?;
				Ok(attr)
			});
			match set {
				Ok(attr) => reply.attr(&self.attr_ttl(ino), &attr),
				Err(e) => reply.error(Errno::from_i32(e)),
			}
			return None;
		}
		let object = |p: &str| matches!(git::place(p), Place::Git { rest, .. } if git::object(rest));
		if (atime.is_some() || mtime.is_some()) && self.s.tree.read().unwrap().path(ino).is_some_and(object) {
			reply.error(Errno::EPERM);
			return None;
		}
		Some(reply)
	}

	pub(super) fn local_mkdir(&self, parent: u64, name: &str, mode: u32, reply: ReplyEntry) -> Option<ReplyEntry> {
		let Some(local) = &self.s.local else { return Some(reply) };
		let (up, area, kind) = match self.s.target(local, parent, name, Area::Cache, true) {
			Ok(Some(found)) => found,
			Ok(None) => return Some(reply),
			Err(e) => {
				reply.error(Errno::from_i32(e));
				return None;
			}
		};
		let (ttl, dir) = (self.ttl(&up, area), told_parent(&up));
		let _held = self.s.kernel.hold(&up, name, ttl);
		let made = local.mkdir(up, name, area, mode, kind).and_then(|attr| {
			self.s.made(local, parent, name, true);
			if let Err(e) = self.tell(area, || vec![Change::name(dir, name)]) {
				local.forget_inode(attr.ino.0, 1);
				return Err(e);
			}
			Ok(attr)
		});
		match made {
			Ok(attr) => self.entry(reply, &ttl, &attr),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_remove(&self, parent: u64, name: &str, folder: bool, reply: ReplyEmpty) -> Option<ReplyEmpty> {
		let Some(local) = &self.s.local else { return Some(reply) };
		let mut held = Vec::new();
		let done = match self.s.found(local, parent, name) {
			Ok(None) if folder && self.s.cache_dir(parent).is_some_and(|d| local.tops(&join(&d, name))) => {
				match self.s.child(parent, name) {
					Ok(c) if c.attr.kind == EntryKind::Folder => Err(libc::ENOTEMPTY),
					_ => return Some(reply),
				}
			}
			Ok(None) => return Some(reply),
			Ok(Some((up, area))) => {
				held.push(self.s.kernel.hold(&up, name, self.ttl(&up, area)));
				let removed = if folder { local.rmdir(&up, name, area) } else { local.unlink(&up, name, area) };
				removed.and_then(|ino| {
					self.tell(area, || vec![Change { ino: Some(ino), name: Some((told_parent(&up), name.to_string())) }])
				})
			}
			Err(e) => Err(e),
		};
		match done {
			Ok(()) => reply.ok(),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_rename(
		&self,
		from: (u64, &str),
		to: (u64, &str),
		flags: RenameFlags,
		reply: ReplyEmpty,
	) -> Option<ReplyEmpty> {
		let Some(local) = &self.s.local else { return Some(reply) };
		let mut held = Vec::new();
		let done = match self.s.found(local, from.0, from.1) {
			Ok(None) => match self.node_rename(local, from, to, flags, &mut held) {
				Ok(true) => {
					if self.s.code_dir(to.0).is_some_and(|d| alternates(&join(&d, to.1))) {
						reply.error(Errno::EPERM);
						return None;
					}
					return Some(reply);
				}
				Ok(false) => Ok(()),
				Err(e) => Err(e),
			},
			Ok(Some((source, area))) => {
				let kind = local.entry(source.clone(), from.1, area).map(|a| a.kind);
				let folder = kind == Ok(FileType::Directory);
				match self.s.target(local, to.0, to.1, area, folder) {
					Ok(Some(_)) if flags.contains(RenameFlags::RENAME_WHITEOUT) => Err(libc::EINVAL),
					Ok(Some((target, to_area, kind))) if to_area == area => {
						let no_replace = flags.contains(RenameFlags::RENAME_NOREPLACE);
						let exchange = flags.contains(RenameFlags::RENAME_EXCHANGE);
						held.push(self.s.kernel.hold(&source, from.1, self.ttl(&source, area)));
						held.push(self.s.kernel.hold(&target, to.1, self.ttl(&target, area)));
						let done = local.rename((&source, from.1), (&target, to.1), area, no_replace, exchange, kind);
						if done.is_ok() {
							self.s.made(local, to.0, to.1, folder);
						}
						done.and_then(|(moved, replaced)| {
							self.tell(area, || {
								vec![
									Change { ino: moved, name: Some((told_parent(&source), from.1.to_string())) },
									Change { ino: replaced, name: Some((told_parent(&target), to.1.to_string())) },
								]
							})
						})
					}
					Ok(None) if area == Area::Cache && kind == Ok(FileType::RegularFile) => {
						held.push(self.s.kernel.hold(&source, from.1, self.ttl(&source, area)));
						self.out_of_cache(local, (&source, from.1), to, flags)
							.and_then(|()| self.tell(area, || vec![Change::name(told_parent(&source), from.1)]))
					}
					Ok(_) => Err(libc::EXDEV),
					Err(e) => Err(e),
				}
			}
			Err(e) => Err(e),
		};
		match done {
			Ok(()) => reply.ok(),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	fn node_rename<'a>(
		&'a self,
		local: &Local,
		from: (u64, &str),
		to: (u64, &str),
		flags: RenameFlags,
		held: &mut Vec<Held<'a>>,
	) -> Result<bool, i32> {
		match self.s.found(local, to.0, to.1)? {
			Some((up, Area::Cache)) => {
				let dir = told_parent(&up);
				held.push(self.s.kernel.hold(&up, to.1, self.ttl(&up, Area::Cache)));
				self.into_cache(local, from, to, up, flags, None)?;
				return self.tell(Area::Cache, || vec![Change::name(dir, to.1)]).map(|()| false);
			}
			Some(_) => return Err(libc::EXDEV),
			None => {}
		}
		let Some(dir) = self.s.cache_dir(to.0) else { return Ok(true) };
		match self.s.child(to.0, to.1) {
			Ok(c) if c.attr.kind == EntryKind::Folder && local.tops(&join(&dir, to.1)) => Err(libc::ENOTEMPTY),
			Ok(_) => Ok(true),
			Err(_) => {
				let folder = self.s.child(from.0, from.1).is_ok_and(|c| c.attr.kind == EntryKind::Folder);
				let Some(kind) = self.s.cache(local, to.0, &dir, to.1, folder) else { return Ok(true) };
				if folder {
					return Err(libc::EXDEV);
				}
				let told = Parent::Dir(dir.clone());
				self.into_cache(local, from, to, Up::Mount(dir), flags, Some(kind))?;
				self.tell(Area::Cache, || vec![Change::name(told, to.1)]).map(|()| false)
			}
		}
	}

	fn out_of_cache(&self, local: &Local, from: (&Up, &str), to: (u64, &str), flags: RenameFlags) -> Result<(), i32> {
		if flags.intersects(RenameFlags::RENAME_EXCHANGE | RenameFlags::RENAME_WHITEOUT) {
			return Err(libc::EXDEV);
		}
		let Some(dir) = self.s.cache_dir(to.0) else { return Err(libc::EXDEV) };
		let path = join(&dir, to.1);
		let no_replace = flags.contains(RenameFlags::RENAME_NOREPLACE);
		let _held = local.folders.lock().unwrap();
		let replaced = match self.s.child(to.0, to.1) {
			Ok(c) if c.attr.kind == EntryKind::Folder => return Err(libc::EISDIR),
			Ok(c) if c.attr.kind != EntryKind::File => return Err(libc::EXDEV),
			Ok(_) if no_replace => return Err(libc::EEXIST),
			Ok(c) => Some(c),
			Err(libc::ENOENT) => None,
			Err(e) => return Err(e),
		};
		let (file, ino, disk) = match local.seal_name(from.0, from.1, Area::Cache, SEAL_WAIT) {
			Err(libc::EBUSY) => return Err(libc::EXDEV),
			sealed => sealed?,
		};
		let noted = replaced.is_none() && self.s.unpublished.lock().unwrap().note(&path);
		let moved = match &replaced {
			Some(c) => self.s.unwritten(c.ino, || self.write_out(local, &path, (&disk, file, ino), Some(c), no_replace)),
			None => self.write_out(local, &path, (&disk, file, ino), None, no_replace),
		};
		local.unseal(ino);
		match moved {
			Ok(()) => {
				let _ = self.s.chased.send(vec![(to.0, to.1.to_string())]);
				Ok(())
			}
			Err(e) => {
				if noted {
					self.s.unpublished.lock().unwrap().forget(&path);
				}
				Err(e)
			}
		}
	}

	fn write_out(
		&self,
		local: &Local,
		path: &str,
		(disk, mut file, ino): (&Path, fs::File, u64),
		replaced: Option<&Child>,
		no_replace: bool,
	) -> Result<(), i32> {
		let executable = file.metadata().map_err(local::errno)?.permissions().mode() & 0o100 != 0;
		let base = self.s.versions.lock().unwrap().base(path);
		let exclusive = no_replace || replaced.is_none();
		let request = OpenRequest { path: path.to_string(), base, create: true, exclusive, truncate: true, draft: true };
		let opened = match self.s.link.open_write(&request) {
			Ok(opened) => opened,
			Err(f) if f.errno() == libc::EEXIST && !no_replace => {
				drop(self.s.tree.write().unwrap().invalidate([path]));
				return Err(libc::ESTALE);
			}
			Err(f) => return Err(f.errno()),
		};
		let mut writer = Writer::new(opened.handle, opened.size);
		let version = match self.s.send(&mut writer, &mut file) {
			Ok(version) => version,
			Err(sent) => {
				self.s.give_up(opened.handle);
				return Err(match sent {
					Sent::Disk(e) => e,
					Sent::Node(f) => f.errno(),
				});
			}
		};
		let (version, set) = match self.s.link.set_executable(path, Some(version.clone()), executable) {
			Ok(version) => (version, Ok(())),
			Err(f) => (version, Err(f.errno())),
		};
		self.s.versions.lock().unwrap().saved(path, &version);
		self.s.tree.write().unwrap().replaced_local(path);
		set?;
		match local.moved_file_out(disk, ino) {
			Ok(()) | Err(libc::EBUSY) => {}
			Err(e) => eprintln!("qorpera-folder: {} could not be taken off the disk (errno {e})", disk.display()),
		}
		Ok(())
	}

	fn into_cache(
		&self,
		local: &Local,
		from: (u64, &str),
		to: (u64, &str),
		up: Up,
		flags: RenameFlags,
		kind: Option<Kind>,
	) -> Result<(), i32> {
		if flags.intersects(RenameFlags::RENAME_EXCHANGE | RenameFlags::RENAME_WHITEOUT)
			|| !self.s.feed_up.load(Ordering::SeqCst)
		{
			return Err(libc::EXDEV);
		}
		let path = join(&self.s.path_of(from.0)?, from.1);
		let source = self.s.child(from.0, from.1)?;
		if source.attr.kind != EntryKind::File || !self.s.unpublished.lock().unwrap().0.contains(&path) {
			return Err(libc::EXDEV);
		}
		let no_replace = flags.contains(RenameFlags::RENAME_NOREPLACE);
		let _held = local.folders.lock().unwrap();
		let known = self.s.unwritten(source.ino, || {
			let (dir, name) = split(&path);
			let listed = self.s.link.list(dir).map_err(|f| f.errno())?;
			let entry = listed.into_iter().find(|e| e.name == name).ok_or(libc::ENOENT)?;
			let made = self.s.versions.lock().unwrap().get(&path).is_some_and(|e| e.made && e.version == entry.version);
			if entry.kind != EntryKind::File || entry.authority.is_some() || !made {
				return Err(libc::EXDEV);
			}
			let bytes = self.s.read_all(&path, &entry.version, entry.size)?;
			let placed = local.place(&up, to.1, Area::Cache, &bytes, entry.executable, no_replace, kind)?;
			match self.removed(&path, &entry.version) {
				Ok(known) => {
					placed.keep();
					Ok(known)
				}
				Err(e) => {
					placed.undo();
					Err(e)
				}
			}
		})?;
		self.s.unpublished.lock().unwrap().forget(&path);
		self.s.made(local, to.0, to.1, false);
		if !known {
			drop(self.s.tree.write().unwrap().invalidate([path.as_str()]));
			let _ = self.s.chased.send(vec![(from.0, from.1.to_string()), (to.0, to.1.to_string())]);
			return Err(libc::EIO);
		}
		self.s.versions.lock().unwrap().removed(&path);
		{
			let mut tree = self.s.tree.write().unwrap();
			tree.removed_local(&path);
			tree.moved_to_cache(source.ino);
		}
		let _ = self.s.chased.send(vec![(to.0, to.1.to_string())]);
		Ok(())
	}

	fn removed(&self, path: &str, version: &str) -> Result<bool, i32> {
		let unlink = || self.s.link.unlink(path, Some(version.to_string()));
		match unlink() {
			Ok(()) => return Ok(true),
			Err(f @ Fail::Remote(_)) => return Err(f.errno()),
			Err(Fail::Link(_)) => {}
		}
		let until = Instant::now() + UNLINK_WAIT;
		let mut wait = Duration::from_millis(50);
		loop {
			match unlink() {
				Ok(()) => return Ok(true),
				Err(Fail::Remote(e)) if e.code == code::NOT_FOUND => return Ok(true),
				Err(f) if again(&f, self.s.link.reads_lost()) && Instant::now() + wait < until => {
					std::thread::sleep(wait);
					wait = (wait * 2).min(Duration::from_secs(1));
				}
				Err(f) => {
					eprintln!("qorpera-folder: {path} may still be in the folder as well as in its cache: {f}");
					return Ok(false);
				}
			}
		}
	}

	pub(super) fn local_symlink(
		&self,
		parent: u64,
		name: &str,
		target: &Path,
		reply: ReplyEntry,
	) -> Option<ReplyEntry> {
		let Some(local) = &self.s.local else { return Some(reply) };
		match self.s.target(local, parent, name, Area::Cache, false) {
			Ok(None) => return Some(reply),
			Ok(Some((up, area, kind))) => {
				let (ttl, dir) = (self.ttl(&up, area), told_parent(&up));
				let _held = self.s.kernel.hold(&up, name, ttl);
				let made = local.symlink(up, name, area, target, kind).and_then(|attr| {
					self.s.made(local, parent, name, false);
					if let Err(e) = self.tell(area, || vec![Change::name(dir, name)]) {
						local.forget_inode(attr.ino.0, 1);
						return Err(e);
					}
					Ok(attr)
				});
				match made {
					Ok(attr) => self.entry(reply, &ttl, &attr),
					Err(e) => reply.error(Errno::from_i32(e)),
				}
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_link(&self, ino: u64, to: (u64, &str), reply: ReplyEntry) -> Option<ReplyEntry> {
		if !is_local(ino) {
			match self.s.local.as_ref().map(|local| self.s.target(local, to.0, to.1, Area::Cache, false)) {
				Some(Ok(Some(_))) => reply.error(Errno::EXDEV),
				Some(Err(e)) => reply.error(Errno::from_i32(e)),
				_ => return Some(reply),
			}
			return None;
		}
		let done = self.local().and_then(|local| {
			let (_, _, area) = local.name(ino).ok_or(libc::ENOENT)?;
			match self.s.target(local, to.0, to.1, area, false)? {
				Some((up, to_area, kind)) if to_area == area => {
					let dir = told_parent(&up);
					let attr = local.link(ino, up, to.1, area, kind)?;
					self.s.made(local, to.0, to.1, false);
					if let Err(e) = self.tell(area, || vec![Change { ino: Some(ino), name: Some((dir, to.1.to_string())) }]) {
						local.forget_inode(attr.ino.0, 1);
						return Err(e);
					}
					Ok(attr)
				}
				_ => Err(libc::EXDEV),
			}
		});
		match done {
			Ok(attr) => {
				let Some(reply) = self.noted(ino, reply) else {
					if let Some(local) = &self.s.local {
						local.forget_inode(attr.ino.0, 1);
					}
					return None;
				};
				self.s.kernel.late("link", to.1);
				self.entry(reply, &CREATED, &attr)
			}
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn local_readlink(&self, ino: u64, reply: ReplyData) -> Option<ReplyData> {
		if !is_local(ino) {
			return Some(reply);
		}
		match self.local().and_then(|l| l.readlink(ino)) {
			Ok(target) => reply.data(&target),
			Err(e) => reply.error(Errno::from_i32(e)),
		}
		None
	}

	pub(super) fn index_before(&self, from: &str, to: &str, source: &Child) -> Option<(String, Option<Vec<u8>>)> {
		let local = self.s.local.as_ref()?;
		let worktree = git::index_of(to)?;
		if source.attr.kind != EntryKind::File {
			return None;
		}
		if !local.has_caches(&worktree) {
			return Some((worktree, None));
		}
		match self.s.read_all(from, &source.attr.version, source.attr.size) {
			Ok(data) => Some((worktree, Some(data))),
			Err(e) => {
				eprintln!("qorpera-folder: {from} could not be read (errno {e})");
				Some((worktree, None))
			}
		}
	}

	pub(super) fn index_after(&self, to: &str, read: Option<(String, Option<Vec<u8>>)>) {
		let (Some(local), Some((worktree, data))) = (&self.s.local, read) else { return };
		let Some(data) = data else {
			let mut list = local.cache.lock().unwrap();
			list.stale(&worktree);
			if local.has_caches(&worktree) {
				list.track(&worktree);
				drop(list);
				local.hold_moves();
			}
			return;
		};
		self.s.indexed_data(local, &worktree, to, &data);
	}

	pub(super) fn caches_gone(&self, path: &str) {
		if let Some(local) = &self.s.local {
			local.drop_mirror(path);
			local.cache_gen.fetch_add(1, Ordering::Release);
		}
	}

	pub(super) fn folder_renaming(&self, from: (u64, &str), to: (u64, &str)) -> Result<Option<Renaming<'_>>, i32> {
		let Some(local) = &self.s.local else { return Ok(None) };
		let held = local.renames_lock().map_err(local::errno)?;
		let Some(dir) = self.s.cache_dir(from.0) else { return Ok(Some(held)) };
		let path = join(&dir, from.1);
		if local.is_top(&dir, from.1) && !settled(local, &dir) {
			return Err(libc::EBUSY);
		}
		let takes = |worktree: &str| path == worktree || in_worktree(&path, worktree) || in_worktree(worktree, &path);
		let moves = local.cache.lock().unwrap().moves(None);
		let (tracked, names): (Vec<String>, Vec<String>) =
			moves.into_iter().filter(|(w, _)| takes(w)).map(|(_, n)| n).partition(|n| n == cache::TRACKED);
		if local.moving_below(&path, &names) || !tracked.is_empty() && local.has_caches(&path) {
			let worktree = worktree_of(&path);
			if worktree.is_none() || worktree_of(&join(&self.s.path_of(to.0)?, to.1)) != worktree {
				return Err(libc::EXDEV);
			}
		}
		Ok(Some(held))
	}

	pub(super) fn caches_renamed(&self, held: Option<Renaming<'_>>, from: &str, to: &str) -> Result<(), i32> {
		let moved = self.s.local.as_ref().is_some_and(|local| local.renamed(from, to));
		if let Some(mut renaming) = held {
			renaming.renamed();
		}
		if !moved {
			return Ok(());
		}
		if let Some(local) = &self.s.local {
			local.cache_gen.fetch_add(1, Ordering::Release);
		}
		self.s.kernel.own();
		let ((from_parent, from_last), (to_parent, to_last)) = (split(from), split(to));
		self.tell(Area::Cache, || {
			vec![Change::name(Parent::Dir(from_parent.to_string()), from_last), Change::name(Parent::Dir(to_parent.to_string()), to_last)]
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_kept_write_belongs_to_the_moves_of_its_worktree() {
		let w = "code/o/n/worktrees/w";
		assert!(in_worktree("code/o/n/worktrees/w/node_modules/x.js", w));
		assert!(in_worktree("code/o/n/worktrees/w/modules/a/x.js", w));
		assert!(!in_worktree("code/o/n/worktrees/w2/node_modules/x.js", w));
		assert!(!in_worktree("code/o/n/worktrees/w", w));
		assert_eq!(worktree_of("code/o/n/worktrees/w/modules/x.js").as_deref(), Some(w));
		assert_eq!(worktree_of("code/o/n/worktrees/w").as_deref(), Some(w));
		assert_eq!(worktree_of("code/o/n/repo.git/worktrees/w/index"), None);
		assert_eq!(worktree_of("notes/node_modules"), None);
	}

	#[test]
	fn packed_refs_lock_forgets_the_listings_of_the_loose_refs() {
		let entry = |name: &str, kind| Entry { name: name.into(), kind, size: 0, mtime_ms: 1, executable: false, version: "1".into(), authority: None };
		let mut tree = Tree::new();
		let mut dirs = vec![ROOT];
		for name in ["code", "o", "n", "repo.git", "refs", "heads"] {
			let (kids, _) = tree.install(*dirs.last().unwrap(), vec![entry(name, EntryKind::Folder)], tree.changes(), true, None);
			tree.hold(kids[0].ino);
			dirs.push(kids[0].ino);
		}
		let (refs, heads) = (dirs[5], dirs[6]);
		let topic = || vec![entry("main", EntryKind::File), entry("topic", EntryKind::File)];
		tree.install(heads, topic(), tree.changes(), true, None);
		locked(&mut tree, "code/o/n/repo.git/refs/heads/main.lock");
		assert!(tree.listing(heads).is_none() && tree.listing(refs).is_some());
		tree.install(heads, topic(), tree.changes(), true, None);
		locked(&mut tree, "code/o/n/repo.git/packed-refs.lock");
		assert!(tree.listing(refs).is_none() && tree.listing(heads).is_none());
		assert!(tree.listing(dirs[3]).is_some(), "the repository's folder keeps its listing");
	}
}
