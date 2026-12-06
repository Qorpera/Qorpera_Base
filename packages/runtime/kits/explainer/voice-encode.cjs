const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TRIM =
	"silenceremove=start_periods=1:start_threshold=-48dB:start_duration=0.03,areverse," +
	"silenceremove=start_periods=1:start_threshold=-48dB:start_duration=0.03,areverse,adelay=30,apad=pad_dur=0.10";

const [work, voice, ...pairs] = process.argv.slice(2);
const say = (line) => console.log(`QORPERA-VOICE ${JSON.stringify(line)}`);

const execAsync = (command, args, options) =>
	new Promise((resolve, reject) => {
		execFile(command, args, options, (error, stdout, stderr) => {
			if (error) {
				error.stderr = stderr;
				reject(error);
			} else {
				resolve({ stdout, stderr });
			}
		});
	});

const parseProgressDuration = (stdout) => {
	let seconds = null;
	for (const line of String(stdout).split(/\r?\n/)) {
		if (line.startsWith("out_time_us=")) {
			const us = Number(line.slice("out_time_us=".length).trim());
			if (Number.isFinite(us) && us > 0) seconds = us / 1e6;
		} else if (line.startsWith("out_time=")) {
			const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(line.slice("out_time=".length).trim());
			if (match) {
				const parsed = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
				if (Number.isFinite(parsed) && parsed > 0) seconds = parsed;
			}
		}
	}
	return seconds;
};

const encodeOne = async (pair) => {
	const match = /^([1-9][0-9]{0,3}):([0-9a-f]{8})$/.exec(pair);
	if (!match) {
		say({ problem: `not a <turn>:<hash>: ${pair.slice(0, 40)}` });
		return false;
	}
	const [, turn, hash] = match;
	const file = `${hash}.mp4`;
	const partial = path.join(voice, `.${hash}.part.mp4`);
	try {
		const { stdout } = await execAsync(
			"ffmpeg",
			[
				"-v",
				"error",
				"-nostats",
				"-progress",
				"pipe:1",
				"-y",
				"-i",
				path.join(work, `${turn}.webm`),
				"-af",
				TRIM,
				"-ac",
				"1",
				"-ar",
				"48000",
				"-c:a",
				"aac",
				"-b:a",
				"72k",
				"-movflags",
				"+faststart",
				partial,
			],
			{ encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 60000 },
		);
		let seconds = parseProgressDuration(stdout);
		if (seconds === null) {
			const probed = await execAsync(
				"ffprobe",
				["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", partial],
				{ encoding: "utf8", timeout: 20000 },
			);
			seconds = Number(probed.stdout.trim());
		}
		if (!Number.isFinite(seconds) || seconds < 0.2) throw new Error("the turn holds no speech");
		await fs.promises.rename(partial, path.join(voice, file));
		say({ clip: hash, file, seconds: Math.round(seconds * 100) / 100 });
		return true;
	} catch (error) {
		await fs.promises.rm(partial, { force: true }).catch(() => {});
		say({ clip: hash, problem: String(error.stderr || error.message || error).trim().slice(0, 300) });
		return false;
	}
};

(async () => {
	try {
		if (!work || !voice || !path.isAbsolute(work) || !path.isAbsolute(voice) || pairs.length === 0) {
			throw new Error("give the work folder, the app's voice folder and at least one <turn>:<hash>");
		}
		fs.mkdirSync(voice, { recursive: true });
	} catch (error) {
		say({ problem: String(error.message).slice(0, 300) });
		process.exit(1);
	}
	const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : 4;
	const concurrency = Math.min(pairs.length, Math.max(2, Math.min(6, cpus)));
	let cursor = 0;
	let failed = false;
	const worker = async () => {
		while (cursor < pairs.length) {
			const pair = pairs[cursor++];
			if (!(await encodeOne(pair))) failed = true;
		}
	};
	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	process.exit(failed ? 1 : 0);
})();
