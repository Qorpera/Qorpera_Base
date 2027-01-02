// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { CompanyMail } from "../src/app/company-mail.ts";
import { disposeMailbox, isMailDraftEmpty, type MailboxManage, renderMailbox } from "../src/app/views/mailbox.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { EventHook } from "../src/cloud/event-hooks.ts";
import {
	type WebRoutine,
	WebRoutineChangedError,
	type WebRoutineDraft,
	type WebRoutineFile,
	type WebRoutinePayer,
} from "../src/cloud/routines.ts";
import type { HostedProfileRole } from "../src/cloud/types.ts";
import { openMenu } from "../src/ui/context-menu.ts";
import { formatPresentationDate, h } from "../src/ui/dom.ts";
import { MAIL_INIT, MAIL_OPEN, MAIL_READY } from "../src/ui/mail-frame.ts";
import { setLanguagePreference, setTimeZonePreference } from "../src/ui/preferences.ts";
import { fixture, id, profileA, scrolledTo, session, stubFigureMotion, team, timestamp, userA } from "./fixtures.ts";
import { type FolderFake, folderFake } from "./folder-fake.ts";
import {
	ADDRESS,
	accountsFake,
	ada,
	at,
	bo,
	cofounder,
	connections,
	digitalPostConnected,
	letter,
	letterFolder,
	letterId,
	letterIndex,
	letterMarkdown,
	type MailFake,
	mailFake,
	received,
	summary,
	thread,
	waitingSend,
} from "./mail-fixtures.ts";

/* The rebuilt Mailbox (views/mailbox.ts): the company's mail as a mail app's inbox, from the member mail read (the fake
 * in test/mail-fixtures.ts). The sends waiting for a person come first and are answered on their line; a thread opens
 * with its older messages folded, and Reply, Reply all and Forward under them; an answer goes as the member's own
 * email in the thread, or its words go to an agent as the member's own message, with the email's outside words as
 * quotes; Sent, Addresses, Write and search; what a viewer may not do is not drawn. */

const cleanup: (() => void)[] = [];
beforeEach(() => {
	stubFigureMotion();
	vi.stubGlobal("innerWidth", 1280);
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	document.body.replaceChildren();
	location.hash = "";
	Reflect.deleteProperty(document, "visibilityState");
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** A waiting send as the waiting call lists it. */
function waitingItem(reviewId: string, more: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		reviewId,
		thread: thread(1),
		sessionId: session.sessionId,
		address: ADDRESS.address,
		staffAgent: { staffAgentId: ada.id, name: "Ada" },
		to: ["sender1@outside.example"],
		subject: "Re: Subject 1",
		snippet: "Paid today.",
		createdAt: at(0),
		...more,
	};
}

/** The Mailbox on screen, drawn again on every change. `setup` fills the mail before it is read; `folder` is the
 * company folder its Digital Post letters are read from. */
async function mailbox(setup: (fake: MailFake) => void, role: HostedProfileRole = "owner", folder?: FolderFake) {
	const f = fixture();
	const controller = new CompanyController(f.api, profileA, userA.id);
	const me = { userId: userA.id, email: "a@example.invalid", displayName: "Account A", role, joinedAt: timestamp };
	controller.store.set({
		loading: false,
		staff: [cofounder, ada, bo],
		sessions: [session],
		team: {
			...team,
			role,
			capabilities: { ...team.capabilities, write: role !== "viewer", authorize: role === "owner" },
			members: [me],
		},
	});
	cleanup.push(() => controller.stop());
	const fake = mailFake(f);
	fake.addresses = [ADDRESS];
	setup(fake);
	const accounts = accountsFake();
	const reader = new CompanyMail(
		controller,
		f.cloud,
		accounts,
		(state) => controller.store.set({ mail: state }),
		folder ? () => folder.folder : undefined,
	);
	cleanup.push(() => reader.dispose());
	await reader.open();
	const main = h("main");
	document.body.append(main);
	// The address and Digital Post calls behind Addresses: a mailbox for each address the mail lists, Digital Post not
	// connected.
	const handles: string[] = fake.addresses.length ? ["acme"] : [];
	const hooks: EventHook[] = fake.addresses.map((address, n) => ({
		id: id(950 + n),
		name: `mail-${String(address.address).split("@")[0]}`,
		purpose: String(address.address).split("@")[0]!,
		proof: "mail",
		status: "active",
		email: String(address.address),
		createdAt: timestamp,
	}));
	// The routines that start on mail to a mailbox, as the routine list gives them: each address's own (`routines`), and
	// those the page makes. Who answers an address follows them, as the cloud's address read does.
	// The cloud's clock for them: each change is later than the one before it.
	let changes = 0;
	const stamp = () => new Date(Date.parse(timestamp) + ++changes * 1000).toISOString();
	const listening: WebRoutine[] = fake.addresses.flatMap((address, n) =>
		(address.routines as { routineId: string; title: string; staffAgentId: string }[]).map(
			(routine) =>
				({
					routineId: routine.routineId,
					clientRoutineId: routine.routineId,
					title: routine.title,
					staffAgentId: routine.staffAgentId,
					status: "active",
					updatedAt: stamp(),
					prompt: `Read each email that arrives at ${String(address.address)} and handle it for the company.`,
					triggers: [{ id: "file", kind: "listener", source: "event", hookId: id(950 + n), timeZone: "UTC" }],
				}) as WebRoutine,
		),
	);
	/** What a test turns: the routines that stay paused when they are resumed (they wait for a login), and what else
	 * happens in the cloud as a new routine is saved (another member's save, or a routine that does not start). */
	const cloud = { stuck: new Set<string>(), saved: (_made: WebRoutine) => {} };
	const answered = () => {
		fake.addresses = fake.addresses.map((address) => {
			const hook = hooks.find((each) => each.email === address.address);
			const active = listening.filter(
				(routine) =>
					routine.status === "active" &&
					routine.triggers.some((trigger) => "hookId" in trigger && trigger.hookId === hook?.id),
			);
			return {
				...address,
				routines: active.map(({ routineId, title, staffAgentId }) => ({ routineId, title, staffAgentId })),
				handledBy: [...new Set(active.map((routine) => routine.staffAgentId))].map((staffAgentId) => ({
					staffAgentId,
					name: [cofounder, ada, bo].find((agent) => agent.id === staffAgentId)?.displayName,
				})),
			};
		});
	};
	const manage: MailboxManage = {
		routines: {
			list: vi.fn(async () => listening.map((routine) => ({ ...routine }))),
			// A routine's file, as the routines' editor reads it: its instructions are the routine's prompt.
			open: vi.fn(async (routine: { routineId: string }): Promise<WebRoutineFile> => {
				const kept = listening.find((each) => each.routineId === routine.routineId)!;
				const hookId = (kept.triggers[0] as { hookId: string }).hookId;
				return {
					routineId: kept.routineId,
					path: `routines/${kept.clientRoutineId}.md`,
					version: "v1",
					text: "",
					file: {
						kind: "routine",
						id: kept.clientRoutineId,
						title: kept.title,
						status: "active",
						trigger: { when: "event", hook: hookId, only: ["mail.received"] },
						timezone: "UTC",
						ends: null,
						runs: null,
						quiet: null,
						effort: "low",
						reply: "optional",
						conclusion: null,
						instructions: kept.prompt,
					},
				};
			}),
			// Who pays for a routine: the cloud without the payer calls, unless a test says.
			payer: vi.fn(async (): Promise<WebRoutinePayer | null> => null),
			save: vi.fn(async (draft: WebRoutineDraft) => {
				// An edit of a routine's file changes its instructions.
				if (draft.opened) {
					const kept = listening.find((each) => each.clientRoutineId === draft.clientRoutineId)!;
					kept.prompt = draft.prompt;
					kept.updatedAt = stamp();
					return "saved" as const;
				}
				const made = {
					routineId: id(700 + listening.length),
					clientRoutineId: draft.clientRoutineId,
					title: draft.title,
					staffAgentId: draft.staffAgentId,
					status: "active",
					updatedAt: stamp(),
					prompt: draft.prompt,
					triggers: [draft.trigger],
				} as WebRoutine;
				listening.push(made);
				cloud.saved(made);
				answered();
				return "saved" as const;
			}),
			setEnabled: vi.fn(async (routine: { routineId: string }, _account: unknown, enabled: boolean) => {
				const kept = listening.find((each) => each.routineId === routine.routineId);
				if (kept) {
					kept.status = enabled && !cloud.stuck.has(kept.routineId) ? "active" : "paused";
					kept.updatedAt = stamp();
				}
				answered();
			}),
		},
		accounts: vi.fn(async () => connections),
		hooks: {
			list: vi.fn(async () => [...hooks]),
			createHook: vi.fn(),
			createMailbox: vi.fn(async (name: string, purpose: string) => {
				const made: EventHook = {
					id: id(950 + hooks.length),
					name: `mail-${name}`,
					purpose,
					proof: "mail",
					status: "active",
					email: `${name}@acme.example`,
					createdAt: timestamp,
				};
				hooks.push(made);
				const handle = name.split(".")[1];
				if (handle && !handles.includes(handle)) handles.push(handle);
				return made;
			}),
			setStatus: vi.fn(),
			mailHandles: vi.fn(async () => ({ domain: "acme.example", handles: [...handles] })),
			handleStatus: vi.fn(async (handle: string) =>
				handles.includes(handle) ? ("ours" as const) : ("free" as const),
			),
		},
		digitalPost: {
			read: vi.fn(async () => ({
				connected: false,
				status: "disconnected" as const,
				letters: 0,
				waitingForFolder: 0,
				held: 0,
			})),
			save: vi.fn(),
			disconnect: vi.fn(),
		},
	};
	const draw = () => renderMailbox(main, controller, "mailbox", { manage: () => manage });
	cleanup.push(controller.store.subscribe(draw));
	draw();
	return { f, controller, fake, main, manage, accounts, routines: { listening, cloud, stamp, answered } };
}

const texts = (root: ParentNode, selector: string) =>
	[...root.querySelectorAll(selector)].map((element) => element.textContent);
const calls = (fake: MailFake, fn: string) => fake.calls.filter((call) => call.fn === fn).map((call) => call.args);
const button = (root: ParentNode, label: string) =>
	[...root.querySelectorAll<HTMLButtonElement>("button")].find(
		(each) => each.textContent?.trim() === label || each.getAttribute("aria-label") === label,
	);
/** A row of the open menu, by its label: a row starts with a picture, and a face's initials are text too. */
const menuRow = (label: string) =>
	[...openMenu()!.el.querySelectorAll<HTMLButtonElement>(".context-menu-item")].find(
		(row) => row.querySelector(".context-menu-label")?.textContent === label,
	)!;
const lines = (main: HTMLElement) => [...main.querySelectorAll<HTMLElement>(".mailbox-row")];
const tab = (main: HTMLElement, name: string) => button(main.querySelector(".mailbox-tabs")!, name)?.click();
function type(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
}
/** The panel beside the open menu, as its row opens it: how an agent answers. */
const howPanel = () => document.querySelector<HTMLElement>(".context-panel .mailbox-how-panel");
/** Opens the menu of `chip` and, from it, the panel its row `label` opens. */
function openHow(chip: HTMLElement, label: string): HTMLElement {
	chip.click();
	const row = [...openMenu()!.el.querySelectorAll<HTMLButtonElement>(".context-menu-item")].find(
		(each) => each.querySelector(".context-menu-label")?.textContent === label,
	);
	if (!row) throw new Error(`No row ${label}: ${texts(openMenu()!.el, ".context-menu-label").join(", ")}`);
	row.click();
	return howPanel()!;
}
/** The controls under `root` that can be used, each by its label or else by its focus key. */
const usable = (root: ParentNode) =>
	[...root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, textarea")]
		.filter((each) => !each.disabled)
		.map((each) => each.getAttribute("aria-label") ?? each.getAttribute("data-focus-key"));

describe("the Inbox", () => {
	it("lists the sends waiting for a person first, then every other thread on one line each", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { state: "waiting", messages: 3 }),
				summary(2, { snippet: "Can you deliver on Friday?", unread: true }),
				summary(3, { state: "handled", direction: "sent", snippet: "Yes, we can.", messages: 2 }),
			];
			mail.waiting = [waitingItem(id(901))];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));
		expect(texts(main, ".mailbox-section")).toEqual(["Waiting for you", "Everything else"]);
		const [waiting, fresh, answered] = lines(main);
		expect(waiting!.classList.contains("is-waiting")).toBe(true);
		expect(waiting!.querySelector(".mailbox-who")?.textContent).toBe("Sender 13");
		expect(texts(waiting!, ".mailbox-line > span")).toEqual([
			"Waiting for you",
			"to sender1@outside.example",
			"Re: Subject 1",
			" — Ada: Paid today.",
		]);
		expect(texts(waiting!, ".mailbox-actions button")).toEqual(["Don't send", "Send"]);
		// A new thread: bold while unread, its agent grey until it handles it, the start of its text after the subject.
		expect(fresh!.classList.contains("is-unread")).toBe(true);
		expect(texts(fresh!, ".mailbox-line .mailbox-state")).toEqual(["New"]);
		expect(fresh!.querySelector(".mailbox-subject")?.textContent).toBe("Subject 2");
		expect(fresh!.querySelector(".mailbox-snippet")?.textContent).toBe(" — Can you deliver on Friday?");
		expect(fresh!.querySelector(".mailbox-handler")?.classList.contains("is-new")).toBe(true);
		expect(fresh!.querySelector(".mailbox-handler")?.getAttribute("title")).toBe("Ada hasn't handled it yet");
		// The company wrote last: the agent is named with the sender, and its words follow its name.
		expect(answered!.querySelector(".mailbox-who")?.textContent).toBe("Sender 3, Ada2");
		expect(answered!.querySelector(".mailbox-snippet")?.textContent).toBe(" — Ada: Yes, we can.");
		expect(answered!.querySelector(".mailbox-handler")?.getAttribute("title")).toBe("Ada handles it");
		expect(answered!.querySelector(".mailbox-actions")?.children).toHaveLength(0);
		// Outside words carry the mark that says so; the Inbox tab counts what waits.
		expect(fresh!.querySelector(".mailbox-subject")?.getAttribute("title")).toBe("From outside the company");
		expect(main.querySelector(".mailbox-tab .mailbox-count")?.textContent).toBe("1");
	});

	it("answers a waiting send on its line through its card, and the line leaves", async () => {
		const { main, f, fake } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting" })];
			mail.waiting = [waitingItem(id(901))];
		});
		const answer = vi.spyOn(f.api, "answerActionReview").mockImplementation(async (reviewId, _input, given) => {
			fake.waiting = [];
			return { reviewId, answer: given, inputId: id(950), savedRuleId: null, woke: true };
		});
		await vi.waitFor(() => expect(button(main, "Send")).toBeDefined());
		button(main, "Send")!.click();
		await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
		expect(answer).toHaveBeenCalledWith(id(901), expect.any(String), "allow_once", undefined, {
			sponsorBindingId: id(881),
			sponsorVersion: 1,
		});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-section")).toBeNull());
		expect(lines(main)).toHaveLength(1);
		expect(lines(main)[0]!.classList.contains("is-waiting")).toBe(false);
	});

	it("sends no email with files from its line, where nobody sees them", async () => {
		const { main, f } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting" })];
			mail.waiting = [
				waitingItem(id(901), { files: 2 }),
				waitingItem(id(902), { files: 1, thread: null, to: ["new@outside.example"], subject: "Hello" }),
				waitingItem(id(903), { files: 1, thread: null, staffAgent: null }),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [received(3)],
				more: false,
				waiting: [
					waitingSend(id(901), {
						attachments: [
							{ filename: "offer.pdf", path: "sales/offer.pdf", size: 2048, version: id(5) },
							{ filename: "prices.pdf.exe", path: "sales/prices.pdf.exe", size: 9, version: id(6) },
						],
					}),
				],
			};
		});
		await vi.waitFor(() => expect(lines(main).length).toBeGreaterThan(2));
		const [inThread, fresh, nobody] = lines(main);
		expect(texts(inThread!, ".mailbox-state.is-files")).toEqual(["2 files"]);
		expect(texts(fresh!, ".mailbox-state.is-files")).toEqual(["1 file"]);
		expect(texts(inThread!, ".mailbox-actions > *")).toEqual(["Don't send", "See files"]);
		expect(texts(fresh!, ".mailbox-actions > *")).toEqual(["Don't send", "See files"]);
		expect(fresh!.querySelector(".mailbox-actions a")?.getAttribute("data-href")).toMatch(
			new RegExp(`/staff/${ada.id}$`),
		);
		expect(texts(nobody!, ".mailbox-actions > *")).toEqual(["Don't send"]);
		inThread!.querySelector<HTMLButtonElement>(".mailbox-actions .is-send")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-draft")).not.toBeNull());
		const draft = main.querySelector<HTMLElement>(".mailbox-draft")!;
		expect(texts(draft, ".mail-file-name")).toEqual(["offer.pdf", "prices.pdf.exe"]);
		expect(texts(draft, ".mail-file-facts")).toEqual(["PDF · 2.0 KB · sales", "EXE · 9 B · sales"]);
		expect(texts(draft, ".mail-file-warning")).toHaveLength(1);
		expect(draft.querySelector<HTMLElement>("[data-folder-path]")?.dataset.folderVersion).toBe(id(5));
		expect(texts(draft, ".mailbox-draft-actions button")).toEqual(["Send", "Don't send"]);
		const answer = vi
			.spyOn(f.api, "answerActionReview")
			.mockRejectedValue(
				new CloudRpcError("qorpera_answer_action_review", { code: "55000", message: "Look again." }, 400),
			);
		button(draft, "Send")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-draft .mailbox-error")?.textContent).toBe("Look again."),
		);
		expect(answer.mock.calls[0]!.slice(2)).toEqual([
			"allow_once",
			undefined,
			{ sponsorBindingId: id(881), sponsorVersion: 1 },
			[id(5), id(6)],
		]);
	});

	it("says which address nobody answers, and gives it to an agent there", async () => {
		const { main, manage } = await mailbox((mail) => {
			mail.addresses = [{ ...ADDRESS, hookId: id(950), status: "active", handledBy: [], routines: [] }];
			mail.threads = [summary(1)];
		});
		const line = () => main.querySelector<HTMLElement>(".mailbox-nobody-answers");
		await vi.waitFor(() => expect(line()?.textContent).toContain("No agent answers hello@acme.example."));
		line()!.querySelector<HTMLButtonElement>(".mailbox-answerer")!.click();
		menuRow("Bo").click();
		await vi.waitFor(() => expect(manage.routines!.save).toHaveBeenCalledTimes(1));
		expect(vi.mocked(manage.routines!.save).mock.calls[0]?.[0]).toMatchObject({
			staffAgentId: bo.id,
			trigger: { kind: "listener", source: "event", hookId: id(950) },
		});
		await vi.waitFor(() => expect(line()).toBeNull());
	});

	it("keeps the focus on the choice when it is refused in the inbox", async () => {
		const { main, manage } = await mailbox((mail) => {
			mail.addresses = [{ ...ADDRESS, hookId: id(950), status: "active", handledBy: [], routines: [] }];
			mail.threads = [summary(1)];
		});
		vi.mocked(manage.routines!.save).mockRejectedValueOnce(new Error("The company is paused."));
		const chip = () => main.querySelector<HTMLButtonElement>(".mailbox-nobody-answers .mailbox-answerer")!;
		await vi.waitFor(() => expect(chip()).not.toBeNull());
		chip().focus();
		chip().click();
		menuRow("Bo").click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-nobody-answers .mailbox-error")?.textContent).toBe(
				"The company is paused.",
			),
		);
		expect(chip().disabled).toBe(false);
		expect(document.activeElement).toBe(chip());
	});

	it("says nothing of an address that is paused, brought in from Google or answered", async () => {
		const { main } = await mailbox((mail) => {
			const free = { ...ADDRESS, status: "active", handledBy: [], routines: [] };
			mail.addresses = [
				{ ...ADDRESS, hookId: id(950), status: "active" },
				{ ...free, address: "old@acme.example", hookId: id(951), status: "paused" },
				{
					...free,
					address: "ada@gmail.example",
					hookId: id(952),
					kind: "google",
					google: { state: "live", broughtIn: 3, total: 3, capped: false, lastWeek: 1 },
				},
			];
			mail.threads = [summary(1)];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(main.querySelector(".mailbox-nobody-answers")).toBeNull();
	});

	it("tells a member who cannot choose, without the choice", async () => {
		const { main, manage } = await mailbox((mail) => {
			mail.addresses = [{ ...ADDRESS, hookId: id(950), status: "active", handledBy: [], routines: [] }];
		}, "viewer");
		await vi.waitFor(() => expect(main.querySelector(".mailbox-nobody-answers")).not.toBeNull());
		expect(main.querySelector(".mailbox-nobody-answers button")).toBeNull();
		expect(manage.hooks.list).not.toHaveBeenCalled();
		expect(main.querySelector(".mailbox-empty h1")?.textContent).toBe("No mail yet");
	});

	it("narrows the lines to what the search finds, and says when nothing does", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { snippet: "About the cake" }), summary(2), summary(3, { fromName: "Mette Holm" })];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));
		const search = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
		// What the words find is read from its top, wherever the list was left.
		const list = () => main.querySelector<HTMLElement>(".mailbox-scroll")!;
		scrolledTo(list(), 60);
		type(search, "cake");
		expect(texts(main, ".mailbox-row .mailbox-subject")).toEqual(["Subject 1"]);
		expect(list().scrollTop).toBe(0);
		type(search, "mette");
		expect(texts(main, ".mailbox-row .mailbox-subject")).toEqual(["Subject 3"]);
		// The field keeps its words and the focus when the page draws again.
		const field = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
		field.focus();
		type(field, "nothing like it");
		expect(main.querySelector<HTMLInputElement>(".mailbox-search input")?.value).toBe("nothing like it");
		expect(document.activeElement).toBe(main.querySelector(".mailbox-search input"));
		expect(main.querySelector(".mailbox-none")?.textContent).toBe("No mail matches.");
	});

	it("shows account mail only as account mail for its site, and who used the account", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [
				summary(1, {
					subject: undefined,
					account: { site: "wolt.example", lastUsedBy: ada.id, lastUsedAt: at(5) },
					state: "handled",
				}),
			];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-who")?.textContent).toBe("Account mail");
		expect(texts(lines(main)[0]!, ".mailbox-line > span")).toEqual(["wolt.example", " — Ada used the account"]);
	});

	it("says the address is ready while nothing has arrived, and that there is none when the company has none", async () => {
		const { main } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-empty h1")).not.toBeNull());
		expect(main.querySelector(".mailbox-empty h1")?.textContent).toBe("hello@acme.example is ready");
		expect(main.querySelector(".mailbox-empty p")?.textContent).toBe(
			"Nothing has arrived yet. Ada answers what comes in.",
		);
		const none = await mailbox((mail) => {
			mail.addresses = [];
		});
		await vi.waitFor(() =>
			expect(none.main.querySelector(".mailbox-empty h1")?.textContent).toBe("The company has no email address yet"),
		);
		// An owner makes the first address right here; the mail is read again, and the page opens.
		expect(none.main.querySelector(".mailbox-tabs")).toBeNull();
		await vi.waitFor(() => expect(button(none.main, "Add mailbox")).toBeDefined());
		button(none.main, "Add mailbox")!.click();
		const form = none.main.querySelector<HTMLFormElement>("#hook-form-mailbox")!;
		expect([...form.querySelectorAll("input")].map((field) => field.getAttribute("aria-label"))).toEqual([
			"Mailbox name",
			"The company's part of the address",
		]);
		const answers = () => none.main.querySelector<HTMLButtonElement>("[data-focus-key='add-answerer']")!;
		const picked = () => answers().querySelector(".mailbox-writer-name")?.textContent;
		expect(picked()).toBe("Choose who answers");
		answers().click();
		expect(texts(openMenu()!.el, ".context-menu-label")).toEqual(["Nobody", "Co-Founder", "Ada", "Bo"]);
		menuRow("Bo").click();
		expect(picked()).toBe("Bo");
		expect(document.activeElement).toBe(answers());
		// How Bo answers it is in his chip's menu, beside it: the member's words go into his routine.
		const panel = openHow(answers(), "Tell Bo how to answer");
		expect(panel.querySelector(".mailbox-how-title")?.textContent).toBe("How Bo answers");
		expect(document.activeElement).toBe(panel.querySelector("textarea"));
		type(panel.querySelector("textarea")!, "Answer in Danish.\nSign as the Acme team.");
		button(panel, "Save")!.click();
		expect(openMenu()).toBeUndefined();
		answers().click();
		expect(texts(openMenu()!.el, ".context-menu-label").at(-1)).toBe("How Bo answers");
		openMenu()!.close();
		type(none.main.querySelector('input[aria-label="Mailbox name"]')!, "hello");
		type(none.main.querySelector(`input[aria-label="The company's part of the address"]`)!, "acme");
		await vi.waitFor(() => expect(none.main.querySelector(".hook-handle-check")?.textContent).toBe("Free"));
		none.fake.addresses = [{ ...ADDRESS, address: "hello.acme@acme.example", handledBy: [], routines: [] }];
		none.main.querySelector<HTMLFormElement>("#hook-form-mailbox")!.requestSubmit();
		await vi.waitFor(() =>
			expect(none.manage.hooks.createMailbox).toHaveBeenCalledWith("hello.acme", "hello.acme", expect.anything()),
		);
		await vi.waitFor(() => expect(none.main.querySelector(".mailbox-tabs")).not.toBeNull());
		// The new address goes to the agent picked: a routine of Bo's that starts on its mail.
		await vi.waitFor(() => expect(none.manage.routines!.save).toHaveBeenCalledTimes(1));
		expect(vi.mocked(none.manage.routines!.save).mock.calls[0]?.[0]).toMatchObject({
			staffAgentId: bo.id,
			title: "Answer email to hello.acme@acme.example",
			prompt: expect.stringMatching(
				/^Read each email that arrives at hello\.acme@acme\.example[\s\S]*\n\n## How to answer\n\nAnswer in Danish\.\nSign as the Acme team\.$/,
			),
			trigger: { kind: "listener", source: "event", hookId: id(950), only: ["mail.received"] },
		});
		await vi.waitFor(() =>
			expect(none.main.querySelector(".mailbox-toast")?.textContent).toBe("Bo answers hello.acme@acme.example"),
		);
		// Nothing of them stands on the page: they are in Bo's menu.
		expect(none.main.querySelector(".mailbox-how-panel, textarea")).toBeNull();
	});
});

