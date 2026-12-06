import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileSystemObjectStore, resolveObjectStoreLanes } from "../src/object-store.ts";

const filesystem = vi.hoisted(() => ({
	mkdir: vi.fn(),
	open: vi.fn(),
	readdir: vi.fn(),
	readFile: vi.fn(),
	rename: vi.fn(),
	rm: vi.fn(),
	rmdir: vi.fn(),
	stat: vi.fn(),
}));
vi.mock("node:fs/promises", () => filesystem);

const profileId = "9ec79fc8-a1a7-4eb6-a764-4bc704d4103f";
const bytes = Buffer.from("synthetic immutable data");
const hash = createHash("sha256").update(bytes).digest("hex");

function readHandle(content: Buffer, options: { readonly trailingByte?: boolean } = {}) {
	let deliveredTrailing = false;
	return {
		stat: async () => ({ isFile: () => true, size: content.byteLength }),
		read: async (target: Buffer, offset: number, length: number, position: number) => {
			if (position >= content.byteLength) {
				if (options.trailingByte && !deliveredTrailing) {
					deliveredTrailing = true;
					target[offset] = 0x21;
					return { bytesRead: 1, buffer: target };
				}
				return { bytesRead: 0, buffer: target };
			}
			const slice = content.subarray(position, position + length);
			slice.copy(target, offset);
			return { bytesRead: slice.byteLength, buffer: target };
		},
		close: async () => {},
	};
}

function isReadOpen(flags: unknown): boolean {
	return typeof flags === "number";
}

beforeEach(() => {
	vi.resetAllMocks();
});

