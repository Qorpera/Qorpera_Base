// @vitest-environment jsdom
import type { CloudMemberFolderCommit, CloudMemberFolderUnit } from "@qorpera/cloud-client/cloud-member-folder";
import type {
	NativeExecutionConnections,
	NativeMemberConnection,
} from "@qorpera/cloud-client/cloud-native-subscription-control";
import { cloudRoutineTriggerOfFile, routineFileTrigger } from "@qorpera/cloud-client/cloud-routine-file";
import {
	type CloudRoutine,
	CloudRoutineClient,
	type CloudRoutineOccurrence,
	type CloudRoutineTrigger,
	describeCloudRoutineTrigger,
	parseCloudRoutine,
	parseCloudRoutineTrigger,
} from "@qorpera/cloud-client/cloud-routines";
import {
	parseCompanyStateFile,
	type RoutineFile,
	writeAgentFile,
	writeRoutineFile,
} from "@qorpera/cloud-client/company-state-files";
import { SURFACE_CLAUDE_STATES } from "@qorpera/cloud-client/surfaces";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyController } from "../src/app/company.ts";
import { AgentRoutines, routineAccessFor } from "../src/app/views/agent-routines.ts";
import type { WorkspaceActions } from "../src/app/workspace-actions.ts";
import { type Cloud, CloudRpcError } from "../src/cloud/client.ts";
import { WebCompanyFolderRejectedError } from "../src/cloud/company-folder-writes.ts";
import type { WebMemberConnection } from "../src/cloud/native-subscription.ts";
import {
	createWebRoutines,
	type MemberRoutineClaude,
	parseMemberRoutineClaude,
	parseRoutinePayer,
	type RoutineClaude,
	type RoutineLogin,
	type WebRoutine,
	WebRoutineChangedError,
	type WebRoutineDraft,
	WebRoutineEndedError,
	type WebRoutineFile,
	WebRoutineGoneError,
	WebRoutineLoginRefusedError,
	WebRoutineNoPayerError,
	type WebRoutinePayer,
	type WebRoutines,
} from "../src/cloud/routines.ts";
import { fmtTime } from "../src/ui/dom.ts";
import { setLanguagePreference, untranslated } from "../src/ui/preferences.ts";
import { deferred, profileA, settle, staff } from "./fixtures.ts";
import { type FolderFake, folderFake } from "./folder-fake.ts";

const account = {
	connectionId: "10000000-0000-4000-8000-000000000001",
	connectionVersion: 1,
	provider: "openai-codex",
	connectionStatus: "active",
	authorizationState: "active",
	providerAccountReference: "owner@example.invalid",
} as unknown as NativeMemberConnection;
/** The routine's id in the index, and its file's own id (the index's client routine id). */
const ROUTINE_ID = "10000000-0000-4000-8000-000000000002";
const FILE_ID = "10000000-0000-4000-8000-000000000003";
/** Another routine's file id. */
const OTHER_FILE = "10000000-0000-4000-8000-0000000000e1";
/** The agent's folder in the company's folder, and the routine's file in it. */
const AGENT_PATH = "QorperaOS/agents/nora/agent.md";
const PATH = "QorperaOS/agents/nora/routines/morning-brief.md";
const ROUTINES = "QorperaOS/agents/nora/routines";
const WEEKLY = `${ROUTINES}/weekly-close.md`;
const WEEKLY_2 = `${ROUTINES}/weekly-close-2.md`;
const CONSENT = "qorpera_consent_provider_connection_autonomous";
const SPONSOR = "qorpera_create_member_execution_sponsor";
const routine = (update: Partial<CloudRoutine> = {}): CloudRoutine => ({
	routineId: ROUTINE_ID,
	clientRoutineId: FILE_ID,
	version: 1,
	status: "active",
	staffAgentId: staff.id,
	title: "Morning brief",
	prompt: "Summarise what changed.",
	triggers: [
		{
			id: "t",
			kind: "schedule",
			intervalMinutes: 1440,
			weekdays: ["monday"],
			localTime: "08:30",
			timeZone: "Europe/Copenhagen",
		},
	],
	effort: "low",
	sponsorBindingId: "10000000-0000-4000-8000-000000000004",
	sponsorVersion: 1,
	logicalComputerId: null,
	requiredCapability: "agent_turn",
	jobType: "agent_turn",
	publicationMode: "automatic",
	reviewPolicyKey: null,
	reviewerStaffIds: [],
	createdAt: "2026-09-17T06:00:00.000Z",
	updatedAt: "2026-09-17T06:00:00.000Z",
	nextRunAt: null,
	conclusion: null,
	...update,
});
/** The routine's file, as the index's routine above reads it. */
function routineFile(update: Partial<Omit<RoutineFile, "kind">> = {}): Omit<RoutineFile, "kind"> {
	return {
		id: FILE_ID,
		title: "Morning brief",
		status: "active",
		trigger: { when: "weekly", days: ["mon"], time: "08:30", starts: null },
		timezone: "Europe/Copenhagen",
		ends: null,
		runs: null,
		quiet: null,
		effort: "low",
		reply: "required",
		conclusion: null,
		instructions: "Summarise what changed.",
		...update,
	};
}
const routineText = (update: Partial<Omit<RoutineFile, "kind">> = {}) => writeRoutineFile(routineFile(update));
function parsed(text: string | undefined, path = PATH): RoutineFile {
	const result = parseCompanyStateFile(path, text ?? "");
	if (!result?.ok || result.file.kind !== "routine")
		throw new Error(`${path} is not a routine: ${JSON.stringify(result)}`);
	return result.file;
}
/** The index's routine for a file, as the routine list reads it. */
function indexed(text: string, update: Partial<CloudRoutine> = {}): CloudRoutine {
	const file = parsed(text);
	return routine({
		title: file.title,
		prompt: file.instructions,
		triggers: [cloudRoutineTriggerOfFile(file)!],
		effort: file.effort,
		status: file.status,
		...update,
	});
}
/** A routine as the index lists it, for a pause or resume that reads the list again. */
const indexRow = (status: string) => ({
	routine_id: ROUTINE_ID,
	client_routine_id: FILE_ID,
	version: 1,
	status,
	staff_agent_id: staff.id,
	title: "Morning brief",
	prompt: "Summarise what changed.",
	triggers: [
		{
			id: "file",
			kind: "schedule",
			intervalMinutes: 1440,
			weekdays: ["monday"],
			localTime: "08:30",
			timeZone: "Europe/Copenhagen",
		},
	],
	effort: "low",
	sponsor_binding_id: "10000000-0000-4000-8000-000000000004",
	sponsor_version: 1,
	logical_computer_id: null,
	required_capability: "agent_turn",
	job_type: "agent_turn",
	publication_mode: "automatic",
	review_policy_key: null,
	reviewer_staff_ids: [],
	created_at: "2026-09-17T06:00:00.000Z",
	updated_at: "2026-09-17T06:00:00.000Z",
});
/** The company's folder with the agent's folder and, unless told otherwise, the routine's file. */
function seeded(options: { text?: string | null; routinesFolder?: boolean; listsRoutines?: boolean } = {}): FolderFake {
	const fake = folderFake({
		routineIds: (fileId) => (fileId === FILE_ID ? ROUTINE_ID : fileId),
		listsRoutines: options.listsRoutines ?? true,
	});
	fake.put(
		AGENT_PATH,
		writeAgentFile({
			id: staff.id,
			name: "Nora",
			role: "Designer",
			agentKind: "agent",
			status: "active",
			colour: null,
			figure: null,
			model: null,
			effort: null,
			instructions: "Design.",
		}),
	);
	if (options.routinesFolder !== false) fake.mkdir(ROUTINES);
	if (options.text !== null) fake.put(PATH, options.text ?? routineText());
	return fake;
}
/** The routines over a folder fake, as the web makes them. `log` has each cloud call and each commit in order; `more`
 * answers the calls the fake has no answer of its own for. */
function writer(
	fake: FolderFake,
	rows: () => unknown[] = () => [],
	more?: (name: string, args: Record<string, unknown>) => unknown,
) {
	const log: string[] = [];
	const calls: Array<[string, Record<string, unknown>]> = [];
	const commit = fake.folder.commit.getMockImplementation()!;
	fake.folder.commit.mockImplementation(async (...args) => {
		log.push("commit");
		return commit(...args);
	});
	const cloud = {
		rpc: vi.fn(async (name: string, args: Record<string, unknown> = {}) => {
			calls.push([name, args]);
			log.push(name);
			if (name === CONSENT) return { connection_id: args.p_connection_id, allow_autonomous: true, version: 2 };
			if (name === SPONSOR) return { binding_id: "10000000-0000-4000-8000-000000000005", version: 1 };
			if (name === "qorpera_list_cloud_routines") return rows();
			if (more) return more(name, args);
			throw new Error(`Unexpected call ${name}`);
		}),
	} as unknown as Cloud;
	const stop = new AbortController();
	return {
		log,
		calls,
		stop,
		routines: createWebRoutines(
			cloud,
			profileA,
			stop.signal,
			() => {},
			() => fake.folder,
		),
	};
}
/** What the editor opens for a listed routine, without a folder. */
function openedOf(item: CloudRoutine): WebRoutineFile {
	const [trigger] = item.triggers;
	const mapped = trigger ? routineFileTrigger(trigger) : null;
	const fields = routineFile({
		id: item.clientRoutineId,
		title: item.title,
		instructions: item.prompt,
		effort: item.effort as RoutineFile["effort"],
		reply: trigger?.replyPolicy ?? "required",
		...(mapped ? { trigger: mapped.trigger, timezone: mapped.timezone } : {}),
	});
	return {
		routineId: item.routineId,
		path: PATH,
		version: "f0000000-0000-4000-8000-000000000999",
		text: writeRoutineFile(fields),
		file: { kind: "routine", ...fields },
		...(mapped && trigger ? { trigger } : {}),
	};
}
/** Routine calls that answer at once: every listed routine has a file. */
function mocked(items: CloudRoutine[]) {
	return {
		list: vi.fn(async () => items),
		runs: vi.fn(async (): Promise<CloudRoutineOccurrence[]> => []),
		files: vi.fn(async (): Promise<ReadonlySet<string>> => new Set(items.map((item) => item.routineId))),
		open: vi.fn(async (item: CloudRoutine) => openedOf(item)),
		save: vi.fn(async (): Promise<"saved" | "unchanged"> => "saved"),
		setEnabled: vi.fn(async () => {}),
		// A cloud without the payer calls, unless a test says who pays.
		payer: vi.fn(async (_routineId: string): Promise<WebRoutinePayer | null> => null),
		claude: vi.fn(async (): Promise<MemberRoutineClaude | null> => null),
		setLogin: vi.fn(async (_routineId: string, _account: RoutineLogin): Promise<WebRoutinePayer | null> => null),
		rename: vi.fn(async () => {}),
		delete: vi.fn(async () => {}),
	} satisfies WebRoutines;
}
/** The page over routine calls that answer at once. `write`: a member who may write (contributors and up), as one
 * who manages when not said. */
function mount(
	items: CloudRoutine[],
	manage = true,
	connections: NativeMemberConnection[] = [account],
	write = manage,
) {
	const routines = mocked(items);
	const stop = new AbortController();
	const view = new AgentRoutines(
		() => staff,
		{ routines, accounts: async () => ({ connections }), canManage: () => manage, canWrite: () => write },
		stop.signal,
	);
	document.body.append(view.el);
	return { routines, view, stop };
}
/** The page over the real routines and a folder fake: the list is the index's (given here), the files the folder's. */
function mountFolder(
	items: CloudRoutine[],
	options: {
		fake?: FolderFake;
		connections?: NativeMemberConnection[];
		rows?: () => unknown[];
		more?: (name: string, args: Record<string, unknown>) => unknown;
		memberId?: string;
	} = {},
) {
	const fake = options.fake ?? seeded();
	const w = writer(fake, options.rows, options.more);
	const routines = {
		...w.routines,
		list: vi.fn(async () => items),
		runs: vi.fn(async (): Promise<CloudRoutineOccurrence[]> => []),
		open: vi.fn(w.routines.open),
		save: vi.fn(w.routines.save),
		setEnabled: vi.fn(w.routines.setEnabled),
		// Who pays is read here, so the cloud's log has only what the member did; a test says who pays.
		payer: vi.fn(async (_routineId: string): Promise<WebRoutinePayer | null> => null),
		claude: vi.fn(async (): Promise<MemberRoutineClaude | null> => null),
		setLogin: vi.fn(w.routines.setLogin),
	} satisfies WebRoutines;
	const view = new AgentRoutines(
		() => staff,
		{
			routines,
			accounts: async () => ({ connections: options.connections ?? [account] }),
			canManage: () => true,
			...(options.memberId ? { memberId: options.memberId } : {}),
		},
		w.stop.signal,
	);
	document.body.append(view.el);
	return { ...w, fake, routines, view };
}
const click = (root: Element, label: string) =>
	[...root.querySelectorAll("button")]
		.find((item) => item.textContent === label || item.getAttribute("aria-label") === label)!
		.click();
/** A row's own controls, by what they read as: the row's button that opens the routine as Open, Choose a login, and the
 * switch by its role and state. */
const controls = (row: Element) =>
	[...row.querySelectorAll(":scope > button")].map((item) =>
		item.getAttribute("role") === "switch"
			? `switch:${item.getAttribute("aria-checked")}`
			: item.classList.contains("routine-row-main")
				? "Open"
				: item.textContent,
	);
const rowsOf = (root: Element) => [...root.querySelectorAll<HTMLElement>(".routine-row")];
/** A row's line under its name: when it runs, or why it waits. */
const line = (row: Element) => row.querySelector(".routine-row-line")?.textContent;
/** A row's line when it says the routine's login can't pay now, else null. */
const problem = (row: Element) => row.querySelector(".routine-row-line.is-problem")?.textContent ?? null;
/** The first row's button, which opens its routine in the read view. */
const editButton = (root: Element) => root.querySelector<HTMLButtonElement>("button.routine-row-main")!;
/** The composer, not the read view drawn in its layout. */
const COMPOSER = ".routine-editor:not(.is-reading)";
/** A button by its words or its label (New routine is an icon). */
const buttonOf = (root: Element, label: string) =>
	[...root.querySelectorAll("button")].find(
		(item) => item.textContent === label || item.getAttribute("aria-label") === label,
	)!;
/** Whether each row's routine opens with Edit: opens each in the read view, looks, and steps back to the list. */
function editables(view: AgentRoutines): boolean[] {
	return rowsOf(view.el).map((_, index) => {
		rowsOf(view.el)[index]!.querySelector<HTMLButtonElement>(".routine-row-main")!.click();
		expect(view.el.querySelector(".routine-editor.is-reading")).not.toBeNull();
		const edit = view.el.querySelector(".routine-edit") !== null;
		click(view.el, "Routines");
		return edit;
	});
}
/** The reply the composer has chosen. */
const reply = (root: Element) => root.querySelector('[role="radiogroup"] [aria-checked="true"]')?.textContent;
const field = <T extends HTMLElement = HTMLInputElement>(root: Element, label: string) =>
	root.querySelector<T>(`[aria-label="${label}"]`)!;
/** The editor's status line. */
const status = (root: Element) => root.querySelector(".routine-editor .surface-status")?.textContent;
/** Waits for the list's first read to show its routines. */
const listed = (view: AgentRoutines) => vi.waitFor(() => expect(rowsOf(view.el).length).toBeGreaterThan(0));
/** Opens the composer with this button, or on the first routine: its row, then Edit in the read view. Waits for its
 * form. */
async function openEditor(view: AgentRoutines, label?: string) {
	if (label) {
		await vi.waitFor(() => expect(buttonOf(view.el, label)).toBeDefined());
		click(view.el, label);
	} else {
		await vi.waitFor(() => expect(view.el.querySelector("button.routine-row-main")).not.toBeNull());
		editButton(view.el).click();
		click(view.el, "Edit");
	}
	await vi.waitFor(() => expect(view.el.querySelector(COMPOSER)).not.toBeNull());
}
/** A draft for a new routine, as the editor makes it. */
const newDraft = (update: Partial<WebRoutineDraft> = {}): WebRoutineDraft => ({
	clientRoutineId: "10000000-0000-4000-8000-0000000000d1",
	staffAgentId: staff.id,
	title: "Weekly close",
	prompt: "Close the week.",
	trigger: parseCloudRoutineTrigger({
		id: "new",
		kind: "schedule",
		intervalMinutes: 1440,
		weekdays: ["monday", "friday"],
		localTime: "16:00",
		timeZone: "Europe/Copenhagen",
	}),
	effort: "low",
	...update,
});
/** An edit's draft of an opened routine file. */
const editDraft = (opened: WebRoutineFile, update: Partial<WebRoutineDraft> = {}): WebRoutineDraft => ({
	clientRoutineId: opened.file.id,
	staffAgentId: staff.id,
	title: opened.file.title,
	prompt: opened.file.instructions,
	trigger: opened.trigger!,
	effort: opened.file.effort,
	opened,
	...update,
});
/** Each unit of a change set as its op and path. */
const paths = (units: readonly CloudMemberFolderUnit[]) =>
	units.map((unit) => [unit.op, unit.op === "move" ? unit.from : unit.path]);
afterEach(() => {
	document.body.replaceChildren();
	localStorage.clear();
});

describe("routine triggers", () => {
	it("accepts the cloud's three shapes and describes them in plain words", () => {
		expect(
			describeCloudRoutineTrigger(parseCloudRoutineTrigger({ id: "a", kind: "schedule", intervalMinutes: 120 })),
		).toBe("Every 2 hours");
		expect(describeCloudRoutineTrigger(routine().triggers[0]!)).toBe("Mon at 08:30 (Europe/Copenhagen)");
		expect(
			describeCloudRoutineTrigger(
				parseCloudRoutineTrigger({
					id: "f",
					kind: "listener",
					source: "company-file",
					path: "finance/invoices",
					match: "subtree",
					timeZone: "UTC",
					replyPolicy: "silent",
				}),
			),
		).toBe("When finance/invoices or anything under it changes");
		const hook = "10000000-0000-4000-8000-0000000000a1";
		expect(
			describeCloudRoutineTrigger(
				parseCloudRoutineTrigger({ id: "e", kind: "listener", source: "event", hookId: hook, timeZone: "UTC" }),
			),
		).toBe("When a hook receives an event");
		const typed = parseCloudRoutineTrigger({
			id: "e",
			kind: "listener",
			source: "event",
			hookId: hook,
			only: ["order.paid", "order.refunded"],
			timeZone: "UTC",
			replyPolicy: "optional",
		});
		expect(typed).toEqual({
			id: "e",
			kind: "listener",
			source: "event",
			hookId: hook,
			only: ["order.paid", "order.refunded"],
			timeZone: "UTC",
			replyPolicy: "optional",
		});
		expect(describeCloudRoutineTrigger(typed)).toBe("When a hook receives order.paid, order.refunded");
	});
	it.each([
		{ id: "a", kind: "schedule", intervalMinutes: 4 },
		{ id: "a", kind: "schedule", intervalMinutes: 60, weekdays: [], localTime: "09:00", timeZone: "UTC" },
		{ id: "a", kind: "schedule", intervalMinutes: 60, weekdays: ["monday"], localTime: "9:00", timeZone: "UTC" },
		{ id: "a", kind: "schedule", intervalMinutes: 60, weekdays: ["monday"], localTime: "09:00", timeZone: "auto" },
		{ id: "a", kind: "listener", source: "company-file", path: "../x", match: "exact", timeZone: "UTC" },
		{ id: "a", kind: "schedule", intervalMinutes: 60, cron: "* * * * *" },
		{ id: "a", kind: "listener", source: "event", hookId: "10000000-0000-4000-8000-0000000000A1", timeZone: "UTC" },
		{ id: "a", kind: "listener", source: "event", hookId: "forms", timeZone: "UTC" },
		{
			id: "a",
			kind: "listener",
			source: "event",
			hookId: "10000000-0000-4000-8000-0000000000a1",
			only: ["x", "x"],
			timeZone: "UTC",
		},
		{
			id: "a",
			kind: "listener",
			source: "event",
			hookId: "10000000-0000-4000-8000-0000000000a1",
			only: ["has space"],
			timeZone: "UTC",
		},
		{
			id: "a",
			kind: "listener",
			source: "event",
			hookId: "10000000-0000-4000-8000-0000000000a1",
			path: "finance",
			timeZone: "UTC",
		},
	])("refuses %j", (value) => {
		expect(() => parseCloudRoutineTrigger(value)).toThrow();
	});
});

