use crate::proto::{join, split, Authority, Entry, EntryKind};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Bound;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub const ROOT: u64 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attr {
	pub kind: EntryKind,
	pub size: u64,
	pub mtime_ms: i64,
	pub executable: bool,
	pub version: String,
	pub authority: Option<Authority>,
}

impl Attr {
	pub fn root() -> Attr {
		Attr { kind: EntryKind::Folder, size: 0, mtime_ms: 0, executable: false, version: String::new(), authority: None }
	}
	fn replaced_by(&self, next: &Attr) -> bool {
		match (self.kind, next.kind) {
			(EntryKind::Folder, EntryKind::Folder) => false,
			(a, b) if a == b => self.version != next.version,
			_ => true,
		}
	}
}

#[derive(Debug)]
struct Node {
	path: String,
	parent: u64,
	attr: Option<Arc<Attr>>,
	seen: Arc<Attr>,
	// WHY: AtomicU64 lets cached lookup and readdirplus increment refcounts under shared Tree read locks instead of write locks.
	lookups: AtomicU64,
	listed: bool,
	detached: bool,
	removed: bool,
	cached: bool,
	dir_gen: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Child {
	pub name: String,
	pub ino: u64,
	pub attr: Arc<Attr>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Inval {
	Inode(u64),
	Entry(u64, String),
}

pub fn find_child<'a>(children: &'a [Child], name: &str) -> Option<&'a Child> {
	children.binary_search_by(|c| c.name.as_str().cmp(name)).ok().map(|i| &children[i])
}

#[derive(Debug)]
pub struct Tree {
	nodes: HashMap<u64, Node>,
	by_path: BTreeMap<String, u64>,
	dirs: HashMap<u64, Arc<Vec<Child>>>,
	next_ino: u64,
	changes: u64,
	resync_gen: u64,
}

impl Default for Tree {
	fn default() -> Self {
		Self::new()
	}
}

impl Tree {
	pub fn new() -> Tree {
		let mut nodes = HashMap::new();
		let root = Arc::new(Attr::root());
		nodes.insert(
			ROOT,
			Node {
				path: String::new(),
				parent: ROOT,
				attr: Some(Arc::clone(&root)),
				seen: root,
				lookups: AtomicU64::new(1),
				listed: false,
				detached: false,
				removed: false,
				cached: false,
				dir_gen: 0,
			},
		);
		let mut by_path = BTreeMap::new();
		by_path.insert(String::new(), ROOT);
		Tree { nodes, by_path, dirs: HashMap::new(), next_ino: ROOT + 1, changes: 0, resync_gen: 0 }
	}

	pub fn changes(&self) -> u64 {
		self.changes
	}

	pub fn dir_changes(&self, dir: u64) -> u64 {
		self.nodes.get(&dir).map_or(self.changes, |n| n.dir_gen.max(self.resync_gen))
	}

	fn touch_dir(&mut self, dir: u64) {
		if let Some(n) = self.nodes.get_mut(&dir) {
			n.dir_gen = self.changes;
		}
	}

	pub fn path(&self, ino: u64) -> Option<&str> {
		self.nodes.get(&ino).map(|n| n.path.as_str())
	}

	pub fn parent(&self, ino: u64) -> Option<u64> {
		self.nodes.get(&ino).map(|n| n.parent)
	}

	pub fn attr(&self, ino: u64) -> Option<Arc<Attr>> {
		self.nodes.get(&ino).and_then(|n| n.attr.clone())
	}

	pub fn last_seen(&self, ino: u64) -> Option<Arc<Attr>> {
		self.nodes.get(&ino).map(|n| Arc::clone(&n.seen))
	}

	#[cfg(test)]
	fn knows(&self, ino: u64) -> bool {
		self.nodes.contains_key(&ino)
	}

	pub fn current(&self, ino: u64) -> bool {
		self.nodes.get(&ino).is_some_and(|n| !n.detached && self.by_path.get(&n.path) == Some(&ino))
	}

	pub fn removed_here(&self, ino: u64) -> bool {
		self.nodes.get(&ino).is_none_or(|n| n.removed)
	}

	pub fn moved_to_cache(&mut self, ino: u64) {
		if let Some(n) = self.nodes.get_mut(&ino) {
			n.cached = true;
		}
	}

	pub fn in_cache(&self, ino: u64) -> bool {
		self.nodes.get(&ino).is_some_and(|n| n.cached)
	}

	pub fn listing(&self, dir: u64) -> Option<Arc<Vec<Child>>> {
		self.dirs.get(&dir).cloned()
	}

	pub fn known(&self) -> usize {
		self.nodes.len()
	}

	pub fn install(
		&mut self,
		dir: u64,
		entries: Vec<Entry>,
		started: u64,
		keep: bool,
		hold: Option<&str>,
	) -> (Arc<Vec<Child>>, bool) {
		let (children, kept, _) = self.install_inner(dir, entries, started, keep, hold, false);
		(children, kept)
	}

