import { APP_ICONS_FOLDER } from "@qorpera/cloud-client/app-icons";
import { companyPathKey, osRelative } from "@qorpera/cloud-client/company-state-files";
import {
	APP_MANIFEST,
	APP_MANIFEST_MAX_BYTES,
	APPS_FOLDER,
	appPath,
	parseAppManifest,
} from "@qorpera/cloud-client/interface-apps";
import { type JsonValue, UUID_PATTERN } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	type CloudCompanyFolderUnit,
	sha256Hex,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { refuseRetiredPath } from "./cloud-folder-app-retired.ts";
import {
	cloudFolderRefusal,
	mutationText,
	OPERATION_KEY,
	operationKey,
	path,
	TOOL_VERSION,
	unavailable,
	version,
} from "./cloud-folder-file-tools.ts";
import { FolderImageRefusal, type FolderImageView, folderImageView, oneImageAtATime } from "./cloud-folder-images.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContent,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import {
	CLOUD_PICTURE_MS,
	type CloudPictureChannel,
	CloudPictureFailure,
	type CloudPictureMade,
	CloudPictureUnavailable,
	cloudPictureInput,
	MAX_CLOUD_PICTURE_BYTES,
	MAX_CLOUD_PICTURE_PROMPT_BYTES,
} from "./cloud-picture-channel.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import { fitsOneResult } from "./cloud-worker-tools.ts";

const MIB = 1024 * 1024;
const REMEMBERED_CALLS = 256;
const REMEMBERED_PICTURES = 4;

export const CLOUD_MAKE_PICTURE_DESCRIPTION = [
	"Make one picture of something that does not exist yet (the company's own product idea, a scene, a look, an illustration for an app) and save it as a PNG at path; one picture per call. A real thing is shown by its real picture: for a real product, person or place, or a competitor's product, save a screenshot of the maker's own picture instead. A generated picture is never passed off as a photo of something real: where an app shows one, it says drawn or illustration.",
	"The answer shows you the picture: look at it, and when it is not good enough, call again with a better prompt and a new operationKey, with the answer's version as expectedVersion to replace it. The result's state is applied only when it was saved.",
	`path ends in .png, in a folder that exists (COMPANY_FILE_PARENT_MISSING otherwise: make it with company_mkdir); pictures for an app go into its folder, such as apps/<name>/pictures/, before the save_app that shows them. A picture is at most ${MAX_CLOUD_PICTURE_BYTES / MIB} MiB. Each picture uses the member's own ChatGPT plan, which limits how many it makes: make the ones the work needs.`,
].join("\n");

const SAVED_NEXT =
	"Saved. Look at the picture: if it is not good enough, call again with a better prompt, a new operationKey and this version as expectedVersion.";

const pagesPath = (targetPath: string): boolean =>
	/^(?:interfaces|tables)\//.test(osRelative(companyPathKey(targetPath)) ?? "");

