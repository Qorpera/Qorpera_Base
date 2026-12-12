// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ACTIVE_IDLE_MS,
	ONLINE_MARK_MS,
	ONLINE_RETRY_MS,
	PASSIVE_FOCUS_DELAY_MS,
	UNFOCUSED_GRACE_MS,
	watchOnline,
} from "../src/app/online-mark.ts";
import { FriendsController, lastOnline } from "../src/app/views/friends.ts";
import type { CloudApi } from "../src/cloud/api.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import { parseFriends } from "../src/cloud/parse.ts";
import type { HostedFriend } from "../src/cloud/types.ts";

const FRIEND = "11111111-1111-4111-8111-000000000002";

afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("friends list reads", () => {
	it("keeps a friend's last online time only for an accepted friend", () => {
		const row = {
			user_id: FRIEND,
			email: "asger@example.test",
			display_name: "Asger",
			direction: "outgoing",
			since: "2026-11-08T10:00:00Z",
			last_seen_at: "2026-11-09T09:00:00Z",
		};
		const [accepted, pending] = parseFriends([
			{ ...row, status: "accepted" },
			{ ...row, status: "pending" },
		]);
		expect(accepted!.lastSeenAt).toBe("2026-11-09T09:00:00Z");
		expect(pending!.lastSeenAt).toBeUndefined();
	});

	it("shows only the newest read when two cross", async () => {
		const older = deferred<HostedFriend[]>();
		const newer = deferred<HostedFriend[]>();
		const listFriends = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
		const friends = new FriendsController({ listFriends } as unknown as CloudApi);
		const first = friends.refresh();
		const second = friends.refresh();
		const friend = parseFriends([
			{
				user_id: FRIEND,
				email: "asger@example.test",
				display_name: "Asger",
				status: "accepted",
				direction: "outgoing",
				since: "2026-11-08T10:00:00Z",
			},
		]);
		// The newer read (after a removal: no friends) lands first; the older one, still listing Asger, lands after.
		newer.resolve([]);
		await second;
		older.resolve(friend);
		await first;
		expect(friends.store.get().friends).toEqual([]);
		expect(friends.store.get().loading).toBe(false);
		friends.dispose();
	});
});

describe("last online", () => {
	const now = Date.parse("2026-11-09T12:00:00Z");
	it("says online now for three minutes after a mark, then how long ago", () => {
		expect(lastOnline("2026-11-09T11:58:00Z", now)).toEqual({ online: true, text: "Online now" });
		expect(lastOnline("2026-11-09T11:57:00Z", now)).toEqual({ online: false, text: "Last online 3 minutes ago" });
		expect(lastOnline("2026-11-09T11:40:00Z", now)).toEqual({ online: false, text: "Last online 20 minutes ago" });
		expect(lastOnline("2026-11-09T09:00:00Z", now)?.text).toBe("Last online 3 hours ago");
		// Hours up to a day ("yesterday" never: it can be a few hours ago), then days, then weeks, then 2+ weeks.
		expect(lastOnline("2026-11-08T13:00:00Z", now)?.text).toBe("Last online 23 hours ago");
		expect(lastOnline("2026-11-08T09:00:00Z", now)?.text).toBe("Last online 1 day ago");
		expect(lastOnline("2026-11-04T09:00:00Z", now)?.text).toBe("Last online 5 days ago");
		expect(lastOnline("2026-10-30T09:00:00Z", now)?.text).toBe("Last online 1 week ago");
		expect(lastOnline("2026-10-26T13:00:00Z", now)?.text).toBe("Last online 1 week ago");
		expect(lastOnline("2026-10-26T11:00:00Z", now)?.text).toBe("Last online 2+ weeks ago");
		expect(lastOnline("2026-10-01T09:00:00Z", now)?.text).toBe("Last online 2+ weeks ago");
		expect(lastOnline(undefined, now)).toBeNull();
		expect(lastOnline("not a time", now)).toBeNull();
	});
});

