set local lock_timeout = '3s';

create index qorpera_execution_sponsor_reservations_settled on public.qorpera_execution_sponsor_reservations
	using btree (provider_connection_id, settled_at);
-- WHY: the time of a worker's turn is looked up at its wake, which ends with the run's last attempt or after it
-- (qorpera_runner_execution_status_event); SQL test 1535 holds that.
create index qorpera_wake_occurrences_dispatched_work on public.qorpera_wake_occurrences
	using btree (profile_id, (coalesce(finished_at, 'infinity'::timestamptz))) where source_kind = 'worker-dispatch' and run_id is not null;
create index qorpera_runtime_workers_claude_login_company on public.qorpera_runtime_workers
	using btree (claude_login_id, profile_id) where claude_login_id is not null;
drop index public.qorpera_runtime_workers_claude_login;
create or replace function public.qorpera_plan_work(p_login_id uuid, p_from timestamptz, p_to timestamptz)
returns table (profile_id uuid, model text, started_at timestamptz, ended_at timestamptz)
language sql stable security definer set search_path = '' set enable_seqscan = off as $$
	-- WHY: "offset 0" and the orders keep every step a lookup in its own index. Left to the planner, the statistics of
	-- an empty table turned them into a join over every pair of runs.
	with recursive logins as (
		select p_login_id as id
		union
		select earlier.id from logins join public.qorpera_claude_logins as earlier on earlier.replaced_by = logins.id
	), companies as (
		select logins.id as login_id, first.profile_id
		from logins
		cross join lateral (select worker.profile_id from public.qorpera_runtime_workers as worker
			where worker.claude_login_id = logins.id order by worker.profile_id limit 1) as first
		union all
		select companies.login_id, further.profile_id
		from companies
		cross join lateral (select worker.profile_id from public.qorpera_runtime_workers as worker
			where worker.claude_login_id = companies.login_id and worker.profile_id > companies.profile_id
			order by worker.profile_id limit 1) as further
	), connections as (
		select link.connection_id from public.qorpera_claude_login_links as link join logins on logins.id = link.login_id
		union
		select version.connection_id from public.qorpera_model_login_links as link
		join public.qorpera_provider_connection_versions as version on version.credential_capsule_id = link.credential_capsule_id
		where link.login_id = p_login_id
	), runs as (
		select paid.run_id, run.profile_id, run.model
		from connections
		cross join lateral (
			(select held.run_id from public.qorpera_execution_sponsor_reservations as held
				where held.provider_connection_id = connections.connection_id and held.settled_at is null and held.created_at < p_to
				order by held.settled_at)
			union all
			(select settled.run_id from public.qorpera_execution_sponsor_reservations as settled
				where settled.provider_connection_id = connections.connection_id and settled.settled_at > p_from and settled.created_at < p_to
				order by settled.settled_at)
			offset 0) as paid
		left join lateral (select wake.source_kind, wake.source_id from public.qorpera_wake_occurrences as wake
			where wake.run_id = paid.run_id offset 0) as woken on true
		left join lateral (select worker.harness, worker.claude_login_id from public.qorpera_runtime_workers as worker
			where worker.id between woken.source_id and woken.source_id and woken.source_kind = 'worker-dispatch'
			order by worker.id offset 0) as own on true
		cross join lateral (select made.profile_id, public.qorpera_claude_model_now(coalesce(made.claude_model, made.model_id)) as model
			from public.qorpera_execution_runs as made where made.id = paid.run_id and (own.harness = 'claude-code' and own.claude_login_id is not null) is not true offset 0) as run
		union all
		select turn.run_id, worker.profile_id, public.qorpera_claude_model_now(worker.claude_model)
		from (select distinct companies.profile_id from companies) as company
		cross join lateral (select wake.run_id, wake.source_id from public.qorpera_wake_occurrences as wake
			where wake.profile_id = company.profile_id and wake.source_kind = 'worker-dispatch' and wake.run_id is not null
				and coalesce(wake.finished_at, 'infinity'::timestamptz) > p_from
			order by coalesce(wake.finished_at, 'infinity'::timestamptz) offset 0) as turn
		cross join lateral (select owned.profile_id, owned.harness, owned.claude_login_id, owned.claude_model
			from public.qorpera_runtime_workers as owned
			where owned.id between turn.source_id and turn.source_id order by owned.id offset 0) as worker
		where worker.harness = 'claude-code' and worker.claude_login_id in (select logins.id from logins)
	)
	select runs.profile_id, runs.model, greatest(attempt.accepted_at, p_from), least(coalesce(attempt.finished_at, p_to), p_to)
	from runs
	cross join lateral (select tried.accepted_at, tried.finished_at from public.qorpera_runner_assignments as tried
		where tried.run_id = runs.run_id and tried.accepted_at < p_to and coalesce(tried.finished_at, p_to) > p_from offset 0) as attempt
$$;
comment on function public.qorpera_plan_work(uuid, timestamptz, timestamptz) is
	'20261001528000: the work a login paid for between two times, one row an attempt: what its connections paid, and the turns '
	'of workers on it. Reads the rows of that time only, whatever the statistics say.';
