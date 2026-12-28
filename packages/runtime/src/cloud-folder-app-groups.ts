import {
	APP_DRAWER_PAGES,
	APP_GROUP_KEY_PREFIX,
	APP_GROUP_LEVELS,
	APP_GROUP_NAME_MAX_CHARS,
	APP_GROUPS_MAX_BYTES,
	APP_GROUPS_PATH,
	type AppGroupNode,
	appGroupName,
	appGroupSlug,
	isAppDrawerKey,
	isAppGroupId,
	parseAppGroups,
	writeAppGroups,
} from "@qorpera/cloud-client/app-groups";
import { AGENT_COLOURS, type AgentColour } from "@qorpera/cloud-client/company-state-shared";
import {
	APP_MANIFEST,
	APP_MANIFEST_MAX_BYTES,
	APPS_FOLDER,
	parseAppManifest,
} from "@qorpera/cloud-client/interface-apps";
import { isInterfaceName } from "@qorpera/cloud-client/interfaces";
import type { JsonValue } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	type CloudCompanyFolderFileEntry,
	type CloudCompanyFolderUnit,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { type RetiredAppsRead, readRetiredApps } from "./cloud-folder-app-retired.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
import { fitListCount, folderWriterRefusal, releaseToolText } from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContent,
	CloudToolRefusal,
	cloudToolJsonText,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import { fitsOneResult } from "./cloud-worker-tools.ts";

const TOOL_VERSION = "folder-v2/1";
const RELEASE_NAMESPACE = "qorpera.company-file-release/v1";
const ACTIONS = ["list", "create_group", "rename_group", "colour_group", "ungroup", "move"] as const;
type Action = (typeof ACTIONS)[number];
const FIELDS: Record<Action, { required: readonly string[]; optional: readonly string[] }> = {
	list: { required: [], optional: ["cursor"] },
	create_group: { required: ["name"], optional: ["parent", "items", "colour"] },
	rename_group: { required: ["group", "name"], optional: [] },
	colour_group: { required: ["group", "colour"], optional: [] },
	ungroup: { required: ["group"], optional: [] },
	move: { required: ["item", "group"], optional: ["before"] },
};
const ITEMS_MAX = 64;
const APPS_MAX = 500;
const READS_AT_ONCE = 8;
const HEAD = ["# Apps", "The company's apps in the drawer, kept by its agents with organize_apps."];
const TITLES: Record<string, string> = {
	"page:mailbox": "Mailbox",
	"page:members": "Members",
	"page:bank": "Bank",
	concepts: "Concepts",
	"whats-new": "What's new",
};

export interface OrganizeAppsRequest {
	readonly action: Action;
	readonly name?: string;
	readonly parent?: string | null;
	readonly group?: string | null;
	readonly items?: readonly string[];
	readonly item?: string;
	readonly before?: string | null;
	readonly cursor?: number;
	readonly colour?: AgentColour | null;
}

type Node =
	| { kind: "item"; key: string; words: string }
	| { kind: "group"; id: string; name: string; items: Node[]; colour?: AgentColour };

interface AppsFolderSnapshot {
	readonly names: readonly string[];
	readonly folders: ReadonlySet<string>;
	readonly appsUsable: boolean;
	readonly appsExists: boolean;
	readonly reads: readonly CloudCompanyFolderEntry[];
}

interface Company {
	readonly have: readonly string[];
	readonly titles: ReadonlyMap<string, string>;
	readonly unposted: ReadonlySet<string>;
	readonly retired: ReadonlySet<string>;
	readonly folders: ReadonlySet<string>;
	readonly concepts: ReadonlySet<string>;
	readonly appsUsable: boolean;
	readonly appsExists: boolean;
	readonly reads: readonly CloudCompanyFolderEntry[];
}