describe("agent routines section", () => {
	it("lists the company's webhooks under the routines, kept through a redraw", async () => {
		const hook = {
			id: "11111111-2222-4333-8444-555555555555",
			name: "new-orders",
			purpose: "New orders from the shop",
			proof: "address",
			status: "active" as const,
			url: "https://fixture.invalid/functions/v1/event-intake/abc",
			createdAt: "2026-11-09T10:00:00Z",
		};
		const webhooks = {
			list: vi.fn(async () => [hook]),
			createHook: vi.fn(),
			createMailbox: vi.fn(),
			setStatus: vi.fn(),
			mailHandles: vi.fn(),
			handleStatus: vi.fn(),
		};
		const stop = new AbortController();
		const view = new AgentRoutines(
			() => staff,
			{ routines: mocked([]), accounts: async () => ({ connections: [account] }), canManage: () => true, webhooks },
			stop.signal,
		);
		document.body.append(view.el);
		await vi.waitFor(() => expect(view.el.querySelector(".hook-card strong")?.textContent).toBe("new-orders"));
		// Webhooks only: the mailboxes live in the Mailbox.
		expect(view.el.querySelector("[data-hooks='webhook'] h2")?.textContent).toBe("Webhooks");
		expect(view.el.querySelector("[data-hooks='mailbox']")).toBeNull();
		const hooks = view.el.querySelector(".hooks");
		view.refresh();
		await settle();
		expect(view.el.querySelector(".hooks")).toBe(hooks);
		stop.abort();
	});

	it("follows a role change while the routines are open: the webhook controls go and come back", async () => {
		const webhooks = {
			list: vi.fn(async () => []),
			createHook: vi.fn(),
			createMailbox: vi.fn(),
			setStatus: vi.fn(),
			mailHandles: vi.fn(),
			handleStatus: vi.fn(),
		};
		let manage = true;
		const listeners = new Set<() => void>();
		const stop = new AbortController();
		const view = new AgentRoutines(
			() => staff,
			{
				routines: mocked([]),
				accounts: async () => ({ connections: [account] }),
				canManage: () => manage,
				webhooks,
				onChange: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
			stop.signal,
		);
		document.body.append(view.el);
		const add = () =>
			[...view.el.querySelectorAll<HTMLButtonElement>(".hooks button")].find(
				(each) => each.textContent === "Add webhook",
			);
		await vi.waitFor(() => expect(add()).toBeDefined());
		manage = false;
		for (const listener of listeners) listener();
		expect(add()).toBeUndefined();
		manage = true;
		for (const listener of listeners) listener();
		await vi.waitFor(() => expect(add()).toBeDefined());
		stop.abort();
		expect(listeners.size).toBe(0);
	});

	it("lists this agent's routines and hides another agent's and retired ones", async () => {
		const f = mount([
			routine(),
			routine({
				routineId: "10000000-0000-4000-8000-000000000009",
				staffAgentId: "10000000-0000-4000-8000-00000000000a",
				title: "Other",
			}),
			routine({ routineId: "10000000-0000-4000-8000-00000000000b", status: "retired", title: "Gone" }),
		]);
		await settle();
		expect(f.view.el.textContent).toContain("Morning brief");
		expect(f.view.el.querySelector(".routine-row-line")?.textContent).toMatch(/^Mon at 8:30\sAM/);
		expect(f.view.el.textContent).not.toContain("Other");
		expect(f.view.el.textContent).not.toContain("Gone");
	});
	it("names a member from the company's team, and lets a member who may write choose a login", () => {
		const anna = "10000000-0000-4000-8000-000000000031";
		const company = {
			store: {
				get: () => ({
					team: {
						capabilities: { authorize: false, write: true },
						members: [{ userId: anna, displayName: "Anna", email: "anna@example.test", role: "member" }],
					},
				}),
			},
		} as unknown as CompanyController;
		const actions = {
			routines: { list: vi.fn(), runs: vi.fn(), save: vi.fn(), setEnabled: vi.fn() },
			nativeSubscription: { listConnections: vi.fn() },
		} as unknown as WorkspaceActions;
		const access = routineAccessFor(company, actions)!;
		expect(access.memberName?.(anna)).toBe("Anna");
		expect(access.memberName?.("10000000-0000-4000-8000-000000000032")).toBeUndefined();
		// A contributor writes but does not manage: they choose their own login for a routine that waits.
		expect([access.canManage(), access.canWrite?.()]).toEqual([false, true]);
	});
	it("keeps why a routine is paused and whom it runs for, from the list's own answer", async () => {
		const row = {
			routine_id: "10000000-0000-4000-8000-000000000020",
			client_routine_id: "10000000-0000-4000-8000-000000000021",
			version: 1,
			status: "paused",
			staff_agent_id: staff.id,
			title: "Morning brief",
			prompt: "Brief me.",
			triggers: [{ id: "agent", kind: "schedule", intervalMinutes: 60, replyPolicy: "silent" }],
			effort: "medium",
			sponsor_binding_id: "10000000-0000-4000-8000-000000000004",
			sponsor_version: 1,
			logical_computer_id: null,
			required_capability: "agent_turn",
			job_type: "agent_turn",
			publication_mode: "automatic",
			review_policy_key: null,
			reviewer_staff_ids: [],
			created_at: "2026-09-17T06:00:00.000Z",
			updated_at: "2026-09-17T06:05:00.000Z",
		};
		const member = "10000000-0000-4000-8000-000000000022";
		const rpc = vi.fn(async (name: string) => {
			if (name !== "qorpera_list_cloud_routines") throw new Error(`Unexpected call ${name}`);
			return [
				{ ...row, pause_reason: "needs_model_account", runs_for_user_id: member },
				{
					...row,
					routine_id: "10000000-0000-4000-8000-000000000025",
					status: "active",
					runs_for_user_id: member,
					resume_reason: "plan_turned_on",
					resumed_at: "2026-10-01T10:00:00.000Z",
					resumed_by_user_id: member,
				},
				{
					...row,
					routine_id: "10000000-0000-4000-8000-000000000026",
					status: "active",
					resume_reason: "plan_turned_on",
					resumed_at: "soon",
					resumed_by_user_id: member,
				},
				...[
					["27", "Plan Turned On!", member],
					["28", "plan_turned_on", "someone"],
					["29", "plan_turned_on", 7],
				].map(([n, reason, by]) => ({
					...row,
					routine_id: `10000000-0000-4000-8000-0000000000${n}`,
					status: "active",
					resume_reason: reason,
					resumed_at: "2026-10-01T10:00:00.000Z",
					resumed_by_user_id: by,
				})),
				{
					...row,
					routine_id: "10000000-0000-4000-8000-000000000023",
					pause_reason: "Needs an account!",
					runs_for_user_id: "someone",
				},
				{ ...row, routine_id: "10000000-0000-4000-8000-000000000024" },
				...[
					["30", "model_not_allowed"],
					["31", null],
					["32", "Not a name!"],
				].map(([n, refusal]) => ({
					...row,
					routine_id: `10000000-0000-4000-8000-0000000000${n}`,
					pause_reason: "provider_refused",
					refusal,
				})),
			];
		});
		const signal = new AbortController().signal;
		const listed = await createWebRoutines(
			{ rpc } as unknown as Cloud,
			profileA,
			signal,
			() => {},
			() => folderFake().folder,
		).list();
		expect(rpc).toHaveBeenCalledWith("qorpera_list_cloud_routines", expect.anything(), signal);
		expect(listed.find((item) => item.routineId === "10000000-0000-4000-8000-000000000025")).toMatchObject({
			resumeReason: "plan_turned_on",
			resumedAt: "2026-10-01T10:00:00.000Z",
			resumedByUserId: member,
		});
		// A resume with a field it cannot read is not shown at all.
		for (const n of ["26", "27", "28", "29"])
			expect(
				listed.find((item) => item.routineId === `10000000-0000-4000-8000-0000000000${n}`)?.resumeReason,
			).toBeUndefined();
		expect(
			listed
				.filter((item) => !/-0000000000(2[5-9]|3[0-2])$/.test(item.routineId))
				.map((item) => [item.routineId, item.pauseReason, item.runsForUserId]),
		).toEqual([
			[row.routine_id, "needs_model_account", member],
			["10000000-0000-4000-8000-000000000023", undefined, undefined],
			["10000000-0000-4000-8000-000000000024", undefined, undefined],
		]);
		expect(listed.slice(-3).map((item) => [item.pauseReason, item.refusal])).toEqual([
			["provider_refused", "model_not_allowed"],
			["provider_refused", undefined],
			["provider_refused", undefined],
		]);
	});
	it("reads an ended routine and shows it as ended, next to the others", async () => {
		// One expired routine (a finished finite watch) used to make the whole list unreadable.
		const row = {
			routine_id: "10000000-0000-4000-8000-00000000000c",
			client_routine_id: "10000000-0000-4000-8000-00000000000d",
			version: 1,
			status: "expired",
			staff_agent_id: staff.id,
			title: "One check",
			prompt: "Check once.",
			triggers: [{ id: "agent", kind: "schedule", intervalMinutes: 5, replyPolicy: "silent" }],
			effort: "medium",
			sponsor_binding_id: "10000000-0000-4000-8000-000000000004",
			sponsor_version: 1,
			logical_computer_id: null,
			required_capability: "agent_turn",
			job_type: "agent_turn",
			publication_mode: "automatic",
			review_policy_key: null,
			reviewer_staff_ids: [],
			created_at: "2026-09-17T06:00:00.000Z",
			updated_at: "2026-09-17T06:05:00.000Z",
		};
		const listed = await new CloudRoutineClient(async () => [
			{ ...row, routine_id: "10000000-0000-4000-8000-00000000000e", status: "active", title: "Still on" },
			row,
		]).list("10000000-0000-4000-8000-00000000000f", new AbortController().signal);
		expect(listed.map((item) => item.status)).toEqual(["active", "expired"]);
		// A row this client cannot read (a newer cloud's shape) is left out, not the whole list,
		// and the count is reported so a broken reader is not mistaken for missing routines.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const tolerant = await new CloudRoutineClient(async () => [
			row,
			{ ...row, routine_id: "10000000-0000-4000-8000-000000000013", status: "archived-by-the-future" },
		]).list("10000000-0000-4000-8000-00000000000f", new AbortController().signal);
		expect(tolerant.map((item) => item.routineId)).toEqual([row.routine_id]);
		expect(warn).toHaveBeenCalledWith("1 cloud routine row(s) could not be read and were left out");
		warn.mockRestore();
		const ended = parseCloudRoutine(row);
		expect(ended.status).toBe("expired");
		expect(() => parseCloudRoutine({ ...row, status: "finished" })).toThrow();
		const f = mount([routine(), ended]);
		await settle();
		const rows = rowsOf(f.view.el);
		expect(rows.map((item) => item.querySelector("strong")?.textContent)).toEqual(["Morning brief", "One check"]);
		expect(line(rows[1]!)).toBe("Ended");
		expect(rows[1]!.classList.contains("is-quiet")).toBe(true);
		// Read-only: a member save would keep its end, so there is nothing to edit or resume; its switch stays, off.
		expect(controls(rows[1]!)).toEqual(["Open", "switch:false"]);
		expect(controls(rows[0]!)).toEqual(["Open", "switch:true"]);
		expect(editables(f.view)).toEqual([true, false]);
	});
	it("shows a dynamic routine's next run, that it runs until its agent decides, and why a routine is done", async () => {
		const row = {
			routine_id: "10000000-0000-4000-8000-000000000010",
			client_routine_id: "10000000-0000-4000-8000-000000000011",
			version: 3,
			status: "active",
			staff_agent_id: staff.id,
			title: "Invoice follow-up",
			prompt: "Invoice 42 is still open. Look again at noon.",
			triggers: [
				{
					id: "agent",
					kind: "once",
					at: "2026-09-26T10:00:00.000Z",
					timeZone: "Europe/Copenhagen",
					replyPolicy: "optional",
				},
			],
			effort: "medium",
			sponsor_binding_id: "10000000-0000-4000-8000-000000000004",
			sponsor_version: 1,
			logical_computer_id: null,
			required_capability: "agent_turn",
			job_type: "agent_turn",
			publication_mode: "automatic",
			review_policy_key: null,
			reviewer_staff_ids: [],
			created_at: "2026-09-25T06:00:00.000Z",
			updated_at: "2026-09-25T08:00:00.000Z",
			next_run_at: "2026-09-26T10:00:00+00:00",
			conclusion: null,
		};
		const dynamic = parseCloudRoutine(row);
		expect(dynamic.triggers[0]).toEqual({
			id: "agent",
			kind: "once",
			at: "2026-09-26T10:00:00.000Z",
			timeZone: "Europe/Copenhagen",
			replyPolicy: "optional",
		});
		expect(dynamic.nextRunAt).toBe("2026-09-26T10:00:00+00:00");
		const done = parseCloudRoutine({
			...row,
			routine_id: "10000000-0000-4000-8000-000000000012",
			title: "Launch watch",
			status: "concluded",
			next_run_at: null,
			conclusion: "The launch went out on 24 September.",
		});
		// A cloud older than dynamic routines sends neither field.
		const { next_run_at: _next, conclusion: _conclusion, ...older } = row;
		expect(parseCloudRoutine(older)).toMatchObject({ nextRunAt: null, conclusion: null });
		expect(() => parseCloudRoutineTrigger({ id: "agent", kind: "once", at: "tomorrow", timeZone: "UTC" })).toThrow();
		expect(() =>
			parseCloudRoutineTrigger({
				id: "agent",
				kind: "once",
				at: "2026-09-26T10:00:00.000Z",
				timeZone: "UTC",
				intervalMinutes: 60,
			}),
		).toThrow();
		const f = mount([dynamic, done]);
		await settle();
		const rows = rowsOf(f.view.el);
		expect(line(rows[0]!)).toMatch(/^The agent picks each next run · next \S/);
		// The editor has no shape for a dynamic routine; it can still be paused.
		expect(controls(rows[0]!)).toEqual(["Open", "switch:true"]);
		// A concluded routine says why instead of how it used to be scheduled.
		expect(line(rows[1]!)).toBe("Done · The launch went out on 24 September.");
		expect(controls(rows[1]!)).toEqual(["Open", "switch:false"]);
		// A dynamic routine opens in the composer, which keeps how it runs; an ended one is not a member's to change.
		expect(editables(f.view)).toEqual([true, false]);
	});
	it("saves a new weekday routine on the chosen account, as the same save across a retry", async () => {
		const f = mount([]);
		await settle();
		click(f.view.el, "New routine");
		await settle();
		f.view.el.querySelector<HTMLInputElement>('[aria-label="Routine name"]')!.value = "Weekly close";
		f.view.el.querySelector<HTMLTextAreaElement>('[aria-label="What to do"]')!.value = "Close the week.";
		f.routines.save.mockRejectedValueOnce(new Error("offline"));
		click(f.view.el, "Save");
		await settle();
		expect(f.view.el.textContent).toContain("Your draft is still here");
		click(f.view.el, "Save");
		await settle();
		expect(f.routines.save).toHaveBeenCalledTimes(2);
		const [first, second] = f.routines.save.mock.calls as unknown as Array<[WebRoutineDraft, unknown, string]>;
		expect(second![0].clientRoutineId).toBe(first![0].clientRoutineId);
		// The same save id: a change set whose answer never came goes again as it was.
		expect(second![2]).toBe(first![2]);
		expect(second![1]).toBe(account);
		expect(second![0].opened).toBeUndefined();
		expect(second![0]).toMatchObject({
			effort: "low",
			trigger: {
				kind: "schedule",
				weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
				localTime: "09:00",
			},
		});
	});
	it("offers Edit for a routine whose triggers the composer does not make: it keeps how they run", async () => {
		const windowed = routine({
			routineId: "10000000-0000-4000-8000-000000000010",
			title: "Office hours",
			triggers: [
				{
					id: "w",
					kind: "schedule",
					intervalMinutes: 30,
					weekdays: ["monday"],
					windowStart: "09:00",
					windowEnd: "17:00",
					timeZone: "Europe/Copenhagen",
				},
			],
		});
		const two = routine({
			routineId: "10000000-0000-4000-8000-000000000011",
			title: "Twice",
			triggers: [
				routine().triggers[0]!,
				{ id: "f", kind: "listener", source: "company-file", path: "finance", match: "subtree", timeZone: "UTC" },
			],
		});
		const hooked = routine({
			routineId: "10000000-0000-4000-8000-000000000012",
			title: "New orders",
			triggers: [
				{
					id: "e",
					kind: "listener",
					source: "event",
					hookId: "10000000-0000-4000-8000-0000000000a1",
					timeZone: "UTC",
				},
			],
		});
		const f = mount([routine(), windowed, two, hooked]);
		await settle();
		expect(rowsOf(f.view.el).map(controls)).toEqual([
			["Open", "switch:true"],
			["Open", "switch:true"],
			["Open", "switch:true"],
			["Open", "switch:true"],
		]);
		expect(rowsOf(f.view.el)[3]!.textContent).toContain("When a hook receives an event");
		expect(editables(f.view)).toEqual([true, true, true, true]);
	});
	it("offers each account once, by email, and numbers a repeated account", async () => {
		const connections = [
			account,
			{ ...account, connectionVersion: 2, providerAccountEmail: "owner@example.invalid" },
			{
				...account,
				connectionId: "10000000-0000-4000-8000-000000000009",
				providerAccountEmail: "owner@example.invalid",
			},
			{ ...account, connectionId: "10000000-0000-4000-8000-000000000008", providerAccountReference: undefined },
		] as unknown as NativeMemberConnection[];
		const f = mount([], true, connections);
		await settle();
		click(f.view.el, "New routine");
		await settle();
		const options = [...f.view.el.querySelectorAll<HTMLOptionElement>('[aria-label="Model account"] option')];
		expect(options.map((item) => item.value)).toEqual([
			"10000000-0000-4000-8000-000000000001",
			"10000000-0000-4000-8000-000000000009",
			"10000000-0000-4000-8000-000000000008",
		]);
		expect(options.map((item) => item.textContent)).toEqual([
			"ChatGPT · owner@example.invalid",
			"ChatGPT · owner@example.invalid (2)",
			"ChatGPT",
		]);
	});
	it("pauses a routine with its switch and offers no controls to a member who cannot manage", async () => {
		const f = mount([routine()]);
		await settle();
		const lever = f.view.el.querySelector('[role="switch"]')!;
		click(f.view.el, "Morning brief");
		// The switch moves at once, before the cloud answers, and in place, so it slides.
		expect(f.view.el.querySelector('[role="switch"]')).toBe(lever);
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(lever.getAttribute("aria-busy")).toBe("true");
		expect(lever.getAttribute("title")).toBe("Resume routine");
		await settle();
		// A pause needs no login.
		expect(f.routines.setEnabled).toHaveBeenCalledWith(
			expect.objectContaining({ title: "Morning brief" }),
			undefined,
			false,
			expect.any(String),
		);
		const readOnly = mount([routine()], false);
		await settle();
		const card = rowsOf(readOnly.view.el)[0]!;
		expect(controls(card)).toEqual(["Open", "switch:true"]);
		const locked = card.querySelector('[role="switch"]')!;
		expect(locked.getAttribute("aria-disabled")).toBe("true");
		expect(locked.classList.contains("is-locked")).toBe(true);
		expect(locked.getAttribute("title")).toBe("Only owners and admins can pause or resume routines.");
		(locked as HTMLButtonElement).click();
		await settle();
		expect(readOnly.routines.setEnabled).not.toHaveBeenCalled();
		expect(readOnly.view.el.querySelector(".routine-create")).toBeNull();
		expect(editables(readOnly.view)).toEqual([false]);
	});
	it("says why a paused routine waits, and keeps an archived agent's switch off until the agent is back", async () => {
		const paused = (n: number, pauseReason?: string): WebRoutine => ({
			...routine({
				routineId: `10000000-0000-4000-8000-00000000010${n}`,
				clientRoutineId: `10000000-0000-4000-8000-00000000020${n}`,
				title: `Routine ${n}`,
				status: "paused",
			}),
			...(pauseReason ? { pauseReason } : {}),
		});
		const items = [
			paused(1, "member"),
			paused(2, "agent"),
			paused(3, "authorization_failed"),
			paused(4, "needs_model_account"),
			paused(5, "agent_archived"),
			paused(6, "something_new"),
			paused(7),
			paused(8, "provider_refused"),
		];
		// The line says when it runs, then why it waits.
		const reasons = (root: Element) => rowsOf(root).map((row) => line(row)?.split(" · ").at(-1));
		const f = mount(items);
		await settle();
		expect(reasons(f.view.el)).toEqual([
			"Paused by a member",
			`Paused by ${staff.displayName}`,
			"Paused: it could not start with the access it had",
			"Paused: no model account pays for it",
			"Paused when its agent was archived",
			"Paused",
			"Paused",
			"Paused: ChatGPT refused its last runs",
		]);
		expect(rowsOf(f.view.el).every((row) => row.classList.contains("is-quiet"))).toBe(true);
		// An active agent's paused routine resumes from its switch as before.
		const lever = rowsOf(f.view.el)[4]!.querySelector('[role="switch"]')!;
		expect(lever.getAttribute("aria-disabled")).toBeNull();
		expect(lever.getAttribute("title")).toBe("Resume routine");

		// Under an archived agent a routine never runs: its switch is off and locked, and says what comes first.
		const routines = mocked([paused(5, "agent_archived"), routine()]);
		const view = new AgentRoutines(
			() => ({ ...staff, employmentStatus: "archived" }),
			{ routines, accounts: async () => ({ connections: [account] }), canManage: () => true },
			new AbortController().signal,
		);
		document.body.append(view.el);
		await settle();
		const [off, on] = rowsOf(view.el).map((card) => card.querySelector<HTMLButtonElement>('[role="switch"]')!);
		expect(off!.getAttribute("aria-disabled")).toBe("true");
		expect(off!.classList.contains("is-locked")).toBe(true);
		expect(off!.getAttribute("title")).toBe("Reactivate the agent first");
		off!.click();
		await settle();
		expect(routines.setEnabled).not.toHaveBeenCalled();
		// A routine still on (until the cloud pauses it) can be paused.
		expect(on!.getAttribute("aria-disabled")).toBeNull();
		expect(on!.getAttribute("title")).toBe("Pause routine");
		on!.click();
		await settle();
		expect(routines.setEnabled).toHaveBeenCalledWith(
			expect.objectContaining({ title: "Morning brief" }),
			undefined,
			false,
			expect.any(String),
		);
	});
	it("shows the switch as the cloud reads it after a change, and where it was moved while no read has come back", async () => {
		const other = routine({
			routineId: "10000000-0000-4000-8000-000000000017",
			clientRoutineId: "10000000-0000-4000-8000-000000000018",
			title: "Evening wrap",
		});
		const f = mount([routine(), other]);
		await settle();
		let release!: () => void;
		f.routines.setEnabled.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		click(f.view.el, "Morning brief");
		await settle();
		// While one switch moves, the others and Edit wait; clicking another does nothing.
		const [, second] = rowsOf(f.view.el);
		expect(second!.querySelector('[role="switch"]')?.getAttribute("aria-disabled")).toBe("true");
		expect(second!.querySelector<HTMLButtonElement>(".routine-row-main")?.disabled).toBe(true);
		click(f.view.el, "Evening wrap");
		expect(f.routines.setEnabled).toHaveBeenCalledTimes(1);
		// The change went through, but the read after it failed: the switch stays where it was moved.
		f.routines.list.mockRejectedValueOnce(new Error("offline"));
		release();
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(controls(rowsOf(f.view.el)[1]!)).toEqual(["Open", "switch:true"]);
		expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(
			"Routines could not be read. Refresh to try again.",
		);
		// The next read that answers decides.
		f.routines.list.mockResolvedValue([routine({ status: "paused" }), other]);
		f.view.refresh();
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(rowsOf(f.view.el)[0]!.querySelector('[role="switch"]')?.getAttribute("title")).toBe("Resume routine");
		f.routines.list.mockResolvedValue([routine(), other]);
		f.view.refresh();
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:true"]);
	});
	it("keeps a moved switch through a list read that went out before the change", async () => {
		const f = mount([routine()]);
		await settle();
		const held: Array<(items: CloudRoutine[]) => void> = [];
		const hold = () =>
			new Promise<CloudRoutine[]>((resolve) => {
				held.push(resolve);
			});
		// The read sent before the change, and the one the change sends afterwards.
		f.routines.list.mockImplementationOnce(hold).mockImplementationOnce(hold);
		f.view.refresh();
		click(f.view.el, "Morning brief");
		await settle();
		expect(f.routines.setEnabled).toHaveBeenCalledTimes(1);
		expect(held).toHaveLength(2);
		// The earlier read answers after the change went through, with the routine as it was.
		held[0]!([routine()]);
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		// The read after the change decides.
		held[1]!([routine({ status: "paused" })]);
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		f.routines.list.mockResolvedValue([routine()]);
		f.view.refresh();
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:true"]);
	});
	it("puts a switch back where it was moved when a second change fails before any read confirms the first", async () => {
		const f = mount([routine()]);
		await settle();
		// The pause goes through, but the read after it fails: the switch stays off.
		f.routines.list.mockRejectedValueOnce(new Error("offline"));
		click(f.view.el, "Morning brief");
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		// Turning it back on fails, and so does the read after it: it stays off, as the routine is.
		f.routines.setEnabled.mockRejectedValueOnce(new Error("offline"));
		f.routines.list.mockRejectedValueOnce(new Error("offline"));
		click(f.view.el, "Morning brief");
		await settle();
		expect(f.routines.setEnabled).toHaveBeenLastCalledWith(expect.anything(), account, true, expect.any(String));
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(
			"The routine could not be changed. Try again.",
		);
	});
	it("drops a list read that answers after a newer one", async () => {
		const f = mount([routine()]);
		await settle();
		const held: Array<(items: CloudRoutine[]) => void> = [];
		f.routines.list.mockImplementationOnce(
			() =>
				new Promise<CloudRoutine[]>((resolve) => {
					held.push(resolve);
				}),
		);
		f.view.refresh();
		// The change and the read after it both answer before the older read does.
		f.routines.list.mockResolvedValue([routine({ status: "paused" })]);
		click(f.view.el, "Morning brief");
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		held[0]!([routine()]);
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
	});
	it("an edit never writes the status: a routine the member just paused stays paused", async () => {
		const f = mountFolder([routine()]);
		await listed(f.view);
		click(f.view.el, "Morning brief");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1));
		expect(parsed(f.fake.text(PATH)).status).toBe("paused");
		await vi.waitFor(() => expect(f.view.el.querySelector('[role="switch"]')?.getAttribute("aria-busy")).toBeNull());
		await openEditor(f.view);
		f.view.el.querySelector<HTMLTextAreaElement>('[aria-label="What to do"]')!.value =
			"Summarise what changed, briefly.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(2));
		expect(parsed(f.fake.text(PATH))).toMatchObject({
			status: "paused",
			instructions: "Summarise what changed, briefly.",
		});
		f.stop.abort();
	});
	it("keeps focus on a switch through the redraw after its change", async () => {
		const f = mount([routine()]);
		await settle();
		f.view.el.querySelector<HTMLElement>('[role="switch"]')!.focus();
		click(f.view.el, "Morning brief");
		await settle();
		f.routines.list.mockResolvedValue([routine({ status: "paused" })]);
		f.view.refresh();
		await settle();
		const lever = f.view.el.querySelector('[role="switch"]');
		expect(document.activeElement).toBe(lever);
		expect(lever?.getAttribute("aria-checked")).toBe("false");
	});
	it("reads the model accounts for a resume only, and keeps saying why when they could not be read", async () => {
		const routines = mocked([
			routine({ status: "paused" }),
			routine({
				routineId: "10000000-0000-4000-8000-000000000017",
				clientRoutineId: "10000000-0000-4000-8000-000000000018",
				title: "Evening wrap",
			}),
		]);
		const accounts = vi.fn(async () => {
			throw new Error("offline");
		});
		const view = new AgentRoutines(
			() => staff,
			{ routines, accounts, canManage: () => true },
			new AbortController().signal,
		);
		document.body.append(view.el);
		await settle();
		click(view.el, "Morning brief");
		await settle();
		expect(routines.setEnabled).not.toHaveBeenCalled();
		expect(controls(rowsOf(view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(view.el.querySelector(".surface-status")?.textContent).toBe(
			"Your model accounts could not be read. Try again.",
		);
		// A pause needs no login: it goes ahead without the accounts.
		click(view.el, "Evening wrap");
		await settle();
		expect(routines.setEnabled).toHaveBeenCalledWith(
			expect.objectContaining({ title: "Evening wrap" }),
			undefined,
			false,
			expect.any(String),
		);
		expect(accounts).toHaveBeenCalledTimes(1);
	});
	it("puts a switch that could not be changed back, and keeps saying why", async () => {
		const f = mount([routine()]);
		await settle();
		f.routines.setEnabled.mockRejectedValueOnce(new Error("offline"));
		click(f.view.el, "Morning brief");
		await settle();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:true"]);
		expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(
			"The routine could not be changed. Try again.",
		);
	});
	it("opens a routine from anywhere on its row but its controls, read first, and says when it runs next", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			// Friday 25 September, 11:00 in Copenhagen, the viewer's zone.
			vi.setSystemTime(new Date("2026-09-25T09:00:00.000Z"));
			localStorage.setItem("qorpera.web.time-zone", "Europe/Copenhagen");
			const at = (n: number, nextRunAt: string) =>
				routine({
					routineId: `10000000-0000-4000-8000-00000000014${n}`,
					clientRoutineId: `10000000-0000-4000-8000-00000000015${n}`,
					title: `Routine ${n}`,
					nextRunAt,
				});
			const f = mount([
				at(1, "2026-09-25T14:00:00.000Z"),
				at(2, "2026-09-26T06:30:00.000Z"),
				at(3, "2026-10-26T07:30:00.000Z"),
				routine({ status: "paused", nextRunAt: "2026-09-26T06:30:00.000Z" }),
			]);
			await settle();
			// Clocks may write a narrow space before AM.
			const plain = (text: string | undefined) => text?.replace(/\s/g, " ");
			expect(rowsOf(f.view.el).map((row) => plain(line(row)))).toEqual([
				"Mon at 8:30 AM · next 04:00 PM",
				"Mon at 8:30 AM · next tomorrow",
				"Mon at 8:30 AM · next Oct 26",
				// A paused routine plans no next run.
				"Mon at 8:30 AM · Paused",
			]);
			// The switch acts without opening the routine.
			const [first] = rowsOf(f.view.el);
			first!.querySelector<HTMLElement>('[role="switch"]')!.click();
			await settle();
			expect(f.routines.setEnabled).toHaveBeenCalledTimes(1);
			expect(f.view.el.querySelector(".routine-editor")).toBeNull();
			// The row's own room opens it, as its button does: read first, its file not read yet.
			rowsOf(f.view.el)[1]!.click();
			const reading = f.view.el.querySelector(".routine-editor.is-reading")!;
			expect(reading.querySelector(".routine-name")?.textContent).toBe("Routine 2");
			expect(
				[...reading.querySelectorAll(".routine-read-top button")].map((item) => [item.className, item.textContent]),
			).toEqual([
				["routine-text routine-back", "Routines"],
				["routine-text routine-edit", "Edit"],
			]);
			expect(f.routines.open).not.toHaveBeenCalled();
			// Edit opens the composer on the routine's file.
			click(f.view.el, "Edit");
			await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).not.toBeNull());
			expect(f.view.el.querySelector(".is-reading")).toBeNull();
			expect(f.routines.open).toHaveBeenCalledWith(expect.objectContaining({ title: "Routine 2" }));
			expect(field(f.view.el, "Routine name").value).toBe("Routine 2");
		} finally {
			vi.useRealTimers();
		}
	});
	it.each([
		[["monday", "tuesday", "wednesday", "thursday", "friday"], "Weekdays at 8:48"],
		[["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"], "Every day at 8:48"],
		[["saturday", "sunday"], "Weekends at 8:48"],
		[["friday", "monday"], "Mon, Fri at 8:48"],
	] as const)("says when %j runs in few words", async (weekdays, words) => {
		// The viewer reads times on the routine's own clock: no zone is named.
		localStorage.setItem("qorpera.web.time-zone", "Europe/Copenhagen");
		const f = mount([
			routine({
				triggers: [
					{
						id: "t",
						kind: "schedule",
						intervalMinutes: 1440,
						weekdays: [...weekdays],
						localTime: "08:48",
						timeZone: "Europe/Copenhagen",
					},
				],
			}),
		]);
		await settle();
		expect(f.view.el.querySelector(".routine-row-line")?.textContent).toMatch(new RegExp(`^${words}\\sAM$`));
	});
	it("names the routine's zone when the viewer's clock is another, beside the time it belongs to", async () => {
		localStorage.setItem("qorpera.web.time-zone", "America/New_York");
		const f = mount([
			routine({
				triggers: [
					routine().triggers[0]!,
					{
						id: "f",
						kind: "listener",
						source: "company-file",
						path: "finance/invoices",
						match: "exact",
						timeZone: "Europe/Copenhagen",
					},
				],
			}),
		]);
		await settle();
		expect(f.view.el.querySelector(".routine-row-line")?.textContent).toMatch(
			/^Mon at 8:30\sAM \(Europe\/Copenhagen\); When finance\/invoices changes$/,
		);
	});
	it("opens a routine a member may not change read-only: its instruction as text, and no Save", async () => {
		const f = mount([routine({ prompt: "Summarise what changed.\n\n1. Inbox\n2. Calendar" })], false);
		f.routines.payer.mockResolvedValue({
			routineId: ROUTINE_ID,
			routineVersion: 1,
			status: "active",
			pauseReason: null,
			connectionId: account.connectionId,
			payer: "company",
			payerUserId: null,
			savedByUserId: "10000000-0000-4000-8000-000000000041",
			canPay: true,
			waitsFor: null,
			since: "2026-10-03T08:00:00.000Z",
			changedByUserId: null,
			changeReason: null,
		});
		await vi.waitFor(() => expect(f.routines.payer).toHaveBeenCalled());
		await settle();
		const [row] = rowsOf(f.view.el);
		expect(controls(row!)).toEqual(["Open", "switch:true"]);
		row!.click();
		const form = f.view.el.querySelector(".routine-editor.is-reading")!;
		expect(form).not.toBeNull();
		expect(form.querySelector(".routine-name")?.textContent).toBe("Morning brief");
		expect(form.querySelector(".routine-prompt")?.textContent).toBe(
			"Summarise what changed.\n\n1. Inbox\n2. Calendar",
		);
		// Nothing to change: no fields, no Save; When, Reply and who pays as plain lines.
		expect(form.querySelectorAll("input, textarea, select")).toHaveLength(0);
		expect([...form.querySelectorAll("button")].map((item) => item.textContent)).toEqual(["Routines"]);
		expect([...form.querySelectorAll(".routine-field")].map((item) => item.textContent?.replace(/\s/g, " "))).toEqual(
			[expect.stringMatching(/^WhenMon at 8:30 AM/), "ReplyAlways", "Runs onPaid by the company since Oct 3, 2026"],
		);
		expect(f.routines.open).not.toHaveBeenCalled();
		expect(document.activeElement?.textContent).toBe("Routines");
		// A read that answers meanwhile does not draw the list over it.
		f.view.refresh();
		await settle();
		expect(f.view.el.querySelector(".routine-editor.is-reading")).not.toBeNull();
		click(f.view.el, "Routines");
		expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines");
		expect(document.activeElement).toBe(rowsOf(f.view.el)[0]!.querySelector(".routine-row-main"));

		// An ended routine reads as done, and why.
		const done = mount([routine({ status: "concluded", conclusion: "The launch went out." })]);
		await settle();
		rowsOf(done.view.el).at(-1)!.querySelector<HTMLButtonElement>(".routine-row-main")!.click();
		expect(done.view.el.querySelector(".routine-editor.is-reading .routine-hint")?.textContent).toBe(
			"Done · The launch went out.",
		);
	});
	it("locks the switch of an ended routine and of one whose file it does not find, says why, and does nothing", async () => {
		const done = routine({
			routineId: "10000000-0000-4000-8000-000000000061",
			title: "Launch watch",
			status: "concluded",
			conclusion: "The launch went out.",
		});
		const expired = routine({
			routineId: "10000000-0000-4000-8000-000000000062",
			title: "One check",
			status: "expired",
		});
		const fileless = routine({ routineId: "10000000-0000-4000-8000-000000000063", title: "Evening wrap" });
		const f = mount([done, expired, fileless, routine()]);
		// Only the last routine's file is found.
		f.routines.files.mockResolvedValue(new Set([ROUTINE_ID]));
		await settle();
		f.view.refresh();
		await settle();
		const levers = rowsOf(f.view.el).map((row) => row.querySelector<HTMLButtonElement>('[role="switch"]')!);
		expect(
			levers.map((lever) => [
				lever.getAttribute("aria-checked"),
				lever.getAttribute("aria-disabled"),
				lever.classList.contains("is-locked"),
				lever.title,
			]),
		).toEqual([
			["false", "true", true, `Done: ${staff.displayName} ended this routine`],
			["false", "true", true, "This routine has ended"],
			["true", "true", true, "This routine can't be changed from here"],
			["true", null, false, "Pause routine"],
		]);
		for (const lever of levers.slice(0, 3)) lever.click();
		await settle();
		expect(f.routines.setEnabled).not.toHaveBeenCalled();
		expect(f.view.el.querySelector(".routine-editor, .routine-login")).toBeNull();
		expect(levers.slice(0, 3).map((lever) => lever.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
	});
	it("is the agent card's page in back mode: the title beside a way back to the card, no figure or name", async () => {
		for (const back of [false, true]) {
			const close = vi.fn();
			const view = new AgentRoutines(
				() => staff,
				{
					routines: mocked([routine()]),
					accounts: async () => ({ connections: [account] }),
					canManage: () => true,
				},
				new AbortController().signal,
				close,
				back,
			);
			document.body.append(view.el);
			await settle();
			const control = view.el.querySelector<HTMLButtonElement>(".routine-close")!;
			const label = back ? "Back to agent details" : "Close routines";
			expect([control.getAttribute("aria-label"), control.title]).toEqual([label, label]);
			expect([...control.querySelectorAll("path")].map((path) => path.getAttribute("d"))).toEqual(
				back ? ["m14 5-7 7 7 7M7 12h14"] : ["m6 6 12 12M6 18 18 6"],
			);
			// In the card the title stands beside the way back, with no figure or name: the card is the agent's.
			expect(view.el.querySelector(".routine-top h2")?.textContent).toBe(back ? "Routines" : undefined);
			expect(view.el.querySelector(".routine-heading") === null).toBe(back);
			expect(view.el.querySelector(".routine-top .routine-create")).not.toBeNull();
			click(view.el, label);
			expect(close).toHaveBeenCalledTimes(1);
			view.el.remove();
		}
	});
	it("offers New routine as a + icon, named for its readers, that opens the composer on a blank routine", async () => {
		const f = mount([routine()]);
		await listed(f.view);
		const create = f.view.el.querySelector<HTMLButtonElement>("button.icon-button.routine-create")!;
		expect([create.getAttribute("aria-label"), create.title, create.getAttribute("data-focus")]).toEqual([
			"New routine",
			"New routine",
			"create",
		]);
		expect(create.textContent).toBe("");
		expect([...create.querySelectorAll("path")].map((path) => path.getAttribute("d"))).toEqual(["M12 5v14M5 12h14"]);
		create.click();
		await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).not.toBeNull());
		expect(field(f.view.el, "Routine name").value).toBe("");
		expect(f.routines.open).not.toHaveBeenCalled();
	});
	it("steps back from the composer to the list, focus on what opened it, and closes the list", async () => {
		const back = vi.fn();
		const routines = mocked([routine()]);
		const view = new AgentRoutines(
			() => staff,
			{ routines, accounts: async () => ({ connections: [account] }), canManage: () => true },
			new AbortController().signal,
			back,
		);
		document.body.append(view.el);
		// The list is headed by the agent: "Routines" and its name.
		expect(view.el.querySelector(".routine-heading")?.textContent).toBe(`Routines${staff.displayName}`);
		await openEditor(view);
		expect(view.el.querySelector("h2")).toBeNull();
		expect(document.activeElement).toBe(field(view.el, "Routine name"));
		expect(field<HTMLTextAreaElement>(view.el, "What to do").placeholder).toBe(
			`What should ${staff.displayName} do?`,
		);
		expect(routines.open).toHaveBeenCalledWith(expect.objectContaining({ routineId: ROUTINE_ID }));
		view.refresh();
		await settle();
		expect(view.el.querySelector(COMPOSER)).not.toBeNull();
		click(view.el, "Routines");
		expect(view.el.querySelector("h2")?.textContent).toBe("Routines");
		expect(view.el.textContent).toContain("Morning brief");
		expect(document.activeElement).toBe(editButton(view.el));
		click(view.el, "New routine");
		await settle();
		click(view.el, "Cancel");
		expect(view.el.querySelector("h2")?.textContent).toBe("Routines");
		expect(document.activeElement?.getAttribute("aria-label")).toBe("New routine");
		click(view.el, "Close routines");
		expect(back).toHaveBeenCalledTimes(1);
		expect(routines.save).not.toHaveBeenCalled();
	});
});

