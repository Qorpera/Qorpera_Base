import { describe, expect, it } from "vitest";
import { buildLibraryModel, coverFigure, LIBRARY_COVER_HUES } from "../src/app/views/surface-blocks/library-model.ts";

describe("the figure a drawn cover shows", () => {
	it("is the first amount of money or share in the text, with its unit", () => {
		expect(coverFigure("Muse 2 koster 269,99 € i Muses EU-butik, hvilket er 2.017,82 kr. med kursen 7,4737.")).toBe(
			"269,99 €",
		);
		expect(coverFigure("Headspace koster 99,00 kr. om måneden eller 749,00 kr. om året.")).toBe("99,00 kr.");
		expect(coverFigure("A cup costs 31 kr at 300 pieces.")).toBe("31 kr");
		expect(coverFigure("Three chains publish a trade margin of 48 to 52 percent.")).toBe("48 to 52 percent");
		expect(coverFigure("I lægger 30–50.000 kr. selv.")).toBe("30–50.000 kr.");
		expect(coverFigure("Moms er 25 % af prisen.")).toBe("25 %");
		expect(coverFigure("The crown is $1,899 or US$ 1.499.")).toBe("$1,899");
		expect(coverFigure("Budget: DKK 30K, or kr. 2 995 a band.")).toBe("DKK 30K");
		expect(coverFigure("Markedet er 2,2 mio. kr. om året.")).toBe("2,2 mio. kr.");
		expect(coverFigure("It costs EUR 390 before VAT.")).toBe("EUR 390");
		expect(coverFigure("Et bånd koster 2 995 kroner, altså 400 euro.")).toBe("2 995 kroner");
	});

	it("keeps the whole amount and its scale, and shows no figure sooner than half of one", () => {
		expect(coverFigure("The market is €2.5bn.")).toBe("€2.5bn");
		expect(coverFigure("It reached $3.4m ARR in year one.")).toBe("$3.4m");
		expect(coverFigure("It raised $1.2B.")).toBe("$1.2B");
		expect(coverFigure("DKK 2.5bn in sales a year.")).toBe("DKK 2.5bn");
		expect(coverFigure("A market of €2.5 bn.")).toBe("€2.5 bn");
		expect(coverFigure("Der sælges for 3 mia. kr. om året.")).toBe("3 mia. kr.");
		expect(coverFigure("Sold at €2.5x revenue.")).toBeUndefined();
		expect(coverFigure("Kursen er 7,4737 kr. pr. euro.")).toBe("7,4737 kr.");
	});

	it("is nothing where a number is not money or a share", () => {
		for (const text of [
			"Muse 2 kan ikke sendes til Danmark.",
			"We checked 30 devices. Three come close.",
			"Senest 14 dage før, opened 27.11.2026.",
			"Der er 30 krukker på lager og 4 kronblade i vasen.",
			"Model A4 kr og 12percentage.",
			"",
		])
			expect(coverFigure(text), text).toBeUndefined();
	});
});

describe("the cover the library draws for a post", () => {
	const post = (theme: string | undefined, extra: Record<string, unknown>) =>
		JSON.stringify({
			headline: "A post",
			subtitle: "What it is about.",
			date: "2026-01-10",
			...(theme === undefined
				? {}
				: {
						question: "What does it cost?",
						theme,
						shortAnswer: ["It costs 31 kr a cup. [1]", "A later claim says 5 %. [1]"],
						sources: [
							{
								n: 1,
								title: "Prices",
								publisher: "Maker",
								url: "https://example.com/prices",
								opened: "2026-01-10",
								backs: "31 kr",
								checked: "2026-01-11",
							},
						],
						method: ["Read once."],
						notFound: [],
					}),
			sections: [],
			...extra,
		});
	const model = (files: Record<string, string>, themes: readonly string[] = []) =>
		buildLibraryModel({
			paths: Object.keys(files),
			text: (path) => ({ value: files[path], base: files[path] }),
			file: { themes: themes.map((name) => ({ name })) },
			resolve: (path) => path,
		});

	it("takes the figure from the first claim only, and a plain report's from its first key figure", () => {
		const built = model({
			"a.report.json": post("Making", {}),
			"b.report.json": post("Making", { shortAnswer: ["The pottery is booked. [1]", "A cup costs 31 kr. [1]"] }),
			"c.report.json": post(undefined, { keyMetrics: [{ label: "Left", value: "112 kr" }] }),
			"d.report.json": post(undefined, {}),
		});
		const drawn = Object.fromEntries(built.posts.map((item) => [item.path, item.drawn]));
		expect(drawn["a.report.json"]).toEqual({ hue: 1, figure: "31 kr", say: "It costs 31 kr a cup." });
		expect(drawn["b.report.json"]).toEqual({ hue: 1, say: "The pottery is booked." });
		expect(drawn["c.report.json"]).toEqual({ hue: 0, figure: "112 kr", say: "Left" });
		expect(drawn["d.report.json"]).toEqual({ hue: 0, say: "What it is about." });
	});

	it("gives each theme its own colour in the order the themes are named, and starts over after the last", () => {
		const names = Array.from({ length: LIBRARY_COVER_HUES }, (_, index) => `Theme ${index}`);
		const built = model(
			Object.fromEntries(names.map((name, index) => [`${index}.report.json`, post(name, {})])),
			[...names].reverse(),
		);
		const hues = new Map(built.posts.map((item) => [item.themeName, item.drawn.hue]));
		expect(names.map((name) => hues.get(name))).toEqual([1, 7, 6, 5, 4, 3, 2, 1]);
	});
});