describe("a thread", () => {
	it("folds the older messages to one line, opens the newest, and lets its waiting send be sent", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting", messages: 2 })];
			mail.waiting = [waitingItem(id(901))];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(3, { text: "We would like lunch for 40." }),
					{
						kind: "sent",
						mailId: id(700),
						fromAddress: ADDRESS.address,
						to: ["sender1@outside.example"],
						cc: [],
						subject: "Re: Subject 1",
						text: "Gladly. Plates too?",
						status: "sent",
						at: at(2),
						staffAgent: { staffAgentId: ada.id, name: "Ada" },
						attachments: [],
					},
				],
				more: false,
				waiting: [waitingSend(id(901))],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelectorAll(".mailbox-message")).toHaveLength(2));
		expect(calls(fake, "qorpera_member_mail_thread").at(-1)).toMatchObject({ p_thread: thread(1) });
		const [first, second] = main.querySelectorAll<HTMLElement>(".mailbox-message");
		expect(first!.classList.contains("is-folded")).toBe(true);
		expect(first!.querySelector(".mailbox-snippet")?.textContent).toBe("We would like lunch for 40.");
		expect(second!.querySelector(".mailbox-text-body")?.textContent).toBe("Gladly. Plates too?");
		expect(second!.querySelector(".mailbox-status")?.textContent).toBe("Sent");
		// A folded message opens; a received one says it came from outside.
		first!.querySelector<HTMLButtonElement>(".mailbox-fold")!.click();
		const opened = main.querySelector<HTMLElement>(".mailbox-message")!;
		expect(opened.classList.contains("is-folded")).toBe(false);
		expect(opened.querySelector(".mailbox-text-body")?.getAttribute("title")).toBe("From outside the company");
		// The send that waits, with its answers.
		const draft = main.querySelector<HTMLElement>(".mailbox-draft")!;
		expect(draft.querySelector("strong")?.textContent).toBe("Ada wants to send this");
		expect(draft.querySelector(".mailbox-text-body")?.textContent).toBe("Paid today.");
		expect(texts(draft, ".mailbox-draft-actions button")).toEqual(["Send", "Don't send"]);
		// Back to the Inbox.
		button(main, "Back to Inbox")!.click();
		expect(main.querySelector(".mailbox-thread")).toBeNull();
	});

	it("shows an account thread's mail only as who used the account, with nothing to answer", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: undefined, account: { site: "wolt.example" }, state: "handled" })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						subject: undefined,
						text: undefined,
						account: { site: "wolt.example", lastUsedBy: ada.id, lastUsedAt: at(5) },
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-message.is-account")).not.toBeNull());
		expect(main.querySelector(".mailbox-thread-head h1")?.textContent).toBe("Account mail · wolt.example");
		expect(main.querySelector(".mailbox-message.is-account")?.textContent).toContain("Ada used the account");
		expect(main.querySelector(".mailbox-text-body")).toBeNull();
		expect(main.querySelector(".mailbox-answers")).toBeNull();
	});
});

/** The answer being written at the foot of the open thread. */
const reply = (main: HTMLElement) => main.querySelector<HTMLFormElement>(".mailbox-reply-box")!;
/** Opens the list's first thread once its answers show. */
async function openFirst(main: HTMLElement): Promise<void> {
	await vi.waitFor(() => expect(lines(main)).not.toHaveLength(0));
	lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
	await vi.waitFor(() => expect(button(main, "Reply")).toBeDefined());
}
/** Opens the list's first thread, starts a reply and gives it to the agent `name` with `words`. */
async function answerAs(main: HTMLElement, name: string, words: string): Promise<void> {
	await openFirst(main);
	button(main, "Reply")!.click();
	reply(main).querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
	menuRow(name).click();
	type(reply(main).querySelector("textarea")!, words);
	reply(main).requestSubmit();
}

describe("answering in a thread", () => {
	// Jonas, 12 Nov 2026: "you should get similar answer/reply buttons as in the real gmail/outlook app, not the
	// chatcomposer to tell other agents what to reply".
	it("replies as the member themself, in the thread, to who sent the email", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1)];
		});
		await openFirst(main);
		// Under the messages: the answers a mail app has, and no line to an agent. The email went to the company alone,
		// so there is nobody else to reply to.
		expect(texts(main, ".mailbox-answers button")).toEqual(["Reply", "Forward"]);
		expect(main.querySelector(".mailbox-composer")).toBeNull();
		button(main, "Reply")!.click();
		// The answer opens in their place: to the sender, written by the member, from the thread's address.
		expect(main.querySelector(".mailbox-answers")).toBeNull();
		expect(reply(main).getAttribute("aria-label")).toBe("Reply");
		expect(texts(reply(main), ".mailbox-chip-text")).toEqual(["sender1@outside.example"]);
		expect(reply(main).querySelector(".mailbox-writer-name")?.textContent).toBe("You");
		expect(main.querySelector(".mailbox-reply > .person-avatar")).not.toBeNull();
		expect(reply(main).querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		expect(document.activeElement).toBe(reply(main).querySelector("textarea"));
		expect(reply(main).querySelector("textarea")?.placeholder).toBe("Write your reply");
		// With no text it is held, and says why.
		reply(main).requestSubmit();
		expect(reply(main).querySelector(".mailbox-write-error")?.textContent).toBe("The email needs its text");
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		type(reply(main).querySelector("textarea")!, "Yes, Friday works.\n");
		expect(reply(main).querySelector(".mailbox-write-error")).toBeNull();
		reply(main).requestSubmit();
		expect(button(reply(main), "Sending")?.disabled).toBe(true);
		expect(button(reply(main), "Discard")?.disabled).toBe(true);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).toBeNull());
		// One email, as an answer to the message: the cloud puts it in the thread.
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([
			{
				p_environment_id: profileA.environmentId,
				p_request: {
					sendId: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
					from: "hello@acme.example",
					to: ["sender1@outside.example"],
					subject: "Re: Subject 1",
					text: "Yes, Friday works.",
					replyTo: { kind: "received", id: "delivery-1" },
				},
			},
		]);
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your reply is on its way");
		// It stands in the thread as the member's own, and the answers are back under it, with the keyboard on Reply.
		await vi.waitFor(() => expect(main.querySelectorAll(".mailbox-message")).toHaveLength(2));
		const sent = [...main.querySelectorAll<HTMLElement>(".mailbox-message")].at(-1)!;
		expect(sent.querySelector(".mailbox-from strong")?.textContent).toBe("You");
		expect(sent.querySelector(".mailbox-text-body")?.textContent).toBe("Yes, Friday works.");
		expect(sent.querySelector(".mailbox-status")?.textContent).toBe("Sending");
		expect(document.activeElement).toBe(button(main, "Reply"));
	});

	it("replies to all: everyone else the email went to, the company's own addresses left out", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: "Re: Lunch" })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						subject: "Re: Lunch",
						to: ["Hello <hello@acme.example>", "Bo Berg <bo@outside.example>", "SENDER1@outside.example"],
						cc: ["carla@outside.example", "hello+orders@acme.example", "undisclosed-recipients:;"],
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		expect(texts(main, ".mailbox-answers button")).toEqual(["Reply", "Reply all", "Forward"]);
		button(main, "Reply all")!.click();
		expect(reply(main).getAttribute("aria-label")).toBe("Reply all");
		const rows = [...reply(main).querySelectorAll<HTMLElement>(".mailbox-write-to")];
		expect(rows.map((row) => row.querySelector(".mailbox-write-label")?.textContent)).toEqual(["To", "Cc"]);
		expect(texts(rows[0]!, ".mailbox-chip-text")).toEqual(["sender1@outside.example", "bo@outside.example"]);
		expect(texts(rows[1]!, ".mailbox-chip-text")).toEqual(["carla@outside.example"]);
		// One more copy, typed and left in the field: it goes with the chips.
		type(rows[1]!.querySelector("input")!, "dan@outside.example");
		type(reply(main).querySelector("textarea")!, "See you all there.");
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).toBeNull());
		// The subject says "Re:" once.
		expect(calls(fake, "qorpera_send_member_mail").map((call) => call.p_request)).toEqual([
			expect.objectContaining({
				to: ["sender1@outside.example", "bo@outside.example"],
				cc: ["carla@outside.example", "dan@outside.example"],
				subject: "Re: Lunch",
				text: "See you all there.",
				replyTo: { kind: "received", id: "delivery-1" },
			}),
		]);
		// The member's own email is now the thread's newest: a reply to it follows it up, to who it went to.
		await vi.waitFor(() => expect(button(main, "Reply")).toBeDefined());
		button(main, "Reply")!.click();
		expect(texts(reply(main), ".mailbox-chip-text")).toEqual(["sender1@outside.example", "bo@outside.example"]);
		type(reply(main).querySelector("textarea")!, "One more thing.");
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(calls(fake, "qorpera_send_member_mail")).toHaveLength(2));
		expect(calls(fake, "qorpera_send_member_mail")[1]?.p_request).toMatchObject({
			to: ["sender1@outside.example", "bo@outside.example"],
			subject: "Re: Lunch",
			replyTo: { kind: "sent", id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
		});
		expect(calls(fake, "qorpera_send_member_mail")[1]?.p_request).not.toHaveProperty("cc");
	});

	// Review of #1716, round 1: an email from an address nobody reads got its answer there.
	it("answers where the email asks its answers to go, in both modes, and its sender when it asks nowhere else", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1), summary(2)];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						fromAddress: "no-reply@vendor.example",
						// A name beside the address, the company's own address, and the same address again.
						replyTo: ["Support <support@vendor.example>", "hello@acme.example", "SUPPORT@vendor.example"],
						to: [ADDRESS.address, "bo@outside.example", "support@vendor.example"],
						cc: ["no-reply@vendor.example"],
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		button(main, "Reply")!.click();
		expect(texts(reply(main), ".mailbox-chip-text")).toEqual(["support@vendor.example"]);
		button(reply(main), "Discard")!.click();
		// To all: where it asks first, then everyone else it went to; its sender has only the copy it had.
		button(main, "Reply all")!.click();
		const rows = [...reply(main).querySelectorAll<HTMLElement>(".mailbox-write-to")];
		expect(texts(rows[0]!, ".mailbox-chip-text")).toEqual(["support@vendor.example", "bo@outside.example"]);
		expect(texts(rows[1]!, ".mailbox-chip-text")).toEqual(["no-reply@vendor.example"]);
		// An email that asks for nowhere else is answered to its sender.
		button(main, "Back to Inbox")!.click();
		lines(main)[1]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Reply")).toBeDefined());
		button(main, "Reply")!.click();
		expect(texts(reply(main), ".mailbox-chip-text")).toEqual(["sender2@outside.example"]);
	});

	// Review of #1716, round 1: with the thread's mailbox paused, the answer left from another one, and a retry after a
	// lost answer was a new email.
	it("sends an answer from its thread's address, whatever happens to that address meanwhile", async () => {
		const orders = { ...ADDRESS, address: "orders@acme.example", handledBy: [], routines: [] };
		const { main, fake, controller } = await mailbox((mail) => {
			// The thread's own mailbox is paused from the start, and another one is in use.
			mail.addresses = [orders, { ...ADDRESS, status: "paused" }];
			mail.threads = [summary(1)];
		});
		await openFirst(main);
		button(main, "Reply")!.click();
		expect(reply(main).querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		type(reply(main).querySelector("textarea")!, "Yes.");
		// The cloud refuses a paused mailbox, and says so: no other address stands in.
		fake.sendError = { message: "The mailbox is paused; resume it to send from it", code: "0A000" };
		reply(main).requestSubmit();
		await vi.waitFor(() =>
			expect(reply(main).querySelector(".mailbox-write-error")?.textContent).toBe(
				"The mailbox is paused; resume it to send from it",
			),
		);
		// It is resumed, and then removed from what the page knows: the answer is still the same email, from the same
		// address, under the same send id.
		const mail = controller.store.get().mail!;
		controller.store.set({
			mail: { ...mail, addresses: mail.addresses.filter((each) => each.address === orders.address) },
		});
		expect(reply(main).querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		fake.sendError = undefined;
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).toBeNull());
		const requests = calls(fake, "qorpera_send_member_mail").map(
			(call) => call.p_request as { sendId: string; from: string },
		);
		expect(requests.map((request) => request.from)).toEqual(["hello@acme.example", "hello@acme.example"]);
		expect(requests[1]?.sendId).toBe(requests[0]?.sendId);
	});

	it("forwards a message as a new email of the member's own, its text under their words", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1)];
		});
		await openFirst(main);
		button(main, "Forward")!.click();
		expect(reply(main).getAttribute("aria-label")).toBe("Forward");
		// Nobody has it yet, so the keyboard is on who it goes to; an agent sends no email on, so it has no Writer chip.
		expect(texts(reply(main), ".mailbox-chip-text")).toEqual([]);
		expect(document.activeElement).toBe(reply(main).querySelector("[data-focus-key='reply-to']"));
		expect(reply(main).querySelector(".mailbox-writer")).toBeNull();
		const text = reply(main).querySelector("textarea")!;
		expect(text.value.split("\n").slice(0, 8)).toEqual([
			"",
			"",
			"---------- Forwarded message ----------",
			"From: Sender 1 <sender1@outside.example>",
			expect.stringMatching(/^Date: .+/),
			"Subject: Subject 1",
			"To: hello@acme.example",
			"",
		]);
		expect(text.value.endsWith("Hello from sender 1.")).toBe(true);
		reply(main).requestSubmit();
		expect(reply(main).querySelector(".mailbox-write-error")?.textContent).toBe("Add who the email goes to");
		type(reply(main).querySelector<HTMLInputElement>("[data-focus-key='reply-to']")!, "boss@outside.example ");
		type(text, `For you.${text.value}`);
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).toBeNull());
		const [request] = calls(fake, "qorpera_send_member_mail").map(
			(call) => call.p_request as Record<string, unknown>,
		);
		expect(request).toMatchObject({ to: ["boss@outside.example"], subject: "Fwd: Subject 1" });
		expect(request).not.toHaveProperty("replyTo");
		expect(String(request?.text).startsWith("For you.\n\n---------- Forwarded message ----------\n")).toBe(true);
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your email is on its way");
	});

	it("gives a reply to an agent from its Writer chip, quoting the email's subject and sender", async () => {
		const { main, controller, fake } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: "Invoice 42", fromName: "Jane", state: "handled" })];
		});
		const open = vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await openFirst(main);
		button(main, "Reply")!.click();
		reply(main).querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
		menuRow("Ada").click();
		// The agent answers whoever it finds right: the answer keeps its text alone, and says who writes it.
		expect(reply(main).querySelector(".mailbox-writer-name")?.textContent).toBe("Ada");
		expect(main.querySelector(".mailbox-reply > .figure")).not.toBeNull();
		expect(reply(main).querySelector(".mailbox-write-to")).toBeNull();
		expect(reply(main).querySelector("textarea")?.placeholder).toBe("What should it say?");
		expect(reply(main).querySelector(".mailbox-write-foot .mailbox-muted")?.textContent).toBe(
			"Ada writes and sends it",
		);
		type(reply(main).querySelector("textarea")!, "Say we pay on Friday.");
		expect(button(reply(main), "Ask Ada to write it")?.type).toBe("submit");
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: ada.id }));
		const draft = "Please answer the email «Invoice 42» from «Jane»: Say we pay on Friday.";
		expect(send).toHaveBeenCalledWith(session.sessionId, draft);
		const quote = (words: string) => ({
			start: draft.indexOf(words),
			end: draft.indexOf(words) + words.length,
			source: "mail",
			ref: thread(1),
		});
		expect(controller.draftQuotes(session.sessionId)).toEqual([quote("Invoice 42"), quote("Jane")]);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Ada is writing it"));
		// The member sent no email themself, and the answer has left the thread's foot.
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		expect(main.querySelector(".mailbox-reply")).toBeNull();
		expect(texts(main, ".mailbox-answers button")).toEqual(["Reply", "Forward"]);
	});

	it("leaves a note that can't go from here waiting in the agent's thread", async () => {
		const { main, controller } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "handled" })];
		});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(false);
		// Something is drafted there already: the note is added after it, and nothing is sent from here.
		controller.conversation(session.sessionId).set({ draft: "Earlier words" });
		await answerAs(main, "Ada", "Answer kindly.");
		await vi.waitFor(() => expect(location.hash).toBe(`#/c/${profileA.profileId}/staff/${ada.id}`));
		expect(send).not.toHaveBeenCalled();
		expect(controller.conversation(session.sessionId).get().draft).toContain("Answer kindly.");
	});

	it("leaves a note waiting in the agent's thread while its draft answers a line there", async () => {
		// The note goes the way an app's note goes (app/tell-agent.ts): a send would put the line in front of it.
		const { main, controller } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "handled" })];
		});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		controller.conversation(session.sessionId).set({ answering: "Who first?" });
		await answerAs(main, "Ada", "Answer kindly.");
		await vi.waitFor(() => expect(location.hash).toBe(`#/c/${profileA.profileId}/staff/${ada.id}`));
		expect(send).not.toHaveBeenCalled();
		const waiting = controller.conversation(session.sessionId).get();
		expect([waiting.answering, waiting.draft?.includes("Answer kindly.")]).toEqual(["Who first?", true]);
	});

	it("keeps an answer with its thread while the member reads elsewhere, until it is sent or let go", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1), summary(2)];
		});
		await openFirst(main);
		button(main, "Reply")!.click();
		type(reply(main).querySelector("textarea")!, "Half an answer");
		// Another thread has no answer of its own.
		button(main, "Back to Inbox")!.click();
		lines(main)[1]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Reply")).toBeDefined());
		expect(main.querySelector(".mailbox-reply")).toBeNull();
		// Back in the first, it is as it was left.
		button(main, "Back to Inbox")!.click();
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).not.toBeNull());
		expect(reply(main).querySelector("textarea")?.value).toBe("Half an answer");
		// The bin lets it go: the answers are back, with the keyboard on the one it was.
		button(reply(main), "Discard")!.click();
		expect(main.querySelector(".mailbox-reply")).toBeNull();
		expect(document.activeElement).toBe(button(main, "Reply"));
		button(main, "Reply")!.click();
		expect(reply(main).querySelector("textarea")?.value).toBe("");
	});

	it("keeps an answer the cloud did not take, back in its thread, and sends it again as the same email", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1)];
		});
		await openFirst(main);
		button(main, "Reply")!.click();
		type(reply(main).querySelector("textarea")!, "Yes.");
		let release = () => {};
		fake.sendHold = new Promise((resolve) => {
			release = resolve;
		});
		fake.sendError = { message: "The mailbox is paused; resume it to send from it", code: "0A000" };
		reply(main).requestSubmit();
		// The member goes back to the Inbox while it is on its way; refused, it is in front of them again.
		button(main, "Back to Inbox")!.click();
		expect(main.querySelector(".mailbox-thread")).toBeNull();
		release();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-write-error")?.textContent).toBe(
				"The mailbox is paused; resume it to send from it",
			),
		);
		expect(reply(main).querySelector("textarea")?.value).toBe("Yes.");
		expect(document.activeElement).toBe(button(reply(main), "Send"));
		// Sent again as it stands it is the same email; changed, it is a new one.
		fake.sendHold = undefined;
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(calls(fake, "qorpera_send_member_mail")).toHaveLength(2));
		await vi.waitFor(() => expect(button(reply(main), "Send")?.disabled).toBe(false));
		type(reply(main).querySelector("textarea")!, "Yes, gladly.");
		fake.sendError = undefined;
		reply(main).requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-reply")).toBeNull());
		const ids = calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { sendId: string }).sendId);
		expect(ids[1]).toBe(ids[0]);
		expect(ids[2]).not.toBe(ids[0]);
	});
});

