// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApplication } from "../src/app/application.ts";
import { cofounderArrivalKey, FoundingController, setFoundingIntent } from "../src/app/founding.ts";
import { parseRoute, routeHash } from "../src/app/router.ts";
import { FoundingView } from "../src/app/views/founding.ts";
import { HubController, renderHub } from "../src/app/views/hub.ts";
import { keepWebsiteIdea, relabelNewCompany, renderNewCompany } from "../src/app/views/new-company.ts";
import { settleStartCrown } from "../src/app/views/start-crown.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import { CompanyFoundingApi, parseCompanyFounding } from "../src/cloud/company-founding.ts";
import { companyDisplayName, companyInSentence, isUnnamed } from "../src/ui/company-name.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { deferred, fixture, id, profileA, settle, userA, userB, visibleText } from "./fixtures.ts";
import "./register-lazy.ts";

const table = id(900);
const me = userA.id;
const bo = userB.id;

type Wire = Record<string, unknown>;

function wire(overrides: Wire = {}): Wire {
	return {
		schema: "qorpera.company-founding/v1",
		profileId: table,
		companyName: "Nordlys Kaffe",
		vision: "Specialty coffee.",
		phase: "open",
		revision: 4,
		createdByUserId: me,
		seats: [
			{
				userId: me,
				displayName: "Anna",
				state: "joined",
				role: "Online shop.",
				invitedByUserId: me,
				ready: false,
				modelLoginReady: false,
				creator: true,
			},
			{
				userId: bo,
				displayName: "Bo",
				state: "joined",
				role: "Wholesale.",
				invitedByUserId: me,
				ready: true,
				modelLoginReady: true,
				creator: false,
			},
		],
		waitingFor: [me],
		me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: false },
		start: null,
		...overrides,
	};
}

function mine(changes: Wire, value = wire()): Wire {
	const seats = (value.seats as Wire[]).map((seat) => (seat.userId === me ? { ...seat, ...changes } : seat));
	return { ...value, seats };
}

const stale = (name: string) => new CloudRpcError(name, { message: "The table changed", code: "PT412" }, 412);

describe("founding table wire shape", () => {
	it("reads a table and refuses one that contradicts itself", () => {
		const parsed = parseCompanyFounding(wire());
		expect(parsed.seats.map((seat) => seat.displayName)).toEqual(["Anna", "Bo"]);
		expect(parsed.waitingFor).toEqual([me]);
		expect(parsed.seats[0]).toMatchObject({ modelLoginUsedUp: false, modelLoginResetsAt: null });
		expect(
			parseCompanyFounding(mine({ modelLoginUsedUp: true, modelLoginResetsAt: "2026-11-07T10:12:58Z" })).seats[0],
		).toMatchObject({ modelLoginUsedUp: true });
		expect(() => parseCompanyFounding(wire({ phase: "started" }))).toThrow();
		const seats = wire().seats as unknown[];
		expect(() => parseCompanyFounding(wire({ seats: [seats[0], seats[0]] }))).toThrow();
		expect(() => parseCompanyFounding(wire({ schema: "qorpera.company-founding/v2" }))).toThrow();
	});

	it("reads the company's setup and its Co-Founder's first run, and older answers without them", () => {
		const started = (start: Wire) =>
			parseCompanyFounding(
				wire({
					phase: "started",
					start: { startedAt: "2026-09-28T18:00:00Z", startedByUserId: me, revision: 4, ...start },
				}),
			).start;
		expect(started({ companyReady: false })).toMatchObject({ companySetup: "pending", firstRun: null });
		expect(started({ companyReady: true })).toMatchObject({ companySetup: "ready", firstRun: null });
		expect(started({ companyReady: false, companySetup: "failed", firstRun: null })).toMatchObject({
			companySetup: "failed",
		});
		expect(started({ companyReady: true, companySetup: "ready", firstRun: "waiting_for_login" })).toMatchObject({
			firstRun: "waiting_for_login",
		});
		expect(
			started({
				companyReady: true,
				companySetup: "ready",
				firstRun: "queued",
				firstRunWaitsUntil: "2026-11-07T10:12:58Z",
			}),
		).toMatchObject({ firstRun: "queued", firstRunWaitsUntil: "2026-11-07T10:12:58Z" });
		expect(started({ companyReady: true })).toMatchObject({ firstRunWaitsUntil: null });
		expect(() => started({ companyReady: true, companySetup: "done" })).toThrow();
		expect(() => started({ companyReady: true, companySetup: "ready", firstRun: "later" })).toThrow();
	});

	it("sends each call with the table's id and the revision it was made on", async () => {
		const { cloud } = fixture();
		const rpc = vi.mocked(cloud.rpc).mockResolvedValue(wire());
		const api = new CompanyFoundingApi(cloud);
		await api.open(id(1), "  Nordlys Kaffe ");
		expect(rpc).toHaveBeenLastCalledWith("qorpera_open_company_founding", {
			p_client_creation_id: id(1),
			p_company_name: "Nordlys Kaffe",
		});
		await api.setReady(table, 4, true);
		expect(rpc).toHaveBeenLastCalledWith("qorpera_set_founder_ready", {
			p_profile_id: table,
			p_expected_revision: 4,
			p_ready: true,
		});
		await api.start(table, 4, id(2));
		expect(rpc).toHaveBeenLastCalledWith("qorpera_start_company_founding", {
			p_profile_id: table,
			p_expected_revision: 4,
			p_client_start_id: id(2),
		});
		rpc.mockResolvedValueOnce({ state: "declined", profileId: table });
		await expect(api.respond(table, false)).resolves.toBeNull();
		rpc.mockResolvedValueOnce(wire({ profileId: id(901) }));
		await expect(api.read(table)).rejects.toThrow();
	});
});

/** jsdom has no matchMedia; the crown over the box asks it about reduced motion. */
const stubMotion = () =>
	vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));