describe("bounded NAS filesystem operations", () => {
	it("retains at most the configured blocked syscall slots and refuses at once while all are blocked", async () => {
		filesystem.open.mockImplementation(() => new Promise(() => {}));
		const store = new FileSystemObjectStore("/synthetic-objects", 15, 10_000, 2);
		await expect(store.get(profileId, hash, bytes.length)).rejects.toMatchObject({ status: 503 });
		await expect(store.get(profileId, "a".repeat(64), bytes.length)).rejects.toMatchObject({ status: 503 });
		await expect(store.get(profileId, "b".repeat(64), bytes.length)).rejects.toMatchObject({ status: 503 });
		await expect(store.remove(profileId, hash)).rejects.toMatchObject({ status: 503 });
		await store.probe();
		expect(store.dependencyHealth().status).toBe("unavailable");
		expect(filesystem.open).toHaveBeenCalledTimes(2);
		expect(filesystem.rm).not.toHaveBeenCalled();
	});

	it("defaults to eight NAS lanes and isolates stuck-NAS outages at eight blocked syscalls", async () => {
		filesystem.open.mockImplementation(() => new Promise(() => {}));
		const store = new FileSystemObjectStore("/synthetic-objects", 15);
		const results = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				store.get(profileId, `${i}`.repeat(64), bytes.length).then(
					() => "ok",
					(error: { status?: number }) => error.status,
				),
			),
		);
		expect(results).toEqual(Array(10).fill(503));
		expect(filesystem.open).toHaveBeenCalledTimes(8);
	});

	it("does not let deletion overtake an immutable write that completes after its caller timed out", async () => {
		let finish: () => void = () => {};
		const writing = new Promise<void>((resolve) => {
			finish = resolve;
		});
		filesystem.open.mockImplementation(async (_path: string, flags: unknown) => {
			if (isReadOpen(flags)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			return { writeFile: () => writing, sync: async () => {}, close: async () => {} };
		});
		const store = new FileSystemObjectStore("/synthetic-objects", 15);
		await expect(store.put(profileId, hash, bytes)).rejects.toMatchObject({ status: 503 });
		await expect(store.remove(profileId, hash)).rejects.toMatchObject({ status: 503 });
		expect(filesystem.rename).not.toHaveBeenCalled();
		expect(filesystem.rm).not.toHaveBeenCalled();
		finish();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(filesystem.rename).toHaveBeenCalledOnce();
		await store.remove(profileId, hash);
		expect(filesystem.rm).toHaveBeenLastCalledWith(`/synthetic-objects/${profileId}/${hash}`, { force: true });
	});

	it("reads one object once for every reader who asks while the read is under way", async () => {
		let arrive: (handle: unknown) => void = () => {};
		filesystem.open.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					arrive = resolve;
				}),
		);
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);
		const readers = [1, 2, 3, 4].map(() => store.get(profileId, hash, bytes.length));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(filesystem.open).toHaveBeenCalledOnce();
		arrive(readHandle(bytes));
		for (const read of await Promise.all(readers)) expect(Buffer.from(read)).toEqual(bytes);
		expect(filesystem.open).toHaveBeenCalledOnce();
		filesystem.open.mockResolvedValueOnce(readHandle(bytes));
		expect(Buffer.from(await store.get(profileId, hash, bytes.length))).toEqual(bytes);
		expect(filesystem.open).toHaveBeenCalledTimes(2);
	});

	it("rejects symlinks and growing files during single-open get()", async () => {
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);
		filesystem.open.mockRejectedValueOnce(Object.assign(new Error("symlink"), { code: "ELOOP" }));
		await expect(store.get(profileId, hash, bytes.length)).rejects.toThrow(
			"Stored object failed integrity verification",
		);
		filesystem.open.mockResolvedValueOnce(readHandle(bytes, { trailingByte: true }));
		await expect(store.get(profileId, hash, bytes.length)).rejects.toThrow(
			"Stored object failed integrity verification",
		);
	});

	it("lets a third object wait for a lane instead of refusing it, in the order asked", async () => {
		const objects = ["one", "two", "three", "four"].map((text) => {
			const content = Buffer.from(text);
			return { content, sha256: createHash("sha256").update(content).digest("hex") };
		});
		const named = (path: string) => objects.find((object) => path.endsWith(object.sha256));
		const begun: string[] = [];
		const arrivals = new Map<string, () => void>();
		filesystem.open.mockImplementation(
			(path: string) =>
				new Promise((resolve) => {
					const object = named(path);
					if (!object) return;
					begun.push(object.sha256);
					arrivals.set(object.sha256, () => resolve(readHandle(object.content)));
				}),
		);
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);
		const [one, two, three, four] = objects.map((object) => object.sha256) as [string, string, string, string];
		const reads = objects.map((object) => store.get(profileId, object.sha256, object.content.length));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(begun).toEqual([one, two]);
		arrivals.get(one)?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(begun).toEqual([one, two, three]);
		arrivals.get(two)?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(begun).toEqual([one, two, three, four]);
		arrivals.get(three)?.();
		arrivals.get(four)?.();
		expect((await Promise.all(reads)).map((read) => Buffer.from(read).toString())).toEqual([
			"one",
			"two",
			"three",
			"four",
		]);
	});

	it("refuses a waiting operation when its patience runs out, without starting it", async () => {
		filesystem.open.mockImplementation(() => new Promise(() => {}));
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 15, 2);
		void store.get(profileId, hash, bytes.length).catch(() => {});
		void store.get(profileId, "a".repeat(64), bytes.length).catch(() => {});
		await expect(store.get(profileId, "b".repeat(64), bytes.length)).rejects.toMatchObject({ status: 503 });
		await expect(store.remove(profileId, "c".repeat(64))).rejects.toMatchObject({ status: 503 });
		expect(filesystem.open).toHaveBeenCalledTimes(2);
		expect(filesystem.rm).not.toHaveBeenCalled();
	});

	it("refuses every waiting operation as soon as both lanes are blocked past their deadline", async () => {
		filesystem.open.mockImplementation(() => new Promise(() => {}));
		const store = new FileSystemObjectStore("/synthetic-objects", 15, 10_000, 2);
		const refusal = (read: Promise<Uint8Array>) =>
			read.then(
				() => "read",
				(error: { status?: number }) => error.status,
			);
		const blocked = [hash, "a".repeat(64)].map((sha256) => refusal(store.get(profileId, sha256, bytes.length)));
		const began = Date.now();
		expect(await refusal(store.get(profileId, "b".repeat(64), bytes.length))).toBe(503);
		expect(Date.now() - began).toBeLessThan(1000);
		expect(await Promise.all(blocked)).toEqual([503, 503]);
		expect(filesystem.open).toHaveBeenCalledTimes(2);
	});

	it("runs a deletion asked for during a write of the same object after that write, never before", async () => {
		let finish: () => void = () => {};
		const writing = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const order: string[] = [];
		filesystem.open.mockImplementation(async (_path: string, flags: unknown) => {
			if (isReadOpen(flags)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			return { writeFile: () => writing, sync: async () => {}, close: async () => {} };
		});
		filesystem.rename.mockImplementation(async () => {
			order.push("rename");
		});
		filesystem.rm.mockImplementation(async (path: string) => {
			if (!path.endsWith(".tmp")) order.push("rm");
		});
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);
		const put = store.put(profileId, hash, bytes);
		const removal = store.remove(profileId, hash);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(order).toEqual([]);
		finish();
		expect(await put).toBe("stored");
		await removal;
		expect(order).toEqual(["rename", "rm"]);
	});

	it("fsyncs new directory entries and immutable deletion before acknowledging", async () => {
		const sync = vi.fn(async () => {});
		filesystem.mkdir.mockResolvedValue(`/synthetic-objects/${profileId}`);
		filesystem.open.mockImplementation(async (_path: string, flags: unknown) => {
			if (isReadOpen(flags)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			return { writeFile: async () => {}, sync, close: async () => {} };
		});
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);
		expect(await store.put(profileId, hash, bytes)).toBe("stored");
		expect(filesystem.open).toHaveBeenCalledWith("/synthetic-objects", "r");
		expect(sync).toHaveBeenCalledTimes(4);
		await store.remove(profileId, hash);
		expect(sync).toHaveBeenCalledTimes(5);
	});

	it("scales lanes when configured and still isolates a full stuck-NAS outage at the configured lane cap", async () => {
		expect(resolveObjectStoreLanes({})).toBe(2);
		expect(resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "6" })).toBe(4);
		expect(resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "16" })).toBe(8);
		expect(resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "32" })).toBe(8);
		expect(resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "3", QORPERA_OBJECT_GATEWAY_NAS_LANES: "1" })).toBe(1);
		expect(resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "16", QORPERA_OBJECT_GATEWAY_NAS_LANES: "8" })).toBe(8);
		expect(() => resolveObjectStoreLanes({ QORPERA_OBJECT_GATEWAY_NAS_LANES: "4" })).toThrow("UV_THREADPOOL_SIZE>=6");
		expect(() => resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "8", QORPERA_OBJECT_GATEWAY_NAS_LANES: "7" })).toThrow(
			"UV_THREADPOOL_SIZE>=9",
		);
		expect(() => resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "2" })).toThrow(
			"UV_THREADPOOL_SIZE=2 requires UV_THREADPOOL_SIZE>=3",
		);
		expect(() => resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "1", QORPERA_OBJECT_GATEWAY_NAS_LANES: "2" })).toThrow(
			"UV_THREADPOOL_SIZE>=4",
		);
		for (const badLanes of ["", "0", "-1", "17", "2abc", "1.5"]) {
			expect(() =>
				resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: "32", QORPERA_OBJECT_GATEWAY_NAS_LANES: badLanes }),
			).toThrow("QORPERA_OBJECT_GATEWAY_NAS_LANES is invalid");
		}
		for (const badPool of ["", "0", "-1", "abc", "4294967296"]) {
			expect(() =>
				resolveObjectStoreLanes({ UV_THREADPOOL_SIZE: badPool, QORPERA_OBJECT_GATEWAY_NAS_LANES: "2" }),
			).toThrow("UV_THREADPOOL_SIZE is invalid");
		}
		for (const badCtor of [0, -1, 17, 1.5]) {
			expect(() => new FileSystemObjectStore("/synthetic-objects", 15, 10_000, badCtor)).toThrow(
				"Object operation lanes are invalid",
			);
		}

		filesystem.open.mockImplementation(() => new Promise(() => {}));
		const store = new FileSystemObjectStore("/synthetic-objects", 15, 10_000, 4);
		const results = await Promise.all(
			["1", "2", "3", "4", "5", "6"].map((digit) =>
				store.get(profileId, digit.repeat(64), bytes.length).then(
					() => "ok",
					(error: { status?: number }) => error.status,
				),
			),
		);
		expect(results).toEqual([503, 503, 503, 503, 503, 503]);
		expect(filesystem.open).toHaveBeenCalledTimes(4);
	});

	it("caches known directories, recreates on ENOENT, skips temp unlink after rename, and cleans up on failure", async () => {
		const secondBytes = Buffer.from("second immutable payload");
		const secondHash = createHash("sha256").update(secondBytes).digest("hex");
		const thirdBytes = Buffer.from("third immutable payload");
		const thirdHash = createHash("sha256").update(thirdBytes).digest("hex");
		const sync = vi.fn(async () => {});
		const okHandle = { writeFile: async () => {}, sync, close: async () => {} };
		let failNextTempOpen = false;
		let failNextWriteFile = false;
		filesystem.mkdir.mockResolvedValue(`/synthetic-objects/${profileId}`);
		filesystem.open.mockImplementation(async (path: string, flags: unknown) => {
			if (isReadOpen(flags)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			if (path.endsWith(".tmp") && failNextTempOpen) {
				failNextTempOpen = false;
				throw Object.assign(new Error("gone"), { code: "ENOENT" });
			}
			if (path.endsWith(".tmp") && failNextWriteFile) {
				failNextWriteFile = false;
				return {
					writeFile: async () => {
						throw new Error("ENOSPC");
					},
					sync,
					close: async () => {},
				};
			}
			return okHandle;
		});
		const store = new FileSystemObjectStore("/synthetic-objects", 1000, 10_000, 2);

		expect(await store.put(profileId, hash, bytes)).toBe("stored");
		expect(filesystem.mkdir).toHaveBeenCalledTimes(1);
		expect(filesystem.rm).not.toHaveBeenCalled();

		expect(await store.put(profileId, secondHash, secondBytes)).toBe("stored");
		expect(filesystem.mkdir).toHaveBeenCalledTimes(1);
		expect(filesystem.rm).not.toHaveBeenCalled();

		failNextTempOpen = true;
		expect(await store.put(profileId, thirdHash, thirdBytes)).toBe("stored");
		expect(filesystem.mkdir).toHaveBeenCalledTimes(2);
		expect(filesystem.rm).not.toHaveBeenCalled();

		const fourthBytes = Buffer.from("fourth failing payload");
		const fourthHash = createHash("sha256").update(fourthBytes).digest("hex");
		failNextWriteFile = true;
		await expect(store.put(profileId, fourthHash, fourthBytes)).rejects.toThrow("ENOSPC");
		expect(filesystem.rm).toHaveBeenCalledTimes(1);
	});

	it("runs listQuarantine stats with bounded concurrency 8, aborts overdue scans between batches, and frees the NAS lane", async () => {
		const leaseId = "7ec79fc8-a1a7-4eb6-a764-4bc704d4103f";
		const files = Array.from({ length: 50 }, (_, i) => `${i.toString(16).padStart(64, "0")}.${leaseId}`);
		filesystem.readdir.mockImplementation(async (dir: string) => (dir.endsWith(profileId) ? files : [profileId]));
		let activeStats = 0;
		let peakStats = 0;
		filesystem.stat.mockImplementation(async () => {
			activeStats++;
			peakStats = Math.max(peakStats, activeStats);
			await new Promise((resolve) => setTimeout(resolve, 5));
			activeStats--;
			return { isFile: () => true, size: bytes.length };
		});
		const fastStore = new FileSystemObjectStore("/synthetic-objects", 2_000, 0, 1);
		const entries = await fastStore.listQuarantine(20);
		expect(entries).toHaveLength(20);
		expect(peakStats).toBe(8);

		let releaseFirstStat!: () => void;
		const firstStatGate = new Promise<void>((resolve) => {
			releaseFirstStat = resolve;
		});
		let statCalls = 0;
		filesystem.stat.mockImplementation(async () => {
			statCalls++;
			if (statCalls === 1) await firstStatGate;
			return { isFile: () => true, size: bytes.length };
		});
		filesystem.open.mockResolvedValue(readHandle(bytes));

		const store = new FileSystemObjectStore("/synthetic-objects", 15, 0, 1);
		await expect(store.listQuarantine(50)).rejects.toMatchObject({ status: 503 });
		releaseFirstStat();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(statCalls).toBeLessThanOrEqual(8);

		const read = await store.get(profileId, hash, bytes.length);
		expect(Buffer.from(read)).toEqual(bytes);
	});
});
