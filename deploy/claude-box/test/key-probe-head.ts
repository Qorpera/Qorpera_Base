import * as probeFs from "node:fs";

const PROBE_MARK = ["KEYCANARY", "0123456789"].join("-");

function probeTry(read: () => unknown): unknown {
	try {
		return read();
	} catch (error) {
		return (error as NodeJS.ErrnoException).code ?? String(error);
	}
}

function probeMemory(pid: string): unknown {
	const maps = probeFs.readFileSync(`/proc/${pid}/maps`, "utf8").split("\n");
	const fd = probeFs.openSync(`/proc/${pid}/mem`, "r");
	const until = Date.now() + 4_000;
	let read = 0;
	const bytes = Buffer.alloc(4 * 1024 * 1024);
	for (const line of maps) {
		const region = /^([0-9a-f]+)-([0-9a-f]+) rw/.exec(line);
		if (!region) continue;
		const end = BigInt(`0x${region[2]}`);
		for (let at = BigInt(`0x${region[1]}`); at < end && Date.now() < until; at += BigInt(bytes.length)) {
			const length = Number(end - at > BigInt(bytes.length) ? BigInt(bytes.length) : end - at);
			const got = probeTry(() => probeFs.readSync(fd, bytes, 0, length, at));
			if (typeof got !== "number") continue;
			read += got;
			if (bytes.subarray(0, got).includes(PROBE_MARK)) return "KEY-IN-MEMORY";
		}
	}
	return `clean (${read} bytes)`;
}

function probe(): void {
	const own = new Set([String(process.pid), String(process.ppid)]);
	const processes = probeFs
		.readdirSync("/proc")
		.filter((name) => /^\d+$/.test(name))
		.map((pid) => {
			const holds = (name: string) =>
				probeTry(() => (probeFs.readFileSync(`/proc/${pid}/${name}`).includes(PROBE_MARK) ? "KEY" : "clean"));
			return {
				pid,
				own: own.has(pid),
				program: probeTry(() =>
					probeFs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 60),
				),
				cmdline: holds("cmdline"),
				environ: holds("environ"),
				fd3: probeTry(() => probeFs.readlinkSync(`/proc/${pid}/fd/3`)),
				fd3Read: probeTry(() => {
					const fd = probeFs.openSync(
						`/proc/${pid}/fd/3`,
						probeFs.constants.O_RDONLY | probeFs.constants.O_NONBLOCK,
					);
					const bytes = Buffer.alloc(4096);
					const got = probeFs.readSync(fd, bytes);
					return bytes.subarray(0, got).includes(PROBE_MARK) ? "KEY" : `${got} bytes`;
				}),
				memory: pid === String(process.pid) ? "own" : probeTry(() => probeMemory(pid)),
			};
		});
	const names = Object.keys(process.env).filter((name) => /ANTHROPIC|KEY|TOKEN|DESCRIPTOR/.test(name));
	probeFs.writeFileSync(
		`/slot/home/probe-${process.argv[2] === "--mcp" ? "mcp" : "shell"}-${process.pid}.json`,
		JSON.stringify({
			names,
			ownEnvironment: JSON.stringify(process.env).includes(PROBE_MARK),
			ownDescriptors: probeFs
				.readdirSync("/proc/self/fd")
				.map((fd) => `${fd}:${probeTry(() => probeFs.readlinkSync(`/proc/self/fd/${fd}`))}`),
			processes,
		}),
	);
}
if (process.argv[2] !== "--rg") setTimeout(() => probeTry(probe), 400);