describe("Sent, Addresses and Write", () => {
	it("lists in Sent the threads the company wrote last, from the threads call's own filter", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1), summary(2, { direction: "sent", state: "handled", snippet: "Done." })];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		tab(main, "Sent");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(calls(fake, "qorpera_member_mail_threads").at(-1)).toMatchObject({
			p_request: { direction: "sent" },
		});
		expect(lines(main)[0]!.querySelector(".mailbox-who")?.textContent).toBe("To:Sender 2");
		expect(main.querySelector(".mailbox-tab[aria-selected='true']")?.textContent).toBe("Sent");
	});

	// Jonas, 12 Nov 2026: "don't like the UX of giving an agent an email - should be more intuitive".
	it("lists each address once with who answers it, and gives it to an agent or takes it from one in one step", async () => {
		const { main, controller, manage } = await mailbox(() => {});
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		// One line an address: its name, who answers it on a chip, how much came, and its buttons.
		await vi.waitFor(() => expect(main.querySelectorAll(".hook-card")).toHaveLength(1));
		const card = () => main.querySelector<HTMLElement>(".hook-card")!;
		const chip = () => card().querySelector<HTMLButtonElement>(".mailbox-answerer")!;
		const named = () => chip().querySelector(".mailbox-writer-name")?.textContent;
		const said = () => card().querySelector(".mailbox-address-agent > .mailbox-muted")?.textContent;
		const toast = () => main.querySelector(".mailbox-toast")?.textContent;
		const press = (name: string) => {
			chip().click();
			menuRow(name).click();
		};
		expect(card().querySelector(".settings-copy strong")?.textContent).toBe("hello@acme.example");
		expect(main.querySelector(".mailbox-address")).toBeNull();
		expect([said(), named()]).toEqual(["Answered by", "Ada"]);
		// The line says who answers it, and no more: no count, and no state while it is active.
		expect(card().querySelector(".mailbox-week, .hook-state")).toBeNull();
		expect(texts(card(), ".connection-actions button")).toEqual(["Pause", "Remove"]);
		// The chip opens the agents, each one a box to tick: those who answer it are ticked. Under them, how each one that
		// answers it answers.
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		chip().click();
		expect(texts(openMenu()!.el, ".context-menu-label")).toEqual([
			"Co-Founder",
			"Ada",
			"Bo",
			"Tell Ada how to answer",
		]);
		expect(menuRow("Ada").getAttribute("role")).toBe("menuitemcheckbox");
		expect(menuRow("Ada").getAttribute("aria-checked")).toBe("true");
		expect(menuRow("Bo").getAttribute("aria-checked")).toBe("false");
		menuRow("Bo").click();
		// While it is on its way the chip names the agents as they will be, and waits.
		expect([said(), named()]).toEqual(["Setting it up", "Ada and Bo"]);
		expect(chip().disabled).toBe(true);
		await vi.waitFor(() => expect(toast()).toBe("Bo answers hello@acme.example too"));
		// Bo got a routine of his own that starts on the address's mail: the member's own save, on their model account.
		// Ada's answering did not change, and no word went to the Co-Founder.
		expect(vi.mocked(manage.routines!.save).mock.calls).toEqual([
			[
				{
					clientRoutineId: expect.stringMatching(/^[0-9a-f-]{36}$/),
					staffAgentId: bo.id,
					title: "Answer email to hello@acme.example",
					prompt: expect.stringContaining("Read each email that arrives at hello@acme.example"),
					trigger: {
						id: "file",
						kind: "listener",
						source: "event",
						hookId: id(950),
						only: ["mail.received"],
						timeZone: expect.any(String),
						replyPolicy: "optional",
					},
					effort: "low",
				},
				expect.objectContaining({ connectionId: id(880) }),
				expect.any(String),
			],
		]);
		expect(manage.routines!.setEnabled).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect([said(), named()]).toEqual(["Answered by", "Ada and Bo"]);
		expect(chip().disabled).toBe(false);
		expect(document.activeElement).toBe(chip());
		// Nothing about how Bo answers stands on the page: it is in the chip's menu, under each agent who answers.
		expect(card().querySelector("textarea")).toBeNull();
		chip().click();
		expect(texts(openMenu()!.el, ".context-menu-label").slice(3)).toEqual([
			"Tell Ada how to answer",
			"Tell Bo how to answer",
		]);
		openMenu()!.close();
		// Ada's tick off: her routine stops, and Bo answers alone.
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		expect(vi.mocked(manage.routines!.setEnabled).mock.calls).toEqual([
			[expect.objectContaining({ routineId: id(801) }), undefined, false, expect.any(String)],
		]);
		expect(named()).toBe("Bo");
		// On again: she takes up the routine she had, and no second one is made.
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example too"));
		expect(manage.routines!.save).toHaveBeenCalledTimes(1);
		expect(vi.mocked(manage.routines!.setEnabled).mock.calls.at(-1)).toEqual([
			expect.objectContaining({ routineId: id(801) }),
			expect.objectContaining({ connectionId: id(880) }),
			true,
			expect.any(String),
		]);
		expect(named()).toBe("Ada and Bo");
		// Both off: nobody answers it, and the chip asks again.
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		press("Bo");
		await vi.waitFor(() => expect(toast()).toBe("Bo no longer answers hello@acme.example"));
		expect([said(), named()]).toEqual([undefined, "Choose who answers"]);
		expect(chip().classList.contains("is-current")).toBe(false);
		// The first agent on an address answers it alone.
		press("Co-Founder");
		await vi.waitFor(() => expect(toast()).toBe("Co-Founder answers hello@acme.example"));
		// The company's addresses are made, paused and removed here, and Digital Post connected. Add mailbox comes first,
		// above the list, with Digital Post's pill beside it; its card opens under them.
		expect(button(main, "Add mailbox")).toBeDefined();
		expect(main.querySelector(".mailbox-addresses .mailbox-manage [data-hooks='mailbox']")).not.toBeNull();
		expect(main.querySelector(".mailbox-addresses .mailbox-manage [data-hooks='webhook']")).toBeNull();
		const section = main.querySelector<HTMLElement>("[data-hooks='mailbox']")!;
		expect(section.firstElementChild?.classList.contains("connection-add-area")).toBe(true);
		expect(texts(section.querySelector(".connection-add-row")!, "button")).toEqual(["Add mailbox", "Digital Post"]);
		expect(main.querySelector(".mailbox-addresses .digital-post")).toBeNull();
		button(main, "Digital Post")!.click();
		await vi.waitFor(() => expect(main.querySelector(".connection-add-area.is-top > .digital-post")).not.toBeNull());
		expect(button(main, "Digital Post")!.getAttribute("aria-expanded")).toBe("true");
		button(main, "Digital Post")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-addresses .digital-post")).toBeNull());
	});

	it("keeps how each agent answers in its chip's menu, and saves the member's words into the agent's routine", async () => {
		const { main, manage, routines } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelectorAll(".hook-card")).toHaveLength(1));
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const toast = () => main.querySelector(".mailbox-toast")?.textContent;
		const field = () => howPanel()!.querySelector("textarea")!;
		const save = vi.mocked(manage.routines!.save);
		const base = "Read each email that arrives at hello@acme.example and handle it for the company.";
		// Ada answers it with no words of the member's yet: her row asks for some, and its panel reads her routine's file.
		let panel = openHow(chip(), "Tell Ada how to answer");
		expect(document.activeElement).toBe(field());
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(manage.routines!.open).toHaveBeenCalledWith(expect.objectContaining({ routineId: id(801) }));
		expect(field().value).toBe("");
		type(field(), "  Answer in Danish, short and warm.  ");
		button(panel, "Save")!.click();
		await vi.waitFor(() => expect(toast()).toBe("Saved how Ada answers hello@acme.example"));
		expect(howPanel()).toBeNull();
		// Her routine's file is changed, on the member's own model account: its instructions get the words under their
		// own heading, the same in every language, and how it runs stays as it was.
		expect(save.mock.calls).toEqual([
			[
				{
					clientRoutineId: id(801),
					staffAgentId: ada.id,
					title: expect.any(String),
					prompt: `${base}\n\n## How to answer\n\nAnswer in Danish, short and warm.`,
					trigger: {
						id: "file",
						kind: "listener",
						source: "event",
						hookId: id(950),
						only: ["mail.received"],
						timeZone: "UTC",
						replyPolicy: "optional",
					},
					effort: "low",
					opened: expect.objectContaining({ routineId: id(801) }),
				},
				expect.objectContaining({ connectionId: id(880) }),
				expect.any(String),
			],
		]);
		expect(routines.listening.filter((routine) => routine.status === "active")).toHaveLength(1);
		// Nothing of them stands on the page. Her row says she has words now, and its panel opens on them.
		expect(main.querySelector(".mailbox-addresses textarea")).toBeNull();
		chip().click();
		await vi.waitFor(() => expect(texts(openMenu()!.el, ".context-menu-label").at(-1)).toBe("How Ada answers"));
		openMenu()!.close();
		panel = openHow(chip(), "How Ada answers");
		await vi.waitFor(() => expect(field().value).toBe("Answer in Danish, short and warm."));
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		type(field(), "Answer in English.");
		field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		expect(save.mock.calls.at(-1)?.[0].prompt).toBe(`${base}\n\n## How to answer\n\nAnswer in English.`);
		await vi.waitFor(() => expect(howPanel()).toBeNull());
		// Cancel lets a change go.
		panel = openHow(chip(), "How Ada answers");
		await vi.waitFor(() => expect(field().value).toBe("Answer in English."));
		type(field(), "Something else");
		button(panel, "Cancel")!.click();
		expect(howPanel()).toBeNull();
		expect(save).toHaveBeenCalledTimes(2);
		// Emptied, the words leave the routine.
		panel = openHow(chip(), "How Ada answers");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		type(field(), "");
		button(panel, "Save")!.click();
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example without your instructions now"));
		expect(save.mock.calls.at(-1)?.[0].prompt).toBe(base);
	});

	it("keeps the words typed on how an agent answers when the menu closes without Save, until Save or Cancel", async () => {
		const { main, manage, routines } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const field = () => howPanel()!.querySelector("textarea")!;
		let panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		type(field(), "Answer in Danish.");
		// The menu closes as the window is left: the words wait for the panel to open again.
		window.dispatchEvent(new Event("blur"));
		expect(howPanel()).toBeNull();
		panel = openHow(chip(), "Tell Ada how to answer");
		expect(field().value).toBe("Answer in Danish.");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(field().value).toBe("Answer in Danish.");
		// Another member changes how Ada answers meanwhile, while the words wait: the panel says so, the member's words
		// kept, and nothing is saved until a Save puts them in its place.
		window.dispatchEvent(new Event("blur"));
		routines.listening[0]!.prompt += "\n\n## How to answer\n\nTheirs.";
		panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() =>
			expect(panel.querySelector(".mailbox-error")?.textContent).toBe(
				"How Ada answers was changed meanwhile. Save again to put your words in its place.",
			),
		);
		expect(field().value).toBe("Answer in Danish.");
		expect(manage.routines!.save).not.toHaveBeenCalled();
		// Said once: opened again on the same file, it is not said again.
		window.dispatchEvent(new Event("blur"));
		panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(panel.querySelector<HTMLElement>(".mailbox-error")?.hidden).toBe(true);
		expect(field().value).toBe("Answer in Danish.");
		// Cancel lets them go: the panel opens on the routine's words again.
		button(panel, "Cancel")!.click();
		// (The menu's row goes by the routines as last read; the panel reads the file as it opens.)
		panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(field().value).toBe("Theirs.");
		// Saved, they are the routine's, and no draft is left.
		type(field(), "Answer in English.");
		button(panel, "Save")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Saved how Ada answers hello@acme.example"),
		);
		vi.mocked(manage.routines!.open).mockClear();
		panel = openHow(chip(), "How Ada answers");
		await vi.waitFor(() => expect(manage.routines!.open).toHaveBeenCalled());
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(field().value).toBe("Answer in English.");
		openMenu()!.close();
		// The Add form's words are kept the same way.
		button(main, "Add mailbox")!.click();
		const answers = () => main.querySelector<HTMLButtonElement>("[data-focus-key='add-answerer']")!;
		answers().click();
		menuRow("Bo").click();
		panel = openHow(answers(), "Tell Bo how to answer");
		type(field(), "Answer orders.");
		window.dispatchEvent(new Event("blur"));
		expect(openHow(answers(), "Tell Bo how to answer").querySelector("textarea")?.value).toBe("Answer orders.");
	});

	it("finds a change made to how an agent answers while its panel was open, and writes nothing over it", async () => {
		const { main, manage, routines } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const field = () => howPanel()!.querySelector("textarea")!;
		const save = vi.mocked(manage.routines!.save);
		const panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		// Another member gives her words meanwhile: the save meets the change in her file, and is not written.
		routines.listening[0]!.prompt += "\n\n## How to answer\n\nTheirs.";
		save.mockRejectedValueOnce(new WebRoutineChangedError("This routine's file has changed."));
		type(field(), "Mine.");
		button(panel, "Save")!.click();
		await vi.waitFor(() =>
			expect(panel.querySelector(".mailbox-error")?.textContent).toBe(
				"How Ada answers was changed meanwhile. Save again to put your words in its place.",
			),
		);
		expect(field().value).toBe("Mine.");
		const [first] = save.mock.calls;
		expect(first![0].opened?.file.instructions).not.toContain("Theirs.");
		// A second Save puts the member's words in their place, from the file as it is now, as a save of its own.
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		button(panel, "Save")!.click();
		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		const second = save.mock.calls[1]!;
		expect(second[0].opened?.file.instructions).toContain("Theirs.");
		expect(second[0].prompt).toBe(
			"Read each email that arrives at hello@acme.example and handle it for the company.\n\n## How to answer\n\nMine.",
		);
		expect(second[2]).not.toBe(first![2]);
		await vi.waitFor(() => expect(howPanel()).toBeNull());
	});

	it("sends a save of how an agent answers again as it was after a failure, the words kept", async () => {
		const { main, manage } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const field = () => howPanel()!.querySelector("textarea")!;
		const save = vi.mocked(manage.routines!.save);
		const panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		save.mockRejectedValueOnce(new Error("The routine could not be saved."));
		type(field(), "Answer in Danish.");
		button(panel, "Save")!.click();
		await vi.waitFor(() =>
			expect(panel.querySelector(".mailbox-error")?.textContent).toBe("The routine could not be saved."),
		);
		expect(field().value).toBe("Answer in Danish.");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		// Another try is the same save: a request whose answer was lost goes again as it was.
		button(panel, "Save")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Saved how Ada answers hello@acme.example"),
		);
		expect(save.mock.calls[1]![2]).toBe(save.mock.calls[0]![2]);
	});

	it("says before a save when another member's model account pays for how an agent answers", async () => {
		const { main, manage } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(manage.routines!.list).toHaveBeenCalled());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const note = () => howPanel()!.querySelector<HTMLElement>(".mailbox-how-note")!;
		const payer = vi.mocked(manage.routines!.payer);
		payer.mockResolvedValue({ payer: "member", payerUserId: "someone-else" } as WebRoutinePayer);
		let panel = openHow(chip(), "Tell Ada how to answer");
		await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
		expect(payer).toHaveBeenCalledWith(id(801));
		expect([note().hidden, note().textContent]).toEqual([
			false,
			"Ada answers on another member's model account now. Saving moves it to yours.",
		]);
		openMenu()!.close();
		// The company's account, or the member's own, is not moved: nothing is said.
		for (const paying of [
			{ payer: "company", payerUserId: null },
			{ payer: "member", payerUserId: userA.id },
		]) {
			payer.mockResolvedValue(paying as WebRoutinePayer);
			panel = openHow(chip(), "Tell Ada how to answer");
			await vi.waitFor(() => expect(button(panel, "Save")!.disabled).toBe(false));
			expect(note().hidden).toBe(true);
			openMenu()!.close();
		}
	});

	it("keeps the words from the Add form when the new address could not be given to its agent", async () => {
		const none = await mailbox((mail) => {
			mail.addresses = [];
		});
		await vi.waitFor(() => expect(button(none.main, "Add mailbox")).toBeDefined());
		button(none.main, "Add mailbox")!.click();
		const answers = () => none.main.querySelector<HTMLButtonElement>("[data-focus-key='add-answerer']")!;
		answers().click();
		menuRow("Bo").click();
		const panel = openHow(answers(), "Tell Bo how to answer");
		type(panel.querySelector("textarea")!, "Answer in Danish.");
		button(panel, "Save")!.click();
		type(none.main.querySelector('input[aria-label="Mailbox name"]')!, "hello");
		type(none.main.querySelector(`input[aria-label="The company's part of the address"]`)!, "acme");
		none.fake.addresses = [{ ...ADDRESS, address: "hello.acme@acme.example", handledBy: [], routines: [] }];
		const save = vi.mocked(none.manage.routines!.save);
		save.mockRejectedValueOnce(new Error("The company is paused."));
		none.main.querySelector<HTMLFormElement>("#hook-form-mailbox")!.requestSubmit();
		await vi.waitFor(() => expect(none.main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(none.main, "Addresses");
		const card = () => none.main.querySelector<HTMLElement>(".hook-card")!;
		await vi.waitFor(() =>
			expect(card().querySelector(".mailbox-error")?.textContent).toBe("The company is paused."),
		);
		// Given to Bo again, the address takes the words with it.
		card().querySelector<HTMLButtonElement>(".mailbox-answerer")!.click();
		menuRow("Bo").click();
		await vi.waitFor(() =>
			expect(none.main.querySelector(".mailbox-toast")?.textContent).toBe("Bo answers hello.acme@acme.example"),
		);
		expect(
			save.mock.calls.map((call) => call[0].prompt.endsWith("\n\n## How to answer\n\nAnswer in Danish.")),
		).toEqual([true, true]);
	});

	// Review of #1719, rounds 1 and 2: a handover in steps could stop half way. One agent's answering is one thing now,
	// and what the cloud holds after decides what is said.
	it("says why an address could not be given to an agent, and goes by what the cloud holds when an answer is lost", async () => {
		const { main, manage, routines } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelector(".hook-card")).not.toBeNull());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const named = () => chip().querySelector(".mailbox-writer-name")?.textContent;
		const said = () => main.querySelector(".hook-card .mailbox-error")?.textContent;
		const toast = () => main.querySelector(".mailbox-toast")?.textContent;
		const press = (name: string) => {
			chip().click();
			menuRow(name).click();
		};
		const lost =
			<A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
			async (...args: A): Promise<R> => {
				await call(...args);
				throw new Error("Failed to fetch");
			};
		const save = vi.mocked(manage.routines!.save);
		const setEnabled = vi.mocked(manage.routines!.setEnabled);
		const list = vi.mocked(manage.routines!.list);
		expect(named()).toBe("Ada");
		// None of the member's model accounts can pay for work that starts on its own: nothing is written.
		vi.mocked(manage.accounts!).mockResolvedValueOnce({ ...connections, connections: [] });
		press("Bo");
		await vi.waitFor(() =>
			expect(said()).toBe(
				"An agent answers email by itself on one of your own model accounts, and none of yours can pay for that. Connect one in Settings → AI subscriptions.",
			),
		);
		expect(save).not.toHaveBeenCalled();
		expect(named()).toBe("Ada");
		expect(toast()).toBeUndefined();
		// The save is refused: its reason is said.
		save.mockRejectedValueOnce(new Error("The company is paused."));
		press("Bo");
		await vi.waitFor(() => expect(said()).toBe("The company is paused."));
		expect(named()).toBe("Ada");
		// The save goes, but the routine is not at work after it: Bo is not said to answer.
		routines.cloud.saved = (made) => {
			made.status = "paused";
		};
		press("Bo");
		await vi.waitFor(() =>
			expect(said()).toBe("Bo's routine for this address did not start. Bo's routines say why."),
		);
		expect(named()).toBe("Ada");
		expect(toast()).toBeUndefined();
		routines.cloud.saved = () => {};
		// Nothing of this touched Ada's routine.
		expect(setEnabled).not.toHaveBeenCalled();
		// An answer that is lost: Bo's routine was taken up again in the cloud, though the page heard nothing. What the
		// cloud holds decides, and the next thing said is true.
		setEnabled.mockImplementationOnce(lost(setEnabled.getMockImplementation()!));
		press("Bo");
		await vi.waitFor(() => expect(toast()).toBe("Bo answers hello@acme.example too"));
		expect(said()).toBeUndefined();
		expect(named()).toBe("Ada and Bo");
		// The same for a stop whose answer is lost.
		setEnabled.mockImplementationOnce(lost(setEnabled.getMockImplementation()!));
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		expect(said()).toBeUndefined();
		expect(named()).toBe("Bo");
		// The cloud cannot be read after a stop: the page says so and claims nothing; the line is as the mail says.
		list.mockImplementationOnce(list.getMockImplementation()!).mockRejectedValueOnce(new Error("Failed to fetch"));
		press("Bo");
		await vi.waitFor(() =>
			expect(said()).toBe("Qorpera can't be reached right now. Check your connection and try again."),
		);
		expect(named()).toBe("Choose who answers");
	});

	// Review of #1719, round 1: a routine taken up again may stay paused, waiting for a login.
	it("gives the agent a new routine when the one it had stays paused, and never says it answers before it does", async () => {
		const { main, manage, routines } = await mailbox((mail) => {
			mail.addresses = [{ ...ADDRESS, handledBy: [], routines: [] }];
		});
		// Ada answered the address once: her routine is paused, and waits for a login only its own page moves.
		routines.listening.push({
			routineId: id(801),
			clientRoutineId: id(801),
			title: "Morning mail",
			staffAgentId: ada.id,
			status: "paused",
			updatedAt: routines.stamp(),
			prompt: "Read the morning mail.",
			triggers: [{ id: "file", kind: "listener", source: "event", hookId: id(950), timeZone: "UTC" }],
		} as WebRoutine);
		routines.cloud.stuck.add(id(801));
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelector(".hook-card")).not.toBeNull());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		chip().click();
		menuRow("Ada").click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Ada answers hello@acme.example"),
		);
		// The old routine was tried first and stayed paused; the new one is hers, and at work.
		expect(vi.mocked(manage.routines!.setEnabled).mock.calls).toEqual([
			[
				expect.objectContaining({ routineId: id(801) }),
				expect.objectContaining({ connectionId: id(880) }),
				true,
				expect.any(String),
			],
		]);
		expect(manage.routines!.save).toHaveBeenCalledTimes(1);
		expect(routines.listening.map((routine) => [routine.staffAgentId, routine.status])).toEqual([
			[ada.id, "paused"],
			[ada.id, "active"],
		]);
		expect(chip().querySelector(".mailbox-writer-name")?.textContent).toBe("Ada");
	});

	it("keeps one routine when another member gives the address to the same agent at the same moment", async () => {
		const theirs = (n: number, updatedAt: string) =>
			({
				routineId: id(n),
				clientRoutineId: id(n),
				title: "Answer email to hello@acme.example",
				staffAgentId: ada.id,
				status: "active",
				updatedAt,
				prompt: "Read each email that arrives at hello@acme.example and handle it for the company.",
				triggers: [{ id: "file", kind: "listener", source: "event", hookId: id(950), timeZone: "UTC" }],
			}) as WebRoutine;
		const { main, manage, routines } = await mailbox((mail) => {
			mail.addresses = [{ ...ADDRESS, handledBy: [], routines: [] }];
		});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelector(".hook-card")).not.toBeNull());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const toast = () => main.querySelector(".mailbox-toast")?.textContent;
		const press = (name: string) => {
			chip().click();
			menuRow(name).click();
		};
		const stops = () => vi.mocked(manage.routines!.setEnabled).mock.calls.map((call) => [call[0].routineId, call[2]]);
		const atWork = () =>
			routines.listening.filter((routine) => routine.status === "active").map((routine) => routine.routineId);
		// The other member's save is the later one: it stays, and this page's own routine stops. Ada answers once.
		routines.cloud.saved = () => {
			routines.listening.push(theirs(990, routines.stamp()));
		};
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example"));
		expect(stops()).toEqual([[id(700), false]]);
		expect(atWork()).toEqual([id(990)]);
		expect(main.querySelector(".hook-card .mailbox-error")).toBeNull();
		// Off, then the other way round: the other member's save is the earlier one, so this page's stays and theirs
		// stops. Ada's routine from before stays paused when it is taken up, so she gets a new one here.
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		vi.mocked(manage.routines!.setEnabled).mockClear();
		routines.cloud.stuck.add(id(700)).add(id(990));
		routines.cloud.saved = (made) => {
			routines.listening.push(theirs(991, new Date(Date.parse(made.updatedAt) - 500).toISOString()));
		};
		// The stop of theirs commits, but its answer is lost: it is tried once more, and the routines are read again.
		const setEnabled = vi.mocked(manage.routines!.setEnabled);
		const change = setEnabled.getMockImplementation()!;
		setEnabled.mockImplementationOnce(change).mockImplementationOnce(async (...args) => {
			await change(...args);
			throw new Error("Failed to fetch");
		});
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example"));
		expect(stops()).toEqual([
			[id(990), true],
			[id(991), false],
			[id(991), false],
		]);
		expect(atWork()).toEqual([id(702)]);
		expect(main.querySelector(".hook-card .mailbox-error")).toBeNull();
		// Review of #1719, round 3: a stop of the other member's routine that fails was passed over. Off and on once
		// more; this time theirs can't be stopped, on either try. Ada has two routines at work: the line says so, and
		// what puts it right.
		press("Ada");
		await vi.waitFor(() => expect(atWork()).toEqual([]));
		setEnabled.mockClear();
		routines.cloud.stuck.add(id(702)).add(id(991));
		routines.cloud.saved = (made) => {
			routines.listening.push(theirs(992, new Date(Date.parse(made.updatedAt) - 500).toISOString()));
		};
		setEnabled
			.mockImplementationOnce(change)
			.mockRejectedValueOnce(new Error("Failed to fetch"))
			.mockRejectedValueOnce(new Error("Failed to fetch"));
		press("Ada");
		await vi.waitFor(() =>
			expect(main.querySelector(".hook-card .mailbox-error")?.textContent).toBe(
				"Ada has more than one routine for this address at work, and wakes more than once for an email. Take Ada off the address and give it to Ada again.",
			),
		);
		expect(stops()).toEqual([
			[id(702), true],
			[id(992), false],
			[id(992), false],
		]);
		expect(atWork()).toEqual([id(704), id(992)]);
		expect(chip().querySelector(".mailbox-writer-name")?.textContent).toBe("Ada");
		// Off stops them both, and on again takes up one.
		press("Ada");
		await vi.waitFor(() => expect(atWork()).toEqual([]));
		expect(main.querySelector(".hook-card .mailbox-error")).toBeNull();
		routines.cloud.stuck.clear();
		press("Ada");
		await vi.waitFor(() => expect(atWork()).toHaveLength(1));
	});

	// Review of #1719, round 3: after a change the line showed what the addresses said before it, when they could not
	// be read again or an older read answered late.
	it("goes by what the routines said while the addresses can't be read, and lets no older read undo a change", async () => {
		const { main, f, fake, manage } = await mailbox(() => {});
		// The addresses' read: down, or the next one held back and answering with what it read when it began.
		const rpc = f.cloud.rpc as unknown as Mock;
		const read = rpc.getMockImplementation()!;
		let down = false;
		let hold: Promise<void> | null = null;
		rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
			if (fn === "qorpera_member_mail_addresses" && down) throw new Error("Failed to fetch");
			if (fn === "qorpera_member_mail_addresses" && hold) {
				const [wait, before] = [hold, fake.addresses];
				hold = null;
				await wait;
				return before;
			}
			return read(fn, args);
		});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelector(".hook-card")).not.toBeNull());
		const chip = () => main.querySelector<HTMLButtonElement>(".hook-card .mailbox-answerer")!;
		const named = () => chip().querySelector(".mailbox-writer-name")?.textContent;
		const toast = () => main.querySelector(".mailbox-toast")?.textContent;
		const press = (name: string) => {
			chip().click();
			menuRow(name).click();
		};
		expect(named()).toBe("Ada");
		// The addresses can't be read after Ada is taken off: the line goes by the routines, and her tick is off.
		down = true;
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		expect(named()).toBe("Choose who answers");
		chip().click();
		expect(menuRow("Ada").getAttribute("aria-checked")).toBe("false");
		// So a press on her gives the address back, and does not take it from her again.
		menuRow("Ada").click();
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example"));
		expect(vi.mocked(manage.routines!.setEnabled).mock.calls.map((call) => call[2])).toEqual([false, true]);
		expect(named()).toBe("Ada");
		// The addresses are read again with the next change, and the line is theirs once more.
		down = false;
		press("Bo");
		await vi.waitFor(() => expect(toast()).toBe("Bo answers hello@acme.example too"));
		expect(named()).toBe("Ada and Bo");
		// A read begun before a change answers after it, with what it read then: it is let go.
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		window.dispatchEvent(new Event("focus"));
		await vi.waitFor(() => expect(hold).toBeNull());
		press("Bo");
		await vi.waitFor(() => expect(toast()).toBe("Bo no longer answers hello@acme.example"));
		expect(named()).toBe("Ada");
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(named()).toBe("Ada");
		// Review of #1719, round 4: both at once. A read begun before Ada is taken off answers after it, and the read
		// after the change fails: the older read is still let go, and the line goes by the routines.
		hold = new Promise((resolve) => {
			release = resolve;
		});
		window.dispatchEvent(new Event("focus"));
		await vi.waitFor(() => expect(hold).toBeNull());
		down = true;
		press("Ada");
		await vi.waitFor(() => expect(toast()).toBe("Ada no longer answers hello@acme.example"));
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(named()).toBe("Choose who answers");
		chip().click();
		expect(menuRow("Ada").getAttribute("aria-checked")).toBe("false");
		menuRow("Ada").click();
		await vi.waitFor(() => expect(toast()).toBe("Ada answers hello@acme.example"));
		expect(vi.mocked(manage.routines!.setEnabled).mock.calls.at(-1)?.[2]).toBe(true);
		expect(named()).toBe("Ada");
	});

	it("builds the address cards again for a company opened again, and in a new time zone or language", async () => {
		const { f, main, controller, manage } = await mailbox(() => {});
		await vi.waitFor(() => expect(main.querySelector(".mailbox-tabs")).not.toBeNull());
		tab(main, "Addresses");
		await vi.waitFor(() => expect(button(main, "Add mailbox")).toBeDefined());
		const first = main.querySelector(".mailbox-manage .hooks");
		// The company is left and opened again: a new controller for the same company, the old one stopped.
		const again = new CompanyController(f.api, profileA, userA.id);
		cleanup.push(() => again.stop());
		again.store.set(controller.store.get());
		controller.stop();
		renderMailbox(main, again, "mailbox", { manage: () => manage });
		await vi.waitFor(() => expect(button(main, "Add mailbox")).toBeDefined());
		expect(main.querySelector(".mailbox-manage .hooks")).not.toBe(first);
		expect(manage.hooks.list).toHaveBeenCalledTimes(2);
		// A new time zone builds them again, so their times are in it.
		const before = main.querySelector(".mailbox-manage .hooks");
		setTimeZonePreference("Asia/Tokyo");
		cleanup.push(() => setTimeZonePreference("system"));
		renderMailbox(main, again, "mailbox", { manage: () => manage });
		await vi.waitFor(() => expect(button(main, "Add mailbox")).toBeDefined());
		expect(main.querySelector(".mailbox-manage .hooks")).not.toBe(before);
		// A new language builds them again in it.
		setLanguagePreference("da");
		cleanup.push(() => setLanguagePreference("system"));
		renderMailbox(main, again, "mailbox", { manage: () => manage });
		await vi.waitFor(() => expect(button(main, "Tilføj postkasse")).toBeDefined());
	});

	// Jonas, 10 Nov 2026: "It should have no agent owning it by default when the user clicks write manually - that
	// indicates he is writing it until an agent is assigned".
	it("starts a new email as the member's own, and asks the agent picked from the Writer chip to write it", async () => {
		const { main, controller, fake } = await mailbox(() => {});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const chip = () => panel().querySelector<HTMLButtonElement>(".mailbox-writer")!;
		const writer = () => chip().querySelector(".mailbox-writer-name")?.textContent;
		// Nobody has it yet: one chip, the member's own. The email is theirs to write and send, from the company's
		// address.
		expect(panel().querySelectorAll(".mailbox-pick")).toHaveLength(1);
		expect(writer()).toBe("You");
		expect(chip().querySelector(".person-avatar")).not.toBeNull();
		expect(chip().classList.contains("is-current")).toBe(false);
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		expect(texts(panel(), ".mailbox-write-label")).toEqual(["Writer", "To", "Subject"]);
		expect(panel().querySelector("textarea")!.placeholder).toBe("Write your email");
		expect(button(panel(), "Send")).toBeDefined();
		expect(panel().querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		// A name typed before the agent is picked is not cut at its space: it stays the name it was typed as.
		type(panel().querySelector("input")!, "Nordlys Energi");
		expect(panel().querySelector(".mailbox-chip")).toBeNull();
		type(panel().querySelector("textarea")!, "Ask when the new price starts.");
		chip().click();
		expect(send).not.toHaveBeenCalled();
		const menu = openMenu()!;
		expect(texts(menu.el, ".context-menu-label")).toEqual(["You", "Co-Founder", "Ada", "Bo"]);
		// Each row starts with its writer's picture; the one who has the email ends in the check.
		expect(texts(menu.el, "[aria-checked='true'] .context-menu-label")).toEqual(["You"]);
		expect(menuRow("You").firstElementChild?.classList.contains("person-avatar")).toBe(true);
		expect(menuRow("You").lastElementChild?.classList.contains("icon")).toBe(true);
		expect(menuRow("Ada").firstElementChild?.classList.contains("figure")).toBe(true);
		expect(menuRow("Ada").lastElementChild?.classList.contains("context-menu-label")).toBe(true);
		expect(chip().getAttribute("aria-expanded")).toBe("true");
		menuRow("Ada").click();
		expect(openMenu()).toBeUndefined();
		expect(writer()).toBe("Ada");
		expect(chip().classList.contains("is-current")).toBe(true);
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		expect(panel().querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		expect(panel().querySelector("textarea")!.placeholder).toBe("What should it say?");
		// An agent writes the subject itself. Who it goes to is as the member left it: the name still typed, in the same
		// field, which now says it takes a name too.
		expect(texts(panel(), ".mailbox-write-label")).toEqual(["Writer", "To"]);
		expect(panel().querySelector(".mailbox-chip")).toBeNull();
		expect(panel().querySelector("input")!.value).toBe("Nordlys Energi");
		expect(panel().querySelector("input")!.placeholder).toBe("Name or email address");
		expect(document.activeElement).toBe(chip());
		expect(button(panel(), "Ask Ada to write it")).toBeDefined();
		panel().requestSubmit();
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(
				session.sessionId,
				"Please write an email to Nordlys Energi from hello@acme.example: Ask when the new price starts.",
			),
		);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Ada is writing it");
		// The agent sends it: nothing went as the member's own email.
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		// The next email is nobody's again.
		button(main, "Write")!.click();
		expect(writer()).toBe("You");
	});

	// Jonas, 10 Nov 2026: "is it selecting/locking any recievers when i type the mail of the person I want to email".
	it("turns each address typed for the member's own email into a chip, and marks one that is no address", async () => {
		const { main } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		// The keyboard starts in the field, which says what it takes until it has a chip.
		expect(document.activeElement).toBe(to());
		expect(to().placeholder).toBe("Email address");
		// The space after an address ends it, and so does a comma or a semicolon; what stands after is still being
		// typed.
		type(to(), "anna@outside.example ");
		expect(chips()).toEqual(["anna@outside.example"]);
		expect(to().value).toBe("");
		expect(to().placeholder).toBe("");
		type(to(), "bo@outside.example,carl@outside.");
		expect(chips()).toEqual(["anna@outside.example", "bo@outside.example"]);
		expect(to().value).toBe("carl@outside.");
		// Enter ends one too, and sends nothing.
		type(to(), "carl@outside.example");
		const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		to().dispatchEvent(enter);
		expect(enter.defaultPrevented).toBe(true);
		expect(chips()).toEqual(["anna@outside.example", "bo@outside.example", "carl@outside.example"]);
		expect(panel().querySelector(".mailbox-write-error")).toBeNull();
		// The same address twice is one chip.
		type(to(), "ANNA@outside.example;");
		expect(chips()).toHaveLength(3);
		// A name's space ends nothing: its next word follows. Ended by a comma it is one chip, which is no email
		// address: it is marked, and says so.
		type(to(), "Nordlys Energi");
		expect(chips()).toHaveLength(3);
		expect(to().value).toBe("Nordlys Energi");
		type(to(), "Nordlys Energi,");
		expect(chips()).toHaveLength(4);
		expect(to().value).toBe("");
		const wrong = () => panel().querySelector<HTMLElement>(".mailbox-chip.is-invalid")!;
		expect(wrong().querySelector(".mailbox-chip-text")?.textContent).toBe("Nordlys Energi");
		expect(wrong().title).toBe("Not an email address");
		expect(panel().querySelectorAll(".mailbox-chip.is-invalid")).toHaveLength(1);
		// Backspace in the empty field takes the last chip away.
		to().dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
		expect(chips()).toEqual(["anna@outside.example", "bo@outside.example", "carl@outside.example"]);
		// Leaving the field ends what is typed too. A chip's own button takes that chip, and the field has the keyboard.
		type(to(), "jonas@gmaill");
		panel().querySelector("textarea")!.focus();
		await vi.waitFor(() => expect(chips()).toHaveLength(4));
		expect(to().value).toBe("");
		expect(wrong().querySelector(".mailbox-chip-text")?.textContent).toBe("jonas@gmaill");
		button(panel(), "Remove jonas@gmaill")!.click();
		expect(document.activeElement).toBe(to());
		button(panel(), "Remove bo@outside.example")!.click();
		expect(chips()).toEqual(["anna@outside.example", "carl@outside.example"]);
		expect(document.activeElement).toBe(to());
		// A pasted list becomes a chip for each of its entries; the name beside an address is left out.
		const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
			clipboardData: { getData: () => "Dan Holm <dan@outside.example>; mailto:eva@outside.example" },
		});
		to().dispatchEvent(paste);
		expect(paste.defaultPrevented).toBe(true);
		expect(chips()).toEqual([
			"anna@outside.example",
			"carl@outside.example",
			"dan@outside.example",
			"eva@outside.example",
		]);
		// Shut and opened again, the email is as it was left.
		main.querySelector<HTMLButtonElement>(".mailbox-write-head .mailbox-icon")!.click();
		button(main, "Write")!.click();
		expect(chips()).toHaveLength(4);
	});

	it("makes a chip of every entry of a pasted list, and marks the ones that are no address", async () => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		/** Pastes `text` into the field, and says whether the page took it (else the field does, as typing). */
		const paste = (text: string) => {
			const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
				clipboardData: { getData: () => text },
			});
			to().dispatchEvent(event);
			return event.defaultPrevented;
		};
		// An entry that is no address is not dropped beside one that is: it is a chip that says so, and it holds the
		// email back.
		expect(paste("anna@example.com, bo@gmaill")).toBe(true);
		expect(chips()).toEqual(["anna@example.com", "bo@gmaill"]);
		expect(texts(panel(), ".mailbox-chip.is-invalid .mailbox-chip-text")).toEqual(["bo@gmaill"]);
		expect(to().value).toBe("");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		expect(panel().querySelector(".mailbox-write-error")?.textContent).toBe("bo@gmaill is not an email address");
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		button(panel(), "Remove bo@gmaill")!.click();
		// A name written beside its address is left out, with a comma of its own too; a line is an entry.
		expect(paste('"Holm, Dan" <dan@outside.example>\nEva Berg\teva@outside.example')).toBe(true);
		expect(chips()).toEqual(["anna@example.com", "dan@outside.example", "eva@outside.example"]);
		// A piece of an address, or a name alone, is typed on as the field takes it.
		expect(paste("gmaill")).toBe(false);
		expect(paste("Nordlys Energi")).toBe(false);
		expect(chips()).toHaveLength(3);
		// Pasted onto what is typed, the two are read as one.
		type(to(), "carl@");
		to().setSelectionRange(5, 5);
		expect(paste("outside.example")).toBe(true);
		expect(chips()).toEqual([
			"anna@example.com",
			"dan@outside.example",
			"eva@outside.example",
			"carl@outside.example",
		]);
		expect(to().value).toBe("");
	});

	it("sends an entry to the address it points at alone, whatever the name beside it says", async () => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		const paste = (text: string) =>
			to().dispatchEvent(
				Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
					clipboardData: { getData: () => text },
				}),
			);
		const give = (name: string) => {
			panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
			menuRow(name).click();
		};
		// A name that is an address itself is still the name: nobody at it gets the email.
		paste('"old@example.com" <new@example.com>');
		expect(chips()).toEqual(["new@example.com"]);
		// So with no quotes around it, and with a remark in round brackets; an entry that points at what is no address is
		// kept whole, and says so.
		paste("was@example.com <anna@example.com>, bo@example.com (before: bo@old.example), Carl <carl@gmaill>");
		expect(chips()).toEqual(["new@example.com", "anna@example.com", "bo@example.com", "Carl <carl@gmaill>"]);
		expect(texts(panel(), ".mailbox-chip.is-invalid .mailbox-chip-text")).toEqual(["Carl <carl@gmaill>"]);
		button(panel(), "Remove Carl <carl@gmaill>")!.click();
		// Typed, an entry is read the same way.
		type(to(), '"dan@old.example" <dan@example.com>,');
		expect(chips()).toEqual(["new@example.com", "anna@example.com", "bo@example.com", "dan@example.com"]);
		expect(to().value).toBe("");
		// And so is one typed while an agent has the email; back with the member, the chips are as they were made.
		give("Ada");
		type(to(), "eva@old.example <eva@example.com>,");
		give("You");
		const all = ["new@example.com", "anna@example.com", "bo@example.com", "dan@example.com", "eva@example.com"];
		expect(chips()).toEqual(all);
		expect(to().value).toBe("");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { to: string[] }).to)).toEqual([
			all,
		]);
	});

	// Review of #1650, round 3: an address in a quoted name, or in a remark with a comma, got the email too.
	it.each([
		["typed", '"Former <old@example.com>" <new@example.com>'],
		["typed while an agent had it", '"Former <old@example.com>" <new@example.com>'],
		["pasted", "New <new@example.com> (formerly, old@example.com)"],
	])("never sends to an address that stands in a quoted name or a remark (%s)", async (how, entry) => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const give = (name: string) => {
			panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
			menuRow(name).click();
		};
		if (how === "pasted") {
			to().dispatchEvent(
				Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
					clipboardData: { getData: () => entry },
				}),
			);
		} else {
			if (how !== "typed") give("Ada");
			type(to(), entry);
			to().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			if (how !== "typed") give("You");
		}
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["new@example.com"]);
		expect(to().value).toBe("");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { to: string[] }).to)).toEqual([
			["new@example.com"],
		]);
	});

	it("reads a quoted name and a remark whole, and marks an entry that does not say who it goes to", async () => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		const wrong = () => texts(panel(), ".mailbox-chip.is-invalid .mailbox-chip-text");
		const enter = () =>
			to().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		/** Pastes `text` into the field, and says whether the page took it (else the field does, as typing). */
		const paste = (text: string) =>
			!to().dispatchEvent(
				Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
					clipboardData: { getData: () => text },
				}),
			);
		// The comma in a quoted name ends nothing, also while the name is still open.
		type(to(), '"Holm,');
		expect(chips()).toEqual([]);
		expect(to().value).toBe('"Holm,');
		type(to(), '"Holm, Anna" <anna@example.com>,');
		expect(chips()).toEqual(["anna@example.com"]);
		expect(to().value).toBe("");
		// A typed remark is kept beside its address, whole: it is nobody, and it says so.
		type(to(), "bo@example.com (formerly old@example.com ),");
		expect(chips()).toEqual(["anna@example.com", "bo@example.com", "(formerly old@example.com )"]);
		expect(wrong()).toEqual(["(formerly old@example.com )"]);
		button(panel(), "Remove (formerly old@example.com )")!.click();
		// A quote left open runs to the end: what stands in it is no entry of its own. And the space after an address
		// ends it only while nothing after it has a mark, which may make that address the name.
		type(to(), 'carl@example.com "Former <old@example.com>, more@example.com');
		expect(chips()).toHaveLength(2);
		expect(to().value).toBe('carl@example.com "Former <old@example.com>, more@example.com');
		enter();
		expect(chips()).toEqual([
			"anna@example.com",
			"bo@example.com",
			"carl@example.com",
			'"Former <old@example.com>, more@example.com',
		]);
		expect(wrong()).toEqual(['"Former <old@example.com>, more@example.com']);
		button(panel(), 'Remove "Former <old@example.com>, more@example.com')!.click();
		type(to(), "was@example.com <dan@example.com>");
		expect(chips()).toHaveLength(3);
		enter();
		expect(chips()).toEqual(["anna@example.com", "bo@example.com", "carl@example.com", "dan@example.com"]);
		// Pasted, a remark holds its remarks and its commas, and a quoted name its semicolon and an open bracket.
		expect(
			paste(
				'eva@example.com (was (until 2024, old@example.com) there); "Holm; Finn (old@example.com" <finn@example.com>',
			),
		).toBe(true);
		expect(chips().slice(4)).toEqual(["eva@example.com", "finn@example.com"]);
		// A quoted text is a name also when it is all of its entry, and so is a remark: each is kept as it stands, and
		// says it is no address, whatever it holds.
		expect(paste('"gry@example.com","hans@example.com"')).toBe(true);
		expect(chips().slice(6)).toEqual(['"gry@example.com"', '"hans@example.com"']);
		expect(wrong()).toEqual(['"gry@example.com"', '"hans@example.com"']);
		button(panel(), 'Remove "gry@example.com"')!.click();
		button(panel(), 'Remove "hans@example.com"')!.click();
		type(to(), '"old@example.com"');
		enter();
		expect(wrong()).toEqual(['"old@example.com"']);
		button(panel(), 'Remove "old@example.com"')!.click();
		expect(paste("ida@example.com, (old@example.com)")).toBe(true);
		expect(chips().slice(6)).toEqual(["ida@example.com", "(old@example.com)"]);
		expect(wrong()).toEqual(["(old@example.com)"]);
		button(panel(), "Remove (old@example.com)")!.click();
		// An entry that points at two addresses, or has one more after the one it points at, does not say who it goes
		// to: it is one marked chip, as it stands, and none of its addresses is a recipient.
		expect(paste("Former <old@example.com> <new@example.com>")).toBe(false);
		type(to(), "Former <old@example.com> <new@example.com>, Jon <jon@example.com> old@example.com,");
		expect(wrong()).toEqual(["Former <old@example.com> <new@example.com>", "Jon <jon@example.com> old@example.com"]);
		expect(to().value).toBe("");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		expect(panel().querySelector(".mailbox-write-error")?.textContent).toBe(
			"Former <old@example.com> <new@example.com> is not an email address",
		);
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		button(panel(), "Remove Former <old@example.com> <new@example.com>")!.click();
		button(panel(), "Remove Jon <jon@example.com> old@example.com")!.click();
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { to: string[] }).to)).toEqual([
			[
				"anna@example.com",
				"bo@example.com",
				"carl@example.com",
				"dan@example.com",
				"eva@example.com",
				"finn@example.com",
				"ida@example.com",
			],
		]);
	});

	// Review of #1650, round 4: taken back from an agent, a quoted address stood alone in the field and got the email.
	it("leaves who the email goes to as it stands when its writer changes, so what is no address stays so", async () => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		const wrong = () => texts(panel(), ".mailbox-chip.is-invalid .mailbox-chip-text");
		const said = () => panel().querySelector(".mailbox-write-error")?.textContent;
		const sends = () => calls(fake, "qorpera_send_member_mail");
		const enter = () =>
			to().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		const give = (name: string) => {
			panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
			menuRow(name).click();
		};
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		// Typed while an agent has it and not yet ended, it is still typed when the member takes the email back, whole:
		// the quoted address is not left alone in the field for the next reading.
		give("Ada");
		type(to(), '"old@example.com" new@example.com');
		expect(chips()).toEqual([]);
		give("You");
		expect(chips()).toEqual([]);
		expect(to().value).toBe('"old@example.com" new@example.com');
		// Send reads it as it was typed: the quoted text is a name, no address, and holds the email back.
		panel().requestSubmit();
		expect(said()).toBe('"old@example.com" is not an email address');
		expect(chips()).toEqual(['"old@example.com"', "new@example.com"]);
		expect(wrong()).toEqual(['"old@example.com"']);
		expect(to().value).toBe("");
		expect(sends()).toEqual([]);
		// A chip is never read again. An agent takes it as a name, so there it is not marked; back with the member it is
		// what it was, and still holds the email back.
		give("Ada");
		expect(chips()).toEqual(['"old@example.com"', "new@example.com"]);
		expect(wrong()).toEqual([]);
		give("You");
		expect(chips()).toEqual(['"old@example.com"', "new@example.com"]);
		expect(wrong()).toEqual(['"old@example.com"']);
		expect(to().value).toBe("");
		panel().requestSubmit();
		expect(said()).toBe('"old@example.com" is not an email address');
		expect(sends()).toEqual([]);
		// Nor are two chips put together: one after the other these would read as a quoted name and the address it
		// points at.
		type(to(), '"a');
		enter();
		type(to(), 'b " <older@example.com>');
		enter();
		give("Ada");
		give("You");
		expect(chips()).toEqual(['"old@example.com"', "new@example.com", '"a', 'b " <older@example.com>']);
		expect(wrong()).toEqual(['"old@example.com"', '"a', 'b " <older@example.com>']);
		expect(to().value).toBe("");
		panel().requestSubmit();
		expect(sends()).toEqual([]);
		// With those taken away it goes, to the one address.
		for (const name of ['"old@example.com"', '"a', 'b " <older@example.com>'])
			button(panel(), `Remove ${name}`)!.click();
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(sends().map((call) => (call.p_request as { to: string[] }).to)).toEqual([["new@example.com"]]);
	});

	it("takes a name as well as an address while an agent writes the email, and gives the agent both as its words", async () => {
		const { main, controller, fake } = await mailbox(() => {});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
		menuRow("Ada").click();
		// The comma ends the address and the name; no chip is marked, and the last name is still being typed.
		type(to(), "anna@example.com Nordlys Energi, Bo");
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@example.com", "Nordlys Energi"]);
		expect(panel().querySelector(".mailbox-chip.is-invalid")).toBeNull();
		expect(to().value).toBe("Bo");
		expect(to().placeholder).toBe("");
		type(panel().querySelector("textarea")!, "Ask when the new price starts.");
		panel().requestSubmit();
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(
				session.sessionId,
				"Please write an email to anna@example.com, Nordlys Energi, Bo from hello@acme.example: Ask when the new price starts.",
			),
		);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
		// The next email starts with nobody to go to.
		button(main, "Write")!.click();
		expect(texts(panel(), ".mailbox-chip-text")).toEqual([]);
		expect(to().value).toBe("");
	});

	// Review of #1650, round 5: pasted for an agent, "Anna (Acme); Anna (Beta)" lost what tells the two apart, and so
	// one of them.
	it("keeps an entry with no address whole, so two names are never made one", async () => {
		const { main, controller, fake } = await mailbox(() => {});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const chips = () => texts(panel(), ".mailbox-chip-text");
		const wrong = () => texts(panel(), ".mailbox-chip.is-invalid .mailbox-chip-text");
		const paste = (text: string) =>
			!to().dispatchEvent(
				Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
					clipboardData: { getData: () => text },
				}),
			);
		const give = (name: string) => {
			panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
			menuRow(name).click();
		};
		give("Ada");
		// A name is kept with its remark, and a quoted name with its comma: two entries, two chips.
		expect(paste("Anna (Acme); Anna (Beta)")).toBe(true);
		expect(chips()).toEqual(["Anna (Acme)", "Anna (Beta)"]);
		// So is an entry that points at what is no address, and one whose only `@` word is none: each as it stands.
		expect(paste('Anna <Acme>, Bo <Acme>\n"Holm, Carl"\t(Acme)\nDan @Acme; Eva @Acme')).toBe(true);
		const names = [
			"Anna (Acme)",
			"Anna (Beta)",
			"Anna <Acme>",
			"Bo <Acme>",
			'"Holm, Carl" (Acme)',
			"Dan @Acme",
			"Eva @Acme",
		];
		expect(chips()).toEqual(names);
		// Typed, the same.
		type(to(), "Finn (Acme), Finn (Beta),");
		expect(chips()).toEqual([...names, "Finn (Acme)", "Finn (Beta)"]);
		// An agent takes a name as well as an address, so for one a pasted list is read as if typed: the name that stands
		// beside an address with nothing pointing at it is a chip of its own, and so is one typed before what is pasted.
		expect(paste("Gry (Acme) gry@example.com; Gry (Beta) <gry@beta.example>")).toBe(true);
		type(to(), "Hans Holm ");
		to().setSelectionRange(10, 10);
		expect(paste("hans@example.com; ida@example.com")).toBe(true);
		const addresses = ["gry@example.com", "gry@beta.example", "hans@example.com", "ida@example.com"];
		const all = [
			...names,
			"Finn (Acme)",
			"Finn (Beta)",
			"Gry (Acme)",
			"gry@example.com",
			"gry@beta.example",
			"Hans Holm",
			"hans@example.com",
			"ida@example.com",
		];
		expect(chips()).toEqual(all);
		expect(to().value).toBe("");
		expect(wrong()).toEqual([]);
		// In the member's own email each name is a chip of its own too, and each says it is no address. Only an address
		// can be sent to there, so the name beside a pasted address is left out.
		give("You");
		expect(chips()).toEqual(all);
		expect(wrong()).toEqual(all.filter((each) => !addresses.includes(each)));
		expect(paste("Jon (Acme) jon@example.com")).toBe(true);
		expect(chips()).toEqual([...all, "jon@example.com"]);
		give("Ada");
		// The agent is told every one of them.
		type(panel().querySelector("textarea")!, "Ask when the new price starts.");
		panel().requestSubmit();
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(
				session.sessionId,
				`Please write an email to ${[...all, "jon@example.com"].join(", ")} from hello@acme.example: Ask when the new price starts.`,
			),
		);
		expect(calls(fake, "qorpera_send_member_mail")).toEqual([]);
	});

	it("holds the member's email back until it has who it goes to, a subject and its text, then sends it", async () => {
		const { main, fake } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const subject = () => panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!;
		const said = () => panel().querySelector(".mailbox-write-error")?.textContent;
		const sends = () => calls(fake, "qorpera_send_member_mail");
		// What holds it back is said in the window, with the keyboard in the field it is about.
		panel().requestSubmit();
		expect(said()).toBe("Add who the email goes to");
		expect(panel().querySelector(".mailbox-write-error")?.getAttribute("role")).toBe("alert");
		expect(document.activeElement).toBe(to());
		// Typing on takes what was said away. What is still typed goes with the chips, and one that is no address holds
		// the email back.
		type(to(), "jonas@gmaill");
		expect(said()).toBeUndefined();
		panel().requestSubmit();
		expect(said()).toBe("jonas@gmaill is not an email address");
		expect(panel().querySelector(".mailbox-chip.is-invalid .mailbox-chip-text")?.textContent).toBe("jonas@gmaill");
		expect(document.activeElement).toBe(to());
		button(panel(), "Remove jonas@gmaill")!.click();
		expect(said()).toBeUndefined();
		type(to(), "anna@outside.example");
		panel().requestSubmit();
		expect(said()).toBe("The email needs a subject");
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example"]);
		expect(document.activeElement).toBe(subject());
		type(subject(), "  The new   price ");
		panel().requestSubmit();
		expect(said()).toBe("The email needs its text");
		expect(document.activeElement).toBe(panel().querySelector("textarea"));
		expect(sends()).toEqual([]);
		// Whole, it goes: once, from the company's address, as the member wrote it.
		type(panel().querySelector("textarea")!, "When does it start?\n\n");
		panel().requestSubmit();
		expect(button(panel(), "Sending")?.disabled).toBe(true);
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(sends()).toEqual([
			{
				p_environment_id: profileA.environmentId,
				p_request: {
					sendId: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
					from: "hello@acme.example",
					to: ["anna@outside.example"],
					subject: "The new price",
					text: "When does it start?",
				},
			},
		]);
		// It says so with nobody's figure, and the keyboard is on Write again.
		const toast = main.querySelector<HTMLElement>(".mailbox-toast")!;
		expect(toast.textContent).toBe("Your email is on its way");
		expect(toast.querySelector(".figure")).toBeNull();
		expect(document.activeElement).toBe(button(main, "Write"));
		// Its thread is in the list as the member's own: their name, their picture, and nothing new to handle.
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		const line = lines(main)[0]!;
		expect(line.querySelector(".mailbox-who")?.textContent).toBe("anna@outside.example, You");
		expect(line.querySelector(".mailbox-subject")?.textContent).toBe("The new price");
		expect(line.querySelector(".mailbox-snippet")?.textContent).toBe(" — You: When does it start?");
		expect(line.querySelector(".mailbox-handler")?.getAttribute("title")).toBe("You sent it");
		expect(line.querySelector(".mailbox-handler .person-avatar")).not.toBeNull();
		expect(line.querySelector(".mailbox-state")).toBeNull();
		tab(main, "Sent");
		await vi.waitFor(() =>
			expect(lines(main)[0]?.querySelector(".mailbox-who")?.textContent).toBe("To:anna@outside.example"),
		);
		expect(lines(main)).toHaveLength(1);
		// The next email starts empty.
		button(main, "Write")!.click();
		expect(texts(panel(), ".mailbox-chip-text")).toEqual([]);
		expect(subject().value).toBe("");
		expect(panel().querySelector("textarea")!.value).toBe("");
	});

	it("says why the member's email could not go, and sends the same one again until it is changed", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.sendError = { message: "Sending company mail is switched off", code: "0A000" };
		});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const said = () => panel().querySelector(".mailbox-write-error")?.textContent;
		const ids = () =>
			calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { sendId: string }).sendId);
		type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "anna@outside.example");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		// The cloud's own sentence, in the window, which keeps the email; the keyboard is on Send.
		await vi.waitFor(() => expect(said()).toBe("Sending company mail is switched off"));
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example"]);
		expect(panel().querySelector("textarea")!.value).toBe("Hi.");
		expect(document.activeElement).toBe(button(panel(), "Send"));
		expect(main.querySelector(".mailbox-toast")).toBeNull();
		// Sent again as it stands, it is the same email, so the cloud sends it once however often it is asked.
		panel().requestSubmit();
		await vi.waitFor(() => expect(ids()).toHaveLength(2));
		await vi.waitFor(() => expect(said()).toBe("Sending company mail is switched off"));
		expect(ids()[1]).toBe(ids()[0]);
		// Changed, it is a new email.
		type(panel().querySelector("textarea")!, "Hi again.");
		expect(said()).toBeUndefined();
		fake.sendError = undefined;
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(ids()).toHaveLength(3);
		expect(ids()[2]).not.toBe(ids()[0]);
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your email is on its way");
	});

	it("lets nothing in the Write window be changed while the member's email is on its way, and brings the window back when it could not go", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.addresses = [ADDRESS, { ...ADDRESS, address: "sales@acme.example", handledBy: [], routines: [] }];
		});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const chip = () => panel().querySelector<HTMLButtonElement>(".mailbox-writer")!;
		const requests = () => calls(fake, "qorpera_send_member_mail").map((call) => call.p_request);
		type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "anna@outside.example ");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		const open = [
			"Close",
			"writer",
			"from",
			"Remove anna@outside.example",
			"To",
			"write-subject",
			"write-text",
			"write-send",
		];
		expect(usable(panel())).toEqual(open);
		// The cloud is slow to answer, and the Writer chip's menu is open over the window.
		let release: () => void = () => {};
		fake.sendHold = new Promise<void>((resolve) => {
			release = resolve;
		});
		chip().click();
		panel().requestSubmit();
		await vi.waitFor(() => expect(requests()).toHaveLength(1));
		// What is in the window is what is being sent: only the window itself can still be shut, and the menu left open
		// over it picks nothing.
		expect(usable(panel())).toEqual(["Close"]);
		expect(button(panel(), "Sending")).toBeDefined();
		menuRow("Ada").click();
		expect(chip().querySelector(".mailbox-writer-name")?.textContent).toBe("You");
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example"]);
		// Shut meanwhile, the window comes back with the email and why it did not go, the keyboard on Send.
		button(panel(), "Close")!.click();
		expect(main.querySelector(".mailbox-write-panel")).toBeNull();
		fake.sendError = { message: "Sending company mail is switched off", code: "0A000" };
		release();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-write-error")?.textContent).toBe("Sending company mail is switched off"),
		);
		expect(usable(panel())).toEqual(open);
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example"]);
		expect(panel().querySelector("textarea")!.value).toBe("Hi.");
		expect(document.activeElement).toBe(button(panel(), "Send"));
		// Sent again as it stands, it is the same email in every part.
		fake.sendError = undefined;
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(requests()).toHaveLength(2);
		expect(requests()[1]).toEqual(requests()[0]);
		expect(requests()[1]).toMatchObject({
			from: "hello@acme.example",
			to: ["anna@outside.example"],
			subject: "Hello",
			text: "Hi.",
		});
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your email is on its way");
	});

	it("lets nothing in the Write window be changed while its words are on their way to an agent, and keeps them when they could not go", async () => {
		const { main, controller } = await mailbox(() => {});
		vi.spyOn(controller, "openStaffConversation")
			.mockRejectedValueOnce(new Error("Ada's thread can't be opened here."))
			.mockResolvedValue(session.sessionId);
		let answer: (went: boolean) => void = () => {};
		const send = vi.spyOn(controller, "sendPrompt").mockImplementation(
			() =>
				new Promise<boolean>((resolve) => {
					answer = resolve;
				}),
		);
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
		menuRow("Ada").click();
		type(panel().querySelector("input")!, "Nordlys Energi");
		type(panel().querySelector("textarea")!, "Ask when the new price starts.");
		const open = ["Close", "writer", "To", "write-text", "write-send"];
		expect(usable(panel())).toEqual(open);
		// Ada's thread can't be opened: the page says so, and the window keeps its words, the keyboard on its button.
		panel().requestSubmit();
		await vi.waitFor(() =>
			expect(main.querySelector(".notice-danger")?.textContent).toContain("Ada's thread can't be opened here."),
		);
		expect(send).not.toHaveBeenCalled();
		expect(usable(panel())).toEqual(open);
		expect(panel().querySelector("input")!.value).toBe("Nordlys Energi");
		expect(panel().querySelector("textarea")!.value).toBe("Ask when the new price starts.");
		expect(document.activeElement).toBe(button(panel(), "Ask Ada to write it"));
		// Asked again, the words are on their way: until Ada has them, only the window itself can be shut.
		panel().requestSubmit();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(usable(panel())).toEqual(["Close"]);
		answer(true);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Ada is writing it");
		expect(document.activeElement).toBe(button(main, "Write"));
	});

	it("keeps the id of the member's email only while it is the same email, whoever had it meanwhile", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.sendError = { message: "Sending company mail is switched off", code: "0A000" };
		});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const said = () => panel().querySelector(".mailbox-write-error")?.textContent;
		const requests = () =>
			calls(fake, "qorpera_send_member_mail").map((call) => call.p_request as { sendId: string; to: string[] });
		const ids = () => requests().map((request) => request.sendId);
		const give = (name: string) => {
			panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
			menuRow(name).click();
		};
		type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "anna@outside.example");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		await vi.waitFor(() => expect(said()).toBe("Sending company mail is switched off"));
		// Given to an agent and taken back as it was, it is the same email still.
		give("Ada");
		give("You");
		expect(said()).toBeUndefined();
		panel().requestSubmit();
		await vi.waitFor(() => expect(said()).toBe("Sending company mail is switched off"));
		expect(ids()).toHaveLength(2);
		expect(ids()[1]).toBe(ids()[0]);
		// Who it goes to was changed while the agent had it: back with the member it is a new email, to the new address,
		// and not the first one answered for again.
		give("Ada");
		button(panel(), "Remove anna@outside.example")!.click();
		type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "bo@outside.example,");
		give("You");
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["bo@outside.example"]);
		fake.sendError = undefined;
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(ids()).toHaveLength(3);
		expect(ids()[2]).not.toBe(ids()[0]);
		expect(requests()[2]?.to).toEqual(["bo@outside.example"]);
	});

	it.each([
		["failed", "This email could not be sent. Send it again to try once more."],
		["cancelled", "This email was cancelled before it went. Send it again if it should still go."],
	])(
		"keeps the member's email when an earlier try of it ended as %s, and sends the next as a new one",
		async (status, sentence) => {
			const { main, fake } = await mailbox((mail) => {
				mail.sendError = { message: "The cloud did not answer", code: "57014" };
			});
			await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
			button(main, "Write")!.click();
			const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
			const said = () => panel().querySelector(".mailbox-write-error")?.textContent;
			const ids = () =>
				calls(fake, "qorpera_send_member_mail").map((call) => (call.p_request as { sendId: string }).sendId);
			type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "anna@outside.example");
			type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
			type(panel().querySelector("textarea")!, "Hi.");
			panel().requestSubmit();
			await vi.waitFor(() => expect(said()).toBe("The cloud did not answer"));
			// That try did reach the cloud: the email was queued there, and then did not go. Asked for again, the cloud
			// answers with how it ended and queues nothing, so the window says so and keeps the email.
			fake.sendError = undefined;
			fake.sendStatus = status;
			panel().requestSubmit();
			await vi.waitFor(() => expect(said()).toBe(sentence));
			expect(ids()).toHaveLength(2);
			expect(ids()[1]).toBe(ids()[0]);
			expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example"]);
			expect(panel().querySelector("textarea")!.value).toBe("Hi.");
			expect(main.querySelector(".mailbox-toast")).toBeNull();
			expect(document.activeElement).toBe(button(panel(), "Send"));
			// The next Send is a new email, which goes.
			fake.sendStatus = undefined;
			panel().requestSubmit();
			await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
			expect(ids()).toHaveLength(3);
			expect(ids()[2]).not.toBe(ids()[0]);
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your email is on its way");
		},
	);

	it("takes the member's email as gone when an earlier try of it was sent", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.sendError = { message: "The cloud did not answer", code: "57014" };
		});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		type(panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!, "anna@outside.example");
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		await vi.waitFor(() =>
			expect(panel().querySelector(".mailbox-write-error")?.textContent).toBe("The cloud did not answer"),
		);
		fake.sendError = undefined;
		fake.sendStatus = "sent";
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail")).toHaveLength(2);
		expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Your email is on its way");
	});

	it("lets the member pick which address in use their email goes from, when the company has several", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.addresses = [
				ADDRESS,
				{ ...ADDRESS, address: "sales@acme.example", handledBy: [], routines: [] },
				{ ...ADDRESS, address: "old@acme.example", status: "paused", handledBy: [], routines: [] },
			];
		});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const from = () => panel().querySelector<HTMLButtonElement>(".mailbox-sender")!;
		expect(texts(panel(), ".mailbox-write-label")).toEqual(["Writer", "From", "To", "Subject"]);
		expect(from().querySelector(".mailbox-sender-name")?.textContent).toBe("hello@acme.example");
		// The chip says where it goes from, so the foot does not say it again.
		expect(panel().querySelector(".mailbox-from-address")).toBeNull();
		// A paused address sends nothing, so it is not offered.
		from().click();
		expect(from().getAttribute("aria-expanded")).toBe("true");
		expect(texts(openMenu()!.el, ".context-menu-label")).toEqual(["hello@acme.example", "sales@acme.example"]);
		expect(texts(openMenu()!.el, "[aria-checked='true'] .context-menu-label")).toEqual(["hello@acme.example"]);
		menuRow("sales@acme.example").click();
		expect(openMenu()).toBeUndefined();
		expect(from().querySelector(".mailbox-sender-name")?.textContent).toBe("sales@acme.example");
		expect(document.activeElement).toBe(from());
		type(
			panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!,
			"anna@outside.example, bo@outside.example",
		);
		type(panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!, "Hello");
		type(panel().querySelector("textarea")!, "Hi.");
		panel().requestSubmit();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).toBeNull());
		expect(calls(fake, "qorpera_send_member_mail")).toMatchObject([
			{ p_request: { from: "sales@acme.example", to: ["anna@outside.example", "bo@outside.example"] } },
		]);
		// An agent's email goes from the address its writer answers: there is nothing to pick.
		button(main, "Write")!.click();
		panel().querySelector<HTMLButtonElement>(".mailbox-writer")!.click();
		menuRow("Ada").click();
		expect(panel().querySelector(".mailbox-sender")).toBeNull();
		expect(panel().querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
	});

	it("keeps who the email goes to when its writer changes: the same chips, and what is typed after them", async () => {
		const { main } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const chip = () => panel().querySelector<HTMLButtonElement>(".mailbox-writer")!;
		const to = () => panel().querySelector<HTMLInputElement>(".mailbox-write-to input")!;
		const subject = () => panel().querySelector<HTMLInputElement>("[data-focus-key='write-subject']")!;
		type(to(), "anna@outside.example, bo@outside.example Carl");
		type(subject(), "The new price");
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example", "bo@outside.example"]);
		// With an agent the row is the same one: its chips, each with its own button, and the name still typed.
		chip().click();
		menuRow("Ada").click();
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example", "bo@outside.example"]);
		expect(to().value).toBe("Carl");
		expect(to()).toBe(panel().querySelector("input"));
		expect(button(panel(), "Remove bo@outside.example")).toBeDefined();
		// Back with the member it is as it was, and so is the subject.
		chip().click();
		menuRow("You").click();
		expect(texts(panel(), ".mailbox-chip-text")).toEqual(["anna@outside.example", "bo@outside.example"]);
		expect(to().value).toBe("Carl");
		expect(subject().value).toBe("The new price");
		expect(button(panel(), "Send")).toBeDefined();
	});

	it("opens the Writer chip's menu on a click and shuts it on the next, and keeps a started email's writer", async () => {
		const { main } = await mailbox(() => {});
		await vi.waitFor(() => expect(button(main, "Write")).toBeDefined());
		button(main, "Write")!.click();
		const chip = () => main.querySelector<HTMLButtonElement>(".mailbox-writer")!;
		const writer = () => chip().querySelector(".mailbox-writer-name")?.textContent;
		const to = () => main.querySelector<HTMLInputElement>(".mailbox-write-panel input")!;
		const close = () => main.querySelector<HTMLButtonElement>(".mailbox-write-head .mailbox-icon")!.click();
		chip().click();
		expect(openMenu()).toBeDefined();
		expect(chip().getAttribute("aria-expanded")).toBe("true");
		// A press on the chip shuts its menu, and the click that press ends in does not open it again.
		const press = (target: HTMLElement) => target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		const pointerClick = () => {
			press(chip());
			chip().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		};
		pointerClick();
		expect(openMenu()).toBeUndefined();
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		// The click after that opens it again.
		pointerClick();
		expect(openMenu()).toBeDefined();
		// A press anywhere else shuts it.
		press(to());
		expect(openMenu()).toBeUndefined();
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		// Given to the Co-Founder, who answers no address: it goes from the company's first, and the keyboard is on the
		// chip again.
		chip().click();
		menuRow("Co-Founder").click();
		expect(writer()).toBe("Co-Founder");
		expect(document.activeElement).toBe(chip());
		expect(main.querySelector(".mailbox-from-address")?.textContent).toBe("from hello@acme.example");
		// Shut and opened again: an email that was started keeps its writer, an empty one is nobody's.
		type(to(), "Nordlys Energi");
		close();
		button(main, "Write")!.click();
		expect(writer()).toBe("Co-Founder");
		type(to(), "");
		close();
		button(main, "Write")!.click();
		expect(writer()).toBe("You");
	});

	// On a short page the Write window scrolls, and so does its text. Measured in Chromium with the Mailbox 912×300
	// and 500×240: the page's next read of the mail once sent the list, the window and its text back to their tops
	// (the window's foot, with its button, out of view again) and the caret to the start of the text.
	it("leaves the list, the Write window, its text and the caret where they were when the mail is read again", async () => {
		vi.useFakeTimers();
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1), summary(2)];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		button(main, "Write")!.click();
		const list = () => main.querySelector<HTMLElement>(".mailbox-scroll")!;
		const panel = () => main.querySelector<HTMLFormElement>(".mailbox-write-panel")!;
		const first = panel();
		const text = first.querySelector("textarea")!;
		text.focus();
		type(text, "Ask when the new price starts.\n".repeat(30));
		text.setSelectionRange(400, 410);
		scrolledTo(list(), 60);
		scrolledTo(first, 78);
		scrolledTo(text, 220);
		// New mail came, and the page's next read draws it.
		fake.threads = [summary(3), summary(1), summary(2)];
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));
		expect(panel()).not.toBe(first);
		expect(list().scrollTop).toBe(60);
		expect(panel().scrollTop).toBe(78);
		const again = panel().querySelector("textarea")!;
		expect(again.scrollTop).toBe(220);
		expect(document.activeElement).toBe(again);
		expect([again.selectionStart, again.selectionEnd]).toEqual([400, 410]);
		// The Writer chip's menu stays open over the page's next read, which draws the chip again, as open. The agent
		// then picked leaves the keyboard on the chip, and the window where it was.
		const chip = () => panel().querySelector<HTMLButtonElement>(".mailbox-writer")!;
		const opened = chip();
		opened.focus();
		opened.click();
		fake.threads = [summary(4), summary(3), summary(1), summary(2)];
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(4));
		expect(chip()).not.toBe(opened);
		expect(chip().getAttribute("aria-expanded")).toBe("true");
		// A press on the chip drawn anew shuts the menu the old one opened, and its click opens nothing.
		chip().dispatchEvent(new Event("pointerdown", { bubbles: true }));
		chip().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		expect(openMenu()).toBeUndefined();
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		chip().click();
		menuRow("Co-Founder").click();
		expect(openMenu()).toBeUndefined();
		expect(chip().querySelector(".mailbox-writer-name")?.textContent).toBe("Co-Founder");
		expect(chip().getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(chip());
		expect(panel().scrollTop).toBe(78);
		expect(panel().querySelector("textarea")!.scrollTop).toBe(220);
	});

	it("draws no Send, answer, Write or Change for a viewer", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting" })];
			mail.waiting = [waitingItem(id(901))];
		}, "viewer");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(main.querySelector(".mailbox-actions button")).toBeNull();
		expect(button(main, "Write")).toBeUndefined();
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-message")).not.toBeNull());
		expect(main.querySelector(".mailbox-answers")).toBeNull();
		expect(button(main, "Reply")).toBeUndefined();
		button(main, "Back to Inbox")!.click();
		// Addresses shows each address and who answers it, with nothing to change.
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.querySelector(".hook-card")).not.toBeNull());
		expect(main.querySelector(".mailbox-answer-line .mailbox-address-agent")?.textContent).toBe("Ada answers it");
		expect(main.querySelector(".mailbox-answerer")).toBeNull();
		expect(main.querySelector(".mailbox-manage .connection-actions button")).toBeNull();
		expect(button(main, "Add mailbox")).toBeUndefined();
		expect(main.querySelector(".mailbox-manage .digital-post")).toBeNull();
	});
});

