set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_to_prove_findings') is not null then
		raise exception '20261001523000_found_false_ends_as_false is already applied'; end if;
	if to_regprocedure('public.qorpera_stranger_ended()') is null or to_regprocedure('public.qorpera_to_prove_finish(public.qorpera_surface_sessions,text)') is null then
		raise exception '20261001523000 needs 20261001005000'; end if;
end $$;

create table public.qorpera_to_prove_findings (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	entry_id uuid not null references public.qorpera_to_prove(id) on delete cascade,
	session_id uuid not null references public.qorpera_surface_sessions(id) on delete cascade,
	saw text not null check (char_length(btrim(saw)) between 1 and 500),
	repeat_it text not null check (char_length(btrim(repeat_it)) between 1 and 300),
	found_at timestamptz not null default clock_timestamp(),
	looked_at timestamptz,
	same boolean,
	stranger_saw text check (char_length(stranger_saw) <= 500),
	check (same is null or looked_at is not null)
);
create unique index qorpera_to_prove_findings_one_open on public.qorpera_to_prove_findings(entry_id) where looked_at is null;
create index qorpera_to_prove_findings_entry on public.qorpera_to_prove_findings(entry_id);
create index qorpera_to_prove_findings_session on public.qorpera_to_prove_findings(session_id, found_at);
create index qorpera_to_prove_findings_company on public.qorpera_to_prove_findings(profile_id);
alter table public.qorpera_to_prove_findings enable row level security;
revoke all on public.qorpera_to_prove_findings from public, anon, authenticated, service_role, qorpera_secret_broker;

create or replace function public.qorpera_to_prove_taker(p_entry_id uuid)
returns public.qorpera_surface_sessions language sql stable security definer set search_path = '' as $$
	select session from public.qorpera_surface_sessions as session
	where (session.to_prove_id = p_entry_id or session.id = (select finding.session_id from public.qorpera_to_prove_findings as finding
			where finding.entry_id = p_entry_id and finding.looked_at is null))
		and session.tries_session_id is null
		and session.state in ('queued', 'running', 'needs_input', 'reconciling', 'reconciling_running')
	limit 1
$$;

