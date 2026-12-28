import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectGatewayJournal } from "../src/journal.ts";

const hooks = vi.hoisted(() => ({
	onDirSync: undefined as ((directory: string) => Promise<void>) | undefined,
	onMkdir: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
			if (hooks.onMkdir) await hooks.onMkdir(String(args[0]));
			return actual.mkdir(...args);
		},
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const path = String(args[0]);
			const flags = args[1];
			if (hooks.onDirSync && typeof flags === "number" && !path.endsWith(".tmp") && !path.endsWith(".json")) {
				const originalSync = handle.sync.bind(handle);
				handle.sync = async () => {
					await hooks.onDirSync?.(path);
					return originalSync();
				};
			}
			return handle;
		},
	};
});

const roots: string[] = [];

async function tempRoot(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "qorpera-journal-test-"));
	roots.push(dir);
	return dir;
}

afterEach(async () => {
	hooks.onDirSync = undefined;
	hooks.onMkdir = undefined;
	while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true });
});

describe("ObjectGatewayJournal durability and admission guards", () => {
	it("rejects directory creation failures cleanly without emitting unhandled rejections", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const base = await tempRoot();
			const blocker = join(base, "not-a-dir");
			await writeFile(blocker, "file", { mode: 0o600 });
			const blockedJournal = new ObjectGatewayJournal(join(blocker, "state"), 10);
			await expect(blockedJournal.write("pending/a", { ok: true })).rejects.toThrow();

			const enospcJournal = new ObjectGatewayJournal(join(base, "enospc-state"), 10);
			hooks.onMkdir = async () => {
				throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
			};
			await expect(enospcJournal.write("pending/a", { ok: true })).rejects.toThrow("ENOSPC");

			hooks.onMkdir = undefined;
			await expect(enospcJournal.write("pending/a", { ok: true })).resolves.toBeUndefined();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("enforces MAX_TEMP_FILES in both write admission and list()", async () => {
		const base = await tempRoot();
		const stateRoot = join(base, "state");
		const pendingDir = join(stateRoot, "pending");
		await mkdir(stateRoot, { mode: 0o700 });
		await mkdir(pendingDir, { mode: 0o700 });
		await Promise.all(
			Array.from({ length: 256 }, (_, i) => writeFile(join(pendingDir, `.orphan-${i}.tmp`), "", { mode: 0o600 })),
		);

		const journal = new ObjectGatewayJournal(stateRoot, 10);
		await expect(journal.write("pending/blocked", { ok: true })).rejects.toThrow(
			"Gateway journal capacity requires operator attention",
		);
		expect(await journal.list("pending")).toEqual([]);

		await writeFile(join(pendingDir, ".orphan-256.tmp"), "", { mode: 0o600 });
		await expect(journal.list("pending")).rejects.toThrow("Gateway journal capacity requires operator attention");
	});

	it("keeps DirectoryTracker synchronized when parent fsync fails after rename or rm", async () => {
		const base = await tempRoot();
		const stateRoot = join(base, "state");
		const pendingDir = join(stateRoot, "pending");
		const journal = new ObjectGatewayJournal(stateRoot, 1);
		await journal.list("pending");

		let failNextPendingSync = true;
		hooks.onDirSync = async (directory) => {
			if (directory === pendingDir && failNextPendingSync) {
				failNextPendingSync = false;
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			}
		};
		await expect(journal.write("pending/a", { v: 1 })).rejects.toThrow("EIO");
		await expect(journal.write("pending/b", { v: 1 })).rejects.toThrow(
			"Gateway journal capacity requires operator attention",
		);
		await expect(journal.write("pending/a", { v: 2 })).resolves.toBeUndefined();

		failNextPendingSync = true;
		await expect(journal.remove("pending/a")).rejects.toThrow("EIO");
		await expect(journal.write("pending/b", { v: 3 })).resolves.toBeUndefined();
		expect(await journal.list("pending")).toEqual(["pending/b"]);
	});

	it("holds concurrent first writers until directory creation fsyncs finish", async () => {
		const base = await tempRoot();
		const stateRoot = join(base, "fresh-state");
		let inRootSync!: () => void;
		let releaseRootSync!: () => void;
		const rootSyncStarted = new Promise<void>((resolve) => {
			inRootSync = resolve;
		});
		const rootSyncGate = new Promise<void>((resolve) => {
			releaseRootSync = resolve;
		});
		let gated = true;
		hooks.onDirSync = async (directory) => {
			if (gated && directory === stateRoot) {
				gated = false;
				inRootSync();
				await rootSyncGate;
			}
		};

		const journal = new ObjectGatewayJournal(stateRoot, 10);
		let resolvedCount = 0;
		const first = journal.write("pending/a", { a: 1 }).then(() => {
			resolvedCount++;
		});
		await rootSyncStarted;
		const second = journal.write("pending/b", { b: 2 }).then(() => {
			resolvedCount++;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 25));
		expect(resolvedCount).toBe(0);
		releaseRootSync();
		await Promise.all([first, second]);
		expect(resolvedCount).toBe(2);
		expect(await journal.list("pending")).toEqual(["pending/a", "pending/b"]);
	});

	it("rotates audit.jsonl across bounded segments and fsyncs the root only on create or rotate", async () => {
		const base = await tempRoot();
		const stateRoot = join(base, "audit-state");
		await mkdir(stateRoot, { mode: 0o700 });
		let rootSyncs = 0;
		hooks.onDirSync = async (directory) => {
			if (directory === stateRoot) rootSyncs++;
		};
		const journal = new ObjectGatewayJournal(stateRoot, 10, {
			maxAuditBytes: 16 * 1024,
			auditRotatedSegments: 3,
		});
		const payload = "x".repeat(4000);
		await journal.audit({ event: "e", seq: 0, payload });
		expect(rootSyncs).toBe(1);
		await journal.audit({ event: "e", seq: 1, payload });
		await journal.audit({ event: "e", seq: 2, payload });
		expect(rootSyncs).toBe(1);
		for (let seq = 3; seq < 25; seq++) {
			await journal.audit({ event: "e", seq, payload });
		}
		expect(rootSyncs).toBeGreaterThan(1);
		const files = (await readdir(stateRoot)).filter((name) => name.startsWith("audit.")).sort();
		expect(files).toEqual(["audit.1.jsonl", "audit.2.jsonl", "audit.3.jsonl", "audit.jsonl"]);
		const latest = await readFile(join(stateRoot, "audit.jsonl"), "utf8");
		expect(latest).toContain('"seq":24');
	});

	it("rotates audit logs at capacity with 0600 permissions and retains the latest 3 generations", async () => {
		const root = await tempRoot();
		const journal = new ObjectGatewayJournal(root, 10, { maxAuditBytes: 16 * 1024 });
		const pad = "x".repeat(8 * 1024);

		for (let i = 0; i < 6; i++) {
			await journal.audit({ seq: i, pad });
		}

		const files = (await readdir(root)).filter((name) => name.startsWith("audit.")).sort();
		expect(files).toEqual(["audit.1.jsonl", "audit.2.jsonl", "audit.3.jsonl", "audit.jsonl"]);
		expect(files).not.toContain("audit.4.jsonl");

		const activeStat = await lstat(join(root, "audit.jsonl"));
		expect(activeStat.mode & 0o777).toBe(0o600);
		const rotatedStat = await lstat(join(root, "audit.1.jsonl"));
		expect(rotatedStat.mode & 0o777).toBe(0o600);

		const seqs: number[] = [];
		for (const file of ["audit.3.jsonl", "audit.2.jsonl", "audit.1.jsonl", "audit.jsonl"]) {
			const content = await readFile(join(root, file), "utf8");
			for (const line of content.trim().split("\n")) {
				seqs.push((JSON.parse(line) as { seq: number }).seq);
			}
		}
		expect(seqs).toEqual([2, 3, 4, 5]);
	});
});
