use crate::proto::{Lookup, Machine};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

pub const SOCKET: &str = "/var/snap/lxd/common/lxd/unix.socket";
const MAX_ANSWER: u64 = 64 * 1024 * 1024;
const CONFIRMED_FOR: Duration = Duration::from_secs(2);
const LIST_AT_MOST_EVERY: Duration = Duration::from_secs(1);
const FAILURE_COOLDOWN: Duration = Duration::from_secs(1);
const TIMEOUT: Duration = Duration::from_secs(5);

struct Known {
	machine: Machine,
	confirmed: Instant,
	generation: u64,
}

#[derive(Default)]
struct State {
	known: HashMap<u32, Known>,
	confirming: std::collections::HashSet<u32>,
	listing: bool,
	listed: Option<Instant>,
	failed_at: Option<Instant>,
	next_generation: u64,
}

pub struct Machines {
	socket: String,
	state: Mutex<State>,
	done: Condvar,
	asked: Mutex<u64>,
}

impl Machines {
	pub fn new(socket: &str) -> Machines {
		Machines { socket: socket.to_string(), state: Mutex::new(State::default()), done: Condvar::new(), asked: Mutex::new(0) }
	}

	pub fn asked(&self) -> u64 {
		*self.asked.lock().unwrap()
	}

	pub fn lookup(&self, cid: u32) -> (Lookup, Option<Machine>) {
		let mut state = self.state.lock().unwrap();
		let hint = loop {
			match state.known.get(&cid) {
				Some(k) if k.confirmed.elapsed() < CONFIRMED_FOR => return (Lookup::Found, Some(k.machine.clone())),
				Some(_) if state.confirming.contains(&cid) => state = self.done.wait(state).unwrap(),
				Some(k) => {
					if state.failed_at.is_some_and(|at| at.elapsed() < FAILURE_COOLDOWN) {
						return (Lookup::Unavailable, None);
					}
					let hint = (k.machine.clone(), k.confirmed, k.generation);
					state.confirming.insert(cid);
					break Some(hint);
				}
				None => break None,
			}
		};
		drop(state);
		if let Some((machine, seen, seen_gen)) = hint {
			let confirmed = self.confirm(cid, &machine);
			let mut state = self.state.lock().unwrap();
			state.confirming.remove(&cid);
			self.done.notify_all();
			match confirmed {
				Ok(true) => {
					state.failed_at = None;
					// WHY: A concurrent listing may have replaced or removed this CID while confirm was in flight.
					if state.known.get(&cid).is_some_and(|k| k.confirmed == seen && k.generation == seen_gen) {
						state.next_generation = state.next_generation.wrapping_add(1);
						let generation = state.next_generation;
						state.known.insert(cid, Known { machine: machine.clone(), confirmed: Instant::now(), generation });
						return (Lookup::Found, Some(machine));
					}
					if let Some(newer) = state.known.get(&cid) {
						return (Lookup::Found, Some(newer.machine.clone()));
					}
				}
				Ok(false) => {
					state.failed_at = None;
					if state.known.get(&cid).is_some_and(|k| k.confirmed == seen && k.generation == seen_gen) {
						state.known.remove(&cid);
					}
				}
				Err(_) => {
					state.failed_at = Some(Instant::now());
					return (Lookup::Unavailable, None);
				}
			}
		}
		self.from_listing(cid)
	}

	fn confirm(&self, cid: u32, machine: &Machine) -> std::io::Result<bool> {
		let path = format!("/1.0/instances/{}?project={}", machine.name, machine.project);
		let (status, answer, body_start) = self.get(&path)?;
		if status == 404 {
			return Ok(false);
		}
		if status != 200 {
			return Err(std::io::Error::other("LXD did not answer 200"));
		}
		let parsed: SingleAnswer = serde_json::from_slice(&answer[body_start..]).map_err(std::io::Error::other)?;
		let meta = parsed.metadata.ok_or_else(|| std::io::Error::other("no metadata"))?;
		Ok(meta.into_machine(cid).as_ref() == Some(machine))
	}

