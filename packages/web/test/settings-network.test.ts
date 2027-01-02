// @vitest-environment jsdom
import { NETWORK_RULES_PATH } from "@qorpera/cloud-client/network-rules";
import { afterEach, describe, expect, it, vi } from "vitest";
import { covers, nameProblemWords, namesIn, READY_NAMES, STARTERS } from "../src/app/network-names.ts";
import { asWritten } from "../src/app/punycode.ts";
import { type NetworkRulesHost, NetworkRulesView, networkStanding } from "../src/app/views/settings-network.ts";
import { type Cloud, CloudRpcError } from "../src/cloud/client.ts";
import {
	type NetworkRulesShown,
	type NetworkRulesState,
	readNetworkRules,
	readNetworkRulesState,
	saveNetworkRules,
} from "../src/cloud/network-rules.ts";
import { deferred, id, settle } from "./fixtures.ts";
import { folderFake } from "./folder-fake.ts";

const never = () => new AbortController().signal;
const HOLDS: NetworkRulesState = { version: "v1", hosts: true, held: true, soon: false };
const IGNORES: NetworkRulesState = { version: "v1", hosts: false, held: false, soon: false };
const shown = (
	mode: "open" | "only-listed",
	allow: readonly string[] = [],
	block: readonly string[] = [],
): NetworkRulesShown => ({ text: "", version: "v1", rules: { kind: "network-rules", mode, allow, block } });

describe("the name of a website somebody writes", () => {
	it.each([
		["example.com", ["example.com"]],
		["https://www.Example.com/shop?a=1#b", ["example.com"]],
		["http://me:secret@shop.example.com:8080/", ["shop.example.com"]],
		["example.com.", ["example.com"]],
		["*.example.com", ["*.example.com"]],
		["www.dk", ["www.dk"]],
		["blåbær.example", ["xn--blbr-roah.example"]],
		["a.example, b.example;c.example\nd.example", ["a.example", "b.example", "c.example", "d.example"]],
		["", []],
	])("is made out of %s", (typed, names) => {
		expect(namesIn(typed)).toEqual(names.map((name) => ({ name })));
	});

	it.each([
		["192.0.2.7", "address"],
		["https://[2001:db8::1]/", "address"],
		["3232235777", "address"],
		["localhost", "inside"],
		["printer.local", "inside"],
		["nas.internal", "inside"],
		["intranet", "inside"],
		["com", "inside"],
		["app.qorpera.com", "ours"],
		["https://shop.qorpera.site", "ours"],
		["what ever?!", "inside"],
		["under_score.example", "not_a_name"],
		["co.uk", "shared"],
		["https://www.com.au/", "shared"],
		["*.github.io", "shared"],
		["vercel.app", "shared"],
		["*.*.example", "not_a_name"],
	])("is not taken from %s", (typed, problem) => {
		const [found] = namesIn(typed);
		expect(found).toMatchObject({ problem });
		expect(nameProblemWords(found as never)).toContain((found as { typed: string }).typed);
	});

	it("is taken where it stands below a shared ending, and where it only looks like one", () => {
		const names = ["shop.co.uk", "me.github.io", "co.example", "com.dk.example", "id.me.example", "t.co"];
		expect(namesIn(names.join(" "))).toEqual(names.map((name) => ({ name })));
	});

	it.each([
		["xn--blbr-roah.dk", "blåbær.dk"],
		["xn--mnchen-3ya.de", "münchen.de"],
		[
			"shop.xn--p1b6ci4b4b3a.xn--11b5bs3a9aj6g",
			"shop.\u0909\u0926\u093e\u0939\u0930\u0923.\u092a\u0930\u0940\u0915\u094d\u0937\u093e",
		],
		["*.xn--blbr-roah.dk", "*.blåbær.dk"],
		["example.com", undefined],
		["xn--not%code.dk", undefined],
		["xn--a.dk", undefined],
	])("is shown the way it is written: %s", (name, written) => {
		expect(asWritten(name)).toBe(written);
		if (written) expect(namesIn(written)).toEqual([{ name }]);
	});

	it("is not ours only because it ends like ours", () => {
		expect(namesIn("notqorpera.com qorpera.com.example")).toEqual([
			{ name: "notqorpera.com" },
			{ name: "qorpera.com.example" },
		]);
	});

	it("covers what is under it, and with a star only that", () => {
		expect([covers(["github.com"], "api.github.com"), covers(["github.com"], "notgithub.com")]).toEqual([
			true,
			false,
		]);
		expect([covers(["*.a.example"], "x.a.example"), covers(["*.a.example"], "a.example")]).toEqual([true, false]);
		for (const { names } of READY_NAMES) expect(namesIn(names.join(" "))).toEqual(names.map((name) => ({ name })));
	});
});

