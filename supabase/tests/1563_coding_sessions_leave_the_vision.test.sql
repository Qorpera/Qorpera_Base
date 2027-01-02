-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"
create function pg_temp.cl_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.cl_actor(p_actor jsonb) returns jsonb language sql as $$
	select case when p_actor ? 'runId' then pg_temp.c4_actor(p_actor) else p_actor end
$$;
create function pg_temp.cl_does(p_actor jsonb, p_unit jsonb) returns text language plpgsql as $$
declare v jsonb; v_manifest text;
begin
	perform pg_temp.base_claims('service_role');
	select known.manifest_text into v_manifest from public.qorpera_folder_upload_intents as known where known.manifest_sha256 = p_unit #>> '{file,manifestSha256}' limit 1;
	if v_manifest is not null then perform pg_temp.base_seal(pg_temp.cl_actor(p_actor), v_manifest); end if;
	v := public.qorpera_folder_commit(pg_temp.cwf_environment(), pg_temp.cl_actor(p_actor), 'leave-' || md5(p_actor::text || p_unit::text), jsonb_build_array(p_unit));
	return v #>> '{units,0,outcome}';
end $$;
create function pg_temp.cl_text(p_path text, p_text text) returns jsonb language sql as $$
	select jsonb_build_object('op', 'write', 'path', p_path, 'file', pg_temp.base_stage(p_text)) || case when pg_temp.base_version(p_path) is not null then jsonb_build_object('expectedVersion', pg_temp.base_version(p_path)) else '{}'::jsonb end
$$;
create function pg_temp.cl_vision(p_by text) returns jsonb language sql as $$
	select pg_temp.base_write('QorperaOS/vision/vision.md', 'vision', E'# Base\n' || p_by || E'\n', '{"kind":"vision","name":"Base"}', pg_temp.base_version('QorperaOS/vision/vision.md'))
$$;
create function pg_temp.cl_move(p_from text, p_to text) returns jsonb language sql as $$
	select jsonb_build_object('op', 'move', 'from', p_from, 'to', p_to, 'expectedVersion', pg_temp.base_version(p_from)) || case when p_from like '%.md' then '{}'::jsonb else jsonb_build_object('asOfSeq', (select clock.last_seq from public.qorpera_folder_clocks as clock where clock.environment_id = pg_temp.cwf_environment())) end
$$;
create function pg_temp.cl_folder(p_path text) returns jsonb language sql as $$ select jsonb_build_object('op', 'mkdir', 'path', p_path) $$;