	fn from_listing(&self, cid: u32) -> (Lookup, Option<Machine>) {
		let mut state = self.state.lock().unwrap();
		loop {
			if let Some(k) = state.known.get(&cid) {
				return (Lookup::Found, Some(k.machine.clone()));
			}
			if state.listed.is_some_and(|at| at.elapsed() < LIST_AT_MOST_EVERY) {
				return (Lookup::None, None);
			}
			if state.listing {
				state = self.done.wait(state).unwrap();
				continue;
			}
			if state.failed_at.is_some_and(|at| at.elapsed() < FAILURE_COOLDOWN) {
				return (Lookup::Unavailable, None);
			}
			break;
		}
		state.listing = true;
		drop(state);
		let listed = self.get("/1.0/instances?all-projects=true&recursion=1").and_then(|(status, answer, body_start)| {
			if status != 200 {
				return Err(std::io::Error::other("LXD did not answer 200"));
			}
			running(&answer[body_start..])
		});
		let mut state = self.state.lock().unwrap();
		state.listing = false;
		self.done.notify_all();
		match listed {
			Ok(found) => {
				let now = Instant::now();
				state.failed_at = None;
				state.next_generation = state.next_generation.wrapping_add(1);
				let generation = state.next_generation;
				state.known = found.into_iter().map(|(c, machine)| (c, Known { machine, confirmed: now, generation })).collect();
				state.listed = Some(now);
				match state.known.get(&cid) {
					Some(k) => (Lookup::Found, Some(k.machine.clone())),
					None => (Lookup::None, None),
				}
			}
			Err(_) => {
				state.failed_at = Some(Instant::now());
				(Lookup::Unavailable, None)
			}
		}
	}

	fn get(&self, path: &str) -> std::io::Result<(u16, Vec<u8>, usize)> {
		*self.asked.lock().unwrap() += 1;
		let mut s = UnixStream::connect(&self.socket)?;
		s.set_read_timeout(Some(TIMEOUT))?;
		s.set_write_timeout(Some(TIMEOUT))?;
		// WHY: HTTP/1.0 makes LXD return the whole body and close without chunked transfer encoding.
		s.write_all(format!("GET {path} HTTP/1.0\r\nHost: lxd\r\n\r\n").as_bytes())?;
		let mut answer = Vec::new();
		s.take(MAX_ANSWER + 1).read_to_end(&mut answer)?;
		if answer.len() as u64 > MAX_ANSWER {
			return Err(std::io::Error::other("LXD answer is too large"));
		}
		let split = memchr::memmem::find(&answer, b"\r\n\r\n").ok_or_else(|| std::io::Error::other("no HTTP head"))?;
		let line = answer[..split].split(|&b| b == b'\n').next().unwrap_or_default();
		let status = line
			.strip_prefix(b"HTTP/1.")
			.and_then(|rest| rest.get(2..5))
			.and_then(|code| std::str::from_utf8(code).ok())
			.and_then(|code| code.parse::<u16>().ok())
			.ok_or_else(|| std::io::Error::other("no HTTP status"))?;
		Ok((status, answer, split + 4))
	}
}

#[derive(Default)]
struct MaybeString(Option<String>);

impl<'de> serde::Deserialize<'de> for MaybeString {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct MaybeStringVisitor;

		impl<'de> serde::de::Visitor<'de> for MaybeStringVisitor {
			type Value = MaybeString;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("any JSON value")
			}

			fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
				Ok(MaybeString(Some(v.to_owned())))
			}

			fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
				Ok(MaybeString(Some(v)))
			}

			fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(MaybeString(None))
			}

			fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
				Ok(MaybeString(None))
			}

			fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
				Ok(MaybeString(None))
			}
		}

		deserializer.deserialize_any(MaybeStringVisitor)
	}
}

#[derive(Default)]
struct MaybeVsockId(Option<u32>);

impl<'de> serde::Deserialize<'de> for MaybeVsockId {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct VsockIdVisitor;

		impl<'de> serde::de::Visitor<'de> for VsockIdVisitor {
			type Value = MaybeVsockId;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("a canonical decimal vsock_id string")
			}

			fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
				let canonical = !v.is_empty()
					&& v.bytes().all(|b| b.is_ascii_digit())
					&& (v.len() == 1 || !v.starts_with('0'));
				Ok(MaybeVsockId(if canonical { v.parse::<u32>().ok() } else { None }))
			}

			fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(MaybeVsockId(None))
			}

			fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
				Ok(MaybeVsockId(None))
			}

			fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
				Ok(MaybeVsockId(None))
			}
		}

		deserializer.deserialize_any(VsockIdVisitor)
	}
}

