begin;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000000000","role":"service_role"}', false);

create function pg_temp.dk_assert(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
	if p_ok is not true then raise exception 'Dispatcher key: %', p_what; end if;
end $$;
create function pg_temp.dk_id() returns uuid language sql immutable as $$ select '14720000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.dk_valid(p_key text) returns boolean language plpgsql as $$
begin
	return public.qorpera_runner_orchestrator_control_valid(pg_temp.dk_id(), repeat(p_key, 64));
end $$;
create function pg_temp.dk_rotate(p_key text, p_next text) returns boolean language plpgsql as $$
begin
	perform public.qorpera_rotate_runner_orchestrator_control(pg_temp.dk_id(), repeat(p_key, 64), repeat(p_next, 64));
	return true;
exception when insufficient_privilege then return false;
end $$;
create function pg_temp.dk_revived() returns bigint language sql as $$
	select count(*) from jsonb_array_elements(public.qorpera_runtime_bundle_roll_status() -> 'revived') as each(shown)
	where shown ->> 'orchestratorId' = pg_temp.dk_id()::text and shown ->> 'providerAdapter' = 'managed'
		and (shown ->> 'revivedAt')::timestamptz > now() - interval '1 minute'
$$;
create function pg_temp.dk_stand_still(p_past_the_end interval) returns void language sql as $$
	update public.qorpera_runner_orchestrators set control_token_expires_at = statement_timestamp() - p_past_the_end
	where id = pg_temp.dk_id()
$$;

select public.qorpera_register_runner_orchestrator(pg_temp.dk_id(), 'Key fixture', 'managed', repeat('a', 64), 300);
select pg_temp.dk_stand_still('1 second');
select pg_temp.dk_assert(not pg_temp.dk_rotate('a', 'b'), 'an install key that ended is renewed');
select pg_temp.dk_stand_still('-1 minute');
select pg_temp.dk_assert(pg_temp.dk_rotate('a', 'a'), 'a replay under an install key is refused');
select pg_temp.dk_stand_still('1 second');
select pg_temp.dk_assert(not pg_temp.dk_rotate('a', 'b'), 'an install key renews itself');

select public.qorpera_register_runner_orchestrator(pg_temp.dk_id(), 'Key fixture', 'managed', repeat('a', 64), 300);
select pg_temp.dk_assert(pg_temp.dk_rotate('a', 'b') and pg_temp.dk_valid('b') and not pg_temp.dk_valid('a'),
	'a first renewal does not replace the install key');

select pg_temp.dk_assert(pg_temp.dk_revived() = 0, 'a renewal in time counts as a revival');
select pg_temp.dk_stand_still('29 days');
select pg_temp.dk_assert(not pg_temp.dk_valid('b'), 'a key that ended still does work');
do $$
begin
	perform public.qorpera_runner_orchestrator_dispatch(pg_temp.dk_id(), repeat('b', 64),
		'qorpera_orchestrator_due_summary', '{}'::jsonb);
	raise exception 'Dispatcher key: a key that ended still dispatches';
exception when insufficient_privilege then null;
end $$;
select pg_temp.dk_assert(not pg_temp.dk_rotate('a', 'c'), 'a key that was replaced is renewed');
select pg_temp.dk_assert(not pg_temp.dk_rotate('d', 'c'), 'a stranger''s key is renewed');
select pg_temp.dk_assert(pg_temp.dk_rotate('b', 'c') and pg_temp.dk_valid('c') and not pg_temp.dk_valid('b'),
	'a dispatcher back after 29 days is not let in');

select pg_temp.dk_assert(pg_temp.dk_revived() = 1, 'a key exchanged after its end is not shown to the operator');

select pg_temp.dk_stand_still('-1 day');
select pg_temp.dk_assert(pg_temp.dk_rotate('c', 'c') and pg_temp.dk_valid('c'), 'a replay is refused');
select pg_temp.dk_assert(exists (
	select 1 from public.qorpera_runner_orchestrators where id = pg_temp.dk_id()
		and control_token_expires_at < statement_timestamp() + interval '2 days'), 'a replay prolongs a key in place');

select pg_temp.dk_stand_still('8 days');
select pg_temp.dk_assert(not pg_temp.dk_rotate('b', 'c'), 'a replaced key passes as a replay');
select pg_temp.dk_assert(pg_temp.dk_rotate('c', 'c') and not pg_temp.dk_valid('c'), 'a replay under an ended key is refused or renews it');
select pg_temp.dk_assert(pg_temp.dk_rotate('c', 'd') and pg_temp.dk_valid('d') and not pg_temp.dk_valid('c'),
	'a dispatcher that lost the answer and stood still cannot swap its key');

select pg_temp.dk_stand_still('31 days');
select pg_temp.dk_assert(not pg_temp.dk_rotate('d', 'e') and not pg_temp.dk_rotate('d', 'd'), 'a key is renewed for ever');

select pg_temp.dk_stand_still('1 day');
update public.qorpera_runner_orchestrators set status = 'revoked' where id = pg_temp.dk_id();
select pg_temp.dk_assert(not pg_temp.dk_rotate('d', 'e'), 'a revoked dispatcher is let back in');
select pg_temp.dk_assert(pg_temp.dk_revived() = 0, 'a revoked dispatcher is still shown as one to look at');

update public.qorpera_runner_orchestrators set status = 'active' where id = pg_temp.dk_id();
select public.qorpera_register_runner_orchestrator(pg_temp.dk_id(), 'Key fixture', 'managed', repeat('e', 64), 300);
select pg_temp.dk_stand_still('1 second');
select pg_temp.dk_assert(not pg_temp.dk_rotate('e', 'f'), 'a new install key keeps the 30 days of the old one');
select pg_temp.dk_assert(pg_temp.dk_revived() = 0, 'a dispatcher registered again keeps its old revival');

select pg_temp.dk_assert(not has_function_privilege(r,
	'public.qorpera_rotate_runner_orchestrator_control(uuid,text,text,integer)', 'EXECUTE'), r || ' may renew a key')
from unnest(array['anon', 'authenticated']) as r;
select pg_temp.dk_assert(has_function_privilege('service_role',
	'public.qorpera_rotate_runner_orchestrator_control(uuid,text,text,integer)', 'EXECUTE'), 'the edge function may not renew a key');

select public.qorpera_register_runner_orchestrator(pg_temp.dk_id(), 'Key fixture', 'managed', repeat('a', 64), 300);
do $$
declare
	v_claims text;
begin
	foreach v_claims in array array['{}', '{"role":"anon"}', '{"role":"authenticated"}'] loop
		perform set_config('request.jwt.claims', v_claims, false);
		perform pg_temp.dk_assert(not pg_temp.dk_rotate('a', 'b'), 'a caller without the service role renews a key: ' || v_claims);
	end loop;
end $$;
rollback;