export const ORGANIZE_APPS_DESCRIPTION = [
	"Sort the company's apps into groups in the apps drawer, where every member opens the company's pages and apps (Mailbox, Members, Bank, each posted app, Concepts, What's new). A group is a tile that opens into its apps, as agents sit in sidebar sections. The layout is the company's, the file apps/groups.md: no member approval is needed, and every member sees a change at once.",
	"Actions:",
	"- list: the layout as the drawer shows it, one line each in the file's own form: each entry by its key (page:mailbox, page:members, page:bank, app:<name>, concepts, whats-new) with its title, in its group; the groups by id and name, with how many apps they hold and their colour; the loose entries last. A long layout comes in pages: call again with the cursor it answers. An app that is not posted shows only once it is posted.",
	"- create_group: a group called name, answering its id (a group of that name already there is that group); parent puts it inside another group, items moves those keys (or group:<id>) into it, in order, and colour gives it a colour.",
	"- rename_group: group gets name; its id stays. colour_group: group gets colour, or none with null. ungroup: group goes, and what was in it stands where it stood.",
	"- move: item (a key, or group:<id>) goes into group, or loose with group null, before the entry named by before, else last.",
	"A change answers what it did, and list shows the layout after it; a change already made saves nothing and says so; when one is refused because the file changed since it was read, call again. A third group level, a key the company does not have and a colour off the palette are refused. save_app takes group, to put a new app in a group as it is made.",
	"How to sort: group by what the founder thinks in (a product, a customer, a piece of work), not by agent, by kind of page (such as Reports) or by date. Name a group in one to three of the company's own words. The basics (Mailbox, Bank, the finances, Members) stay loose at the front. Two group levels at most, three to twelve apps in a group; a group of one app is ungrouped. Give every group a colour that sets it apart and fits its product or area; a group inside a group takes its parent's, so leave its own unset. Members' own colours and changes in their own drawer are theirs and win there; you sort the company's layout. After a change, say it in one line to the member who asked.",
].join("\n");

const groupRef = (value: unknown, label: string): string => {
	const id =
		typeof value === "string" && value.startsWith(APP_GROUP_KEY_PREFIX)
			? value.slice(APP_GROUP_KEY_PREFIX.length)
			: value;
	if (typeof id !== "string" || !isAppGroupId(id))
		throw new CloudToolArgumentRefusal(`${label} must be a group's id from organize_apps list, such as trips`);
	return id;
};

const entryRef = (value: unknown, label: string): string => {
	if (typeof value === "string" && value.startsWith(APP_GROUP_KEY_PREFIX))
		return `${APP_GROUP_KEY_PREFIX}${groupRef(value, label)}`;
	if (typeof value !== "string" || !isAppDrawerKey(value))
		throw new CloudToolArgumentRefusal(
			`${label} must be a key from organize_apps list (page:mailbox, page:members, page:bank, app:<name>, concepts, whats-new) or group:<id>`,
		);
	return value;
};

export function parseOrganizeAppsArguments(value: JsonValue): OrganizeAppsRequest {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new CloudToolArgumentRefusal("organize_apps takes an object with action");
	const a = value as Record<string, JsonValue>;
	const action = a.action as Action;
	if (!ACTIONS.includes(action)) throw new CloudToolArgumentRefusal(`action must be one of ${ACTIONS.join(", ")}`);
	const fields = FIELDS[action];
	if (
		Object.keys(a).some((key) => key !== "action" && !fields.required.includes(key) && !fields.optional.includes(key))
	)
		throw new CloudToolArgumentRefusal(
			`${action} takes ${[...fields.required, ...fields.optional].join(", ") || "nothing else"}`,
		);
	const missing = fields.required.find((key) => !Object.hasOwn(a, key));
	if (missing) throw new CloudToolArgumentRefusal(`${action} needs ${missing}`);
	const request: Record<string, unknown> = { action };
	if (Object.hasOwn(a, "name")) {
		const name = typeof a.name === "string" ? appGroupName(a.name) : null;
		if (name === null)
			throw new CloudToolArgumentRefusal(
				`name must be one line of 1 to ${APP_GROUP_NAME_MAX_CHARS} characters: one to three words`,
			);
		request.name = name;
	}
	if (Object.hasOwn(a, "parent")) request.parent = a.parent === null ? null : groupRef(a.parent, "parent");
	if (Object.hasOwn(a, "group"))
		request.group = action === "move" && a.group === null ? null : groupRef(a.group, "group");
	if (Object.hasOwn(a, "items")) {
		if (!Array.isArray(a.items) || a.items.length > ITEMS_MAX)
			throw new CloudToolArgumentRefusal(`items must be a list of at most ${ITEMS_MAX} keys`);
		const items = a.items.map((item) => entryRef(item, "each of items"));
		request.items = [...new Set(items)];
	}
	if (Object.hasOwn(a, "item")) request.item = entryRef(a.item, "item");
	if (Object.hasOwn(a, "cursor")) {
		if (typeof a.cursor !== "number" || !Number.isSafeInteger(a.cursor) || a.cursor < 0 || a.cursor > 100000)
			throw new CloudToolArgumentRefusal("cursor must be the cursor a page of list answered");
		request.cursor = a.cursor;
	}
	if (Object.hasOwn(a, "before")) request.before = a.before === null ? null : entryRef(a.before, "before");
	if (Object.hasOwn(a, "colour")) {
		const colour = a.colour === null ? null : AGENT_COLOURS.find((name) => name === a.colour);
		if (colour === undefined)
			throw new CloudToolArgumentRefusal(
				`colour must be one of the palette's colours (${AGENT_COLOURS.join(", ")}), or null for none`,
			);
		if (colour !== null || action === "colour_group") request.colour = colour;
	}
	return request as unknown as OrganizeAppsRequest;
}