describe("a new routine's file (P34r)", () => {
	it("writes the file in the agent's routines folder, its name from the title, after the consent and binding", async () => {
		const fake = seeded();
		fake.put(WEEKLY, writeRoutineFile(routineFile({ id: OTHER_FILE, title: "Weekly close" })));
		const f = mountFolder([], { fake });
		await openEditor(f.view, "New routine");
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(fake.commits).toHaveLength(1));
		// The name is free among the listed routines' file names, without their .md.
		const path = WEEKLY_2;
		const [commit] = fake.commits;
		expect(commit!.operationKey).toMatch(/^web:routine-create:[0-9a-f-]{36}$/);
		expect(commit!.units).toEqual([{ op: "write", path, text: expect.any(String) }]);
		// The reply and the effort are written out: a member's routine replies every time, at low effort.
		const text = (commit!.units[0] as { text: string }).text;
		expect(text).toContain("\nreply: required\n");
		expect(text).toContain("\neffort: low\n");
		const file = parsed(fake.text(path), path);
		expect(file).toMatchObject({
			title: "Weekly close",
			status: "active",
			trigger: { when: "weekly", days: ["mon", "tue", "wed", "thu", "fri"], time: "09:00", starts: null },
			effort: "low",
			reply: "required",
			instructions: "Close the week.",
		});
		expect(file.id).not.toBe(OTHER_FILE);
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		f.stop.abort();
	});
	it("makes the routines folder first, in the same change set, when the agent has none", async () => {
		const fake = seeded({ routinesFolder: false, text: null });
		const f = writer(fake);
		await expect(f.routines.save(newDraft(), account, "save-1")).resolves.toBe("saved");
		expect(fake.commits.map((commit) => paths(commit.units))).toEqual([
			[
				["mkdir", ROUTINES],
				["write", WEEKLY],
			],
		]);
		expect(fake.kind(ROUTINES)).toBe("folder");
		expect(parsed(fake.text(WEEKLY), WEEKLY)).toMatchObject({
			id: newDraft().clientRoutineId,
			trigger: { when: "weekly", days: ["mon", "fri"], time: "16:00", starts: null },
			timezone: "Europe/Copenhagen",
		});
	});
	it("reads each unit's outcome: a folder made since the read leaves the write saved; else it goes again without the mkdir", async () => {
		const fake = seeded({ routinesFolder: false, text: null });
		const read = fake.folder.read.getMockImplementation()!;
		fake.folder.read.mockImplementationOnce(async (...args) => {
			const answer = await read(...args);
			fake.mkdir(ROUTINES);
			return answer;
		});
		const f = writer(fake);
		await expect(f.routines.save(newDraft(), account, "save-1")).resolves.toBe("saved");
		expect(fake.commits).toHaveLength(1);
		expect(fake.has(WEEKLY)).toBe(true);

		// The mkdir is exists and the write was not saved: the folder is read again and the write goes alone.
		const other = seeded({ routinesFolder: false, text: null });
		const g = writer(other);
		other.folder.commit.mockImplementationOnce(async (_key, units) => {
			other.mkdir(ROUTINES);
			return {
				commitId: "10000000-0000-4000-8000-0000000000f1",
				seq: null,
				replay: false,
				units: units.map((unit, index) => ({
					unit: index + 1,
					op: unit.op,
					path: unit.op === "move" ? unit.from : unit.path,
					to: null,
					version: null,
					outcome: index === 0 ? "conflict" : "refused",
					reason: index === 0 ? "exists" : "parent_missing",
					problems: [],
				})),
			} satisfies CloudMemberFolderCommit;
		});
		await expect(g.routines.save(newDraft(), account, "save-1")).resolves.toBe("saved");
		const sent = other.folder.commit.mock.calls.map(([, units]) => paths(units));
		expect(sent).toEqual([
			[
				["mkdir", ROUTINES],
				["write", WEEKLY],
			],
			[["write", WEEKLY]],
		]);
	});
	it("takes the next name, with a new operation key, when another writer took the file since the listing", async () => {
		const fake = seeded({ text: null });
		const list = fake.folder.list.getMockImplementation()!;
		fake.folder.list.mockImplementationOnce(async (...args) => {
			const page = await list(...args);
			fake.put(WEEKLY, writeRoutineFile(routineFile({ id: OTHER_FILE, title: "Weekly close" })));
			return page;
		});
		const f = writer(fake);
		await expect(f.routines.save(newDraft(), account, "save-1")).resolves.toBe("saved");
		expect(fake.commits.map((commit) => paths(commit.units))).toEqual([[["write", WEEKLY]], [["write", WEEKLY_2]]]);
		expect(fake.commits[1]!.operationKey).not.toBe(fake.commits[0]!.operationKey);
		expect(parsed(fake.text(WEEKLY), WEEKLY).id).toBe(OTHER_FILE);
		expect(parsed(fake.text(WEEKLY_2), WEEKLY_2).id).toBe(newDraft().clientRoutineId);
	});
	it("sends a change set whose answer was lost again as it was; a file there with the draft's id is this routine", async () => {
		const fake = seeded({ text: null });
		const f = writer(fake);
		fake.loseAnswer();
		await expect(f.routines.save(newDraft(), account, "save-1")).rejects.toThrow("Failed to fetch");
		await expect(f.routines.save(newDraft(), account, "save-1")).resolves.toBe("saved");
		expect(fake.commits).toHaveLength(2);
		expect(fake.commits[1]).toEqual(fake.commits[0]);
		expect(fake.children(ROUTINES)).toEqual([WEEKLY]);
		// A save that does not know that change set finds the draft's id at the name it takes: it is saved.
		fake.folder.list.mockResolvedValueOnce({ asOfSeq: fake.seq, entries: [], next: null });
		await expect(f.routines.save(newDraft(), account, "save-2")).resolves.toBe("saved");
		expect(fake.commits).toHaveLength(3);
		expect(fake.children(ROUTINES)).toEqual([WEEKLY]);
	});
	it("saves a new routine whose answer was lost with the next Save, as one file, and the list comes back", async () => {
		const fake = seeded({ text: null });
		const f = mountFolder([], { fake });
		await openEditor(f.view, "New routine");
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		fake.loseAnswer();
		click(f.view.el, "Save");
		await vi.waitFor(() =>
			expect(status(f.view.el)).toBe("The routine could not be saved. Your draft is still here."),
		);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		// The second Save sends the same change set again, under its key: a replay of the routine it made.
		expect(fake.commits).toHaveLength(2);
		expect(fake.commits[1]).toEqual(fake.commits[0]);
		expect(fake.children(ROUTINES)).toEqual([WEEKLY]);
		expect(f.view.el.textContent).not.toContain("Nothing changed.");
		f.stop.abort();
	});
	it("is saved when a lost change set's replay saved the routine, though the draft's change since adds nothing", async () => {
		const fake = seeded({ text: null });
		const f = writer(fake);
		fake.loseAnswer();
		await expect(f.routines.save(newDraft(), account, "save-1")).rejects.toThrow("Failed to fetch");
		// Another trigger id is the same draft (the file does not keep it); a title the file trims makes the same file.
		const again = newDraft({ title: "Weekly close ", trigger: { ...newDraft().trigger, id: "another" } });
		await expect(f.routines.save(again, account, "save-1")).resolves.toBe("saved");
		expect(fake.commits).toHaveLength(2);
		expect(fake.commits[1]).toEqual(fake.commits[0]);
		expect(fake.children(ROUTINES)).toEqual([WEEKLY]);
	});
	it("opens a new routine that a lost answer made on its file when someone changed it before the draft's change", async () => {
		const fake = seeded({ text: null });
		const f = mountFolder([], { fake });
		// The list is the index's: each routine file in the folder, by its index id and its file's id.
		f.routines.list.mockImplementation(async () =>
			(fake.stateFolders().routines ?? []).map((item) =>
				indexed(fake.text(item.file)!, {
					routineId: item.routineId,
					clientRoutineId: parsed(fake.text(item.file), item.file).id,
				}),
			),
		);
		await openEditor(f.view, "New routine");
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		fake.loseAnswer();
		click(f.view.el, "Save");
		await vi.waitFor(() =>
			expect(status(f.view.el)).toBe("The routine could not be saved. Your draft is still here."),
		);
		// Someone renames the routine the lost answer made, and the member changes their draft.
		const made = WEEKLY;
		const renamed = fake.put(made, fake.text(made)!.replace("title: Weekly close", "title: Friday close"));
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week, with totals.";
		click(f.view.el, "Save");
		// The replay is saved; the draft's change since meets the rename, and the form opens on the routine's file.
		await vi.waitFor(() => expect(status(f.view.el)).toBe("This routine changed while you were editing it."));
		expect(f.view.el.querySelector(COMPOSER)).not.toBeNull();
		expect(field(f.view.el, "Routine name").value).toBe("Friday close");
		expect(field<HTMLTextAreaElement>(f.view.el, "What to do").value).toBe("Close the week.");
		expect(fake.commits).toHaveLength(3);
		expect(fake.commits[1]).toEqual(fake.commits[0]);
		expect(fake.children(ROUTINES)).toEqual([made]);
		// The next Save edits the file as it is now.
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week, with totals.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		expect(fake.commits).toHaveLength(4);
		expect(fake.commits[3]!.operationKey).toMatch(/^web:routine-update:/);
		expect(fake.commits[3]!.units).toEqual([
			{ op: "write", path: made, text: expect.any(String), expectedVersion: renamed },
		]);
		expect(parsed(fake.text(made), made)).toMatchObject({
			title: "Friday close",
			instructions: "Close the week, with totals.",
		});
		expect(fake.children(ROUTINES)).toEqual([made]);
		f.stop.abort();
	});
	it("saves no trigger a member's editor does not make, such as a file change", async () => {
		const fake = seeded({ text: null });
		const f = writer(fake);
		const trigger = parseCloudRoutineTrigger({
			id: "f",
			kind: "listener",
			source: "company-file",
			path: "finance/invoices",
			match: "subtree",
			timeZone: "UTC",
		});
		await expect(f.routines.save(newDraft({ trigger }), account, "save-1")).rejects.toThrow(
			"every few minutes or on chosen days",
		);
		expect(f.calls).toEqual([]);
		expect(fake.commits).toEqual([]);
	});
	// The Mailbox gives an address to an agent with one (views/mailbox.ts, "who answers it").
	it("saves a new routine that starts on what arrives at a mailbox", async () => {
		const fake = seeded({ text: null });
		const f = writer(fake);
		const hook = "10000000-0000-4000-8000-0000000000a1";
		const trigger = parseCloudRoutineTrigger({
			id: "file",
			kind: "listener",
			source: "event",
			hookId: hook,
			only: ["mail.received"],
			timeZone: "Europe/Copenhagen",
			replyPolicy: "optional",
		});
		const draft = newDraft({ title: "Answer email to hello@acme.example", prompt: "Answer it.", trigger });
		await expect(f.routines.save(draft, account, "save-1")).resolves.toBe("saved");
		const path = `${ROUTINES}/answer-email-to-helloacmeexample.md`;
		expect(fake.commits.map((commit) => paths(commit.units))).toEqual([[["write", path]]]);
		expect(parsed(fake.text(path), path)).toMatchObject({
			id: draft.clientRoutineId,
			title: "Answer email to hello@acme.example",
			status: "active",
			trigger: { when: "event", hook, only: ["mail.received"] },
			timezone: "Europe/Copenhagen",
			reply: "optional",
			effort: "low",
			instructions: "Answer it.",
		});
		// The member's login is consented and bound first, as for any new routine.
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
	});
});

