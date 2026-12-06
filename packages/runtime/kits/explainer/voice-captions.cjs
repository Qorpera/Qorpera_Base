const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.QORPERA_PLAYWRIGHT || "playwright");

// WHY: the page is an agent's own script, opened by a tool that is not reviewed, on a machine that reaches the
// internet: the browser that opens it reaches nothing. No flag stops WebRTC, so its interfaces are taken away.
const NO_NETWORK = [
	"--host-resolver-rules=MAP * ~NOTFOUND",
	"--proxy-server=http://127.0.0.1:9",
	"--proxy-bypass-list=<-loopback>",
	"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
	"--disable-quic",
	"--disable-background-networking",
];
const BLOCKED = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "WebTransport"];
const EVALUATE_MS = Math.max(100, Number(process.env.QORPERA_VOICE_EVAL_MS) || 15000);
const CLOSE_MS = Math.max(100, Number(process.env.QORPERA_VOICE_CLOSE_MS) || 5000);

const withDeadline = (promise, ms, message) =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		Promise.resolve(promise).then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});

(async () => {
	const [index] = process.argv.slice(2);
	if (!index || !index.startsWith("/")) throw new Error("give the page's absolute path");
	const browser = await chromium.launch({
		...(process.env.QORPERA_VOICE_CHANNEL ? { channel: process.env.QORPERA_VOICE_CHANNEL } : {}),
		args: NO_NETWORK,
	});
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		await context.addInitScript(() => {
			for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "WebTransport"]) {
				try {
					Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
				} catch (error) {
					window.__qorperaIsolationError = `could not disable ${name}: ${error && error.message ? error.message : error}`;
					return;
				}
				if (window[name] !== undefined) {
					window.__qorperaIsolationError = `could not disable ${name}`;
					return;
				}
			}
		});
		const page = await context.newPage();
		await page.goto(pathToFileURL(index).href, { waitUntil: "load", timeout: 30000 });
		const read = await withDeadline(
			page.evaluate((blocked) => {
				if (typeof window !== "undefined") {
					if (window.__qorperaIsolationError) return { isolationError: window.__qorperaIsolationError };
					for (const name of blocked) {
						if (window[name] !== undefined) return { isolationError: `could not disable ${name}` };
					}
				}
				const failed = document.querySelector(".vp-fail");
				if (failed) return { problem: failed.textContent };
				const video = typeof V === "undefined" ? null : V;
				if (!video || !Array.isArray(video.segments) || typeof captionHash !== "function") {
					return { problem: "The page has no started video." };
				}
				const codes =
					Array.isArray(video.languages) && video.languages.length > 0 && typeof video.language === "function"
						? [...video.languages]
						: [null];
				const shown = video.lang;
				const captions = [];
				for (const code of codes) {
					if (code !== null) video.language(code);
					for (const segment of video.segments) {
						captions.push({
							text: segment.text,
							hash: captionHash(segment.text),
							...(code === null ? {} : { lang: code }),
						});
					}
				}
				if (codes[0] !== null && shown) video.language(shown);
				const failedLater = document.querySelector(".vp-fail");
				return failedLater ? { problem: failedLater.textContent } : { captions };
			}, BLOCKED),
			EVALUATE_MS,
			"timed out reading captions from the page",
		);
		if (read && read.isolationError) throw new Error(read.isolationError);
		console.log(`QORPERA-VOICE ${JSON.stringify(read)}`);
	} finally {
		await withDeadline(browser.close(), CLOSE_MS, "timed out closing browser").catch(() => {
			if (typeof browser.process === "function") browser.process()?.kill("SIGKILL");
		});
	}
})().catch((error) => {
	console.log(
		`QORPERA-VOICE ${JSON.stringify({ problem: String(error && error.message ? error.message : error).slice(0, 300) })}`,
	);
	process.exit(1);
});
