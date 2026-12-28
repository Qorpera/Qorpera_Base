use std::io::{self, IoSlice, Read, Write};

pub const MAX_PAYLOAD: usize = 2 * 1024 * 1024;

pub mod kind {
	pub const BRIDGE: u8 = b'B';
	pub const HELLO: u8 = b'H';
	pub const HELLO_OK: u8 = b'h';
	pub const LIST: u8 = b'L';
	pub const LISTING: u8 = b'l';
	pub const READ: u8 = b'R';
	pub const DATA: u8 = b'd';
	pub const CHANGE: u8 = b'c';
	pub const ACK: u8 = b'a';
	pub const ERROR: u8 = b'e';
	pub const OPEN: u8 = b'O';
	pub const OPENED: u8 = b'o';
	pub const CHUNK: u8 = b'K';
	pub const GET_CHUNK: u8 = b'G';
	pub const CLOSE: u8 = b'C';
	pub const MKDIR: u8 = b'M';
	pub const UNLINK: u8 = b'U';
	pub const RMDIR: u8 = b'D';
	pub const RENAME: u8 = b'N';
	pub const EXECUTABLE: u8 = b'X';
	pub const DONE: u8 = b'k';
	pub const PUBLISH: u8 = b'P';
	pub const REPORT: u8 = b'p';
	pub const READS: u8 = b'I';
	pub const READS_OK: u8 = b'i';
	pub const SYMLINK: u8 = b'Y';
	pub const LINK: u8 = b'J';
	pub const DATA_CALL: u8 = b'T';
	pub const DATA_ANSWER: u8 = b't';
}

pub fn write_frame_parts(w: &mut impl Write, kind: u8, parts: &[&[u8]]) -> io::Result<()> {
	let mut payload_len = 0usize;
	for p in parts {
		payload_len = payload_len
			.checked_add(p.len())
			.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "frame payload too large"))?;
	}
	if payload_len > MAX_PAYLOAD {
		return Err(io::Error::new(io::ErrorKind::InvalidInput, "frame payload too large"));
	}
	let len = (payload_len + 1) as u32;
	let mut head = [0u8; 5];
	head[..4].copy_from_slice(&len.to_be_bytes());
	head[4] = kind;
	// WHY: Use stack slice arrays on the common <=7-part frame path to avoid per-frame Vec allocations on write.
	let mut stack_bufs: [&[u8]; 8] = [&[]; 8];
	let mut heap_bufs: Vec<&[u8]>;
	let bufs: &mut [&[u8]] = if parts.len() < stack_bufs.len() {
		stack_bufs[0] = &head;
		let mut count = 1usize;
		for p in parts {
			if !p.is_empty() {
				stack_bufs[count] = p;
				count += 1;
			}
		}
		&mut stack_bufs[..count]
	} else {
		heap_bufs = Vec::with_capacity(parts.len() + 1);
		heap_bufs.push(&head);
		for p in parts {
			if !p.is_empty() {
				heap_bufs.push(p);
			}
		}
		heap_bufs.as_mut_slice()
	};
	let mut stack_io = [IoSlice::new(&[]); 8];
	let mut heap_io: Vec<IoSlice<'_>> = Vec::new();
	let mut idx = 0usize;
	while idx < bufs.len() {
		let rem = bufs.len() - idx;
		let io_slices: &[IoSlice<'_>] = if rem <= stack_io.len() {
			for (slot, b) in stack_io[..rem].iter_mut().zip(&bufs[idx..]) {
				*slot = IoSlice::new(b);
			}
			&stack_io[..rem]
		} else {
			heap_io.clear();
			heap_io.extend(bufs[idx..].iter().map(|b| IoSlice::new(b)));
			&heap_io
		};
		match w.write_vectored(io_slices) {
			Ok(0) => return Err(io::Error::new(io::ErrorKind::WriteZero, "failed to write frame")),
			Ok(mut wrote) => {
				while wrote > 0 && idx < bufs.len() {
					let left = bufs[idx].len();
					if wrote >= left {
						wrote -= left;
						idx += 1;
					} else {
						bufs[idx] = &bufs[idx][wrote..];
						wrote = 0;
					}
				}
			}
			Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
			Err(e) => return Err(e),
		}
	}
	w.flush()
}

pub fn write_frame(w: &mut impl Write, kind: u8, payload: &[u8]) -> io::Result<()> {
	write_frame_parts(w, kind, &[payload])
}

pub fn read_frame(r: &mut impl Read) -> io::Result<(u8, Vec<u8>)> {
	let mut head = [0u8; 5];
	r.read_exact(&mut head)?;
	let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
	if len == 0 || len - 1 > MAX_PAYLOAD {
		return Err(io::Error::new(io::ErrorKind::InvalidData, "bad frame length"));
	}
	let mut payload = vec![0u8; len - 1];
	r.read_exact(&mut payload)?;
	Ok((head[4], payload))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn round_trips_small_and_large_frames() {
		for size in [0usize, 1, 64 * 1024, 64 * 1024 + 1, MAX_PAYLOAD] {
			let payload: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
			let mut buf = Vec::new();
			write_frame(&mut buf, kind::DATA, &payload).unwrap();
			assert_eq!(buf.len(), 5 + size);
			let (k, back) = read_frame(&mut buf.as_slice()).unwrap();
			assert_eq!(k, kind::DATA);
			assert_eq!(back, payload);
		}
		let mut buf = Vec::new();
		write_frame_parts(&mut buf, kind::CHUNK, &[b"head", b"", b"-middle-", b"tail"]).unwrap();
		let (k, back) = read_frame(&mut buf.as_slice()).unwrap();
		assert_eq!(k, kind::CHUNK);
		assert_eq!(back, b"head-middle-tail");
	}

	#[test]
	fn refuses_oversized_and_empty_frames() {
		let mut buf = Vec::new();
		assert!(write_frame(&mut buf, kind::DATA, &vec![0u8; MAX_PAYLOAD + 1]).is_err());
		assert!(buf.is_empty());
		let too_long = ((MAX_PAYLOAD + 2) as u32).to_be_bytes();
		let mut wire = too_long.to_vec();
		wire.push(kind::DATA);
		assert_eq!(read_frame(&mut wire.as_slice()).unwrap_err().kind(), io::ErrorKind::InvalidData);
		let empty = [0u8, 0, 0, 0, kind::DATA];
		assert_eq!(read_frame(&mut empty.as_slice()).unwrap_err().kind(), io::ErrorKind::InvalidData);
	}

	#[test]
	fn a_cut_frame_is_an_error() {
		let mut buf = Vec::new();
		write_frame(&mut buf, kind::LIST, b"{\"path\":\"\"}").unwrap();
		buf.truncate(buf.len() - 1);
		assert_eq!(read_frame(&mut buf.as_slice()).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
	}
}