function pictureRefusal(error: unknown): never {
	if (error instanceof CloudPictureUnavailable)
		throw new CloudToolRefusal(
			"PICTURES_UNAVAILABLE: this run's login cannot make pictures (they are made on a Codex sign-in to ChatGPT); nothing was made or saved. Go on without the picture, or tell the member.",
		);
	if (!(error instanceof CloudPictureFailure)) throw error;
	const minutes = Math.round(CLOUD_PICTURE_MS / 60_000);
	const words: Record<CloudPictureFailure["reason"], string> = {
		picture_limit: `PICTURE_LIMIT_REACHED: the member's ChatGPT has no pictures left for now${
			error.resetsAt === undefined ? "" : `, until about ${new Date(error.resetsAt * 1000).toISOString()}`
		}; nothing was saved. Do not try again before then: go on without the picture, or tell the member.`,
		usage_limit:
			"USAGE_LIMIT_REACHED: the member's ChatGPT usage limit stopped the picture; nothing was saved. Try again later, or go on without it.",
		spend_cap:
			"GEMINI_SPEND_CAP_REACHED: the member's monthly Gemini API spend cap was reached; nothing was saved. Go on without the picture, and tell the member in one line.",
		billing_required:
			"GEMINI_BILLING_REQUIRED: the member's Gemini API key does not have billing or credits enabled for image generation; nothing was saved. Go on without the picture, and tell the member in one line.",
		refused:
			"PICTURE_REFUSED: the picture generator refused this prompt or could not draw it; nothing was saved. Change the prompt (leave out real people, brands and anything unsafe) and call again with a new operationKey; if it fails again, go on without it.",
		free_plan:
			"NO_PICTURE_FREE_PLAN: this member's ChatGPT plan is Free, which makes no pictures. Nothing was saved. Go on without a generated picture, and tell the member in one line that their plan makes no pictures.",
		no_picture:
			"NO_PICTURE: no picture was made: the image tool was not used, and why is not known (the prompt may have been declined, or this sign-in may make no pictures). Nothing was saved. Change the prompt (leave out real people, brands and anything unsafe) and call once more with a new operationKey; if no picture comes again, go on without one and tell the member in one line.",
		timeout: `PICTURE_TIMEOUT: no picture came back within ${minutes} minutes; nothing was saved. Call again once with a new operationKey; if it fails again, go on without it.`,
		invalid:
			"PICTURE_UNUSABLE: what the generator gave back is not a usable PNG; nothing was saved. Call again once with a new operationKey.",
		too_large: `PICTURE_TOO_LARGE: the picture is larger than ${MAX_CLOUD_PICTURE_BYTES / MIB} MiB, more than any picture may be; nothing was saved. Ask for a simpler picture with a new operationKey.`,
		busy: "PICTURE_BUSY: another picture is being made in this run; call again once it is done.",
		failed:
			"PICTURE_FAILED: the picture could not be made now; nothing was saved. Call again once with a new operationKey; if it fails again, go on without it.",
	};
	throw new CloudToolRefusal(words[error.reason]);
}

export async function cloudPictureForeignOwner(
	folder: CloudCompanyFolderClient,
	targetPath: string,
	owner: string,
	signal: AbortSignal,
): Promise<boolean> {
	const app = appPath(targetPath);
	if (!app) return false;
	await refuseRetiredPath(folder, targetPath, signal, "saved");
	let stored: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>> = null;
	try {
		stored = await folder.readText(`${APPS_FOLDER}/${app.name}/${APP_MANIFEST}`, APP_MANIFEST_MAX_BYTES, signal);
	} catch (error) {
		if (!(error instanceof CloudCompanyPathNotText)) unavailable(error, "saved");
	}
	const parsed = stored ? parseAppManifest(stored.text) : null;
	return parsed?.ok === true && parsed.manifest.owner !== owner.toLowerCase();
}

interface PictureRequest {
	readonly operationKey: string;
	readonly path: string;
	readonly prompt: string;
	readonly expectedVersion: string | null;
	readonly foreignOwner?: true;
}