export function cloudAppGroupsTool(options: {
	folder: CloudCompanyFolderClient;
	operations: CloudNativeToolOperations;
	identity: CloudNativeToolIdentity;
}): CloudNativeTool {
	const { folder, operations, identity } = options;
	return {
		name: "organize_apps" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		parallelRead: (value) =>
			value !== null && typeof value === "object" && !Array.isArray(value) && value.action === "list",
		description: ORGANIZE_APPS_DESCRIPTION,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: [...ACTIONS] },
				name: { type: "string", minLength: 1, maxLength: APP_GROUP_NAME_MAX_CHARS },
				parent: { type: ["string", "null"], maxLength: 46 },
				group: { type: ["string", "null"], maxLength: 46 },
				items: { type: "array", maxItems: ITEMS_MAX, items: { type: "string", maxLength: 80 } },
				item: { type: "string", maxLength: 80 },
				before: { type: ["string", "null"], maxLength: 80 },
				cursor: { type: "integer", minimum: 0, maximum: 100000 },
				colour: { type: ["string", "null"], enum: [...AGENT_COLOURS, null] },
			},
		},
		parseArguments: (value) => parseOrganizeAppsArguments(value) as unknown as JsonValue,
		async execute(value, context) {
			const request = value as unknown as OrganizeAppsRequest;
			context.signal.throwIfAborted();
			if (request.action !== "list" && !operations.completesFolderCommits)
				throw new Error("This run cannot complete folder writes");
			const [found, folderSnapshot, retiredRead] = await Promise.all([
				readGroups(folder, context.signal),
				readAppsFolder(folder, context.signal),
				request.action === "list"
					? readRetiredApps(folder, context.signal, "saved")
					: Promise.resolve<RetiredAppsRead | null>(null),
			]);
			const file = found ? parseAppGroups(found.text) : { head: HEAD, items: [], notes: [], retired: [] };
			const read = structuredClone(file.items) as Node[];
			const tree = structuredClone(read);
			const retired = [...file.retired];
			const company = await loadCompanyDetails(folder, folderSnapshot, retiredRead, request, tree, context.signal);
			const reads = [...company.reads, ...(found ? [found.entry] : [])];
			const show = (extra: Record<string, unknown>) =>
				cloudToolJsonText({
					schema: "qorpera.app-groups/v1",
					action: request.action,
					file: APP_GROUPS_PATH,
					...extra,
					next: "organize_apps list shows the layout",
				});
			const answer = async (rawOutput: string, alreadyRedacted = false): Promise<CloudToolContent> => {
				const text = alreadyRedacted ? rawOutput : redactCloudWebhookSecrets(rawOutput);
				if (!fitsOneResult(text)) throw new Error("An organize_apps answer is larger than one tool result");
				context.observation?.update({ outputBytes: Buffer.byteLength(text) });
				const released = await releaseToolText({
					folder,
					runId: identity.runId,
					callId: context.callId,
					namespace: RELEASE_NAMESPACE,
					rawOutput: text,
					alreadyRedacted: true,
					reads: reads.map(cloudCompanyFolderRelease),
					signal: context.signal,
				});
				return { kind: "text", value: released };
			};
			if (request.action === "list") return answer(listPage(read, company, request.cursor ?? 0), true);
			const made = apply(request, tree, retired, company);
			if (shape(tree, retired) === shape(read, file.retired))
				return answer(show({ changed: false, ...made, note: "Already so: nothing changed" }));
			const tidied = tidy(tree, company);
			const text = writeAppGroups({ ...file, items: tree, retired });
			if (new TextEncoder().encode(text).byteLength > APP_GROUPS_MAX_BYTES)
				throw new CloudToolRefusal(
					`${APP_GROUPS_PATH} would be larger than ${APP_GROUPS_MAX_BYTES / 1024} KiB: take groups away or move fewer notes into it first`,
				);
			const unit = groupsUnit(text, found?.entry ?? null, company);
			const content = await operations.execute({
				operation: {
					tool: "organize_apps",
					toolVersion: TOOL_VERSION,
					logicalOperationKey: `apps-layout:${context.callId}`,
					arguments: { ...request } as unknown as Record<string, JsonValue>,
					target: { path: APP_GROUPS_PATH },
					requiresCompanyRevision: true,
				},
				authorize: async () => {},
				refused: folderWriterRefusal,
				perform: async (_operation, { receiptId, signal }) => {
					const committed = await folder.commit(`apps-layout:${receiptId}`, [unit], { receiptId }, signal);
					const written = committed.units[0];
					if (!written || committed.units.length !== 1)
						throw new Error("Company folder commit answered other units");
					const value =
						written.outcome === "saved"
							? show({ changed: true, ...made, ...named("tidied", tidied) })
							: show({
									changed: false,
									refused:
										written.outcome === "conflict"
											? `${APP_GROUPS_PATH} changed since it was read; nothing changed: call again`
											: written.problems.length
												? written.problems.map((problem) => problem.message).join("; ")
												: `Not saved (${written.reason ?? written.outcome})`,
								});
					return { content: { kind: "text", value }, folderCommitId: committed.commitId };
				},
				signal: context.signal,
				...(context.observation ? { observation: context.observation } : {}),
			});
			if (content.kind !== "text") throw new Error("organize_apps answered no text");
			try {
				return await answer(content.value);
			} catch (error) {
				if (error instanceof CloudToolRefusal)
					throw new Error("A committed answer could not be released", { cause: error });
				throw error;
			}
		},
	};
}

