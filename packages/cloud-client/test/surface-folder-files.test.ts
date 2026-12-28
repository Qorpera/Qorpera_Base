import { describe, expect, it, vi } from "vitest";
import { CLOUD_MEMBER_FOLDER_PAGE } from "../src/cloud-member-folder.ts";
import {
	readSurfaceFolderFiles,
	type SurfaceFolderEntry,
	type SurfaceFolderReadableFile,
	type SurfaceFolderReader,
} from "../src/surface-folder-files.ts";

interface MockFile extends SurfaceFolderReadableFile {
	readonly path: string;
	readonly manifestSha256?: string;
	readonly fileSha256?: string;
	readonly mediaType?: string;
}

describe("readSurfaceFolderFiles pagination and abort handling", () => {
	it("paginates folders past 100 and 200 entries using the next cursor", async () => {
		const encoder = new TextEncoder();
		const allEntries: SurfaceFolderEntry<MockFile>[] = [];
		for (let i = 0; i < 249; i++) {
			const num = String(i).padStart(3, "0");
			allEntries.push({
				path: `studio/img-${num}.png`,
				kind: "file",
				file: {
					path: `studio/img-${num}.png`,
					bytes: 64,
					manifestSha256: "a".repeat(64),
					fileSha256: "b".repeat(64),
					mediaType: "image/png",
				},
			});
		}
		allEntries.push({
			path: "studio/zzz-tokens.json",
			kind: "file",
			file: { path: "studio/zzz-tokens.json", bytes: 16 },
		});

		const listCalls: Array<{ parent: string | null; after: string | null; limit: number }> = [];
		const folder: SurfaceFolderReader<MockFile> = {
			async list(parent, after, limit) {
				listCalls.push({ parent, after, limit });
				const start = after === null ? 0 : allEntries.findIndex((e) => e.path === after) + 1;
				const slice = allEntries.slice(start, start + limit);
				const hasMore = start + slice.length < allEntries.length;
				return {
					entries: slice,
					next: hasMore ? (slice.at(-1)?.path ?? null) : null,
				};
			},
			async readFile(file) {
				return encoder.encode(file.path === "studio/zzz-tokens.json" ? '{"ok":true}' : "");
			},
		};

		const result = await readSurfaceFolderFiles(folder, ["studio"], new AbortController().signal);
		expect(listCalls).toEqual([
			{ parent: "studio", after: null, limit: CLOUD_MEMBER_FOLDER_PAGE },
			{ parent: "studio", after: "studio/img-199.png", limit: CLOUD_MEMBER_FOLDER_PAGE },
		]);
		expect(Object.keys(result.binaries)).toHaveLength(249);
		expect(result.files).toEqual({ "studio/zzz-tokens.json": '{"ok":true}' });
	});

	it("does not invoke unread when folder listing fails due to caller abort, but reports real errors", async () => {
		const abortController = new AbortController();
		const unreadAborted = vi.fn();
		const abortingReader: SurfaceFolderReader<MockFile> = {
			async list(_parent, _after, _limit, signal) {
				abortController.abort(new Error("navigated away"));
				signal.throwIfAborted();
				return { entries: [] };
			},
			async readFile() {
				return new Uint8Array();
			},
		};
		const abortedResult = await readSurfaceFolderFiles(
			abortingReader,
			["studio"],
			abortController.signal,
			unreadAborted,
		);
		expect(abortedResult).toEqual({ files: {}, binaries: {} });
		expect(unreadAborted).not.toHaveBeenCalled();

		const unreadErrored = vi.fn();
		const failingReader: SurfaceFolderReader<MockFile> = {
			async list() {
				throw new Error("gateway 503");
			},
			async readFile() {
				return new Uint8Array();
			},
		};
		const erroredResult = await readSurfaceFolderFiles(
			failingReader,
			["studio"],
			new AbortController().signal,
			unreadErrored,
		);
		expect(erroredResult).toEqual({ files: {}, binaries: {} });
		expect(unreadErrored).toHaveBeenCalledExactlyOnceWith("studio");
	});
});
