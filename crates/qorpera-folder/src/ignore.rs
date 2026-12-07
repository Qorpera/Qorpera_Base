pub const MAX_FILE: usize = 100 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Patterns {
	patterns: Vec<Pattern>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Pattern {
	text: Vec<u8>,
	literal: usize,
	negative: bool,
	folder_only: bool,
	name_only: bool,
	ends_with: bool,
}

impl Patterns {
	pub fn parse(text: &[u8]) -> Patterns {
		if text.len() >= MAX_FILE {
			return Patterns::default();
		}
		let text = text.strip_prefix(b"\xef\xbb\xbf").unwrap_or(text);
		let mut patterns = Vec::new();
		let mut start = 0;
		loop {
			let end = memchr::memchr(b'\n', &text[start..]).map_or(text.len(), |i| start + i);
			let line = &text[start..end];
			if !matches!(line.first(), None | Some(b'#')) {
				let line = line.strip_suffix(b"\r").unwrap_or(line);
				let line = match memchr::memchr(0, line) {
					Some(nul) => &line[..nul],
					None => line,
				};
				patterns.push(Pattern::new(trim_trailing_spaces(line)));
			}
			if end == text.len() {
				break;
			}
			start = end + 1;
		}
		Patterns { patterns }
	}

	pub fn decide(&self, path: &str, folder: bool) -> Option<bool> {
		let path = path.as_bytes();
		if path.is_empty() {
			return None;
		}
		let name = match memchr::memrchr(b'/', path) {
			Some(pos) => &path[pos + 1..],
			None => path,
		};
		self.patterns.iter().rev().find(|pattern| pattern.matches(path, name, folder)).map(|pattern| !pattern.negative)
	}
}

pub fn ignored<P: std::ops::Deref<Target = Patterns>>(
	path: &str,
	folder: bool,
	mut gitignore: impl FnMut(&str) -> Option<P>,
	exclude: Option<&Patterns>,
) -> bool {
	if path.is_empty() {
		return false;
	}
	let mut files = Vec::new();
	if let Some(file) = gitignore("") {
		files.push((0, file));
	}
	for (end, _) in path.match_indices('/') {
		let dir = &path[..end];
		if decided(dir, true, &files, exclude) == Some(true) {
			return true;
		}
		if let Some(file) = gitignore(dir) {
			files.push((end + 1, file));
		}
	}
	decided(path, folder, &files, exclude) == Some(true)
}

fn decided<P: std::ops::Deref<Target = Patterns>>(
	path: &str,
	folder: bool,
	files: &[(usize, P)],
	exclude: Option<&Patterns>,
) -> Option<bool> {
	files
		.iter()
		.rev()
		.find_map(|(start, file)| file.decide(path.get(*start..)?, folder))
		.or_else(|| exclude?.decide(path, folder))
}

impl Pattern {
	fn new(line: &[u8]) -> Pattern {
		let (negative, line) = match line.strip_prefix(b"!") {
			Some(rest) => (true, rest),
			None => (false, line),
		};
		let (folder_only, text) = match line.strip_suffix(b"/") {
			Some(text) => (true, text),
			None => (false, line),
		};
		let ends_with = match text.split_first() {
			Some((b'*', rest)) => simple_length(rest) == rest.len(),
			_ => false,
		};
		Pattern {
			literal: simple_length(text),
			name_only: memchr::memchr(b'/', text).is_none(),
			ends_with,
			text: text.to_vec(),
			negative,
			folder_only,
		}
	}

	fn matches(&self, path: &[u8], name: &[u8], folder: bool) -> bool {
		if self.folder_only && !folder {
			return false;
		}
		let matched = if self.name_only { self.matches_name(name) } else { self.matches_path(path) };
		matched.unwrap_or(self.negative)
	}

	fn matches_name(&self, name: &[u8]) -> Option<bool> {
		if self.literal == self.text.len() {
			Some(name == self.text.as_slice())
		} else if self.ends_with {
			Some(self.text.get(1..).is_some_and(|rest| name.ends_with(rest)))
		} else {
			wildmatch(&self.text, name, false)
		}
	}

	fn matches_path(&self, path: &[u8]) -> Option<bool> {
		let (mut pattern, literal) = match self.text.strip_prefix(b"/") {
			Some(rest) => (rest, self.literal.saturating_sub(1)),
			None => (self.text.as_slice(), self.literal),
		};
		let mut path = path;
		if path.is_empty() {
			return Some(false);
		}
		if literal > 0 {
			if literal > path.len() || pattern.get(..literal) != path.get(..literal) {
				return Some(false);
			}
			if pattern.len() == literal && path.len() == literal {
				return Some(true);
			}
			// WHY: Keep the last byte of the literal prefix so wildmatch sees leading `/` boundaries as git does.
			pattern = rest(pattern, literal - 1);
			path = rest(path, literal - 1);
		}
		wildmatch(pattern, path, true)
	}
}

fn trim_trailing_spaces(line: &[u8]) -> &[u8] {
	let mut last_space = None;
	let mut at = 0;
	while at < line.len() {
		match line[at] {
			b' ' => {
				last_space = last_space.or(Some(at));
			}
			b'\\' => {
				at += 1;
				if at == line.len() {
					return line;
				}
				last_space = None;
			}
			_ => last_space = None,
		}
		at += 1;
	}
	match last_space {
		Some(end) => &line[..end],
		None => line,
	}
}

fn simple_length(text: &[u8]) -> usize {
	text.iter().position(|&byte| is_glob_special(byte)).unwrap_or(text.len())
}

fn is_glob_special(byte: u8) -> bool {
	matches!(byte, b'*' | b'?' | b'[' | b'\\')
}

fn byte(text: &[u8], at: usize) -> u8 {
	text.get(at).copied().unwrap_or(0)
}

fn rest(text: &[u8], at: usize) -> &[u8] {
	text.get(at..).unwrap_or_default()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wild {
	Match,
	NoMatch,
	AbortAll,
	AbortToStarStar,
	GivenUp,
}

// WHY: Cap recursion depth and call count so pathological `**/` patterns cannot blow the mount stack or stall FUSE.
const MAX_DEPTH: usize = 256;
const MAX_CALLS: usize = 1 << 16;

fn wildmatch(pattern: &[u8], text: &[u8], pathname: bool) -> Option<bool> {
	match dowild(pattern, text, pathname, 0, &mut 0) {
		Wild::GivenUp => None,
		matched => Some(matched == Wild::Match),
	}
}

fn dowild(pattern: &[u8], text: &[u8], pathname: bool, depth: usize, calls: &mut usize) -> Wild {
	*calls += 1;
	if depth >= MAX_DEPTH || *calls > MAX_CALLS {
		return Wild::GivenUp;
	}
	let mut p = 0;
	let mut t = 0;
	while byte(pattern, p) != 0 {
		let p_ch = byte(pattern, p);
		let mut t_ch = byte(text, t);
		if t_ch == 0 && p_ch != b'*' {
			return Wild::AbortAll;
		}
		match p_ch {
			b'\\' => {
				p += 1;
				if t_ch != byte(pattern, p) {
					return Wild::NoMatch;
				}
			}
			b'?' => {
				if pathname && t_ch == b'/' {
					return Wild::NoMatch;
				}
			}
			b'*' => {
				p += 1;
				let match_slash = if byte(pattern, p) == b'*' {
					let prev_p = p;
					while byte(pattern, p) == b'*' {
						p += 1;
					}
					let after = byte(pattern, p);
					if !pathname {
						true
					} else if (prev_p < 2 || byte(pattern, prev_p - 2) == b'/')
						&& (after == 0 || after == b'/' || (after == b'\\' && byte(pattern, p + 1) == b'/'))
					{
						if after == b'/' {
							let matched = dowild(rest(pattern, p + 1), rest(text, t), pathname, depth + 1, calls);
							if matched == Wild::Match || matched == Wild::GivenUp {
								return matched;
							}
						}
						true
					} else {
						false
					}
				} else {
					!pathname
				};
				if byte(pattern, p) == 0 {
					if !match_slash && memchr::memchr(b'/', rest(text, t)).is_some() {
						return Wild::AbortToStarStar;
					}
					return Wild::Match;
				}
				if !match_slash && byte(pattern, p) == b'/' {
					match memchr::memchr(b'/', rest(text, t)) {
						Some(slash) => t += slash,
						None => return Wild::AbortAll,
					}
				} else {
					while t_ch != 0 {
						if !is_glob_special(byte(pattern, p)) {
							let literal = byte(pattern, p);
							loop {
								t_ch = byte(text, t);
								if t_ch == 0 || (!match_slash && t_ch == b'/') || t_ch == literal {
									break;
								}
								t += 1;
							}
							if t_ch != literal {
								return if match_slash { Wild::AbortAll } else { Wild::AbortToStarStar };
							}
						}
						let matched = dowild(rest(pattern, p), rest(text, t), pathname, depth + 1, calls);
						if matched != Wild::NoMatch {
							if !match_slash || matched != Wild::AbortToStarStar {
								return matched;
							}
						} else if !match_slash && t_ch == b'/' {
							return Wild::AbortToStarStar;
						}
						t += 1;
						t_ch = byte(text, t);
					}
					return Wild::AbortAll;
				}
			}
			b'[' => {
				p += 1;
				let mut p_ch = byte(pattern, p);
				if p_ch == b'^' {
					p_ch = b'!';
				}
				let negated = p_ch == b'!';
				if negated {
					p += 1;
					p_ch = byte(pattern, p);
				}
				let mut prev_ch = 0;
				let mut matched = false;
				loop {
					if p_ch == 0 {
						return Wild::AbortAll;
					}
					if p_ch == b'\\' {
						p += 1;
						p_ch = byte(pattern, p);
						if p_ch == 0 {
							return Wild::AbortAll;
						}
						matched |= t_ch == p_ch;
					} else if p_ch == b'-' && prev_ch != 0 && !matches!(byte(pattern, p + 1), 0 | b']') {
						p += 1;
						p_ch = byte(pattern, p);
						if p_ch == b'\\' {
							p += 1;
							p_ch = byte(pattern, p);
							if p_ch == 0 {
								return Wild::AbortAll;
							}
						}
						matched |= (prev_ch..=p_ch).contains(&t_ch);
						p_ch = 0;
					} else if p_ch == b'[' && byte(pattern, p + 1) == b':' {
						p += 2;
						let start = p;
						while byte(pattern, p) != 0 && byte(pattern, p) != b']' {
							p += 1;
						}
						if byte(pattern, p) == 0 {
							return Wild::AbortAll;
						}
						if p == start || byte(pattern, p - 1) != b':' {
							p = start - 2;
							p_ch = b'[';
							matched |= t_ch == p_ch;
						} else {
							match class(&pattern[start..p - 1], t_ch) {
								Some(member) => matched |= member,
								None => return Wild::AbortAll,
							}
							p_ch = 0;
						}
					} else {
						matched |= t_ch == p_ch;
					}
					prev_ch = p_ch;
					p += 1;
					p_ch = byte(pattern, p);
					if p_ch == b']' {
						break;
					}
				}
				if matched == negated || (pathname && t_ch == b'/') {
					return Wild::NoMatch;
				}
			}
			_ => {
				if t_ch != p_ch {
					return Wild::NoMatch;
				}
			}
		}
		p += 1;
		t += 1;
	}
	if byte(text, t) == 0 {
		Wild::Match
	} else {
		Wild::NoMatch
	}
}

fn class(name: &[u8], byte: u8) -> Option<bool> {
	Some(match name {
		b"alnum" => byte.is_ascii_alphanumeric(),
		b"alpha" => byte.is_ascii_alphabetic(),
		b"blank" => byte == b' ' || byte == b'\t',
		b"cntrl" => byte.is_ascii_control(),
		b"digit" => byte.is_ascii_digit(),
		b"graph" => byte.is_ascii_graphic(),
		b"lower" => byte.is_ascii_lowercase(),
		b"print" => (0x20..=0x7e).contains(&byte),
		b"punct" => byte.is_ascii_punctuation(),
		b"space" => matches!(byte, b' ' | b'\t' | b'\n' | b'\r'),
		b"upper" => byte.is_ascii_uppercase(),
		b"xdigit" => byte.is_ascii_hexdigit(),
		_ => return None,
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::collections::HashMap;

	const EXCLUDE: &str = "info/exclude";
	const FILE: bool = false;
	const DIR: bool = true;

	type Case = (&'static [(&'static str, &'static str)], &'static str, bool, bool);

	const CASES: &[Case] = &[
		(&[("", "*.o")], "a.o", FILE, true),
		(&[("", "*.o")], "src/a.o", FILE, true),
		(&[("", "*.o")], "a.c", FILE, false),
		(&[("", "*.o")], "a.o", DIR, true),
		(&[("", "# a comment\n")], "# a comment", FILE, false),
		(&[("", "#hash")], "#hash", FILE, false),
		(&[("", "\\#hash")], "#hash", FILE, true),
		(&[("", " #hash")], " #hash", FILE, true),
		(&[("", "foo   ")], "foo", FILE, true),
		(&[("", "foo   ")], "foo   ", FILE, false),
		(&[("", "foo\\ ")], "foo ", FILE, true),
		(&[("", "foo\\ ")], "foo", FILE, false),
		(&[("", "foo\\  ")], "foo ", FILE, true),
		(&[("", "foo\\\\ ")], "foo\\", FILE, true),
		(&[("", "foo\t")], "foo", FILE, false),
		(&[("", "foo\t")], "foo\t", FILE, true),
		(&[("", "foo \t")], "foo \t", FILE, true),
		(&[("", "   ")], "   ", FILE, false),
		(&[("", "foo\r\nbar\r\n")], "foo", FILE, true),
		(&[("", "foo\r\nbar\r\n")], "bar", FILE, true),
		(&[("", "foo\r\nbar\r\n")], "foo\r", FILE, false),
		(&[("", "foo\r")], "foo", FILE, true),
		(&[("", "a\nfoo")], "foo", FILE, true),
		(&[("", "\u{feff}foo\n")], "foo", FILE, true),
		(&[("", "\u{feff}#x\n")], "\u{feff}#x", FILE, false),
		(&[("", "a\n\u{feff}foo\n")], "\u{feff}foo", FILE, true),
		(&[("", "a\n\u{feff}foo\n")], "foo", FILE, false),
		(&[("", "foo\0bar")], "foo", FILE, true),
		(&[("", "foo\0bar")], "foobar", FILE, false),
		(&[("", "\\!important!.txt")], "!important!.txt", FILE, true),
		(&[("", "!foo")], "foo", FILE, false),
		(&[("", "!\n")], "!", FILE, false),
		(&[("", "\\!")], "!", FILE, true),
		(&[("", "*.log\n!keep.log")], "keep.log", FILE, false),
		(&[("", "*.log\n!keep.log")], "a/keep.log", FILE, false),
		(&[("", "*.log\n!keep.log")], "other.log", FILE, true),
		(&[("", "!keep.log\n*.log")], "keep.log", FILE, true),
		(&[("", "build/")], "build", DIR, true),
		(&[("", "build/")], "build", FILE, false),
		(&[("", "build/")], "build/x", FILE, true),
		(&[("", "build/")], "a/build", DIR, true),
		(&[("", "build/")], "a/build", FILE, false),
		(&[("", "doc/frotz/")], "doc/frotz", DIR, true),
		(&[("", "doc/frotz/")], "a/doc/frotz", DIR, false),
		(&[("", "frotz/")], "a/frotz", DIR, true),
		(&[("", "a/b/")], "a/b", DIR, true),
		(&[("", "a/b/")], "a/b", FILE, false),
		(&[("", "a/b/")], "x/a/b", DIR, false),
		(&[("", "build/\n!build/keep")], "build/keep", FILE, true),
		(&[("", "build/*\n!build/keep")], "build/keep", FILE, false),
		(&[("", "build/*\n!build/keep")], "build/other", FILE, true),
		(&[("", "/*\n!/foo")], "foo/bar", FILE, false),
		(&[("", "/*\n!/foo")], "bar", FILE, true),
		(&[("", "*\n!*/\n!*.c")], "a/b.c", FILE, false),
		(&[("", "*\n!*/\n!*.c")], "a/b.h", FILE, true),
		(&[("", "*\n!keep/")], "keep", DIR, false),
		(&[("", "*\n!keep/")], "keep/x", FILE, true),
		(&[("", "*/")], "a", DIR, true),
		(&[("", "*/")], "a", FILE, false),
		(&[("", "*/")], "a/b", FILE, true),
		(&[("", "*.txt/")], "x.txt", FILE, false),
		(&[("", "*.txt/")], "x.txt", DIR, true),
		(&[("", "a/\n!a/")], "a/x", FILE, false),
		(&[("", "/foo")], "foo", FILE, true),
		(&[("", "/foo")], "a/foo", FILE, false),
		(&[("", "a/foo")], "a/foo", FILE, true),
		(&[("", "a/foo")], "b/a/foo", FILE, false),
		(&[("", "foo")], "a/b/foo", FILE, true),
		(&[("", "b/c")], "a/b/c", FILE, false),
		(&[("a", "b/c")], "a/b/c", FILE, true),
		(&[("sub", "/x")], "sub/x", FILE, true),
		(&[("sub", "/x")], "sub/y/x", FILE, false),
		(&[("sub", "/x")], "x", FILE, false),
		(&[("sub", "x")], "sub/y/x", FILE, true),
		(&[("sub", "y/x")], "sub/y/x", FILE, true),
		(&[("sub", "y/x")], "sub/z/y/x", FILE, false),
		(&[("sub", "y/")], "sub/z/y", DIR, true),
		(&[(EXCLUDE, "/top")], "top", FILE, true),
		(&[(EXCLUDE, "/top")], "a/top", FILE, false),
		(&[(EXCLUDE, "a/b")], "a/b", FILE, true),
		(&[(EXCLUDE, "a")], "a/b/c", FILE, true),
		(&[(EXCLUDE, "*.tmp")], "a/b.tmp", FILE, true),
		(&[("", "*.log"), ("sub", "!keep.log")], "sub/keep.log", FILE, false),
		(&[("", "*.log"), ("sub", "!keep.log")], "keep.log", FILE, true),
		(&[("", "*.log"), ("sub", "!keep.log")], "sub/other.log", FILE, true),
		(&[(EXCLUDE, "*.log"), ("", "!keep.log")], "keep.log", FILE, false),
		(&[(EXCLUDE, "!x"), ("", "x")], "x", FILE, true),
		(&[("", "!x"), (EXCLUDE, "x")], "x", FILE, false),
		(&[(EXCLUDE, "*.log"), ("", "!*.log"), ("sub", "*.log")], "sub/a.log", FILE, true),
		(&[(EXCLUDE, "*.log"), ("", "!*.log"), ("sub", "*.log")], "a.log", FILE, false),
		(&[(EXCLUDE, "*.log"), ("", "!a.log"), ("sub", "!b.log")], "sub/c.log", FILE, true),
		(&[(EXCLUDE, "*.log"), ("", "!a.log"), ("sub", "!b.log")], "sub/b.log", FILE, false),
		(&[(EXCLUDE, "*.log"), ("", "!a.log"), ("sub", "!b.log")], "sub/a.log", FILE, false),
		(&[("", "x"), ("a", "!x"), ("a/b", "x")], "a/b/x", FILE, true),
		(&[("", "x"), ("a", "!x"), ("a/b", "x")], "a/x", FILE, false),
		(&[("", "x"), ("a", "!x"), ("a/b", "x")], "x", FILE, true),
		(&[("", "build/"), ("build", "!keep")], "build/keep", FILE, true),
		(&[(EXCLUDE, "vendor/"), ("vendor", "!*")], "vendor/a", FILE, true),
		(&[("", "!*.txt"), ("a", "b/")], "a/b/c.txt", FILE, true),
		(&[("", "b/"), ("a", "!b/")], "a/b/c", FILE, false),
		(&[("", "**/foo")], "foo", FILE, true),
		(&[("", "**/foo")], "a/b/foo", FILE, true),
		(&[("", "**/foo")], "afoo", FILE, false),
		(&[("", "**/foo")], "a/foo/x", FILE, true),
		(&[("", "**/foo/bar")], "x/foo/bar", FILE, true),
		(&[("", "**/foo/bar")], "foo/bar", FILE, true),
		(&[("", "**/foo/bar")], "foo/x/bar", FILE, false),
		(&[("", "abc/**")], "abc/x", FILE, true),
		(&[("", "abc/**")], "abc/x/y", FILE, true),
		(&[("", "abc/**")], "abc", DIR, false),
		(&[("", "a/**/b")], "a/b", FILE, true),
		(&[("", "a/**/b")], "a/x/b", FILE, true),
		(&[("", "a/**/b")], "a/x/y/b", FILE, true),
		(&[("", "a/**/b")], "a/xb", FILE, false),
		(&[("", "a**b")], "axyb", FILE, true),
		(&[("", "a**b")], "ax/yb", FILE, false),
		(&[("", "**foo")], "xfoo", FILE, true),
		(&[("", "**foo")], "a/xfoo", FILE, true),
		(&[("", "**foo")], "foo", FILE, true),
		(&[("", "**foo")], "foox", FILE, false),
		(&[("", "**")], "a", FILE, true),
		(&[("", "**")], "a/b", FILE, true),
		(&[("", "/**")], "a", FILE, true),
		(&[("", "**/")], "a", DIR, true),
		(&[("", "**/")], "a", FILE, false),
		(&[("", "**/")], "a/b", FILE, true),
		(&[("", "a/**/")], "a", DIR, false),
		(&[("", "a/**/")], "a/b", DIR, true),
		(&[("", "a/**/")], "a/b", FILE, false),
		(&[("", "a/**/")], "a/b/c", FILE, true),
		(&[("", "a/**\\/b")], "a/x/b", FILE, true),
		(&[("", "a/**\\/b")], "a/x/y/b", FILE, true),
		(&[("", "a/**\\/b")], "a/b", FILE, false),
		(&[("", "a/***/b")], "a/b", FILE, true),
		(&[("", "a/***/b")], "a/x/y/b", FILE, true),
		(&[("", "foo**/bar")], "foox/bar", FILE, true),
		(&[("", "foo**/bar")], "foo/bar", FILE, true),
		(&[("", "foo**/bar")], "foox/y/bar", FILE, false),
		(&[("", "a/**b")], "a/xb", FILE, true),
		(&[("", "a/**b")], "a/b", FILE, true),
		(&[("", "a/**b")], "a/x/yb", FILE, false),
		(&[("", "**foo/bar")], "xfoo/bar", FILE, true),
		(&[("", "**foo/bar")], "foo/bar", FILE, true),
		(&[("", "**foo/bar")], "a/xfoo/bar", FILE, false),
		(&[("", "?.c")], "a.c", FILE, true),
		(&[("", "?.c")], "ab.c", FILE, false),
		(&[("", "*.[oa]")], "x.o", FILE, true),
		(&[("", "*.[oa]")], "x.a", FILE, true),
		(&[("", "*.[oa]")], "x.c", FILE, false),
		(&[("", "[a-c]x")], "bx", FILE, true),
		(&[("", "[a-c]x")], "dx", FILE, false),
		(&[("", "[!a-c]x")], "dx", FILE, true),
		(&[("", "[!a-c]x")], "bx", FILE, false),
		(&[("", "[^a-c]x")], "dx", FILE, true),
		(&[("", "[^a-c]x")], "bx", FILE, false),
		(&[("", "[]]x")], "]x", FILE, true),
		(&[("", "[]]x")], "ax", FILE, false),
		(&[("", "[!]]x")], "ax", FILE, true),
		(&[("", "[!]]x")], "]x", FILE, false),
		(&[("", "[a-]x")], "-x", FILE, true),
		(&[("", "[a-]x")], "ax", FILE, true),
		(&[("", "[a-]x")], "bx", FILE, false),
		(&[("", "[\\]]x")], "]x", FILE, true),
		(&[("", "[\\]]x")], "\\x", FILE, false),
		(&[("", "x[[:alnum:]]y")], "x7y", FILE, true),
		(&[("", "x[[:alnum:]]y")], "x_y", FILE, false),
		(&[("", "x[[:alpha:]]y")], "xQy", FILE, true),
		(&[("", "x[[:alpha:]]y")], "x1y", FILE, false),
		(&[("", "x[[:blank:]]y")], "x y", FILE, true),
		(&[("", "x[[:blank:]]y")], "x\ty", FILE, true),
		(&[("", "x[[:blank:]]y")], "x\ry", FILE, false),
		(&[("", "x[[:cntrl:]]y")], "x\u{1}y", FILE, true),
		(&[("", "x[[:cntrl:]]y")], "x\u{7f}y", FILE, true),
		(&[("", "x[[:cntrl:]]y")], "x y", FILE, false),
		(&[("", "x[[:digit:]]y")], "x5y", FILE, true),
		(&[("", "x[[:digit:]]y")], "xay", FILE, false),
		(&[("", "x[[:graph:]]y")], "x~y", FILE, true),
		(&[("", "x[[:graph:]]y")], "x y", FILE, false),
		(&[("", "x[[:lower:]]y")], "xay", FILE, true),
		(&[("", "x[[:lower:]]y")], "xAy", FILE, false),
		(&[("", "x[[:print:]]y")], "x y", FILE, true),
		(&[("", "x[[:print:]]y")], "x\ty", FILE, false),
		(&[("", "x[[:punct:]]y")], "x_y", FILE, true),
		(&[("", "x[[:punct:]]y")], "x~y", FILE, true),
		(&[("", "x[[:punct:]]y")], "xay", FILE, false),
		(&[("", "x[[:space:]]y")], "x y", FILE, true),
		(&[("", "x[[:space:]]y")], "x\ty", FILE, true),
		(&[("", "x[[:space:]]y")], "x\ry", FILE, true),
		(&[("", "x[[:space:]]y")], "x\u{b}y", FILE, false),
		(&[("", "x[[:space:]]y")], "x\u{c}y", FILE, false),
		(&[("", "x[[:upper:]]y")], "xAy", FILE, true),
		(&[("", "x[[:upper:]]y")], "xay", FILE, false),
		(&[("", "x[[:xdigit:]]y")], "xfy", FILE, true),
		(&[("", "x[[:xdigit:]]y")], "xgy", FILE, false),
		(&[("", "x[[:alpha:][:digit:]]y")], "x1y", FILE, true),
		(&[("", "x[[:digit:]-z]y")], "x-y", FILE, true),
		(&[("", "x[[:digit:]-z]y")], "xqy", FILE, false),
		(&[("", "caf??")], "caf\u{e9}", FILE, true),
		(&[("", "caf?")], "caf\u{e9}", FILE, false),
		(&[("", "caf[[:alpha:]]*")], "caf\u{e9}", FILE, false),
		(&[("", "[[:foo:]]x")], "fx", FILE, false),
		(&[("", "[[:alpha]x")], ":x", FILE, true),
		(&[("", "[[:alpha]x")], "[x", FILE, true),
		(&[("", "[[:alpha]x")], "bx", FILE, false),
		(&[("", "[abc")], "a", FILE, false),
		(&[("", "[abc")], "[abc", FILE, false),
		(&[("", "x/a[--0]c")], "x/a.c", FILE, true),
		(&[("", "x/a[--0]c")], "x/a/c", FILE, false),
		(&[("", "x/a?c")], "x/abc", FILE, true),
		(&[("", "x/a?c")], "x/a/c", FILE, false),
		(&[("", "x/*.c")], "x/a.c", FILE, true),
		(&[("", "x/*.c")], "x/y/a.c", FILE, false),
		(&[("", "\\*")], "*", FILE, true),
		(&[("", "\\*")], "a", FILE, false),
		(&[("", "\\a")], "a", FILE, true),
		(&[("", "\\[a]")], "[a]", FILE, true),
		(&[("", "\\[a]")], "a", FILE, false),
		(&[("", "foo\\")], "foo", FILE, false),
		(&[("", "foo\\")], "foo\\", FILE, false),
		(&[("", "Foo")], "foo", FILE, false),
		(&[("", "Foo")], "Foo", FILE, true),
		(&[("", "*.c")], ".c", FILE, true),
		(&[("", "/")], "a", DIR, false),
		(&[("", "/")], "a", FILE, false),
		(&[("", "./foo")], "foo", FILE, false),
	];

	fn run(files: &[(&str, &str)], path: &str, folder: bool) -> bool {
		let mut gitignores = HashMap::new();
		let mut exclude = None;
		for &(at, text) in files {
			let patterns = Patterns::parse(text.as_bytes());
			if at == EXCLUDE {
				exclude = Some(patterns);
			} else {
				gitignores.insert(at, patterns);
			}
		}
		ignored(path, folder, |dir| gitignores.get(dir), exclude.as_ref())
	}

	#[test]
	fn every_case_decides_as_git() {
		let differ: Vec<String> = CASES
			.iter()
			.enumerate()
			.filter(|&(_, &(files, path, folder, expected))| run(files, path, folder) != expected)
			.map(|(i, case)| format!("case {i}: {case:?}"))
			.collect();
		assert!(differ.is_empty(), "{} of {} cases differ:\n{}", differ.len(), CASES.len(), differ.join("\n"));
	}

	#[test]
	fn decide_answers_for_its_own_file() {
		let patterns = Patterns::parse(b"*.o\n!keep.o\n");
		assert_eq!(patterns.decide("a.o", false), Some(true));
		assert_eq!(patterns.decide("src/keep.o", false), Some(false));
		assert_eq!(patterns.decide("a.c", false), None);
		assert_eq!(patterns.decide("", true), None);
		assert!(!ignored("", true, |_| Some(&patterns), Some(&patterns)));
	}

	#[test]
	fn an_ignored_folder_keeps_its_gitignore_unread() {
		let (top, inner) = (Patterns::parse(b"build/\n"), Patterns::parse(b"!keep\n"));
		let mut asked = Vec::new();
		let answer = ignored(
			"build/keep",
			false,
			|dir| {
				asked.push(dir.to_string());
				match dir {
					"" => Some(&top),
					"build" => Some(&inner),
					_ => None,
				}
			},
			None,
		);
		assert!(answer);
		assert_eq!(asked, [""]);
		asked.clear();
		let answer = ignored(
			"src/a/b.c",
			false,
			|dir| {
				asked.push(dir.to_string());
				None::<&Patterns>
			},
			None,
		);
		assert!(!answer);
		assert_eq!(asked, ["", "src", "src/a"]);
	}

	#[test]
	fn a_pattern_too_deep_or_too_long_to_match_leaves_nothing_out() {
		let deep = |n: usize, last: &str| Patterns::parse(format!("{}{last}\n", "**/".repeat(n)).as_bytes());
		let fine = deep(100, "x");
		assert_eq!(fine.decide("x", false), Some(true));
		assert_eq!(fine.decide("a/b/x", false), Some(true));
		let started = std::time::Instant::now();
		assert_eq!(fine.decide("a/b/c/d/e/y", false), None);
		assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
		let too_deep = deep(1_000_000, "x");
		assert_eq!(too_deep.decide("x", false), None);
		assert_eq!(too_deep.decide("a/b/x", false), None);
		let back = Patterns::parse(format!("*\n!{}x\n", "**/".repeat(1_000)).as_bytes());
		assert_eq!(back.decide("x", false), Some(false));
		assert_eq!(back.decide("y", false), Some(false));
		assert!(!ignored("a/y", false, |_| Some(&back), None));
		assert_eq!(Patterns::parse(b"*\n!**/x\n").decide("y", false), Some(true));
	}

	#[test]
	fn a_file_of_100_mib_is_left_out() {
		let mut text = vec![b'#'; MAX_FILE - 5];
		text.extend_from_slice(b"\nfoo");
		assert_eq!(Patterns::parse(&text).decide("foo", false), Some(true));
		text.push(b'\n');
		assert_eq!(Patterns::parse(&text).decide("foo", false), None);
	}
}