export async function placeAppInGroup(
	folder: CloudCompanyFolderClient,
	name: string,
	groupId: string,
	signal: AbortSignal,
): Promise<{
	readonly unit: CloudCompanyFolderUnit | null;
	readonly read: CloudCompanyFolderFileEntry;
	readonly placed: "added" | "already_listed";
}> {
	const found = await readGroups(folder, signal);
	const file = found ? parseAppGroups(found.text) : null;
	const tree = structuredClone(file?.items ?? []) as Node[];
	const at = findGroup(tree, groupId);
	if (!found || !file || !at)
		throw new CloudToolRefusal(
			`APP_GROUP_NOT_FOUND: ${APP_GROUPS_PATH} has no group ${groupId}; organize_apps list shows the groups and create_group makes one`,
		);
	const key = `app:${name}`;
	if (findItem(tree, key)) return { unit: null, read: found.entry, placed: "already_listed" };
	at.group.items.push({ kind: "item", key, words: "" });
	const text = writeAppGroups({ ...file, items: tree });
	if (new TextEncoder().encode(text).byteLength > APP_GROUPS_MAX_BYTES)
		throw new CloudToolRefusal(
			`APP_GROUP_FULL: ${APP_GROUPS_PATH} would be larger than ${APP_GROUPS_MAX_BYTES / 1024} KiB; leave group out`,
		);
	return {
		unit: {
			op: "write",
			path: found.entry.path,
			content: { text, mediaType: found.entry.file.mediaType },
			expectedVersion: found.entry.version,
		},
		read: found.entry,
		placed: "added",
	};
}

async function readGroups(
	folder: CloudCompanyFolderClient,
	signal: AbortSignal,
): Promise<{ entry: CloudCompanyFolderFileEntry; text: string } | null> {
	try {
		return await folder.readText(APP_GROUPS_PATH, 16 * APP_GROUPS_MAX_BYTES, signal);
	} catch (error) {
		if (error instanceof CloudCompanyPathNotText)
			throw new CloudToolRefusal(
				`${APP_GROUPS_PATH} is not a text file of at most 1 MiB; replace it with company_write or company_delete first`,
			);
		return unavailable(error, "saved");
	}
}

