import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const supabase = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "supabase");

for (const [name, sqlTest, count] of [
	["20261001007000_yes_is_decided_once.sql", "1484_yes_is_decided_once.test.sql", 2],
	["20261001010000_shared_repository_waits.sql", "1488_shared_repository_waits.test.sql", 1],
])
	test(`${sqlTest} runs the very statements ${name} answers existing rows with`, () => {
		const migration = readFileSync(join(supabase, "migrations", name), "utf8");
		const statements = migration.match(/^update public\.[\s\S]*?;$/gm);
		assert.equal(statements.length, count);
		const sql = readFileSync(join(supabase, "tests", sqlTest), "utf8");
		for (const statement of statements) assert.ok(sql.includes(statement));
	});