describe("whether it is in force", () => {
	it.each([
		["open, and nothing refused", shown("open"), undefined, "open"],
		["open, and nothing refused, where hosts hold", shown("open", ["a.example"]), HOLDS, "open"],
		["a list, and no word from the hosts", shown("only-listed"), undefined, "not_held"],
		["a list the hosts ignore", shown("only-listed"), IGNORES, "not_held"],
		["a list the hosts ignore, whatever else is said", shown("only-listed"), { ...IGNORES, held: true }, "not_held"],
		["a list they hold", shown("only-listed"), HOLDS, "held"],
		["a newer one than they hold", { ...shown("only-listed"), version: "v2" }, HOLDS, "not_everywhere"],
		[
			"a newer one than the database knows",
			{ ...shown("only-listed"), version: "v2" },
			{ ...HOLDS, held: false, soon: true },
			"not_everywhere",
		],
		["one they have not managed in a minute", shown("only-listed"), { ...HOLDS, held: false }, "not_everywhere"],
		["one they are about to hold", shown("only-listed"), { ...HOLDS, held: false, soon: true }, "soon"],
		["names refused by hand, ignored", shown("open", [], ["b.example"]), IGNORES, "not_held"],
		["names refused by hand, held", shown("open", [], ["b.example"]), HOLDS, "held"],
	] as const)("%s", (_what, rules, state, standing) => {
		expect(networkStanding(rules, state)).toBe(standing);
	});

	it("is read for one company, and from an older database there is no word", async () => {
		const rpc = vi.fn(
			async (): Promise<unknown> => ({
				schema: "qorpera.network-rules-state/v1",
				version: id(1),
				hosts: true,
				held: true,
				soon: false,
			}),
		);
		const cloud = { rpc } as unknown as Cloud;
		expect(await readNetworkRulesState(cloud, id(9))).toEqual({
			version: id(1),
			hosts: true,
			held: true,
			soon: false,
		});
		expect(rpc).toHaveBeenCalledWith("qorpera_read_network_rules_state", { p_profile_id: id(9) }, undefined);
		rpc.mockResolvedValueOnce({ schema: "qorpera.network-rules-state/v1", version: null, held: "yes" });
		expect(await readNetworkRulesState(cloud, id(9))).toEqual({
			version: null,
			hosts: false,
			held: false,
			soon: false,
		});
		rpc.mockRejectedValueOnce(
			new CloudRpcError("qorpera_read_network_rules_state", { message: "gone", code: "PGRST202" }),
		);
		expect(await readNetworkRulesState(cloud, id(9))).toBeUndefined();
	});
});

const folderWith = (text?: string) => {
	const fake = folderFake();
	if (text !== undefined) fake.put(NETWORK_RULES_PATH, text);
	return fake;
};

describe("the file", () => {
	const listed = { mode: "only-listed", allow: ["github.com"] } as const;
	const save = (folder: ReturnType<typeof folderFake>["folder"], from: NetworkRulesShown) =>
		saveNetworkRules(folder, from, listed, "Not saved.", never());

	it("is made with its folder where there is none, and read again", async () => {
		const { folder, text } = folderWith();
		const none = await readNetworkRules(folder, never());
		expect(none).toMatchObject({ text: null, version: null, rules: { mode: "open", allow: [], block: [] } });
		expect(await save(folder, none)).toBe("saved");
		expect(text(NETWORK_RULES_PATH)).toBe('mode = "only-listed"\nallow = [\n\t"github.com",\n]\n');
		expect((await readNetworkRules(folder, never())).rules).toMatchObject(listed);
	});

	it("is never written over what somebody else has saved meanwhile", async () => {
		const { folder, text } = folderWith('mode = "open"\n');
		const first = await readNetworkRules(folder, never());
		expect(await save(folder, first)).toBe("saved");
		const kept = text(NETWORK_RULES_PATH);
		expect(await saveNetworkRules(folder, first, { mode: "open", allow: [] }, "Not saved.", never())).toBe("changed");
		expect(
			await saveNetworkRules(folder, { ...first, version: null }, { mode: "open", allow: [] }, "No.", never()),
		).toBe("changed");
		expect(text(NETWORK_RULES_PATH)).toBe(kept);
	});

	it("is not taken for an open one when it can not be read", async () => {
		const { folder } = folderWith('mode = "shut"\n');
		await expect(readNetworkRules(folder, never())).rejects.toThrow("mode must be one of");
	});
});