async function readAppsFolder(folder: CloudCompanyFolderClient, signal: AbortSignal): Promise<AppsFolderSnapshot> {
	const reads: CloudCompanyFolderEntry[] = [];
	let apps: CloudCompanyFolderEntry | null;
	try {
		apps = (await folder.read(APPS_FOLDER, signal)).entry;
	} catch (error) {
		return unavailable(error, "saved");
	}
	if (apps === null) return { names: [], folders: new Set(), appsUsable: true, appsExists: false, reads };
	reads.push(apps);
	if (apps.kind !== "folder") return { names: [], folders: new Set(), appsUsable: false, appsExists: true, reads };
	let listed: CloudCompanyFolderEntry[];
	try {
		listed = (await folder.listAll(APPS_FOLDER, { maxEntries: APPS_MAX }, signal)).entries;
	} catch (error) {
		if (error instanceof Error && /more entries than its bound/.test(error.message))
			throw new CloudToolRefusal(
				`The company has more than ${APPS_MAX} entries in apps/, more than this tool reads`,
			);
		return unavailable(error, "saved");
	}
	reads.push(...listed);
	const names = listed
		.filter((entry) => entry.kind === "folder")
		.map((entry) => entry.path.slice(APPS_FOLDER.length + 1))
		.filter((name) => isInterfaceName(name))
		.sort();
	return { names, folders: new Set(names), appsUsable: true, appsExists: true, reads };
}

function manifestNamesNeeded(
	snapshot: AppsFolderSnapshot,
	request: OrganizeAppsRequest,
	tree: Node[],
): readonly string[] {
	if (!snapshot.appsUsable || !snapshot.appsExists || snapshot.names.length === 0) return [];
	if (request.action === "list") return snapshot.names;
	if (request.action === "rename_group" || request.action === "colour_group" || request.action === "ungroup")
		return [];
	const refs = [...(request.items ?? []), ...(request.item !== undefined ? [request.item] : [])];
	if (refs.includes("concepts")) return snapshot.names;
	if (request.action === "move" && request.group === null) {
		const before = request.before ?? null;
		if (before === null || !findRef(tree, before)) return snapshot.names;
	}
	const targeted: string[] = [];
	const seen = new Set<string>();
	for (const ref of refs) {
		if (!ref.startsWith("app:")) continue;
		const name = ref.slice(4);
		if (snapshot.folders.has(name) && !seen.has(name)) {
			seen.add(name);
			targeted.push(name);
		}
	}
	return targeted;
}

async function loadCompanyDetails(
	folder: CloudCompanyFolderClient,
	snapshot: AppsFolderSnapshot,
	retiredRead: RetiredAppsRead | null,
	request: OrganizeAppsRequest,
	tree: Node[],
	signal: AbortSignal,
): Promise<Company> {
	const reads: CloudCompanyFolderEntry[] = [...snapshot.reads];
	const pages = APP_DRAWER_PAGES.map((page) => `page:${page}`);
	const titles = new Map<string, string>(Object.entries(TITLES));
	const unposted = new Set<string>();
	const retired = new Set<string>();
	const concepts = new Set<string>();
	if (!snapshot.appsUsable || !snapshot.appsExists) {
		return {
			have: pages,
			titles,
			unposted,
			retired,
			folders: snapshot.folders,
			concepts,
			appsUsable: snapshot.appsUsable,
			appsExists: snapshot.appsExists,
			reads,
		};
	}
	const toRead = manifestNamesNeeded(snapshot, request, tree);
	const manifests = new Map<string, ReturnType<typeof parseAppManifest> | null>();
	for (let start = 0; start < toRead.length; start += READS_AT_ONCE)
		await Promise.all(
			toRead.slice(start, start + READS_AT_ONCE).map(async (name) => {
				let stored: { entry: CloudCompanyFolderFileEntry; text: string } | null = null;
				try {
					stored = await folder.readText(`${APPS_FOLDER}/${name}/${APP_MANIFEST}`, APP_MANIFEST_MAX_BYTES, signal);
				} catch (error) {
					if (!(error instanceof CloudCompanyPathNotText)) return unavailable(error, "saved");
				}
				if (stored) reads.push(stored.entry);
				manifests.set(name, stored ? parseAppManifest(stored.text) : null);
			}),
		);
	if (retiredRead?.entry) reads.push(retiredRead.entry);
	const have: string[] = [...pages];
	for (const name of snapshot.names) {
		const parsed = manifests.get(name);
		const manifest = parsed?.ok ? parsed.manifest : null;
		if (manifest?.concept) {
			concepts.add(name);
			continue;
		}
		const key = `app:${name}`;
		have.push(key);
		titles.set(key, manifest?.name ?? name);
		if (manifests.has(name) && !manifest?.posted) unposted.add(key);
		if (retiredRead?.apps.has(name)) retired.add(key);
	}
	if (concepts.size > 0) have.push("concepts");
	return {
		have,
		titles,
		unposted,
		retired,
		folders: snapshot.folders,
		concepts,
		appsUsable: true,
		appsExists: true,
		reads,
	};
}