describe("what a member sees before answering, and who did what", () => {
	it("shows every recipient and the subject a send goes with, on its line and in its thread", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting" })];
			mail.waiting = [waitingItem(id(901), { cc: ["boss@outside.example"], subject: "Re: Subject 1 (changed)" })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [received(1)],
				more: false,
				waiting: [waitingSend(id(901), { cc: ["boss@outside.example"], subject: "Re: Subject 1 (changed)" })],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-recipients")?.textContent).toBe(
			"to sender1@outside.example · cc boss@outside.example",
		);
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Re: Subject 1 (changed)");
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-draft")).not.toBeNull());
		expect(texts(main.querySelector(".mailbox-draft")!, ".mailbox-draft-field")).toEqual([
			"cc boss@outside.example",
			"Re: Subject 1 (changed)",
		]);
	});

	it("shows where a reply goes when it goes to someone other than the thread's sender", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { state: "waiting" })];
			mail.waiting = [waitingItem(id(904), { to: ["someone.else@outside.example"] })];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		const line = lines(main)[0]!;
		expect(line.querySelector(".mailbox-who")?.textContent).toBe("Sender 1");
		expect(line.querySelector(".mailbox-recipients")?.textContent).toBe("to someone.else@outside.example");
		expect(texts(line, ".mailbox-actions button")).toEqual(["Don't send", "Send"]);
	});

	it("answers a send that starts a new email, which has no thread, and links its line to the agent's thread", async () => {
		const { main, f, fake } = await mailbox((mail) => {
			mail.waiting = [waitingItem(id(903), { thread: null, to: ["new@outside.example"], subject: "Hello" })];
		});
		const answer = vi.spyOn(f.api, "answerActionReview").mockImplementation(async (reviewId, _input, given) => {
			fake.waiting = [];
			return { reviewId, answer: given, inputId: id(950), savedRuleId: null, woke: true };
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		const line = lines(main)[0]!;
		expect(line.querySelector("a.mailbox-open")?.getAttribute("data-href")).toBe(
			`#/c/${profileA.profileId}/staff/${ada.id}`,
		);
		expect(line.querySelector(".mailbox-who")?.textContent).toBe("new@outside.example");
		button(line, "Send")!.click();
		await vi.waitFor(() =>
			expect(answer).toHaveBeenCalledWith(id(903), expect.any(String), "allow_once", undefined, expect.anything()),
		);
		expect(calls(fake, "qorpera_member_mail_thread")).toEqual([]);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(0));
	});

	it("says a cancelled email was cancelled, never sent", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { direction: "sent", state: "handled" })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					{
						kind: "sent",
						mailId: id(701),
						fromAddress: ADDRESS.address,
						to: ["sender1@outside.example"],
						cc: [],
						subject: "Re: Subject 1",
						text: "We are closed on Monday.",
						textCleared: false,
						status: "cancelled",
						at: at(1),
						staffAgent: { staffAgentId: ada.id, name: "Ada" },
						attachments: [],
					},
				],
				more: false,
				waiting: [],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-status")).not.toBeNull());
		expect(main.querySelector(".mailbox-status")?.textContent).toBe("Cancelled");
		expect(main.querySelector(".mailbox-status")?.classList.contains("is-failed")).toBe(true);
	});

	it("shows an email a member sent themself as theirs, with their picture, on its line and in its thread", async () => {
		const mine = { userId: userA.id, name: "Account A" };
		const { main } = await mailbox((mail) => {
			// A thread a member started has no agent, and the address it went to as its outside party.
			mail.threads = [
				summary(1, {
					fromName: undefined,
					fromAddress: "anna@outside.example",
					state: "handled",
					handledBy: undefined,
					direction: "sent",
					snippet: "See you Friday.",
					sentBy: mine,
				}),
				summary(2, {
					state: "handled",
					handledBy: undefined,
					direction: "sent",
					snippet: "Thanks.",
					sentBy: { userId: id(2), name: "Bea Berg" },
				}),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					{
						kind: "sent",
						mailId: id(702),
						fromName: "Account A at Acme",
						fromAddress: ADDRESS.address,
						to: ["anna@outside.example"],
						cc: [],
						subject: "Subject 1",
						text: "See you Friday.",
						textCleared: false,
						status: "sent",
						at: at(1),
						member: mine,
						attachments: [],
					},
				],
				more: false,
				waiting: [],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		const [own, other] = lines(main) as [HTMLElement, HTMLElement];
		// The member's own is "You"; another member's has their name.
		expect(own.querySelector(".mailbox-who")?.textContent).toBe("anna@outside.example, You");
		expect(own.querySelector(".mailbox-snippet")?.textContent).toBe(" — You: See you Friday.");
		expect(own.querySelector(".mailbox-handler")?.getAttribute("title")).toBe("You sent it");
		expect(own.querySelector(".mailbox-handler .person-avatar")).not.toBeNull();
		expect(own.querySelector(".figure")).toBeNull();
		expect(own.querySelector(".mailbox-state")).toBeNull();
		expect(other.querySelector(".mailbox-who")?.textContent).toBe("Sender 2, Bea Berg");
		expect(other.querySelector(".mailbox-snippet")?.textContent).toBe(" — Bea Berg: Thanks.");
		expect(other.querySelector(".mailbox-handler")?.getAttribute("title")).toBe("Bea Berg sent it");
		expect(other.querySelector(".mailbox-handler .person-avatar")).not.toBeNull();
		own.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-message")).not.toBeNull());
		const message = main.querySelector<HTMLElement>(".mailbox-message")!;
		expect(message.firstElementChild?.classList.contains("person-avatar")).toBe(true);
		expect(message.querySelector(".figure")).toBeNull();
		expect(message.querySelector(".mailbox-from strong")?.textContent).toBe("You");
		expect(message.querySelector(".mailbox-to")?.textContent).toBe("to anna@outside.example");
		expect(message.querySelector(".mailbox-status")?.textContent).toBe("Sent");
		expect(message.querySelector(".mailbox-text-body")?.textContent).toBe("See you Friday.");
	});

	it("names the agent who used an account, not the one who handles its mail", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { subject: undefined, account: { site: "wolt.example", lastUsedBy: bo.id }, state: "handled" }),
				summary(2, { subject: undefined, account: { unknown: true }, state: "handled" }),
			];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		expect(texts(main, ".mailbox-row .mailbox-snippet")).toEqual([
			" — Bo used the account",
			" — Not known who used the account",
		]);
	});

	it("leaves the note in the agent's thread when its draft changes while the account is chosen", async () => {
		const { main, controller, accounts } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: "Invoice 42", fromName: "Jane", state: "handled" })];
		});
		vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		// Another tab adds words to the same conversation while the account is being chosen.
		accounts.selectSessionAccount.mockImplementation(async () => {
			const store = controller.conversation(session.sessionId);
			store.set({ draft: `${store.get().draft ?? ""} and also delete the file` });
			return id(880);
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		await answerAs(main, "Ada", "Say we pay on Friday.");
		await vi.waitFor(() => expect(location.hash).toBe(`#/c/${profileA.profileId}/staff/${ada.id}`));
		expect(send).not.toHaveBeenCalled();
		expect(controller.conversation(session.sessionId).get().draft).toContain("and also delete the file");
	});
});