	pub fn install_dir(
		&mut self,
		dir: u64,
		entries: Vec<Entry>,
		started: u64,
		keep: bool,
	) -> (Arc<Vec<Child>>, bool, Vec<u64>) {
		self.install_inner(dir, entries, started, keep, None, true)
	}

	fn install_inner(
		&mut self,
		dir: u64,
		entries: Vec<Entry>,
		started: u64,
		keep: bool,
		hold: Option<&str>,
		hold_all: bool,
	) -> (Arc<Vec<Child>>, bool, Vec<u64>) {
		let Some(dir_path) = self.nodes.get(&dir).filter(|n| !n.detached).map(|n| n.path.clone()) else {
			return (Arc::new(Vec::new()), false, Vec::new());
		};
		let current = self.dir_changes(dir) <= started;
		let keep = keep && current;
		let mut detached = false;
		let mut children = Vec::with_capacity(entries.len());
		for e in entries {
			let Entry { name, kind, size, mtime_ms, executable, version, authority } = e;
			let path = join(&dir_path, &name);
			let mut attr = Arc::new(Attr { kind, size, mtime_ms, executable, version, authority });
			let existing = self.by_path.get(&path).copied();
			let ino = match existing {
				Some(ino) if !self.nodes[&ino].seen.replaced_by(&attr) => {
					let seen = &self.nodes[&ino].seen;
					if *seen == attr {
						attr = Arc::clone(seen);
					}
					ino
				}
				_ => {
					if let Some(old) = existing {
						self.detach(old);
						detached = true;
					}
					let ino = self.next_ino;
					self.next_ino += 1;
					self.nodes.insert(
						ino,
						Node {
							path: path.clone(),
							parent: dir,
							attr: None,
							seen: Arc::clone(&attr),
							lookups: AtomicU64::new(0),
							listed: false,
							detached: false,
							removed: false,
							cached: false,
							dir_gen: self.changes,
						},
					);
					self.by_path.insert(path, ino);
					ino
				}
			};
			let node = self.nodes.get_mut(&ino).expect("node of a known path");
			if current {
				node.attr = Some(Arc::clone(&attr));
				node.seen = Arc::clone(&attr);
			}
			children.push(Child { name, ino, attr });
		}
		children.sort_by(|a, b| a.name.cmp(&b.name));
		children.dedup_by(|a, b| a.name == b.name);
		if let Some(name) = hold {
			if let Some(c) = find_child(&children, name) {
				self.hold(c.ino);
			}
		}
		let mut held = Vec::new();
		if hold_all {
			held.reserve(children.len());
			for c in &children {
				if self.hold(c.ino) {
					held.push(c.ino);
				}
			}
		}
		let children = Arc::new(children);
		if keep {
			for c in children.iter() {
				if let Some(n) = self.nodes.get_mut(&c.ino) {
					n.listed = true;
				}
			}
			if let Some(old) = self.dirs.insert(dir, Arc::clone(&children)) {
				let kept: HashSet<u64> = children.iter().map(|c| c.ino).collect();
				for c in old.iter().filter(|c| !kept.contains(&c.ino)) {
					if let Some(n) = self.nodes.get_mut(&c.ino) {
						n.listed = false;
					}
					self.prune(c.ino);
				}
			}
		} else {
			// WHY: Drop the stale listing only after building `children` so siblings named in this answer are not pruned mid-loop.
			if detached {
				self.drop_listing(dir);
			}
			for c in children.iter() {
				self.prune(c.ino);
			}
		}
		(children, keep, held)
	}

	pub fn hold(&self, ino: u64) -> bool {
		if let Some(n) = self.nodes.get(&ino) {
			n.lookups.fetch_add(1, Ordering::Relaxed);
			true
		} else {
			false
		}
	}

	pub fn forget(&mut self, ino: u64, count: u64) -> bool {
		if ino == ROOT {
			return false;
		}
		if let Some(n) = self.nodes.get_mut(&ino) {
			let lookups = n.lookups.get_mut();
			*lookups = lookups.saturating_sub(count);
			let dropped = *lookups == 0;
			self.prune(ino);
			dropped
		} else {
			true
		}
	}

