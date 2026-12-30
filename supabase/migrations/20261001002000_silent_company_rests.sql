set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_company_paused(uuid)') is null
		or to_regclass('public.qorpera_account_presence') is null then
		raise exception '20261001002000 needs 20260930843000_surface_platform_live and 20260930690000_friends_last_online_leaderboard'; end if;
end $$;

create function public.qorpera_company_unattended(p_company_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
	select coalesce(max(greatest(presence.last_seen_at, account.last_sign_in_at, member.joined_at))
		< clock_timestamp() - interval '14 days', false)
	from public.qorpera_profile_members as member
	join auth.users as account on account.id = member.user_id
	left join public.qorpera_account_presence as presence on presence.user_id = member.user_id
	where member.profile_id = p_company_id and member.role <> 'viewer'
$$;
revoke all on function public.qorpera_company_unattended(uuid)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create or replace function public.qorpera_surface_company_paused(p_company_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
	select public.qorpera_company_execution_paused(p_company_id) or public.qorpera_company_unattended(p_company_id)
$$;
