use crate::index;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub const MOVING: &str = "caches.moving";
pub const TRACKED: &str = "/";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Named {
	Dependency,
	Build,
	Out,
}

pub const NAMES: [(&str, Named); 21] = [
	("node_modules", Named::Dependency),
	(".pnpm-store", Named::Dependency),
	(".venv", Named::Dependency),
	("venv", Named::Dependency),
	("__pycache__", Named::Dependency),
	(".pytest_cache", Named::Dependency),
	(".mypy_cache", Named::Dependency),
	(".ruff_cache", Named::Dependency),
	(".tox", Named::Dependency),
	(".gradle", Named::Dependency),
	(".turbo", Named::Dependency),
	(".next", Named::Dependency),
	(".nuxt", Named::Dependency),
	(".svelte-kit", Named::Dependency),
	(".parcel-cache", Named::Dependency),
	("dist", Named::Build),
	("build", Named::Build),
	("target", Named::Build),
	("coverage", Named::Build),
	(".cache", Named::Build),
	("out", Named::Out),
];

pub const PROJECT_FILES: [&str; 14] = [
	"package.json",
	"Cargo.toml",
	"pyproject.toml",
	"setup.py",
	"requirements.txt",
	"go.mod",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"Gemfile",
	"composer.json",
	"mix.exs",
	"deno.json",
	"CMakeLists.txt",
];

pub fn named(name: &str) -> Option<Named> {
	NAMES.iter().find(|(n, _)| *n == name).map(|(_, kind)| *kind)
}

pub fn outside(name: &str, project: impl FnOnce() -> bool) -> bool {
	match named(name) {
		Some(Named::Dependency) => true,
		Some(Named::Build | Named::Out) => project(),
		None => false,
	}
}

pub fn on_worktree_list(name: &str) -> bool {
	matches!(named(name), Some(Named::Dependency | Named::Build))
}

#[derive(Serialize, Deserialize)]
struct Line {
	w: String,
	n: String,
	#[serde(default, skip_serializing_if = "std::ops::Not::not")]
	moved: bool,
}

#[derive(Default)]
struct Worktree {
	left: BTreeSet<String>,
	moving: BTreeSet<String>,
	read: bool,
	tracked: BTreeSet<String>,
	sparse: BTreeSet<String>,
	generation: u64,
	reads: u64,
}

pub struct CacheList {
	worktrees: HashMap<String, Worktree>,
	file: Option<File>,
	marker: Option<PathBuf>,
	/// The file may end in part of a line.
	torn: bool,
}

impl CacheList {
	pub fn memory() -> CacheList {
		CacheList { worktrees: HashMap::new(), file: None, marker: None, torn: false }
	}

	pub fn open(path: &Path, marker: Option<PathBuf>) -> io::Result<CacheList> {
		let mut out = CacheList::memory();
		match std::fs::read(path) {
			Ok(text) => {
				out.torn = text.last().is_some_and(|b| *b != b'\n');
				for line in text.split(|b| *b == b'\n') {
					let Ok(l) = serde_json::from_slice::<Line>(line) else { continue };
					let w = out.worktrees.entry(l.w).or_default();
					if l.moved {
						w.moving.remove(&l.n);
					} else {
						if l.n != TRACKED {
							w.left.insert(l.n.clone());
						}
						w.moving.insert(l.n);
					}
				}
			}
			Err(e) if e.kind() == io::ErrorKind::NotFound => {}
			Err(e) => return Err(e),
		}
		out.file = Some(OpenOptions::new().create(true).append(true).mode(0o600).open(path)?);
		out.marker = marker;
		out.mark();
		Ok(out)
	}

	pub fn listed(&self, worktree: &str, name: &str) -> bool {
		on_worktree_list(name) && !self.worktrees.get(worktree).is_some_and(|w| w.left.contains(name))
	}

	pub fn read(&self, worktree: &str) -> bool {
		self.worktrees.get(worktree).is_some_and(|w| w.read)
	}

	pub fn stale(&mut self, worktree: &str) {
		let w = self.worktrees.entry(worktree.to_string()).or_default();
		w.read = false;
		w.reads += 1;
	}

	pub fn reads(&self, worktree: &str) -> u64 {
		self.worktrees.get(worktree).map_or(0, |w| w.reads)
	}