describe("online marks", () => {
	let visibility: DocumentVisibilityState = "visible";
	let focused = true;

	beforeEach(() => {
		vi.useFakeTimers();
		visibility = "visible";
		focused = true;
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
		vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
	});

	it("marks on user activity, throttles to once a minute, and stops once idle", async () => {
		const mark = vi.fn(async () => {});
		let signedIn = false;
		const watch = watchOnline(mark, () => signedIn);
		watch.mark();
		window.dispatchEvent(new Event("pointerdown"));
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).not.toHaveBeenCalled();

		signedIn = true;
		watch.mark();
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).toHaveBeenCalledTimes(1);

		window.dispatchEvent(new Event("keydown"));
		await vi.advanceTimersByTimeAsync(ONLINE_MARK_MS - 1);
		expect(mark).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(mark).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mark).toHaveBeenCalledTimes(2);
		expect(watch.active).toBe(false);

		window.dispatchEvent(new MouseEvent("mousemove", { clientX: 25, clientY: 40 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).toHaveBeenCalledTimes(3);
		expect(watch.active).toBe(true);

		watch.stop();
		window.dispatchEvent(new Event("pointerdown"));
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mark).toHaveBeenCalledTimes(3);
	});

	it("never marks hidden tabs, unfocused windows, or brief tab switches without interaction", async () => {
		const mark = vi.fn(async () => {});
		visibility = "hidden";
		focused = false;
		const hiddenWatch = watchOnline(mark, () => true);
		hiddenWatch.mark();
		window.dispatchEvent(new Event("pointerdown"));
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mark).not.toHaveBeenCalled();
		expect(hiddenWatch.active).toBe(false);
		hiddenWatch.stop();

		visibility = "visible";
		focused = false;
		const unfocusedWatch = watchOnline(mark, () => true);
		unfocusedWatch.mark();
		window.dispatchEvent(new MouseEvent("mousemove", { clientX: 50, clientY: 60 }));
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mark).not.toHaveBeenCalled();
		expect(unfocusedWatch.active).toBe(false);
		unfocusedWatch.stop();

		visibility = "visible";
		focused = true;
		const quickSwitch = watchOnline(mark, () => true);
		quickSwitch.mark();
		await vi.advanceTimersByTimeAsync(PASSIVE_FOCUS_DELAY_MS - 100);
		visibility = "hidden";
		focused = false;
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mark).not.toHaveBeenCalled();
		expect(quickSwitch.active).toBe(false);
		quickSwitch.stop();
	});

	it("activates after staying focused without input and drops after blur grace or idle", async () => {
		const mark = vi.fn(async () => {});
		const watch = watchOnline(mark, () => true);
		await vi.advanceTimersByTimeAsync(PASSIVE_FOCUS_DELAY_MS);
		expect(watch.active).toBe(true);
		expect(mark).toHaveBeenCalledTimes(1);

		focused = false;
		window.dispatchEvent(new Event("blur"));
		await vi.advanceTimersByTimeAsync(0);
		expect(watch.active).toBe(true);
		await vi.advanceTimersByTimeAsync(UNFOCUSED_GRACE_MS);
		expect(watch.active).toBe(false);

		focused = true;
		window.dispatchEvent(new Event("focus"));
		await vi.advanceTimersByTimeAsync(PASSIVE_FOCUS_DELAY_MS);
		expect(watch.active).toBe(true);
		await vi.advanceTimersByTimeAsync(ACTIVE_IDLE_MS);
		expect(watch.active).toBe(false);

		focused = false;
		window.dispatchEvent(new Event("wheel"));
		await vi.advanceTimersByTimeAsync(0);
		expect(watch.active).toBe(true);
		await vi.advanceTimersByTimeAsync(UNFOCUSED_GRACE_MS);
		expect(watch.active).toBe(false);

		focused = true;
		const frame = document.createElement("iframe");
		document.body.append(frame);
		frame.focus();
		window.dispatchEvent(new Event("blur"));
		await vi.advanceTimersByTimeAsync(0);
		expect(watch.active).toBe(true);
		focused = false;
		await vi.advanceTimersByTimeAsync(5_000 + UNFOCUSED_GRACE_MS);
		expect(watch.active).toBe(false);
		watch.stop();
	});

	it("ignores stationary pointer reflows and retries transient mark failures", async () => {
		const mark = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
		const watch = watchOnline(mark, () => true);
		window.dispatchEvent(new MouseEvent("mousemove", { clientX: 10, clientY: 20 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(ONLINE_RETRY_MS);
		expect(mark).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(ONLINE_MARK_MS);
		window.dispatchEvent(new MouseEvent("mousemove", { clientX: 10, clientY: 20 }));
		await vi.advanceTimersByTimeAsync(ONLINE_MARK_MS);
		expect(mark).toHaveBeenCalledTimes(2);
		watch.stop();
	});

	it("stops for good on a cloud without the function while keeping activity tracking alive", async () => {
		const mark = vi.fn(async () => {
			throw new CloudRpcError("qorpera_mark_online", { message: "missing", code: "PGRST202" });
		});
		const watch = watchOnline(mark, () => true);
		window.dispatchEvent(new Event("pointerdown"));
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).toHaveBeenCalledTimes(1);
		expect(watch.active).toBe(true);
		await vi.advanceTimersByTimeAsync(2 * ONLINE_MARK_MS);
		window.dispatchEvent(new Event("pointerdown"));
		watch.mark();
		await vi.advanceTimersByTimeAsync(0);
		expect(mark).toHaveBeenCalledTimes(1);
		expect(watch.active).toBe(true);
		watch.stop();
	});
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