describe("founding table", () => {
	let container: HTMLElement;
	let controller: FoundingController | undefined;
	beforeEach(() => {
		stubMotion();
		container = document.createElement("div");
		document.body.append(container);
	});
	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		container.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		location.hash = "";
	});

	function mount(rpc: (name: string, args: Record<string, unknown>) => unknown, onCompanyReady?: () => void) {
		const f = fixture();
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		vi.mocked(f.cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			calls.push({ name, args });
			return rpc(name, args);
		});
		const seatChanges = vi.fn();
		controller = new FoundingController(f.api, me, table, {
			currentUserId: () => me,
			onSeatChanged: seatChanges,
			...(onCompanyReady ? { onCompanyReady } : {}),
		});
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		const named = (name: string) => calls.filter((call) => call.name === name).map((call) => call.args);
		return { ...f, view, calls, named, seatChanges };
	}

	const buttonNamed = (label: string) =>
		[...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);

	it("leaves the name field empty for a company with no name yet, and says the company where a name would stand", async () => {
		const { named } = mount((name, args) =>
			name === "qorpera_update_company_founding"
				? wire({ companyName: String(args.p_company_name), revision: 5 })
				: wire({ companyName: "No name yet" }),
		);
		await settle();
		const field = container.querySelector<HTMLInputElement>("input.hero-name")!;
		expect([field.value, field.placeholder]).toEqual(["", "Name your company"]);
		expect(container.querySelector(".founding-start")?.textContent).toBe("Start the company");
		expect(visibleText(container)).toContain("Everyone at the table becomes a founder of the company.");
		field.focus();
		field.blur();
		await settle();
		expect(named("qorpera_update_company_founding")).toEqual([]);
		field.focus();
		field.value = "Lerværket";
		field.dispatchEvent(new Event("input"));
		field.blur();
		await settle();
		expect(named("qorpera_update_company_founding").map((args) => args.p_company_name)).toEqual(["Lerværket"]);
	});

	it("asks you to connect ChatGPT before Ready, and keeps Start off until everyone is ready", async () => {
		mount(() => wire());
		await settle();
		const text = visibleText(container);
		expect(text).toContain("Connect ChatGPT");
		expect(text).toContain("Invite friends");
		expect(container.querySelector(".founding-head label")).toBeNull();
		expect(container.querySelector<HTMLInputElement>("input#foundingName")?.placeholder).toBe("Name your company");
		expect(container.querySelector(".founding-sub")?.hasAttribute("hidden")).toBe(true);
		expect(container.querySelector(".founding-role-mine")).toBeNull();
		expect(container.querySelector(".founding-actions .founding-cancel + .founding-ready")).not.toBeNull();
		expect(text).toContain("Waiting for you to be ready");
		expect(text).toContain("Everyone at the table becomes a founder of Nordlys Kaffe.");
		expect(container.querySelector<HTMLButtonElement>(".founding-start")?.disabled).toBe(true);
		// No payment step or billing text anywhere at the table.
		expect(text.toLowerCase()).not.toMatch(/billing|payment|plan|credit|computer hours|pays/);
	});

	it("cancels the new company with the red Cancel beside Start, once the other seats are gone", async () => {
		let server = wire();
		const { api } = mount(() => server);
		const deleted = vi.spyOn(api, "deleteProfile").mockResolvedValue();
		await settle();
		const cancel = container.querySelector<HTMLButtonElement>(".founding-actions .founding-cancel")!;
		expect(cancel.textContent).toBe("Cancel");
		expect(cancel.classList.contains("btn-danger")).toBe(true);
		// Bo is still at the table: his seat goes first.
		expect(cancel.disabled).toBe(true);
		const hint = [...container.querySelectorAll<HTMLElement>(".founding-hint")].find(
			(line) => line.textContent === "To cancel, remove the other seats first.",
		)!;
		expect(hint.hidden).toBe(false);
		expect(buttonNamed("Close the table")).toBeUndefined();
		server = wire({ seats: [(wire().seats as Wire[])[0]], waitingFor: [] });
		await controller!.refresh();
		await settle();
		expect(cancel.disabled).toBe(false);
		expect(hint.hidden).toBe(true);
		cancel.click();
		await settle();
		const dialog = document.querySelector<HTMLElement>(".modal")!;
		expect(dialog.textContent).toContain("Cancel Nordlys Kaffe? It will not be started.");
		[...dialog.querySelectorAll<HTMLButtonElement>("button")]
			.find((item) => item.textContent === "Cancel company")!
			.click();
		await settle();
		expect(deleted).toHaveBeenCalledWith(table);
	});

	it("shows Cancel only to the table's owner", async () => {
		mount(() => wire({ me: { userId: me, state: "joined", canEdit: true, canManage: false, canStart: false } }));
		await settle();
		expect(container.querySelector(".founding-cancel")?.hasAttribute("hidden")).toBe(true);
		expect(buttonNamed("Leave the table")).toBeDefined();
	});

	it("keeps what you are typing, its caret and focus, across refreshes, and saves only when you leave it", async () => {
		const { named } = mount(() => wire());
		await settle();
		const field = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		field.focus();
		field.value = "Specialty coffee. And roasting in Aar";
		field.setSelectionRange(5, 5);
		await controller!.refresh();
		await settle();
		// The same field, untouched, with nothing saved.
		expect(container.querySelector("textarea.founding-vision")).toBe(field);
		expect(document.activeElement).toBe(field);
		expect(field.value).toBe("Specialty coffee. And roasting in Aar");
		expect(field.selectionStart).toBe(5);
		expect(named("qorpera_update_company_founding")).toEqual([]);
		field.value = "Specialty coffee. And roasting in Aarhus.";
		field.blur();
		await settle();
		expect(named("qorpera_update_company_founding")).toEqual([
			{
				p_profile_id: table,
				p_expected_revision: 4,
				p_company_name: "Nordlys Kaffe",
				p_vision: "Specialty coffee. And roasting in Aarhus.",
			},
		]);
	});

	it("lets an untouched field follow another founder's change, and never saves it back", async () => {
		let server = wire();
		const { named } = mount(() => server);
		await settle();
		const name = container.querySelector<HTMLInputElement>("input#foundingName")!;
		name.focus();
		// Bo renames the company while Anna's cursor sits in the name, untouched.
		server = wire({ companyName: "Nordlys Roastery", revision: 5 });
		await controller!.refresh();
		await settle();
		expect(name.value).toBe("Nordlys Roastery");
		expect(document.activeElement).toBe(name);
		name.blur();
		await settle();
		expect(named("qorpera_update_company_founding")).toEqual([]);
	});

	it("keeps a space or new line you just typed across a refresh", async () => {
		const { named } = mount(() => wire());
		await settle();
		const name = container.querySelector<HTMLInputElement>("input#foundingName")!;
		name.focus();
		name.value = "Nordlys Kaffe ";
		await controller!.refresh();
		await settle();
		expect(name.value).toBe("Nordlys Kaffe ");
		name.value = "Nordlys Kaffe Roastery";
		name.blur();
		await settle();
		expect(named("qorpera_update_company_founding").map((args) => args.p_company_name)).toEqual([
			"Nordlys Kaffe Roastery",
		]);
	});

	it("never puts back old text for a space you typed while another founder changed the field", async () => {
		let server = wire();
		const { named } = mount(() => server);
		await settle();
		const name = container.querySelector<HTMLInputElement>("input#foundingName")!;
		name.focus();
		name.value = "Nordlys Kaffe ";
		name.setSelectionRange(name.value.length, name.value.length);
		server = wire({ companyName: "Nordlys Roastery", revision: 5 });
		await controller!.refresh();
		await settle();
		expect(name.value).toBe("Nordlys Roastery");
		// The caret was at the end, and stays at the end of the new name.
		expect(name.selectionStart).toBe("Nordlys Roastery".length);
		name.blur();
		await settle();
		expect(named("qorpera_update_company_founding")).toEqual([]);
	});

	it("keeps the idea box and focus when someone joins or is invited while you type", async () => {
		let server = wire();
		const { named } = mount(() => server);
		await settle();
		const field = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		field.focus();
		field.value = "Specialty coffee. And roasting in Aar";
		server = wire({
			seats: [
				...(wire().seats as Wire[]),
				{
					userId: id(903),
					displayName: "Dag",
					state: "invited",
					role: "",
					invitedByUserId: bo,
					ready: false,
					modelLoginReady: false,
					creator: false,
				},
			],
		});
		await controller!.refresh();
		await settle();
		expect(container.querySelectorAll(".founding-seat:not(.founding-seat-invite)").length).toBe(3);
		expect(container.querySelector("textarea.founding-vision")).toBe(field);
		expect(document.activeElement).toBe(field);
		expect(named("qorpera_update_company_founding")).toEqual([]);
	});

	it("says a used-up login is used up and when it resets, and Start still works alone", async () => {
		const resets = "2026-11-07T10:12:58Z";
		mount(() => {
			const alone = mine({ modelLoginReady: true, modelLoginUsedUp: true, modelLoginResetsAt: resets });
			return { ...alone, seats: (alone.seats as Wire[]).slice(0, 1), waitingFor: [me] };
		});
		await settle();
		const text = visibleText(container);
		expect(text).toContain("ChatGPT used up · resets");
		expect(text).not.toContain("ChatGPT not connected");
		expect(text).toContain("Your ChatGPT is used up until");
		expect(container.querySelector<HTMLButtonElement>(".founding-start")!.disabled).toBe(false);
	});

	it("asks for the Ready that was shown, so a double click does not undo it", async () => {
		let server = mine({ modelLoginReady: true });
		const { named } = mount((name, args) => {
			if (name === "qorpera_set_founder_ready") server = mine({ ready: args.p_ready, modelLoginReady: true });
			return server;
		});
		await settle();
		const ready = buttonNamed("Ready")!;
		ready.click();
		ready.click();
		await settle();
		expect(named("qorpera_set_founder_ready").map((args) => args.p_ready)).toEqual([true, true]);
		expect(ready.textContent).toBe("Ready ✓");
	});

	it("keeps the page (and so its scroll) and your focused button across refreshes", async () => {
		mount(() => mine({ modelLoginReady: true }));
		await settle();
		const page = container.querySelector(".founding-page");
		const ready = buttonNamed("Ready")!;
		ready.focus();
		await controller!.refresh();
		await settle();
		expect(container.querySelector(".founding-page")).toBe(page);
		expect(document.activeElement).toBe(ready);
	});

	it("keeps unsaved text and the error when a save fails, until your next action", async () => {
		mount((name) => {
			if (name === "qorpera_update_company_founding") throw new Error("Failed to fetch");
			return wire();
		});
		await settle();
		const vision = container.querySelector<HTMLTextAreaElement>(".founding-vision")!;
		vision.focus();
		vision.value = "Specialty coffee, roasted in Aarhus.";
		vision.blur();
		await settle();
		await controller!.refresh();
		await settle();
		expect(vision.value).toBe("Specialty coffee, roasted in Aarhus.");
		expect(visibleText(container)).toContain(
			"Qorpera can't be reached right now. Check your connection and try again.",
		);
	});

	it("sends a description again on a table that moved, with the other founder's new name", async () => {
		let server = wire();
		const { named } = mount((name, args) => {
			if (name === "qorpera_update_company_founding") {
				if (args.p_expected_revision !== server.revision) throw stale(name);
				server = { ...server, companyName: args.p_company_name, vision: args.p_vision, revision: 6 };
			}
			return server;
		});
		await settle();
		// Bo renames the company; this tab has not seen it yet.
		server = { ...server, companyName: "Nordlys Roastery", revision: 5 };
		const vision = container.querySelector<HTMLTextAreaElement>(".founding-vision")!;
		vision.focus();
		vision.value = "Specialty coffee, roasted in Aarhus.";
		vision.blur();
		await settle();
		expect(
			named("qorpera_update_company_founding").map((args) => [args.p_expected_revision, args.p_company_name]),
		).toEqual([
			[4, "Nordlys Kaffe"],
			[5, "Nordlys Roastery"],
		]);
		expect(server.companyName).toBe("Nordlys Roastery");
		expect(controller!.store.get().error).toBeUndefined();
	});

	it("never lets a read that started before your edit put the older table back", async () => {
		const slow = deferred<Wire>();
		let reads = 0;
		mount((name) => {
			if (name === "qorpera_read_company_founding") return ++reads === 2 ? slow.promise : wire();
			if (name === "qorpera_update_company_founding") return wire({ companyName: "Nordlys Roastery", revision: 5 });
			return wire();
		});
		await settle();
		const reading = controller!.refresh();
		await controller!.rename("Nordlys Roastery");
		slow.resolve(wire());
		await reading;
		await settle();
		expect(controller!.store.get().table?.companyName).toBe("Nordlys Roastery");
		expect(controller!.store.get().table?.revision).toBe(5);
	});

	it("counts Ready after your own idea save, and never on a table someone else changed", async () => {
		let server = mine({ modelLoginReady: true });
		const { named } = mount((name, args) => {
			if (name === "qorpera_update_company_founding")
				server = mine({ modelLoginReady: true }, wire({ vision: args.p_vision, revision: 5 }));
			if (name === "qorpera_set_founder_ready") {
				if (args.p_expected_revision !== server.revision) throw stale(name);
				server = mine({ ready: true, modelLoginReady: true }, { ...server });
			}
			return server;
		});
		await settle();
		// Type in the idea box, then press Ready: the idea saves as the box loses focus, and Ready follows.
		const field = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		field.focus();
		field.value = "Specialty coffee. Roasting.";
		const ready = buttonNamed("Ready")!;
		field.blur();
		ready.click();
		await settle();
		expect(named("qorpera_set_founder_ready")).toEqual([
			{ p_profile_id: table, p_expected_revision: 5, p_ready: true },
		]);
		expect(buttonNamed("Ready ✓")).toBe(ready);

		// Someone else's change (revision 7) after the page showed revision 5: the server refuses.
		server = mine({ ready: false, modelLoginReady: true }, wire({ revision: 7 }));
		await controller!.setReady(5, false);
		await settle();
		expect(named("qorpera_set_founder_ready").at(-1)).toEqual({
			p_profile_id: table,
			p_expected_revision: 5,
			p_ready: false,
		});
		expect(controller!.store.get().error).toContain("The table changed");
	});

	it("stops asking once you have left, and tells the hub", async () => {
		vi.useFakeTimers();
		const { named, seatChanges } = mount((name) =>
			name === "qorpera_remove_company_founder" ? { state: "left", profileId: table } : wire(),
		);
		await vi.advanceTimersByTimeAsync(10);
		await vi.advanceTimersByTimeAsync(6000);
		expect(named("qorpera_read_company_founding").length).toBeGreaterThan(1);
		expect(await controller!.leave()).toBe(true);
		expect(controller!.store.get().gone).toBe("left");
		expect(seatChanges).toHaveBeenCalled();
		const reads = named("qorpera_read_company_founding").length;
		await vi.advanceTimersByTimeAsync(20000);
		expect(named("qorpera_read_company_founding").length).toBe(reads);
		expect(visibleText(container)).toContain("You left the table.");
	});

	it("stops asking once it is disposed", async () => {
		vi.useFakeTimers();
		const { named } = mount(() => wire());
		await vi.advanceTimersByTimeAsync(10);
		controller!.dispose();
		const reads = named("qorpera_read_company_founding").length;
		await vi.advanceTimersByTimeAsync(20000);
		expect(named("qorpera_read_company_founding").length).toBe(reads);
	});

	it("closes the ChatGPT panel, and stops it, once your account is connected", async () => {
		let connected = false;
		mount((name) => (name === "qorpera_read_company_founding" ? mine({ modelLoginReady: connected }) : wire()));
		await settle();
		buttonNamed("Connect ChatGPT")!.click();
		await settle();
		const panel = container.querySelector<HTMLElement>(".founding-connect")!;
		const body = panel.lastElementChild!;
		expect(panel.hidden).toBe(false);
		expect(body.childElementCount).toBe(1);
		connected = true;
		await controller!.refresh();
		await settle();
		expect(panel.hidden).toBe(true);
		expect(controller!.store.get().connectOpen).toBe(false);
		// The accounts panel was disposed, which takes its element off the page.
		expect(body.childElementCount).toBe(0);
	});

	it("tells a founder without ChatGPT that the company waits, with one button that starts the sign-in", async () => {
		mount((name) =>
			name === "qorpera_read_company_founding"
				? mine({ modelLoginReady: false })
				: name === "qorpera_list_member_native_execution_connections"
					? { compute_identity: null, connections: [] }
					: wire(),
		);
		await settle();
		buttonNamed("Connect ChatGPT")!.click();
		await settle();
		const panel = container.querySelector<HTMLElement>(".founding-connect")!;
		expect(panel.textContent).toContain("Get one from OpenAI first; Nordlys Kaffe waits here.");
		expect(panel.querySelector(".connection-add")?.textContent).toBe("Add ChatGPT subscription");
	});

	it("shows an invitation with Join and Decline, and no Start", async () => {
		const { seatChanges } = mount((name) => {
			if (name === "qorpera_respond_company_founding") return { state: "declined", profileId: table };
			return wire({
				seats: [
					{ ...(wire().seats as Wire[])[1], userId: bo, displayName: "Bo", creator: true },
					{
						userId: me,
						displayName: "Anna",
						state: "invited",
						role: "",
						invitedByUserId: bo,
						ready: false,
						modelLoginReady: false,
						creator: false,
					},
				],
				createdByUserId: bo,
				me: { userId: me, state: "invited", canEdit: false, canManage: false, canStart: false },
			});
		});
		await settle();
		const text = visibleText(container);
		expect(text).toContain("Bo invited you to start Nordlys Kaffe together.");
		expect(text).toContain("Join the table");
		expect(container.querySelector<HTMLElement>(".founding-bar")?.hidden).toBe(true);
		expect(container.querySelector("textarea.founding-vision")).toBeNull();
		buttonNamed("Decline")!.click();
		await settle();
		expect(controller!.store.get().gone).toBe("declined");
		expect(seatChanges).toHaveBeenCalled();
	});

	it("keeps one crown from the table's first read to the open table", async () => {
		const read = deferred<unknown>();
		const { view } = mount(() => read.promise);
		const crown = document.querySelector(".start-crown");
		expect(crown?.isConnected).toBe(true);
		settleStartCrown();
		view.update();
		await settle();
		expect(crown?.isConnected).toBe(true);
		read.resolve(wire());
		await settle();
		expect(container.querySelector("textarea.founding-vision")).not.toBeNull();
		expect(document.querySelector(".start-crown")).toBe(crown);
		controller!.dispose();
		settleStartCrown();
		await settle();
		expect(crown?.isConnected).toBe(false);
	});

	it("after Start, shows the founders on the starting scene and opens the company once it is ready", async () => {
		let started = false;
		let ready = false;
		mount((name) => {
			if (name === "qorpera_start_company_founding") started = true;
			if (!started)
				return mine(
					{ ready: true, modelLoginReady: true },
					wire({
						waitingFor: [],
						me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: true },
					}),
				);
			return wire({
				phase: "started",
				vision: "",
				seats: (wire().seats as Wire[]).map((seat) => ({ ...seat, role: "", ready: false })),
				waitingFor: [],
				me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
				start: { startedAt: "2026-09-28T18:00:00Z", startedByUserId: me, revision: 4, companyReady: ready },
			});
		});
		await settle();
		sessionStorage.removeItem(cofounderArrivalKey(table));
		container.querySelector<HTMLButtonElement>(".founding-start")!.click();
		await settle();
		let text = visibleText(container);
		expect(container.querySelector(".founding-starting")).not.toBeNull();
		expect(text).toContain("Your Co-Founder is getting ready");
		expect(text).toContain("Anna and Bo own it now.");
		// The Co-Founder's arrival plays from its first frame in this tab (the hint Interfaces' layer reads once).
		expect(Number(sessionStorage.getItem(cofounderArrivalKey(table)))).toBeGreaterThan(0);
		sessionStorage.removeItem(cofounderArrivalKey(table));
		ready = true;
		await controller!.refresh();
		await settle();
		text = visibleText(container);
		expect(text).toContain("Open Nordlys Kaffe");
	});

	it("opens the company by itself once it is made and its Co-Founder's first run is on its way, once", async () => {
		let firstRun: string | null = null;
		let ready = false;
		const opened = vi.fn();
		mount(
			() =>
				wire({
					phase: "started",
					vision: "",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-09-28T18:00:00Z",
						startedByUserId: me,
						revision: 4,
						companyReady: ready,
						companySetup: ready ? "ready" : "pending",
						firstRun,
					},
				}),
			opened,
		);
		await settle();
		expect(opened).not.toHaveBeenCalled();
		ready = true;
		firstRun = "queued";
		await controller!.refresh();
		await settle();
		expect(opened).toHaveBeenCalledOnce();
		firstRun = "started";
		await controller!.refresh();
		await settle();
		expect(opened).toHaveBeenCalledOnce();
	});

	it("stays on the table when the made company's Co-Founder waits for a login, so the page can say why", async () => {
		const opened = vi.fn();
		mount(
			() =>
				wire({
					phase: "started",
					vision: "",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-09-28T18:00:00Z",
						startedByUserId: me,
						revision: 4,
						companyReady: true,
						companySetup: "ready",
						firstRun: "waiting_for_login",
					},
				}),
			opened,
		);
		await settle();
		expect(opened).not.toHaveBeenCalled();
		expect(visibleText(container)).toContain("The Co-Founder has not started");
	});

	it("stays on the table while the Co-Founder's first run waits for a used-up login, and says when it begins", async () => {
		const opened = vi.fn();
		mount(
			() =>
				wire({
					phase: "started",
					vision: "",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-11-05T15:00:00Z",
						startedByUserId: me,
						revision: 4,
						companyReady: true,
						companySetup: "ready",
						firstRun: "queued",
						firstRunWaitsUntil: "2026-11-07T10:12:58Z",
					},
				}),
			opened,
		);
		await settle();
		expect(opened).not.toHaveBeenCalled();
		const text = visibleText(container);
		expect(text).toContain("The Co-Founder begins by itself at");
		expect(text).toContain("Open Nordlys Kaffe");
	});

	it("says when the company could not be set up, or its Co-Founder could not start, instead of waiting forever", async () => {
		let start: Wire = { companyReady: false, companySetup: "failed", firstRun: null };
		mount(() =>
			wire({
				phase: "started",
				vision: "",
				waitingFor: [],
				me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
				start: { startedAt: "2026-09-28T18:00:00Z", startedByUserId: me, revision: 4, ...start },
			}),
		);
		await settle();
		let text = visibleText(container);
		expect(text).toContain("Nordlys Kaffe could not be set up");
		expect(text).toContain("Setting up Nordlys Kaffe failed. It waits for us to set it up again");
		expect(text).not.toContain("Preparing Nordlys Kaffe");
		// The operator requeued it, and it was made; no login of the starter could pay for the first run.
		start = { companyReady: true, companySetup: "ready", firstRun: "waiting_for_login" };
		await controller!.refresh();
		await settle();
		text = visibleText(container);
		expect(text).toContain("Open Nordlys Kaffe");
		expect(text).toContain("The Co-Founder has not started: no ChatGPT account could pay for its first run.");
		// A first run that is under way says nothing more.
		start = { companyReady: true, companySetup: "ready", firstRun: "started" };
		await controller!.refresh();
		await settle();
		expect(visibleText(container)).not.toContain("The Co-Founder has not started");
		start = { companyReady: true, companySetup: "ready", firstRun: "failed" };
		await controller!.refresh();
		await settle();
		expect(visibleText(container)).toContain("The Co-Founder's first run did not start.");
	});

	it("keeps reading a made company while its first run is queued, so a failure shows, and stops after", async () => {
		vi.useFakeTimers();
		let firstRun = "queued";
		const reads = vi.fn();
		mount((name) => {
			if (name === "qorpera_read_company_founding") reads();
			return wire({
				phase: "started",
				vision: "",
				waitingFor: [],
				me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
				start: {
					startedAt: "2026-09-28T18:00:00Z",
					startedByUserId: me,
					revision: 4,
					companyReady: true,
					companySetup: "ready",
					firstRun,
				},
			});
		});
		await vi.advanceTimersByTimeAsync(10);
		const first = reads.mock.calls.length;
		await vi.advanceTimersByTimeAsync(3000);
		expect(reads.mock.calls.length).toBeGreaterThan(first);
		firstRun = "failed";
		await vi.advanceTimersByTimeAsync(3000);
		expect(visibleText(container)).toContain("The Co-Founder's first run did not start.");
		// Settled: no more reads.
		const settled = reads.mock.calls.length;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(reads.mock.calls.length).toBe(settled);
	});
});