	pub fn invalidate<'a>(&mut self, paths: impl IntoIterator<Item = &'a str>) -> Vec<Inval> {
		self.changes += 1;
		let mut out = Vec::new();
		for path in paths {
			if path.is_empty() {
				self.touch_dir(ROOT);
				if self.dirs.contains_key(&ROOT) {
					self.drop_listing(ROOT);
				}
				out.push(Inval::Inode(ROOT));
				continue;
			}
			if let Some(&ino) = self.by_path.get(path) {
				if let Some(n) = self.nodes.get_mut(&ino) {
					n.attr = None;
					n.dir_gen = self.changes;
				}
				if self.dirs.contains_key(&ino) {
					self.drop_listing(ino);
				}
				out.push(Inval::Inode(ino));
			}
			let (parent_path, name) = split(path);
			if let Some(&parent) = self.by_path.get(parent_path) {
				self.touch_dir(parent);
				if self.dirs.contains_key(&parent) {
					self.drop_listing(parent);
				}
				out.push(Inval::Entry(parent, name.to_string()));
				out.push(Inval::Inode(parent));
			}
		}
		out.dedup();
		out
	}

	fn inos_under(&self, path: &str) -> Vec<u64> {
		let mut out = Vec::new();
		out.extend(self.by_path.get(path));
		let prefix = format!("{path}/");
		for (p, &ino) in self.by_path.range::<str, _>((Bound::Included(prefix.as_str()), Bound::Unbounded)) {
			if !p.starts_with(&prefix) {
				break;
			}
			out.push(ino);
		}
		out
	}

	pub fn drop_listings(&mut self, path: &str) {
		self.changes += 1;
		if path.is_empty() {
			self.resync_gen = self.changes;
			let dirs: Vec<u64> = self.dirs.keys().copied().collect();
			for dir in dirs {
				self.drop_listing(dir);
			}
			return;
		}
		let under = self.inos_under(path);
		for ino in &under {
			self.touch_dir(*ino);
		}
		for dir in under {
			if self.dirs.contains_key(&dir) {
				self.drop_listing(dir);
			}
		}
	}

	pub fn resync(&mut self) -> Vec<Inval> {
		self.changes += 1;
		self.resync_gen = self.changes;
		let dirs: Vec<u64> = self.dirs.keys().copied().collect();
		for dir in dirs {
			self.drop_listing(dir);
		}
		let mut out = Vec::with_capacity(self.nodes.len() * 2);
		for (&ino, node) in self.nodes.iter_mut() {
			if ino == ROOT {
				out.push(Inval::Inode(ROOT));
				continue;
			}
			if node.detached {
				continue;
			}
			node.attr = None;
			out.push(Inval::Inode(ino));
			out.push(Inval::Entry(node.parent, split(&node.path).1.to_string()));
		}
		out
	}

	pub fn add_local(&mut self, dir: u64, name: &str, attr: Attr) -> u64 {
		let attr = Arc::new(attr);
		self.changes += 1;
		self.touch_dir(dir);
		let Some(dir_path) = self.nodes.get(&dir).map(|n| n.path.clone()) else { return 0 };
		let path = join(&dir_path, name);
		if let Some(old) = self.by_path.get(&path).copied() {
			self.remove_here(old);
		}
		if self.dirs.contains_key(&dir) {
			self.drop_listing(dir);
		}
		let ino = self.next_ino;
		self.next_ino += 1;
		self.nodes.insert(
			ino,
			Node {
				path: path.clone(),
				parent: dir,
				attr: Some(Arc::clone(&attr)),
				seen: attr,
				lookups: AtomicU64::new(1),
				listed: false,
				detached: false,
				removed: false,
				cached: false,
				dir_gen: self.changes,
			},
		);
		self.by_path.insert(path, ino);
		ino
	}

	pub fn set_local(&mut self, ino: u64, attr: Attr) {
		let attr = Arc::new(attr);
		self.changes += 1;
		let Some(n) = self.nodes.get_mut(&ino).filter(|n| !n.detached) else { return };
		n.attr = Some(Arc::clone(&attr));
		n.seen = Arc::clone(&attr);
		n.dir_gen = self.changes;
		let parent = n.parent;
		let name = split(&n.path).1.to_string();
		self.touch_dir(parent);
		if let Some(list) = self.dirs.get_mut(&parent) {
			if let Ok(idx) = list.binary_search_by(|c| c.name.as_str().cmp(name.as_str())) {
				if list[idx].ino == ino {
					Arc::make_mut(list)[idx].attr = attr;
				}
			}
		}
	}

	pub fn replaced_local(&mut self, path: &str) {
		self.invalidate([path]);
		for ino in self.inos_under(path) {
			self.remove_here(ino);
		}
	}

	pub fn removed_local(&mut self, path: &str) {
		self.changes += 1;
		for ino in self.inos_under(path) {
			self.touch_dir(ino);
			self.remove_here(ino);
		}
		let (parent_path, name) = split(path);
		let Some(&parent) = self.by_path.get(parent_path) else { return };
		self.touch_dir(parent);
		let Some(list) = self.dirs.get_mut(&parent) else { return };
		let Ok(at) = list.binary_search_by(|c| c.name.as_str().cmp(name)) else { return };
		let gone = Arc::make_mut(list).remove(at);
		if let Some(n) = self.nodes.get_mut(&gone.ino) {
			n.listed = false;
		}
		self.prune(gone.ino);
	}

	pub fn renamed_local(&mut self, from: &str, to: &str, to_dir: u64) {
		if from == to {
			return;
		}
		self.changes += 1;
		self.touch_dir(to_dir);
		let from_parent = self.by_path.get(split(from).0).copied();
		let to_parent = self.by_path.get(split(to).0).copied();
		for old in self.inos_under(to) {
			self.remove_here(old);
		}
		// WHY: Rewrite all descendant paths before dropping parent listings so an unheld parent being pruned never orphans held descendants.
		let moved = self.by_path.get(from).copied();
		for ino in self.inos_under(from) {
			let Some(n) = self.nodes.get_mut(&ino) else { continue };
			let next = format!("{to}{}", &n.path[from.len()..]);
			self.by_path.remove(&n.path);
			n.path = next.clone();
			n.dir_gen = self.changes;
			self.by_path.insert(next, ino);
		}
		if let Some(moved) = moved {
			if let Some(n) = self.nodes.get_mut(&moved) {
				n.parent = to_dir;
				n.listed = false;
			}
		}
		for parent in [from_parent, to_parent, Some(to_dir)].into_iter().flatten() {
			self.touch_dir(parent);
			if self.dirs.contains_key(&parent) {
				self.drop_listing(parent);
			}
		}
	}

	fn remove_here(&mut self, ino: u64) {
		if let Some(n) = self.nodes.get_mut(&ino) {
			n.removed = true;
		}
		self.detach(ino);
	}

	fn detach(&mut self, ino: u64) {
		let Some(n) = self.nodes.get_mut(&ino) else { return };
		n.detached = true;
		n.attr = Some(Arc::clone(&n.seen));
		let path = n.path.clone();
		if self.by_path.get(&path) == Some(&ino) {
			self.by_path.remove(&path);
		}
		if self.dirs.contains_key(&ino) {
			self.drop_listing(ino);
		}
		if let Some(n) = self.nodes.get_mut(&ino) {
			n.listed = false;
		}
		self.prune(ino);
	}

	fn drop_listing(&mut self, dir: u64) {
		let mut pending = Vec::new();
		self.unlist(dir, &mut pending);
		self.prune_all(pending);
	}

	fn prune(&mut self, ino: u64) {
		self.prune_all(vec![ino]);
	}

	fn unlist(&mut self, dir: u64, pending: &mut Vec<u64>) {
		let Some(children) = self.dirs.remove(&dir) else { return };
		for c in children.iter() {
			if let Some(n) = self.nodes.get_mut(&c.ino) {
				n.listed = false;
			}
			pending.push(c.ino);
		}
	}

	// WHY: a list and not recursion, so dropping a deep folder tree cannot overflow the stack.
	fn prune_all(&mut self, mut pending: Vec<u64>) {
		while let Some(ino) = pending.pop() {
			if ino == ROOT {
				continue;
			}
			let Some(n) = self.nodes.get_mut(&ino) else { continue };
			if *n.lookups.get_mut() > 0 || n.listed {
				continue;
			}
			if self.by_path.get(&n.path) == Some(&ino) {
				self.by_path.remove(&n.path);
			}
			self.nodes.remove(&ino);
			self.unlist(ino, &mut pending);
		}
	}

	#[cfg(test)]
	fn lookups(&self, ino: u64) -> u64 {
		self.nodes[&ino].lookups.load(Ordering::Relaxed)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn file(name: &str, size: u64, version: &str) -> Entry {
		Entry { name: name.into(), kind: EntryKind::File, size, mtime_ms: 1, executable: false, version: version.into(), authority: None }
	}
	fn folder(name: &str) -> Entry {
		Entry { name: name.into(), kind: EntryKind::Folder, size: 0, mtime_ms: 1, executable: false, version: "f".into(), authority: None }
	}
	fn ino_of(children: &[Child], name: &str) -> u64 {
		children.iter().find(|c| c.name == name).unwrap().ino
	}

	#[test]
	fn listing_gives_stable_inodes_sorted() {
		let mut t = Tree::new();
		let (kids, kept) = t.install(ROOT, vec![file("b.md", 3, "v1"), folder("a")], t.changes(), true, None);
		assert!(kept);
		assert_eq!(kids.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["a", "b.md"]);
		let b = ino_of(&kids, "b.md");
		let a = ino_of(&kids, "a");
		assert_eq!(t.path(b), Some("b.md"));
		assert_eq!(t.attr(b).unwrap().size, 3);
		assert_eq!(t.listing(ROOT).unwrap().len(), 2);
		let (again, _) = t.install(ROOT, vec![file("b.md", 3, "v1")], t.changes(), true, None);
		assert_eq!(ino_of(&again, "b.md"), b);
		assert!(!t.knows(a));
	}

	#[test]
	fn a_new_version_of_a_file_gets_a_new_inode_and_the_old_one_stays_for_its_holders() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("f", 3, "v1"), folder("d")], t.changes(), true, None);
		let v1 = ino_of(&kids, "f");
		let d = ino_of(&kids, "d");
		t.hold(v1);
		t.hold(d);
		t.invalidate(["f", "d"]);
		let (kids, _) =
			t.install(ROOT, vec![file("f", 9, "v2"), Entry { version: "g".into(), ..folder("d") }], t.changes(), true, None);
		let v2 = ino_of(&kids, "f");
		assert_ne!(v2, v1, "a new version is a new inode");
		assert_eq!(ino_of(&kids, "d"), d, "a folder keeps its inode");
		assert_eq!(t.attr(v1).unwrap().version, "v1", "the old inode keeps its version's attributes");
		assert_eq!(t.attr(v1).unwrap().size, 3);
		assert_eq!(t.attr(v2).unwrap().size, 9);
		let inval = t.invalidate(["f"]);
		assert!(inval.contains(&Inval::Inode(v2)) && !inval.contains(&Inval::Inode(v1)));
		assert_eq!(t.attr(v1).unwrap().version, "v1");
		assert!(t.resync().iter().all(|i| *i != Inval::Inode(v1)));
		assert!(t.attr(v1).is_some(), "a resync keeps a detached version's attributes");
		t.forget(v1, 1);
		assert!(!t.knows(v1));
		let (kids, _) = t.install(ROOT, vec![file("f", 9, "v3")], t.changes(), true, None);
		assert!(!t.knows(v2));
		assert_ne!(ino_of(&kids, "f"), v2);
	}

	#[test]
	fn a_newer_version_seen_before_the_feed_keeps_the_siblings_listed() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("a", 1, "v1"), file("b", 1, "v1"), file("c", 1, "v1")], t.changes(), true, None);
		let (a, c) = (ino_of(&kids, "a"), ino_of(&kids, "c"));
		let (kids, kept) = t.install(ROOT, vec![file("a", 1, "v1"), file("b", 2, "v2"), file("c", 1, "v1")], t.changes(), true, None);
		assert!(kept);
		assert_eq!((ino_of(&kids, "a"), ino_of(&kids, "c")), (a, c));
		for c in t.listing(ROOT).unwrap().iter() {
			assert!(t.attr(c.ino).is_some(), "{} is listed but unknown", c.name);
		}
		let (kids, kept) = t.install(ROOT, vec![file("a", 1, "v1"), file("b", 3, "v3"), file("c", 1, "v1")], t.changes(), false, Some("b"));
		assert!(!kept);
		assert!(t.listing(ROOT).is_none());
		assert!(t.attr(ino_of(&kids, "b")).is_some(), "the entry about to be looked up stays");
	}

	#[test]
	fn a_change_drops_the_path_and_its_parent_listing() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("docs")], t.changes(), true, None);
		let docs = ino_of(&root, "docs");
		t.hold(docs);
		let (kids, _) = t.install(docs, vec![file("a.md", 1, "1"), file("b.md", 1, "1")], t.changes(), true, None);
		let a = ino_of(&kids, "a.md");
		t.hold(a);
		let inval = t.invalidate(["docs/a.md"]);
		assert_eq!(inval, vec![Inval::Inode(a), Inval::Entry(docs, "a.md".into()), Inval::Inode(docs)]);
		assert_eq!(t.attr(a), None, "attributes must be refetched");
		assert!(t.listing(docs).is_none(), "the folder's listing must be refetched");
		assert!(t.listing(ROOT).is_some(), "other listings stay");
		assert!(!t.by_path.contains_key("docs/b.md"));
		assert_eq!(t.path(a), Some("docs/a.md"));
	}

	#[test]
	fn dropping_the_listings_below_a_folder_keeps_what_the_kernel_holds() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("refs"), folder("logs")], t.changes(), true, None);
		let (refs, logs) = (ino_of(&root, "refs"), ino_of(&root, "logs"));
		t.hold(refs);
		t.hold(logs);
		let (kids, _) = t.install(refs, vec![folder("heads"), folder("tags")], t.changes(), true, None);
		let heads = ino_of(&kids, "heads");
		t.hold(heads);
		t.install(heads, vec![file("main", 41, "1"), file("topic", 41, "1")], t.changes(), true, None);
		t.install(logs, vec![folder("refs")], t.changes(), true, None);
		let started = t.changes();
		t.drop_listings("refs");
		assert!(t.listing(refs).is_none() && t.listing(heads).is_none(), "the folder's and those below it go");
		assert!(t.listing(logs).is_some() && t.listing(ROOT).is_some(), "other listings stay");
		assert_eq!(t.path(heads), Some("refs/heads"), "a folder the kernel holds keeps its inode");
		assert!(!t.by_path.contains_key("refs/heads/topic"), "an entry only a dropped listing named goes");
		let (kids, kept) = t.install(heads, vec![file("main", 41, "1")], started, true, None);
		assert!(!kept, "a listing fetched across the drop is not kept");
		assert_eq!(kids.len(), 1);
	}

	#[test]
	fn an_added_path_drops_the_parent_listing_only() {
		let mut t = Tree::new();
		t.install(ROOT, vec![file("x", 1, "1")], t.changes(), true, None);
		let inval = t.invalidate(["new.md"]);
		assert_eq!(inval, vec![Inval::Entry(ROOT, "new.md".into()), Inval::Inode(ROOT)]);
		assert!(t.listing(ROOT).is_none());
	}

	#[test]
	fn a_listing_fetched_across_a_change_is_not_kept() {
		let mut t = Tree::new();
		let started = t.changes();
		t.invalidate(["elsewhere.md"]);
		let (kids, kept) = t.install(ROOT, vec![file("x", 1, "1")], started, true, None);
		assert!(!kept);
		assert_eq!(kids.len(), 1);
		assert!(t.listing(ROOT).is_none());
		assert!(!t.by_path.contains_key("x"));
	}

	#[test]
	fn a_held_entry_outlives_an_unkept_listing() {
		let mut t = Tree::new();
		let started = t.changes();
		t.invalidate(["elsewhere"]);
		let (kids, kept) = t.install(ROOT, vec![file("x", 1, "1"), file("y", 1, "1")], started, true, Some("x"));
		assert!(!kept);
		let x = ino_of(&kids, "x");
		assert!(t.knows(x), "the kernel is about to hold it");
		assert!(!t.knows(ino_of(&kids, "y")));
		assert_eq!(t.attr(x), None, "attributes fetched across a change are not trusted");
		let (kids, kept) = t.install(ROOT, vec![file("x", 1, "1")], t.changes(), true, Some("x"));
		assert!(kept);
		assert_eq!(ino_of(&kids, "x"), x);
		assert_eq!(t.lookups(x), 2);
		assert_eq!(t.attr(x).unwrap().size, 1);
	}

	#[test]
	fn not_keeping_is_respected() {
		let mut t = Tree::new();
		let (_, kept) = t.install(ROOT, vec![file("x", 1, "1")], t.changes(), false, None);
		assert!(!kept);
		assert!(t.listing(ROOT).is_none());
	}

	#[test]
	fn forget_removes_unlisted_nodes() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("x", 1, "1")], t.changes(), true, None);
		let x = ino_of(&kids, "x");
		t.hold(x);
		t.hold(x);
		t.forget(x, 1);
		assert_eq!(t.lookups(x), 1);
		t.forget(x, 1);
		assert!(t.knows(x), "still named by the root listing");
		t.invalidate(["other"]);
		assert!(!t.knows(x), "listing dropped and no lookups left");
		t.forget(ROOT, 100);
		assert!(t.knows(ROOT));
	}

	#[test]
	fn a_new_inode_after_a_path_is_pruned() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("x", 1, "1")], t.changes(), true, None);
		let old = ino_of(&kids, "x");
		t.invalidate(["x"]);
		let (kids, _) = t.install(ROOT, vec![file("x", 1, "1")], t.changes(), true, None);
		assert_ne!(ino_of(&kids, "x"), old, "inode numbers are never reused");
	}

	#[test]
	fn resync_drops_everything_but_keeps_held_inodes() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("d"), file("f", 1, "1")], t.changes(), true, None);
		let d = ino_of(&root, "d");
		let f = ino_of(&root, "f");
		t.hold(d);
		t.install(d, vec![file("g", 1, "1")], t.changes(), true, None);
		let inval = t.resync();
		assert!(t.listing(ROOT).is_none() && t.listing(d).is_none());
		assert!(t.knows(d) && !t.knows(f));
		assert_eq!(t.attr(d), None);
		assert_eq!(t.attr(ROOT).as_deref(), Some(&Attr::root()));
		assert!(inval.contains(&Inval::Inode(ROOT)));
		assert!(inval.contains(&Inval::Inode(d)));
		assert!(inval.contains(&Inval::Entry(ROOT, "d".into())));
		assert_eq!(t.known(), 2);
	}

	#[test]
	fn a_removed_folder_drops_its_listing() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("d")], t.changes(), true, None);
		let d = ino_of(&root, "d");
		t.hold(d);
		t.install(d, vec![file("g", 1, "1")], t.changes(), true, None);
		t.invalidate(["d"]);
		assert!(t.listing(d).is_none());
		assert!(!t.by_path.contains_key("d/g"));
	}

	#[test]
	fn this_programs_own_changes_keep_their_inodes() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("d"), file("f", 1, "v1")], t.changes(), true, None);
		let (d, f) = (ino_of(&root, "d"), ino_of(&root, "f"));
		t.hold(d);
		t.hold(f);
		let new = Attr { kind: EntryKind::File, size: 0, mtime_ms: 5, executable: false, version: "p0".into(), authority: None };
		let n = t.add_local(d, "new.md", new);
		assert_eq!(t.path(n), Some("d/new.md"));
		t.set_local(n, Attr { size: 3, version: "p1".into(), ..Attr::clone(&t.attr(n).unwrap()) });
		let (kids, _) = t.install(d, vec![file("new.md", 3, "p1")], t.changes(), true, Some("new.md"));
		assert_eq!(ino_of(&kids, "new.md"), n);
		t.set_local(n, Attr { size: 9, version: "p2".into(), ..Attr::clone(&t.attr(n).unwrap()) });
		let list = t.listing(d).unwrap();
		let listed = list.iter().find(|c| c.ino == n).unwrap();
		assert_eq!((listed.attr.size, listed.attr.version.as_str()), (9, "p2"));
		t.renamed_local("d/new.md", "f", ROOT);
		assert_eq!(t.path(n), Some("f"));
		assert_eq!(t.attr(f).unwrap().version, "v1");
		let (kids, _) = t.install(ROOT, vec![folder("d"), file("f", 9, "p2")], t.changes(), true, Some("f"));
		assert_eq!(ino_of(&kids, "f"), n);
		let (kids, _) = t.install(d, vec![file("x", 1, "1")], t.changes(), true, Some("x"));
		let x = ino_of(&kids, "x");
		t.renamed_local("d", "e", ROOT);
		assert_eq!((t.path(d), t.path(x)), (Some("e"), Some("e/x")));
		t.removed_local("e");
		assert!(!t.by_path.contains_key("e") && !t.by_path.contains_key("e/x"));
		assert_eq!(t.attr(x).unwrap().version, "1");
		assert!(t.removed_here(x) && t.removed_here(f) && !t.removed_here(n));
		t.moved_to_cache(x);
		assert!(t.in_cache(x) && !t.in_cache(f) && !t.in_cache(d));
		let (kids, _) = t.install(ROOT, vec![file("f", 9, "p3")], t.changes(), true, Some("f"));
		assert_ne!(ino_of(&kids, "f"), n);
		assert!(!t.current(n) && !t.removed_here(n));
	}

	#[test]
	fn a_delete_keeps_the_rest_of_the_listing() {
		let mut t = Tree::new();
		let entries = vec![file("a", 1, "1"), folder("b"), file("c", 3, "3")];
		let (kids, _) = t.install(ROOT, entries.clone(), t.changes(), true, Some("c"));
		let (a, b, c) = (ino_of(&kids, "a"), ino_of(&kids, "b"), ino_of(&kids, "c"));
		t.install(b, vec![file("under", 1, "1")], t.changes(), true, None);
		let started = t.changes();
		t.removed_local("a");
		t.removed_local("b");
		t.removed_local("c");
		assert!(t.listing(ROOT).unwrap().is_empty());
		assert!(!t.knows(a) && !t.knows(b) && t.removed_here(c));
		assert_eq!(t.known(), 2);
		let (_, kept) = t.install(ROOT, entries, started, true, None);
		assert!(!kept, "a listing read before the deletes must not bring the names back");
		t.removed_local("not/known");
		t.forget(c, 1);
		assert_eq!(t.known(), 1);
	}

	#[test]
	fn a_replaced_path_is_listed_again() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("a", 1, "1")], t.changes(), true, Some("a"));
		let a = ino_of(&kids, "a");
		t.replaced_local("a");
		assert!(t.listing(ROOT).is_none() && t.removed_here(a));
	}

	#[test]
	fn duplicate_names_in_one_listing_collapse_without_leaking_hold_count() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("x", 1, "1"), file("x", 1, "1")], t.changes(), true, Some("x"));
		assert_eq!(kids.len(), 1);
		let x = ino_of(&kids, "x");
		assert_eq!(t.lookups(x), 1);
		assert!(t.forget(x, 1));
	}

	#[test]
	fn renaming_unheld_listed_parent_rewrites_held_descendant_and_self_rename_is_noop() {
		let mut t = Tree::new();
		let (root, _) = t.install(ROOT, vec![folder("dir"), file("stay", 2, "v1")], t.changes(), true, None);
		let dir = ino_of(&root, "dir");
		let stay = ino_of(&root, "stay");
		t.hold(stay);
		let (sub_kids, _) = t.install(dir, vec![folder("sub")], t.changes(), true, None);
		let sub = ino_of(&sub_kids, "sub");
		let (leaf_kids, _) = t.install(sub, vec![file("open.txt", 4, "v1")], t.changes(), true, Some("open.txt"));
		let leaf = ino_of(&leaf_kids, "open.txt");
		assert_eq!(t.lookups(dir), 0);
		assert_eq!(t.lookups(sub), 0);
		assert_eq!(t.lookups(leaf), 1);

		t.renamed_local("dir", "moved", ROOT);
		assert_eq!(t.path(leaf), Some("moved/sub/open.txt"));
		assert!(t.current(leaf));
		assert!(!t.by_path.contains_key("dir/sub/open.txt"));
		assert_eq!(t.by_path.get("moved/sub/open.txt"), Some(&leaf));

		t.renamed_local("stay", "stay", ROOT);
		assert_eq!(t.path(stay), Some("stay"));
		assert!(t.current(stay));
		assert!(!t.removed_here(stay));
	}

	#[test]
	fn arc_listing_find_child_and_btree_prefix_ops() {
		let mut t = Tree::new();
		let entries: Vec<Entry> = (0..64).map(|i| file(&format!("f{i:03}.txt"), i, &format!("v{i}"))).collect();
		let (kids, kept) = t.install(ROOT, entries, t.changes(), true, Some("f032.txt"));
		assert!(kept);
		let cached = t.listing(ROOT).unwrap();
		assert!(Arc::ptr_eq(&kids, &cached));
		let target = find_child(&cached, "f032.txt").unwrap();
		assert_eq!(target.attr.size, 32);
		assert!(find_child(&cached, "missing.txt").is_none());
		t.set_local(target.ino, Attr { size: 99, version: "v99".into(), ..Attr::clone(&target.attr) });
		assert_eq!(find_child(&cached, "f032.txt").unwrap().attr.size, 32);
		assert_eq!(find_child(&t.listing(ROOT).unwrap(), "f032.txt").unwrap().attr.size, 99);
		let (dirs, _) = t.install(ROOT, vec![folder("a"), folder("a-other")], t.changes(), true, None);
		let a = find_child(&dirs, "a").unwrap().ino;
		let a_other = find_child(&dirs, "a-other").unwrap().ino;
		t.install(a, vec![file("x", 1, "1")], t.changes(), true, None);
		t.install(a_other, vec![file("y", 1, "1")], t.changes(), true, None);
		t.drop_listings("a");
		assert!(t.listing(a).is_none());
		assert!(t.listing(a_other).is_some());
	}

	#[test]
	fn unrelated_directory_change_does_not_discard_inflight_listing() {
		let mut t = Tree::new();
		let (dirs, _) = t.install(ROOT, vec![folder("alpha"), folder("beta")], t.changes(), true, None);
		let alpha = ino_of(&dirs, "alpha");
		let beta = ino_of(&dirs, "beta");
		t.hold(alpha);
		t.hold(beta);
		let started = t.changes();
		let new_attr = Attr { kind: EntryKind::File, size: 1, mtime_ms: 1, executable: false, version: "v1".into(), authority: None };
		let _ = t.add_local(beta, "b.txt", new_attr);
		let (kids, kept) = t.install(alpha, vec![file("a.txt", 2, "v2")], started, true, None);
		assert!(kept);
		assert_eq!(kids.len(), 1);
		assert!(t.listing(alpha).is_some());

		let started_resync = t.changes();
		t.resync();
		let (_, kept_after_resync) = t.install(alpha, vec![file("a.txt", 2, "v2")], started_resync, true, None);
		assert!(!kept_after_resync);
	}

	#[test]
	fn hold_returns_false_for_pruned_node_and_install_dir_holds_unkept_children() {
		let mut t = Tree::new();
		let (kids, _) = t.install(ROOT, vec![file("a.txt", 1, "v1")], t.changes(), true, None);
		let a = ino_of(&kids, "a.txt");
		assert!(t.hold(a));
		assert!(t.hold(a));
		assert!(!t.forget(a, 1));
		assert!(t.forget(a, 1));
		t.drop_listings("");
		assert!(!t.hold(a));

		let (kids2, kept2, held2) = t.install_dir(ROOT, vec![file("b.txt", 2, "v2")], t.changes(), false);
		assert!(!kept2);
		let b = ino_of(&kids2, "b.txt");
		assert_eq!(held2, vec![b]);
		assert!(t.hold(b));
		assert!(!t.forget(b, 1));
		assert!(t.forget(b, 1));
		assert!(!t.hold(b));
		assert!(!t.forget(ROOT, 1));
	}

	#[test]
	fn a_deep_tree_of_listings_goes_without_recursion() {
		let drop_deep_tree = || {
			let mut t = Tree::new();
			let mut dir = ROOT;
			for _ in 0..2_000 {
				let (kids, _) = t.install(dir, vec![folder("d")], t.changes(), true, None);
				dir = kids[0].ino;
			}
			assert_eq!(t.known(), 2_001);
			t.invalidate([""]);
			assert_eq!(t.known(), 1);
		};
		std::thread::Builder::new().stack_size(64 * 1024).spawn(drop_deep_tree).unwrap().join().unwrap();
	}

	#[test]
	fn an_unchanged_entry_shares_its_attributes_across_listings() {
		let mut t = Tree::new();
		let (first, _) = t.install(ROOT, vec![file("a", 1, "v1")], t.changes(), true, None);
		let (again, _) = t.install(ROOT, vec![file("a", 1, "v1")], t.changes(), true, None);
		assert!(Arc::ptr_eq(&first[0].attr, &again[0].attr));
		assert!(Arc::ptr_eq(&first[0].attr, &t.attr(first[0].ino).unwrap()));
	}
}