do $$
declare v_talk jsonb; v_worker constant uuid := extensions.gen_random_uuid(); v_coding jsonb; v_owner constant jsonb := pg_temp.base_owner(); v_path text; v_who record; v_version uuid; v_view jsonb; v_token constant uuid := extensions.gen_random_uuid(); v_machine constant uuid := extensions.gen_random_uuid();
begin
	v_talk := pg_temp.cwf_post(pg_temp.cwf_alice(), 'Write down what we do');
	perform pg_temp.cwf_dispatch(v_talk, 'leave-coding-1', pg_temp.cwf_brief(v_worker, 'coding', 'codex'));
	v_coding := pg_temp.cwf_coding_turn(v_worker);

	for v_who in select * from (values ('a member', v_owner), ('an agent in a conversation', v_talk)) as listed(who, actor) loop
		perform pg_temp.cl_is('1: ' || v_who.who || ' changes the vision', pg_temp.cl_does(v_who.actor, pg_temp.cl_vision(v_who.who)), 'saved');
		perform pg_temp.cl_is('1: ' || v_who.who || ' writes what agents read first', pg_temp.cl_does(v_who.actor, pg_temp.cl_text('CLAUDE.md', v_who.who)), 'saved');
	end loop;
	perform pg_temp.cl_does(v_owner, pg_temp.cl_folder('QorperaOS/skills'));
	perform pg_temp.cl_is('1: a member makes a skill''s folder', pg_temp.cl_does(v_owner, pg_temp.cl_folder('QorperaOS/skills/orders')), 'saved');
	perform pg_temp.cl_is('1: and an agent in a conversation writes the skill', pg_temp.cl_does(v_talk, pg_temp.cl_text('QorperaOS/skills/orders/SKILL.md', E'---\nname: orders\ndescription: How to take an order\n---\nAsk for the size.\n')), 'saved');

	perform pg_temp.cl_is('2: a coding session leaves the vision', pg_temp.cl_does(v_coding, pg_temp.cl_vision('a session')), 'denied');
	foreach v_path in array array['QorperaOS/vision/reading.md', 'QorperaOS/vision/notes.md', 'QorperaOS/skills/orders/SKILL.md', 'QorperaOS/skills/new.md', 'CLAUDE.md', 'Claude.MD', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', '.mcp.json', 'qorperaos/VISION/vision2.md', U&'\FF23\FF2C\FF21\FF35\FF24\FF25.md', U&'CLAUDE\FF0Emd', 'QorperaOS/agents/alice/notes.md', 'QorperaOS/rules/x.md'] loop
		perform pg_temp.cl_is('2: and ' || v_path, pg_temp.cl_does(v_coding, pg_temp.cl_text(v_path, 'From a session: ' || v_path)), 'denied');
	end loop;
	foreach v_path in array array['.claude', 'QorperaOS/skills/mine', 'QorperaOS/vision/more'] loop
		perform pg_temp.cl_is('2: and a folder ' || v_path, pg_temp.cl_does(v_coding, pg_temp.cl_folder(v_path)), 'denied');
	end loop;
	perform pg_temp.cl_is('2: nor does it delete them', pg_temp.cl_does(v_coding, jsonb_build_object('op', 'delete', 'path', 'CLAUDE.md', 'expectedVersion', pg_temp.base_version('CLAUDE.md'))), 'denied');
	perform pg_temp.cl_is('2: a file of another name', pg_temp.cl_does(v_coding, pg_temp.cl_text('draft.md', 'A draft.')), 'saved');
	perform pg_temp.cl_is('2: takes another name', pg_temp.cl_does(v_coding, pg_temp.cl_move('draft.md', 'final.md')), 'saved');
	perform pg_temp.cl_is('2: does not become one', pg_temp.cl_does(v_coding, pg_temp.cl_move('final.md', 'AGENTS.md')), 'denied');

	perform pg_temp.cl_does(v_owner, pg_temp.cl_folder('box'));
	perform pg_temp.cl_is('2: a member keeps one in a folder', pg_temp.cl_does(v_owner, pg_temp.cl_text('box/CLAUDE.md', 'A member''s.')), 'saved');
	perform pg_temp.cl_is('2: and a session does not move that folder', pg_temp.cl_does(v_coding, pg_temp.cl_move('box', 'box2')), 'denied');
	perform pg_temp.cl_is('2: a folder of its own', pg_temp.cl_does(v_coding, pg_temp.cl_folder('stuff')) || pg_temp.cl_does(v_coding, pg_temp.cl_text('stuff/SKILL.md', 'Steps.')), 'savedsaved');
	foreach v_path in array array['QorperaOS/skills/stuff', 'QorperaOS/vision/stuff', '.claude', 'box/.claude'] loop
		perform pg_temp.cl_is('2: does not become ' || v_path, pg_temp.cl_does(v_coding, pg_temp.cl_move('stuff', v_path)), 'denied');
	end loop;
	perform pg_temp.cl_is('2: but takes another name', pg_temp.cl_does(v_coding, pg_temp.cl_move('stuff', 'things')), 'saved');
	foreach v_path in array array['box/AGENTS.md', '.claude', 'QorperaOS/skills/link'] loop
		perform pg_temp.cl_is('2: no link stands there either: ' || v_path, pg_temp.cl_does(v_coding, jsonb_build_object('op', 'symlink', 'path', v_path, 'target', 'things')), 'denied');
	end loop;
	v_version := pg_temp.base_version('QorperaOS/vision/vision.md');
	perform pg_temp.cl_is('2: a link that points at the vision', pg_temp.cl_does(v_coding, jsonb_build_object('op', 'symlink', 'path', 'things/v.md', 'target', '../QorperaOS/vision/vision.md')), 'saved');
	perform pg_temp.cl_does(v_coding, pg_temp.cl_text('things/v.md', 'Something else.'));
	perform pg_temp.base_assert(pg_temp.base_version('QorperaOS/vision/vision.md') = v_version, '2: changes nothing there');

	perform pg_temp.cl_is('3: it goes on reading them', public.qorpera_folder_actor_allowed(pg_temp.cwf_environment(), pg_temp.clp_company(), jsonb_build_object('kind', 'staff_agent', 'sessionKind', 'coding', 'staffAgentId', pg_temp.cwf_alice(),
		'requesterUserId', v_owner ->> 'userId', 'audience', '{"kind":"company"}'::jsonb), 'QorperaOS/vision/vision.md', 'read')::text, 'true');
	foreach v_path in array array['marketing', 'QorperaOS/surfaces'] loop
		perform pg_temp.cl_is('3: and writing beside them: ' || v_path, pg_temp.cl_does(v_coding, pg_temp.cl_folder(v_path)), 'saved');
	end loop;
	perform pg_temp.cl_is('3: a plan', pg_temp.cl_does(v_coding, pg_temp.cl_text('marketing/plan.md', 'A plan.')), 'saved');

	set local session_replication_role = replica;
	insert into public.qorpera_coding_machines(id, kind, profile_id, environment_id, member_user_id, owner, machine_id_sha256, binding)
	select v_machine, 'member', session.profile_id, session.environment_id, worker.owner_user_id, 'exec-1461', repeat('8', 64), '{}' from public.qorpera_coding_sessions as session join public.qorpera_runtime_workers as worker on worker.id = session.worker_id where session.worker_id = v_worker;
	insert into public.qorpera_runtime_machine_allocations(id, profile_id, provider_adapter, instance_sha256, coding_machine_id, reserved_at) values (v_machine, pg_temp.clp_company(), 'lxd', repeat('9', 64), v_machine, clock_timestamp());
	update public.qorpera_coding_sessions set attached_machine_id = v_machine, attachment_token = v_token, attachment_until = clock_timestamp() + interval '60 seconds', attachment_turn = 1, attached_at = clock_timestamp() where worker_id = v_worker;
	set local session_replication_role = origin;
	v_view := public.qorpera_folder_view_open(pg_temp.cwf_environment(), '{"kind":"platform"}', 'coding_session', jsonb_build_object('workerId', v_worker, 'attachmentToken', v_token));
	v_view := jsonb_build_object('kind', 'view', 'viewId', v_view ->> 'viewId', 'pass', v_view ->> 'pass');
	foreach v_path in array array['QorperaOS/vision/notes.md', 'QorperaOS/skills/orders/SKILL.md', 'CLAUDE.md', 'marketing/CLAUDE.md', 'marketing/plan2.md'] loop
		perform pg_temp.cl_is('5: through the folder on its machine: ' || v_path, pg_temp.cl_does(v_view, pg_temp.cl_text(v_path, 'From the machine: ' || v_path)), case when v_path like '%plan2%' then 'saved' else 'denied' end);
	end loop;
end $$;

select pg_temp.base_assert((select string_agg(listed.key, ', ' order by listed.key) from (values ('code/acme/shop/worktrees/w1/claude.md'), ('code/acme/shop/worktrees/w1/packages/web/agents.md'), ('code/acme/shop/worktrees/w1/.claude/settings.json'), ('code/acme/shop/worktrees/w1/.mcp.json'), ('code/acme/shop/main/claude.md'), ('code/acme/shop/repo.git/refs/heads/qorpera/claude.md'), ('code/company/desk/repo.git/refs/heads/.claude/x'),
	('claude.md.txt'), ('my-claude.md'), ('marketing/agents'), ('marketing/claude/plan.md')) as listed(key) where public.qorpera_folder_coding_protected(listed.key)) is null, '4: inside a repository such a file is part of its code, and another name is another name');
select pg_temp.base_assert((select string_agg(listed.key, ', ' order by listed.key) from (values ('qorperaos/vision'), ('qorperaos/skills'), ('code/claude.md'), ('code/acme/agents.md'), ('code/acme/shop/claude.md'), ('code/acme/shop/.claude/settings.json'), ('code/acme/shop/worktrees/claude.md'), ('code/acme/shop/worktrees/.claude/settings.json'), ('apps/shop/claude.md'), ('apps/shop/src/.claude/settings.json'), ('surfaces/strategy/agents.md'), ('apps/claude.md'), ('apps/.claude/settings.json'), ('surfaces/.claude/x'), ('surfaces/agents.md'), ('.claude/skills/x/skill.md'),
	('marketing/claude.md'), ('marketing/spring/.claude/agents/x.md'), ('code/company/desk/worktrees/w1/claude.md'), ('code/company/desk/worktrees/w1/a/.claude/x')) as listed(key) where not public.qorpera_folder_coding_protected(listed.key)) is null, '4: everywhere else it is for members');