describe("hub with founding tables", () => {
	beforeEach(stubMotion);
	afterEach(() => {
		location.hash = "";
		vi.unstubAllGlobals();
	});

	it("opens a table for a new company and lists invitations to tables", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		vi.mocked(api.listCompanyFoundings).mockResolvedValue([
			{
				profileId: id(902),
				companyName: "Havn",
				phase: "open",
				myState: "invited",
				invitedByDisplayName: "Bo",
				joined: 1,
			},
		]);
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			if (name === "qorpera_open_company_founding") return wire();
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		await hub.refresh();
		const container = document.createElement("div");
		vi.mocked(api.listProfiles).mockResolvedValue([]);
		await hub.refresh();
		renderHub(hub, container);
		// No company yet: the new-company box is the hub, with the seat Bo saved under it.
		expect(container.querySelector(".hub-welcome")).not.toBeNull();
		expect(container.querySelector(".hero-idea")).not.toBeNull();
		expect(visibleText(container)).toContain("Bo saved you a seat at Havn.");
		expect(container.querySelector<HTMLAnchorElement>(".hero-invitation")?.getAttribute("data-href")).toBe(
			`#/found/${id(902)}`,
		);
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).toHaveBeenCalledWith(
			"qorpera_open_company_founding",
			expect.objectContaining({ p_company_name: "Nordlys Kaffe" }),
		);
		expect(location.hash).toBe(`#/found/${table}`);
		hub.dispose();
	});

	it("creates no company while the lobby is off or missing, and says it is paused", async () => {
		const { api, cloud } = fixture();
		const missing = (name: string) => new CloudRpcError(name, { message: "missing", code: "PGRST202" }, 404);
		vi.mocked(api.companyFoundingAvailable).mockRejectedValue(missing("qorpera_company_founding_available"));
		vi.mocked(api.listCompanyFoundings).mockRejectedValue(missing("qorpera_list_company_foundings"));
		const hub = new HubController(api, me);
		await hub.refresh();
		expect(hub.store.get()).toMatchObject({ foundingAvailable: false, tables: [], loaded: true });
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).not.toHaveBeenCalled();
		expect(hub.store.get().error).toBe("Creating a company is paused. Try again later.");
		// Switched off on purpose (the lobby's rollback): the same.
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(false);
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).not.toHaveBeenCalled();
		expect(hub.store.get().error).toBe("Creating a company is paused. Try again later.");
		hub.dispose();
	});

	it("keeps nothing of an idea with an API key in it, and starts once the key is taken out", async () => {
		const { api, cloud } = fixture();
		const hub = new HubController(api, me);
		await hub.refresh();
		sessionStorage.clear();
		expect(await hub.startFromIdea("A shop that uses sk-ant-api03-FixtureKeyNotReal0123456789", "start")).toBe(false);
		expect(hub.store.get()).toMatchObject({ error: expect.stringContaining("so it was not sent") });
		expect(hub.store.get().creationRetry).toBeUndefined();
		expect(sessionStorage.length).toBe(0);
		expect(cloud.rpc).not.toHaveBeenCalledWith("qorpera_open_company_founding", expect.anything());
		hub.dispose();
	});

	it('drops a creation the old "create at once" form left, so it never blocks a table', () => {
		const { api } = fixture();
		const key = `qorpera-web-creation/v1/${api.cloud.config.projectUrl}/${me}`;
		sessionStorage.setItem(key, JSON.stringify({ name: "Old", clientCreationId: id(950) }));
		const hub = new HubController(api, me);
		expect(hub.store.get().creationRetry).toBeUndefined();
		expect(sessionStorage.getItem(key)).toBeNull();
		hub.dispose();
		sessionStorage.setItem(key, JSON.stringify({ name: "Table", clientCreationId: id(951), table: true }));
		const kept = new HubController(api, me);
		expect(kept.store.get().creationRetry).toEqual({ name: "Table", clientCreationId: id(951) });
		kept.dispose();
		sessionStorage.setItem(
			key,
			JSON.stringify({ name: "", clientCreationId: id(952), table: true, intent: "start" }),
		);
		const unnamed = new HubController(api, me);
		expect(unnamed.store.get().creationRetry).toEqual({ name: "", clientCreationId: id(952), intent: "start" });
		const container = document.createElement("div");
		unnamed.store.set({ loading: false, loaded: true, profiles: [{ ...profileA }] });
		renderHub(unnamed, container, { userId: me, name: "Anna" });
		expect(visibleText(container)).toContain("Resume creating the company");
		unnamed.dispose();
		sessionStorage.removeItem(key);
	});

	it("asks whether tables are on at every press, never from an older read", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockRejectedValue(new Error("Failed to fetch"));
		vi.mocked(api.listCompanyFoundings).mockRejectedValue(new Error("Failed to fetch"));
		const hub = new HubController(api, me);
		await hub.refresh();
		expect(hub.store.get().foundingAvailable).toBeUndefined();
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).not.toHaveBeenCalled();
		expect(hub.store.get().error).toContain(
			"Qorpera can't be reached right now. Check your connection and try again.",
		);
		// A tab that read "on" earlier still asks again; the cloud has switched the lobby off since.
		hub.store.set({ foundingAvailable: true });
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(false);
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).not.toHaveBeenCalled();
		// Once the cloud answers that tables are on, the same button opens a table.
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		vi.mocked(cloud.rpc).mockResolvedValue(wire());
		await hub.createCompany("Nordlys Kaffe");
		expect(cloud.rpc).toHaveBeenCalledWith("qorpera_open_company_founding", expect.anything());
		hub.dispose();
	});
});