describe("an edit of a routine's file (P34r)", () => {
	it("rewrites only what the edit changes, and keeps every other byte", async () => {
		const before = routineText({
			ends: "2027-01-01T00:00:00Z",
			runs: 40,
			quiet: { start: "22:00", end: "07:00", timezone: "Europe/Copenhagen" },
			effort: "high",
			reply: "optional",
		}).replace("effort: high", "effort: high # the agent's choice");
		const fake = seeded({ text: before });
		const version = fake.version(PATH);
		const f = mountFolder([indexed(before)], { fake });
		await openEditor(f.view);
		// The form is the file's: an agent's reply shows; its effort stays.
		expect(reply(f.view.el)).toBe("When there is news");
		field(f.view.el, "Routine name").value = "Morning digest";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Summarise what changed, in three lines.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(fake.commits).toHaveLength(1));
		expect(fake.commits[0]!.operationKey).toMatch(/^web:routine-update:/);
		expect(fake.commits[0]!.units).toEqual([
			{ op: "write", path: PATH, text: expect.any(String), expectedVersion: version },
		]);
		expect(fake.text(PATH)).toBe(
			before
				.replace("title: Morning brief", "title: Morning digest")
				.replace("Summarise what changed.", "Summarise what changed, in three lines."),
		);
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		f.stop.abort();
	});
	it("keeps the effort an agent chose, and a member's new routine starts at low", async () => {
		const text = routineText({ effort: "high" });
		const fake = seeded({ text });
		const f = mountFolder([indexed(text)], { fake });
		await openEditor(f.view);
		field(f.view.el, "Routine name").value = "Morning brief, shorter";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(fake.commits).toHaveLength(1));
		expect(parsed(fake.text(PATH))).toMatchObject({ title: "Morning brief, shorter", effort: "high" });
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		await openEditor(f.view, "New routine");
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(fake.commits).toHaveLength(2));
		const made = WEEKLY;
		expect(parsed(fake.text(made), made)).toMatchObject({ title: "Weekly close", effort: "low" });
		expect(parsed(fake.text(made), made).id).not.toBe(FILE_ID);
		f.stop.abort();
	});
	it("writes nothing when nothing changed, and asks for no login", async () => {
		const f = mountFolder([routine()]);
		await openEditor(f.view);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(status(f.view.el)).toBe("Nothing changed."));
		expect(f.fake.commits).toEqual([]);
		expect(f.calls).toEqual([]);
		expect(f.view.el.querySelector(COMPOSER)).not.toBeNull();
		f.stop.abort();
	});
	it("retries a version_changed while what the form shows is as it opened, keeping the other change", async () => {
		const fake = seeded();
		const f = mountFolder([routine()], { fake });
		await openEditor(f.view);
		// Meanwhile someone pauses the routine and gives it quiet hours: nothing the form shows.
		const quiet = { start: "22:00", end: "07:00", timezone: "Europe/Copenhagen" };
		fake.put(PATH, routineText({ status: "paused", quiet }));
		field(f.view.el, "Routine name").value = "Morning digest";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(fake.commits).toHaveLength(2));
		expect(fake.commits[1]!.operationKey).not.toBe(fake.commits[0]!.operationKey);
		expect(parsed(fake.text(PATH))).toMatchObject({ title: "Morning digest", status: "paused", quiet });
		await vi.waitFor(() => expect(f.view.el.querySelector("h2")?.textContent).toBe("Routines"));
		f.stop.abort();
	});
	it("stops when someone changed what the form shows, and opens the form again on the file", async () => {
		const fake = seeded();
		const f = mountFolder([routine()], { fake });
		await openEditor(f.view);
		fake.put(PATH, routineText({ title: "Morning digest" }));
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Summarise it all.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(status(f.view.el)).toBe("This routine changed while you were editing it."));
		expect(fake.commits).toHaveLength(1);
		expect(field(f.view.el, "Routine name").value).toBe("Morning digest");
		expect(field<HTMLTextAreaElement>(f.view.el, "What to do").value).toBe("Summarise what changed.");
		expect(parsed(fake.text(PATH)).instructions).toBe("Summarise what changed.");
		f.stop.abort();
	});
	it("says why a refusal saved nothing, in the hook's words, under the editor", async () => {
		const f = mountFolder([routine()]);
		await openEditor(f.view);
		field(f.view.el, "Routine name").value = "Morning digest";
		f.fake.answer("refused", "structured_rule", ["timezone Mars/Olympus is not a time zone the database knows"]);
		click(f.view.el, "Save");
		await vi.waitFor(() =>
			expect(status(f.view.el)).toBe(
				"The routine could not be saved: timezone Mars/Olympus is not a time zone the database knows.",
			),
		);
		expect(parsed(f.fake.text(PATH)).title).toBe("Morning brief");
		f.stop.abort();
	});
	it("sends a change set again with its key after a transport failure; only an answer that saved nothing frees it", async () => {
		const fake = seeded();
		const f = writer(fake);
		const opened = await f.routines.open(routine());
		expect(opened).toMatchObject({ routineId: ROUTINE_ID, path: PATH, version: fake.version(PATH) });
		const draft = editDraft(opened, { title: "Morning digest" });
		fake.failCommit();
		await expect(f.routines.save(draft, account, "save-1")).rejects.toThrow("Failed to fetch");
		fake.answer("refused", "structured_rule", ["the title is not allowed"]);
		const refused = await f.routines.save(draft, account, "save-1").catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(WebCompanyFolderRejectedError);
		expect((refused as WebCompanyFolderRejectedError).problems).toEqual(["the title is not allowed"]);
		await expect(f.routines.save(draft, account, "save-1")).resolves.toBe("saved");
		const keys = fake.commits.map((commit) => commit.operationKey);
		expect(keys).toHaveLength(3);
		expect(keys[1]).toBe(keys[0]);
		expect(fake.commits[1]!.units).toEqual(fake.commits[0]!.units);
		expect(keys[2]).not.toBe(keys[1]);
		expect(parsed(fake.text(PATH)).title).toBe("Morning digest");
	});
	it("writes a draft changed after a lost answer on top of what that change set wrote", async () => {
		const fake = seeded();
		const f = writer(fake);
		const opened = await f.routines.open(routine());
		fake.loseAnswer();
		await expect(f.routines.save(editDraft(opened, { title: "Morning digest" }), account, "save-1")).rejects.toThrow(
			"Failed to fetch",
		);
		await expect(
			f.routines.save(editDraft(opened, { title: "Morning digest", prompt: "Brief me." }), account, "save-1"),
		).resolves.toBe("saved");
		expect(fake.commits).toHaveLength(3);
		expect(fake.commits[1]).toEqual(fake.commits[0]);
		expect(parsed(fake.text(PATH))).toMatchObject({ title: "Morning digest", instructions: "Brief me." });
	});
	it("checks a change made since a lost answer against what that change set wrote, at the version its replay gives", async () => {
		const fake = seeded();
		const f = writer(fake);
		const opened = await f.routines.open(routine());
		fake.loseAnswer();
		await expect(f.routines.save(editDraft(opened, { title: "Morning digest" }), account, "save-1")).rejects.toThrow(
			"Failed to fetch",
		);
		const written = fake.version(PATH);
		// Meanwhile someone changes what the form shows: the edit stops instead of writing over it.
		fake.put(PATH, routineText({ title: "Evening brief" }));
		const changed = editDraft(opened, { title: "Morning digest", prompt: "Brief me." });
		await expect(f.routines.save(changed, account, "save-1")).rejects.toBeInstanceOf(WebRoutineChangedError);
		expect(fake.commits).toHaveLength(3);
		expect(fake.commits[2]!.units).toEqual([
			{ op: "write", path: PATH, text: expect.any(String), expectedVersion: written },
		]);
		expect(parsed(fake.text(PATH))).toMatchObject({
			title: "Evening brief",
			instructions: "Summarise what changed.",
		});

		// A change to what the form does not show is kept under the edit.
		const other = seeded();
		const g = writer(other);
		const again = await g.routines.open(routine());
		other.loseAnswer();
		await expect(g.routines.save(editDraft(again, { title: "Morning digest" }), account, "save-2")).rejects.toThrow(
			"Failed to fetch",
		);
		other.put(PATH, routineText({ title: "Morning digest", status: "paused" }));
		await expect(
			g.routines.save(editDraft(again, { title: "Morning digest", prompt: "Brief me." }), account, "save-2"),
		).resolves.toBe("saved");
		expect(other.commits).toHaveLength(4);
		expect(parsed(other.text(PATH))).toMatchObject({
			title: "Morning digest",
			status: "paused",
			instructions: "Brief me.",
		});
	});
	it("forgets a save that failed with nothing unanswered: the next save with its id starts from what it opened", async () => {
		const fake = seeded();
		const f = writer(fake);
		const opened = await f.routines.open(routine());
		fake.answer("refused", "structured_rule", ["the title is not allowed"]);
		await expect(
			f.routines.save(editDraft(opened, { title: "Morning digest" }), account, "save-1"),
		).rejects.toBeInstanceOf(WebCompanyFolderRejectedError);
		// Someone renames the routine, and it is opened again: a save under the same id edits that read, not the first.
		fake.put(PATH, routineText({ title: "Evening brief" }));
		const reopened = await f.routines.open(routine());
		await expect(f.routines.save(editDraft(reopened, { prompt: "Brief me." }), account, "save-1")).resolves.toBe(
			"saved",
		);
		expect(fake.commits).toHaveLength(2);
		expect(parsed(fake.text(PATH))).toMatchObject({ title: "Evening brief", instructions: "Brief me." });
	});
});

describe("pausing and resuming a routine's file (P34r)", () => {
	it("pauses by writing status: paused with no login, and writes nothing when the file already says paused", async () => {
		const f = mountFolder([routine()]);
		await listed(f.view);
		const before = f.fake.text(PATH)!;
		click(f.view.el, "Morning brief");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1));
		expect(f.fake.text(PATH)).toBe(before.replace("status: active", "status: paused"));
		expect(f.fake.commits[0]!.operationKey).toMatch(/^web:routine-pause:/);
		expect(f.calls).toEqual([]);
		f.stop.abort();
		document.body.replaceChildren();

		const paused = mountFolder([routine()], { fake: seeded({ text: routineText({ status: "paused" }) }) });
		await listed(paused.view);
		click(paused.view.el, "Morning brief");
		await vi.waitFor(() => expect(paused.routines.setEnabled).toHaveBeenCalledTimes(1));
		await vi.waitFor(() =>
			expect(paused.view.el.querySelector('[role="switch"]')?.getAttribute("aria-busy")).toBeNull(),
		);
		expect(paused.fake.commits).toEqual([]);
		expect(paused.view.el.querySelector(".surface-status")).toBeNull();
		paused.stop.abort();
	});
	it("resumes after the consent and binding; an active file is saved as it is, ending a pause the index alone records", async () => {
		const f = mountFolder([routine({ status: "paused" })], {
			fake: seeded({ text: routineText({ status: "paused" }) }),
		});
		await listed(f.view);
		click(f.view.el, "Morning brief");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1));
		expect(parsed(f.fake.text(PATH)).status).toBe("active");
		expect(f.fake.commits[0]!.operationKey).toMatch(/^web:routine-resume:/);
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
		f.stop.abort();
		document.body.replaceChildren();

		// No model account paid, so the platform paused it in the index only: the file still says active.
		const index = mountFolder([
			{ ...routine({ status: "paused" }), pauseReason: "needs_model_account" } as WebRoutine,
		]);
		await listed(index.view);
		const text = index.fake.text(PATH);
		const version = index.fake.version(PATH);
		click(index.view.el, "Morning brief");
		await vi.waitFor(() => expect(index.fake.commits).toHaveLength(1));
		expect(index.fake.commits[0]!.units).toEqual([{ op: "write", path: PATH, text, expectedVersion: version }]);
		expect(index.log).toEqual([CONSENT, SPONSOR, "commit"]);
		index.stop.abort();
	});
	it("says why the hook refused a resume, in its words, and puts the switch back", async () => {
		const f = mountFolder([routine({ status: "paused" })], {
			fake: seeded({ text: routineText({ status: "paused" }) }),
		});
		await listed(f.view);
		f.fake.answer("refused", "structured_rule", ["no login of yours pays for this routine's runs"]);
		click(f.view.el, "Morning brief");
		await vi.waitFor(() =>
			expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(
				"The routine could not be changed: no login of yours pays for this routine's runs.",
			),
		);
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(parsed(f.fake.text(PATH)).status).toBe("paused");
		f.stop.abort();
	});
	it("retries while the file is active or paused, and stops at a file concluded or a routine the index has ended", async () => {
		const rows = vi.fn(() => [indexRow("active")]);
		const fake = seeded();
		const f = writer(fake, rows);
		const commit = fake.folder.commit.getMockImplementation()!;
		// Someone renames the routine between the read and the pause.
		fake.folder.commit.mockImplementationOnce(async (...args) => {
			fake.put(PATH, routineText({ title: "Morning digest" }));
			return commit(...args);
		});
		await f.routines.setEnabled(routine(), undefined, false, "pause-1");
		expect(fake.commits.map((item) => item.operationKey)).toEqual([
			"web:routine-pause:pause-1:1",
			"web:routine-pause:pause-1:2",
		]);
		expect(parsed(fake.text(PATH))).toMatchObject({ title: "Morning digest", status: "paused" });
		expect(rows).toHaveBeenCalledTimes(1);

		// A file concluded meanwhile: nothing is written over it.
		fake.folder.commit.mockImplementationOnce(async (...args) => {
			fake.put(PATH, routineText({ status: "concluded", conclusion: "Done for the year." }));
			return commit(...args);
		});
		await expect(f.routines.setEnabled(routine(), account, true, "resume-1")).rejects.toBeInstanceOf(
			WebRoutineEndedError,
		);
		expect(parsed(fake.text(PATH)).status).toBe("concluded");

		// A routine the index now reads as expired stops too.
		fake.put(PATH, routineText({ status: "paused" }));
		rows.mockReturnValue([indexRow("expired")]);
		fake.folder.commit.mockImplementationOnce(async (...args) => {
			fake.put(PATH, routineText({ status: "paused", title: "Morning digest" }));
			return commit(...args);
		});
		const writes = fake.commits.length;
		await expect(f.routines.setEnabled(routine(), account, true, "resume-2")).rejects.toBeInstanceOf(
			WebRoutineEndedError,
		);
		expect(fake.commits).toHaveLength(writes + 1);
		expect(parsed(fake.text(PATH))).toMatchObject({ status: "paused", title: "Morning digest" });
	});
	it("leaves a routine without a file it can find read-only: its switch locked, no Edit", async () => {
		const other = routine({
			routineId: "10000000-0000-4000-8000-000000000017",
			clientRoutineId: "10000000-0000-4000-8000-000000000018",
			title: "Evening wrap",
		});
		const f = mountFolder([routine(), other]);
		await vi.waitFor(() => expect(rowsOf(f.view.el)).toHaveLength(2));
		expect(rowsOf(f.view.el).map(controls)).toEqual([
			["Open", "switch:true"],
			["Open", "switch:true"],
		]);
		expect(rowsOf(f.view.el)[1]!.querySelector('[role="switch"]')?.getAttribute("aria-disabled")).toBe("true");
		expect(editables(f.view)).toEqual([true, false]);
		f.stop.abort();
		document.body.replaceChildren();

		// A cloud whose state folders read does not list routines' files yet: every routine is read-only.
		const older = mountFolder([routine()], { fake: seeded({ listsRoutines: false }) });
		await vi.waitFor(() => expect(rowsOf(older.view.el)).toHaveLength(1));
		expect(rowsOf(older.view.el).map(controls)).toEqual([["Open", "switch:true"]]);
		expect(editables(older.view)).toEqual([false]);
		await expect(older.routines.setEnabled(routine(), account, true, "resume-1")).rejects.toBeInstanceOf(
			WebRoutineGoneError,
		);
		await expect(older.routines.open(routine())).rejects.toBeInstanceOf(WebRoutineGoneError);
		expect(older.calls).toEqual([]);
		expect(older.fake.commits).toEqual([]);
		older.stop.abort();
		document.body.replaceChildren();

		// The files could not be read this time: the list still shows, read-only, without an error.
		const unread = seeded();
		unread.folder.stateFolders.mockRejectedValueOnce(new Error("Company folder is unavailable (503)"));
		const g = mountFolder([routine()], { fake: unread });
		await vi.waitFor(() => expect(rowsOf(g.view.el)).toHaveLength(1));
		expect(rowsOf(g.view.el).map(controls)).toEqual([["Open", "switch:true"]]);
		expect(g.view.el.querySelector(".surface-status")).toBeNull();
		g.stop.abort();
	});
});

describe("the routine editor's choices", () => {
	it("offers every few minutes or days at a time, and minutes from 5", async () => {
		const f = mount([]);
		await openEditor(f.view, "New routine");
		// The instructions may be as long as the file allows.
		expect(field<HTMLTextAreaElement>(f.view.el, "What to do").maxLength).toBe(32768);
		// Days at a time first; one quiet button turns to every so often, and back.
		const kind = f.view.el.querySelector<HTMLButtonElement>(".routine-kind")!;
		expect(kind.textContent).toBe("or every few hours");
		expect(field(f.view.el, "Interval").closest("[hidden]")).not.toBeNull();
		const every = field(f.view.el, "Interval");
		const unit = field<HTMLSelectElement>(f.view.el, "Interval unit");
		expect([unit.value, every.value, every.min, every.max]).toEqual(["hours", "1", "1", "168"]);
		for (const [name, bounds] of [
			["minutes", ["5", "10080"]],
			["days", ["1", "7"]],
		] as const) {
			unit.value = name;
			unit.dispatchEvent(new Event("change"));
			expect([every.min, every.max]).toEqual(bounds);
		}
		kind.click();
		expect(kind.textContent).toBe("or on chosen days");
		expect(every.closest("[hidden]")).toBeNull();
		expect(field(f.view.el, "Days").closest("[hidden]")).not.toBeNull();
		unit.value = "minutes";
		every.value = "2";
		field(f.view.el, "Routine name").value = "Ping";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Check the inbox.";
		click(f.view.el, "Save");
		await settle();
		expect(status(f.view.el)).toBe("Choose an interval between 5 minutes and 7 days.");
		expect(f.routines.save).not.toHaveBeenCalled();
	});
	it("runs a new routine by the viewer's time zone, and an edit keeps the file's", async () => {
		localStorage.setItem("qorpera.web.time-zone", "America/New_York");
		const f = mount([routine()]);
		await openEditor(f.view, "New routine");
		// The member chooses the account here (none works while they're away), with no note about it.
		expect(f.view.el.querySelector('[aria-label="Model account"]')).not.toBeNull();
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.routines.save).toHaveBeenCalledTimes(1));
		// The routine on the list (Europe/Copenhagen) opens, and keeps its zone.
		await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).toBeNull());
		await openEditor(f.view);
		field(f.view.el, "Routine name").value = "Morning digest";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.routines.save).toHaveBeenCalledTimes(2));
		const drafts = f.routines.save.mock.calls.map((call) => (call as unknown as [WebRoutineDraft])[0]);
		expect(drafts.map((draft) => (draft.trigger as { timeZone?: string }).timeZone)).toEqual([
			"America/New_York",
			"Europe/Copenhagen",
		]);
	});
	it("chooses days with one-letter circles, Monday first, and the reply among three words", async () => {
		const f = mount([]);
		await openEditor(f.view, "New routine");
		const days = [...f.view.el.querySelectorAll<HTMLButtonElement>(".routine-day")];
		expect(
			days.map((day) => [day.textContent, day.getAttribute("aria-label"), day.getAttribute("aria-pressed")]),
		).toEqual([
			["M", "Monday", "true"],
			["T", "Tuesday", "true"],
			["W", "Wednesday", "true"],
			["T", "Thursday", "true"],
			["F", "Friday", "true"],
			["S", "Saturday", "false"],
			["S", "Sunday", "false"],
		]);
		days[5]!.click();
		days[0]!.click();
		expect(days.map((day) => day.getAttribute("aria-pressed"))).toEqual([
			"false",
			"true",
			"true",
			"true",
			"true",
			"true",
			"false",
		]);
		// A member's routine replies every time unless they choose otherwise; arrows move the choice.
		const choices = [...f.view.el.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
		expect(choices.map((choice) => choice.textContent)).toEqual(["Always", "When there is news", "Never"]);
		expect(reply(f.view.el)).toBe("Always");
		expect(choices.map((choice) => choice.tabIndex)).toEqual([0, -1, -1]);
		click(f.view.el, "Never");
		expect(reply(f.view.el)).toBe("Never");
		choices[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		expect(reply(f.view.el)).toBe("Always");
		choices[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
		expect(reply(f.view.el)).toBe("Never");
		expect(document.activeElement).toBe(choices[2]);
		field(f.view.el, "Routine name").value = "Weekend check";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Check the shop.";
		click(f.view.el, "Save");
		await settle();
		const [draft] = f.routines.save.mock.calls[0] as unknown as [WebRoutineDraft];
		expect(draft.trigger).toMatchObject({
			weekdays: ["tuesday", "wednesday", "thursday", "friday", "saturday"],
			replyPolicy: "silent",
		});
	});
	it("runs on the member's own account that works while they're away; the picker shows only when none is on", async () => {
		const on = {
			...account,
			connectionId: "10000000-0000-4000-8000-0000000000c1",
			connectionVersion: 4,
			providerAccountReference: "on@example.invalid",
			allowAutonomous: true,
		} as unknown as NativeMemberConnection;
		const claude = {
			...account,
			connectionId: "10000000-0000-4000-8000-0000000000c2",
			provider: "anthropic",
			nativeHarness: "claude-code",
			allowAutonomous: true,
		} as unknown as NativeMemberConnection;
		const f = mountFolder([], { fake: seeded({ text: null }), connections: [claude, account, on] });
		await openEditor(f.view, "New routine");
		expect(f.view.el.querySelector('[aria-label="Model account"]')).toBeNull();
		expect(f.view.el.textContent).toContain("This routine runs on your own account that works while you're away.");
		field(f.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Close the week.";
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1));
		// The account that is on gets today's idempotent consent and binding; a Claude login never pays.
		expect(f.calls[0]).toEqual([
			CONSENT,
			{ p_profile_id: profileA.profileId, p_connection_id: on.connectionId, p_allow_autonomous: true },
		]);
		f.stop.abort();
		document.body.replaceChildren();

		// None is on: the member chooses, and a Claude login is not offered.
		const g = mount([], true, [claude, account]);
		await openEditor(g.view, "New routine");
		const options = [...g.view.el.querySelectorAll<HTMLOptionElement>('[aria-label="Model account"] option')];
		expect(options.map((option) => option.value)).toEqual([account.connectionId]);
		expect(g.view.el.textContent).not.toContain("This routine runs on your own account");
	});
});

