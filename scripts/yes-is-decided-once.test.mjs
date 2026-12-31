import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const supabase = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "supabase");

test("SQL test 1484 runs the very statements migration 20261001007000 answers existing rows with", () => {
	const migration = readFileSync(join(supabase, "migrations", "20261001007000_yes_is_decided_once.sql"), "utf8");
	const statements = migration.match(/^update public\.[\s\S]*?;$/gm);
	assert.equal(statements.length, 2);
	const sql = readFileSync(join(supabase, "tests", "1484_yes_is_decided_once.test.sql"), "utf8");
	for (const statement of statements) assert.ok(sql.includes(statement));
});