describe("hub round 3: pick a company, or start one from an idea", () => {
	let container: HTMLElement;
	const controllers: FoundingController[] = [];
	beforeEach(() => {
		stubMotion();
		container = document.createElement("div");
		document.body.append(container);
	});
	afterEach(() => {
		for (const controller of controllers.splice(0)) controller.dispose();
		container.remove();
		location.hash = "";
		sessionStorage.clear();
		vi.unstubAllGlobals();
	});

	it("draws each company, table and invitation as a figure and a name, then New company", async () => {
		const { api } = fixture();
		vi.mocked(api.listCompanyFoundings).mockResolvedValue([
			{
				profileId: id(903),
				companyName: "Strand",
				phase: "open",
				myState: "joined",
				invitedByDisplayName: null,
				joined: 1,
			},
			{
				profileId: id(902),
				companyName: "Havn",
				phase: "open",
				myState: "invited",
				invitedByDisplayName: "Bo",
				joined: 1,
			},
		]);
		const hub = new HubController(api, me);
		await hub.refresh();
		renderHub(hub, container, { userId: me, name: "Anna Holm" });
		expect(visibleText(container)).toContain("Welcome back, Anna.");
		expect(visibleText(container)).toContain("Pick a company.");
		const tiles = [...container.querySelectorAll<HTMLAnchorElement>("a.company-card")].map((tile) => [
			tile.querySelector(".company-name")?.textContent,
			tile.getAttribute("data-href"),
		]);
		expect(tiles).toEqual([
			[profileA.profileName, `#/c/${profileA.profileId}`],
			["Strand", `#/found/${id(903)}`],
			["Havn", `#/found/${id(902)}`],
			["New company", "#/new"],
		]);
		// The invitation shows who asked; no tile carries a role, a date or a status line.
		expect(container.querySelector(".company-card-invite .company-inviter")).not.toBeNull();
		expect(visibleText(container)).not.toMatch(/since|waits for you|Opens a table/);
		hub.dispose();
	});

	it("deletes a company a founder right-clicks, after the typed name, and drops its tile", async () => {
		const { api } = fixture();
		const deleted = vi.spyOn(api, "deleteProfile").mockResolvedValue();
		const leave = vi.spyOn(api, "leaveProfile").mockResolvedValue();
		const hub = new HubController(api, me);
		await hub.refresh();
		renderHub(hub, container, { userId: me, name: "Anna Holm" });
		hub.store.subscribe(() => renderHub(hub, container, { userId: me, name: "Anna Holm" }));
		const card = container.querySelector<HTMLElement>(`a.company-card[data-profile-id="${profileA.profileId}"]`)!;
		card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
		const item = [...document.querySelectorAll<HTMLElement>("[role^=menuitem]")].find(
			(row) => row.textContent?.trim() === "Delete company",
		);
		expect(item).toBeDefined();
		item!.click();
		await settle();
		const dialog = document.querySelector<HTMLElement>(".modal")!;
		expect(dialog.textContent).toContain(`Delete ${profileA.profileName}?`);
		const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Delete company",
		)!;
		expect(confirm.disabled).toBe(true);
		const typed = dialog.querySelector<HTMLInputElement>("input")!;
		typed.value = profileA.profileName;
		typed.dispatchEvent(new Event("input"));
		vi.mocked(api.listProfiles).mockResolvedValue([]);
		confirm.click();
		await settle();
		expect(deleted).toHaveBeenCalledWith(profileA.profileId);
		expect(leave).not.toHaveBeenCalled();
		expect(container.querySelector(`[data-profile-id="${profileA.profileId}"]`)).toBeNull();
		hub.dispose();
	});

	it("shows a company with no name yet as No name yet, with a ? for its logo, and deletes it by those words", async () => {
		const { api } = fixture();
		const unnamed = { ...profileA, profileName: "No name yet" };
		vi.mocked(api.listProfiles).mockResolvedValue([unnamed]);
		const deleted = vi.spyOn(api, "deleteProfile").mockResolvedValue();
		const hub = new HubController(api, me);
		await hub.refresh();
		renderHub(hub, container, { userId: me, name: "Anna Holm" });
		const card = container.querySelector<HTMLElement>(`a.company-card[data-profile-id="${profileA.profileId}"]`)!;
		const name = card.querySelector(".company-name")!;
		expect([name.textContent, name.classList.contains("company-unnamed")]).toEqual(["No name yet", true]);
		const logo = card.querySelector(".company-logo")!;
		expect(logo.classList.contains("is-unnamed")).toBe(true);
		expect(logo.querySelector(".company-logo-unknown")?.textContent).toBe("?");
		card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
		[...document.querySelectorAll<HTMLElement>("[role^=menuitem]")]
			.find((row) => row.textContent?.trim() === "Delete company")!
			.click();
		await settle();
		const dialog = document.querySelector<HTMLElement>(".modal")!;
		expect(dialog.textContent).toContain("Delete the company? Type the company name to confirm.");
		const typed = dialog.querySelector<HTMLInputElement>("input")!;
		expect(typed.placeholder).toBe("Type No name yet to confirm");
		typed.value = "No name yet";
		typed.dispatchEvent(new Event("input"));
		[...dialog.querySelectorAll<HTMLButtonElement>("button")]
			.find((button) => button.textContent === "Delete company")!
			.click();
		await settle();
		expect(deleted).toHaveBeenCalledWith(profileA.profileId);
		hub.dispose();
		setLanguagePreference("da");
		try {
			expect(companyDisplayName("No name yet")).toBe("Intet navn endnu");
			expect(companyInSentence("No name yet")).toBe("virksomheden");
			expect(companyInSentence("No name yet", true)).toBe("Virksomheden");
			expect(companyInSentence("Nordlys Kaffe", true)).toBe("Nordlys Kaffe");
		} finally {
			setLanguagePreference("system");
		}
		expect(isUnnamed("no name yet")).toBe(false);
	});

	it("offers Leave company, not Delete, on a company you do not found", async () => {
		const { api } = fixture();
		vi.mocked(api.listProfiles).mockResolvedValue([{ ...profileA, role: "contributor" }]);
		const hub = new HubController(api, me);
		await hub.refresh();
		renderHub(hub, container, { userId: me, name: "Anna Holm" });
		const card = container.querySelector<HTMLElement>(`a.company-card[data-profile-id="${profileA.profileId}"]`)!;
		card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
		const rows = [...document.querySelectorAll<HTMLElement>("[role^=menuitem]")].map((row) =>
			row.textContent?.trim(),
		);
		expect(rows).toEqual(["Leave company"]);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		hub.dispose();
	});

	it("reads qorpera.com's idea from the link, and never puts it back in the address", () => {
		expect(parseRoute("#/new?idea=En%20webshop%20med%20keramik")).toEqual({
			name: "new",
			idea: "En webshop med keramik",
		});
		expect(parseRoute("#/new")).toEqual({ name: "new" });
		expect(parseRoute("#/new?idea=%20%20")).toEqual({ name: "new" });
		expect(routeHash({ name: "new", idea: "En webshop" })).toBe("#/new");
	});

	it("starts from an idea with no name: the table opens with no name yet, with the idea written in", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			if (name === "qorpera_open_company_founding") return wire({ companyName: "No name yet", vision: "" });
			if (name === "qorpera_update_company_founding")
				return wire({ companyName: "No name yet", vision: "A webshop with ceramics.", revision: 5 });
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		expect(await hub.startFromIdea("A webshop with ceramics.", "start")).toBe(true);
		expect(cloud.rpc).toHaveBeenCalledWith(
			"qorpera_open_company_founding",
			expect.objectContaining({ p_company_name: "" }),
		);
		expect(cloud.rpc).toHaveBeenCalledWith(
			"qorpera_update_company_founding",
			expect.objectContaining({ p_company_name: "No name yet" }),
		);
		expect(cloud.rpc).toHaveBeenCalledWith(
			"qorpera_update_company_founding",
			expect.objectContaining({ p_profile_id: table, p_expected_revision: 4, p_vision: "A webshop with ceramics." }),
		);
		expect(location.hash).toBe(`#/found/${table}`);
		// The arrow alone asks the table's page to start the company by itself.
		expect(JSON.parse(sessionStorage.getItem(`qorpera:founding-intent:${table}`) ?? "{}")).toEqual({ start: true });
		hub.dispose();
	});

	it("opens the table with the friends list for Invite friends, and saves an idea the opening could not", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		let updates = 0;
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_open_company_founding") return wire({ vision: "" });
			if (name === "qorpera_update_company_founding") {
				updates++;
				if (updates === 1) throw new Error("Failed to fetch");
				return wire({ vision: String(args.p_vision), revision: 5 });
			}
			if (name === "qorpera_read_company_founding") return wire({ vision: "" });
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		await hub.startFromIdea("A café with takeaway", "friends");
		expect(location.hash).toBe(`#/found/${table}`);
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		expect(controller.store.get().friendsOpen).toBe(true);
		await settle();
		expect(api.listFriends).toHaveBeenCalled();
		expect(updates).toBe(2);
		expect(controller.store.get().table?.vision).toBe("A café with takeaway");
		hub.dispose();
	});

	it("alone at the table, Start is one press: Ready, then Start", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		const alone = (changes: Wire = {}) =>
			wire({
				seats: [{ ...(wire().seats as Wire[])[0], modelLoginReady: true, ...changes }],
				waitingFor: changes.ready ? [] : [me],
				me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: changes.ready === true },
			});
		let ready = false;
		let started = false;
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			calls.push(name);
			if (name === "qorpera_set_founder_ready") ready = true;
			if (name === "qorpera_start_company_founding") started = true;
			if (started)
				return wire({
					phase: "started",
					vision: "",
					seats: [{ ...(wire().seats as Wire[])[0], role: "", ready: false }],
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: { startedAt: "2026-10-22T18:00:00Z", startedByUserId: me, revision: 5, companyReady: false },
				});
			return alone({ ready });
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		// Connected and alone: no separate Ready, and Start is on.
		expect(container.querySelector<HTMLButtonElement>(".founding-ready")?.hidden).toBe(true);
		const start = container.querySelector<HTMLButtonElement>(".founding-start")!;
		expect(start.disabled).toBe(false);
		expect(start.textContent).toBe("Start Nordlys Kaffe");
		start.click();
		await settle();
		expect(calls.filter((name) => name !== "qorpera_read_company_founding")).toEqual([
			"qorpera_set_founder_ready",
			"qorpera_start_company_founding",
		]);
		expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
	});

	describe("the arrow alone starts the company by itself", () => {
		/** A table with only you at it, and what Ready and Start did to it. */
		function soloTable(connected: () => boolean, companyReady = () => false) {
			const calls: string[] = [];
			let ready = false;
			let started = false;
			const rpc = async (name: string) => {
				calls.push(name);
				if (name === "qorpera_set_founder_ready") ready = true;
				if (name === "qorpera_start_company_founding") started = true;
				if (started)
					return wire({
						phase: "started",
						seats: [{ ...(wire().seats as Wire[])[0], ready: false }],
						waitingFor: [],
						me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
						start: {
							startedAt: "2026-11-09T18:00:00Z",
							startedByUserId: me,
							revision: 5,
							companyReady: companyReady(),
						},
					});
				return wire({
					seats: [{ ...(wire().seats as Wire[])[0], modelLoginReady: connected(), ready }],
					waitingFor: ready ? [] : [me],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: ready },
				});
			};
			return { calls, rpc };
		}

		function open(api: ReturnType<typeof fixture>["api"]) {
			const controller = new FoundingController(api, me, table, { currentUserId: () => me });
			controllers.push(controller);
			const view = new FoundingView(controller);
			container.append(view.el);
			controller.store.subscribe(() => view.update());
			view.update();
			return controller;
		}

		it("shows no table: Ready and Start follow at once", async () => {
			const { api, cloud } = fixture();
			const solo = soloTable(() => true);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			setFoundingIntent(table, { start: true });
			const controller = open(api);
			expect(container.querySelector(".founding-starting")).not.toBeNull();
			await settle();
			await settle();
			expect(solo.calls.filter((name) => name !== "qorpera_read_company_founding")).toEqual([
				"qorpera_set_founder_ready",
				"qorpera_start_company_founding",
			]);
			// The table's page never showed: no idea box, no Start button.
			expect(container.querySelector("textarea.founding-vision")).toBeNull();
			expect(container.querySelector(".founding-start")).toBeNull();
			expect(container.querySelector(".founding-starting")).not.toBeNull();
			expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
			expect(visibleText(container)).not.toContain("is starting");
			expect(controller.store.get().autoStart).toBe(false);
			// Done: a reload opens the started page, and starts nothing again.
			expect(sessionStorage.getItem(`qorpera:founding-intent:${table}`)).toBeNull();
		});

		it("invites the founders picked in the box at the table, once", async () => {
			const { api, cloud } = fixture();
			const calls: string[] = [];
			vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
				calls.push(name);
				return wire({ me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: false } });
			});
			setFoundingIntent(table, { friends: true, founders: [id(950)] });
			open(api);
			await settle();
			await settle();
			expect(calls.filter((name) => name === "qorpera_invite_company_founder")).toHaveLength(1);
			expect(sessionStorage.getItem(`qorpera:founding-intent:${table}`)).toBeNull();
		});

		it("keeps the spectators picked in the box on the server, and says at the table who will follow", async () => {
			const { api, cloud } = fixture();
			vi.mocked(cloud.rpc).mockImplementation(async () =>
				wire({ me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: false } }),
			);
			const kept = vi.mocked(api.addPendingSpectators).mockResolvedValue(["mom@example.test"]);
			setFoundingIntent(table, { friends: true, spectators: ["mom@example.test"] });
			open(api);
			await settle();
			await settle();
			expect(kept).toHaveBeenCalledWith(table, ["mom@example.test"]);
			expect(kept).toHaveBeenCalledTimes(1);
			expect(sessionStorage.getItem(`qorpera:founding-intent:${table}`)).toBeNull();
			expect(visibleText(container)).toContain(
				"mom@example.test will be invited to follow once the company starts.",
			);
		});

		it("reads who will follow at a table someone else opened", async () => {
			const { api, cloud } = fixture();
			vi.mocked(cloud.rpc).mockImplementation(async () => wire());
			vi.mocked(api.listPendingSpectators).mockResolvedValue(["gran@example.test"]);
			open(api);
			await settle();
			await settle();
			expect(visibleText(container)).toContain(
				"gran@example.test will be invited to follow once the company starts.",
			);
		});

		it("starts alone only once the spectators picked are kept, and starts after they are", async () => {
			const { api, cloud } = fixture();
			const solo = soloTable(() => true);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			let keep!: (emails: string[]) => void;
			vi.mocked(api.addPendingSpectators).mockImplementation(
				() =>
					new Promise<string[]>((resolve) => {
						keep = resolve;
					}),
			);
			setFoundingIntent(table, { start: true, spectators: ["mom@example.test"] });
			const controller = open(api);
			await settle();
			await settle();
			expect(solo.calls).not.toContain("qorpera_start_company_founding");
			keep(["mom@example.test"]);
			await settle();
			await settle();
			await settle();
			expect(solo.calls).toContain("qorpera_start_company_founding");
			expect(controller.store.get().spectators).toEqual(["mom@example.test"]);
		});

		it("stops starting by itself, and says why, when the spectators cannot be kept", async () => {
			const { api, cloud } = fixture();
			const solo = soloTable(() => true);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			vi.mocked(api.addPendingSpectators).mockRejectedValue(new Error("offline"));
			setFoundingIntent(table, { start: true, spectators: ["mom@example.test"] });
			const controller = open(api);
			for (let read = 0; read < 3; read++) {
				await settle();
				await controller.refresh();
			}
			await settle();
			expect(api.addPendingSpectators).toHaveBeenCalledTimes(3);
			expect(solo.calls).not.toContain("qorpera_start_company_founding");
			expect(controller.store.get().autoStart).toBe(false);
			expect(visibleText(container)).toContain(
				"mom@example.test could not be kept to follow the company. Invite them from the team page once it starts.",
			);
		});

		it("offers Open on the same scene once the company is ready, should the way into it not come", async () => {
			const { api, cloud } = fixture();
			const solo = soloTable(
				() => true,
				() => true,
			);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			setFoundingIntent(table, { start: true });
			open(api);
			await settle();
			await settle();
			expect(container.querySelector(".founding-starting")).not.toBeNull();
			const offered = [...container.querySelectorAll<HTMLButtonElement>(".founding-start-open")];
			expect(offered.map((button) => button.textContent)).toEqual(["Open Nordlys Kaffe"]);
			offered[0]!.click();
			expect(location.hash).toBe(routeHash({ name: "company", profileId: table, section: "home" }));
		});

		it("waits for the account login a few seconds before it asks for ChatGPT", async () => {
			const { api, cloud } = fixture();
			let connected = false;
			const solo = soloTable(() => connected);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			setFoundingIntent(table, { start: true });
			const controller = open(api);
			await settle();
			expect(controller.store.get().connectOpen).toBeFalsy();
			expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
			connected = true;
			await controller.refresh();
			await settle();
			await settle();
			expect(controller.store.get().connectOpen).toBeFalsy();
			expect(solo.calls).toContain("qorpera_start_company_founding");
			expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
		});

		it("asks for ChatGPT on the same page once the wait is over, and starts once it is connected", async () => {
			const { api, cloud } = fixture();
			let connected = false;
			const solo = soloTable(() => connected);
			vi.mocked(cloud.rpc).mockImplementation(solo.rpc);
			setFoundingIntent(table, { start: true });
			const opened = Date.now();
			const controller = open(api);
			await settle();
			expect(controller.store.get().connectOpen).toBeFalsy();
			const later = vi.spyOn(Date, "now").mockReturnValue(opened + 9000);
			try {
				await controller.refresh();
				await settle();
			} finally {
				later.mockRestore();
			}
			expect(controller.store.get().connectOpen).toBe(true);
			expect(container.querySelector(".founding-starting .founding-connect")?.hasAttribute("hidden")).toBe(false);
			expect(visibleText(container)).toContain("Connect your ChatGPT account, and Nordlys Kaffe starts.");
			expect(container.querySelector(".founding-starting .founding-cancel")?.hasAttribute("hidden")).toBe(false);
			expect(container.querySelector("textarea.founding-vision")).toBeNull();
			expect(solo.calls).not.toContain("qorpera_set_founder_ready");
			connected = true;
			await controller.refresh();
			await settle();
			await settle();
			expect(solo.calls).toContain("qorpera_start_company_founding");
			expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
		});

		it("never starts over an invitation sent while Ready was out: the table shows", async () => {
			const { api, cloud } = fixture();
			const calls: string[] = [];
			let ready = false;
			const dag = {
				userId: id(903),
				displayName: "Dag",
				state: "invited",
				role: "",
				invitedByUserId: me,
				ready: false,
				modelLoginReady: false,
				creator: false,
			};
			vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
				calls.push(name);
				if (name === "qorpera_set_founder_ready") ready = true;
				const anna = { ...(wire().seats as Wire[])[0], modelLoginReady: true, ready };
				// Another tab invited Dag while Ready was on its way: Ready's answer has him, at the same revision.
				return wire({
					seats: ready ? [anna, dag] : [anna],
					waitingFor: ready ? [] : [me],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: ready },
				});
			});
			setFoundingIntent(table, { start: true });
			const controller = open(api);
			await settle();
			await settle();
			expect(calls).toContain("qorpera_set_founder_ready");
			expect(calls).not.toContain("qorpera_start_company_founding");
			expect(controller.store.get().autoStart).toBe(false);
			expect(container.querySelector("textarea.founding-vision")).not.toBeNull();
		});

		it("shows the table when someone else sits at it", async () => {
			const { api, cloud } = fixture();
			const calls: string[] = [];
			vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
				calls.push(name);
				return mine({ modelLoginReady: true });
			});
			setFoundingIntent(table, { start: true });
			const controller = open(api);
			await settle();
			expect(controller.store.get().autoStart).toBe(false);
			expect(container.querySelector("textarea.founding-vision")).not.toBeNull();
			expect(calls).not.toContain("qorpera_start_company_founding");
		});
	});

	it("carries qorpera.com's idea into the box once, and says where it came from", () => {
		const { api } = fixture();
		keepWebsiteIdea({ idea: "En webshop med keramik", kind: "webshop" });
		const hub = new HubController(api, me);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		expect(box.value).toBe("En webshop med keramik");
		expect(container.querySelector<HTMLElement>(".hero-from")?.hidden).toBe(false);
		// Read once: a later visit starts empty, and your own words replace the website's note.
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		expect(sessionStorage.getItem("qorpera:website-idea")).toBeNull();
		box.value = "A bakery";
		box.dispatchEvent(new Event("input"));
		expect(container.querySelector<HTMLElement>(".hero-from")?.hidden).toBe(true);
		hub.dispose();
	});

	it("says what a first company needs and costs before Start, and not to a member who has a company", () => {
		const { api } = fixture();
		const hub = new HubController(api, me);
		const terms = () => {
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			return container.querySelector<HTMLElement>(".hero-terms")!;
		};
		expect(terms().hidden).toBe(true);
		hub.store.set({ loading: false, loaded: true, profiles: [] });
		expect(terms().hidden).toBe(false);
		expect(terms().textContent).toContain("To start a company you need your own ChatGPT subscription");
		expect(terms().textContent).toContain("10% of the first 100,000 kr of sales each month, before VAT");
		hub.store.set({ profiles: [profileA] });
		expect(terms().hidden).toBe(true);
		hub.dispose();
	});

	it("never starts alone on a table your last text save did not reach, and keeps your words", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			calls.push(name);
			if (name === "qorpera_update_company_founding") throw new Error("Failed to fetch");
			return wire({
				seats: [{ ...(wire().seats as Wire[])[0], modelLoginReady: true }],
				waitingFor: [me],
			});
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		const field = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		field.focus();
		field.value = "Specialty coffee, roasted in Aarhus.";
		// Pressing Start leaves the box first: its save goes out, fails, and Start does nothing.
		field.blur();
		container.querySelector<HTMLButtonElement>(".founding-start")!.click();
		await settle();
		expect(calls).toContain("qorpera_update_company_founding");
		expect(calls).not.toContain("qorpera_set_founder_ready");
		expect(calls).not.toContain("qorpera_start_company_founding");
		expect(visibleText(container)).toContain(
			"Qorpera can't be reached right now. Check your connection and try again.",
		);
		expect(field.value).toBe("Specialty coffee, roasted in Aarhus.");
	});

	it("never starts a table with others at it when your last text save failed", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			calls.push(name);
			if (name === "qorpera_update_company_founding") throw new Error("Failed to fetch");
			return mine(
				{ ready: true, modelLoginReady: true },
				wire({
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: true },
				}),
			);
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		const idea = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		idea.focus();
		idea.value = "Specialty coffee and the photos.";
		idea.blur();
		container.querySelector<HTMLButtonElement>(".founding-start")!.click();
		await settle();
		expect(calls).toContain("qorpera_update_company_founding");
		expect(calls).not.toContain("qorpera_start_company_founding");
		expect(idea.value).toBe("Specialty coffee and the photos.");
	});

	it("keeps Start and Ready off while any field's save failed, even after another field saved", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		let companyName = "Nordlys Kaffe";
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			calls.push(name);
			// The idea's save fails; a rename that keeps the table's idea goes through.
			if (name === "qorpera_update_company_founding") {
				if (args.p_vision !== "Specialty coffee.") throw new Error("Failed to fetch");
				companyName = String(args.p_company_name);
			}
			return mine(
				{ ready: false, modelLoginReady: true },
				wire({
					companyName,
					waitingFor: [me],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: false },
				}),
			);
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		const idea = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		idea.focus();
		idea.value = "Specialty coffee, roasted in Aarhus.";
		idea.blur();
		await settle();
		const name = container.querySelector<HTMLInputElement>("input#foundingName")!;
		name.focus();
		name.value = "Nordlys Roastery";
		name.blur();
		await settle();
		expect(companyName).toBe("Nordlys Roastery");
		// The name went through; the idea did not, so Ready (with Bo at the table) does nothing.
		[...container.querySelectorAll<HTMLButtonElement>("button")]
			.find((item) => item.textContent === "Ready")!
			.click();
		await settle();
		expect(calls).not.toContain("qorpera_set_founder_ready");
		expect(idea.value).toBe("Specialty coffee, roasted in Aarhus.");
		// Leaving the idea as the table has it lets Ready through again.
		idea.value = "Specialty coffee.";
		[...container.querySelectorAll<HTMLButtonElement>("button")]
			.find((item) => item.textContent === "Ready")!
			.click();
		await settle();
		expect(calls).toContain("qorpera_set_founder_ready");
	});

	it("keeps the save check across a page built again for a new language, before it is drawn", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		const save = deferred<never>();
		vi.mocked(cloud.rpc).mockImplementation(async (name: string) => {
			calls.push(name);
			if (name === "qorpera_update_company_founding") return save.promise;
			return mine({ ready: false, modelLoginReady: true });
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		const unsubscribe = controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		const idea = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		idea.focus();
		idea.value = "Specialty coffee, roasted in Aarhus.";
		idea.blur();
		[...container.querySelectorAll<HTMLButtonElement>("button")]
			.find((item) => item.textContent === "Ready")!
			.click();
		// A new language builds the page again; it is not drawn before the save fails.
		unsubscribe();
		new FoundingView(controller, view.drafts());
		save.reject(new Error("Failed to fetch"));
		await settle();
		expect(calls).not.toContain("qorpera_set_founder_ready");
		expect(calls).not.toContain("qorpera_start_company_founding");
	});

	it("alone and already Ready, one press saves the field you left, makes you Ready again, and starts", async () => {
		const { api, cloud } = fixture();
		const calls: string[] = [];
		const save = deferred<void>();
		let vision = "Specialty coffee.";
		let ready = true;
		let revision = 4;
		let started = false;
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			calls.push(name);
			if (name === "qorpera_update_company_founding") {
				await save.promise;
				vision = String(args.p_vision);
				ready = false;
				revision++;
			}
			if (name === "qorpera_set_founder_ready") ready = args.p_ready === true;
			if (name === "qorpera_start_company_founding") {
				if (!ready) throw new Error("Every founder must be ready.");
				started = true;
			}
			if (started)
				return wire({
					phase: "started",
					vision: "",
					seats: [{ ...(wire().seats as Wire[])[0], role: "", ready: false, modelLoginReady: true }],
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: { startedAt: "2026-10-22T18:00:00Z", startedByUserId: me, revision, companyReady: false },
				});
			return wire({
				vision,
				revision,
				seats: [{ ...(wire().seats as Wire[])[0], ready, modelLoginReady: true }],
				waitingFor: ready ? [] : [me],
				me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: ready },
			});
		});
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		const idea = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		idea.focus();
		idea.value = "Specialty coffee, roasted in Aarhus.";
		idea.blur();
		container.querySelector<HTMLButtonElement>(".founding-start")!.click();
		save.resolve();
		await settle();
		await settle();
		expect(calls.filter((name) => name !== "qorpera_read_company_founding")).toEqual([
			"qorpera_update_company_founding",
			"qorpera_set_founder_ready",
			"qorpera_start_company_founding",
		]);
		expect(visibleText(container)).toContain("Your Co-Founder is getting ready");
	});

	it("never lets the opening idea's retry overwrite newer text you saved first", async () => {
		const { api, cloud } = fixture();
		const sent: unknown[] = [];
		let vision = "";
		let revision = 4;
		const newer = deferred<void>();
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_update_company_founding") {
				sent.push(args.p_vision);
				if (sent.length === 1) throw new Error("Failed to fetch");
				if (args.p_vision === "Newer idea") await newer.promise;
				vision = String(args.p_vision);
				revision++;
			}
			return wire({ vision, revision });
		});
		setFoundingIntent(table, { vision: "Opening idea" });
		const controller = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(controller);
		const view = new FoundingView(controller);
		container.append(view.el);
		controller.store.subscribe(() => view.update());
		view.update();
		await settle();
		expect(sent).toEqual(["Opening idea"]);
		// You write newer text and leave the box; while that save is out, a read still finds the table empty.
		const field = container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		field.focus();
		field.value = "Newer idea";
		field.blur();
		await settle();
		await controller.refresh();
		await settle();
		newer.resolve();
		await settle();
		await settle();
		expect(sent).toEqual(["Opening idea", "Newer idea"]);
		expect(controller.store.get().table?.vision).toBe("Newer idea");
		expect(field.value).toBe("Newer idea");
		expect(controller.pendingVision).toBeUndefined();
	});

	it("keeps an idea the opening could not save, through failed tries and a reload, until it is saved", async () => {
		const { api, cloud } = fixture();
		let failing = true;
		const updates: unknown[] = [];
		let vision = "";
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_update_company_founding") {
				updates.push(args.p_vision);
				if (failing) throw new Error("Failed to fetch");
				vision = String(args.p_vision);
			}
			return wire({ vision, revision: vision ? 5 : 4 });
		});
		const key = `qorpera:founding-intent:${table}`;
		setFoundingIntent(table, { vision: "A café with takeaway" });
		const first = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(first);
		const view = new FoundingView(first);
		container.append(view.el);
		first.store.subscribe(() => view.update());
		view.update();
		for (let read = 0; read < 4; read++) {
			await settle();
			await first.refresh();
		}
		await settle();
		// A few tries, then it waits in the box as your unsaved text.
		expect(updates).toEqual(["A café with takeaway", "A café with takeaway", "A café with takeaway"]);
		expect(first.pendingVision).toBe("A café with takeaway");
		expect(container.querySelector<HTMLTextAreaElement>("textarea.founding-vision")?.value).toBe(
			"A café with takeaway",
		);
		first.dispose();
		expect(sessionStorage.getItem(key)).not.toBeNull();
		// A reload still has it, and saves it once the cloud answers.
		failing = false;
		const second = new FoundingController(api, me, table, { currentUserId: () => me });
		controllers.push(second);
		await settle();
		expect(second.store.get().table?.vision).toBe("A café with takeaway");
		expect(second.pendingVision).toBeUndefined();
		expect(sessionStorage.getItem(key)).toBeNull();
	});

	it("draws the new-company box again in a new language, keeping the idea and the name", () => {
		const { api } = fixture();
		const hub = new HubController(api, me);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		box.value = "A roofing company in Odense";
		container.querySelector<HTMLInputElement>(".hero-name")!.value = "Tagfolk";
		setLanguagePreference("da");
		try {
			relabelNewCompany(hub);
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			expect(container.querySelector<HTMLTextAreaElement>(".hero-idea")?.placeholder).toBe("Beskriv din idé");
			expect(container.querySelector<HTMLTextAreaElement>(".hero-idea")?.value).toBe("A roofing company in Odense");
			expect(container.querySelector<HTMLInputElement>(".hero-name")?.value).toBe("Tagfolk");
		} finally {
			setLanguagePreference("system");
			hub.dispose();
		}
	});

	it("keeps a multi-line idea's height when the box is drawn again", () => {
		// jsdom lays nothing out: a box on the page is three lines tall, one off it has no height.
		Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
			configurable: true,
			get(this: HTMLTextAreaElement) {
				return this.isConnected ? 78 : 0;
			},
		});
		const { api } = fixture();
		const hub = new HubController(api, me);
		try {
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
			box.value = "One\nTwo\nThree";
			box.dispatchEvent(new Event("input"));
			expect(box.style.height).toBe("78px");
			relabelNewCompany(hub);
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			expect(container.querySelector<HTMLTextAreaElement>(".hero-idea")?.style.height).toBe("78px");
		} finally {
			Reflect.deleteProperty(HTMLTextAreaElement.prototype, "scrollHeight");
			hub.dispose();
		}
	});

	it("takes a kind picked on qorpera.com without an idea as the kind's example, with no website note", () => {
		const { api } = fixture();
		keepWebsiteIdea({ kind: "cafe" });
		keepWebsiteIdea({ kind: "not-a-kind" });
		expect(sessionStorage.getItem("qorpera:website-idea")).toBe(JSON.stringify({ kind: "cafe" }));
		const hub = new HubController(api, me);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		expect(container.querySelector<HTMLTextAreaElement>(".hero-idea")!.value).toBe("A café with takeaway");
		expect(container.querySelector<HTMLElement>(".hero-from")?.hidden).toBe(true);
		hub.dispose();
	});

	it("starts the company from the box with the arrow, and never from an empty box", async () => {
		const { api } = fixture();
		const hub = new HubController(api, me);
		const start = vi.spyOn(hub, "startFromIdea").mockResolvedValue(false);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		expect(start).not.toHaveBeenCalled();
		expect(container.querySelector(".hero-kind")).toBeNull();
		box.value = "A café with takeaway";
		box.dispatchEvent(new Event("input"));
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		expect(start).toHaveBeenCalledWith("A café with takeaway", "start", "", { spectators: [] });
		hub.dispose();
	});

	it("invites friends as founders or spectators, and anyone by email as a spectator", async () => {
		const { api } = fixture();
		vi.mocked(api.listFriends).mockResolvedValue([
			{
				userId: id(950),
				email: "dag@example.test",
				displayName: "Dag",
				status: "accepted",
				direction: "outgoing",
				since: "2026-11-01T00:00:00Z",
			},
		]);
		const hub = new HubController(api, me);
		const start = vi.spyOn(hub, "startFromIdea").mockResolvedValue(false);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		box.value = "A café with takeaway";
		box.dispatchEvent(new Event("input"));
		const invite = container.querySelector<HTMLButtonElement>(".hero-invite")!;
		invite.click();
		await settle();
		const sheet = container.querySelector<HTMLElement>(".hero-invite-sheet")!;
		expect(sheet.hidden).toBe(false);
		expect(invite.getAttribute("aria-expanded")).toBe("true");
		const email = sheet.querySelector<HTMLInputElement>(".hero-invite-email")!;
		email.value = "Mom@Example.test";
		[...sheet.querySelectorAll<HTMLButtonElement>("button")]
			.find((item) => item.textContent === "Add as spectator")!
			.click();
		expect(visibleText(sheet)).toContain("mom@example.test");
		expect(invite.textContent).toContain("1 invited");
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		expect(start).toHaveBeenLastCalledWith("A café with takeaway", "start", "", {
			spectators: ["mom@example.test"],
		});
		invite.click();
		const roles = () => [...container.querySelectorAll<HTMLButtonElement>(".hero-invite-role")];
		roles()
			.find((item) => item.textContent === "Founder")!
			.click();
		expect(
			roles()
				.find((item) => item.textContent === "Founder")!
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(visibleText(container.querySelector(".hero-invite-sheet")!)).toContain(
			"Builds with you, on their own subscription.",
		);
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		expect(start).toHaveBeenLastCalledWith("A café with takeaway", "friends", "", {
			founders: [id(950)],
			spectators: ["mom@example.test"],
		});
		hub.dispose();
	});

	it("names the company from the Company name field, and leaves it unnamed when the field is empty", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		const names: unknown[] = [];
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_open_company_founding") {
				names.push(args.p_company_name);
				return wire({ companyName: String(args.p_company_name) || "No name yet", vision: "" });
			}
			if (name === "qorpera_update_company_founding") return wire({ vision: String(args.p_vision), revision: 5 });
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		expect(container.querySelector("label")).toBeNull();
		const field = container.querySelector<HTMLInputElement>(".hero-name")!;
		expect(field.getAttribute("aria-label")).toBe("Company name");
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		expect(field.placeholder).toBe("Name your company");
		box.value = "A webshop with ceramics. We ship from Aarhus.";
		box.dispatchEvent(new Event("input"));
		expect(field.placeholder).toBe("Name your company");
		// Enter in the name goes on to the idea and starts nothing.
		field.focus();
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		expect(document.activeElement).toBe(box);
		expect(names).toEqual([]);
		field.value = "  Lerværket  ";
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		await settle();
		expect(names).toEqual(["Lerværket"]);
		// Once the company is open, both fields are empty for the next one.
		expect(field.value).toBe("");
		expect(box.value).toBe("");
		vi.mocked(api.listFriends).mockResolvedValue([
			{
				userId: id(950),
				email: "dag@example.test",
				displayName: "Dag",
				status: "accepted",
				direction: "outgoing",
				since: "2026-11-01T00:00:00Z",
			},
		]);
		field.value = "Nordlys Kaffe";
		container.querySelector<HTMLButtonElement>(".hero-invite")!.click();
		await settle();
		[...container.querySelectorAll<HTMLButtonElement>(".hero-invite-role")]
			.find((item) => item.textContent === "Founder")!
			.click();
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		await settle();
		expect(names).toEqual(["Lerværket", "Nordlys Kaffe"]);
		expect(field.value).toBe("");
		box.value = "A café with takeaway. Open from seven.";
		box.dispatchEvent(new Event("input"));
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		await settle();
		expect(names).toEqual(["Lerværket", "Nordlys Kaffe", ""]);
		hub.dispose();
	});

	it("turns a pasted tab or new line in the name into a space, so the cloud takes it", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		const names: unknown[] = [];
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_open_company_founding") {
				names.push(args.p_company_name);
				return wire({ companyName: String(args.p_company_name) || "No name yet", vision: "" });
			}
			if (name === "qorpera_update_company_founding") return wire({ vision: String(args.p_vision), revision: 5 });
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		expect(await hub.startFromIdea("Coffee.", "start", "Nordlys\tKaffe\n ")).toBe(true);
		expect(await hub.startFromIdea("Tea.", "start", "\t\n")).toBe(true);
		expect(names).toEqual(["Nordlys Kaffe", ""]);
		hub.dispose();
	});
	it("empties the box once a table opens with its idea, also through Resume, and keeps it while none has", async () => {
		const { api, cloud } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		let opens = 0;
		vi.mocked(cloud.rpc).mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
			if (name === "qorpera_open_company_founding") {
				opens++;
				if (opens === 1) throw new Error("Failed to fetch");
				return wire({ vision: "" });
			}
			if (name === "qorpera_update_company_founding") return wire({ vision: String(args.p_vision), revision: 5 });
			throw new Error(`Unexpected RPC ${name}`);
		});
		const hub = new HubController(api, me);
		hub.store.subscribe(() => renderNewCompany(hub, container, { userId: me, name: "Anna" }));
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		const idea = "A Danish webshop that sells silicone wristbands.";
		box.value = idea;
		box.dispatchEvent(new Event("input"));
		container.querySelector<HTMLFormElement>(".hero-box")!.requestSubmit();
		await settle();
		expect(opens).toBe(1);
		expect(box.value).toBe(idea);
		const resume = [...container.querySelectorAll<HTMLButtonElement>(".hero-status button")].find((button) =>
			button.textContent?.startsWith("Resume creating"),
		)!;
		resume.click();
		await settle();
		expect(opens).toBe(2);
		expect(location.hash).toBe(`#/found/${table}`);
		// 3 Nov 2026: the second company's idea was typed after the first one's, still in the kept box.
		expect(box.value).toBe("");
		hub.dispose();
	});

	it("asks for the idea in its placeholder, which stays put while you type and after", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
		const { api } = fixture();
		const hub = new HubController(api, me);
		try {
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
			expect(box.placeholder).toBe("Describe your idea");
			expect(box.getAttribute("aria-label")).toBe("Describe your idea");
			vi.advanceTimersByTime(10_000);
			expect(box.placeholder).toBe("Describe your idea");
			box.value = "A Danish webshop";
			box.dispatchEvent(new Event("input"));
			box.value = "";
			box.dispatchEvent(new Event("input"));
			expect(box.placeholder).toBe("Describe your idea");
			expect(box.value).toBe("");
		} finally {
			vi.useRealTimers();
			hub.dispose();
		}
	});

	it("keeps focus and the caret in the box when it moves from the hub to New company and into a new language", () => {
		const { api } = fixture();
		const hub = new HubController(api, me);
		try {
			renderNewCompany(hub, container, { userId: me, name: "Anna" }, { welcome: true });
			const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
			box.focus();
			box.value = "A Danish webshop";
			box.dispatchEvent(new Event("input"));
			box.setSelectionRange(2, 2);
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			expect(container.querySelector(".hub-new")).not.toBeNull();
			expect(document.activeElement).toBe(box);
			expect([box.selectionStart, box.selectionEnd]).toEqual([2, 2]);
			setLanguagePreference("da");
			relabelNewCompany(hub);
			renderNewCompany(hub, container, { userId: me, name: "Anna" });
			const drawn = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
			expect(drawn).not.toBe(box);
			expect(drawn.value).toBe("A Danish webshop");
			expect(document.activeElement).toBe(drawn);
			expect([drawn.selectionStart, drawn.selectionEnd]).toEqual([2, 2]);
		} finally {
			setLanguagePreference("system");
			hub.dispose();
		}
	});

	it("hands the box back with focus when an opening fails", async () => {
		const { api } = fixture();
		vi.mocked(api.companyFoundingAvailable).mockResolvedValue(true);
		const hub = new HubController(api, me);
		hub.store.subscribe(() => renderNewCompany(hub, container, { userId: me, name: "Anna" }));
		renderNewCompany(hub, container, { userId: me, name: "Anna" });
		const box = container.querySelector<HTMLTextAreaElement>(".hero-idea")!;
		box.focus();
		box.value = "A bakery";
		box.dispatchEvent(new Event("input"));
		const opening = deferred<never>();
		vi.spyOn(CompanyFoundingApi.prototype, "open").mockReturnValue(opening.promise);
		box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await settle();
		expect(box.disabled).toBe(true);
		// A browser takes focus from a box as it is disabled (jsdom keeps it there).
		box.disabled = false;
		box.blur();
		box.disabled = true;
		expect(document.activeElement).toBe(document.body);
		opening.reject(new Error("Failed to fetch"));
		await settle();
		expect(box.disabled).toBe(false);
		expect(document.activeElement).toBe(box);
		expect(box.value).toBe("A bakery");
		hub.dispose();
	});
});

