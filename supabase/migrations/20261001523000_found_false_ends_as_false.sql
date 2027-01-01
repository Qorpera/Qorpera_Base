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
	says text not null,
	part text not null check (char_length(btrim(part)) between 1 and 160),
	saw text not null check (char_length(btrim(saw)) between 1 and 500),
	repeat_it text not null check (char_length(btrim(repeat_it)) between 1 and 300),
	found_at timestamptz not null default clock_timestamp(),
	looked_at timestamptz,
	same boolean,
	stranger_saw text check (char_length(stranger_saw) <= 500),
	check (same is null or looked_at is not null)
);
create unique index qorpera_to_prove_findings_one_open on public.qorpera_to_prove_findings(entry_id) where looked_at is null;
create index qorpera_to_prove_findings_entry on public.qorpera_to_prove_findings(entry_id, found_at);
create index qorpera_to_prove_findings_session on public.qorpera_to_prove_findings(session_id, found_at);
create index qorpera_to_prove_findings_company on public.qorpera_to_prove_findings(profile_id);

create table public.qorpera_to_prove_hand_ins (
	session_id uuid primary key references public.qorpera_surface_sessions(id) on delete cascade,
	shown_entry_id uuid references public.qorpera_to_prove(id) on delete cascade,
	untried boolean not null default false,
	said_at timestamptz not null default clock_timestamp(),
	check ((shown_entry_id is null) = untried)
);
create index qorpera_to_prove_hand_ins_entry on public.qorpera_to_prove_hand_ins(shown_entry_id);

alter table public.qorpera_surface_escalations drop constraint qorpera_surface_escalations_reason_check,
	add constraint qorpera_surface_escalations_reason_check check (reason in ('needs_input', 'failed', 'conflict', 'untried_ready', 'verified_ready',
		'verification_requested', 'verification_failed', 'exploration_complete'));
alter table public.qorpera_to_prove_findings enable row level security;
alter table public.qorpera_to_prove_hand_ins enable row level security;
revoke all on public.qorpera_to_prove_findings, public.qorpera_to_prove_hand_ins from public, anon, authenticated, service_role, qorpera_secret_broker;

-- WHY: a runtime without this file can neither ask a maker for a verdict nor tell a stranger of a finding, and with it all stays as it was.
create function public.qorpera_to_prove_asks_verdict()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select bundle.manifest -> 'implementation' ? 'packages/runtime/src/cloud-found-false.ts'
		from public.qorpera_active_runtime_bundle as active join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id
		where active.singleton), false)
$$;

create function public.qorpera_to_prove_asks()
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when public.qorpera_to_prove_asks_verdict() then '{"verdict":true}'::jsonb else '{}'::jsonb end
$$;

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
		|| '"' || finding.says || '" ' || left(finding.saw, 300), E'\n' order by finding.found_at)
	from public.qorpera_to_prove_findings as finding where finding.session_id = p_session_id and finding.looked_at is not null
$$;

-- WHY: only qorpera_to_prove_ends writes this row, and it says why in the same step, so nothing is held back without a word.
create function public.qorpera_to_prove_nobody_tried(p_session_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_to_prove_hand_ins as said where said.session_id = p_session_id and said.untried)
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
		update public.qorpera_to_prove as entry set updated_at = clock_timestamp(),
			last_seen = left(case when p_same is null then 'Called false, and nobody else could look: ' || v_finding.saw
				else 'Called false, but a stranger did not see it: ' || coalesce(nullif(btrim(p_saw), ''), v_finding.saw) end, 440),
			place = case when public.qorpera_sentences_by(v_finding.profile_id) = 'session' or (select count(*) >= 8 from public.qorpera_to_prove as item
				where item.profile_id = entry.profile_id and item.place = 'list' and item.id <> entry.id) then 'drawer' else place end
		where entry.id = v_finding.entry_id and entry.place = 'list';
	end if;
end $$;