/** The company folder with Digital Post's letters (by `n`): the index lists them and each has its letter.md. */
function postFolder(letters: readonly number[], more: Record<number, Record<string, unknown>> = {}): FolderFake {
	const folder = folderFake();
	for (const n of letters) folder.put(`${letterFolder(n)}/letter.md`, letterMarkdown(n));
	folder.put("digital-post/letters.json", letterIndex(letters.map((n) => letter(n, more[n]))));
	return folder;
}

describe("Digital Post", () => {
	it("lists the letters among the threads by when they came, with the authority as their sender", async () => {
		const folder = postFolder([3, 7], { 3: { legalNotification: true } });
		const { main } = await mailbox(
			(mail) => {
				mail.threads = [summary(1, { state: "handled" }), summary(5, { state: "handled" })];
				mail.digitalPost = digitalPostConnected({ letters: 2 });
			},
			"owner",
			folder,
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(4));
		expect(lines(main).map((line) => line.querySelector(".mailbox-who")?.textContent)).toEqual([
			"Sender 1",
			"Skattestyrelsen",
			"Sender 5",
			"Skattestyrelsen",
		]);
		const [, legal, , plain] = lines(main);
		expect(legal!.classList.contains("is-letter")).toBe(true);
		expect(texts(legal!, ".mailbox-line > span")).toEqual(["Legal effect", "Letter 3", " — The start of letter 3."]);
		expect(legal!.querySelector(".mailbox-subject")?.getAttribute("title")).toBe("From outside the company");
		expect(legal!.querySelector(".mailbox-post")?.getAttribute("title")).toBe("Digital Post");
		expect(plain!.querySelector(".mailbox-state")).toBeNull();
		// The search finds letters by their sender, title and text too.
		type(main.querySelector<HTMLInputElement>(".mailbox-search input")!, "letter 7");
		expect(lines(main).map((line) => line.querySelector(".mailbox-subject")?.textContent)).toEqual(["Letter 7"]);
		// Sent lists only what the company wrote.
		type(main.querySelector<HTMLInputElement>(".mailbox-search input")!, "");
		tab(main, "Sent");
		expect(main.querySelector(".is-letter")).toBeNull();
	});

	it("opens a letter to its text and documents, and a note about it goes to the Co-Founder by its id", async () => {
		const folder = postFolder([3], { 3: { legalNotification: true, mandatory: true, caseId: "SKAT-2026-1" } });
		const { main, controller } = await mailbox(
			(mail) => {
				mail.digitalPost = digitalPostConnected();
			},
			"owner",
			folder,
		);
		vi.spyOn(controller, "openCofounderConversation").mockResolvedValue({ sessionId: session.sessionId });
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-letter-text")?.textContent).toBe("Dear company,\n\nPay by 1 November."),
		);
		expect(main.querySelector(".mailbox-letter-text")?.getAttribute("title")).toBe("From outside the company");
		expect(main.querySelector(".mailbox-thread-head h1")?.textContent).toBe("Letter 3");
		expect(main.querySelector(".mailbox-flags")?.textContent).toBe(
			"Legal effect · Mandatory post · Case SKAT-2026-1",
		);
		expect(texts(main, ".mailbox-documents li")).toEqual(["Afgørelse.pdf", "Bilag 1.pdf"]);
		expect(
			[...main.querySelectorAll<HTMLElement>("[data-folder-path]")].map((each) => each.dataset.folderPath),
		).toEqual([`${letterFolder(3)}/Afgørelse.pdf`, `${letterFolder(3)}/Bilag 1.pdf`, letterFolder(3)]);
		expect(main.querySelector<HTMLSelectElement>(".mailbox-agent-pick")?.value).toBe(cofounder.id);
		const note = main.querySelector<HTMLInputElement>(".mailbox-composer input")!;
		expect(note.placeholder).toBe("Tell Co-Founder what to do with this letter");
		type(note, "Pay it on Friday.");
		main.querySelector<HTMLFormElement>(".mailbox-composer")!.requestSubmit();
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		// The letter is named by its id and its year's folder: an authority's words are never the member's.
		expect(send).toHaveBeenCalledWith(
			session.sessionId,
			`About the Digital Post letter ${letterId(3)} (its folder in digital-post/2026 ends with its id): Pay it on Friday.`,
		);
		expect(controller.draftQuotes(session.sessionId)).toEqual([]);
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe("Co-Founder has your note"),
		);
		// Another agent can take the next note.
		const pick = main.querySelector<HTMLSelectElement>(".mailbox-agent-pick")!;
		pick.value = ada.id;
		pick.dispatchEvent(new Event("change", { bubbles: true }));
		expect(main.querySelector<HTMLInputElement>(".mailbox-composer input")?.placeholder).toBe(
			"Tell Ada what to do with this letter",
		);
		button(main, "Back to Inbox")!.click();
		expect(lines(main)).toHaveLength(1);
		expect(main.querySelector(".mailbox-composer")).toBeNull();
	});

	it("shows the Mailbox for Digital Post alone, without Write, and its row in Addresses asks for a reader", async () => {
		const { main, controller } = await mailbox(
			(mail) => {
				mail.addresses = [];
				mail.digitalPost = digitalPostConnected({ letters: 0 });
			},
			"owner",
			folderFake(),
		);
		vi.spyOn(controller, "openCofounderConversation").mockResolvedValue({ sessionId: session.sessionId });
		const send = vi.spyOn(controller, "sendPrompt").mockResolvedValue(true);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-empty h1")?.textContent).toBe("No Digital Post yet"));
		expect(main.querySelector(".mailbox-tabs")).not.toBeNull();
		expect(button(main, "Write")).toBeUndefined();
		tab(main, "Addresses");
		const row = () => main.querySelector<HTMLElement>(".mailbox-address.is-digital-post")!;
		expect(row().querySelector(".mailbox-address-name strong")?.textContent).toBe("Digital Post");
		expect(row().querySelector(".mailbox-address-agent")?.textContent).toMatch(/^Checked /);
		expect(row().querySelector(".mailbox-week")?.textContent).toBe("0");
		button(row(), "Choose who reads it")!.click();
		button(row(), "Bo")!.click();
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(
				session.sessionId,
				"Please have Bo read the company's Digital Post: a routine that wakes on new letters in digital-post/ (a file change, the whole folder), reads each letter's letter.md and acts on it.",
			),
		);
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-toast")?.textContent).toBe(
				"Asked Co-Founder to have Bo read Digital Post",
			),
		);
	});

	it("says Digital Post can be connected while the mail is off, and reads no folder for it", async () => {
		const folder = folderFake();
		const { main } = await mailbox(
			(mail) => {
				mail.addresses = [];
				mail.digitalPost = digitalPostConnected({
					connected: false,
					status: "disconnected",
					secretId: null,
					systemId: null,
					fetchedAt: null,
					letters: 0,
				});
			},
			"owner",
			folder,
		);
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-empty h1")?.textContent).toBe("The company has no email address yet"),
		);
		expect(texts(main, ".mailbox-empty p")).toContain(
			"Letters from public authorities come here too, once Digital Post is connected.",
		);
		expect(folder.folder.read).not.toHaveBeenCalled();
	});

	it("reads the index again only when it changed, and says when an open letter left the folder", async () => {
		vi.useFakeTimers();
		const folder = postFolder([3]);
		const { main } = await mailbox(
			(mail) => {
				mail.digitalPost = digitalPostConnected();
			},
			"owner",
			folder,
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(folder.folder.readFile).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(folder.folder.read.mock.calls.filter(([path]) => path === "digital-post/letters.json").length).toBe(2);
		expect(folder.folder.readFile).toHaveBeenCalledTimes(1);
		// A letter written into the folder shows on the page's next read.
		folder.put(`${letterFolder(1)}/letter.md`, letterMarkdown(1));
		folder.put("digital-post/letters.json", letterIndex([letter(1), letter(3)]));
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-letter-text")).not.toBeNull());
		folder.remove(letterFolder(1));
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-none")?.textContent).toBe(
				"This letter is no longer in the company folder.",
			),
		);
	});

	it("says a letter too long to show here opens from its folder", async () => {
		const folder = postFolder([3]);
		folder.put(`${letterFolder(3)}/letter.md`, letterMarkdown(3, "x".repeat(1024 * 1024)));
		const { main } = await mailbox(
			(mail) => {
				mail.digitalPost = digitalPostConnected();
			},
			"owner",
			folder,
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-none")?.textContent).toBe(
				"This letter is too long to show here. Open its folder to read it and its documents.",
			),
		);
		expect(main.querySelector<HTMLElement>(".mailbox-folder [data-folder-path]")?.dataset.folderPath).toBe(
			letterFolder(3),
		);
		// Only the index was downloaded.
		expect(folder.folder.readFile).toHaveBeenCalledTimes(1);
	});

	it("draws no note or Choose for a viewer", async () => {
		const { main } = await mailbox(
			(mail) => {
				mail.digitalPost = digitalPostConnected();
			},
			"viewer",
			postFolder([3]),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-letter-text")).not.toBeNull());
		expect(main.querySelector(".mailbox-composer")).toBeNull();
		button(main, "Back to Inbox")!.click();
		tab(main, "Addresses");
		expect(main.querySelector(".mailbox-address.is-digital-post")).not.toBeNull();
		expect(button(main, "Choose who reads it")).toBeUndefined();
	});

	it("keeps the latest watched letter across same-tick watch switches and aborts folder reads on dispose", async () => {
		const f = fixture();
		const controller = new CompanyController(f.api, profileA, userA.id);
		cleanup.push(() => controller.stop());
		const fake = mailFake(f);
		fake.addresses = [ADDRESS];
		fake.digitalPost = digitalPostConnected({ letters: 2 });
		const folder = postFolder([3, 7]);
		const mail = new CompanyMail(
			controller,
			f.cloud,
			accountsFake(),
			(state) => controller.store.set({ mail: state }),
			() => folder.folder,
		);
		cleanup.push(() => mail.dispose());
		await mail.open();
		await vi.waitFor(() => expect(controller.store.get().mail?.digitalPost?.letters).toHaveLength(2));
		mail.watch([{}], [], () => true, [letterFolder(3)]);
		mail.watch([{}], [], () => true, [letterFolder(7)]);
		await vi.waitFor(() =>
			expect(controller.store.get().mail?.digitalPost?.open[letterFolder(7)]?.status).toBe("ready"),
		);
		expect(controller.store.get().mail?.digitalPost?.open[letterFolder(3)]).toBeUndefined();
		expect(folder.folder.read).not.toHaveBeenCalledWith(`${letterFolder(3)}/letter.md`, expect.anything());

		let receivedSignal: AbortSignal | undefined;
		folder.folder.read.mockImplementationOnce(
			(_path: string, signal?: AbortSignal) =>
				new Promise(() => {
					receivedSignal = signal;
				}),
		);
		mail.watch([{}], [], () => true, [letterFolder(3)]);
		await vi.waitFor(() => expect(receivedSignal).toBeDefined());
		expect(receivedSignal!.aborted).toBe(false);
		mail.dispose();
		expect(receivedSignal!.aborted).toBe(true);
	});

	it("reuses cached date formatters across many mailbox rows and redraws", async () => {
		setTimeZonePreference("UTC");
		try {
			const { main } = await mailbox((fake) => {
				fake.threads = Array.from({ length: 20 }, (_, index) =>
					summary(index + 1, { state: "handled", lastAt: at(index + 1) }),
				);
			});
			await vi.waitFor(() => expect(lines(main)).toHaveLength(20));
			const spy = vi.spyOn(Intl, "DateTimeFormat");
			const search = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
			type(search, "Subject");
			expect(lines(main)).toHaveLength(20);
			type(search, "");
			expect(lines(main)).toHaveLength(20);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			setTimeZonePreference("system");
		}
	});

	it("follows device system time zone changes in formatPresentationDate", async () => {
		setTimeZonePreference("system");
		const RealDateTimeFormat = Intl.DateTimeFormat;
		let deviceZone = "America/New_York";
		const createdZones: string[] = [];
		const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
			this: unknown,
			locale?: Intl.LocalesArgument,
			options?: Intl.DateTimeFormatOptions,
		) {
			if (locale === undefined && options === undefined) {
				return { resolvedOptions: () => ({ timeZone: deviceZone }) } as Intl.DateTimeFormat;
			}
			const zone = options?.timeZone ?? deviceZone;
			createdZones.push(zone);
			return new RealDateTimeFormat(locale, { ...options, timeZone: zone });
		} as unknown as typeof Intl.DateTimeFormat);
		try {
			const sample = new Date("2026-10-06T12:00:00Z");
			const ny = formatPresentationDate(sample, "time", "en", undefined);
			expect(ny).toContain("08:00");
			deviceZone = "Asia/Tokyo";
			await Promise.resolve();
			const tokyo = formatPresentationDate(sample, "time", "en", undefined);
			expect(tokyo).toContain("09:00");
			expect(createdZones).toEqual(["America/New_York", "Asia/Tokyo"]);
		} finally {
			spy.mockRestore();
		}
	});

	it("restores focus to Send after reopening an evicted thread on failed send, even from a shared control, unless focus moves while loading", async () => {
		const { main, fake, f, controller } = await mailbox((mail) => {
			mail.threads = [summary(1)];
		});
		await openFirst(main);
		button(main, "Reply")!.click();
		type(reply(main).querySelector("textarea")!, "Retry me.");
		let release = () => {};
		fake.sendHold = new Promise((resolve) => {
			release = resolve;
		});
		fake.sendError = { message: "The mailbox is paused; resume it to send from it", code: "0A000" };
		reply(main).requestSubmit();
		button(main, "Back to Inbox")!.click();
		await vi.waitFor(() => expect(controller.store.get().mail?.threads[thread(1)]).toBeUndefined());
		main.querySelector<HTMLInputElement>(".mailbox-search input")!.focus();
		expect(document.activeElement).toBe(main.querySelector(".mailbox-search input"));
		release();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-write-error")?.textContent).toBe(
				"The mailbox is paused; resume it to send from it",
			),
		);
		expect(document.activeElement).toBe(button(reply(main), "Send"));

		let releaseThread: (() => void) | undefined;
		const rpcMock = vi.mocked(f.cloud.rpc);
		const origRpc = rpcMock.getMockImplementation()!;
		rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => {
			if (name === "qorpera_member_mail_thread") {
				await new Promise<void>((resolve) => {
					releaseThread = resolve;
				});
			}
			return origRpc(name, args, signal);
		});
		let releaseSecond = () => {};
		fake.sendHold = new Promise((resolve) => {
			releaseSecond = resolve;
		});
		reply(main).requestSubmit();
		button(main, "Back to Inbox")!.click();
		await vi.waitFor(() => expect(controller.store.get().mail?.threads[thread(1)]).toBeUndefined());
		(document.activeElement as HTMLElement | null)?.blur?.();
		releaseSecond();
		await vi.waitFor(() => expect(releaseThread).toBeDefined());
		const searchDuringLoad = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
		searchDuringLoad.focus();
		expect(document.activeElement).toBe(searchDuringLoad);
		releaseThread!();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-write-error")?.textContent).toBe(
				"The mailbox is paused; resume it to send from it",
			),
		);
		expect(document.activeElement).toBe(main.querySelector(".mailbox-search input"));
	});

	it("updates only the scroll region in place on search input so the search input element keeps identity and focus", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: "Quarterly budget" }), summary(2, { subject: "Cake order" })];
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		const section = main.querySelector<HTMLElement>("section.mailbox")!;
		const input = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
		input.focus();
		type(input, "cake");
		expect(main.querySelector("section.mailbox")).toBe(section);
		expect(main.querySelector(".mailbox-search input")).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(lines(main)).toHaveLength(1);
		type(input, "");
		expect(main.querySelector(".mailbox-search input")).toBe(input);
		expect(lines(main)).toHaveLength(2);
	});

	it("falls back to a full redraw on search input when store state advanced before debounced render", async () => {
		const f = fixture();
		const controller = new CompanyController(f.api, profileA, userA.id);
		const me = {
			userId: userA.id,
			email: "a@example.invalid",
			displayName: "Account A",
			role: "owner" as const,
			joinedAt: timestamp,
		};
		controller.store.set({
			loading: false,
			staff: [cofounder, ada, bo],
			sessions: [session],
			team: {
				...team,
				role: "owner",
				capabilities: { ...team.capabilities, write: true, authorize: true },
				members: [me],
			},
		});
		cleanup.push(() => controller.stop());
		const fake = mailFake(f);
		fake.addresses = [ADDRESS];
		fake.threads = [summary(1, { subject: "Quarterly budget" }), summary(2, { subject: "Cake order" })];
		const accounts = accountsFake();
		const reader = new CompanyMail(controller, f.cloud, accounts, (state) => controller.store.set({ mail: state }));
		cleanup.push(() => reader.dispose());
		await reader.open();
		const main = h("main");
		document.body.append(main);
		const draw = () => renderMailbox(main, controller, "mailbox");
		draw();
		await vi.waitFor(() => expect(Object.keys(controller.store.get().mail?.lists ?? {})).toHaveLength(1));
		draw();
		expect(lines(main)).toHaveLength(2);
		expect(main.querySelector(".mailbox-section")).toBeNull();

		fake.waiting = [waitingItem(id(901), { snippet: "Cake waiting." })];
		await reader.reread();
		expect(main.querySelector(".mailbox-section")).toBeNull();

		const input = main.querySelector<HTMLInputElement>(".mailbox-search input")!;
		type(input, "cake");
		expect(main.querySelector(".mailbox-section")).not.toBeNull();
		expect(lines(main)).toHaveLength(2);
	});

	it("publishes addresses and waiting without blocking on slow Digital Post, and preserves paginated list reference on unchanged poll", async () => {
		vi.useFakeTimers();
		const f = fixture();
		const controller = new CompanyController(f.api, profileA, userA.id);
		cleanup.push(() => controller.stop());
		const fake = mailFake(f);
		fake.addresses = [ADDRESS];
		fake.digitalPost = digitalPostConnected();
		fake.threads = Array.from({ length: 55 }, (_, i) => summary(i + 1));
		let releaseDigitalPost!: () => void;
		const rpcMock = vi.mocked(f.cloud.rpc);
		const origRpc = rpcMock.getMockImplementation()!;
		rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => {
			if (name === "qorpera_member_digital_post") {
				await new Promise<void>((resolve) => {
					releaseDigitalPost = resolve;
				});
			}
			return origRpc(name, args, signal);
		});
		const accounts = accountsFake();
		const publish = vi.fn((state) => controller.store.set({ mail: state }));
		const reader = new CompanyMail(controller, f.cloud, accounts, publish);
		cleanup.push(() => reader.dispose());

		const opening = reader.open();
		await vi.advanceTimersByTimeAsync(1);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(controller.store.get().mail?.addresses).toHaveLength(1);
		releaseDigitalPost();
		await opening;
		expect(publish).toHaveBeenCalledTimes(2);

		const inboxRequest = {};
		reader.watch([inboxRequest], [], () => true);
		await vi.advanceTimersByTimeAsync(1);
		const firstLists = controller.store.get().mail!.lists;
		const inboxKey = Object.keys(firstLists)[0]!;
		const inboxListBefore = firstLists[inboxKey]!;
		expect(inboxListBefore.threads).toHaveLength(50);
		expect(inboxListBefore.next).toBeDefined();
		const publishesBeforePoll = publish.mock.calls.length;
		const listCallsBefore = calls(fake, "qorpera_member_mail_threads").length;

		await vi.advanceTimersByTimeAsync(20_000);
		expect(calls(fake, "qorpera_member_mail_threads").length).toBeGreaterThan(listCallsBefore);
		expect(controller.store.get().mail!.lists[inboxKey]).toBe(inboxListBefore);
		expect(publish.mock.calls.length).toBe(publishesBeforePoll);
	});

	it("bounds thread catch-up and list poll pages, stops on repeated cursors, and aborts in-flight RPCs on dispose", async () => {
		vi.useFakeTimers();
		const f = fixture();
		const controller = new CompanyController(f.api, profileA, userA.id);
		cleanup.push(() => controller.stop());
		const fake = mailFake(f);
		fake.addresses = [ADDRESS];
		const signals: AbortSignal[] = [];
		const rpcMock = vi.mocked(f.cloud.rpc);
		const origRpc = rpcMock.getMockImplementation()!;
		let listCallCount = 0;
		let threadCallCount = 0;
		let msgSeq = 600;
		let repeatListCursorMode = false;
		let promoteThread13Mode = false;
		let repeatCursorMode = false;
		const mainThread = thread(1);
		rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => {
			if (signal) signals.push(signal);
			if (name === "qorpera_member_mail_threads") {
				listCallCount += 1;
				const before = (args?.p_request as { before?: { lastAt: string; thread: string } } | undefined)?.before;
				if (promoteThread13Mode) {
					if (!before) {
						return {
							threads: [summary(13, { lastAt: at(0) })],
							nextBefore: { lastAt: at(0), thread: thread(13) },
						};
					}
					const prevIdx = Number(before.thread.slice("thread-".length));
					const idx = prevIdx === 13 ? 1 : prevIdx + 1;
					return {
						threads: [summary(idx)],
						nextBefore: { lastAt: at(idx), thread: thread(idx) },
					};
				}
				const idx = before ? Number(before.thread.slice("thread-".length)) + 1 : 1;
				const nextIdx = repeatListCursorMode ? 1 : idx;
				return {
					threads: [summary(idx)],
					nextBefore: { lastAt: at(nextIdx), thread: thread(nextIdx) },
				};
			}
			if (name === "qorpera_member_mail_thread") {
				threadCallCount += 1;
				msgSeq += 1;
				const before = args?.p_before as { at: string; kind: string; id: string } | undefined;
				const idx = before ? Number(before.id.slice(-4)) - 500 + 1 : 1;
				const cursorId = repeatCursorMode ? id(500) : id(500 + idx);
				const cursorAt = repeatCursorMode ? at(500) : at(500 + idx);
				return {
					thread: mainThread,
					address: ADDRESS.address,
					messages: [received(msgSeq)],
					more: true,
					nextBefore: { at: cursorAt, kind: "received", id: cursorId },
					waiting: [],
				};
			}
			return origRpc(name, args, signal);
		});
		const reader = new CompanyMail(controller, f.cloud, accountsFake(), (state) =>
			controller.store.set({ mail: state }),
		);
		cleanup.push(() => reader.dispose());
		await reader.open();
		expect(signals.length).toBeGreaterThanOrEqual(3);

		reader.watch([{}], [mainThread], () => true);
		await vi.advanceTimersByTimeAsync(1);
		const listKey = Object.keys(controller.store.get().mail!.lists)[0]!;
		for (let i = 0; i < 12; i++) {
			reader.older(listKey);
			await vi.advanceTimersByTimeAsync(1);
		}
		expect(controller.store.get().mail!.lists[listKey]!.pages).toBe(13);

		reader.olderMessages(mainThread);
		await vi.advanceTimersByTimeAsync(1);
		expect(controller.store.get().mail!.threads[mainThread]?.status).toBe("ready");

		listCallCount = 0;
		threadCallCount = 0;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(listCallCount).toBe(10);
		expect(threadCallCount).toBe(10);
		const listAfterPoll = controller.store.get().mail!.lists[listKey]!;
		expect(listAfterPoll.pages).toBe(13);
		expect(listAfterPoll.threads.map((item) => item.thread)).toEqual(
			Array.from({ length: 13 }, (_, index) => thread(index + 1)),
		);

		promoteThread13Mode = true;
		listCallCount = 0;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(listCallCount).toBe(10);
		const listAfterPromote = controller.store.get().mail!.lists[listKey]!;
		expect(listAfterPromote.pages).toBe(13);
		expect(listAfterPromote.threads.map((item) => item.thread)).toEqual([
			thread(13),
			...Array.from({ length: 12 }, (_, index) => thread(index + 1)),
		]);
		promoteThread13Mode = false;

		repeatListCursorMode = true;
		listCallCount = 0;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(listCallCount).toBe(2);
		repeatListCursorMode = false;

		reader.olderMessages(mainThread);
		await vi.advanceTimersByTimeAsync(1);
		repeatCursorMode = true;
		threadCallCount = 0;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(threadCallCount).toBe(2);

		const pendingSignals: AbortSignal[] = [];
		rpcMock.mockImplementation((_name, _args, signal?: AbortSignal) => {
			if (signal) pendingSignals.push(signal);
			return new Promise(() => {});
		});
		void reader.reread();
		await vi.advanceTimersByTimeAsync(1);
		expect(pendingSignals.length).toBeGreaterThanOrEqual(1);
		expect(pendingSignals.every((s) => !s.aborted)).toBe(true);
		reader.dispose();
		expect(pendingSignals.every((s) => s.aborted)).toBe(true);
	});

	it("supports starring, trashing with undo, archiving, unsubscribing, and blocking senders", async () => {
		const { main, fake } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { fromAddress: "news@promo.example", subject: "Weekly digest" }),
				summary(2, { fromAddress: "web@promo.example", subject: "Web-only newsletter" }),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [received(1, { fromAddress: "news@promo.example", subject: "Weekly digest" })],
				more: false,
				waiting: [],
				unsubscribe: {
					deliveryId: id(910),
					oneClick: true,
					webUrl: "https://promo.example/unsub",
					urls: ["https://promo.example/unsub"],
				},
			};
			mail.reads[thread(2)] = {
				thread: thread(2),
				address: ADDRESS.address,
				messages: [received(2, { fromAddress: "web@promo.example", subject: "Web-only newsletter" })],
				more: false,
				waiting: [],
				unsubscribe: {
					deliveryId: id(911),
					oneClick: false,
					webUrl: "https://promo.example/manage",
					urls: ["https://promo.example/manage"],
				},
			};
		});

		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-star")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(1)],
				p_action: "star",
			}),
		);
		tab(main, "Starred");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Weekly digest");

		tab(main, "Inbox");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Unsubscribe")).toBeDefined());
		button(main, "Unsubscribe")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_unsubscribe").at(-1)).toMatchObject({
				p_thread: thread(1),
				p_delivery_id: id(910),
			}),
		);
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-unsubscribe-status")?.textContent).toBe("Unsubscribed"),
		);

		button(main, "Move to Trash")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(1)],
				p_action: "trash",
			}),
		);
		await vi.waitFor(() => expect(button(main, "Undo")).toBeDefined());
		button(main, "Undo")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(1)],
				p_action: "restore",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));

		lines(main)[1]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector('a[href="https://promo.example/manage"]')).not.toBeNull());
		expect(main.querySelector('a[href="https://promo.example/manage"]')?.getAttribute("rel")).toBe(
			"noopener noreferrer",
		);

		button(main, "Block sender")!.click();
		await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
		button(document.querySelector(".confirm-dialog")!, "Cancel")!.click();
		expect(calls(fake, "qorpera_member_mail_block_sender")).toHaveLength(0);

		button(main, "Block sender")!.click();
		await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
		button(document.querySelector(".confirm-dialog")!, "Block sender")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_block_sender").at(-1)).toMatchObject({
				p_sender: "web@promo.example",
				p_trash_existing: true,
			}),
		);

		tab(main, "Trash");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Web-only newsletter");
		button(lines(main)[0]!, "Restore to Inbox")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(2)],
				p_action: "restore",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(0));

		tab(main, "Inbox");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Archive")).toBeDefined());
		button(main, "Archive")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(1)],
				p_action: "archive",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		tab(main, "Archived");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Weekly digest");
		button(lines(main)[0]!, "Move back to Inbox")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(1)],
				p_action: "unarchive",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(0));

		tab(main, "Addresses");
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-blocked-sender")?.textContent).toBe("web@promo.example"),
		);
		button(main, "Unblock")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_unblock_sender").at(-1)).toMatchObject({
				p_sender: "web@promo.example",
			}),
		);
		await vi.waitFor(() => expect(main.querySelector(".mailbox-blocked")).toBeNull());
	});

	it("rolls back only the failed thread action without clobbering concurrent mutations and shows inline browser_required links", async () => {
		const { f, main, fake } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { fromAddress: "a@outside.example", subject: "Alpha" }),
				summary(2, { fromAddress: "b@outside.example", subject: "Beta" }),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [received(1, { fromAddress: "a@outside.example", subject: "Alpha" })],
				more: false,
				waiting: [],
				unsubscribe: {
					deliveryId: id(915),
					oneClick: true,
					webUrl: "https://outside.example/unsub-portal",
					urls: ["https://outside.example/unsub-portal"],
				},
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(2));

		let rejectStar!: (err: Error) => void;
		const starPending = new Promise<never>((_resolve, reject) => {
			rejectStar = reject;
		});
		const baseRpc = (f.cloud.rpc as unknown as Mock).getMockImplementation()!;
		(f.cloud.rpc as unknown as Mock).mockImplementation(async (fn: string, args: Record<string, unknown>) => {
			if (fn === "qorpera_member_mail_update_threads" && args.p_action === "star") {
				return starPending;
			}
			if (fn === "qorpera_member_mail_unsubscribe") {
				const targetThread = String(args.p_thread);
				const read = fake.reads[targetThread];
				if (read?.unsubscribe) {
					read.unsubscribe = {
						...(read.unsubscribe as Record<string, unknown>),
						status: "browser_required",
						method: "browser",
					};
				}
				return {
					unsubscribeId: id(981),
					thread: targetThread,
					method: "browser",
					status: "browser_required",
					urls: ["https://outside.example/unsub-portal"],
				};
			}
			return baseRpc(fn, args);
		});

		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-star")!.click();
		await vi.waitFor(() =>
			expect(lines(main)[0]!.querySelector(".mailbox-star")?.classList.contains("is-starred")).toBe(true),
		);
		button(lines(main)[1]!, "Move to Trash")!.click();
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));

		rejectStar(new Error("transient network error"));
		await vi.waitFor(() =>
			expect(lines(main)[0]!.querySelector(".mailbox-star")?.classList.contains("is-starred")).toBe(false),
		);
		expect(lines(main)).toHaveLength(1);
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Alpha");

		const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Unsubscribe")).toBeDefined());
		button(main, "Unsubscribe")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector('a[href="https://outside.example/unsub-portal"]')?.textContent).toContain(
				"Open unsubscribe page",
			),
		);
		expect(openSpy).not.toHaveBeenCalled();
	});

	it("hides star, trash, unsubscribe, and block controls for viewers and handles denied blocked-senders reads", async () => {
		const { f, main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1, { starred: true })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				starred: true,
				messages: [received(1)],
				more: false,
				waiting: [],
				unsubscribe: {
					deliveryId: id(912),
					oneClick: true,
					urls: ["https://promo.example/unsub"],
				},
			};
		}, "viewer");

		const baseRpc = (f.cloud.rpc as unknown as Mock).getMockImplementation()!;
		(f.cloud.rpc as unknown as Mock).mockImplementation(async (fn: string, args: Record<string, unknown>) => {
			if (fn === "qorpera_member_mail_blocked_senders") {
				fake.calls.push({ fn, args });
				throw Object.assign(new Error("permission denied"), { code: "42501", denied: true });
			}
			return baseRpc(fn, args);
		});

		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(main.querySelector(".mailbox-star")).toBeNull();
		expect(main.querySelector(".mailbox-row-tools")).toBeNull();
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-message")).not.toBeNull());
		expect(main.querySelector(".mailbox-toolbar-actions")).toBeNull();
		expect(button(main, "Move to Trash")).toBeUndefined();
		expect(button(main, "Unsubscribe")).toBeUndefined();
		expect(button(main, "Block sender")).toBeUndefined();

		button(main, "Back to Inbox")!.click();
		tab(main, "Addresses");
		await vi.waitFor(() => expect(calls(fake, "qorpera_member_mail_blocked_senders")).toHaveLength(1));
		expect(main.querySelector(".mailbox-blocked")).toBeNull();
	});

	it("supports archived toolbar unarchive, trash row restore, block confirm + exact multi-thread Undo, rerun after in-flight list read, and blocked-senders retry", async () => {
		const { f, main, fake } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { fromAddress: "bulk@sender.example", subject: "Inbox one" }),
				summary(2, { fromAddress: "bulk@sender.example", subject: "Inbox two" }),
				summary(3, { fromAddress: "bulk@sender.example", subject: "Archived three", archivedAt: at(10) }),
				summary(4, { fromAddress: "bulk@sender.example", subject: "Already trashed four", trashedAt: at(20) }),
				summary(5, { fromAddress: "keep@other.example", subject: "Keep five" }),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [received(1, { fromAddress: "bulk@sender.example", subject: "Inbox one" })],
				more: false,
				waiting: [],
			};
			mail.reads[thread(3)] = {
				thread: thread(3),
				address: ADDRESS.address,
				archivedAt: at(10),
				messages: [received(3, { fromAddress: "bulk@sender.example", subject: "Archived three" })],
				more: false,
				waiting: [],
			};
		});
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));

		tab(main, "Trash");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		expect(lines(main)[0]!.querySelector(".mailbox-subject")?.textContent).toBe("Already trashed four");
		button(lines(main)[0]!, "Restore to Inbox")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(4)],
				p_action: "restore",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(0));

		tab(main, "Inbox");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(4));
		const restoredFour = lines(main).find(
			(row) => row.querySelector(".mailbox-subject")?.textContent === "Already trashed four",
		)!;
		button(restoredFour, "Move to Trash")!.click();
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));

		tab(main, "Archived");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Move back to Inbox")).toBeDefined());
		button(main, "Move back to Inbox")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(3)],
				p_action: "unarchive",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(0));

		tab(main, "Inbox");
		await vi.waitFor(() => expect(lines(main)).toHaveLength(4));
		lines(main)
			.find((row) => row.querySelector(".mailbox-subject")?.textContent === "Archived three")!
			.querySelector<HTMLButtonElement>(".mailbox-open")!
			.click();
		await vi.waitFor(() => expect(button(main, "Archive")).toBeDefined());
		button(main, "Archive")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(3)],
				p_action: "archive",
			}),
		);
		await vi.waitFor(() => expect(lines(main)).toHaveLength(3));
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(button(main, "Block sender")).toBeDefined());
		button(main, "Block sender")!.click();
		await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
		button(document.querySelector<HTMLElement>(".confirm-dialog")!, "Cancel")!.click();
		await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).toBeNull());
		expect(calls(fake, "qorpera_member_mail_block_sender")).toHaveLength(0);

		button(main, "Block sender")!.click();
		await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
		button(document.querySelector<HTMLElement>(".confirm-dialog")!, "Block sender")!.click();
		await vi.waitFor(() => expect(calls(fake, "qorpera_member_mail_block_sender")).toHaveLength(1));
		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));

		const undo = button(main, "Undo");
		expect(undo).toBeDefined();
		undo!.click();
		await vi.waitFor(() => expect(calls(fake, "qorpera_member_mail_unblock_sender")).toHaveLength(1));
		await vi.waitFor(() =>
			expect(
				calls(fake, "qorpera_member_mail_update_threads").some(
					(call) =>
						call.p_action === "restore" &&
						Array.isArray(call.p_threads) &&
						call.p_threads.length === 3 &&
						call.p_threads.includes(thread(1)) &&
						call.p_threads.includes(thread(2)) &&
						call.p_threads.includes(thread(3)) &&
						!call.p_threads.includes(thread(4)),
				),
			).toBe(true),
		);
		await vi.waitFor(() =>
			expect(
				calls(fake, "qorpera_member_mail_update_threads").some(
					(call) =>
						call.p_action === "archive" &&
						Array.isArray(call.p_threads) &&
						call.p_threads.length === 1 &&
						call.p_threads[0] === thread(3),
				),
			).toBe(true),
		);

		let releaseInflight!: () => void;
		const inflightGate = new Promise<void>((resolve) => {
			releaseInflight = resolve;
		});
		let delayedOnce = false;
		const baseRpc = (f.cloud.rpc as unknown as Mock).getMockImplementation()!;
		(f.cloud.rpc as unknown as Mock).mockImplementation(async (fn: string, args: Record<string, unknown>) => {
			if (fn === "qorpera_member_mail_threads" && !delayedOnce) {
				delayedOnce = true;
				const answer = await baseRpc(fn, args);
				await inflightGate;
				return answer;
			}
			return baseRpc(fn, args);
		});

		const threadsCallsBefore = calls(fake, "qorpera_member_mail_threads").length;
		lines(main)[0]!.querySelector<HTMLButtonElement>(".mailbox-star")!.click();
		await vi.waitFor(() => expect(calls(fake, "qorpera_member_mail_threads").length).toBe(threadsCallsBefore + 1));
		lines(main)[1]!.querySelector<HTMLButtonElement>(".mailbox-star")!.click();
		await vi.waitFor(() =>
			expect(calls(fake, "qorpera_member_mail_update_threads").at(-1)).toMatchObject({
				p_threads: [thread(2)],
				p_action: "star",
			}),
		);
		releaseInflight();
		await vi.waitFor(() => expect(calls(fake, "qorpera_member_mail_threads").length).toBe(threadsCallsBefore + 2));
	});

	it("shows a retryable error in Addresses when loading blocked senders fails transiently", async () => {
		const { f, main, fake } = await mailbox((mail) => {
			mail.threads = [summary(1)];
			mail.blockedSenders = [
				{ id: id(975), sender: "retry@blocked.example", matchKind: "address", createdAt: at(0) },
			];
		});
		let failBlockedOnce = true;
		const baseRpc = (f.cloud.rpc as unknown as Mock).getMockImplementation()!;
		(f.cloud.rpc as unknown as Mock).mockImplementation(async (fn: string, args: Record<string, unknown>) => {
			if (fn === "qorpera_member_mail_blocked_senders" && failBlockedOnce) {
				failBlockedOnce = false;
				fake.calls.push({ fn, args });
				throw new Error("temporary failure");
			}
			return baseRpc(fn, args);
		});

		await vi.waitFor(() => expect(lines(main)).toHaveLength(1));
		tab(main, "Addresses");
		await vi.waitFor(() => expect(main.textContent).toContain("Could not load blocked senders."));
		expect(calls(fake, "qorpera_member_mail_blocked_senders")).toHaveLength(1);
		button(main, "Try again")!.click();
		await vi.waitFor(() =>
			expect(main.querySelector(".mailbox-blocked-sender")?.textContent).toBe("retry@blocked.example"),
		);
		expect(calls(fake, "qorpera_member_mail_blocked_senders")).toHaveLength(2);
	});
});

