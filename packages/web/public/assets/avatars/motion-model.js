"use strict";

(() => {
	const faces = Object.freeze(Object.fromEntries(Object.entries({
		planet: [[56.5, 39.7, 6.25, 14.75, -17], [69.2, 38.1, 6.25, 14.75, -17]],
		acorn: [[54.32, 58.08, 6.21, 15.35, -16.36], [67.32, 56.55, 6.12, 15.29, -16.61]],
		flame: [[53.94, 64.09, 5.81, 14.6, -14.82], [66.32, 62.78, 5.81, 14.52, -15.25]],
		rocket: [[50.03, 44.68, 5.61, 13.64, -11], [61.96, 43.1, 5.6, 13.56, -11.11]],
		crown: [[56.74, 55.25, 5.96, 14.79, -10.81], [69.44, 53.79, 5.92, 14.59, -10.85]],
		heart: [[65.35, 45.45, 6.56, 16.86, -9.49], [78.89, 45.43, 6.41, 16.86, -9.99]],
		star: [[53, 54.5, 6, 14.7, -12], [65.61, 52.95, 6, 14.7, -12]],
		cloud: [[55, 64, 6, 14.7, -12], [67.61, 62.45, 6, 14.7, -12]],
		bolt: [[45.25, 48.71, 5.47, 13.4, -12], [56.75, 47.29, 5.47, 13.4, -12]],
		mushroom: [[51.7, 69.77, 6, 14.7, -12], [64.3, 68.23, 6, 14.7, -12]],
		moon: [[54.7, 67.27, 6, 14.7, -12], [67.3, 65.73, 6, 14.7, -12]],
		puzzle: [[50.25, 49.71, 5.47, 13.4, -12], [61.75, 48.29, 5.47, 13.4, -12]],
	}).map(([id, eyes]) => [id, Object.freeze(eyes.map(([x, y, width, height, rotation]) => Object.freeze({ x, y, width, height, rotation })))])));
	const avatars = Object.freeze([
		{ id: "planet", name: "Planet", color: "#3faff3" },
		{ id: "acorn", name: "Acorn", color: "#87674c" },
		{ id: "flame", name: "Flame", color: "#f96e2d" },
		{ id: "rocket", name: "Rocket", color: "#f96e2d" },
		{ id: "crown", name: "Crown", color: "#fcb51b" },
		{ id: "heart", name: "Heart", color: "#e22538" },
		{ id: "star", name: "Star", color: "#fcb51b" },
		{ id: "cloud", name: "Cloud", color: "#3faff3" },
		{ id: "bolt", name: "Bolt", color: "#a145f7" },
		{ id: "mushroom", name: "Mushroom", color: "#e22538" },
		{ id: "moon", name: "Moon", color: "#2047bd" },
		{ id: "puzzle", name: "Puzzle", color: "#0fbd59" },
	].map(Object.freeze));

	function avatarColor(id, surface = "light", selectedColor) {
		const avatar = avatars.find((item) => item.id === id);
		if (!avatar || !["light", "dark", "checker"].includes(surface)) throw new RangeError("Invalid avatar or surface");
		if (selectedColor !== undefined) {
			if (!/^#[\da-f]{6}$/.test(selectedColor)) throw new RangeError("Invalid avatar color");
			if (surface === "dark" && selectedColor === "#312f2d") return "#a29d97";
			return selectedColor;
		}
		return avatar.color;
	}

	window.QORPERA_MOTION_MODEL = Object.freeze({ avatars, faces, avatarColor });
})();