export function cloudPictureTool(options: {
	folder: CloudCompanyFolderClient;
	operations: CloudNativeToolOperations;
	identity: CloudNativeToolIdentity;
	pictures: CloudPictureChannel;
}): CloudNativeTool {
	const { folder, operations, identity, pictures } = options;
	const owner = identity.staffAgentId.toLowerCase();
	// WHY: Ledger has no read-only lookup by operationKey, so caching answered calls avoids generating a second paid picture on replay.
	const answered = new Map<string, { readonly call: string; reply: CloudToolContent | null }>();
	const remember = (key: string, call: string, reply: CloudToolContent | null): void => {
		answered.delete(key);
		answered.set(key, { call, reply });
		while (answered.size > REMEMBERED_CALLS) answered.delete(answered.keys().next().value as string);
		let pictured = 0;
		for (const entry of [...answered.values()].reverse()) {
			if (!entry.reply?.image) continue;
			if (++pictured <= REMEMBERED_PICTURES) continue;
			const { image: _image, ...answer } = entry.reply;
			entry.reply = answer;
		}
	};
	const read = async (target: string, signal: AbortSignal): Promise<CloudCompanyFolderEntry | null> => {
		try {
			return (await folder.read(target, signal)).entry;
		} catch (error) {
			return unavailable(error, "saved");
		}
	};
	return {
		name: "make_picture" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		images: true,
		description: CLOUD_MAKE_PICTURE_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["operationKey", "path", "prompt"],
			properties: {
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				path: { type: "string", maxLength: 4096, description: "Where the PNG goes in the company folder." },
				prompt: {
					type: "string",
					minLength: 1,
					maxLength: MAX_CLOUD_PICTURE_PROMPT_BYTES,
					description:
						"A short description of what to draw: the subject, the view, the light and the background; for a thing that will stand on a page, a plain or transparent-looking background.",
				},
				expectedVersion: {
					type: ["string", "null"],
					pattern: UUID_PATTERN.source,
					description:
						"Left out for a new file; to replace one, the version company_read or the last answer reported (a changed version is COMPANY_FILE_VERSION_CHANGED, and nothing is saved).",
				},
			},
		},
		parseArguments(value) {
			const keys = ["operationKey", "path", "prompt", "expectedVersion"];
			if (
				value === null ||
				typeof value !== "object" ||
				Array.isArray(value) ||
				Object.keys(value).some((key) => !keys.includes(key)) ||
				!["operationKey", "path", "prompt"].every((key) => Object.hasOwn(value, key))
			)
				throw new CloudToolArgumentRefusal(
					"make_picture takes operationKey, path and prompt, and may take expectedVersion, and nothing else",
				);
			const target = path(value.path, false);
			if (!target.toLowerCase().endsWith(".png"))
				throw new CloudToolArgumentRefusal("path must end in .png: the picture is saved as a PNG");
			const app = appPath(target);
			if (app?.inner.toLowerCase().startsWith(`${APP_ICONS_FOLDER}/`))
				throw new CloudToolArgumentRefusal(
					"an app's icons are SVG drawings that save_app writes: put the picture in another folder of the app, such as pictures/",
				);
			let prompt: string;
			try {
				prompt = cloudPictureInput({ prompt: value.prompt as string }).prompt;
			} catch {
				throw new CloudToolArgumentRefusal(
					`prompt must be plain text of 1 to ${MAX_CLOUD_PICTURE_PROMPT_BYTES} bytes (line breaks allowed)`,
				);
			}
			return {
				operationKey: operationKey(value.operationKey),
				path: target,
				prompt,
				expectedVersion: value.expectedVersion === undefined ? null : version(value.expectedVersion, true),
			};
		},
		async prepare(value, context) {
			const request = value as unknown as PictureRequest;
			return (await cloudPictureForeignOwner(folder, request.path, owner, context.signal))
				? ({ ...request, foreignOwner: true } as unknown as JsonValue)
				: value;
		},
		refused: cloudFolderRefusal,
		async execute(value, context) {
			const request = value as unknown as PictureRequest;
			if (!operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
			context.observation?.update({ inputBytes: Buffer.byteLength(request.prompt) });
			const call = sha256Hex(
				Buffer.from(
					cloudToolJsonText({
						path: request.path,
						expectedVersion: request.expectedVersion,
						prompt: request.prompt,
					}),
					"utf8",
				),
			);
			const earlier = answered.get(request.operationKey);
			if (earlier) {
				if (earlier.call !== call)
					throw new CloudToolRefusal(
						"OPERATION_KEY_USED: this operationKey was used for another picture in this run; nothing was made. Use a new operationKey for a new picture.",
					);
				if (earlier.reply === null) throw new Error("An earlier call of this picture has an unconfirmed outcome");
				const state = (earlier.reply.value as Record<string, JsonValue> | null)?.state;
				if ((state === "applied" || state === "proposed") && pagesPath(request.path))
					await folder.noteInterfaceChanges(context.signal);
				return { ...earlier.reply };
			}
			await refuseRetiredPath(folder, request.path, context.signal, "saved");
			const parent = request.path.split("/").slice(0, -1).join("/");
			if (parent !== "") {
				const into = await read(parent, context.signal);
				if (into === null)
					throw new CloudToolRefusal(
						"COMPANY_FILE_PARENT_MISSING: nothing was made; the folder this path goes in does not exist. When it is where the picture belongs, create it with company_mkdir first (outermost first) and call again; otherwise save the picture in a folder that exists.",
					);
				if (into.kind !== "folder")
					throw new CloudToolRefusal(
						"COMPANY_FILE_PARENT_MISSING: nothing was made; what this path goes in is a file or a link, not a folder. Save the picture in a folder.",
					);
			}
			const at = await read(request.path, context.signal);
			if (at?.kind === "folder")
				throw new CloudToolRefusal(
					"COMPANY_FILE_NOT_A_FILE: nothing was made; that path is a folder. Give the picture a file's path ending in .png.",
				);
			if (at?.kind === "symlink")
				throw new CloudToolRefusal(
					"COMPANY_FILE_IS_A_LINK: nothing was made; that path is a link, and make_picture never follows or replaces one. Choose another path.",
				);
			let made: CloudPictureMade;
			try {
				made = await pictures.make({ prompt: request.prompt }, context.signal);
			} catch (error) {
				return pictureRefusal(error);
			}
			if (made.png.byteLength > MAX_CLOUD_PICTURE_BYTES) pictureRefusal(new CloudPictureFailure("too_large"));
			let view: FolderImageView;
			try {
				view = await oneImageAtATime(context.signal, async () =>
					folderImageView(made.png, { fastPathValidPng: true }),
				);
			} catch (error) {
				if (!(error instanceof FolderImageRefusal)) throw error;
				return pictureRefusal(new CloudPictureFailure("invalid"));
			}
			if (view.format !== "png") pictureRefusal(new CloudPictureFailure("invalid"));
			const fileSha256 = sha256Hex(made.png);
			const revised =
				made.revisedPrompt !== undefined && made.revisedPrompt !== request.prompt
					? Buffer.byteLength(made.revisedPrompt) <= MAX_CLOUD_PICTURE_PROMPT_BYTES && !made.revisedPromptCut
						? { revisedPrompt: made.revisedPrompt }
						: { revisedPromptCut: true as const }
					: {};
			let content: CloudToolContent;
			try {
				content = await operations.execute({
					operation: {
						tool: "make_picture",
						toolVersion: TOOL_VERSION,
						logicalOperationKey: request.operationKey,
						arguments: {
							path: request.path,
							expectedVersion: request.expectedVersion,
							promptSha256: sha256Hex(Buffer.from(request.prompt, "utf8")),
						},
						target: { path: request.path },
						requiresCompanyRevision: true,
					},
					authorize: async () => {},
					refused: cloudFolderRefusal,
					perform: async (_operation, { receiptId, signal }) => {
						const key = `make_picture:${sha256Hex(Buffer.from(request.operationKey, "utf8"))}`;
						const unit: CloudCompanyFolderUnit = {
							op: "write",
							path: request.path,
							content: { bytes: made.png, mediaType: "image/png" },
							...(request.expectedVersion === null ? {} : { expectedVersion: request.expectedVersion }),
						};
						const committed = await folder.commit(key, [unit], { receiptId }, signal);
						const result = committed.units[0];
						if (!result) throw new Error("Company folder commit answered no unit");
						const answer: Record<string, JsonValue> = {
							...(JSON.parse(
								mutationText(
									"company_write",
									{ operationKey: request.operationKey, path: request.path },
									receiptId,
									result,
								),
							) as Record<string, JsonValue>),
							kind: "picture",
							mediaType: "image/png",
							bytes: made.png.byteLength,
							fileSha256,
							width: view.width,
							height: view.height,
							shownWidth: view.shownWidth,
							shownHeight: view.shownHeight,
							imageSha256: view.sha256,
							...(made.transparent === undefined ? {} : { transparent: made.transparent }),
							...(result.outcome === "saved" ? { next: SAVED_NEXT } : {}),
						};
						if (fitsOneResult(cloudToolJsonText({ ...answer, ...revised }))) Object.assign(answer, revised);
						else if (Object.keys(revised).length > 0) answer.revisedPromptCut = true;
						return {
							content: { kind: "json", value: answer },
							folderCommitId: committed.commitId,
							...(result.outcome === "waiting_for_review" ? { proposed: true as const } : {}),
						};
					},
					signal: context.signal,
					...(context.observation ? { observation: context.observation } : {}),
				});
			} catch (error) {
				if (!(error instanceof CloudToolRefusal)) remember(request.operationKey, call, null);
				throw error;
			}
			if (content.kind !== "json" || content.value === null || typeof content.value !== "object")
				throw new Error("A picture's answer is not its JSON");
			const answer = content.value as Record<string, JsonValue>;
			const shown =
				(answer.state === "applied" || answer.state === "proposed") &&
				answer.fileSha256 === fileSha256 &&
				answer.imageSha256 === view.sha256 &&
				fitsOneResult(cloudToolJsonText(answer));
			const plain: CloudToolContent = { kind: "json", value: answer };
			const reply = shown ? { ...plain, image: { png: view.png, sha256: view.sha256 } } : plain;
			remember(request.operationKey, call, reply);
			if (pagesPath(request.path)) await folder.noteInterfaceChanges(context.signal);
			return reply;
		},
	};
}