#[derive(Default)]
struct IsRunning(bool);

impl<'de> serde::Deserialize<'de> for IsRunning {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct StatusVisitor;

		impl<'de> serde::de::Visitor<'de> for StatusVisitor {
			type Value = IsRunning;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("an instance status string")
			}

			fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
				Ok(IsRunning(v == "Running"))
			}

			fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(IsRunning(false))
			}

			fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
				Ok(IsRunning(false))
			}

			fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
				Ok(IsRunning(false))
			}
		}

		deserializer.deserialize_any(StatusVisitor)
	}
}

enum ConfigKey {
	VsockId,
	Uuid,
	Other,
}

impl<'de> serde::Deserialize<'de> for ConfigKey {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct KeyVisitor;

		impl<'de> serde::de::Visitor<'de> for KeyVisitor {
			type Value = ConfigKey;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("a config key")
			}

			fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
				Ok(match value {
					"volatile.vsock_id" => ConfigKey::VsockId,
					"volatile.uuid" => ConfigKey::Uuid,
					_ => ConfigKey::Other,
				})
			}
		}

		deserializer.deserialize_str(KeyVisitor)
	}
}

#[derive(Default)]
struct InstanceConfig {
	vsock_id: Option<u32>,
	uuid: Option<String>,
}

impl<'de> serde::Deserialize<'de> for InstanceConfig {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ConfigVisitor;

		impl<'de> serde::de::Visitor<'de> for ConfigVisitor {
			type Value = InstanceConfig;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("an instance config map")
			}

			fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
				let mut out = InstanceConfig::default();
				while let Some(key) = map.next_key::<ConfigKey>()? {
					match key {
						ConfigKey::VsockId => out.vsock_id = map.next_value::<MaybeVsockId>()?.0,
						ConfigKey::Uuid => out.uuid = map.next_value::<MaybeString>()?.0,
						ConfigKey::Other => {
							let _ = map.next_value::<serde::de::IgnoredAny>()?;
						}
					}
				}
				Ok(out)
			}

			fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
				Ok(InstanceConfig::default())
			}

			fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
				Ok(InstanceConfig::default())
			}
		}

		deserializer.deserialize_any(ConfigVisitor)
	}
}

#[derive(serde::Deserialize)]
struct Instance {
	#[serde(default)]
	name: MaybeString,
	#[serde(default)]
	project: MaybeString,
	#[serde(default)]
	status: IsRunning,
	#[serde(default)]
	config: InstanceConfig,
}

impl Instance {
	fn into_machine(self, cid: u32) -> Option<Machine> {
		if !self.status.0 || self.config.vsock_id != Some(cid) {
			return None;
		}
		let name = self.name.0?;
		let project = self.project.0?;
		let physical_id = self.config.uuid?;
		// WHY: Instance name and project are interpolated into the LXD confirm URL path.
		let safe = |s: &str| !s.is_empty() && s.len() <= 63 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
		if !safe(&name) || !safe(&project) {
			return None;
		}
		Some(Machine { project, name, physical_id })
	}
}

#[derive(serde::Deserialize)]
struct SingleAnswer {
	metadata: Option<Instance>,
}

struct RunningMap(HashMap<u32, Machine>);

impl<'de> serde::Deserialize<'de> for RunningMap {
	fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct RunningVisitor;

		impl<'de> serde::de::Visitor<'de> for RunningVisitor {
			type Value = RunningMap;

			fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				f.write_str("a list of LXD instances")
			}

			fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
				let mut out = HashMap::new();
				while let Some(instance) = seq.next_element::<Instance>()? {
					if let Some(cid) = instance.config.vsock_id {
						if let Some(machine) = instance.into_machine(cid) {
							out.insert(cid, machine);
						}
					}
				}
				Ok(RunningMap(out))
			}
		}

		deserializer.deserialize_seq(RunningVisitor)
	}
}

#[derive(serde::Deserialize)]
struct ListAnswer {
	metadata: RunningMap,
}