describe("an edit that keeps how a routine runs", () => {
	const HOOK = "10000000-0000-4000-8000-0000000000a1";
	/** Opens the routine with this file in the composer, changes what it may, saves, and answers the file before and
	 * after. */
	async function keepEdited(file: Omit<RoutineFile, "kind">, listed?: (text: string) => CloudRoutine) {
		const before = writeRoutineFile(file);
		const f = mountFolder([listed ? listed(before) : indexed(before)], { fake: seeded({ text: before }) });
		await listed_(f.view);
		editButton(f.view.el).click();
		// Edit is there, as for any routine the member may change.
		expect(f.view.el.querySelector(".routine-edit")).not.toBeNull();
		click(f.view.el, "Edit");
		await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).not.toBeNull());
		// When reads as words: no days, time, interval or switch to another kind.
		const when = f.view.el.querySelector(".routine-field")!;
		expect(when.querySelectorAll("input, select, button")).toHaveLength(0);
		const words = when.textContent?.replace(/\s/g, " ");
		field(f.view.el, "Routine name").value = "Renamed";
		field<HTMLTextAreaElement>(f.view.el, "What to do").value = "Do it another way.";
		click(f.view.el, "Never");
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1), { timeout: 3000 });
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
		await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).toBeNull());
		f.stop.abort();
		document.body.replaceChildren();
		return { before, after: f.fake.text(PATH)!, words };
	}
	const listed_ = (view: AgentRoutines) => vi.waitFor(() => expect(rowsOf(view.el).length).toBeGreaterThan(0));
	/** The file as the edit should write it: the name, the reply and the instructions, every other byte as it was. */
	const changed = (before: string) =>
		before
			.replace("title: Morning brief", "title: Renamed")
			.replace(/^reply: \w+$/m, "reply: silent")
			.replace("Summarise what changed.", "Do it another way.");

	it.each([
		[
			"a dynamic routine's next run",
			routineFile({ trigger: { when: "once", at: "2026-11-02T09:00:00Z" }, reply: "optional" }),
			/^WhenThe agent picks each next run$/,
		],
		[
			"a time window, with quiet hours",
			routineFile({
				trigger: { when: "window", minutes: 30, from: "09:00", to: "17:00", days: ["mon", "tue"], months: null },
				quiet: { start: "22:00", end: "07:00", timezone: "Europe/Copenhagen" },
			}),
			/^WhenEvery 30 minutes between /,
		],
		[
			"a webhook",
			routineFile({ trigger: { when: "event", hook: HOOK, only: ["order.paid"] }, reply: "optional" }),
			/^WhenWhen a hook receives order\.paid$/,
		],
	] as const)("keeps %s, changing only the name, the instructions and the reply", async (_, file, when) => {
		const saved = await keepEdited(file);
		expect(saved.words).toMatch(when);
		expect(saved.after).toBe(changed(saved.before));
		expect(parsed(saved.after)).toMatchObject({ trigger: file.trigger, timezone: file.timezone, reply: "silent" });
	});
	it("keeps the file's one trigger for a routine listed with two", async () => {
		const saved = await keepEdited(routineFile(), (text) =>
			indexed(text, {
				triggers: [
					indexed(text).triggers[0]!,
					{
						id: "f",
						kind: "listener",
						source: "company-file",
						path: "finance",
						match: "subtree",
						timeZone: "UTC",
					},
				],
			}),
		);
		expect(saved.words).toMatch(/^WhenMon at 8:30/);
		expect(saved.after).toBe(changed(saved.before));
	});
	it("writes a kept trigger only when it is the file's, and never for a new routine", async () => {
		const text = routineText({ trigger: { when: "once", at: "2026-11-02T09:00:00Z" } });
		const fake = seeded({ text });
		const w = writer(fake);
		const opened = await w.routines.open(indexed(text));
		expect(opened.trigger).toBeUndefined();
		const own = cloudRoutineTriggerOfFile(opened.file)!;
		const draft = (trigger: CloudRoutineTrigger): WebRoutineDraft => ({
			clientRoutineId: opened.file.id,
			staffAgentId: staff.id,
			title: opened.file.title,
			prompt: opened.file.instructions,
			trigger,
			effort: opened.file.effort,
			opened,
		});
		// Another next run than the file's: the form is no longer the file's, and nothing is written.
		await expect(
			w.routines.save(draft({ ...own, at: "2026-11-09T09:00:00.000Z" } as CloudRoutineTrigger), account, "s1"),
		).rejects.toBeInstanceOf(WebRoutineChangedError);
		expect(fake.commits).toEqual([]);
		// The file's own, its id the editor's and its reply changed: only the reply is written.
		await expect(w.routines.save(draft({ ...own, id: "kept", replyPolicy: "silent" }), account, "s2")).resolves.toBe(
			"saved",
		);
		expect(fake.text(PATH)).toBe(text.replace("reply: required", "reply: silent"));
		// A new routine is never made with a trigger the composer does not make.
		await expect(w.routines.save(newDraft({ trigger: own }), account, "s3")).rejects.toThrow(
			"every few minutes or on chosen days",
		);
	});
});

describe("a member edit of an agent's routine", () => {
	// Monday 5 October, 08:30 in Copenhagen: the first run the agent held the routine back to.
	const firstRunAt = "2026-10-05T06:30:00Z";
	const weekly = routineFile({
		trigger: { when: "weekly", days: ["mon", "wed"], time: "08:30", starts: firstRunAt },
		reply: "optional",
	});
	const every = routineFile({
		trigger: { when: "every", minutes: 90, starts: firstRunAt },
		timezone: null,
		reply: "silent",
	});
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// Half a minute before the hour: a new interval start rounds up to 11:00 however long a test takes.
		vi.setSystemTime(new Date("2026-09-25T09:59:30.000Z"));
		// Times show in the device's zone and jsdom's English.
		vi.stubEnv("TZ", "Europe/Copenhagen");
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});
	const type = (form: Element, label: string, value: string) => {
		const input = form.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
		input.value = value;
		input.dispatchEvent(new Event("input"));
	};
	const waiting = (form: Element) => form.querySelector<HTMLLabelElement>(".routine-wait")!;
	/** Edits the routine with this file and answers its text before and after, and the file as written. */
	async function saveEdited(file: Omit<RoutineFile, "kind">, change: (form: HTMLElement) => void) {
		const before = writeRoutineFile(file);
		const f = mountFolder([indexed(before)], { fake: seeded({ text: before }) });
		await openEditor(f.view);
		change(f.view.el);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1), { timeout: 3000 });
		f.stop.abort();
		document.body.replaceChildren();
		const after = f.fake.text(PATH)!;
		return { before, after, file: parsed(after) };
	}

	it.each([
		["weekly", weekly],
		["every", every],
		["every, without a first-run time", routineFile({ trigger: { when: "every", minutes: 90, starts: null } })],
	] as const)("keeps a %s trigger as the agent set it when only the name changes", async (_, file) => {
		// A weekly routine lost the first-run date the agent chose, so the edit ran it at once.
		const saved = await saveEdited(file, (form) => type(form, "Routine name", "Morning brief, shorter"));
		expect(saved.after).toBe(saved.before.replace("title: Morning brief", "title: Morning brief, shorter"));
	});
	it("moves a held first run with the clock time, so an earlier time still runs on the chosen day", async () => {
		const earlier = await saveEdited(weekly, (form) => {
			expect(waiting(form).hidden).toBe(false);
			expect(waiting(form).textContent).toMatch(/^Wait until Oct 5, 08:30.* before the first run$/);
			type(form, "Time", "08:00");
			expect(waiting(form).textContent).toMatch(/Oct 5, 08:00/);
		});
		// Monday 08:00 in Copenhagen; kept at 08:30, the first run would slip to Wednesday.
		expect(earlier.file.trigger).toEqual({
			when: "weekly",
			days: ["mon", "wed"],
			time: "08:00",
			starts: "2026-10-05T06:00:00Z",
		});
	});
	it("keeps the agent's instant when the moved time has already passed that day", async () => {
		// 10:00 in Copenhagen on the held day; the agent held the first run until 15:00.
		vi.setSystemTime(new Date("2026-10-05T08:00:00.000Z"));
		const afternoon = routineFile({
			...weekly,
			trigger: { when: "weekly", days: ["mon", "wed"], time: "15:00", starts: "2026-10-05T13:00:00Z" },
		});
		const saved = await saveEdited(afternoon, (form) => {
			type(form, "Time", "09:00");
			expect(waiting(form).textContent).toMatch(/^Wait until 03:00.PM before/);
		});
		// Moved to 09:00 it would lie behind the save and run the routine at once.
		expect(saved.file.trigger).toEqual({ ...afternoon.trigger, time: "09:00" });
	});
	it("leaves a held first run unmoved while the time cannot be read", async () => {
		const saved = await saveEdited(weekly, (form) => {
			type(form, "Time", "");
			expect(waiting(form).textContent).toMatch(/Oct 5, 08:30/);
			type(form, "Time", "08:30");
			expect(waiting(form).textContent).toMatch(/Oct 5, 08:30/);
			type(form, "Routine name", "Morning brief, shorter");
		});
		expect(saved.file).toMatchObject({ timezone: "Europe/Copenhagen", trigger: weekly.trigger });
	});
	it("lets a member drop a held first run, which removes it", async () => {
		const drop = (form: HTMLElement) => {
			waiting(form).querySelector("input")!.checked = false;
		};
		expect((await saveEdited(weekly, drop)).file.trigger).toEqual({ ...weekly.trigger, starts: null });
		expect((await saveEdited(every, drop)).file.trigger).toEqual({ when: "every", minutes: 90, starts: null });
		const week = routineFile({
			...every,
			trigger: { when: "every", minutes: 10080, starts: "2026-09-27T10:00:00Z" },
		});
		const dropped = await saveEdited(week, drop);
		expect(dropped.file.trigger).toEqual({ when: "every", minutes: 10080, starts: null });
		expect(dropped.after).not.toMatch(/^starts:/m);
	});
	it("starts a new interval one interval from now, and keeps a first run reached or of another kind of schedule", async () => {
		const longer = await saveEdited(every, (form) => type(form, "Interval", "120"));
		expect(longer.file.trigger).toEqual({ when: "every", minutes: 120, starts: "2026-09-25T12:00:00Z" });
		const reached = routineFile({
			...weekly,
			trigger: { when: "weekly", days: ["mon", "wed"], time: "08:30", starts: "2026-09-21T06:30:00Z" },
		});
		const past = await saveEdited(reached, (form) => {
			expect(waiting(form).hidden).toBe(true);
			type(form, "Routine name", "Morning brief, shorter");
		});
		// Kept as it is: the scheduler ignores a weekly start it has passed.
		expect(past.file.trigger).toEqual(reached.trigger);
		const switched = await saveEdited(weekly, (form) => {
			// Unchecked first: a hidden box no longer acts.
			waiting(form).querySelector("input")!.checked = false;
			form.querySelector<HTMLButtonElement>(".routine-kind")!.click();
			expect(waiting(form).hidden).toBe(true);
		});
		// The weekly date does not become the interval's anchor, and the interval starts one interval from now. The zone
		// stays: quiet hours without their own zone take it.
		expect(switched.file).toMatchObject({
			trigger: { when: "every", minutes: 60, starts: "2026-09-25T11:00:00Z" },
			timezone: "Europe/Copenhagen",
			reply: "optional",
		});
		expect(switched.after).not.toMatch(/^(days|time):/m);
	});
	it("keeps an interval's own zone for days at a time, not the viewer's, and its quiet hours in the zone they go by", async () => {
		// The file keeps a zone that is not the viewer's, and its quiet hours have none of their own.
		const quiet = { start: "22:00", end: "07:00", timezone: "America/New_York" };
		const kept = routineFile({ ...every, timezone: "America/New_York", quiet });
		const toWeekly = (form: HTMLElement) => {
			const kind = form.querySelector<HTMLButtonElement>(".routine-kind")!;
			expect(kind.textContent).toBe("or on chosen days");
			kind.click();
		};
		const same = await saveEdited(kept, toWeekly);
		expect(same.file).toMatchObject({ trigger: { when: "weekly" }, timezone: "America/New_York", quiet });
		expect(same.after).not.toMatch(/^quiet_timezone:/m);
	});
});

describe("routines on a ChatGPT plan (shown only when the member has one)", () => {
	const plan = (allowAutonomous: boolean) =>
		({
			...account,
			connectionId: "10000000-0000-4000-8000-000000000011",
			connectionVersion: 3,
			provider: "openai",
			providerAccountReference: "member@example.invalid",
			loginKind: "chatgpt_plan",
			allowAutonomous,
		}) as unknown as NativeMemberConnection;
	async function draft(view: AgentRoutines) {
		await openEditor(view, "New routine");
		view.el.querySelector<HTMLInputElement>('[aria-label="Routine name"]')!.value = "Weekly close";
		view.el.querySelector<HTMLTextAreaElement>('[aria-label="What to do"]')!.value = "Close the week.";
	}
	const fileRoutine = (update: Partial<CloudRoutine> = {}) =>
		routine({
			triggers: [
				parseCloudRoutineTrigger({
					id: "agent",
					kind: "listener",
					source: "company-file",
					path: "finance/invoices",
					match: "subtree",
					timeZone: "Europe/Copenhagen",
					replyPolicy: "optional",
				}),
			],
			...update,
		});
	it("never turns on work while away for a plan: the editor says where to turn it on", async () => {
		const f = mountFolder([], { fake: seeded({ text: null }), connections: [plan(false)] });
		await draft(f.view);
		// A plan not turned on cannot pay, so there is nothing to choose.
		expect(f.view.el.querySelector('[aria-label="Model account"]')).toBeNull();
		expect(f.view.el.textContent).toContain(
			"Turn on “Work while you're away” for this ChatGPT plan in Settings first.",
		);
		click(f.view.el, "Save");
		await settle();
		expect(status(f.view.el)).toBe("Turn on “Work while you're away” for this ChatGPT plan in Settings first.");
		expect(f.calls).toEqual([]);
		expect(f.fake.commits).toEqual([]);
		f.stop.abort();
	});
	it("binds a plan its member turned on without asking for consent again", async () => {
		const f = mountFolder([], { fake: seeded({ text: null }), connections: [plan(true)] });
		await draft(f.view);
		expect(f.view.el.textContent).toContain("This routine runs on your own account that works while you're away.");
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1), { timeout: 3000 });
		expect(f.calls.map(([name]) => name)).toEqual([SPONSOR]);
		expect(f.calls[0]![1]).toMatchObject({
			p_provider_connection_id: "10000000-0000-4000-8000-000000000011",
			p_provider_connection_version: 3,
			p_allow_autonomous: true,
		});
		f.stop.abort();
	});
	it("never consents a plan for a resume, and never binds one for a file routine", async () => {
		let f = writer(seeded({ text: routineText({ status: "paused" }) }));
		await expect(f.routines.setEnabled(routine({ status: "paused" }), plan(false), true, "r1")).rejects.toThrow(
			"Turn on “Work while you're away”",
		);
		expect(f.log).toEqual([]);
		f = writer(seeded({ text: routineText({ status: "paused" }) }));
		await expect(f.routines.setEnabled(fileRoutine({ status: "paused" }), plan(true), true, "r2")).rejects.toThrow(
			"can't pay for routines that start on a file change",
		);
		expect(f.log).toEqual([]);
		// A Codex login is consented and bound as before, then the file is written.
		f = writer(seeded({ text: routineText({ status: "paused" }) }));
		await f.routines.setEnabled(routine({ status: "paused" }), account, true, "r3");
		expect(f.log).toEqual([CONSENT, SPONSOR, "commit"]);
	});
	it("pauses with no account, resumes on the first account that can pay, and says what to do when none can", async () => {
		// A Codex login comes before a plan for a file routine.
		const both = mount([fileRoutine({ status: "paused" })], true, [plan(true), account]);
		await settle();
		click(both.view.el, "Morning brief");
		await settle();
		expect(both.routines.setEnabled).toHaveBeenCalledWith(expect.anything(), account, true, expect.any(String));
		both.stop.abort();
		document.body.replaceChildren();
		// A pause needs no login.
		const only = mount([routine()], true, [plan(false)]);
		await settle();
		click(only.view.el, "Morning brief");
		await settle();
		expect(only.routines.setEnabled).toHaveBeenCalledWith(expect.anything(), undefined, false, expect.any(String));
		expect(only.view.el.querySelector(".surface-status")).toBeNull();
		only.stop.abort();
		document.body.replaceChildren();
		for (const [items, connections, said] of [
			[
				[routine({ status: "paused" })],
				[plan(false)],
				"Turn on “Work while you're away” for this ChatGPT plan in Settings first.",
			],
			[
				[fileRoutine({ status: "paused" })],
				[plan(true)],
				"A ChatGPT plan can't pay for routines that start on a file change or a webhook.",
			],
			[
				[routine({ status: "paused" })],
				[],
				"Connect a model account in Settings first; a routine runs on the account of the member who last saved it.",
			],
		] as const) {
			const f = mount([...items], true, [...connections]);
			await settle();
			click(f.view.el, "Morning brief");
			await settle();
			expect(f.routines.setEnabled).not.toHaveBeenCalled();
			// The switch is back where it stood.
			expect(controls(rowsOf(f.view.el)[0]!)).toContain("switch:false");
			expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(said);
			f.stop.abort();
			document.body.replaceChildren();
		}
	});
	it("offers a Codex login, not a plan that is not turned on; a Codex login is consented as before", async () => {
		const f = mountFolder([], { fake: seeded({ text: null }), connections: [plan(false), account] });
		await draft(f.view);
		const picker = f.view.el.querySelector<HTMLSelectElement>('[aria-label="Model account"]')!;
		expect([...picker.options].map((option) => option.value)).toEqual([account.connectionId]);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.fake.commits).toHaveLength(1), { timeout: 3000 });
		expect(f.calls[0]).toEqual([
			CONSENT,
			{ p_profile_id: profileA.profileId, p_connection_id: account.connectionId, p_allow_autonomous: true },
		]);
		f.stop.abort();
	});
});