describe("the websites in Settings", () => {
	const views: NetworkRulesView[] = [];
	afterEach(() => {
		for (const view of views.splice(0)) view.dispose();
		document.body.replaceChildren();
		vi.useRealTimers();
	});
	const opened = async (from: NetworkRulesShown, state: NetworkRulesState | undefined, manages = true) => {
		const now = { from, state, manages };
		const host = {
			canManage: () => now.manages,
			read: vi.fn<NetworkRulesHost["read"]>(async () => now.from),
			state: vi.fn<NetworkRulesHost["state"]>(async () => now.state),
			save: vi.fn<NetworkRulesHost["save"]>(async (_shown, rules) => {
				now.from = { text: "", version: "v2", rules: { ...now.from.rules, ...rules } };
				return "saved";
			}),
		};
		const view = new NetworkRulesView(host, never());
		views.push(view);
		document.body.append(view.el);
		await settle();
		const all = <E extends HTMLElement>(selector: string) => [...view.el.querySelectorAll<E>(selector)];
		return {
			host,
			view,
			now,
			all,
			says: () => view.el.textContent ?? "",
			names: () => all(".settings-network-list li > span").map((item) => item.textContent),
			pick: (mode: string) => all<HTMLInputElement>(`[value="${mode}"]`)[0]!.click(),
			press: (label: string) =>
				all<HTMLButtonElement>("button")
					.find((item) => item.textContent === label)!
					.click(),
			add: (typed: string) => {
				const input = all<HTMLInputElement>(".settings-network-add input")[0]!;
				input.value = typed;
				input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
				return input;
			},
			warned: () => all(".settings-network-before").map((item) => item.textContent),
		};
	};
	const NOT = "Saved, but not in force. The servers do not hold it yet, so the agents can still reach all websites.";

	it("never says that a list is in force without every server's own word", async () => {
		for (const state of [undefined, IGNORES]) {
			const { says, all } = await opened(shown("only-listed", ["github.com"]), state);
			expect(says()).toContain(NOT);
			expect(all('[role="alert"]')).toHaveLength(1);
			expect(says()).not.toContain("In force.");
		}
		const held = await opened(shown("only-listed", ["github.com"]), HOLDS);
		expect(held.says()).toContain("In force. Every server your agents run on holds it.");
		held.host.state.mockRejectedValue(new Error("offline"));
		vi.useFakeTimers();
	});

	it("takes its word back as soon as a server no longer holds it", async () => {
		vi.useFakeTimers();
		const host: NetworkRulesHost = {
			canManage: () => true,
			read: async () => shown("only-listed"),
			state: vi.fn<NetworkRulesHost["state"]>(async () => HOLDS),
			save: async () => "saved",
		};
		const view = new NetworkRulesView(host, never());
		views.push(view);
		await vi.advanceTimersByTimeAsync(0);
		expect(view.el.textContent).toContain("In force.");
		vi.mocked(host.state).mockRejectedValue(new Error("offline"));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(view.el.textContent).toContain(NOT);
	});

	it("says before it is saved what stops at that moment, and that an empty list means no website", async () => {
		const { pick, warned, add, all, names, press, host, now, says } = await opened(shown("open"), HOLDS);
		expect(says()).not.toContain("The list");
		pick("only-listed");
		expect(names()).toEqual(STARTERS);
		expect(warned()).toEqual(["When you save, work that is going on is cut off from everything else at once."]);
		pick("open");
		expect(warned()).toEqual([]);
		expect(says()).not.toContain("Undo");
		pick("only-listed");
		for (const name of STARTERS) all(`[aria-label="Remove ${name}"]`)[0]!.click();
		expect(warned()).toEqual([
			"The agents can not fetch the parts the projects are built from, and work that needs them does not get through.",
			"When you save, work that is going on is cut off from everything else at once.",
			"The list is empty. Then the agents can reach no website at all.",
		]);
		const input = add("https://www.example.com/shop localhost");
		expect(names()).toEqual(["example.com"]);
		expect([input.value, document.activeElement]).toEqual(["localhost", input]);
		expect(says()).toContain("“localhost” is no website on the internet.");
		expect(warned()).toEqual([
			"The agents can not fetch the parts the projects are built from, and work that needs them does not get through.",
			"When you save, work that is going on is cut off from everything else at once.",
		]);
		now.state = { version: "v2", hosts: true, held: false, soon: true };
		press("Save");
		await settle();
		expect(host.save.mock.calls[0]![1]).toEqual({ mode: "only-listed", allow: ["example.com"] });
		expect(says()).toContain("Saved. It is in force within a minute.");
		expect(warned()).toHaveLength(1);
	});

	it("says nothing of cutting off where the servers hold no list, nor where one only adds to it", async () => {
		const ignoring = await opened(shown("open"), undefined);
		ignoring.pick("only-listed");
		ignoring.add("example.com");
		expect(ignoring.warned()).toEqual([
			"The servers do not hold such a list yet. Once you save it, it stops nothing until they do.",
		]);
		const wider = await opened(shown("only-listed", ["a.example", ...STARTERS]), HOLDS);
		wider.add("b.example");
		expect(wider.warned()).toEqual([]);
		wider.all<HTMLButtonElement>('[aria-label="Remove a.example"]')[0]!.click();
		expect(wider.warned()).toEqual(["When you save, work that is going on is cut off from everything else at once."]);
	});

	it("ticks what is ready, takes it away again, and keeps what somebody wrote", async () => {
		const { all, names, press, host } = await opened(shown("only-listed", ["example.com", "github.com"]), HOLDS);
		const ticks = () => all<HTMLInputElement>('[type="checkbox"]');
		expect(ticks().map((tick) => tick.checked)).toEqual(READY_NAMES.map(() => false));
		ticks()[1]!.click();
		expect(names()).toEqual(["example.com", ...READY_NAMES[1]!.names]);
		expect(ticks()[1]!.checked).toBe(true);
		ticks()[1]!.click();
		expect(names()).toEqual(["example.com"]);
		press("Undo");
		expect(names()).toEqual(["example.com", "github.com"]);
		expect(all("button").some((item) => item.textContent === "Save")).toBe(false);
		expect(host.save).not.toHaveBeenCalled();
	});

	it("takes nothing twice, and nothing the file refuses by hand", async () => {
		const { add, says, names } = await opened(shown("only-listed", ["a.example"], ["casino.example"]), HOLDS);
		expect(says()).toContain("Always refused, written in the file by hand: casino.example");
		add("x.a.example www.casino.example");
		expect(names()).toEqual(["a.example"]);
		expect(says()).toContain("“x.a.example” is on the list already.");
		expect(says()).toContain("“casino.example” is refused by what stands in the file by hand.");
	});

	it("shows the newer one when somebody has saved meanwhile, and keeps what one chose when a save fails", async () => {
		const { pick, press, host, now, says, all, names } = await opened(shown("open"), HOLDS);
		pick("only-listed");
		host.save.mockRejectedValueOnce(new Error("The line is down."));
		press("Save");
		await settle();
		expect(says()).toContain("The line is down.");
		expect(all<HTMLInputElement>('[value="only-listed"]')[0]!.checked).toBe(true);
		const going = deferred<"saved" | "changed">();
		host.save.mockReturnValueOnce(going.promise);
		press("Save");
		press("Save");
		expect(all<HTMLInputElement>("input").every((input) => input.disabled || input.type === "text")).toBe(true);
		now.from = { ...shown("only-listed", ["other.example"]), version: "v3" };
		going.resolve("changed");
		await settle();
		expect(host.save).toHaveBeenCalledTimes(2);
		expect(says()).toContain("Somebody has changed it meanwhile. This is how it stands now.");
		expect(names()).toEqual(["other.example"]);
	});

	it("is only read by a member and a viewer, who see as well whether it is in force", async () => {
		const { all, says, now, view } = await opened(shown("only-listed", ["a.example"]), IGNORES, false);
		expect(all("button, .settings-network-add, [type=checkbox]")).toEqual([]);
		expect(all<HTMLInputElement>("[type=radio]").every((input) => input.disabled)).toBe(true);
		expect(says()).toContain(NOT);
		expect(says()).toContain("Only an owner or an admin changes this.");
		now.manages = true;
		view.update();
		expect(all(".settings-network-add")).toHaveLength(1);
	});

	it("says what it stops and what not, and shows no choice for a file it can not read", async () => {
		const { says } = await opened(shown("only-listed"), HOLDS);
		expect(says()).toContain("A page where anybody can write is still a way out, GitHub and npm too.");
		expect(says()).toContain("Searching the web still works");
		expect(says()).toContain("shares its address with one on the list can still be reached");
		const long = await opened(shown("only-listed", ["release-assets.githubusercontent.com"]), HOLDS);
		expect(long.all(".settings-network-list li > span")[0]!.innerHTML).toBe(
			"release-assets.<wbr>githubusercontent.<wbr>com",
		);
		const danish = await opened(shown("only-listed", ["xn--blbr-roah.dk"]), HOLDS);
		expect(danish.all(".settings-network-list li")[0]!.textContent).toBe("blåbær.dkxn--blbr-roah.dk");
		const { folder } = folderWith('mode = "shut"\n');
		const broken = await opened(shown("open"), HOLDS);
		broken.host.read.mockImplementation((signal) => readNetworkRules(folder, signal));
		await broken.view.refresh();
		expect(broken.says()).toContain("can not be read, so it can not be changed here.");
		expect(broken.says()).toContain("mode must be one of");
		expect(broken.all("input")).toEqual([]);
	});
});