create function public.qorpera_to_prove_nobody_looks(p_session_id uuid)
returns void language sql security definer set search_path = '' as $$
	select public.qorpera_to_prove_finding_settles(finding.id, null, null) from public.qorpera_to_prove_findings as finding
	where finding.session_id = p_session_id and finding.looked_at is null
$$;

create function public.qorpera_to_prove_session_turns()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if new.state = 'queued' then
		delete from public.qorpera_to_prove_hand_ins where session_id = new.id;
	else
		perform public.qorpera_to_prove_nobody_looks(new.id);
	end if;
	return null;
end $$;
create trigger qorpera_to_prove_session_turns after update of state on public.qorpera_surface_sessions
	for each row when (old.state is distinct from new.state and new.state in ('queued', 'failed', 'discarded') and new.tries_session_id is null)
	execute function public.qorpera_to_prove_session_turns();

create function public.qorpera_native_to_prove_verdict(p_profile_id uuid, p_session_id uuid, p_lease_token uuid, p_verdict jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_found public.qorpera_to_prove_findings%rowtype;
	v_part constant text := nullif(btrim(p_verdict ->> 'part'), '');
	v_saw constant text := nullif(btrim(p_verdict ->> 'saw'), '');
	v_repeat constant text := nullif(btrim(p_verdict ->> 'repeat'), '');
	v_says constant text := nullif(btrim(p_verdict #>> '{instead,says}'), '');
	v_shown_when constant text := nullif(btrim(p_verdict #>> '{instead,shownWhen}'), '');
	v_by constant text := public.qorpera_sentences_by(p_profile_id);
	v_same integer;
begin
	select session.* into v_session from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id for update;
	if not found or v_session.state <> 'running' or p_lease_token is null or v_session.lease_token is distinct from p_lease_token then
		raise exception 'Surface session lease is not active' using errcode = '42501'; end if;
	if v_session.is_internal or v_by is null then raise exception 'This session has no sentence' using errcode = '42501'; end if;
	if p_verdict -> 'shown' = 'true' then
		if v_session.to_prove_id is null then raise exception 'This session holds no sentence' using errcode = '55000'; end if;
		insert into public.qorpera_to_prove_hand_ins(session_id, shown_entry_id) values (v_session.id, v_session.to_prove_id)
		on conflict (session_id) do update set shown_entry_id = excluded.shown_entry_id, untried = false, said_at = clock_timestamp();
		return;
	end if;
	select finding.* into v_found from public.qorpera_to_prove_findings as finding where finding.session_id = v_session.id order by finding.found_at desc limit 1;
	if num_nonnulls(v_part, v_saw, v_repeat) > 0 then
		if num_nonnulls(v_part, v_saw, v_repeat) < 3 then
			raise exception 'False needs part, saw and repeat' using errcode = '22023'; end if;
		select entry.* into v_entry from public.qorpera_to_prove as entry where entry.place in ('list', 'drawer') and entry.id = coalesce(v_session.to_prove_id,
			case when v_found.looked_at is not null and v_found.same is null and (public.qorpera_to_prove_taker(v_found.entry_id)).id is null then v_found.entry_id end)
		for update;
		if not found then raise exception 'This session has no open sentence that could be false' using errcode = '55000'; end if;
		perform public.qorpera_to_prove_finding_settles(finding.id, null, null) from public.qorpera_to_prove_findings as finding
		where finding.entry_id = v_entry.id and finding.looked_at is null;
		insert into public.qorpera_to_prove_findings(profile_id, entry_id, session_id, says, part, saw, repeat_it)
		values (p_profile_id, v_entry.id, v_session.id, v_entry.says, left(v_part, 160), left(v_saw, 500), left(v_repeat, 300)) returning * into v_found;
		-- WHY: an orphan settled just above may have put the entry in the drawer, and this finding is about it.
		update public.qorpera_to_prove set place = 'list' where id = v_entry.id and place = 'drawer';
		delete from public.qorpera_to_prove_hand_ins where session_id = v_session.id;
		update public.qorpera_surface_sessions set to_prove_id = null, notify_on_ready = true where id = v_session.id;
		v_session.to_prove_id := null;
	elsif v_says is null then
		raise exception 'Say shown, or false with part, saw and repeat' using errcode = '22023';
	end if;
	if v_says is not null then
		if v_shown_when is null then raise exception 'instead needs says and shownWhen' using errcode = '22023'; end if;
		if v_session.to_prove_id is not null or v_found.id is null then
			raise exception 'instead comes with a sentence that was found false' using errcode = '55000'; end if;
		if exists (select 1 from public.qorpera_to_prove_findings as finding where finding.session_id = v_session.id
			and public.qorpera_same_words(finding.says, v_says)) then
			raise exception 'That is the sentence you found false. Say only what does hold' using errcode = '55000'; end if;
		select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = v_found.entry_id;
		if v_by = 'cofounder' then
			select item.number into v_same from public.qorpera_to_prove as item where item.profile_id = p_profile_id and item.place <> 'aim'
				and public.qorpera_same_words(item.says, v_says) limit 1;
			if found then raise exception 'Entry % says that already. Say what is new', v_same using errcode = '55000'; end if;
			if (select count(*) from public.qorpera_to_prove as item where item.profile_id = p_profile_id and item.place = 'list' and item.id <> v_entry.id) >= 8 then
				raise exception 'The list holds eight, so no other sentence fits. Finish without instead: the change then waits for a member, untried' using errcode = '55000'; end if;
		end if;
		update public.qorpera_surface_sessions set to_prove_id = public.qorpera_to_prove_add(p_profile_id, 'list', left(v_says, 160), left(v_shown_when, 200),
			v_entry.if_false, v_entry.rank) where id = v_session.id returning * into v_session;
		insert into public.qorpera_to_prove_hand_ins(session_id, shown_entry_id) values (v_session.id, v_session.to_prove_id)
		on conflict (session_id) do update set shown_entry_id = excluded.shown_entry_id, untried = false, said_at = clock_timestamp();
	end if;
end $$;

create function public.qorpera_to_prove_ends(p_session public.qorpera_surface_sessions, p_text text)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_untried constant boolean := not exists (select 1 from public.qorpera_to_prove as entry where entry.ended_by_session_id = p_session.id and entry.ended_as = 'proven')
		and exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id and change.status in ('staged', 'conflicted'));
	v_text constant text := concat_ws(E'\n', public.qorpera_to_prove_found_line(p_session.id), nullif(btrim(p_text), ''),
		case when v_untried then 'Nobody has tried what this session changed, so it waits for a member''s yes.' end);
	v_request uuid;
begin
	if v_untried then
		insert into public.qorpera_to_prove_hand_ins(session_id, untried) values (p_session.id, true)
		on conflict (session_id) do update set shown_entry_id = null, untried = true, said_at = clock_timestamp();
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (p_session.profile_id, p_session.id, 'system', 'Nobody has tried this change, so it waits for a member''s yes.');
		if p_session.review_policy = 'critic' then
			v_request := public.qorpera_surface_emit_cofounder_escalation(p_session.id, 'verification_requested', v_text, null);
			if exists (select 1 from public.qorpera_surface_escalations where id = v_request and wake_id is not null) then
				update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = v_request, closed_at = null,
					current_activity = 'Awaiting independent review', updated_at = clock_timestamp() where id = p_session.id;
				return;
			end if;
		end if;
	end if;
	perform public.qorpera_surface_finish_verified_session(p_session, v_text);
end $$;

create function public.qorpera_to_prove_verdict_first(p_session public.qorpera_surface_sessions, p_summary text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_finding public.qorpera_to_prove_findings%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_commit text;
	v_stranger uuid;
	v_entry public.qorpera_to_prove%rowtype;
	v_why text;
begin
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = p_session.surface_id;
	select finding.* into v_finding from public.qorpera_to_prove_findings as finding
	where finding.session_id = p_session.id and finding.looked_at is null order by finding.found_at limit 1;
	if found then
		v_commit := coalesce((select change.head_sha from public.qorpera_surface_changes as change where change.session_id = p_session.id
			and change.status = 'staged' and change.head_sha is not null order by change.seq desc limit 1), v_surface.live_head_sha);
		if v_surface.source_kind = 'code_repo' and coalesce(v_commit, '') ~ '^[0-9a-f]{40}$' then
			insert into public.qorpera_surface_sessions(profile_id, surface_id, machine_id, title, prompt, origin_kind, origin_label,
				origin_ref, created_by_user_id, turn_member_initiated, steered_for_user_id, parent_run_id, state, base_sha, is_internal,
				claude_binding_id, claude_model, claude_effort, to_prove_id, tries_session_id)
			values (p_session.profile_id, p_session.surface_id, p_session.machine_id, 'A stranger looks at what was found',
				concat_ws(E'\n', v_finding.says, v_finding.saw, v_finding.repeat_it), 'automation', 'A stranger',
				jsonb_build_object('triesCommit', v_commit, 'looksAt', v_finding.id), p_session.created_by_user_id, false,
				public.qorpera_surface_turn_asked_by(p_session), p_session.parent_run_id, 'queued', v_surface.live_head_sha, true,
				p_session.claude_binding_id, p_session.claude_model, p_session.claude_effort, v_finding.entry_id, p_session.id)
			returning id into v_stranger;
			update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = v_stranger, closed_at = null,
				current_activity = 'A stranger is looking at what it found', updated_at = clock_timestamp() where id = p_session.id;
			return true;
		end if;
		perform public.qorpera_to_prove_finding_settles(v_finding.id, null, null);
	end if;
	select finding.* into v_finding from public.qorpera_to_prove_findings as finding
	where finding.session_id = p_session.id order by finding.found_at desc limit 1;
	if found and (p_session.to_prove_id is null or v_surface.source_kind <> 'code_repo' or not exists (select 1 from public.qorpera_surface_changes as change
		where change.session_id = p_session.id and change.status = 'staged')) then
		if p_session.to_prove_id is null and p_session.turn_member_initiated is distinct from true and exists (select 1 from public.qorpera_surface_changes as change
			where change.session_id = p_session.id and change.status in ('staged', 'conflicted') and change.created_at > v_finding.looked_at) then
			perform public.qorpera_to_prove_stop(p_session, 'Its sentence was found false, and it did not say what its new work shows, so nobody can try it. Start a new session.');
		else
			perform public.qorpera_to_prove_ends(p_session, p_summary);
		end if;
		return true;
	end if;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = p_session.to_prove_id;
	if v_entry.id is null or v_surface.source_kind <> 'code_repo' or not public.qorpera_to_prove_asks_verdict()
		or v_entry.ended_as = 'proven' and v_entry.ended_by_session_id = p_session.id
		or not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id and change.status in ('staged', 'conflicted')) then return false; end if;
	v_why := case when v_entry.place <> 'list' then 'Its sentence is not open any more, so no stranger was sent.'
		when not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id and change.status = 'staged')
			then 'Its change is in conflict with what landed since, so no stranger could try it.'
		when not exists (select 1 from public.qorpera_to_prove_hand_ins as said where said.session_id = p_session.id and said.shown_entry_id = p_session.to_prove_id)
			then 'It did not say whether its sentence holds, so no stranger was sent.' end;
	if v_why is null then return false; end if;
	perform public.qorpera_to_prove_ends(p_session, concat_ws(E'\n', p_summary, v_why));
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
	-- WHY: a refuted sentence never sends work back; what holds is tried by its own sentence, and a change without one waits for a yes.
	if not public.qorpera_to_prove_finish(v_session, null) then perform public.qorpera_to_prove_ends(v_session, null); end if;
end $$;

revoke all on function public.qorpera_to_prove_asks_verdict(), public.qorpera_to_prove_found_line(uuid),
	public.qorpera_to_prove_nobody_tried(uuid), public.qorpera_to_prove_finding_settles(uuid, boolean, text),
	public.qorpera_to_prove_asks(), public.qorpera_to_prove_nobody_looks(uuid),
	public.qorpera_to_prove_session_turns(), public.qorpera_to_prove_ends(public.qorpera_surface_sessions, text),
	public.qorpera_to_prove_verdict_first(public.qorpera_surface_sessions, text),
	public.qorpera_to_prove_finding_looked(public.qorpera_surface_sessions, public.qorpera_surface_sessions, text, text)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_native_to_prove_verdict(uuid, uuid, uuid, jsonb) from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_to_prove_verdict(uuid, uuid, uuid, jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_native_to_prove_verdict', 'profile');

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_to_prove_finish(public.qorpera_surface_sessions,text)',
			E'\tperform public.qorpera_to_prove_file(p_session.profile_id, p_summary);\n',
			E'\tperform public.qorpera_to_prove_file(p_session.profile_id, p_summary);\n\tif public.qorpera_to_prove_verdict_first(p_session, p_summary) then return true; end if;\n'],
		array['public.qorpera_to_prove_owed(public.qorpera_surface_sessions)',
			E'\tselect p_session.to_prove_id is null and ',
			E'\tselect p_session.to_prove_id is null\n\t\tand not exists (select 1 from public.qorpera_to_prove_findings as finding where finding.session_id = p_session.id)\n\t\tand '],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'')\n',
			E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'')\n'
			|| E'\t\t\t|| coalesce((select jsonb_build_object(''doubted'', left(string_agg(distinct finding.part, ''; ''), 400)) from public.qorpera_to_prove_findings as finding\n'
			|| E'\t\t\t\twhere (finding.entry_id = entry.id and finding.same is distinct from true and finding.says = entry.says or finding.session_id = p_session.tries_session_id) having count(*) > 0), ''{}'')\n'],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'(select jsonb_build_object(''kind'', ''write'',\n', E'(select public.qorpera_to_prove_asks() || jsonb_build_object(''kind'', ''write'',\n'],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'(select jsonb_build_object(''kind'', ''take'', ', E'(select public.qorpera_to_prove_asks() || jsonb_build_object(''kind'', ''take'', '],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'\tselect case\n',
			E'\tselect case\n\t\twhen p_session.origin_ref ? ''looksAt'' then (select jsonb_build_object(''kind'', ''finding'', ''says'', finding.says, ''part'', finding.part,\n'
			|| E'\t\t\t''saw'', finding.saw, ''repeat'', finding.repeat_it, ''commitSha'', p_session.origin_ref ->> ''triesCommit'',\n'
			|| E'\t\t\t''liveSha'', case when p_session.base_sha <> p_session.origin_ref ->> ''triesCommit'' then p_session.base_sha end,\n'
			|| E'\t\t\t''before'', (select left(btrim(earlier.checks_summary ->> ''summary''), 300) from public.qorpera_surface_sessions as earlier\n'
			|| E'\t\t\t\twhere earlier.to_prove_id = finding.entry_id and earlier.tries_session_id is not null and not earlier.origin_ref ? ''looksAt''\n'
			|| E'\t\t\t\t\tand earlier.checks_summary ->> ''status'' = ''failed'' and split_part(earlier.prompt, E''\\n'', 1) = finding.says\n'
			|| E'\t\t\t\torder by earlier.created_at desc limit 1))\n'
			|| E'\t\t\tfrom public.qorpera_to_prove_findings as finding where finding.id = (p_session.origin_ref ->> ''looksAt'')::uuid)\n'
			|| E'\t\twhen p_session.tries_session_id is null and p_session.to_prove_id is null and public.qorpera_to_prove_asks_verdict()\n'
			|| E'\t\t\tand public.qorpera_sentences_by(p_session.profile_id) is not null and exists (select 1 from public.qorpera_to_prove_findings as finding\n'
			|| E'\t\t\t\twhere finding.session_id = p_session.id and (finding.looked_at is null or p_session.turn_member_initiated is distinct from true))\n'
			|| E'\t\t\tthen (select jsonb_build_object(''kind'', ''found'', ''verdict'', true, ''says'', finding.says, ''saw'', finding.saw,\n'
			|| E'\t\t\t\t''looked'', finding.looked_at is not null, ''same'', finding.same, ''owes'', p_session.turn_member_initiated is distinct from true,\n'
			|| E'\t\t\t\t''list'', public.qorpera_to_prove_text(p_session.profile_id, false))\n'
			|| E'\t\t\tfrom public.qorpera_to_prove_findings as finding where finding.session_id = p_session.id order by finding.found_at desc limit 1)\n'],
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
			E'''A stranger tried it, and it does not work yet. '' || v_saw || case when public.qorpera_to_prove_asks_verdict()\n'
			|| E'\t\t\t\tthen E''\\nIf this shows that the sentence is false in any part, do not try again: say so with toProveFalse.'' else '''' end, null);'],
		array['public.qorpera_to_prove_stop(public.qorpera_surface_sessions,text)',
			E'''verification_failed'', p_why, null);',
			E'''verification_failed'', concat_ws(E''\\n'', public.qorpera_to_prove_found_line(p_session.id), p_why), null);'],
		array['public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)',
			E'\tif v_session.review_policy <> ''none'' then\n\t\tupdate', E'\tif v_session.review_policy = ''critic'' or v_session.review_policy <> ''none'' and not public.qorpera_to_prove_nobody_tried(v_session.id) then\n\t\tupdate'],
		array['public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)',
			E'\t\t\tand v_session.applies_directly and v_surface.applies_directly then\n',
			E'\t\t\tand v_session.applies_directly and v_surface.applies_directly and not public.qorpera_to_prove_nobody_tried(v_session.id) then\n'],
		array['public.qorpera_surface_finish_verified_session(public.qorpera_surface_sessions,text)',
			E'v_session.id, ''verified_ready'',', E'v_session.id, case when public.qorpera_to_prove_nobody_tried(v_session.id) and not v_session.verification_passed\n'
			|| E'\t\t\t\t\tand public.qorpera_to_prove_asks_verdict() then ''untried_ready'' else ''verified_ready'' end,'],
		array['public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)',
			E'''conflict'', ''verified_ready'',', E'''conflict'', ''untried_ready'', ''verified_ready'','],
		array['public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)',
			E'if p_reason in (''verified_ready'',', E'if p_reason in (''untried_ready'', ''verified_ready'','],
		array['public.qorpera_pin_wake_occurrence()',
			E'v_surf_esc.reason in (''verified_ready'',', E'v_surf_esc.reason in (''untried_ready'', ''verified_ready'','],
		array['public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)',
			E'\t\tand (not p_session.verification_passed or p_session.state',
			E'\t\tand (not p_session.verification_passed and not (p_session.review_policy <> ''critic'' and public.qorpera_to_prove_nobody_tried(p_session.id)) or p_session.state'],
		array['public.qorpera_native_surface_cancel_session_turn(uuid,uuid,text)',
			E'\tvalues (v_session.profile_id, p_session_id, ''system'', v_reason);\n',
			E'\tvalues (v_session.profile_id, p_session_id, ''system'', v_reason);\n\tperform public.qorpera_to_prove_nobody_looks(p_session_id);\n'],
		array['public.qorpera_cancel_surface_session_turn(uuid)',
			E'\tvalues (v_session.profile_id, p_session_id, ''system'', v_user_id, ''Stopped by member.'');\n',
			E'\tvalues (v_session.profile_id, p_session_id, ''system'', v_user_id, ''Stopped by member.'');\n\tperform public.qorpera_to_prove_nobody_looks(p_session_id);\n']];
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
