const { chromium } = require(process.env.QORPERA_PLAYWRIGHT || "playwright");
const fs = require("node:fs");
const path = require("node:path");

const [work, limit = "290", finishing = "40"] = process.argv.slice(2);
const say = (line) => console.log(`QORPERA-VOICE ${JSON.stringify(line)}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DISCONNECT_GRACE_MS = Math.max(200, Number(process.env.QORPERA_VOICE_DISCONNECT_MS) || 5000);

(async () => {
	if (!work || !path.isAbsolute(work)) throw new Error("give the work folder's absolute path");
	fs.mkdirSync(work, { recursive: true });
	const seconds = Math.max(10, Math.min(290, Number(limit) || 290));
	const until = Date.now() + seconds * 1000;
	const browser = await chromium.launch({
		...(process.env.QORPERA_VOICE_CHANNEL ? { channel: process.env.QORPERA_VOICE_CHANNEL } : {}),
		args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"],
	});
	let ended = "time";
	try {
		const page = await browser.newPage();
		let turns = 0;
		await page.exposeFunction("qorperaTurn", (ms, base64) => {
			turns += 1;
			const file = `${turns}.webm`;
			const bytes = Buffer.from(base64, "base64");
			fs.writeFileSync(path.join(work, file), bytes);
			say({ turn: turns, file, ms, bytes: bytes.length });
		});
		const offer = await page.evaluate(async ({ disconnectGraceMs }) => {
			const pc = new RTCPeerConnection();
			const audio = new AudioContext();
			await audio.resume();
			const out = audio.createMediaStreamDestination();
			const quiet = audio.createConstantSource();
			quiet.offset.value = 0;
			quiet.connect(out);
			quiet.start();
			pc.addTrack(out.stream.getAudioTracks()[0], out.stream);
			const events = pc.createDataChannel("oai-events");
			const call = {
				pc,
				closed: false,
				level: () => 0,
				stream: null,
				active: null,
				draining: null,
				wantTurn: false,
				finishing: 0,
				busy: false,
				failed: null,
			};
			window.qorperaCall = call;
			let disconnectTimer = null;
			let writeChain = Promise.resolve();
			const cutDraining = () => {
				if (!call.draining) return;
				const prev = call.draining;
				call.draining = null;
				prev.cut = true;
				prev.wake?.();
			};
			call.settle = async (ms) => {
				const by = performance.now() + ms;
				while (call.busy && !call.failed && performance.now() < by) {
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				return { busy: call.busy, failed: call.failed };
			};
			pc.addEventListener("connectionstatechange", () => {
				const state = pc.connectionState;
				if (state === "failed" || state === "closed") {
					if (disconnectTimer !== null) {
						clearTimeout(disconnectTimer);
						disconnectTimer = null;
					}
					call.closed = true;
					cutDraining();
				} else if (state === "disconnected") {
					if (disconnectTimer === null) {
						disconnectTimer = setTimeout(() => {
							disconnectTimer = null;
							if (pc.connectionState === "disconnected") {
								call.closed = true;
								cutDraining();
							}
						}, disconnectGraceMs);
					}
				} else if (disconnectTimer !== null) {
					clearTimeout(disconnectTimer);
					disconnectTimer = null;
				}
			});
			const toBase64 = async (blob) => {
				if (typeof FileReader === "function") {
					return await new Promise((resolve, reject) => {
						const reader = new FileReader();
						reader.onload = () => {
							const text = String(reader.result || "");
							const comma = text.indexOf(",");
							resolve(comma === -1 ? "" : text.slice(comma + 1));
						};
						reader.onerror = () => reject(reader.error || new Error("could not read recording"));
						reader.readAsDataURL(blob);
					});
				}
				const bytes = new Uint8Array(await blob.arrayBuffer());
				const parts = [];
				for (let at = 0; at < bytes.length; at += 0x8000) {
					parts.push(String.fromCharCode(...bytes.subarray(at, at + 0x8000)));
				}
				return btoa(parts.join(""));
			};
			const stopRecorder = async (recorder) => {
				if (recorder.state === "inactive") return;
				await new Promise((resolve) => {
					let settled = false;
					const done = () => {
						if (settled) return;
						settled = true;
						resolve();
					};
					recorder.onstop = done;
					recorder.onerror = done;
					try {
						recorder.stop();
					} catch {
						done();
					}
				});
			};
			const begin = () => {
				cutDraining();
				if (!call.stream) {
					call.wantTurn = true;
					return;
				}
				if (call.active) return;
				call.wantTurn = false;
				const chunks = [];
				const recorder = new MediaRecorder(call.stream, {
					mimeType: "audio/webm;codecs=opus",
					audioBitsPerSecond: 128000,
				});
				recorder.ondataavailable = (event) => {
					if (event.data.size) chunks.push(event.data);
				};
				call.active = { recorder, chunks, began: performance.now(), cut: false, wake: null };
				recorder.start(200);
			};
			const finish = async (turn) => {
				call.draining = turn;
				let heard = false;
				let quietSince = 0;
				const from = performance.now();
				while (!turn.cut && !call.closed && turn.recorder.state !== "inactive" && performance.now() - from < 30000) {
					await new Promise((resolve) => {
						const timer = setTimeout(() => {
							turn.wake = null;
							resolve();
						}, 100);
						turn.wake = () => {
							clearTimeout(timer);
							turn.wake = null;
							resolve();
						};
					});
					if (turn.cut || call.closed || turn.recorder.state === "inactive") break;
					const now = performance.now();
					if (call.level() > 0.004) {
						heard = true;
						quietSince = 0;
					} else {
						quietSince ||= now;
						if (now - quietSince > (heard ? 700 : 1500)) break;
					}
				}
				if (call.draining === turn) call.draining = null;
				await stopRecorder(turn.recorder);
				const elapsed = Math.round(performance.now() - turn.began);
				const base64 = await toBase64(new Blob(turn.chunks, { type: "audio/webm" }));
				return { elapsed, base64 };
			};
			pc.ontrack = (event) => {
				const stream = event.streams[0] ?? new MediaStream([event.track]);
				// WHY: Chromium routes a remote WebRTC track into Web Audio only while an Audio element plays it.
				const element = new Audio();
				element.srcObject = stream;
				element.muted = true;
				element.play().catch(() => {});
				const analyser = audio.createAnalyser();
				analyser.fftSize = 2048;
				audio.createMediaStreamSource(stream).connect(analyser);
				const samples = new Float32Array(analyser.fftSize);
				call.level = () => {
					analyser.getFloatTimeDomainData(samples);
					let sum = 0;
					for (const value of samples) sum += value * value;
					return Math.sqrt(sum / samples.length);
				};
				call.stream = stream;
				if (call.wantTurn && !call.active) begin();
			};
			events.onmessage = (event) => {
				let type;
				try {
					type = JSON.parse(event.data).type;
				} catch {
					return;
				}
				if (type === "turn.created") begin();
				else if (type === "turn.done") {
					if (!call.active) {
						call.wantTurn = false;
						return;
					}
					const turn = call.active;
					call.active = null;
					call.finishing += 1;
					call.busy = true;
					const ready = finish(turn);
					const written = writeChain.then(async () => {
						const { elapsed, base64 } = await ready;
						await window.qorperaTurn(elapsed, base64);
					});
					writeChain = written.catch(() => {});
					written
						.catch((error) => {
							if (!call.failed) call.failed = String(error && error.message ? error.message : error).slice(0, 200);
						})
						.finally(() => {
							call.finishing -= 1;
							call.busy = call.finishing > 0;
						});
				}
			};
			await pc.setLocalDescription(await pc.createOffer());
			await new Promise((resolve) => {
				if (pc.iceGatheringState === "complete") return resolve();
				pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && resolve());
				setTimeout(resolve, 4000);
			});
			return pc.localDescription.sdp;
		}, { disconnectGraceMs: DISCONNECT_GRACE_MS });
		say({ offer });
		const answerFile = path.join(work, "answer.sdp");
		const stopFile = path.join(work, "stop");
		for (let waited = 0; !fs.existsSync(answerFile); waited += 100) {
			if (waited > 60000 || fs.existsSync(stopFile)) throw new Error("no answer came");
			await sleep(100);
		}
		let answer = "";
		for (let tries = 0; tries < 40 && !(answer.includes("v=0") && answer.endsWith("\n")); tries++) {
			answer = fs.readFileSync(answerFile, "utf8");
			if (!(answer.includes("v=0") && answer.endsWith("\n"))) await sleep(50);
		}
		if (!answer.includes("v=0")) throw new Error("incomplete answer.sdp");
		await page.evaluate((sdp) => window.qorperaCall.pc.setRemoteDescription({ type: "answer", sdp }), answer);
		for (let waited = 0; ; waited += 100) {
			const state = await page.evaluate(() => ({
				state: window.qorperaCall.pc.connectionState,
				track: Boolean(window.qorperaCall.stream),
			}));
			if (state.state === "connected" && state.track) break;
			if (state.state === "failed" || waited > 20000) throw new Error(`the call did not connect (${state.state})`);
			await sleep(100);
		}
		say({ connected: true });
		const state = () =>
			page.evaluate(() => ({
				closed: window.qorperaCall.closed,
				busy: window.qorperaCall.busy,
				failed: window.qorperaCall.failed,
			}));
		const unkept = (why) => `a turn could not be kept: ${why}`;
		for (;;) {
			const now = await state();
			if (now.failed) {
				ended = unkept(now.failed);
				break;
			}
			if (fs.existsSync(stopFile)) {
				ended = "stop";
				break;
			}
			if (Date.now() > until) break;
			if (now.closed) {
				ended = "closed";
				break;
			}
			await sleep(150);
		}
		const last = await page.evaluate(
			(ms) => window.qorperaCall.settle(ms),
			Math.max(1, Math.min(40, Number(finishing) || 40)) * 1000,
		);
		if (last.failed) ended = unkept(last.failed);
		else if (last.busy) ended = unkept("it was not written in time");
	} catch (error) {
		ended = String(error && error.message ? error.message : error).slice(0, 300);
	} finally {
		await browser.close().catch(() => {});
		say({ ended });
	}
	process.exit(ended === "stop" || ended === "time" ? 0 : 1);
})();