	pub fn tracks(&self, worktree: &str, path: &str, folder: bool) -> bool {
		let Some(w) = self.worktrees.get(worktree) else { return false };
		if self.covers(worktree, path) {
			return true;
		}
		if !folder {
			return w.tracked.contains(path);
		}
		let below = format!("{path}/");
		w.tracked.range(below.clone()..).next().is_some_and(|p| p.starts_with(&below))
	}

	pub fn covers(&self, worktree: &str, path: &str) -> bool {
		let Some(w) = self.worktrees.get(worktree) else { return false };
		let mut at = Some(path);
		while let Some(p) = at {
			if w.sparse.contains(p) {
				return true;
			}
			at = p.rsplit_once('/').map(|(up, _)| up);
		}
		false
	}

	pub fn generation(&self, worktree: &str) -> u64 {
		self.worktrees.get(worktree).map_or(0, |w| w.generation)
	}

	pub fn track(&mut self, worktree: &str) {
		let w = self.worktrees.entry(worktree.to_string()).or_default();
		w.generation += 1;
		if !w.moving.insert(TRACKED.to_string()) {
			return;
		}
		self.write(&Line { w: worktree.to_string(), n: TRACKED.to_string(), moved: false });
		self.mark();
	}

	pub fn indexed_as_of(&mut self, worktree: &str, paths: &[String], as_of: u64) -> Option<Vec<String>> {
		(self.reads(worktree) == as_of).then(|| self.indexed(worktree, paths))
	}

	pub fn indexed(&mut self, worktree: &str, paths: &[String]) -> Vec<String> {
		let w = self.worktrees.entry(worktree.to_string()).or_default();
		w.read = true;
		w.reads += 1;
		w.tracked = paths.iter().map(|p| p.strip_suffix('/').unwrap_or(p).to_string()).collect();
		w.sparse = paths.iter().filter_map(|p| p.strip_suffix('/')).map(str::to_string).collect();
		let mut leaving = BTreeSet::new();
		for path in paths {
			for name in index::folders(path) {
				if on_worktree_list(name) && !w.left.contains(name) {
					leaving.insert(name.to_string());
				}
			}
		}
		w.left.extend(leaving.iter().cloned());
		w.moving.extend(leaving.iter().cloned());
		for name in &leaving {
			self.write(&Line { w: worktree.to_string(), n: name.clone(), moved: false });
		}
		if !leaving.is_empty() {
			self.mark();
		}
		leaving.into_iter().collect()
	}

	pub fn moves(&self, worktree: Option<&str>) -> Vec<(String, String)> {
		let only = |w: &str| worktree.is_none() || worktree == Some(w);
		let of = |(w, t): (&String, &Worktree)| t.moving.iter().map(|n| (w.clone(), n.clone())).collect::<Vec<_>>();
		self.worktrees.iter().filter(|(w, _)| only(w)).flat_map(of).collect()
	}

	pub fn moved(&mut self, worktree: &str, name: &str, generation: u64) {
		let Some(w) = self.worktrees.get_mut(worktree) else { return };
		if (name == TRACKED && w.generation != generation) || !w.moving.remove(name) {
			return;
		}
		self.write(&Line { w: worktree.to_string(), n: name.to_string(), moved: true });
		self.mark();
	}

	fn write(&mut self, line: &Line) {
		let Some(file) = self.file.as_mut() else { return };
		let start = if self.torn { "\n" } else { "" };
		let text = format!("{start}{}\n", serde_json::to_string(line).unwrap());
		let written = file.write_all(text.as_bytes());
		self.torn = written.is_err();
		if let Err(e) = written {
			eprintln!("qorpera-folder: the cache list could not be written ({e}); it goes on in memory");
		}
	}

