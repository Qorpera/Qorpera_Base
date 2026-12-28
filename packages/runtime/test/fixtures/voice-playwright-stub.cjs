const scenario = process.env.QORPERA_VOICE_SCENARIO || "turn";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let lastMoment = () => {};
const untilLastMoment = new Promise((resolve) => {
	lastMoment = resolve;
});

function captionsPage() {
	globalThis.window = globalThis;
	if (scenario === "captions-isolation-broken") {
		globalThis.__qorperaIsolationError = "RTCPeerConnection locked";
	} else {
		delete globalThis.__qorperaIsolationError;
		delete globalThis.RTCPeerConnection;
		delete globalThis.webkitRTCPeerConnection;
		delete globalThis.RTCDataChannel;
		delete globalThis.WebTransport;
	}
	globalThis.V = { segments: [{ text: "Each traveller pays one fee." }, { text: "So four friends see it." }] };
	globalThis.captionHash = (text) => (text.startsWith("Each") ? "0000aaaa" : "0000bbbb");
	if (scenario === "captions-languages") {
		const texts = {
			en: ["Each traveller pays one fee.", "So four friends see it."],
			da: ["Hver rejsende betaler et gebyr.", "Fire venner ser det."],
		};
		const video = {
			languages: ["en", "da"],
			lang: "da",
			segments: texts.da.map((text) => ({ text })),
			language(code) {
				if (code === video.lang) return false;
				video.lang = code;
				video.segments = texts[code].map((text) => ({ text }));
				return true;
			},
		};
		globalThis.V = video;
		globalThis.captionHash = (text) => `hash${text.length}`;
	}
	const failed =
		scenario === "captions-failed"
			? { textContent: "This video's script has a mistake (line 9): fee is not defined" }
			: null;
	globalThis.document = { querySelector: (selector) => (selector === ".vp-fail" ? failed : null) };
}

function callPage() {
	let loud = false;
	let activeRecorder = null;
	let turnSeq = 0;
	globalThis.window = globalThis;
	globalThis.AudioContext = class {
		resume() {
			return Promise.resolve();
		}
		createMediaStreamDestination() {
			return { stream: { getAudioTracks: () => [{}] } };
		}
		createConstantSource() {
			return { offset: { value: 1 }, connect() {}, start() {} };
		}
		createAnalyser() {
			return { fftSize: 0, getFloatTimeDomainData: (samples) => samples.fill(loud ? 0.2 : 0) };
		}
		createMediaStreamSource() {
			return { connect() {} };
		}
	};
	globalThis.Audio = class {
		play() {
			return Promise.resolve();
		}
	};
	globalThis.MediaStream = class {};
	globalThis.MediaRecorder = class {
		constructor() {
			this.state = "inactive";
			this.id = ++turnSeq;
		}
		start() {
			this.state = "recording";
			activeRecorder = this;
			const payload =
				scenario === "turn-rapid" ? `turn-${this.id}-sound` : "the turn's sound";
			this.ondataavailable?.({ data: new Blob([Buffer.from(payload)]) });
		}
		stop() {
			if (this.state === "inactive") throw new Error("InvalidStateError");
			this.state = "inactive";
			setTimeout(() => this.onstop?.(), 10);
		}
	};
	globalThis.RTCPeerConnection = class {
		constructor() {
			this.iceGatheringState = "complete";
			this.connectionState = "new";
			this.localDescription = null;
			this.listeners = new Map();
		}
		addTrack() {}
		addEventListener(type, fn) {
			const list = this.listeners.get(type) || [];
			list.push(fn);
			this.listeners.set(type, list);
		}
		emit(type) {
			for (const fn of this.listeners.get(type) || []) fn();
		}
		createDataChannel() {
			this.events = {};
			return this.events;
		}
		async createOffer() {
			return { type: "offer", sdp: "v=0 the offer\n" };
		}
		async setLocalDescription(description) {
			this.localDescription = description;
		}
		async setRemoteDescription() {
			this.connectionState = "connected";
			const say = (type) => this.events.onmessage?.({ data: JSON.stringify({ type }) });
			if (scenario === "turn-early-created") {
				setTimeout(() => {
					loud = true;
					say("turn.created");
				}, 80);
				setTimeout(() => {
					this.ontrack?.({ streams: [{}], track: {} });
				}, 180);
				setTimeout(() => say("turn.done"), 420);
				setTimeout(() => {
					loud = false;
				}, 560);
				return;
			}
			this.ontrack?.({ streams: [{}], track: {} });
			if (scenario === "turn-rapid") {
				setTimeout(() => {
					loud = true;
					say("turn.created");
				}, 120);
				setTimeout(() => say("turn.done"), 260);
				setTimeout(() => {
					say("turn.created");
				}, 380);
				setTimeout(() => say("turn.done"), 560);
				setTimeout(() => {
					loud = false;
				}, 660);
				return;
			}
			if (scenario === "turn-inactive-recorder") {
				setTimeout(() => {
					loud = true;
					say("turn.created");
				}, 120);
				setTimeout(() => say("turn.done"), 260);
				setTimeout(() => {
					if (activeRecorder) activeRecorder.state = "inactive";
					loud = false;
				}, 420);
				return;
			}
			if (scenario === "turn-blip") {
				setTimeout(() => {
					this.connectionState = "disconnected";
					this.emit("connectionstatechange");
				}, 80);
				setTimeout(() => {
					this.connectionState = "connected";
					this.emit("connectionstatechange");
				}, 220);
				setTimeout(() => {
					loud = true;
					say("turn.created");
				}, 300);
				setTimeout(() => say("turn.done"), 480);
				setTimeout(() => {
					loud = false;
				}, 600);
				return;
			}
			setTimeout(() => {
				loud = true;
				say("turn.created");
			}, 200);
			setTimeout(() => say("turn.done"), 500);
			setTimeout(() => {
				loud = false;
			}, 700);
		}
	};
}

const asked = { launch: [], initScripts: 0, urls: [] };
const told = () => {
	if (process.env.QORPERA_VOICE_ASKED) require("node:fs").writeFileSync(process.env.QORPERA_VOICE_ASKED, JSON.stringify(asked));
};

const page = {
	async goto(url) {
		asked.urls.push(url);
		told();
		captionsPage();
	},
	async exposeFunction(name, write) {
		callPage();
		globalThis[name] = async (...args) => {
			if (scenario === "turn-slow-write") await sleep(2000);
			if (scenario === "turn-lost-write") throw new Error("no room left on the machine");
			if (scenario === "turn-stalled-write") await new Promise(() => {});
			if (scenario === "turn-last-moment-write") await untilLastMoment;
			return write(...args);
		};
	},
	evaluate: async (run, arg) => {
		if (scenario === "captions-hang") return new Promise(() => {});
		if (typeof arg === "number") setTimeout(lastMoment, arg - 40);
		return run(arg);
	},
};

const context = {
	async addInitScript(script) {
		asked.initScripts += 1;
		asked.initScript = String(script);
		told();
	},
	newPage: async () => page,
};
exports.chromium = {
	launch: async (options) => {
		asked.launch.push(options ?? null);
		told();
		return { newPage: async () => page, newContext: async () => context, close: async () => {} };
	},
};
