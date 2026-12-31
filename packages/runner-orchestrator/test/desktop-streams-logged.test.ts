import { expect, it, vi } from "vitest";
import {
	type DesktopRelaySpec,
	type DesktopStreamEnd,
	desktopStreamsLogged,
	InstanceDesktop,
	type WatchedDesktop,
} from "../src/company-machine-stream-process.ts";
import { type CleanupList, fixture, instances, sinkOf, spec } from "./helpers/desktop-stream-test-helpers.ts";

const played = () => {
	let clock = 0;
	const lines: DesktopStreamEnd[] = [];
	const ended = vi.fn();
	const made: { end: (reason: string, cause: string) => void }[] = [];
	const streams = desktopStreamsLogged(
		(_spec, onEnded) => {
			const desktop = { ended: null as string | null, cause: null as string | null, watch: async () => "closed" };
			made.push({
				end: (reason, cause) => {
					Object.assign(desktop, { ended: reason, cause });
					onEnded();
				},
			});
			return desktop satisfies WatchedDesktop;
		},
		(line) => lines.push(line),
		() => clock,
	);
	return {
		lines,
		ended,
		ends: (name: string, lived: number, reason: string, cause: string) => {
			streams(spec(name), ended);
			clock += lived;
			made.at(-1)!.end(reason, cause);
		},
		later: (ms: number) => {
			clock += ms;
		},
	};
};

it("writes why a stream ended and how long its instance lived, and names nobody", () => {
	const p = played();
	p.ends("desktop-a", 90_500, "STREAM_UNAVAILABLE", "no answer to its pings");
	p.ends("desktop-b", 10, "DESKTOP_ENDED", "its relay ended DESKTOP_ENDED (Instance desktop-b not found)");
	expect(p.lines).toEqual([
		{
			event: "desktop-stream-ended",
			reason: "STREAM_UNAVAILABLE",
			cause: "no answer to its pings",
			livedMs: 90_500,
			unlogged: 0,
		},
		{
			event: "desktop-stream-ended",
			reason: "DESKTOP_ENDED",
			cause: "its relay ended DESKTOP_ENDED",
			livedMs: 10,
			unlogged: 0,
		},
	]);
	expect(p.ended).toHaveBeenCalledTimes(2);
});

it("writes nothing when nobody watches any more or the host closes it", () => {
	const p = played();
	p.ends("desktop-a", 5, "idle", "its last member left");
	p.ends("desktop-a", 5, "stopping", "closed by its host");
	expect(p.lines).toEqual([]);
	expect(p.ended).toHaveBeenCalledTimes(2);
});

it("writes one line a minute for a desktop, with the number it left out, and holds no other desktop back", () => {
	const p = played();
	for (let n = 0; n < 4; n++) p.ends("desktop-a", 10_000, "STREAM_UNAVAILABLE", "no answer to its pings");
	p.ends("desktop-b", 1000, "STREAM_UNAVAILABLE", "its process ended");
	expect(p.lines.map((line) => [line.cause, line.unlogged])).toEqual([
		["no answer to its pings", 0],
		["its process ended", 0],
	]);
	p.later(20_000);
	p.ends("desktop-a", 9_000, "STREAM_UNAVAILABLE", "no answer to its pings");
	expect(p.lines.at(-1)).toMatchObject({ livedMs: 9_000, unlogged: 3 });
});

it("writes what it left out of a desktop that ends no more, with the next end of any desktop", () => {
	const p = played();
	for (let n = 0; n < 4; n++) p.ends("desktop-a", 10_000 + n, "STREAM_UNAVAILABLE", "no answer to its pings");
	expect(p.lines).toHaveLength(1);
	p.later(60_000);
	p.ends("desktop-b", 5, "idle", "its last member left");
	expect(p.lines).toHaveLength(2);
	expect(p.lines[1]).toMatchObject({ cause: "no answer to its pings", livedMs: 10_003, unlogged: 2 });
	p.ends("desktop-a", 5, "STREAM_UNAVAILABLE", "no answer to its pings");
	expect(p.lines).toHaveLength(2);
	p.later(60_000);
	p.ends("desktop-a", 5, "STREAM_UNAVAILABLE", "its process ended");
	expect(p.lines).toHaveLength(3);
	expect(p.lines[2]).toMatchObject({ cause: "its process ended", unlogged: 1 });
});

it("writes the cause a real instance was ended with", async () => {
	const cleanups: CleanupList = [];
	try {
		const { path } = await instances(cleanups, fixture("-hostile"));
		const lines: DesktopStreamEnd[] = [];
		const streams = desktopStreamsLogged(
			(asked: DesktopRelaySpec, ended) => new InstanceDesktop(path, asked, ended, { version: "test-version" }),
			(line) => lines.push(line),
		);
		const desktop = streams(spec("unknown"), () => undefined);
		expect(await desktop.watch(async () => "ok", sinkOf(), new AbortController().signal)).toBe("STREAM_UNAVAILABLE");
		expect(lines).toMatchObject([{ reason: "STREAM_UNAVAILABLE", cause: "a frame of no known type" }]);
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
	}
});