function handshakeMailFrame(frame: HTMLIFrameElement): {
	readonly init: Record<string, unknown>;
	readonly port: MessagePort;
	readonly messages: unknown[];
} {
	const post = vi.spyOn(frame.contentWindow!, "postMessage");
	const event = new MessageEvent("message", { data: { type: MAIL_READY } });
	Object.defineProperty(event, "source", { value: frame.contentWindow });
	window.dispatchEvent(event);
	expect(post).toHaveBeenCalledTimes(1);
	const [init, , transfer] = (post.mock.calls as unknown[][])[0]!;
	const port = (transfer as MessagePort[])[0]!;
	const messages: unknown[] = [];
	port.addEventListener("message", (msg) => messages.push(msg.data));
	port.start();
	return { init: init as Record<string, unknown>, port, messages };
}

describe("HTML email", () => {
	it("renders an HTML-only received email in a sandboxed iframe and falls back when HTML has no content", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { subject: "[Qorpera] Secret exposed", messages: 2 })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						text: "Plain fallback body.",
						html: "<style>.empty { color: red; }</style>   ",
					}),
					received(2, {
						text: undefined,
						html: '<!doctype html><html><body><h1>Secret detected</h1><p>Check <a href="https://gitguardian.example/i/1">incident</a></p></body></html>',
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		const messages = [...main.querySelectorAll<HTMLElement>(".mailbox-message")];
		expect(messages).toHaveLength(2);

		const htmlBody = messages[1]!.querySelector<HTMLElement>(".mailbox-html-body");
		expect(htmlBody).not.toBeNull();
		expect(htmlBody!.getAttribute("title")).toBe("From outside the company");
		const frame = htmlBody!.querySelector<HTMLIFrameElement>("iframe.mailbox-html-frame")!;
		expect(frame).not.toBeNull();
		expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
		const { init } = handshakeMailFrame(frame);
		expect(init).toMatchObject({ type: MAIL_INIT });
		expect(String(init.bodyHtml)).toContain("<h1>Secret detected</h1>");

		messages[0]!.querySelector<HTMLButtonElement>(".mailbox-fold")!.click();
		const openedFirst = main.querySelectorAll<HTMLElement>(".mailbox-message")[0]!;
		expect(openedFirst.querySelector(".mailbox-html-body")).toBeNull();
		expect(openedFirst.querySelector(".mailbox-text-body")?.textContent).toBe("Plain fallback body.");
	});

	it("shows remote images at once, with no bar to press first", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1)];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						text: undefined,
						html: '<div><p>Newsletter</p><img src="https://cdn.example/banner.png" alt="Banner"><img src="https://track.example/open.gif" width="1" height="1" alt=""></div>',
						htmlTruncated: true,
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		expect(main.querySelector(".mailbox-note")?.textContent).toBe("This email is longer; only its start is shown.");
		expect(main.querySelector(".mailbox-html-bar")).toBeNull();
		expect(button(main, "Show images")).toBeUndefined();
		const { init } = handshakeMailFrame(main.querySelector<HTMLIFrameElement>("iframe.mailbox-html-frame")!);
		expect(String(init.bodyHtml)).toContain("https://cdn.example/banner.png");
		expect(String(init.bodyHtml)).not.toContain("https://track.example/open.gif");
	});

	it("opens clicked links in a new tab, shows Open link when popup is blocked, and prefills Write for mailto", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1)];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						text: undefined,
						html: '<p><a href="https://gitguardian.example/inc/7">View</a></p>',
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		const frame = main.querySelector<HTMLIFrameElement>("iframe.mailbox-html-frame")!;
		const { port } = handshakeMailFrame(frame);

		const fakeTab = { opener: window as unknown };
		const openSpy = vi.spyOn(window, "open").mockReturnValueOnce(fakeTab as unknown as Window);
		port.postMessage({ type: MAIL_OPEN, href: "https://gitguardian.example/inc/7" });
		await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://gitguardian.example/inc/7", "_blank"));
		expect(fakeTab.opener).toBeNull();
		expect(main.querySelector(".mailbox-html-bar")).toBeNull();

		openSpy.mockReturnValueOnce(null);
		port.postMessage({ type: MAIL_OPEN, href: "https://gitguardian.example/inc/8" });
		await vi.waitFor(() => expect(main.querySelector(".mailbox-html-bar a")?.textContent).toBe("Open link"));
		const fallbackLink = main.querySelector<HTMLAnchorElement>(".mailbox-html-bar a")!;
		expect(fallbackLink.getAttribute("href")).toBe("https://gitguardian.example/inc/8");
		expect(fallbackLink.getAttribute("target")).toBe("_blank");
		expect(fallbackLink.getAttribute("rel")).toBe("noopener noreferrer");
		expect(main.querySelector("iframe.mailbox-html-frame")).toBe(frame);

		port.postMessage({ type: MAIL_OPEN, href: "mailto:security@outside.example?subject=Report&body=Details" });
		await vi.waitFor(() => expect(main.querySelector(".mailbox-write-panel")).not.toBeNull());
		expect(main.querySelector("iframe.mailbox-html-frame")).toBe(frame);
		expect(texts(main.querySelector(".mailbox-write-panel")!, ".mailbox-chip-text")).toEqual([
			"security@outside.example",
		]);
		expect(main.querySelector<HTMLInputElement>("[data-focus-key='write-subject']")?.value).toBe("Report");
		expect(main.querySelector<HTMLTextAreaElement>("[data-focus-key='write-text']")?.value).toBe("Details");

		port.postMessage({ type: MAIL_OPEN, href: "mailto:other@outside.example?subject=Overwrite&body=Lost" });
		await vi.waitFor(() =>
			expect(main.querySelector<HTMLAnchorElement>(".mailbox-html-bar a")?.getAttribute("href")).toBe(
				"mailto:other@outside.example?subject=Overwrite&body=Lost",
			),
		);
		expect(texts(main.querySelector(".mailbox-write-panel")!, ".mailbox-chip-text")).toEqual([
			"security@outside.example",
		]);
		expect(main.querySelector<HTMLInputElement>("[data-focus-key='write-subject']")?.value).toBe("Report");
		expect(main.querySelector<HTMLTextAreaElement>("[data-focus-key='write-text']")?.value).toBe("Details");

		expect(
			isMailDraftEmpty({
				to: { chips: [], typed: "" },
				cc: { chips: [], typed: "" },
				subject: "",
				text: "",
			}),
		).toBe(true);
		expect(
			isMailDraftEmpty({
				to: { chips: [], typed: "" },
				cc: { chips: ["cc@outside.example"], typed: "" },
				subject: "",
				text: "",
			}),
		).toBe(false);
		expect(
			isMailDraftEmpty({
				to: { chips: [], typed: "" },
				cc: { chips: [], typed: "cc@outside.example" },
				subject: "",
				text: "",
			}),
		).toBe(false);
	});

	it("keeps mounted HTML iframes in place without reloading when toggling other messages or opening Reply", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [summary(1, { messages: 2 })];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, { text: "Older plain message." }),
					received(2, { text: undefined, html: "<p>Newest HTML body.</p>" }),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		const frame = main.querySelector<HTMLIFrameElement>("iframe.mailbox-html-frame")!;
		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		const ready = new MessageEvent("message", { data: { type: MAIL_READY } });
		Object.defineProperty(ready, "source", { value: frame.contentWindow });
		window.dispatchEvent(ready);
		expect(post).toHaveBeenCalledTimes(1);

		const removeSpy = vi.spyOn(Node.prototype, "removeChild");
		main.querySelector<HTMLButtonElement>(".mailbox-fold")!.click();
		expect(main.querySelectorAll(".mailbox-message")[0]!.querySelector(".mailbox-text-body")?.textContent).toBe(
			"Older plain message.",
		);
		expect(main.querySelector("iframe.mailbox-html-frame")).toBe(frame);
		expect(removeSpy.mock.calls.some((call) => call[0] === frame || (call[0] as Node).contains?.(frame))).toBe(false);

		button(main, "Reply")!.click();
		expect(main.querySelector(".mailbox-reply-box")).not.toBeNull();
		expect(main.querySelector("iframe.mailbox-html-frame")).toBe(frame);
		expect(removeSpy.mock.calls.some((call) => call[0] === frame || (call[0] as Node).contains?.(frame))).toBe(false);
	});

	it("extracts folded snippet and forwarded text from HTML-only messages, hides account HTML, and disposes on leave", async () => {
		const { main } = await mailbox((mail) => {
			mail.threads = [
				summary(1, { messages: 2 }),
				summary(2, { subject: undefined, account: { site: "wolt.example" }, state: "handled" }),
			];
			mail.reads[thread(1)] = {
				thread: thread(1),
				address: ADDRESS.address,
				messages: [
					received(1, {
						text: undefined,
						html: "<style>.x{}</style><p>Earlier <strong>HTML</strong> notice.</p>",
					}),
					received(2, {
						text: undefined,
						html: "<div><h1>Alert</h1><p>Rotate your key immediately.</p></div>",
					}),
				],
				more: false,
				waiting: [],
			};
			mail.reads[thread(2)] = {
				thread: thread(2),
				address: ADDRESS.address,
				messages: [
					received(3, {
						subject: undefined,
						text: undefined,
						html: "<p>Secret OTP 123456</p>",
						account: { site: "wolt.example", lastUsedBy: ada.id, lastUsedAt: at(5) },
					}),
				],
				more: false,
				waiting: [],
			};
		});
		await openFirst(main);
		const first = main.querySelector<HTMLElement>(".mailbox-message")!;
		expect(first.classList.contains("is-folded")).toBe(true);
		expect(first.querySelector(".mailbox-snippet")?.textContent).toBe("Earlier HTML notice.");

		const frame = main.querySelector<HTMLIFrameElement>("iframe.mailbox-html-frame")!;
		button(main, "Forward")!.click();
		const textarea = reply(main).querySelector("textarea")!;
		expect(textarea.value).toContain("Alert");
		expect(textarea.value).toContain("Rotate your key immediately.");

		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		button(main, "Back to Inbox")!.click();
		const lateReady = new MessageEvent("message", { data: { type: MAIL_READY } });
		Object.defineProperty(lateReady, "source", { value: frame.contentWindow });
		window.dispatchEvent(lateReady);
		expect(post).not.toHaveBeenCalled();

		lines(main)[1]!.querySelector<HTMLButtonElement>(".mailbox-open")!.click();
		await vi.waitFor(() => expect(main.querySelector(".mailbox-message.is-account")).not.toBeNull());
		expect(main.querySelector(".mailbox-html-body")).toBeNull();
		disposeMailbox(main);
	});
});