describe("founding table in the app", () => {
	let dispose: (() => void) | undefined;
	afterEach(() => {
		dispose?.();
		dispose = undefined;
		setLanguagePreference("system");
		document.body.replaceChildren();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		history.replaceState(null, "", "/#/");
	});

	it("draws the table again in a new language", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		history.replaceState(null, "", `/#/found/${table}`);
		const f = fixture();
		vi.mocked(f.cloud.rpc).mockImplementation(async (name: string) => {
			if (name === "qorpera_read_company_founding") return wire();
			throw new CloudRpcError(name, { message: "missing", code: "PGRST202" }, 404);
		});
		const root = document.createElement("div");
		document.body.append(root);
		dispose = mountApplication(root, f.cloud, f.api);
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		expect(visibleText(root)).toContain("Invite friends");
		// An idea typed and not saved yet comes along to the rebuilt page.
		const idea = root.querySelector<HTMLTextAreaElement>("textarea.founding-vision")!;
		idea.focus();
		idea.value = "Roasting, still typing";
		setLanguagePreference("da");
		window.dispatchEvent(new Event("qorpera-language-change"));
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		expect(visibleText(root)).toContain("Inviter venner");
		expect(visibleText(root)).not.toContain("Invite friends");
		expect(root.querySelector<HTMLTextAreaElement>("textarea.founding-vision")?.value).toBe("Roasting, still typing");
	});

	it("opens the new-company box with what qorpera.com's arrow sent, and takes it out of the address", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		history.replaceState(null, "", "/?ide=En%20webshop%20med%20keramik&kind=webshop#/");
		const f = fixture();
		const root = document.createElement("div");
		document.body.append(root);
		dispose = mountApplication(root, f.cloud, f.api);
		// Gone from the address before anything else runs: never in the history or a copied link.
		expect(location.search).toBe("");
		expect(location.hash).toBe("#/new");
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		expect(root.querySelector<HTMLTextAreaElement>(".hero-idea")?.value).toBe("En webshop med keramik");
		expect(visibleText(root)).toContain("Your idea from qorpera.com");
	});

	it("sends a member back from a sign-in at the app's root to the box with qorpera.com's idea", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		// The idea was kept before the sign-in; the sign-in returns to the root, where the selector would show.
		keepWebsiteIdea({ idea: "En café med takeaway" });
		history.replaceState(null, "", "/#/");
		const f = fixture();
		const root = document.createElement("div");
		document.body.append(root);
		dispose = mountApplication(root, f.cloud, f.api);
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		expect(location.hash).toBe("#/new");
		expect(root.querySelector<HTMLTextAreaElement>(".hero-idea")?.value).toBe("En café med takeaway");
		expect(sessionStorage.getItem("qorpera:website-idea")).toBeNull();
	});
});