	fn mark(&self) {
		let Some(marker) = &self.marker else { return };
		let done = if self.worktrees.values().any(|w| !w.moving.is_empty()) {
			OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(marker).and_then(|f| f.sync_all())
		} else {
			match std::fs::remove_file(marker) {
				Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
				done => done,
			}
		};
		if let Err(e) = done {
			eprintln!("qorpera-folder: the marker {} could not be set ({e})", marker.display());
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_table_decides_by_rule_and_exact_name() {
		let never = || -> bool { panic!("asked for a project") };
		assert!(outside("node_modules", never) && outside(".pnpm-store", never) && outside(".venv", never));
		assert!(outside("build", || true) && outside("out", || true) && !outside("build", || false));
		assert!(!outside("Build", never) && !outside("BUILD", never) && !outside("vendor", never));
		assert!(!outside(".yarn", never) && !outside("src", never));
		let list = CacheList::memory();
		let w = "code/o/n/worktrees/w";
		assert!(list.listed(w, ".svelte-kit") && list.listed(w, "coverage") && !list.listed(w, "out"));
		assert_eq!(NAMES.iter().filter(|(n, _)| on_worktree_list(n)).count(), 20);
		assert!(PROJECT_FILES.contains(&"Cargo.toml") && !PROJECT_FILES.contains(&"cargo.toml"));
	}

	#[test]
	fn names_leave_once_tracked_and_stay_off() {
		let dir = std::env::temp_dir().join(format!("qorpera-cache-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let file = dir.join("left.jsonl");
		let _ = std::fs::remove_file(&file);
		let w = "code/o/n/worktrees/w";
		let mut list = CacheList::open(&file, None).unwrap();
		assert!(list.listed(w, "build") && list.listed(w, "node_modules"));
		assert!(!list.listed(w, "out") && !list.read(w));
		let paths = ["build/a".to_string(), "src/build.rs".to_string(), "x/node_modules/".to_string()];
		assert_eq!(list.indexed(w, &paths), ["build", "node_modules"]);
		assert!(list.read(w) && !list.listed(w, "build") && !list.listed(w, "node_modules"));
		assert!(list.listed("code/o/n/worktrees/v", "build"));
		assert!(list.indexed(w, &[]).is_empty());
		assert!(!list.listed(w, "build"));
		let again = CacheList::open(&file, None).unwrap();
		assert!(!again.listed(w, "build") && again.listed(w, "dist") && !again.read(w));
		std::fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_line_cut_short_does_not_spoil_the_next_one() {
		let dir = std::env::temp_dir().join(format!("qorpera-cache-torn-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let file = dir.join("left.jsonl");
		let w = "code/o/n/worktrees/w";
		std::fs::write(&file, br#"{"w":"code/o/n/work"#).unwrap();
		let mut list = CacheList::open(&file, None).unwrap();
		list.indexed(w, &["build/a".to_string(), "dist/b".to_string()]);
		let again = CacheList::open(&file, None).unwrap();
		assert!(!again.listed(w, "build") && !again.listed(w, "dist"));
		assert!(std::fs::read_to_string(&file).unwrap().lines().all(|line| !line.is_empty()));
		std::fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn unfinished_moves_are_kept_and_marked_until_done() {
		let dir = std::env::temp_dir().join(format!("qorpera-cache-moves-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let (file, marker) = (dir.join("left.jsonl"), dir.join(MOVING));
		let _ = std::fs::remove_file(&file);
		std::fs::write(&marker, b"").unwrap();
		let (w, v) = ("code/o/n/worktrees/w", "code/o/n/worktrees/v");
		let mut list = CacheList::open(&file, Some(marker.clone())).unwrap();
		assert!(list.moves(None).is_empty() && !marker.exists());
		list.indexed(w, &["build/a".to_string(), "dist/b".to_string()]);
		list.indexed(v, &["build/c".to_string()]);
		let pair = |w: &str, n: &str| (w.to_string(), n.to_string());
		assert_eq!(list.moves(Some(w)), [pair(w, "build"), pair(w, "dist")]);
		assert!(marker.exists());
		list.moved(w, "build", 0);
		list.moved(v, "build", 0);
		assert!(marker.exists());
		let mut again = CacheList::open(&file, Some(marker.clone())).unwrap();
		assert_eq!(again.moves(None), [pair(w, "dist")]);
		assert!(marker.exists() && !again.listed(w, "dist") && !again.listed(v, "build"));
		again.moved(w, "dist", 0);
		assert!(again.moves(None).is_empty() && !marker.exists());
		assert!(CacheList::open(&file, Some(marker.clone())).unwrap().moves(None).is_empty());
		std::fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn tracked_paths_and_the_folders_above_them_are_tracked() {
		let w = "code/o/n/worktrees/w";
		let mut list = CacheList::memory();
		assert!(!list.tracks(w, "a", true));
		let paths = ["a/b/keep.txt", "a/b-c", "x.log", "sparse/dir/"].map(String::from);
		list.indexed(w, &paths);
		for path in ["a", "a/b", "sparse/dir", "sparse/dir/deep", "sparse"] {
			assert!(list.tracks(w, path, true), "{path}");
		}
		for path in ["a/b/keep.txt", "a/b-c", "x.log", "sparse/dir", "sparse/dir/deep/file"] {
			assert!(list.tracks(w, path, false), "{path}");
		}
		for path in ["a/b/other.txt", "a/b-", "a/bc", "x", "x.lo", "b", "sparse/di", "sparse/dir2", "a", "a/b"] {
			assert!(!list.tracks(w, path, false), "{path}");
		}
		for path in ["a/b/keep.txt", "x.log", "a/b-", "b", "sparse/dir2"] {
			assert!(!list.tracks(w, path, true), "{path}");
		}
		for path in ["x.log/secret.log", "a/b/keep.txt/x"] {
			assert!(!list.tracks(w, path, false) && !list.tracks(w, path, true), "{path}");
		}
		for path in ["sparse/dir", "sparse/dir/deep/file"] {
			assert!(list.covers(w, path), "{path}");
		}
		for path in ["a", "a/b", "sparse", "a/b/other.txt", "a/b/keep.txt", "x.log", "x.log/secret.log"] {
			assert!(!list.covers(w, path), "{path}");
		}
		assert!(!list.tracks("code/o/n/worktrees/v", "a", true));
		list.indexed(w, &["y".to_string()]);
		assert!(!list.tracks(w, "a/b/keep.txt", false) && list.tracks(w, "y", false));
	}

	#[test]
	fn a_move_of_tracked_caches_is_kept_until_done() {
		let dir = std::env::temp_dir().join(format!("qorpera-cache-tracked-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let (file, marker) = (dir.join("left.jsonl"), dir.join(MOVING));
		let _ = std::fs::remove_file(&file);
		let w = "code/o/n/worktrees/w";
		let mut list = CacheList::open(&file, Some(marker.clone())).unwrap();
		list.track(w);
		list.track(w);
		assert_eq!(list.moves(None), [(w.to_string(), TRACKED.to_string())]);
		assert!(marker.exists() && list.listed(w, "build"));
		let mut again = CacheList::open(&file, Some(marker.clone())).unwrap();
		assert_eq!(again.moves(Some(w)), [(w.to_string(), TRACKED.to_string())]);
		assert!(again.listed(w, "build") && !again.read(w) && !again.tracks(w, "build", true));
		let started = again.generation(w);
		again.track(w);
		again.moved(w, TRACKED, started);
		assert_eq!(again.moves(None), [(w.to_string(), TRACKED.to_string())]);
		again.moved(w, TRACKED, again.generation(w));
		assert!(again.moves(None).is_empty() && !marker.exists());
		assert!(CacheList::open(&file, Some(marker.clone())).unwrap().moves(None).is_empty());
		std::fs::remove_dir_all(&dir).unwrap();
	}

	#[test]
	fn a_read_of_the_index_that_a_newer_one_or_a_stale_one_overtook_is_not_taken() {
		let w = "code/o/n/worktrees/w";
		let mut list = CacheList::memory();
		let older = list.reads(w);
		list.indexed(w, &["b.log".to_string()]);
		assert!(list.indexed_as_of(w, &["a.log".to_string()], older).is_none());
		assert!(list.read(w) && list.tracks(w, "b.log", false) && !list.tracks(w, "a.log", false));
		let before = list.reads(w);
		list.stale(w);
		assert!(list.indexed_as_of(w, &["build/a".to_string()], before).is_none());
		assert!(!list.read(w) && list.listed(w, "build") && list.tracks(w, "b.log", false));
		let now = list.reads(w);
		assert_eq!(list.indexed_as_of(w, &["build/a".to_string()], now), Some(vec!["build".to_string()]));
		assert!(list.read(w) && !list.listed(w, "build") && !list.tracks(w, "b.log", false));
		let v = "code/o/n/worktrees/v";
		let first = list.reads(v);
		list.stale(v);
		assert!(list.indexed_as_of(v, &[], first).is_none() && !list.read(v));
	}
}
