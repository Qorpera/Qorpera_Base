begin;

insert into auth.users (id, email, email_confirmed_at, last_sign_in_at, raw_user_meta_data)
values
	('11800000-0000-4000-8000-00000000000a', 'presence-a@example.test', statement_timestamp(), null, '{"display_name":"Presence A"}'),
	('11800000-0000-4000-8000-00000000000b', 'presence-b@example.test', statement_timestamp(), null, '{"display_name":"Presence B"}'),
	('11800000-0000-4000-8000-00000000000c', 'presence-c@example.test', statement_timestamp(),
		statement_timestamp() - interval '2 days', '{"display_name":"Presence C"}');

insert into public.qorpera_profiles (id, name, created_by_user_id)
values
	('11800000-0000-4000-8000-000000000101', 'Presence shop', '11800000-0000-4000-8000-00000000000a');
insert into public.qorpera_profile_members (profile_id, user_id, email, display_name, role, joined_at)
values
	('11800000-0000-4000-8000-000000000101', '11800000-0000-4000-8000-00000000000a', 'presence-a@example.test', 'Presence A', 'owner', statement_timestamp() - interval '3 days');
insert into public.qorpera_good_will_months (profile_id, month, sales_ore, moms_ore, net_ore)
values
	('11800000-0000-4000-8000-000000000101', '2026-10-01', 62500, 12500, 50000);

select set_config('request.jwt.claims', '{"sub":"11800000-0000-4000-8000-00000000000a","email":"presence-a@example.test","role":"authenticated","user_metadata":{}}', true);
set local role authenticated;

do $$
declare v jsonb; v_first timestamptz; v_ok boolean := false;
begin
	if current_user <> 'authenticated' then
		raise exception 'presence suite is not running as authenticated (got %)', current_user;
	end if;
	perform public.qorpera_send_friend_request('presence-b@example.test');
	select public.qorpera_mark_online() into v;
	v_first := (v ->> 'last_seen_at')::timestamptz;
	if v_first is null or v_first < clock_timestamp() - interval '1 minute' then
		raise exception 'mark_online did not record now: %', v;
	end if;
	select public.qorpera_mark_online() into v;
	if (v ->> 'last_seen_at')::timestamptz is distinct from v_first then
		raise exception 'a second mark within 30 seconds moved the time: % then %', v_first, v;
	end if;
	begin
		perform 1 from public.qorpera_account_presence;
	exception when insufficient_privilege then v_ok := true;
	end;
	if not v_ok then raise exception 'authenticated could read qorpera_account_presence'; end if;
end
$$;

reset role;

select set_config('request.jwt.claims', '{"sub":"11800000-0000-4000-8000-00000000000c","email":"presence-c@example.test","role":"authenticated","user_metadata":{}}', true);
set local role authenticated;

do $$
declare v jsonb;
begin
	perform public.qorpera_send_friend_request('presence-a@example.test');
	select friend into v from jsonb_array_elements(public.qorpera_list_friends()) friend
	where friend ->> 'user_id' = '11800000-0000-4000-8000-00000000000a';
	if v ->> 'status' is distinct from 'pending' or v ->> 'last_seen_at' is not null then
		raise exception 'C sees A''s last online time on a pending request: %', v;
	end if;
end
$$;

reset role;

select set_config('request.jwt.claims', '{"sub":"11800000-0000-4000-8000-00000000000b","email":"presence-b@example.test","role":"authenticated","user_metadata":{}}', true);
set local role authenticated;

do $$
declare v jsonb; v_friend jsonb;
begin
	select public.qorpera_send_friend_request('presence-a@example.test') into v;
	if v ->> 'status' is distinct from 'accepted' then
		raise exception 'B and A are not friends: %', v;
	end if;
	select friend into v_friend from jsonb_array_elements(public.qorpera_list_friends()) friend
	where friend ->> 'user_id' = '11800000-0000-4000-8000-00000000000a';
	if v_friend ->> 'last_seen_at' is null then
		raise exception 'B does not see when A was last online: %', v_friend;
	end if;
	if v_friend ?| array['companies', 'main_profile_id', 'tasks', 'last_week_tasks', 'revenue_ore'] then
		raise exception 'B sees company information in the friends list: %', v_friend;
	end if;
end
$$;

reset role;

select set_config('request.jwt.claims', '{"sub":"11800000-0000-4000-8000-00000000000a","email":"presence-a@example.test","role":"authenticated","user_metadata":{}}', true);
set local role authenticated;

do $$
declare v jsonb;
begin
	select friend into v from jsonb_array_elements(public.qorpera_list_friends()) friend
	where friend ->> 'user_id' = '11800000-0000-4000-8000-00000000000c';
	if v ->> 'status' is distinct from 'pending' or v ->> 'last_seen_at' is not null then
		raise exception 'A sees C''s last online time on an incoming request: %', v;
	end if;
end
$$;

reset role;
rollback;