describe("founding table opens the made company", () => {
	let dispose: (() => void) | undefined;
	afterEach(() => {
		dispose?.();
		dispose = undefined;
		document.body.replaceChildren();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		history.replaceState(null, "", "/#/");
	});

	it("waits for a company list read after the company was made, so a read from before cannot hide it", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		history.replaceState(null, "", `/#/found/${table}`);
		const f = fixture();
		const made = { ...profileA, profileId: table, profileName: "Nordlys Kaffe" };
		// The first list read is out before the company is made and answers late, without it.
		const before = deferred<(typeof profileA)[]>();
		vi.mocked(f.api.listProfiles).mockReturnValueOnce(before.promise).mockResolvedValue([profileA, made]);
		vi.mocked(f.cloud.rpc).mockImplementation(async (name: string) => {
			if (name === "qorpera_read_company_founding")
				return wire({
					phase: "started",
					vision: "",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-09-28T18:00:00Z",
						startedByUserId: me,
						revision: 4,
						companyReady: true,
						companySetup: "ready",
						firstRun: "queued",
					},
				});
			throw new CloudRpcError(name, { message: "missing", code: "PGRST202" }, 404);
		});
		const root = document.createElement("div");
		document.body.append(root);
		dispose = mountApplication(root, f.cloud, f.api);
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		// Ready, but the list read from before is still out: the table stays.
		expect(location.hash).toBe(`#/found/${table}`);
		before.resolve([profileA]);
		await settle();
		await vi.advanceTimersByTimeAsync(60);
		await settle();
		expect(location.hash.startsWith(`#/c/${table}`)).toBe(true);
		expect(visibleText(root)).not.toContain("This company is not available to your account.");
	});

	it("opens with initial vision in one RPC, hydrates without an extra initial read, polls at 500 ms while starting, and enters without waiting on invitations", async () => {
		vi.restoreAllMocks();
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
		const f = fixture();
		const api = new CompanyFoundingApi(f.cloud);
		const rpc = vi.mocked(f.cloud.rpc);
		rpc.mockRejectedValueOnce(
			new CloudRpcError("qorpera_open_company_founding", { message: "missing", code: "PGRST202" }, 404),
		).mockResolvedValueOnce(wire({ vision: "" }));
		const fallback = await api.open(id(1), "Fallback Co", "Save my idea");
		expect(fallback.vision).toBe("");
		expect(rpc).toHaveBeenNthCalledWith(1, "qorpera_open_company_founding", {
			p_client_creation_id: id(1),
			p_company_name: "Fallback Co",
			p_vision: "Save my idea",
		});
		expect(rpc).toHaveBeenNthCalledWith(2, "qorpera_open_company_founding", {
			p_client_creation_id: id(1),
			p_company_name: "Fallback Co",
		});

		rpc.mockReset();
		const calls: string[] = [];
		let readCount = 0;
		vi.mocked(f.api.companyFoundingAvailable).mockResolvedValue(true);
		const slowInvites = deferred<never[]>();
		vi.mocked(f.api.listIncomingInvitations).mockReturnValue(slowInvites.promise);
		const made = { ...profileA, profileId: table, profileName: "Instant Co" };
		vi.mocked(f.api.listProfiles).mockResolvedValue([profileA, made]);
		rpc.mockImplementation(async (name: string) => {
			calls.push(name);
			if (name === "qorpera_open_company_founding") {
				return wire({
					companyName: "Instant Co",
					vision: "Ship fast.",
					seats: [{ ...(wire().seats as Wire[])[0], modelLoginReady: true, ready: false }],
					waitingFor: [me],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: false },
				});
			}
			if (name === "qorpera_set_founder_ready") {
				return wire({
					companyName: "Instant Co",
					vision: "Ship fast.",
					seats: [{ ...(wire().seats as Wire[])[0], modelLoginReady: true, ready: true }],
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: true, canManage: true, canStart: true },
				});
			}
			if (name === "qorpera_start_company_founding") {
				return wire({
					companyName: "Instant Co",
					vision: "Ship fast.",
					phase: "started",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-09-28T18:00:00Z",
						startedByUserId: me,
						revision: 5,
						companyReady: false,
						companySetup: "pending",
						firstRun: null,
					},
				});
			}
			if (name === "qorpera_read_company_founding") {
				readCount++;
				return wire({
					companyName: "Instant Co",
					vision: "Ship fast.",
					phase: "started",
					waitingFor: [],
					me: { userId: me, state: "joined", canEdit: false, canManage: false, canStart: false },
					start: {
						startedAt: "2026-09-28T18:00:00Z",
						startedByUserId: me,
						revision: 5,
						companyReady: true,
						companySetup: "ready",
						firstRun: "queued",
					},
				});
			}
			throw new CloudRpcError(name, { message: "missing", code: "PGRST202" }, 404);
		});

		const hub = new HubController(f.api, me);
		expect(await hub.startFromIdea("Ship fast.", "start", "Instant Co")).toBe(true);
		expect(calls).toEqual(["qorpera_open_company_founding"]);

		let readyTriggered = false;
		const controller = new FoundingController(f.api, me, table, {
			currentUserId: () => me,
			onCompanyReady: () => {
				readyTriggered = true;
			},
		});
		await settle();
		await settle();
		expect(calls).toEqual([
			"qorpera_open_company_founding",
			"qorpera_set_founder_ready",
			"qorpera_start_company_founding",
		]);
		expect(readCount).toBe(0);

		await vi.advanceTimersByTimeAsync(500);
		await settle();
		expect(readCount).toBe(1);
		expect(readyTriggered).toBe(true);

		await hub.refreshProfilesAfter();
		expect(hub.store.get().profiles.some((p) => p.profileId === table)).toBe(true);
		controller.dispose();
		hub.dispose();
	});
});

describe("founding route", () => {
	it("round-trips a table link", () => {
		expect(parseRoute(`#/found/${table}`)).toEqual({ name: "found", profileId: table });
		expect(routeHash({ name: "found", profileId: table })).toBe(`#/found/${table}`);
		expect(parseRoute("#/found/not-a-table")).toEqual({ name: "hub" });
	});
});