describe("who pays for a routine (20260930095000)", () => {
	const MEMBER = "10000000-0000-4000-8000-000000000041";
	const OTHER_MEMBER = "10000000-0000-4000-8000-000000000042";
	const GET = "qorpera_get_routine_payer";
	const SET = "qorpera_set_routine_login";
	const SINCE = "2026-10-03T08:00:00.123456+00:00";
	/** The cloud's answer of who pays for the routine: the member's own login, which pays. */
	const answer = (update: Record<string, unknown> = {}) => ({
		schema: "qorpera.routine-payer/v1",
		routineId: ROUTINE_ID,
		routineVersion: 2,
		status: "active",
		pauseReason: null,
		connectionId: account.connectionId,
		payer: "member",
		payerUserId: MEMBER,
		savedByUserId: MEMBER,
		canPay: true,
		since: SINCE,
		changedByUserId: null,
		changeReason: null,
		...update,
	});
	const paid = (update: Record<string, unknown> = {}) => parseRoutinePayer(answer(update), ROUTINE_ID);
	/** A routine whose login cannot pay waits for one. */
	const waits = { status: "paused", pauseReason: "needs_model_account", canPay: false };
	const waiting = (): WebRoutine => ({ ...routine({ status: "paused" }), pauseReason: "needs_model_account" });
	const plan = (allowAutonomous: boolean) =>
		({
			...account,
			connectionId: "10000000-0000-4000-8000-000000000011",
			connectionVersion: 3,
			provider: "openai",
			loginKind: "chatgpt_plan",
			allowAutonomous,
		}) as unknown as WebMemberConnection;
	const refused = (code: string, message: string) => new CloudRpcError(SET, { message, code }, 403);
	/** What "Choose a login" says, under its choices. */
	const note = (root: Element) => root.querySelector(".routine-login [role=status]")?.textContent;
	/** Opens the first row's "Choose a login". */
	async function choose(view: AgentRoutines) {
		await vi.waitFor(() => expect(view.el.textContent).toContain("Choose a login"));
		click(view.el, "Choose a login");
		await vi.waitFor(() =>
			expect(view.el.querySelector(".routine-login select, .routine-login [role=status]")).not.toBeNull(),
		);
	}

	it("reads who pays strictly, and nothing else", () => {
		expect(paid()).toEqual({
			routineId: ROUTINE_ID,
			routineVersion: 2,
			status: "active",
			pauseReason: null,
			connectionId: account.connectionId,
			payer: "member",
			payerUserId: MEMBER,
			savedByUserId: MEMBER,
			canPay: true,
			waitsFor: null,
			since: SINCE,
			changedByUserId: null,
			changeReason: null,
		});
		// A login that can't pay says why; a cloud that does not say reads as no reason.
		expect(paid({ canPay: false, waitsFor: "usage_limit" })).toMatchObject({
			canPay: false,
			waitsFor: "usage_limit",
		});
		expect(paid({ ...waits, waitsFor: "login" })).toMatchObject({ canPay: false, waitsFor: "login" });
		expect(paid(waits)).toMatchObject({ canPay: false, waitsFor: null });
		// A company account names no member; a routine with no login behind it has no payer.
		expect(
			paid({ payer: "company", payerUserId: null, changedByUserId: OTHER_MEMBER, changeReason: "pick" }),
		).toMatchObject({ payer: "company", payerUserId: null, changedByUserId: OTHER_MEMBER, changeReason: "pick" });
		expect(paid({ connectionId: null, payer: null, payerUserId: null, ...waits })).toMatchObject({
			payer: null,
			canPay: false,
			pauseReason: "needs_model_account",
		});
		for (const bad of [
			null,
			[],
			"qorpera.routine-payer/v1",
			answer({ schema: "qorpera.routine-payer/v2" }),
			answer({ routineId: OTHER_FILE }),
			answer({ routineVersion: 0 }),
			answer({ routineVersion: "2" }),
			answer({ status: "waiting" }),
			answer({ pauseReason: "Needs a login!" }),
			answer({ connectionId: "c1" }),
			answer({ payerUserId: null }),
			answer({ payer: "company" }),
			answer({ payer: "agent" }),
			answer({ connectionId: null }),
			answer({ savedByUserId: null }),
			answer({ canPay: "no" }),
			answer({ waitsFor: "usage_limit" }),
			answer({ canPay: false, waitsFor: null }),
			answer({ canPay: false, waitsFor: "quota" }),
			answer({ since: "yesterday" }),
			answer({ since: null }),
			answer({ changedByUserId: MEMBER }),
			answer({ changedByUserId: MEMBER, changeReason: "swap" }),
			answer({ changedByUserId: "someone", changeReason: "save" }),
		])
			expect(() => parseRoutinePayer(bad, ROUTINE_ID), JSON.stringify(bad)).toThrow("Invalid cloud response");
	});

	it("asks a cloud without the payer calls once, and never again while the page lives", async () => {
		const missing = vi.fn(async (name: string) => {
			throw new CloudRpcError(name, { message: "Could not find the function", code: "PGRST202" }, 404);
		});
		const cloud = { rpc: missing } as unknown as Cloud;
		const make = () =>
			createWebRoutines(
				cloud,
				profileA,
				new AbortController().signal,
				() => {},
				() => folderFake().folder,
			);
		const routines = make();
		expect(await routines.payer(ROUTINE_ID)).toBeNull();
		expect(await routines.payer(OTHER_FILE)).toBeNull();
		// Another client on the same cloud (another conversation's) asks no more; nor does a pick, which binds nothing.
		expect(await make().payer(ROUTINE_ID)).toBeNull();
		expect(await routines.setLogin(ROUTINE_ID, account)).toBeNull();
		expect(missing.mock.calls.map(([name]) => name)).toEqual([GET]);
		// A cloud with the read answers it.
		const f = writer(seeded(), undefined, (name) => (name === GET ? answer() : undefined));
		expect(await f.routines.payer(ROUTINE_ID)).toEqual(paid());
		expect(f.calls).toEqual([[GET, { p_routine_id: ROUTINE_ID }]]);

		// The page reads the first routine alone: on such a cloud the rest are not asked, and no card says who pays.
		const page = mount([routine(), routine({ routineId: OTHER_FILE, title: "Other" })]);
		await vi.waitFor(() => expect(page.routines.payer).toHaveBeenCalledTimes(1));
		await settle();
		expect(page.routines.payer).toHaveBeenCalledTimes(1);
		expect(rowsOf(page.view.el).map(problem)).toEqual([null, null]);
		expect(page.view.el.querySelector(".surface-status")).toBeNull();
	});

	it("reads who pays for each routine, and says nothing more of a login that pays", async () => {
		const items = ["51", "52", "53", "54"].map((n, index) =>
			routine({ routineId: `10000000-0000-4000-8000-0000000000${n}`, title: `Routine ${index + 1}` }),
		);
		const answers = new Map<string, WebRoutinePayer>(
			[
				{},
				{ payerUserId: OTHER_MEMBER },
				{ payer: "company", payerUserId: null },
				// A member the team list does not name.
				{ payerUserId: "10000000-0000-4000-8000-000000000043" },
			].map((update, index): [string, WebRoutinePayer] => [
				items[index]!.routineId,
				{ ...paid(update), routineId: items[index]!.routineId },
			]),
		);
		const routines = mocked(items);
		routines.payer.mockImplementation(async (routineId) => answers.get(routineId) ?? null);
		const view = new AgentRoutines(
			() => staff,
			{
				routines,
				accounts: async () => ({ connections: [account] }),
				canManage: () => true,
				memberId: MEMBER,
				memberName: (userId) => (userId === OTHER_MEMBER ? "Anna" : undefined),
			},
			new AbortController().signal,
		);
		document.body.append(view.el);
		// One read per routine for the list read; a login that pays adds nothing to its row and offers no choice.
		await vi.waitFor(() => expect(routines.payer).toHaveBeenCalledTimes(4));
		await settle();
		expect(rowsOf(view.el).map(problem)).toEqual([null, null, null, null]);
		expect(view.el.textContent).not.toContain("Choose a login");

		// A read that fails says nothing for its routine, and no error; the others still say why they wait.
		const failing = mount(items.slice(0, 2));
		failing.routines.payer.mockImplementation(async (routineId) => {
			if (routineId === items[0]!.routineId) throw new Error("offline");
			return { ...paid(waits), routineId };
		});
		await vi.waitFor(() => expect(problem(rowsOf(failing.view.el)[1]!)).not.toBeNull());
		expect(problem(rowsOf(failing.view.el)[0]!)).toBeNull();
		expect(failing.view.el.querySelector(".surface-status")).toBeNull();
	});

	it("says on its row why a kept login can't pay now, and offers a choice there", async () => {
		for (const [update, words] of [
			[{ waitsFor: "usage_limit" }, "Runs go on by themselves when this login's usage limit resets."],
			[{ waitsFor: "sign_in" }, "Sign in to this login again in Settings → AI subscriptions to let it run."],
			[{ waitsFor: "sign_in", payerUserId: OTHER_MEMBER }, "Runs wait until Anna signs in to this login again."],
			[
				// A member the team list does not name.
				{ waitsFor: "sign_in", payerUserId: "10000000-0000-4000-8000-000000000043" },
				"Runs wait until this login is signed in again.",
			],
			// No login pays: the routine waits for a choice.
			[waits, "Paused: no model account pays for it"],
		] as const) {
			const routines = mocked([routine()]);
			routines.payer.mockResolvedValue(paid({ ...update, canPay: false }));
			const stop = new AbortController();
			const view = new AgentRoutines(
				() => staff,
				{
					routines,
					accounts: async () => ({ connections: [account] }),
					canManage: () => true,
					memberId: MEMBER,
					memberName: (userId) => (userId === OTHER_MEMBER ? "Anna" : undefined),
				},
				stop.signal,
			);
			document.body.append(view.el);
			await vi.waitFor(() => expect(problem(rowsOf(view.el)[0]!)).toBe(words));
			expect(controls(rowsOf(view.el)[0]!)).toEqual(["Open", "Choose a login", "switch:true"]);
			stop.abort();
			document.body.replaceChildren();
		}
	});

	it("chooses a login for a routine whose login can't pay: consent and binding, then the pick, then the list again", async () => {
		const picked = { changedByUserId: MEMBER, changeReason: "pick", since: "2026-10-04T09:00:00.000Z" };
		const f = mountFolder([waiting()], {
			memberId: MEMBER,
			more: (name) => {
				if (name !== SET) throw new Error(`Unexpected call ${name}`);
				return answer(picked);
			},
		});
		// It waits on another login of the member's, which cannot pay.
		f.routines.payer.mockResolvedValue(paid({ ...waits, connectionId: "10000000-0000-4000-8000-0000000000c3" }));
		await choose(f.view);
		expect(problem(rowsOf(f.view.el)[0]!)).toBe("Paused: no model account pays for it");
		expect(document.activeElement).toBe(field(f.view.el, "Login"));
		const picker = field<HTMLSelectElement>(f.view.el, "Login");
		expect([...picker.options].map((option) => [option.value, option.textContent])).toEqual([
			[account.connectionId, "ChatGPT · owner@example.invalid"],
		]);
		expect(f.view.el.querySelector(".routine-login small")?.textContent).toBe(
			`Choosing a login lets ${staff.displayName} use it for this routine while you are away. Pause the routine to stop it.`,
		);
		// Nothing is asked of the cloud until the member uses the login.
		expect(f.log).toEqual([]);
		f.routines.payer.mockResolvedValue(paid(picked));
		click(f.view.el, "Use this login");
		await vi.waitFor(() => expect(f.log).toEqual([CONSENT, SPONSOR, SET]), { timeout: 3000 });
		expect(f.calls.at(-1)).toEqual([SET, { p_routine_id: ROUTINE_ID, p_connection_id: account.connectionId }]);
		expect(f.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, account);
		// Who pays and the list are read again: the login pays, and the row says nothing of it.
		await vi.waitFor(() => expect(f.routines.list).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(problem(rowsOf(f.view.el)[0]!)).toBeNull());
		expect(f.view.el.querySelector(".routine-login")).toBeNull();
		expect(f.view.el.querySelector(".surface-status")).toBeNull();
		f.stop.abort();
	});

	it("keeps the choice open and says why a login was refused; one the member may not change says so on the list", async () => {
		let refusal: Error = new Error("offline");
		const f = mountFolder([waiting()], {
			more: (name) => {
				if (name !== SET) throw new Error(`Unexpected call ${name}`);
				throw refusal;
			},
		});
		f.routines.payer.mockResolvedValue(paid(waits));
		await choose(f.view);
		for (const [error, said] of [
			[
				refused("22023", "This login cannot pay for this routine"),
				"This login can't pay for work while you're away right now. Choose another one.",
			],
			[
				refused("42501", "A ChatGPT plan cannot pay for a listener"),
				"A ChatGPT plan can't pay for routines that start on a file change or a webhook.",
			],
			[refused("42501", "This login cannot pay for this routine"), "You can only choose one of your own logins."],
			[new Error("offline"), "The login could not be chosen. Try again."],
		] as const) {
			refusal = error;
			click(f.view.el, "Use this login");
			await vi.waitFor(() => expect(note(f.view.el)).toBe(said), { timeout: 3000 });
			// Still open, on the same login.
			expect(field<HTMLSelectElement>(f.view.el, "Login").value).toBe(account.connectionId);
		}
		refusal = refused("42501", "Routine is unavailable");
		click(f.view.el, "Use this login");
		await vi.waitFor(
			() =>
				expect(f.view.el.querySelector(":scope > .surface-status")?.textContent).toBe(
					"You can't change who pays for this routine.",
				),
			{ timeout: 3000 },
		);
		expect(f.view.el.querySelector(".routine-login select")).toBeNull();
		// Each try gave the login its consent and binding first, and the list was read again after each.
		expect(f.log.filter((name) => name === SET)).toHaveLength(5);
		expect(f.log.filter((name) => name === CONSENT)).toHaveLength(5);
		await vi.waitFor(() => expect(f.routines.list).toHaveBeenCalledTimes(6));
		f.stop.abort();
	});

	it("consents a Codex login and binds a plan that is on before the pick, and names each refusal", async () => {
		let reply: unknown = answer({ changedByUserId: MEMBER, changeReason: "pick" });
		const f = writer(seeded(), undefined, (name) => {
			if (name !== SET) throw new Error(`Unexpected call ${name}`);
			if (reply instanceof Error) throw reply;
			return reply;
		});
		expect(await f.routines.setLogin(ROUTINE_ID, account)).toEqual(
			paid({ changedByUserId: MEMBER, changeReason: "pick" }),
		);
		expect(f.calls).toEqual([
			[
				CONSENT,
				{ p_profile_id: profileA.profileId, p_connection_id: account.connectionId, p_allow_autonomous: true },
			],
			[
				SPONSOR,
				expect.objectContaining({
					p_provider_connection_id: account.connectionId,
					p_provider_connection_version: 2,
					p_allow_autonomous: true,
				}),
			],
			[SET, { p_routine_id: ROUTINE_ID, p_connection_id: account.connectionId }],
		]);
		// A ChatGPT plan its member turned on is bound without asking for consent again; one not turned on is never
		// turned on here, and nothing is asked.
		f.calls.length = 0;
		await f.routines.setLogin(ROUTINE_ID, plan(true));
		expect(f.calls.map(([name]) => name)).toEqual([SPONSOR, SET]);
		f.calls.length = 0;
		await expect(f.routines.setLogin(ROUTINE_ID, plan(false))).rejects.toThrow("Turn on “Work while you're away”");
		expect(f.calls).toEqual([]);
		for (const [code, message, reason] of [
			["42501", "Routine is unavailable", "unavailable"],
			["42501", "This login cannot pay for this routine", "not_yours"],
			["22023", "This login cannot pay for this routine", "cannot_pay"],
			["22023", "This login has reached its usage limit", "usage_limit"],
			["22023", "This login needs a new sign-in", "sign_in"],
			["42501", "A ChatGPT plan cannot pay for a listener", "plan_listener"],
			["55000", "Company execution is paused", "stopped"],
		] as const) {
			reply = refused(code, message);
			const error = await f.routines.setLogin(ROUTINE_ID, account).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(WebRoutineLoginRefusedError);
			expect(error).toMatchObject({ reason });
		}
		// Anything else is no refusal of the login, and comes through as it was; an answer for another routine is not read.
		const other = refused("22023", "Something else");
		reply = other;
		await expect(f.routines.setLogin(ROUTINE_ID, account)).rejects.toBe(other);
		reply = answer({ routineId: OTHER_FILE });
		await expect(f.routines.setLogin(ROUTINE_ID, account)).rejects.toThrow("Invalid cloud response");
	});

	it("turns the switch of a routine whose login can't pay into Choose a login; without that read it resumes", async () => {
		const f = mount([waiting()]);
		f.routines.payer.mockResolvedValue(paid(waits));
		await vi.waitFor(() => expect(problem(rowsOf(f.view.el)[0]!)).not.toBeNull());
		const lever = f.view.el.querySelector<HTMLButtonElement>('[role="switch"]')!;
		lever.click();
		// No resume: the member's logins open under the row, and the switch stays off.
		await vi.waitFor(() =>
			expect(f.view.el.querySelector('.routine-login select[aria-label="Login"]')).not.toBeNull(),
		);
		expect(f.view.el.querySelector(COMPOSER)).toBeNull();
		expect(document.activeElement).toBe(field(f.view.el, "Login"));
		expect(controls(rowsOf(f.view.el)[0]!)).toContain("switch:false");
		expect(f.routines.setEnabled).not.toHaveBeenCalled();
		// Pressed again, it stays on the open choice.
		f.view.el.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
		await settle();
		expect(f.view.el.querySelector(".routine-login select")).not.toBeNull();
		expect(f.routines.setEnabled).not.toHaveBeenCalled();
		f.stop.abort();
		document.body.replaceChildren();
		// A login that pays, one only at its usage limit or needing a new sign-in (the routine runs on it once it can
		// pay), a cloud without the read, and a read that failed: the switch resumes as before.
		for (const read of [
			async () => paid({ ...waits, canPay: true }),
			async () => paid({ ...waits, waitsFor: "usage_limit" }),
			async () => paid({ ...waits, waitsFor: "sign_in" }),
			async () => null,
			async (): Promise<WebRoutinePayer | null> => {
				throw new Error("offline");
			},
		]) {
			const g = mount([waiting()]);
			g.routines.payer.mockImplementation(read);
			await vi.waitFor(() => expect(g.routines.payer).toHaveBeenCalled());
			await settle();
			g.view.el.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
			await vi.waitFor(() =>
				expect(g.routines.setEnabled).toHaveBeenCalledWith(expect.anything(), account, true, expect.any(String)),
			);
			expect(g.view.el.querySelector(".routine-login select")).toBeNull();
			g.stop.abort();
			document.body.replaceChildren();
		}
	});

	describe("a routine whose runs ChatGPT refused", () => {
		const refusal = { status: "paused", pauseReason: "provider_refused" };
		const stopped = (update: Partial<CloudRoutine> = {}): WebRoutine => ({
			...routine({ ...update, status: "paused" }),
			pauseReason: "provider_refused",
		});
		const second = {
			...account,
			connectionId: "10000000-0000-4000-8000-0000000000d2",
			providerAccountReference: "second@example.invalid",
		} as unknown as NativeMemberConnection;
		const own = (available: boolean): MemberRoutineClaude => ({
			available,
			first: false,
			state: available ? "ok" : "ended",
			email: "me@example.test",
			resetsAt: null,
		});
		const hook = {
			id: "h",
			kind: "listener",
			source: "event",
			hookId: OTHER_FILE,
			timeZone: "Europe/Copenhagen",
		} as unknown as CloudRoutineTrigger;
		type Options = {
			item?: WebRoutine;
			connections?: NativeMemberConnection[];
			claude?: MemberRoutineClaude | null;
			manage?: boolean;
			write?: boolean;
			payer?: Record<string, unknown>;
		};
		async function page(options: Options = {}) {
			const items = [options.item ?? stopped()];
			const f = mount(items, options.manage, options.connections, options.write);
			f.routines.payer.mockResolvedValue(paid({ ...refusal, ...options.payer }));
			f.routines.claude.mockResolvedValue(options.claude ?? null);
			await vi.waitFor(() => expect(f.routines.payer).toHaveBeenCalled());
			await settle();
			return { ...f, items };
		}
		const row = (view: AgentRoutines) => rowsOf(view.el)[0]!;
		const press = (view: AgentRoutines) => row(view).querySelector<HTMLButtonElement>('[role="switch"]')!.click();
		const offered = (view: AgentRoutines) =>
			[...view.el.querySelectorAll<HTMLOptionElement>(".routine-login select option")].map((item) => item.value);

		it("offers Choose a login on the row, also when its login reads as able to pay, until it runs again", async () => {
			const f = await page({ manage: false, write: true });
			expect(line(row(f.view))).toContain("Paused: ChatGPT refused its last runs");
			expect(controls(row(f.view))).toEqual(["Open", "Choose a login", "switch:false"]);
			await choose(f.view);
			expect(offered(f.view)).toEqual([account.connectionId]);
			f.view.refresh();
			await settle();
			expect(offered(f.view)).toEqual([account.connectionId]);
			f.items[0] = routine();
			f.routines.payer.mockResolvedValue(paid());
			f.view.refresh();
			await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login")).toBeNull());
			expect(controls(row(f.view))).toEqual(["Open", "switch:true"]);
			f.stop.abort();
		});

		it("offers no choice to a viewer, for another pause or once the routine has ended", async () => {
			for (const options of [
				{ manage: false, write: false },
				{ item: { ...stopped(), pauseReason: "member" } },
				{ item: { ...stopped(), status: "expired" } as WebRoutine },
			]) {
				const f = await page(options);
				expect(controls(row(f.view))).not.toContain("Choose a login");
				f.stop.abort();
				document.body.replaceChildren();
			}
		});

		it("opens the choice from the switch when another login can pay, the refused one last", async () => {
			const cases: readonly (readonly [Options, string[]])[] = [
				[{ connections: [account, second] }, [second.connectionId, account.connectionId]],
				[{ claude: own(true) }, ["claude", account.connectionId]],
				[{ connections: [], claude: own(true) }, ["claude"]],
				[
					{ connections: [account, second], claude: own(true), payer: { canPay: false, waitsFor: "sign_in" } },
					[second.connectionId, "claude", account.connectionId],
				],
			];
			for (const [options, logins] of cases) {
				const f = await page(options);
				press(f.view);
				await vi.waitFor(() => expect(offered(f.view)).toEqual(logins));
				expect(field(f.view.el, "Login").value).toBe(logins[0]);
				expect(document.activeElement).toBe(field(f.view.el, "Login"));
				expect(controls(row(f.view))).toContain("switch:false");
				const reads = f.routines.claude.mock.calls.length;
				press(f.view);
				await settle();
				expect(offered(f.view)).toEqual(logins);
				expect(f.routines.claude).toHaveBeenCalledTimes(reads);
				expect(f.routines.setEnabled).not.toHaveBeenCalled();
				click(f.view.el, "Use this login");
				await vi.waitFor(() =>
					expect(f.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, logins[0] === "claude" ? "claude" : second),
				);
				f.stop.abort();
				document.body.replaceChildren();
			}
		});

		it("resumes on the same login when no other can pay, also with the choice open", async () => {
			const cases: readonly Options[] = [
				{},
				{ claude: own(false) },
				{ connections: [account, plan(false) as unknown as NativeMemberConnection] },
				{ item: stopped({ triggers: [hook] }), claude: own(true) },
			];
			for (const options of cases)
				for (const open of [false, true]) {
					const f = await page(options);
					if (open) await choose(f.view);
					f.routines.setEnabled.mockImplementation(async () => {
						f.items[0] = routine();
						f.routines.payer.mockResolvedValue(paid());
					});
					press(f.view);
					await vi.waitFor(() =>
						expect(f.routines.setEnabled).toHaveBeenCalledWith(
							expect.anything(),
							account,
							true,
							expect.any(String),
						),
					);
					await vi.waitFor(() => expect(controls(row(f.view))).toEqual(["Open", "switch:true"]));
					expect(f.view.el.querySelector(".routine-login")).toBeNull();
					f.stop.abort();
					document.body.replaceChildren();
				}
		});
	});

	it("says what to do when no login can pay, and offers the choice only to an owner or admin while it waits", async () => {
		const claude = {
			...account,
			connectionId: "10000000-0000-4000-8000-0000000000c1",
			provider: "anthropic",
			nativeHarness: "claude-code",
		} as unknown as NativeMemberConnection;
		const listener = (): WebRoutine => ({
			...routine({
				status: "paused",
				triggers: [
					parseCloudRoutineTrigger({
						id: "agent",
						kind: "listener",
						source: "company-file",
						path: "finance/invoices",
						match: "subtree",
						timeZone: "Europe/Copenhagen",
					}),
				],
			}),
			pauseReason: "needs_model_account",
		});
		for (const [item, connections, said] of [
			[
				waiting(),
				[claude],
				"Connect a model account in Settings first; a routine runs on the account of the member who last saved it.",
			],
			[waiting(), [plan(false)], "Turn on “Work while you're away” for this ChatGPT plan in Settings first."],
			[listener(), [plan(true)], "A ChatGPT plan can't pay for routines that start on a file change or a webhook."],
		] as const) {
			const f = mount([item], true, [...connections] as unknown as NativeMemberConnection[]);
			f.routines.payer.mockResolvedValue(paid(waits));
			await choose(f.view);
			expect(note(f.view.el)).toBe(said);
			expect(f.view.el.querySelector(".routine-login select")).toBeNull();
			// Cancel puts the button back, and focus on it.
			click(f.view.el, "Cancel");
			expect(f.view.el.querySelector(".routine-login")).toBeNull();
			expect(document.activeElement?.textContent).toBe("Choose a login");
			expect(f.routines.setLogin).not.toHaveBeenCalled();
			f.stop.abort();
			document.body.replaceChildren();
		}
		// A Claude login is never offered; a plan that is on is, for a routine on a schedule, first as the one that works
		// while its member is away.
		const both = mount([waiting()], true, [claude, account, plan(true)] as unknown as NativeMemberConnection[]);
		both.routines.payer.mockResolvedValue(paid(waits));
		await choose(both.view);
		const picker = field<HTMLSelectElement>(both.view.el, "Login");
		expect([...picker.options].map((option) => option.value)).toEqual([
			"10000000-0000-4000-8000-000000000011",
			account.connectionId,
		]);
		expect(picker.value).toBe("10000000-0000-4000-8000-000000000011");
		both.stop.abort();
		document.body.replaceChildren();
		// A member who may not write (a viewer), and a routine whose login pays, get no choice.
		for (const [write, update] of [
			[false, waits],
			[true, {}],
		] as const) {
			const f = mount([waiting()], write);
			f.routines.payer.mockResolvedValue(paid(update));
			await vi.waitFor(() => expect(f.routines.payer).toHaveBeenCalled());
			await settle();
			// The viewer still reads why it waits.
			expect(problem(rowsOf(f.view.el)[0]!)).toBe(write ? null : "Paused: no model account pays for it");
			expect(f.view.el.textContent).not.toContain("Choose a login");
			f.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("lets a contributor choose one of their own logins, and says so plainly when the routine is not theirs to change", async () => {
		// A contributor: no switch or Edit, but a login of their own for a routine that waits.
		const f = mount([waiting()], false, [account], true);
		f.routines.payer.mockResolvedValue(paid(waits));
		await choose(f.view);
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:false"]);
		expect(rowsOf(f.view.el)[0]!.querySelector('[role="switch"]')!.classList.contains("is-locked")).toBe(true);
		expect([...field<HTMLSelectElement>(f.view.el, "Login").options].map((option) => option.value)).toEqual([
			account.connectionId,
		]);
		f.routines.setLogin.mockResolvedValueOnce(paid({ changedByUserId: MEMBER, changeReason: "pick" }));
		f.routines.payer.mockResolvedValue(paid({ changedByUserId: MEMBER, changeReason: "pick" }));
		click(f.view.el, "Use this login");
		await vi.waitFor(() => expect(f.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, account));
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login")).toBeNull());
		f.stop.abort();
		document.body.replaceChildren();
		// Without write access to the routine's file, the cloud refuses: the list says so in plain words.
		const g = mount([waiting()], false, [account], true);
		g.routines.payer.mockResolvedValue(paid(waits));
		g.routines.setLogin.mockRejectedValue(new WebRoutineLoginRefusedError("unavailable"));
		await choose(g.view);
		click(g.view.el, "Use this login");
		await vi.waitFor(() =>
			expect(g.view.el.querySelector(":scope > .surface-status")?.textContent).toBe(
				"You can't change who pays for this routine.",
			),
		);
		expect(g.view.el.querySelector(".routine-login select")).toBeNull();
		g.stop.abort();
	});

	it("holds the read view while Edit opens, keeps an open choice for the list, and the draft survives later answers", async () => {
		for (const press of ["Routines", "Edit"] as const) {
			const f = mount([waiting()]);
			f.routines.payer.mockResolvedValue(paid(waits));
			await choose(f.view);
			// A list read already on its way, and the routine's file read for Edit, both answer later.
			const list = deferred<CloudRoutine[]>();
			const file = deferred<WebRoutineFile>();
			f.routines.list.mockReturnValueOnce(list.promise);
			f.routines.open.mockReturnValueOnce(file.promise);
			f.view.refresh();
			editButton(f.view.el).click();
			click(f.view.el, "Edit");
			// While the composer opens, the read view stays and its buttons do nothing.
			click(f.view.el, press);
			await settle();
			expect(f.routines.open).toHaveBeenCalledTimes(1);
			expect(f.view.el.querySelector(".routine-editor.is-reading")).not.toBeNull();
			expect(f.routines.setLogin).not.toHaveBeenCalled();
			// The file answers and the composer opens; a draft entered then stays through the list read and who pays.
			file.resolve(openedOf(waiting()));
			await vi.waitFor(() => expect(f.view.el.querySelector(COMPOSER)).not.toBeNull());
			field(f.view.el, "Routine name").value = "My draft";
			list.resolve([waiting()]);
			await vi.waitFor(() => expect(f.routines.payer).toHaveBeenCalledTimes(2));
			await settle();
			expect(f.view.el.querySelector(COMPOSER)).not.toBeNull();
			expect(field(f.view.el, "Routine name").value).toBe("My draft");
			// Leaving the composer gives the list back, the choice as it was and free again.
			click(f.view.el, "Cancel");
			expect(f.view.el.querySelector(".routine-editor")).toBeNull();
			expect(field<HTMLSelectElement>(f.view.el, "Login").disabled).toBe(false);
			expect(document.activeElement).toBe(editButton(f.view.el));
			f.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("keeps an editor that opens again after a change in charge: the old form's Cancel and Save wait", async () => {
		const f = mount([routine()]);
		await openEditor(f.view);
		const file = deferred<WebRoutineFile>();
		f.routines.save.mockRejectedValueOnce(new WebRoutineChangedError("changed"));
		f.routines.open.mockReturnValueOnce(file.promise);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(f.routines.open).toHaveBeenCalledTimes(2));
		// While the routine's file is read again, the form on screen is no longer the editor's: its buttons do nothing.
		click(f.view.el, "Cancel");
		click(f.view.el, "Save");
		await settle();
		expect(f.routines.save).toHaveBeenCalledTimes(1);
		expect(f.view.el.querySelector(COMPOSER)).not.toBeNull();
		file.resolve(openedOf(routine()));
		await vi.waitFor(() => expect(status(f.view.el)).toBe("This routine changed while you were editing it."));
		field(f.view.el, "Routine name").value = "My draft";
		f.view.refresh();
		await settle();
		expect(field(f.view.el, "Routine name").value).toBe("My draft");
		f.stop.abort();
	});

	it("lets no answer speak on a screen the member left, and keeps an open choice through a failed re-read", async () => {
		// A switch change fails; its list read answers only after the member opened the editor and left it again: the
		// failure is not said on a list the member came back to.
		const f = mount([routine()]);
		await listed(f.view);
		const list = deferred<CloudRoutine[]>();
		f.routines.setEnabled.mockRejectedValueOnce(new Error("offline"));
		f.routines.list.mockReturnValueOnce(list.promise);
		click(f.view.el, "Morning brief");
		await vi.waitFor(() => expect(f.routines.list).toHaveBeenCalledTimes(2));
		await openEditor(f.view);
		click(f.view.el, "Cancel");
		list.resolve([routine()]);
		await settle();
		expect(f.view.el.querySelector(COMPOSER)).toBeNull();
		expect(f.view.el.querySelector(":scope > .surface-status")).toBeNull();
		expect(controls(rowsOf(f.view.el)[0]!)).toEqual(["Open", "switch:true"]);
		f.stop.abort();
		document.body.replaceChildren();

		// Who pays is read again and that read fails: the open choice stays, with what the last read said.
		const g = mount([waiting()]);
		g.routines.payer.mockResolvedValue(paid(waits));
		await choose(g.view);
		g.routines.payer.mockRejectedValue(new Error("offline"));
		g.view.refresh();
		await vi.waitFor(() => expect(g.routines.payer).toHaveBeenCalledTimes(2));
		await settle();
		expect(g.view.el.querySelector(".routine-login select")).not.toBeNull();
		expect(problem(rowsOf(g.view.el)[0]!)).toBe("Paused: no model account pays for it");
		g.stop.abort();
		document.body.replaceChildren();

		// The editor's own read of the logins fails while it opens: the list says why, and its controls are free.
		const routines = mocked([routine()]);
		const view = new AgentRoutines(
			() => staff,
			{
				routines,
				accounts: vi.fn(async (): Promise<NativeExecutionConnections> => {
					throw new Error("offline");
				}),
				canManage: () => true,
			},
			new AbortController().signal,
		);
		document.body.append(view.el);
		await listed(view);
		editButton(view.el).click();
		click(view.el, "Edit");
		await vi.waitFor(() =>
			expect(view.el.querySelector(":scope > .surface-status")?.textContent).toBe(
				"Your model accounts could not be read. Try again.",
			),
		);
		expect(view.el.querySelector(COMPOSER)).toBeNull();
		expect(editButton(view.el).disabled).toBe(false);
		expect(view.el.querySelector('[role="switch"]')!.getAttribute("aria-disabled")).toBeNull();
	});

	it("holds Edit, New routine and the switch while Choose a login reads the logins, so a failed read closes no draft", async () => {
		for (const start of ["choose", "switch"] as const) {
			const pending = deferred<NativeExecutionConnections>();
			const accounts = vi
				.fn<(signal: AbortSignal) => Promise<NativeExecutionConnections>>()
				.mockReturnValueOnce(pending.promise)
				.mockResolvedValue({ connections: [account] });
			const routines = mocked([waiting()]);
			routines.payer.mockResolvedValue(paid(waits));
			const stop = new AbortController();
			const view = new AgentRoutines(() => staff, { routines, accounts, canManage: () => true }, stop.signal);
			document.body.append(view.el);
			await vi.waitFor(() => expect(view.el.textContent).toContain("Choose a login"));
			if (start === "choose") click(view.el, "Choose a login");
			else view.el.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
			expect(accounts).toHaveBeenCalledTimes(1);
			// While the logins are read, nothing can open an editor over the list, change a switch or choose again.
			const button = (label: string) => buttonOf(view.el, label);
			const held = () =>
				[editButton(view.el), button("New routine"), button("Choose a login")].map((item) => item.disabled);
			expect(held()).toEqual([true, true, true]);
			expect(view.el.querySelector('[role="switch"]')!.getAttribute("aria-disabled")).toBe("true");
			rowsOf(view.el)[0]!.click();
			button("New routine").click();
			view.el.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
			await settle();
			expect(view.el.querySelector(COMPOSER)).toBeNull();
			expect(routines.open).not.toHaveBeenCalled();
			expect(routines.setEnabled).not.toHaveBeenCalled();
			expect(accounts).toHaveBeenCalledTimes(1);
			// The read fails: the list says why, and its controls are free again.
			pending.reject(new Error("offline"));
			await vi.waitFor(() =>
				expect(view.el.querySelector(":scope > .surface-status")?.textContent).toBe(
					"Your model accounts could not be read. Try again.",
				),
			);
			expect(held()).toEqual([false, false, false]);
			expect(view.el.querySelector('[role="switch"]')!.getAttribute("aria-disabled")).toBeNull();
			// A draft entered now stays: the list is not read again over the open editor.
			await openEditor(view, "New routine");
			field(view.el, "Routine name").value = "Weekly close";
			view.refresh();
			await settle();
			expect(field(view.el, "Routine name").value).toBe("Weekly close");
			stop.abort();
			document.body.replaceChildren();
		}
	});
});

describe("WebRoutines.rename and WebRoutines.delete", () => {
	const EVENT_HOOK = "10000000-0000-4000-8000-000000000099";
	const VIEWER_ID = "10000000-0000-4000-8000-0000000000a1";
	const TEAMMATE_ID = "10000000-0000-4000-8000-0000000000a2";
	const PAYER_RPC = "qorpera_get_routine_payer";
	const payerRow = (overrides: Record<string, unknown> = {}) => ({
		schema: "qorpera.routine-payer/v1",
		routineId: ROUTINE_ID,
		routineVersion: 1,
		status: "active",
		pauseReason: null,
		connectionId: account.connectionId,
		payer: "member",
		payerUserId: VIEWER_ID,
		savedByUserId: VIEWER_ID,
		canPay: true,
		waitsFor: null,
		since: "2026-09-17T06:00:00.000Z",
		changedByUserId: null,
		changeReason: null,
		...overrides,
	});
	const withPayer = (fake: FolderFake, getPayer: () => unknown = () => payerRow(), rows: () => unknown[] = () => []) =>
		writer(fake, rows, (name) => {
			if (name === PAYER_RPC) return getPayer();
			throw new Error(`Unexpected call ${name}`);
		});

	it("sponsors the member's own login before committing an active rename, keeps other fields, retries version_changed, and skips no-op writes", async () => {
		const fake = seeded({ text: routineText({ status: "active" }) });
		const w = withPayer(fake);
		const accounts = vi.fn(async () => [account]);
		const originalCommit = fake.folder.commit.getMockImplementation()!;
		let conflicted = false;
		fake.folder.commit.mockImplementation(async (key, units, signal) => {
			if (!conflicted) {
				conflicted = true;
				w.log.push("commit");
				fake.put(PATH, routineText({ status: "active", instructions: "Updated by agent meanwhile." }));
				return {
					commitId: "10000000-0000-4000-8000-0000000000c1",
					seq: 0,
					replay: false,
					units: [
						{
							unit: 0,
							op: "write",
							path: PATH,
							to: null,
							version: null,
							outcome: "conflict",
							reason: "version_changed",
							problems: [],
						},
					],
				};
			}
			return originalCommit(key, units, signal);
		});

		await w.routines.rename(ROUTINE_ID, FILE_ID, "  Daily brief  ", { userId: VIEWER_ID, accounts });
		const after = parsed(fake.text(PATH));
		expect(after.title).toBe("Daily brief");
		expect(after.status).toBe("active");
		expect(after.instructions).toBe("Updated by agent meanwhile.");
		expect(w.log).toEqual([PAYER_RPC, CONSENT, SPONSOR, "commit", PAYER_RPC, "commit"]);
		expect(accounts).toHaveBeenCalledTimes(1);

		w.log.length = 0;
		await w.routines.rename(ROUTINE_ID, FILE_ID, "Daily brief", { userId: VIEWER_ID, accounts });
		expect(w.log).toEqual([PAYER_RPC]);
		expect(accounts).toHaveBeenCalledTimes(1);
	});

	it("renames a paused listener routine paid by the member and a company-paid active routine without swapping payer", async () => {
		const planAccount = {
			...account,
			provider: "openai-codex",
			loginKind: "chatgpt_plan",
			allowAutonomous: false,
		} as unknown as NativeMemberConnection;
		const pausedFake = seeded({
			text: routineText({
				status: "paused",
				trigger: { when: "event", hook: EVENT_HOOK, only: null },
				timezone: "Europe/Copenhagen",
			}),
		});
		const pausedWriter = withPayer(pausedFake, () =>
			payerRow({ status: "paused", pauseReason: "member", canPay: false, waitsFor: "login" }),
		);
		await pausedWriter.routines.rename(ROUTINE_ID, FILE_ID, "Answer Brooks mail", {
			userId: VIEWER_ID,
			accounts: async () => [planAccount],
		});
		const renamed = parsed(pausedFake.text(PATH));
		expect(renamed.title).toBe("Answer Brooks mail");
		expect(renamed.status).toBe("paused");
		expect(renamed.trigger).toEqual({ when: "event", hook: EVENT_HOOK, only: null });
		expect(pausedWriter.log).toEqual([PAYER_RPC, "commit"]);

		const companyFake = seeded({ text: routineText({ status: "active" }) });
		const companyAccounts = vi.fn(async () => [account]);
		const companyWriter = withPayer(companyFake, () =>
			payerRow({ payer: "company", payerUserId: null, canPay: true }),
		);
		await companyWriter.routines.rename(ROUTINE_ID, FILE_ID, "Company brief", {
			userId: VIEWER_ID,
			accounts: companyAccounts,
		});
		expect(parsed(companyFake.text(PATH)).title).toBe("Company brief");
		expect(companyAccounts).not.toHaveBeenCalled();
		expect(companyWriter.log).toEqual([PAYER_RPC, "commit"]);
	});

	it("refuses renaming another member's routine, an unpaid active routine, a needs_model_account routine, an unavailable payer RPC, or an ended routine", async () => {
		const teammateFake = seeded({ text: routineText({ status: "active" }) });
		const teammateWriter = withPayer(teammateFake, () =>
			payerRow({ payer: "member", payerUserId: TEAMMATE_ID, savedByUserId: TEAMMATE_ID }),
		);
		await expect(
			teammateWriter.routines.rename(ROUTINE_ID, FILE_ID, "Hijacked", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineNoPayerError);
		expect(teammateFake.folder.commit).not.toHaveBeenCalled();

		const noLoginFake = seeded({ text: routineText({ status: "active" }) });
		const noLoginWriter = withPayer(noLoginFake);
		await expect(
			noLoginWriter.routines.rename(ROUTINE_ID, FILE_ID, "Would pause", {
				userId: VIEWER_ID,
				accounts: async () => [],
			}),
		).rejects.toThrow(WebRoutineNoPayerError);
		expect(noLoginFake.folder.commit).not.toHaveBeenCalled();

		const companyUnpaidFake = seeded({ text: routineText({ status: "active" }) });
		const companyUnpaidWriter = withPayer(companyUnpaidFake, () =>
			payerRow({ payer: "company", payerUserId: null, canPay: false, waitsFor: "usage_limit" }),
		);
		await expect(
			companyUnpaidWriter.routines.rename(ROUTINE_ID, FILE_ID, "Would pause company", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineNoPayerError);
		expect(companyUnpaidFake.folder.commit).not.toHaveBeenCalled();

		const waitingFake = seeded({ text: routineText({ status: "active" }) });
		const waitingWriter = withPayer(waitingFake, () =>
			payerRow({ status: "paused", pauseReason: "needs_model_account", canPay: false, waitsFor: "login" }),
		);
		await expect(
			waitingWriter.routines.rename(ROUTINE_ID, FILE_ID, "Would resume", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineNoPayerError);
		expect(waitingFake.folder.commit).not.toHaveBeenCalled();

		const missingRpcFake = seeded({ text: routineText({ status: "active" }) });
		const missingRpcWriter = writer(
			missingRpcFake,
			() => [],
			(name) => {
				if (name === PAYER_RPC)
					throw new CloudRpcError(PAYER_RPC, { message: "Could not find the function", code: "PGRST202" }, 404);
				throw new Error(`Unexpected call ${name}`);
			},
		);
		await expect(
			missingRpcWriter.routines.rename(ROUTINE_ID, FILE_ID, "Old cloud", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineNoPayerError);
		expect(missingRpcFake.folder.commit).not.toHaveBeenCalled();

		const expiredFake = seeded({ text: routineText({ status: "active" }) });
		const expiredWriter = withPayer(expiredFake, () => payerRow({ status: "expired" }));
		await expect(
			expiredWriter.routines.rename(ROUTINE_ID, FILE_ID, "Would revive", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineEndedError);
		expect(expiredFake.folder.commit).not.toHaveBeenCalled();

		const retryExpiredFake = seeded({ text: routineText({ status: "active" }) });
		let reads = 0;
		const retryExpiredWriter = withPayer(retryExpiredFake, () =>
			payerRow({ status: reads++ === 0 ? "active" : "expired" }),
		);
		retryExpiredFake.folder.commit.mockResolvedValueOnce({
			commitId: "10000000-0000-4000-8000-0000000000c3",
			seq: 0,
			replay: false,
			units: [
				{
					unit: 0,
					op: "write",
					path: PATH,
					to: null,
					version: null,
					outcome: "conflict",
					reason: "version_changed",
					problems: [],
				},
			],
		});
		await expect(
			retryExpiredWriter.routines.rename(ROUTINE_ID, FILE_ID, "Expired mid-retry", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineEndedError);
		expect(retryExpiredFake.folder.commit).toHaveBeenCalledTimes(1);
	});

	it("accepts a routine file whose frontmatter id matches routineId and refuses a different or concluded routine", async () => {
		const byRoutineId = folderFake({ listsRoutines: true });
		byRoutineId.put(
			AGENT_PATH,
			writeAgentFile({
				id: staff.id,
				name: "Nora",
				role: "Designer",
				agentKind: "agent",
				status: "active",
				colour: null,
				figure: null,
				model: null,
				effort: null,
				instructions: "Design.",
			}),
		);
		byRoutineId.mkdir(ROUTINES);
		byRoutineId.put(PATH, routineText({ id: ROUTINE_ID, title: "Old title" }));
		const w1 = withPayer(byRoutineId);
		await w1.routines.rename(ROUTINE_ID, FILE_ID, "New title", {
			userId: VIEWER_ID,
			accounts: async () => [account],
		});
		expect(parsed(byRoutineId.text(PATH)).title).toBe("New title");

		const concludedFake = seeded({ text: routineText({ status: "concluded", conclusion: "Done." }) });
		const concludedWriter = withPayer(concludedFake, () => payerRow({ status: "concluded" }));
		await expect(
			concludedWriter.routines.rename(ROUTINE_ID, FILE_ID, "After", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineEndedError);

		const swappedFake = seeded({ text: routineText({ id: OTHER_FILE }) });
		const swapped = withPayer(swappedFake);
		swappedFake.folder.stateFolders.mockResolvedValueOnce({
			agents: [{ staffAgentId: staff.id, file: AGENT_PATH }],
			groups: [],
			routines: [{ routineId: ROUTINE_ID, staffAgentId: staff.id, file: PATH }],
		});
		await expect(
			swapped.routines.rename(ROUTINE_ID, FILE_ID, "Wrong", {
				userId: VIEWER_ID,
				accounts: async () => [account],
			}),
		).rejects.toThrow(WebRoutineChangedError);
	});

	it("deletes a routine file, retries version_changed, handles already-retired routines, and refuses unbacked active or swapped files", async () => {
		const fake = seeded({
			text: routineText({ status: "paused", trigger: { when: "event", hook: EVENT_HOOK, only: null } }),
		});
		const w = writer(fake);
		const originalCommit = fake.folder.commit.getMockImplementation()!;
		let conflicted = false;
		fake.folder.commit.mockImplementation(async (key, units, signal) => {
			if (!conflicted) {
				conflicted = true;
				fake.put(PATH, routineText({ status: "paused", trigger: { when: "event", hook: EVENT_HOOK, only: null } }));
				return {
					commitId: "10000000-0000-4000-8000-0000000000c2",
					seq: 0,
					replay: false,
					units: [
						{
							unit: 0,
							op: "delete",
							path: PATH,
							to: null,
							version: null,
							outcome: "conflict",
							reason: "version_changed",
							problems: [],
						},
					],
				};
			}
			return originalCommit(key, units, signal);
		});

		await w.routines.delete(ROUTINE_ID, FILE_ID);
		expect(fake.has(PATH)).toBe(false);
		expect(fake.folder.commit).toHaveBeenCalledTimes(2);

		await expect(w.routines.delete(ROUTINE_ID, FILE_ID)).resolves.toBeUndefined();

		const unbacked = seeded({ text: null });
		await expect(writer(unbacked, () => [indexRow("active")]).routines.delete(ROUTINE_ID, FILE_ID)).rejects.toThrow(
			WebRoutineGoneError,
		);

		const swappedFake = seeded({ text: routineText({ id: OTHER_FILE }) });
		const swapped = writer(swappedFake);
		swappedFake.folder.stateFolders.mockResolvedValueOnce({
			agents: [{ staffAgentId: staff.id, file: AGENT_PATH }],
			groups: [],
			routines: [{ routineId: ROUTINE_ID, staffAgentId: staff.id, file: PATH }],
		});
		await expect(swapped.routines.delete(ROUTINE_ID, FILE_ID)).rejects.toThrow(WebRoutineChangedError);
		expect(swappedFake.has(PATH)).toBe(true);
	});
});

describe("a routine on a Claude login", () => {
	const ME = "10000000-0000-4000-8000-0000000000a1";
	const RESET = "2099-01-01T00:00:00.000Z";
	const OFFER = "qorpera_member_routine_payer";
	const CHOOSE = "qorpera_choose_routine_payer";
	const SET = "qorpera_set_routine_login";
	const GET = "qorpera_get_routine_payer";
	const REFUSED =
		"Your Claude login can't pay for this right now. Sign in to Claude in Settings → AI subscriptions, then try again.";
	const login = (more: Partial<MemberRoutineClaude> = {}): MemberRoutineClaude => ({
		available: true,
		first: true,
		state: "ok",
		email: "me@example.test",
		resetsAt: null,
		...more,
	});
	const claude = (more: Partial<RoutineClaude> = {}): RoutineClaude => ({
		own: true,
		state: "ok",
		resetsAt: null,
		ownerName: "Jonas",
		email: "me@example.test",
		...more,
	});
	const theirs = (more: Partial<RoutineClaude> = {}) =>
		claude({ own: false, ownerName: "Sofie", email: null, ...more });
	const on = (more: Partial<RoutineClaude> = {}, update: Partial<WebRoutine> = {}): WebRoutine => ({
		...routine(),
		claude: claude(more),
		...update,
	});
	const payerRow = (more: Record<string, unknown> = {}) => ({
		schema: "qorpera.routine-payer/v1",
		routineId: ROUTINE_ID,
		routineVersion: 1,
		status: "active",
		pauseReason: null,
		connectionId: "10000000-0000-4000-8000-0000000000c2",
		payer: "member",
		payerUserId: ME,
		savedByUserId: ME,
		canPay: true,
		waitsFor: null,
		since: "2026-12-20T06:00:00.000Z",
		changedByUserId: null,
		changeReason: null,
		claude: claude(),
		...more,
	});
	const away = { ...account, allowAutonomous: true } as unknown as NativeMemberConnection;
	const refused = () => new CloudRpcError(CHOOSE, { message: "Words of the server", code: "QRC04" }, 409);
	function page(items: WebRoutine[], own: MemberRoutineClaude | null = login(), connections = [away], write = true) {
		const f = mount(items, write, connections, true);
		f.routines.claude.mockResolvedValue(own);
		return f;
	}
	const runsOn = (view: AgentRoutines) =>
		[...view.el.querySelectorAll(".routine-field")].find(
			(item) => item.querySelector(".routine-label")?.textContent === "Runs on",
		)!;
	const picker = (view: AgentRoutines) => field<HTMLSelectElement>(view.el, "Model account");
	function pick(view: AgentRoutines, value: string) {
		click(view.el, "Change");
		picker(view).value = value;
		picker(view).dispatchEvent(new Event("change"));
	}
	function write(view: AgentRoutines) {
		field(view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(view.el, "What to do").value = "Close the week.";
	}
	const saved = (f: ReturnType<typeof mount>) => {
		const [draft, by] = f.routines.save.mock.calls.at(-1) as unknown as [WebRoutineDraft, RoutineLogin];
		return { recorded: draft.recordLogin, by: by === "claude" ? by : by?.connectionId };
	};
	afterEach(() => setLanguagePreference("system"));

	it("reads the member's Claude login and the routine's strictly", () => {
		const answer = (value: unknown) => ({ schema: "qorpera.member-routine-payer/v1", claude: value });
		expect(parseMemberRoutineClaude(answer(null))).toBeNull();
		expect(parseMemberRoutineClaude(answer(login()))).toEqual(login());
		for (const bad of [
			null,
			answer(undefined),
			{ ...answer(login()), schema: "other" },
			answer({ ...login(), available: "yes" }),
			answer({ ...login(), state: "new" }),
			answer({ ...login(), resetsAt: "soon" }),
		])
			expect(() => parseMemberRoutineClaude(bad), JSON.stringify(bad)).toThrow("Invalid cloud response");
		expect(parseRoutinePayer(payerRow(), ROUTINE_ID).claude).toEqual(claude());
		expect(parseRoutinePayer(payerRow({ claude: null }), ROUTINE_ID)).not.toHaveProperty("claude");
		expect(() => parseRoutinePayer(payerRow({ claude: { own: true, state: "new" } }), ROUTINE_ID)).toThrow();
	});

	it("records the choice before a new routine's first save, and touches a ChatGPT login only when it is chosen", async () => {
		const f = writer(seeded({ text: null }), undefined, () => ({}));
		await f.routines.save(newDraft({ recordLogin: true }), "claude", "one");
		expect(f.log).toEqual([CHOOSE, "commit"]);
		expect(f.calls[0]![1]).toEqual({
			p_profile_id: profileA.profileId,
			p_routine_id: newDraft().clientRoutineId,
			p_claude: true,
		});
		const g = writer(seeded({ text: null }), undefined, () => ({}));
		await g.routines.save(newDraft({ recordLogin: true }), account, "one");
		expect(g.log).toEqual([CHOOSE, CONSENT, SPONSOR, "commit"]);
		expect(g.calls[0]![1]).toMatchObject({ p_claude: false });
		const none = writer(seeded({ text: null }));
		await none.routines.save(newDraft(), account, "one");
		expect(none.log).toEqual([CONSENT, SPONSOR, "commit"]);
	});

	it("writes no Anthropic API key into a routine, and says so in the form", async () => {
		const prompt = "Use sk-ant-api03-FixtureKeyNotReal0123456789";
		const fake = seeded();
		const f = writer(fake);
		await expect(f.routines.save(newDraft({ prompt }), account, "one")).rejects.toThrow("so it was not sent");
		const opened = await f.routines.open(indexed(routineText()));
		await expect(f.routines.save(editDraft(opened, { prompt }), account, "two")).rejects.toThrow(
			"so it was not sent",
		);
		expect(fake.commits).toHaveLength(0);

		const g = mountFolder([], { fake: seeded({ text: null }) });
		await openEditor(g.view, "New routine");
		field(g.view.el, "Routine name").value = "Weekly close";
		field<HTMLTextAreaElement>(g.view.el, "What to do").value = prompt;
		click(g.view.el, "Save");
		await vi.waitFor(() => expect(status(g.view.el)).toContain("so it was not sent"));
		g.stop.abort();
	});

	it("saves nothing when Claude can't pay for the routine", async () => {
		const f = writer(seeded({ text: null }), undefined, () => {
			throw refused();
		});
		await expect(f.routines.save(newDraft({ recordLogin: true }), "claude", "one")).rejects.toMatchObject({
			code: "QRC04",
		});
		expect(f.log).toEqual([CHOOSE]);
	});

	it("sends a lost save again on the login recorded for it, and says so when another was chosen meanwhile", async () => {
		const fake = seeded({ text: null });
		const f = writer(fake, undefined, () => ({}));
		fake.loseAnswer();
		await expect(f.routines.save(newDraft({ recordLogin: true }), "claude", "one")).rejects.toThrow();
		await f.routines.save(newDraft({ recordLogin: true }), "claude", "one");
		expect(f.log).toEqual([CHOOSE, "commit", "commit"]);

		const other = seeded({ text: null });
		let made = false;
		const g = writer(other, undefined, (name) => {
			if (made) throw new CloudRpcError(name, { message: "This routine exists", code: "22023" }, 400);
			return {};
		});
		other.loseAnswer();
		await expect(g.routines.save(newDraft({ recordLogin: true }), "claude", "two")).rejects.toThrow();
		made = true;
		await expect(g.routines.save(newDraft({ recordLogin: true }), account, "two")).rejects.toBeInstanceOf(
			WebRoutineChangedError,
		);
		expect(g.log).not.toContain(SPONSOR);
	});

	it("resumes and renames without a ChatGPT login, and picks Claude by name", async () => {
		const f = writer(seeded({ text: routineText({ status: "paused" }) }));
		await f.routines.setEnabled(on(), "claude", true, "one");
		expect(f.log).toEqual(["commit"]);

		const accounts = vi.fn(async () => [account]);
		const renamed = seeded();
		const g = writer(renamed, undefined, (name) =>
			name === GET ? payerRow() : { schema: "qorpera.member-routine-payer/v1", claude: login() },
		);
		await g.routines.rename(ROUTINE_ID, FILE_ID, "Daily brief", { userId: ME, accounts });
		expect(g.log).toEqual([GET, OFFER, "commit"]);
		expect(accounts).not.toHaveBeenCalled();
		expect(parsed(renamed.text(PATH)).title).toBe("Daily brief");

		const h = writer(seeded(), undefined, () => payerRow({ changeReason: "pick", changedByUserId: ME }));
		expect((await h.routines.setLogin(ROUTINE_ID, "claude"))?.claude).toEqual(claude());
		expect(h.calls).toEqual([[SET, { p_routine_id: ROUTINE_ID, p_claude: true }]]);
		const no = writer(seeded(), undefined, () => {
			throw refused();
		});
		await expect(no.routines.setLogin(ROUTINE_ID, "claude")).rejects.toMatchObject({ reason: "claude" });
	});

	it("asks a cloud without the call once, and then knows no Claude login", async () => {
		const f = writer(seeded(), undefined, (name) => {
			throw new CloudRpcError(name, { message: "Not found", code: "PGRST202" }, 404);
		});
		expect([await f.routines.claude(), await f.routines.claude()]).toEqual([null, null]);
		expect(f.log).toEqual([OFFER]);
	});

	it("shows which login a new routine runs on, and saves the one the member sees", async () => {
		const f = page([]);
		await openEditor(f.view, "New routine");
		expect(runsOn(f.view).querySelector(".routine-account")?.textContent).toBe("Claude · me@example.test");
		expect(runsOn(f.view).textContent).toContain("It runs on your Claude login, also while you're away.");
		write(f.view);
		click(f.view.el, "Save");
		await settle();
		expect(saved(f)).toEqual({ recorded: true, by: "claude" });

		const g = page([]);
		await openEditor(g.view, "New routine");
		pick(g.view, account.connectionId);
		write(g.view);
		click(g.view.el, "Save");
		await settle();
		expect(saved(g)).toEqual({ recorded: true, by: account.connectionId });

		const other = page([], login({ first: false }));
		await openEditor(other.view, "New routine");
		expect(runsOn(other.view).querySelector(".routine-account")?.textContent).toBe("ChatGPT · owner@example.invalid");
		expect([...picker(other.view).options].map((item) => item.value)).toEqual(["claude", account.connectionId]);
	});

	it("keeps today's form for a member without a Claude login, or while Claude does not run routines", async () => {
		const f = page([], null);
		await openEditor(f.view, "New routine");
		expect(f.view.el.querySelector('[aria-label="Model account"]')).toBeNull();
		expect(runsOn(f.view).textContent).toContain(
			"This routine runs on your own account that works while you're away.",
		);
		expect(f.view.el.textContent).not.toContain("Claude");
		write(f.view);
		click(f.view.el, "Save");
		await settle();
		expect(saved(f)).toEqual({ recorded: undefined, by: account.connectionId });
	});

	it("says why Claude can't pay instead of taking ChatGPT, and keeps the draft when it is refused", async () => {
		const f = page([], login({ available: false, state: "sign_in" }));
		await openEditor(f.view, "New routine");
		expect(runsOn(f.view).querySelector(".routine-account")?.textContent).toBe("Claude · me@example.test");
		expect(runsOn(f.view).querySelector(".routine-hint")?.textContent).toBe(REFUSED);
		f.routines.save.mockRejectedValue(refused());
		write(f.view);
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(status(f.view.el)).toBe(REFUSED));
		expect(field(f.view.el, "Routine name").value).toBe("Weekly close");
	});

	it("saves a new routine on a used-up login, and says that its runs wait", async () => {
		for (const [resetsAt, said] of [
			[RESET, `Your Claude login is used up until ${fmtTime(RESET)}. Runs wait until then.`],
			[null, "Your Claude login is used up. Runs wait until it resets."],
		] as const) {
			const f = page([], login({ available: false, state: "used_up", resetsAt }));
			await openEditor(f.view, "New routine");
			expect(runsOn(f.view).querySelector(".routine-hint")?.textContent).toBe(said);
			write(f.view);
			click(f.view.el, "Save");
			await settle();
			expect(saved(f)).toEqual({ recorded: true, by: "claude" });
			f.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("resumes and edits on another Claude login that is only used up", async () => {
		const paused = on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" });
		const other = login({ available: false, state: "used_up", resetsAt: RESET, email: "b@example.test" });
		const f = page([paused], other);
		await listed(f.view);
		f.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() =>
			expect(f.routines.setEnabled).toHaveBeenCalledWith(paused, "claude", true, expect.any(String)),
		);
		f.stop.abort();
		document.body.replaceChildren();

		const g = page([paused], other);
		await openEditor(g.view);
		field(g.view.el, "Routine name").value = "Morning digest";
		click(g.view.el, "Save");
		await settle();
		expect(saved(g)).toEqual({ recorded: undefined, by: "claude" });
	});

	it("lets a contributor pause and resume a routine on their own Claude login, and no other", async () => {
		for (const [item, enabled] of [
			[on(), false],
			[on({}, { status: "paused", pauseReason: "member" }), true],
			[on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" }), true],
		] as const) {
			const f = page([item], login(), [], false);
			await listed(f.view);
			const lever = f.view.el.querySelector<HTMLElement>(".routine-switch")!;
			expect(lever.classList.contains("is-locked")).toBe(false);
			lever.click();
			await vi.waitFor(() =>
				expect(f.routines.setEnabled).toHaveBeenCalledWith(
					item,
					enabled ? "claude" : undefined,
					enabled,
					expect.any(String),
				),
			);
			f.stop.abort();
			document.body.replaceChildren();
		}
		const theirRoutine: WebRoutine = { ...on(), claude: theirs() };
		for (const [item, write] of [
			[routine(), true],
			[theirRoutine, true],
			[on(), false],
		] as const) {
			const f = mount([item], false, [away], write);
			await listed(f.view);
			const lever = f.view.el.querySelector<HTMLElement>(".routine-switch")!;
			expect(lever.title).toBe("Only owners and admins can pause or resume routines.");
			lever.click();
			await settle();
			expect(f.routines.setEnabled).not.toHaveBeenCalled();
			f.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("offers the member's Claude login again for a routine that stopped without one", async () => {
		const f = page([on({}, { status: "paused", pauseReason: "needs_model_account" })], login(), [], false);
		await listed(f.view);
		editButton(f.view.el).click();
		click(f.view.el, "Use another login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		expect(field<HTMLSelectElement>(f.view.el, "Login").value).toBe("claude");
	});

	it("tells a member whose only login is Claude what it waits for, never to connect an account", async () => {
		const teammates: WebRoutine = { ...on(), claude: theirs() };
		for (const [own, said] of [
			[
				login({ available: false, state: "used_up", resetsAt: RESET }),
				`Your Claude login is used up until ${fmtTime(RESET)}. Try again then.`,
			],
			[login({ available: false, state: "used_up" }), "Your Claude login is used up. Try again when it resets."],
			[login({ available: false, state: "sign_in" }), REFUSED],
		] as const) {
			const f = page([teammates], own, []);
			await listed(f.view);
			editButton(f.view.el).click();
			click(f.view.el, "Use my own login");
			await vi.waitFor(() =>
				expect(f.view.el.querySelector(".routine-login [role=status]")?.textContent).toBe(said),
			);
			f.stop.abort();
			document.body.replaceChildren();

			const g = page([routine({ status: "paused" })], own, []);
			await listed(g.view);
			g.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
			await vi.waitFor(() => expect(g.view.el.querySelector(".surface-status")?.textContent).toBe(said));
			g.stop.abort();
			document.body.replaceChildren();

			const h = page([routine()], own, []);
			await openEditor(h.view);
			expect(runsOn(h.view).textContent).toContain(said);
			h.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("opens a routine on its own login, and moves it only when the member picks another", async () => {
		const f = page([on({ email: "old@example.test" })]);
		await openEditor(f.view);
		expect(runsOn(f.view).querySelector(".routine-account")?.textContent).toBe("Claude · old@example.test");
		field(f.view.el, "Routine name").value = "Morning digest";
		click(f.view.el, "Save");
		await settle();
		expect(f.routines.setLogin).not.toHaveBeenCalled();
		expect(saved(f)).toEqual({ recorded: undefined, by: "claude" });

		const away = page([on()]);
		await openEditor(away.view);
		away.routines.save.mockResolvedValue("unchanged");
		pick(away.view, account.connectionId);
		click(away.view.el, "Save");
		await settle();
		expect(away.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, expect.objectContaining(account));
		expect(away.view.el.querySelector(COMPOSER)).toBeNull();

		const to = page([routine()]);
		await openEditor(to.view);
		expect(runsOn(to.view).querySelector(".routine-account")?.textContent).toBe("ChatGPT · owner@example.invalid");
		pick(to.view, "claude");
		to.routines.setLogin.mockRejectedValue(new WebRoutineLoginRefusedError("claude"));
		click(to.view.el, "Save");
		await vi.waitFor(() => expect(status(to.view.el)).toBe(REFUSED));
		expect(to.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, "claude");
		expect(to.routines.save).not.toHaveBeenCalled();
	});

	it("never takes Claude for a member whose own accounts can't pay for a routine of someone else", async () => {
		const f = page([routine()], login(), []);
		await openEditor(f.view);
		expect(picker(f.view).hidden).toBe(false);
		expect(picker(f.view).value).toBe("");
		f.routines.save.mockRejectedValue(new WebRoutineNoPayerError("none"));
		click(f.view.el, "Save");
		await vi.waitFor(() => expect(status(f.view.el)).toBe("Choose a login"));
		expect(f.routines.setLogin).not.toHaveBeenCalled();
	});

	it("does not offer Claude for a routine that starts on a webhook", async () => {
		const hook: CloudRoutineTrigger = {
			id: "h",
			kind: "listener",
			source: "event",
			hookId: OTHER_FILE,
			timeZone: "Europe/Copenhagen",
		} as unknown as CloudRoutineTrigger;
		const waits = { ...routine({ triggers: [hook] }) };
		const f = page([waits]);
		f.routines.payer.mockResolvedValue(
			parseRoutinePayer(payerRow({ claude: null, canPay: false, waitsFor: "login" }), ROUTINE_ID),
		);
		f.view.refresh();
		await vi.waitFor(() => expect(f.view.el.textContent).toContain("Choose a login"));
		click(f.view.el, "Choose a login");
		await settle();
		expect(f.routines.claude).not.toHaveBeenCalled();
		expect(f.view.el.querySelector(".routine-login")?.textContent).not.toContain("Claude");
	});

	it("says on the row what a routine on Claude waits for, without offering another login", async () => {
		const time = fmtTime(RESET);
		const rows: readonly (readonly [WebRoutine, string | null])[] = [
			[on(), null],
			[on({ state: "slots" }), null],
			[on({ state: "used_up", resetsAt: RESET }), `Your Claude login is used up. The next run waits until ${time}`],
			[on({ state: "sign_in" }), "The next run waits until you sign in to Claude again"],
			[
				on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" }),
				"Paused: your Claude login no longer pays for it here. Once you are signed in to Claude in Settings, turn it on again",
			],
			[on({ state: "off" }), "Paused: Claude can't run work here right now"],
			[
				{ ...on(), claude: theirs({ state: "sign_in" }) },
				"The next run waits until Sofie's Claude account works again",
			],
			[{ ...on(), claude: theirs({ state: "ended" }) }, "Paused: Sofie's Claude account no longer pays for it here"],
			[
				{ ...on(), claude: theirs({ state: "ended", ownerName: null }) },
				"Paused: it ran on the Claude account of someone who has left",
			],
			[on({ state: "used_up" }, { status: "paused", pauseReason: "member" }), null],
		];
		for (const [item, said] of rows) {
			const f = page([item]);
			await listed(f.view);
			await settle();
			expect(problem(rowsOf(f.view.el)[0]!)).toBe(said);
			expect(f.view.el.textContent).not.toMatch(/Choose a login|no model account/);
			f.stop.abort();
			document.body.replaceChildren();
		}
		const back = page([on({}, { status: "paused", pauseReason: "needs_model_account" })]);
		await listed(back.view);
		expect(line(rowsOf(back.view.el)[0]!)).toMatch(/ · Paused$/);
	});

	it("says why Claude refused its runs, and lets its owner turn it on again or move it", async () => {
		const reasons = [
			["model_not_allowed", "Paused: the Claude organisation does not allow its model"],
			["key_no_access", "Paused: the Claude API key can't use its model"],
			["organisation_settings", "Paused: the Claude organisation's settings do not allow it"],
			["something_new", "Paused: the account that pays refused its last runs"],
			[undefined, "Paused: ChatGPT refused its last runs"],
		] as const;
		const stopped = (refusal?: string) =>
			on({}, { status: "paused", pauseReason: "provider_refused", ...(refusal ? { refusal } : {}) });
		for (const [refusal, words] of reasons) {
			const f = page([stopped(refusal)]);
			await listed(f.view);
			expect(line(rowsOf(f.view.el)[0]!)?.split(" · ").at(-1)).toBe(words);
			f.stop.abort();
			document.body.replaceChildren();
		}
		const said = page([stopped()]);
		said.routines.payer.mockResolvedValue(
			parseRoutinePayer(payerRow({ pauseReason: "provider_refused", refusal: "model_not_allowed" }), ROUTINE_ID),
		);
		said.view.refresh();
		await vi.waitFor(() => expect(line(rowsOf(said.view.el)[0]!)).toContain("does not allow its model"));
		said.stop.abort();
		document.body.replaceChildren();

		const item = stopped("model_not_allowed");
		const f = page([item]);
		await listed(f.view);
		editButton(f.view.el).click();
		click(f.view.el, "Use another login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		expect([...field<HTMLSelectElement>(f.view.el, "Login").options].map((option) => option.value)).toEqual([
			away.connectionId,
		]);
		click(f.view.el, "Cancel");
		f.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() =>
			expect(f.routines.setEnabled).toHaveBeenCalledWith(item, "claude", true, expect.any(String)),
		);
	});

	it("resumes on the member's own Claude login, and says when it can't pay", async () => {
		const paused = on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" });
		const f = page([paused]);
		const accounts = f.routines.claude;
		await listed(f.view);
		f.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() => expect(f.routines.setEnabled).toHaveBeenCalled());
		expect(accounts).toHaveBeenCalledTimes(1);
		expect(f.routines.setEnabled).toHaveBeenCalledWith(paused, "claude", true, expect.any(String));
		f.stop.abort();
		document.body.replaceChildren();

		const g = page([paused], null);
		await listed(g.view);
		g.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() => expect(g.view.el.querySelector(".surface-status")?.textContent).toBe(REFUSED));
		expect(g.routines.setEnabled).not.toHaveBeenCalled();
		expect(g.view.el.querySelector(".routine-login")).toBeNull();
	});

	it("lets a teammate pause it and use their own login, and nothing else", async () => {
		const item = { ...on(), claude: theirs() };
		const f = page([item]);
		await listed(f.view);
		editButton(f.view.el).click();
		expect(f.view.el.querySelector(".routine-edit")).toBeNull();
		expect(runsOn(f.view).textContent).toContain("Sofie's Claude account");
		expect(runsOn(f.view).textContent).toContain("Only Sofie can change it or turn it on. You can pause it.");
		click(f.view.el, "Use my own login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		const select = field<HTMLSelectElement>(f.view.el, "Login");
		expect([...select.options].map((option) => option.value)).toEqual(["claude", account.connectionId]);
		f.view.refresh();
		await settle();
		expect(f.view.el.querySelector(".routine-login select")).not.toBeNull();
		click(f.view.el, "Use this login");
		await settle();
		expect(f.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, "claude");
		f.stop.abort();
		document.body.replaceChildren();

		const g = page([item]);
		await listed(g.view);
		const lever = () => g.view.el.querySelector<HTMLElement>(".routine-switch")!;
		expect(lever().classList.contains("is-locked")).toBe(false);
		lever().click();
		await vi.waitFor(() =>
			expect(g.routines.setEnabled).toHaveBeenCalledWith(item, undefined, false, expect.any(String)),
		);
		g.stop.abort();
		document.body.replaceChildren();

		const stopped = page([{ ...item, status: "paused", pauseReason: "member" }]);
		await listed(stopped.view);
		const off = stopped.view.el.querySelector<HTMLElement>(".routine-switch")!;
		expect(off.title).toBe("This runs on Sofie's Claude account. Only Sofie can change it or turn it on.");
		off.click();
		await settle();
		expect(stopped.routines.setEnabled).not.toHaveBeenCalled();
	});

	it("offers the owner who may not edit another login, and a member who may not write nothing", async () => {
		const f = page([on()], login(), [away], false);
		await listed(f.view);
		editButton(f.view.el).click();
		click(f.view.el, "Use another login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		const select = field<HTMLSelectElement>(f.view.el, "Login");
		expect([...select.options].map((option) => option.value)).toEqual([account.connectionId]);

		const teammates: WebRoutine = { ...on(), claude: theirs() };
		const g = mount([teammates], false, [away], false);
		await listed(g.view);
		editButton(g.view.el).click();
		expect(g.view.el.textContent).not.toMatch(/Use my own login|You can pause it/);
	});

	it("lets an owner move their own routine to the Claude login they use now", async () => {
		const f = page([on({ state: "used_up", email: "a@example.test" })], login({ email: "b@example.test" }), []);
		await listed(f.view);
		editButton(f.view.el).click();
		expect(f.view.el.querySelector(".routine-edit")).not.toBeNull();
		click(f.view.el, "Use another login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		const select = field<HTMLSelectElement>(f.view.el, "Login");
		expect([...select.options].map((option) => option.textContent)).toEqual(["Claude · b@example.test"]);
		click(f.view.el, "Use this login");
		await settle();
		expect(f.routines.setLogin).toHaveBeenCalledWith(ROUTINE_ID, "claude");
	});

	it("does not ask a member who may only view the company to turn a routine on", async () => {
		const mine = on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" });
		for (const [language, said] of [
			["en", "Paused: your Claude login no longer pays for it here"],
			["da", "På pause: dit Claude-login kan ikke længere betale for den"],
		] as const) {
			setLanguagePreference(language);
			const f = mount([mine], false, [away], false);
			await listed(f.view);
			expect(problem(rowsOf(f.view.el)[0]!)).toBe(said);
			f.stop.abort();
			document.body.replaceChildren();
		}
	});

	it("opens the choice when only the member's Claude login could pay for a resume", async () => {
		const f = page([routine({ status: "paused" })], login(), []);
		await listed(f.view);
		f.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		expect(field<HTMLSelectElement>(f.view.el, "Login").value).toBe("claude");
		expect(f.routines.setEnabled).not.toHaveBeenCalled();
		expect(f.routines.setLogin).not.toHaveBeenCalled();
	});

	it("names the API key and says that it costs money wherever Claude can be picked", async () => {
		const COSTS = "Anthropic bills you for what Claude uses.";
		const byKey = login({ email: null, kind: "api_key", keyHint: "…cdef" });
		const f = page([], byKey);
		await openEditor(f.view, "New routine");
		expect(runsOn(f.view).querySelector(".routine-account")?.textContent).toBe("Claude API key …cdef");
		expect(runsOn(f.view).textContent).toContain(`It runs on your Claude API key, also while you're away. ${COSTS}`);
		f.stop.abort();
		document.body.replaceChildren();

		const teammates: WebRoutine = { ...on(), claude: theirs() };
		const g = page([teammates], byKey);
		await listed(g.view);
		editButton(g.view.el).click();
		click(g.view.el, "Use my own login");
		await vi.waitFor(() => expect(g.view.el.querySelector(".routine-login select")).not.toBeNull());
		expect(g.view.el.querySelector(".routine-login")!.textContent).toContain(COSTS);
		const select = field<HTMLSelectElement>(g.view.el, "Login");
		select.value = account.connectionId;
		select.dispatchEvent(new Event("change"));
		expect(g.view.el.querySelector(".routine-login")!.textContent).not.toContain(COSTS);
	});

	it("does not resume a plan's routine on the key by itself", async () => {
		const paused = on({ state: "ended" }, { status: "paused", pauseReason: "needs_model_account" });
		const f = page([paused], login({ email: null, kind: "api_key", keyHint: "…cdef" }));
		await listed(f.view);
		f.view.el.querySelector<HTMLElement>(".routine-switch")!.click();
		await vi.waitFor(() =>
			expect(f.view.el.querySelector(".surface-status")?.textContent).toBe(
				"The Claude account it ran on no longer pays for it. Open it and press Use another login to move it.",
			),
		);
		expect(f.routines.setEnabled).not.toHaveBeenCalled();
		editButton(f.view.el).click();
		click(f.view.el, "Use another login");
		await vi.waitFor(() => expect(f.view.el.querySelector(".routine-login select")).not.toBeNull());
		expect(field<HTMLSelectElement>(f.view.el, "Login").selectedOptions[0]!.textContent).toBe("Claude API key …cdef");
	});

	it("says why a routine on the key waits, and reads the key for its owner only", async () => {
		const f = page([
			on({ kind: "api_key", keyHint: "…cdef", state: "used_up", holdReason: "credit", email: null }),
			on({ kind: "api_key", state: "sign_in", email: null }, { routineId: OTHER_FILE }),
		]);
		await listed(f.view);
		expect(rowsOf(f.view.el).map(problem)).toEqual([
			"Your Anthropic account is out of credit. Add credit there, then press Try again in Settings → AI subscriptions.",
			"Your Claude API key no longer works. Add a new one in Settings → AI subscriptions.",
		]);
		const row = { ...claude(), kind: "api_key", keyHint: "…cdef", holdReason: "cap" };
		expect(parseRoutinePayer(payerRow({ claude: row }), ROUTINE_ID).claude).toMatchObject({ kind: "api_key" });
		expect(parseRoutinePayer(payerRow({ claude: { ...row, own: false } }), ROUTINE_ID).claude).not.toHaveProperty(
			"kind",
		);
	});

	it("says all of it in Danish", async () => {
		setLanguagePreference("da");
		for (const item of [
			claude(),
			claude({ kind: "api_key", holdReason: "busy" }),
			theirs(),
			theirs({ ownerName: null }),
		])
			for (const state of SURFACE_CLAUDE_STATES)
				for (const status of ["active", "paused"] as const) {
					const shown: WebRoutine = { ...on(), claude: { ...item, state }, status };
					const f = page([shown]);
					await listed(f.view);
					editButton(f.view.el).click();
					expect(f.view.el.textContent).not.toMatch(/undefined|null|\{/);
					f.stop.abort();
					document.body.replaceChildren();
				}
		for (const own of [login(), login({ available: false, state: "used_up", resetsAt: RESET })]) {
			const f = page([], own, []);
			await openEditor(f.view, "Ny rutine");
			f.stop.abort();
			document.body.replaceChildren();
		}
		const mine: WebRoutine = { ...on(), claude: theirs() };
		for (const resetsAt of [RESET, null]) {
			const f = page([mine], login({ available: false, state: "used_up", resetsAt }), []);
			await listed(f.view);
			editButton(f.view.el).click();
			click(f.view.el, "Brug mit eget login");
			await vi.waitFor(() =>
				expect(f.view.el.querySelector(".routine-login [role=status]")?.textContent).toContain("er brugt op"),
			);
			f.stop.abort();
			document.body.replaceChildren();
		}
		expect(untranslated()).toEqual([]);
	});
});