function has(company: Company, key: string): boolean {
	return key === "whats-new" || company.have.includes(key);
}

function refuseKey(company: Company, key: string): never {
	const name = key.startsWith("app:") ? key.slice(4) : null;
	throw new CloudToolRefusal(
		name !== null && company.concepts.has(name)
			? `${key} is a concept: it shows inside concepts, so move concepts instead`
			: `The company has no ${key} in its drawer; organize_apps list shows the keys`,
	);
}

function apply(
	request: OrganizeAppsRequest,
	tree: Node[],
	retired: string[],
	company: Company,
): { group?: string; reused?: true } {
	const missingGroup = (id: string) => new CloudToolRefusal(`No group ${id}; organize_apps list shows the groups`);
	if (request.action === "create_group") {
		const name = request.name ?? "";
		let level = 0;
		let container = tree;
		if (request.parent != null) {
			const parent = findGroup(tree, request.parent);
			if (!parent) throw missingGroup(request.parent);
			if (parent.level + 1 >= APP_GROUP_LEVELS) throw tooDeep();
			level = parent.level + 1;
			container = parent.group.items;
		}
		const same = container.find(
			(node): node is Extract<Node, { kind: "group" }> =>
				node.kind === "group" && node.name.toLowerCase() === name.toLowerCase(),
		);
		let group = same;
		if (!group) {
			const taken = new Set<string>(retired);
			collectGroupIds(tree, taken);
			group = { kind: "group", id: appGroupSlug(name, taken), name, items: [] };
			const first = request.items?.[0];
			const index = first === undefined ? -1 : container.findIndex((node) => refOf(node) === first);
			if (index >= 0) container.splice(index, 0, group);
			else container.push(group);
		}
		for (const item of request.items ?? []) move(tree, company, item, group, level + 1, null);
		if (request.colour) group.colour = request.colour;
		return { group: group.id, ...(same ? { reused: true as const } : {}) };
	}
	if (request.action === "rename_group") {
		const found = findGroup(tree, request.group ?? "");
		if (!found) throw missingGroup(request.group ?? "");
		const name = request.name ?? found.group.name;
		const container = found.parent?.items ?? tree;
		if (
			container.some(
				(node) => node !== found.group && node.kind === "group" && node.name.toLowerCase() === name.toLowerCase(),
			)
		)
			throw new CloudToolRefusal("That name is taken by another group there");
		found.group.name = name;
		return {};
	}
	if (request.action === "colour_group") {
		const found = findGroup(tree, request.group ?? "");
		if (!found) throw missingGroup(request.group ?? "");
		if (request.colour) found.group.colour = request.colour;
		else delete found.group.colour;
		return {};
	}
	if (request.action === "ungroup") {
		const id = request.group ?? "";
		const found = findGroup(tree, id);
		if (!found) {
			if (retired.includes(id)) return {};
			throw missingGroup(id);
		}
		const container = found.parent?.items ?? tree;
		container.splice(container.indexOf(found.group), 1, ...found.group.items);
		retired.push(id);
		return {};
	}
	if (request.action === "move") {
		let target: Extract<Node, { kind: "group" }> | null = null;
		let level = 0;
		if (request.group != null) {
			const found = findGroup(tree, request.group);
			if (!found) throw missingGroup(request.group);
			target = found.group;
			level = found.level + 1;
		}
		move(tree, company, request.item ?? "", target, level, request.before ?? null);
		return {};
	}
	return {};
}