fn running(body: &[u8]) -> std::io::Result<HashMap<u32, Machine>> {
	let answer: ListAnswer = serde_json::from_slice(body).map_err(std::io::Error::other)?;
	Ok(answer.metadata.0)
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::os::unix::net::UnixListener;
	use std::sync::Arc;

	fn answer(instances: &str) -> String {
		format!(r#"{{"type":"sync","status":"Success","status_code":200,"metadata":[{instances}]}}"#)
	}

	const EXEC: &str = r#"{"name":"qorpera-exec-node02","project":"qn25b2","status":"Running","config":{"volatile.vsock_id":"42","volatile.uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","image.os":"ubuntu"}}"#;
	const STOPPED: &str = r#"{"name":"old","project":"p","status":"Stopped","config":{"volatile.vsock_id":"42","volatile.uuid":"u"}}"#;
	const STOPPED_43: &str = r#"{"name":"gone","project":"p","status":"Stopped","config":{"volatile.vsock_id":"43","volatile.uuid":"u"}}"#;

	fn exec() -> Machine {
		Machine {
			project: "qn25b2".into(),
			name: "qorpera-exec-node02".into(),
			physical_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".into(),
		}
	}

	#[test]
	fn the_running_machine_wins_over_a_stopped_one_with_the_same_stale_cid() {
		let found = running(answer(&format!("{STOPPED},{EXEC},{STOPPED_43}")).as_bytes()).unwrap();
		assert_eq!(found.get(&42), Some(&exec()));
		assert!(!found.contains_key(&43), "a stopped machine's CID matches nothing");
		assert!(running(b"not json").is_err());
		assert!(running(br#"{"metadata":{}}"#).is_err());
	}

	#[test]
	fn running_skips_unneeded_fields_and_invalid_config_shapes() {
		let rich = r#"{"name":"vm-a","project":"proj-1","status":"Running","profiles":["default"],"devices":{"eth0":{"type":"nic","nested":[1,2,3]}},"expanded_config":{"cloud-init.user-data":"huge payload"},"config":{"cloud-init.user-data":"another huge payload","volatile.vsock_id":"55","volatile.uuid":"uuid-a","extra":123}}"#;
		let bad_leading_zero = r#"{"name":"vm-b","project":"proj-1","status":"Running","config":{"volatile.vsock_id":"056","volatile.uuid":"uuid-b"}}"#;
		let non_string_cid = r#"{"name":"vm-c","project":"proj-1","status":"Running","config":{"volatile.vsock_id":57,"volatile.uuid":"uuid-c"}}"#;
		let null_config = r#"{"name":"vm-d","project":"proj-1","status":"Running","config":null}"#;
		let found = running(answer(&format!("{rich},{bad_leading_zero},{non_string_cid},{null_config}")).as_bytes()).unwrap();
		assert_eq!(found.len(), 1);
		assert_eq!(
			found.get(&55),
			Some(&Machine { project: "proj-1".into(), name: "vm-a".into(), physical_id: "uuid-a".into() })
		);
	}

	fn fake_lxd(reply: impl Fn(&str) -> (u16, String) + Send + Sync + 'static, delay: Duration) -> (String, Arc<Mutex<Vec<String>>>) {
		let dir = std::env::temp_dir().join(format!(
			"qorpera-folder-lxd-{}-{}",
			std::process::id(),
			std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos()
		));
		std::fs::create_dir(&dir).unwrap();
		let path = dir.join("lxd.sock");
		let listener = UnixListener::bind(&path).unwrap();
		let seen = Arc::new(Mutex::new(Vec::new()));
		let log = seen.clone();
		let reply = Arc::new(reply);
		std::thread::spawn(move || {
			for conn in listener.incoming() {
				let Ok(mut s) = conn else { return };
				let reply = reply.clone();
				let log = log.clone();
				std::thread::spawn(move || {
					let mut request = vec![0u8; 4096];
					let n = s.read(&mut request).unwrap_or(0);
					let request = String::from_utf8_lossy(&request[..n]).to_string();
					let target = request.split(' ').nth(1).unwrap_or("").to_string();
					log.lock().unwrap().push(target.clone());
					std::thread::sleep(delay);
					let (status, body) = reply(&target);
					let _ = s.write_all(format!("HTTP/1.0 {status} X\r\nContent-Type: application/json\r\n\r\n{body}").as_bytes());
				});
			}
		});
		(path.to_string_lossy().into_owned(), seen)
	}

	#[test]
	fn many_connections_at_once_make_one_listing_and_cheap_confirmations() {
		let (socket, seen) = fake_lxd(
			|target| {
				if target.starts_with("/1.0/instances?") {
					(200, answer(EXEC))
				} else {
					(200, format!(r#"{{"type":"sync","metadata":{EXEC}}}"#))
				}
			},
			Duration::from_millis(50),
		);
		let machines = Arc::new(Machines::new(&socket));
		let threads: Vec<_> = (0..64)
			.map(|i| {
				let machines = machines.clone();
				std::thread::spawn(move || machines.lookup(if i % 2 == 0 { 42 } else { 77 }))
			})
			.collect();
		for (i, t) in threads.into_iter().enumerate() {
			let (lookup, machine) = t.join().unwrap();
			if i % 2 == 0 {
				assert_eq!((lookup, machine), (Lookup::Found, Some(exec())));
			} else {
				assert_eq!((lookup, machine), (Lookup::None, None));
			}
		}
		assert_eq!(seen.lock().unwrap().len(), 1, "64 connections, one listing: {:?}", seen.lock().unwrap());
		std::thread::sleep(CONFIRMED_FOR + Duration::from_millis(50));
		assert_eq!(machines.lookup(42), (Lookup::Found, Some(exec())));
		let requests = seen.lock().unwrap().clone();
		assert_eq!(requests.len(), 2);
		assert_eq!(requests[1], "/1.0/instances/qorpera-exec-node02?project=qn25b2");
		assert!(requests[0].starts_with("/1.0/instances?all-projects=true&recursion=1"));
		assert_eq!(machines.asked(), 2);
	}

	#[test]
	fn lookups_after_the_window_share_one_confirmation_and_a_gone_instance_is_listed_again() {
		let (socket, seen) = fake_lxd(
			|target| {
				if target.starts_with("/1.0/instances?") {
					(200, answer(EXEC))
				} else {
					(200, format!(r#"{{"type":"sync","metadata":{EXEC}}}"#))
				}
			},
			Duration::from_millis(100),
		);
		let machines = Arc::new(Machines::new(&socket));
		assert_eq!(machines.lookup(42).0, Lookup::Found);
		std::thread::sleep(CONFIRMED_FOR + Duration::from_millis(50));
		let threads: Vec<_> = (0..32)
			.map(|_| {
				let machines = machines.clone();
				std::thread::spawn(move || machines.lookup(42))
			})
			.collect();
		for t in threads {
			assert_eq!(t.join().unwrap(), (Lookup::Found, Some(exec())));
		}
		assert_eq!(seen.lock().unwrap().len(), 2, "one listing, then one confirmation: {:?}", seen.lock().unwrap());

		let (socket, seen) = fake_lxd(
			|target| {
				if target.starts_with("/1.0/instances?") {
					(200, answer(r#"{"name":"next","project":"p","status":"Running","config":{"volatile.vsock_id":"42","volatile.uuid":"n"}}"#))
				} else {
					(404, r#"{"type":"error","error":"Instance not found","error_code":404}"#.into())
				}
			},
			Duration::ZERO,
		);
		let machines = Machines::new(&socket);
		machines.state.lock().unwrap().known.insert(
			42,
			Known { machine: exec(), confirmed: Instant::now() - CONFIRMED_FOR - Duration::from_millis(1), generation: 1 },
		);
		let (lookup, machine) = machines.lookup(42);
		assert_eq!(lookup, Lookup::Found);
		assert_eq!(machine.unwrap().name, "next");
		assert_eq!(seen.lock().unwrap().len(), 2);
	}

	#[test]
	fn stale_confirm_ok_true_does_not_overwrite_newer_listing_on_cid_reuse() {
		let replacement = r#"{"name":"next-vm","project":"p","status":"Running","config":{"volatile.vsock_id":"42","volatile.uuid":"new-uuid"}}"#;
		let (socket, _) = fake_lxd(
			move |target| {
				if target.starts_with("/1.0/instances?") {
					(200, answer(replacement))
				} else {
					std::thread::sleep(Duration::from_millis(120));
					(200, format!(r#"{{"type":"sync","metadata":{EXEC}}}"#))
				}
			},
			Duration::ZERO,
		);
		let machines = Arc::new(Machines::new(&socket));
		machines.state.lock().unwrap().known.insert(
			42,
			Known { machine: exec(), confirmed: Instant::now() - CONFIRMED_FOR - Duration::from_millis(1), generation: 1 },
		);
		let m1 = machines.clone();
		let confirm_thread = std::thread::spawn(move || m1.lookup(42));
		std::thread::sleep(Duration::from_millis(25));
		assert_eq!(machines.lookup(99), (Lookup::None, None));
		let (lookup, machine) = confirm_thread.join().unwrap();
		let expected = Machine { project: "p".into(), name: "next-vm".into(), physical_id: "new-uuid".into() };
		assert_eq!((lookup, machine), (Lookup::Found, Some(expected.clone())));
		assert_eq!(machines.lookup(42), (Lookup::Found, Some(expected)));
	}

	#[test]
	fn stale_confirm_ok_true_does_not_resurrect_cid_removed_by_newer_listing() {
		let (socket, _) = fake_lxd(
			|target| {
				if target.starts_with("/1.0/instances?") {
					(200, answer(""))
				} else {
					std::thread::sleep(Duration::from_millis(120));
					(200, format!(r#"{{"type":"sync","metadata":{EXEC}}}"#))
				}
			},
			Duration::ZERO,
		);
		let machines = Arc::new(Machines::new(&socket));
		machines.state.lock().unwrap().known.insert(
			42,
			Known { machine: exec(), confirmed: Instant::now() - CONFIRMED_FOR - Duration::from_millis(1), generation: 1 },
		);
		let m1 = machines.clone();
		let confirm_thread = std::thread::spawn(move || m1.lookup(42));
		std::thread::sleep(Duration::from_millis(25));
		assert_eq!(machines.lookup(99), (Lookup::None, None));
		assert_eq!(confirm_thread.join().unwrap(), (Lookup::None, None));
		assert_eq!(machines.lookup(42), (Lookup::None, None));
	}

	#[test]
	fn a_machine_that_stopped_is_listed_again_and_an_error_is_unavailable() {
		let calls = Arc::new(Mutex::new(0u32));
		let count = calls.clone();
		let (socket, _) = fake_lxd(
			move |target| {
				let mut n = count.lock().unwrap();
				*n += 1;
				match (*n, target.starts_with("/1.0/instances?")) {
					(1, _) => (200, answer(EXEC)),
					(2, false) => (200, format!(r#"{{"type":"sync","metadata":{STOPPED}}}"#)),
					(3, true) => (200, answer("")),
					_ => (500, "{}".into()),
				}
			},
			Duration::ZERO,
		);
		let machines = Machines::new(&socket);
		assert_eq!(machines.lookup(42).0, Lookup::Found);
		std::thread::sleep(CONFIRMED_FOR + Duration::from_millis(50));
		assert_eq!(machines.lookup(42), (Lookup::None, None));
		std::thread::sleep(LIST_AT_MOST_EVERY + Duration::from_millis(50));
		assert_eq!(machines.lookup(42), (Lookup::Unavailable, None));
		assert_eq!(Machines::new("/nonexistent/lxd.sock").lookup(42), (Lookup::Unavailable, None));
	}

	#[test]
	fn failed_lookups_share_cooldown_instead_of_cascading_serially() {
		let (socket, seen) = fake_lxd(|_| (500, "{}".into()), Duration::from_millis(80));
		let machines = Arc::new(Machines::new(&socket));
		let threads: Vec<_> = (0..20)
			.map(|_| {
				let machines = machines.clone();
				std::thread::spawn(move || machines.lookup(42))
			})
			.collect();
		for t in threads {
			assert_eq!(t.join().unwrap(), (Lookup::Unavailable, None));
		}
		assert_eq!(machines.asked(), 1, "20 concurrent failed listings should make one LXD call: {:?}", seen.lock().unwrap());

		let (socket2, seen2) = fake_lxd(|_| (500, "{}".into()), Duration::from_millis(80));
		let machines2 = Arc::new(Machines::new(&socket2));
		machines2.state.lock().unwrap().known.insert(
			42,
			Known { machine: exec(), confirmed: Instant::now() - CONFIRMED_FOR - Duration::from_millis(1), generation: 1 },
		);
		let threads: Vec<_> = (0..20)
			.map(|_| {
				let machines2 = machines2.clone();
				std::thread::spawn(move || machines2.lookup(42))
			})
			.collect();
		for t in threads {
			assert_eq!(t.join().unwrap(), (Lookup::Unavailable, None));
		}
		assert_eq!(machines2.asked(), 1, "20 concurrent failed confirms should make one LXD call: {:?}", seen2.lock().unwrap());
	}
}