create function public.qorpera_to_prove_found_line(p_session_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select string_agg(case when finding.same then 'Found false, and a stranger saw the same: ' when finding.same is false
			then 'Called false, but a stranger did not see it: ' else 'Called false, and nobody else could look: ' end
		|| '"' || entry.says || '" ' || left(finding.saw, 300), E'\n' order by finding.found_at)
	from public.qorpera_to_prove_findings as finding join public.qorpera_to_prove as entry on entry.id = finding.entry_id
	where finding.session_id = p_session_id and finding.looked_at is not null
$$;

create function public.qorpera_to_prove_finding_settles(p_finding_id uuid, p_same boolean, p_saw text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_finding public.qorpera_to_prove_findings%rowtype;
begin
	update public.qorpera_to_prove_findings set looked_at = clock_timestamp(), same = p_same, stranger_saw = left(p_saw, 500)
	where id = p_finding_id and looked_at is null returning * into v_finding;
	if not found then return; end if;
	if p_same then
		update public.qorpera_to_prove set place = 'ended', ended_as = 'false', ended_at = clock_timestamp(), ended_by_session_id = v_finding.session_id,
			ended_note = left(v_finding.saw || coalesce(' A stranger saw the same: ' || nullif(btrim(p_saw), ''), ''), 500), updated_at = clock_timestamp()
		where id = v_finding.entry_id and place = 'list';
	else
		update public.qorpera_to_prove set updated_at = clock_timestamp(),
			last_seen = left(case when p_same is null then 'Called false, and nobody else could look: ' || v_finding.saw
				else 'Called false, but a stranger did not see it: ' || coalesce(nullif(btrim(p_saw), ''), v_finding.saw) end, 440),
			place = case when public.qorpera_sentences_by(v_finding.profile_id) = 'session' then 'drawer' else place end
		where id = v_finding.entry_id and place = 'list';
	end if;
end $$;

create function public.qorpera_native_to_prove_false(p_profile_id uuid, p_session_id uuid, p_lease_token uuid, p_finding jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_saw constant text := nullif(btrim(p_finding ->> 'saw'), '');
	v_repeat constant text := nullif(btrim(p_finding ->> 'repeat'), '');
	v_says constant text := nullif(btrim(p_finding #>> '{instead,says}'), '');
	v_shown_when constant text := nullif(btrim(p_finding #>> '{instead,shownWhen}'), '');
	v_finding uuid;
	v_denied text;
begin
	select session.* into v_session from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id for update;
	if not found or v_session.state <> 'running' or p_lease_token is null or v_session.lease_token is distinct from p_lease_token then
		raise exception 'Surface session lease is not active' using errcode = '42501'; end if;
	if v_session.is_internal or public.qorpera_sentences_by(p_profile_id) is null then
		raise exception 'This session has no sentence' using errcode = '42501'; end if;
	if v_saw is null and v_repeat is null and v_says is null then
		raise exception 'Say what you saw, and how somebody else sees the same' using errcode = '22023'; end if;
	if v_saw is not null or v_repeat is not null then
		if v_saw is null or v_repeat is null then raise exception 'A finding needs saw and repeat' using errcode = '22023'; end if;
		select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = v_session.to_prove_id and entry.place = 'list' for update;
		if not found then raise exception 'This session has no open sentence that could be false' using errcode = '55000'; end if;
		insert into public.qorpera_to_prove_findings(profile_id, entry_id, session_id, saw, repeat_it)
		values (p_profile_id, v_entry.id, v_session.id, left(v_saw, 500), left(v_repeat, 300)) returning id into v_finding;
		update public.qorpera_surface_sessions set to_prove_id = null, notify_on_ready = true where id = v_session.id;
		v_session.to_prove_id := null;
		select coalesce(nullif(btrim(stranger.checks_summary ->> 'summary'), ''), '') into v_denied from public.qorpera_surface_sessions as stranger
		where stranger.to_prove_id = v_entry.id and stranger.tries_session_id is not null and stranger.checks_summary ->> 'status' = 'failed'
			and not stranger.origin_ref ? 'looksAt' order by stranger.created_at desc limit 1;
		if found then perform public.qorpera_to_prove_finding_settles(v_finding, true, v_denied); end if;
	end if;
	if v_says is not null then
		if v_shown_when is null then raise exception 'instead needs says and shownWhen' using errcode = '22023'; end if;
		if v_session.to_prove_id is not null or not exists (select 1 from public.qorpera_to_prove_findings as finding where finding.session_id = v_session.id) then
			raise exception 'instead comes with a sentence that was found false' using errcode = '55000'; end if;
		if exists (select 1 from public.qorpera_to_prove_findings as finding join public.qorpera_to_prove as entry on entry.id = finding.entry_id
			where finding.session_id = v_session.id and public.qorpera_same_words(entry.says, v_says)) then
			raise exception 'That is the sentence you found false. Say what your change does' using errcode = '55000'; end if;
		update public.qorpera_surface_sessions set to_prove_id = public.qorpera_to_prove_add(p_profile_id, 'list', left(v_says, 160), left(v_shown_when, 200))
		where id = v_session.id;
	end if;
end $$;

create function public.qorpera_to_prove_finding_asks(p_session public.qorpera_surface_sessions)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_finding public.qorpera_to_prove_findings%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_commit text;
	v_stranger uuid;
begin
	select finding.* into v_finding from public.qorpera_to_prove_findings as finding
	where finding.session_id = p_session.id and finding.looked_at is null order by finding.found_at limit 1;
	if not found then return false; end if;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = v_finding.entry_id;
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = p_session.surface_id;
	v_commit := coalesce((select change.head_sha from public.qorpera_surface_changes as change where change.session_id = p_session.id
		and change.status = 'staged' and change.head_sha is not null order by change.seq desc limit 1), v_surface.live_head_sha);
	if v_surface.source_kind <> 'code_repo' or coalesce(v_commit, '') !~ '^[0-9a-f]{40}$' then
		perform public.qorpera_to_prove_finding_settles(v_finding.id, null, null);
		return false;
	end if;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, machine_id, title, prompt, origin_kind, origin_label,
		origin_ref, created_by_user_id, turn_member_initiated, steered_for_user_id, parent_run_id, state, base_sha, is_internal,
		claude_binding_id, claude_model, claude_effort, to_prove_id, tries_session_id)
	values (p_session.profile_id, p_session.surface_id, p_session.machine_id, 'A stranger looks at what was found',
		v_entry.says || E'\n' || v_finding.saw || E'\n' || v_finding.repeat_it, 'automation', 'A stranger',
		jsonb_build_object('triesCommit', v_commit, 'looksAt', v_finding.id), p_session.created_by_user_id, false,
		public.qorpera_surface_turn_asked_by(p_session), p_session.parent_run_id, 'queued', v_surface.live_head_sha, true,
		p_session.claude_binding_id, p_session.claude_model, p_session.claude_effort, v_entry.id, p_session.id)
	returning id into v_stranger;
	update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = v_stranger, closed_at = null,
		current_activity = 'A stranger is looking at what it found', updated_at = clock_timestamp() where id = p_session.id;
	return true;
end $$;

create function public.qorpera_to_prove_finding_looked(p_stranger public.qorpera_surface_sessions, p_session public.qorpera_surface_sessions,
	p_answer text, p_saw text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_surface_sessions%rowtype;
begin
	perform public.qorpera_to_prove_finding_settles((p_stranger.origin_ref ->> 'looksAt')::uuid, p_answer = 'passed', case when p_answer is not null then p_saw end);
	update public.qorpera_surface_sessions set state = 'ready', current_activity = null, updated_at = clock_timestamp()
	where id = p_session.id returning * into v_session;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
	values (v_session.profile_id, v_session.id, 'system', case p_answer when 'passed' then 'A stranger looked at what was found, and saw the same. ' || p_saw
		when 'failed' then 'A stranger looked at what was found, and did not see it. ' || p_saw else 'No stranger could look at what was found.' end);
	-- WHY: a refuted sentence never sends work back; what was changed on the way is tried by its own sentence, and without one it waits untried.
	if not public.qorpera_to_prove_finish(v_session, null) then
		perform public.qorpera_surface_finish_verified_session(v_session, public.qorpera_to_prove_found_line(v_session.id));
	end if;
end $$;

revoke all on function public.qorpera_to_prove_found_line(uuid), public.qorpera_to_prove_finding_settles(uuid, boolean, text),
	public.qorpera_to_prove_finding_asks(public.qorpera_surface_sessions),
	public.qorpera_to_prove_finding_looked(public.qorpera_surface_sessions, public.qorpera_surface_sessions, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_native_to_prove_false(uuid, uuid, uuid, jsonb) from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_to_prove_false(uuid, uuid, uuid, jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_native_to_prove_false', 'profile');

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_to_prove_finish(public.qorpera_surface_sessions,text)',
			E'\tperform public.qorpera_to_prove_file(p_session.profile_id, p_summary);\n',
			E'\tperform public.qorpera_to_prove_file(p_session.profile_id, p_summary);\n\tif public.qorpera_to_prove_finding_asks(p_session) then return true; end if;\n'],
		array['public.qorpera_to_prove_owed(public.qorpera_surface_sessions)',
			E'\tselect p_session.to_prove_id is null and ',
			E'\tselect p_session.to_prove_id is null\n\t\tand not exists (select 1 from public.qorpera_to_prove_findings as finding where finding.session_id = p_session.id)\n\t\tand '],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'\tselect case\n',
			E'\tselect case\n\t\twhen p_session.origin_ref ? ''looksAt'' then (select jsonb_build_object(''kind'', ''finding'', ''says'', entry.says, ''saw'', finding.saw,\n'
			|| E'\t\t\t''repeat'', finding.repeat_it, ''commitSha'', p_session.origin_ref ->> ''triesCommit'')\n'
			|| E'\t\t\tfrom public.qorpera_to_prove_findings as finding join public.qorpera_to_prove as entry on entry.id = finding.entry_id\n'
			|| E'\t\t\twhere finding.id = (p_session.origin_ref ->> ''looksAt'')::uuid)\n'],
		array['public.qorpera_stranger_ended()',
			E'\tselect count(*) into v_tries from public.qorpera_surface_sessions as stranger\n\twhere stranger.tries_session_id = v_session.id',
			E'\tif new.origin_ref ? ''looksAt'' then\n\t\tperform public.qorpera_to_prove_finding_looked(new, v_session, v_answer, v_saw);\n\t\treturn null;\n\tend if;\n'
			|| E'\tselect count(*) into v_tries from public.qorpera_surface_sessions as stranger\n\twhere stranger.tries_session_id = v_session.id and stranger.to_prove_id is not distinct from new.to_prove_id'],
		array['public.qorpera_stranger_ended()',
			E'perform public.qorpera_surface_finish_verified_session(v_session, ''A stranger tried it, and it works. '' || v_saw);',
			E'perform public.qorpera_surface_finish_verified_session(v_session, concat_ws(E''\\n'', public.qorpera_to_prove_found_line(v_session.id),\n'
			|| E'\t\t\t''A stranger tried it, and it works. '' || v_saw));'],
		array['public.qorpera_stranger_ended()',
			E'''A stranger tried it, and it does not work yet. '' || v_saw, null);',
			E'''A stranger tried it, and it does not work yet. '' || v_saw\n'
			|| E'\t\t\t|| E''\\nIf this shows that the sentence itself is false, do not try again: say so with toProveFalse.'', null);'],
		array['public.qorpera_to_prove_stop(public.qorpera_surface_sessions,text)',
			E'''verification_failed'', p_why, null);',
			E'''verification_failed'', concat_ws(E''\\n'', public.qorpera_to_prove_found_line(p_session.id), p_why), null);']];
	v_target regprocedure;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001523000 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001523000 anchor found % time(s) in %: %', v_count, v_patches[v_i][1], left(v_patches[v_i][2], 80); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