function move(
	tree: Node[],
	company: Company,
	item: string,
	target: Extract<Node, { kind: "group" }> | null,
	level: number,
	before: string | null,
): void {
	const container = target?.items ?? tree;
	let node: Node;
	if (item.startsWith(APP_GROUP_KEY_PREFIX)) {
		const id = item.slice(APP_GROUP_KEY_PREFIX.length);
		const found = findGroup(tree, id);
		if (!found) throw new CloudToolRefusal(`No group ${id}; organize_apps list shows the groups`);
		if (target && (target === found.group || containsGroup(found.group.items, target)))
			throw new CloudToolRefusal("A group cannot go inside itself");
		const depth = hasNestedGroup(found.group.items) ? 2 : 1;
		if (level + depth > APP_GROUP_LEVELS) throw tooDeep();
		node = found.group;
	} else {
		if (!has(company, item)) refuseKey(company, item);
		const found = findItem(tree, item);
		node = found?.node ?? { kind: "item", key: item, words: oneLine(company.titles.get(item) ?? "") };
	}
	if (before === item) throw new CloudToolRefusal("before must name another entry");
	if (before === null && container.includes(node)) return;
	if (
		!target &&
		(before === null || (!container.some((other) => refOf(other) === before) && !findRef(tree, before)))
	) {
		const listed = new Set<string>();
		collectItemKeys(tree, listed);
		for (const key of company.have)
			if (!listed.has(key) && key !== item) {
				tree.push({ kind: "item", key, words: oneLine(company.titles.get(key) ?? "") });
				listed.add(key);
			}
	}
	detach(tree, node);
	if (before === null) {
		container.push(node);
		return;
	}
	const index = container.findIndex((other) => refOf(other) === before);
	if (index < 0)
		throw new CloudToolRefusal(
			`before must be an entry ${target ? `in group ${target.id}` : "that stands loose"}; organize_apps list shows where each stands`,
		);
	container.splice(index, 0, node);
}

const tooDeep = () =>
	new CloudToolRefusal("Groups go two levels deep at most: a group in a group, never a group in that");

const refOf = (node: Node) => (node.kind === "group" ? `${APP_GROUP_KEY_PREFIX}${node.id}` : node.key);

function collectGroupIds(items: readonly Node[], out: Set<string>): void {
	for (const node of items) {
		if (node.kind === "group") {
			out.add(node.id);
			collectGroupIds(node.items, out);
		}
	}
}

function collectItemKeys(items: readonly Node[], out: Set<string>): void {
	for (const node of items) {
		if (node.kind === "item") out.add(node.key);
		else collectItemKeys(node.items, out);
	}
}

function containsGroup(items: readonly Node[], target: Extract<Node, { kind: "group" }>): boolean {
	for (const node of items) {
		if (node.kind === "group" && (node === target || containsGroup(node.items, target))) return true;
	}
	return false;
}

function hasNestedGroup(items: readonly Node[]): boolean {
	for (const node of items) {
		if (node.kind === "group") return true;
	}
	return false;
}

function findGroup(
	items: Node[],
	id: string,
	parent: Extract<Node, { kind: "group" }> | null = null,
	level = 0,
): { group: Extract<Node, { kind: "group" }>; parent: Extract<Node, { kind: "group" }> | null; level: number } | null {
	for (const node of items) {
		if (node.kind !== "group") continue;
		if (node.id === id) return { group: node, parent, level };
		const inner = findGroup(node.items, id, node, level + 1);
		if (inner) return inner;
	}
	return null;
}

function findItem(items: Node[], key: string): { node: Node; container: Node[] } | null {
	for (const node of items) {
		if (node.kind === "item" && node.key === key) return { node, container: items };
		if (node.kind === "group") {
			const inner = findItem(node.items, key);
			if (inner) return inner;
		}
	}
	return null;
}

function findRef(tree: Node[], ref: string): boolean {
	return ref.startsWith(APP_GROUP_KEY_PREFIX)
		? findGroup(tree, ref.slice(APP_GROUP_KEY_PREFIX.length)) !== null
		: findItem(tree, ref) !== null;
}

function detach(items: Node[], node: Node): void {
	const index = items.indexOf(node);
	if (index >= 0) {
		items.splice(index, 1);
		return;
	}
	for (const other of items) if (other.kind === "group") detach(other.items, node);
}

