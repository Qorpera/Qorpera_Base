-- @fixture 1514_found_false_ends_as_false.test.sql until "savepoint ff_ready;"
savepoint gu_ready;
create function pg_temp.gu_reads(p_session uuid) returns jsonb language sql as $$ select public.qorpera_surface_session_json(pg_temp.cis_session(p_session)) -> 'gaveUp' $$;
create function pg_temp.gu_looked(p_session uuid, p_same boolean, p_saw text) returns void language sql as $$
	select public.qorpera_to_prove_finding_settles((pg_temp.ff_finding(p_session)).id, p_same, p_saw)
$$;
savepoint gu_known;

do $$
declare v constant uuid := pg_temp.cis('built')::uuid; v_read jsonb;
begin
	perform pg_temp.base_assert(pg_temp.gu_reads(v) = 'null', '1: work nobody has found false says nothing');
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	v_read := pg_temp.gu_reads(v);
	perform pg_temp.base_assert(v_read @> '{"says":"A visitor sees what it costs.","part":"the true price","saw":"The price is right in 5 of 20 cases.","same":null,"strangerSaw":null}' and v_read ->> 'at' is not null, '2: its agent''s own word is enough for a warning: ' || v_read::text);
	perform pg_temp.gu_looked(v, true, 'Six of 20.');
	perform pg_temp.base_assert(pg_temp.gu_reads(v) @> '{"same":true,"strangerSaw":"Six of 20."}', '3: a stranger who saw the same makes it the stronger one: ' || pg_temp.gu_reads(v)::text);
end $$;
rollback to savepoint gu_known;

do $$
declare v constant uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	perform pg_temp.gu_looked(v, false, 'All 20 were right.');
	perform pg_temp.base_assert(pg_temp.gu_reads(v) @> '{"same":false,"saw":"The price is right in 5 of 20 cases.","strangerSaw":"All 20 were right."}', '4: a stranger who did not see it stands beside, and the word of its agent stays: ' || pg_temp.gu_reads(v)::text);
end $$;
rollback to savepoint gu_known;

do $$
declare v constant uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false(true));
	perform pg_temp.base_assert((pg_temp.ff_finding(v)).id is not null and pg_temp.gu_reads(v) = 'null', '5: where something else of it does hold, nothing is said');
	perform pg_temp.gu_looked(v, true, 'Six of 20.');
	perform pg_temp.ff_again(v);
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_to_prove_hand_ins where session_id = v) and pg_temp.gu_reads(v) = 'null', '5: nor when Qorpera sends it back later, for the sentence it dropped is not what it works on');
end $$;
rollback to savepoint gu_known;

do $$
declare v constant uuid := pg_temp.cis('built')::uuid; v_session public.qorpera_surface_sessions%rowtype := pg_temp.cis_session(pg_temp.cis('built')::uuid);
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body) values (v_session.profile_id, v, 'agent', null, 'I have found it false.');
	perform pg_temp.base_assert(pg_temp.gu_reads(v) <> 'null', '6: what its agent writes afterwards changes nothing');
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body) values (v_session.profile_id, v, 'member', pg_temp.cis_dana(), 'Show a range instead.');
	perform pg_temp.base_assert(pg_temp.gu_reads(v) = 'null', '6: once somebody has asked for something else since, it is not about what stands there now');
end $$;
rollback to savepoint gu_known;

do $$
begin
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_surface_session_gave_up(public.qorpera_surface_sessions)', 'execute'), '7: only the page''s own read tells it');
end $$;
rollback;