function tidy(items: Node[], company: Company): string[] {
	const taken: string[] = [];
	for (let index = items.length - 1; index >= 0; index--) {
		const node = items[index] as Node;
		if (node.kind === "group") taken.unshift(...tidy(node.items, company));
		else if (
			company.appsExists &&
			node.key.startsWith("app:") &&
			isAppDrawerKey(node.key) &&
			!company.folders.has(node.key.slice(4))
		) {
			items.splice(index, 1);
			taken.unshift(node.key);
		}
	}
	return taken;
}

const shape = (items: readonly AppGroupNode[] | Node[], retired: readonly string[]): string =>
	JSON.stringify([walkShape(items as readonly AppGroupNode[]), retired]);
const walkShape = (items: readonly AppGroupNode[]): unknown[] =>
	items.map((node) =>
		node.kind === "group" ? [node.id, node.name, node.colour ?? null, walkShape(node.items)] : node.key,
	);

function layout(
	items: readonly Node[],
	company: Company,
): { lines: string[]; looseApps: number; groups: number; missing: string[] } {
	const seen = new Set<string>();
	const missing: string[] = [];
	const lines: string[] = [];
	let looseApps = 0;
	let groups = 0;
	const entry = (key: string, level: number) =>
		`${"  ".repeat(level)}${key} ${oneLine(company.titles.get(key) ?? key)}${company.unposted.has(key) ? " (not posted)" : ""}${company.retired.has(key) ? " (retired by a member)" : ""}`;
	const walk = (nodes: readonly Node[], level: number): number => {
		let apps = 0;
		for (const node of nodes) {
			if (node.kind === "group") {
				groups++;
				const at = lines.length;
				lines.push("");
				const inner = walk(node.items, level + 1);
				lines[at] =
					`${"  ".repeat(level)}group ${node.id}: ${node.name} (${inner} ${inner === 1 ? "app" : "apps"}${node.colour ? `, ${node.colour}` : ""})`;
				apps += inner;
				continue;
			}
			if (!isAppDrawerKey(node.key) || seen.has(node.key)) continue;
			seen.add(node.key);
			if (!has(company, node.key)) {
				missing.push(node.key);
				continue;
			}
			if (looseCounts(node.key, company)) {
				apps++;
				if (level === 0) looseApps++;
			}
			lines.push(entry(node.key, level));
		}
		return apps;
	};
	walk(items, 0);
	for (const key of company.have)
		if (!seen.has(key)) {
			lines.push(entry(key, 0));
			if (looseCounts(key, company)) looseApps++;
		}
	return { lines, looseApps, groups, missing };
}

function listPage(items: readonly Node[], company: Company, cursor: number): string {
	const { lines, looseApps, groups, missing } = layout(items, company);
	const page = (count: number) =>
		redactCloudWebhookSecrets(
			cloudToolJsonText({
				schema: "qorpera.app-groups/v1",
				action: "list",
				file: APP_GROUPS_PATH,
				groups,
				looseApps,
				...(cursor === 0 ? named("notInCompany", missing) : {}),
				layout: lines.slice(cursor, cursor + count),
				...(cursor + count < lines.length
					? { cursor: cursor + count, next: "More lines: call list again with this cursor" }
					: {}),
			}),
		);
	const total = Math.max(0, lines.length - cursor);
	return fitListCount(total, page, fitsOneResult).text;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const looseCounts = (key: string, company: Company) =>
	key.startsWith("app:") && !company.unposted.has(key) && !company.retired.has(key);

const NAMED_MAX = 20;
const named = (label: string, keys: readonly string[]) =>
	keys.length === 0
		? {}
		: {
				[label]: keys.slice(0, NAMED_MAX),
				...(keys.length > NAMED_MAX ? { [`${label}More`]: keys.length - NAMED_MAX } : {}),
			};

function groupsUnit(text: string, entry: CloudCompanyFolderFileEntry | null, company: Company): CloudCompanyFolderUnit {
	if (entry)
		return {
			op: "write",
			path: entry.path,
			content: { text, mediaType: entry.file.mediaType },
			expectedVersion: entry.version,
		};
	if (!company.appsUsable)
		throw new CloudToolRefusal(`${APPS_FOLDER} is not a folder, so the company's apps have no layout to keep`);
	return company.appsExists
		? { op: "write", path: APP_GROUPS_PATH, content: { text, mediaType: "text/markdown" } }
		: {
				op: "new_folder",
				path: APPS_FOLDER,
				contents: [{ path: "groups.md", kind: "file", content: { text, mediaType: "text/markdown" } }],
			};
}
