create table public.qorpera_mail_file_sender (
	singleton boolean primary key default true check (singleton),
	seen_at timestamptz not null
);
alter table public.qorpera_mail_file_sender enable row level security;
revoke all on public.qorpera_mail_file_sender from public, anon, authenticated, service_role;

create function public.qorpera_record_mail_file_sender()
returns void language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Only the mail sender says that it reads files' using errcode = '42501'; end if;
	insert into public.qorpera_mail_file_sender (seen_at) values (clock_timestamp())
	on conflict (singleton) do update set seen_at = excluded.seen_at;
end $$;
revoke all on function public.qorpera_record_mail_file_sender() from public, anon, authenticated, service_role;
grant execute on function public.qorpera_record_mail_file_sender() to service_role;

create function public.qorpera_mail_files_available()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select settings.enabled and settings.sending and settings.domain is not null
			from public.qorpera_mail_settings as settings), false)
		and exists (select 1 from public.qorpera_mail_file_sender as sender
			where sender.seen_at > clock_timestamp() - interval '10 minutes')
$$;
revoke all on function public.qorpera_mail_files_available() from public, anon, authenticated, service_role;

create function public.qorpera_mail_file_offer(p_binding jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Whether a run''s email carries files is the runtime''s to ask' using errcode = '42501'; end if;
	perform public.qorpera_describe_native_tool_authority(p_binding);
	return jsonb_build_object('schema', 'qorpera.mail-file-offer/v1', 'offered', public.qorpera_mail_files_available());
end $$;
revoke all on function public.qorpera_mail_file_offer(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_mail_file_offer(jsonb) to service_role;

create function public.qorpera_resolve_mail_files(p_run public.qorpera_execution_runs, p_request jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	c_bytes constant bigint := 10485760;
	v_from text := lower(btrim(p_request ->> 'from'));
	v_actor jsonb;
	v_item record;
	v_entry public.qorpera_folder_entries%rowtype;
	v_files jsonb := '[]'::jsonb;
	v_keys text[] := '{}';
	v_total bigint := 0;
begin
	if jsonb_typeof(p_request -> 'attachments') is distinct from 'array'
		or jsonb_array_length(p_request -> 'attachments') not between 1 and 10
		or jsonb_typeof(p_request -> 'to') is distinct from 'array'
		or coalesce(jsonb_typeof(p_request -> 'cc'), 'array') <> 'array' then
		raise exception 'An email carries 1 to 10 files' using errcode = '22023'; end if;
	if (select count(distinct lower(btrim(party.value #>> '{}')))
			from jsonb_array_elements((p_request -> 'to') || coalesce(p_request -> 'cc', '[]')) as party(value)) <> 1 then
		raise exception 'An email with files goes to one recipient, without cc' using errcode = '22023'; end if;
	if exists (select 1 from public.qorpera_google_mailboxes as google
		join public.qorpera_company_mailboxes as mailbox on mailbox.id = google.mailbox_id
		where google.removed_at is null and mailbox.profile_id = p_run.profile_id
			and v_from in (google.address, mailbox.local_part, mailbox.local_part || '@' || (select settings.domain
				from public.qorpera_mail_settings as settings))) then
		raise exception 'A Google address cannot send files from the company folder yet; send this email from one of the company''s own addresses'
			using errcode = '0A000'; end if;
	v_actor := public.qorpera_folder_run_reader(p_run.profile_id, p_run.id);
	for v_item in select item.value #>> '{}' as path, item.n
		from jsonb_array_elements(p_request -> 'attachments') with ordinality as item(value, n) order by item.n loop
		v_entry := null;
		if public.qorpera_company_path_valid(v_item.path)
			and public.qorpera_folder_actor_allowed(p_run.environment_id, p_run.profile_id, v_actor, v_item.path, 'read') then
			select entry.* into v_entry from public.qorpera_folder_entries as entry
			where entry.environment_id = p_run.environment_id
				and entry.key_sha256 = extensions.digest(public.qorpera_folder_key(v_item.path), 'sha256');
		end if;
		if v_entry.kind is distinct from 'file' then
			raise exception 'File % is not a file you can read in the company folder', v_item.n using errcode = '22023'; end if;
		if (public.qorpera_folder_path_resource(p_run.environment_id, v_entry.path)).scope is distinct from 'company_shared'
			or v_entry.key_text like 'qorperaos/%' then
			raise exception 'File % is not one that the whole company sees, so it does not leave with an email', v_item.n
				using errcode = '42501'; end if;
		if v_entry.key_text = any (v_keys) then
			raise exception 'File % is in the email twice', v_item.n using errcode = '22023'; end if;
		if char_length(v_entry.name) > 255 or v_entry.name ~ '[[:cntrl:]]' or v_entry.bytes < 1 then
			raise exception 'File % is empty or its name is over 255 characters', v_item.n using errcode = '22023'; end if;
		v_keys := v_keys || v_entry.key_text;
		v_total := v_total + v_entry.bytes;
		v_files := v_files || jsonb_build_array(jsonb_build_object('path', v_entry.path, 'filename', v_entry.name,
			'version', v_entry.version, 'manifestSha256', v_entry.manifest_sha256, 'fileSha256', v_entry.file_sha256,
			'bytes', v_entry.bytes));
	end loop;
	if v_total > c_bytes then
		raise exception 'The files come to % bytes; an email carries at most 10 MB of them (% bytes)', v_total, c_bytes
			using errcode = '54000'; end if;
	return v_files;
end $$;
revoke all on function public.qorpera_resolve_mail_files(public.qorpera_execution_runs, jsonb) from public, anon, authenticated, service_role;

create function public.qorpera_mail_call_is(p_arguments text, p_request jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare v_call jsonb := public.qorpera_action_review_call(p_arguments);
begin
	return v_call is not null and lower(btrim(v_call ->> 'from')) = lower(btrim(p_request ->> 'from'))
		and public.qorpera_mail_call_recipients(p_arguments) @> public.qorpera_mail_call_recipients(p_request::text)
		and public.qorpera_mail_call_recipients(p_request::text) @> public.qorpera_mail_call_recipients(p_arguments)
		and btrim(v_call ->> 'subject') = btrim(p_request ->> 'subject') and v_call ->> 'text' = p_request ->> 'text'
		and lower(v_call ->> 'inReplyTo') is not distinct from lower(p_request ->> 'inReplyTo')
		and v_call -> 'attachments' = p_request -> 'attachments';
end $$;
revoke all on function public.qorpera_mail_call_is(text, jsonb) from public, anon, authenticated, service_role;

create function public.qorpera_prepare_mail_files(p_binding jsonb, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_run public.qorpera_execution_runs%rowtype; v_files jsonb; v_stale uuid;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if v_run.staff_agent_id is null then
		raise exception 'Only a company agent sends mail' using errcode = '42501'; end if;
	if not public.qorpera_mail_files_available() then
		raise exception 'An email cannot carry files here right now' using errcode = '0A000'; end if;
	v_files := public.qorpera_resolve_mail_files(v_run, p_request);
	select review.id into v_stale from public.qorpera_action_reviews as review
	where review.profile_id = v_run.profile_id and review.staff_agent_id = v_run.staff_agent_id
		and review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer = 'allow_once'
		and review.consumed_at is null and review.action -> 'files' is distinct from v_files
		and public.qorpera_mail_call_is(review.action ->> 'arguments', p_request)
	order by review.created_at desc limit 1 for update;
	if v_stale is not null then
		update public.qorpera_action_reviews set consumed_at = clock_timestamp(), consumed_run_id = v_run.id where id = v_stale;
		return jsonb_build_object('schema', 'qorpera.mail-files/v1', 'changed', true);
	end if;
	return jsonb_build_object('schema', 'qorpera.mail-files/v1', 'files', v_files);
end $$;
revoke all on function public.qorpera_prepare_mail_files(jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_prepare_mail_files(jsonb, jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_mail_file_offer', 'binding'), ('qorpera_prepare_mail_files', 'binding');

create function public.qorpera_mail_files_shown(p_files jsonb)
returns jsonb language sql immutable set search_path = '' as $$
	select jsonb_agg(jsonb_build_object('filename', file.value ->> 'filename', 'path', file.value ->> 'path',
		'size', file.value -> 'bytes', 'version', file.value ->> 'version') order by file.n)
	from jsonb_array_elements(case when jsonb_typeof(p_files) = 'array' then p_files end) with ordinality as file(value, n)
$$;
revoke all on function public.qorpera_mail_files_shown(jsonb) from public, anon, authenticated, service_role;

create function public.qorpera_mail_files_named(p_files jsonb)
returns text language sql immutable set search_path = '' as $$
	select string_agg(regexp_replace(file.value ->> 'filename',
			'[\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u2069\uFEFF]', '?', 'g') || ' ('
		|| case when size.bytes >= 1048576 then round(size.bytes / 1048576, 1) || ' MB'
			when size.bytes >= 1024 then round(size.bytes / 1024, 1) || ' KB' else size.bytes || ' B' end || ')', ', ' order by file.n)
	from jsonb_array_elements(p_files) with ordinality as file(value, n)
	cross join lateral (select (file.value ->> 'bytes')::numeric as bytes) as size
$$;
revoke all on function public.qorpera_mail_files_named(jsonb) from public, anon, authenticated, service_role;

create function public.qorpera_mail_delivers_object(p_profile_id uuid, p_sha256 text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Which files an email takes along is the object gateway''s to ask' using errcode = '42501'; end if;
	return exists (select 1 from public.qorpera_company_mail_outbox as mail
		cross join lateral jsonb_array_elements(mail.attachments) as file(value)
		where mail.profile_id = p_profile_id and mail.created_at > clock_timestamp() - interval '2 days'
			and mail.status = 'delivering' and mail.lease_expires_at > clock_timestamp()
			and (file.value ->> 'manifestSha256' = p_sha256 or exists (select 1 from public.qorpera_folder_file_chunks as piece
				where piece.profile_id = p_profile_id and piece.chunk_sha256 = p_sha256
					and piece.manifest_sha256 = file.value ->> 'manifestSha256')));
end $$;
revoke all on function public.qorpera_mail_delivers_object(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_mail_delivers_object(uuid, text) to service_role;

alter table public.qorpera_company_mail_outbox add column review_id uuid;
create unique index qorpera_company_mail_outbox_review on public.qorpera_company_mail_outbox (review_id) where review_id is not null;
update public.qorpera_company_mail_outbox set status = 'failed', settled_at = clock_timestamp(), lease_id = null, lease_expires_at = null,
	last_error = case when attempt_count > 0 then 'This email could not be sent with its files; an earlier attempt may have gone out'
		else 'This email could not be sent with its files, so nothing was sent' end
where attachments <> '[]' and status in ('pending', 'retrying', 'delivering');
update public.qorpera_company_mail_outbox set attachments = '[]', attachment_bytes = 0 where attachments <> '[]';
alter table public.qorpera_company_mail_outbox add constraint qorpera_company_mail_outbox_files_on_a_yes check (
	attachments = '[]'::jsonb or (review_id is not null and staff_agent_id is not null and route = 'platform'
		and cardinality(recipients_to) = 1 and cardinality(recipients_cc) = 0));

do $patch$
declare v_edit record; v_definition text;
begin
	for v_edit in select * from (values
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$	v_thread text;
begin
$old$,
			$new$	v_thread text;
	v_review public.qorpera_action_reviews%rowtype;
begin
$new$),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$array['from','to','cc','subject','text','inReplyTo','attachments'] <> '{}'::jsonb$old$,
			$new$array['from','to','cc','subject','text','inReplyTo','attachments','review'] <> '{}'::jsonb$new$),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$		if public.qorpera_company_is_folder_v2(v_run.profile_id) then
			raise exception 'Attaching files from this company''s folder is not built yet' using errcode = '0A000'; end if;$old$,
			$new$		if not public.qorpera_mail_files_available() then
			raise exception 'An email cannot carry files here right now' using errcode = '0A000'; end if;$new$),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$		v_actor := public.qorpera_company_path_actor(v_run.environment_id, p_binding);
		for v_path in select item.value #>> '{}' from jsonb_array_elements(p_request -> 'attachments') as item(value) loop
			perform public.qorpera_company_path_remember_read(v_actor, v_path);
			select * into v_entry from public.qorpera_company_path_entries
			where environment_id = v_run.environment_id
				and path_key_sha256 = extensions.digest(public.qorpera_company_path_key(v_path), 'sha256');
			if v_entry.entry ->> 'kind' is distinct from 'file' then
				raise exception 'Attachment % is not a file in the company folder', v_path using errcode = '22023'; end if;
			if char_length(regexp_replace(v_entry.path, '^.*/', '')) > 255 then
				raise exception 'Attachment % has a file name over 255 characters; copy it to a shorter name first', v_path
					using errcode = '22023'; end if;
			v_attachments := v_attachments || jsonb_build_array(jsonb_build_object('path', v_entry.path,
				'filename', regexp_replace(v_entry.path, '^.*/', ''), 'version', v_entry.version,
				'manifestSha256', v_entry.entry #>> '{file,manifestSha256}',
				'fileSha256', v_entry.entry #>> '{file,fileSha256}', 'bytes', (v_entry.entry #>> '{file,bytes}')::bigint));
			v_attachment_bytes := v_attachment_bytes + (v_entry.entry #>> '{file,bytes}')::bigint;
		end loop;
		if v_attachment_bytes > 29360128 then
			raise exception 'The attachments come to % bytes; an email carries at most 28 MiB (29360128 bytes)',
				v_attachment_bytes using errcode = '54000'; end if;$old$,
			$new$		v_attachments := public.qorpera_resolve_mail_files(v_run, p_request);
		select sum((file.value ->> 'bytes')::bigint) into v_attachment_bytes from jsonb_array_elements(v_attachments) as file(value);
		select review.* into v_review from public.qorpera_action_reviews as review
		where review.id::text = lower(p_request #>> '{review,id}') and review.profile_id = v_run.profile_id
			and review.staff_agent_id = v_run.staff_agent_id and review.tool_name = 'send_mail' and review.decision = 'ask'
			and review.answer = 'allow_once' and review.consumed_run_id = v_run.id
			and review.argument_sha256 = p_request #>> '{review,argumentSha256}'
		for update;
		if not found or not public.qorpera_mail_call_is(v_review.action ->> 'arguments', p_request)
			or exists (select 1 from public.qorpera_company_mail_outbox as sent where sent.review_id = v_review.id) then
			raise exception 'An email with files goes out only on a member''s yes to that very email' using errcode = '42501'; end if;
		if v_review.action -> 'files' is distinct from v_attachments then
			raise exception 'A file of this email changed after the member said yes. Call send_mail again, so that they see the file as it is now'
				using errcode = '55000'; end if;$new$),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$	v_actor jsonb;
	v_path text;
	v_entry public.qorpera_company_path_entries%rowtype;
$old$, ''),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$		thread_references, attachments, attachment_bytes)
$old$,
			$new$		thread_references, attachments, attachment_bytes, review_id)
$new$),
		('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
			$old$v_references, v_attachments, v_attachment_bytes)$old$,
			$new$v_references, v_attachments, v_attachment_bytes, v_review.id)$new$),
		('public.qorpera_record_action_review(jsonb,jsonb)'::regprocedure,
			$old$	if p_review ->> 'tool' = 'gmail_block_sender' and v_decision <> 'deny' then
$old$,
			$new$	p_review := p_review #- '{action,files}';
	if p_review ->> 'tool' = 'send_mail' and v_decision <> 'deny'
		and public.qorpera_action_review_call(p_review #>> '{action,arguments}') ? 'attachments' then
		v_decision := 'ask';
		p_review := jsonb_set(jsonb_set(p_review, '{proposedRule}', 'null'::jsonb), '{action,files}',
			public.qorpera_resolve_mail_files(v_run, public.qorpera_action_review_call(p_review #>> '{action,arguments}')));
		p_review := jsonb_set(p_review, '{action,details}', case when jsonb_typeof(p_review #> '{action,details}') = 'object'
			then p_review #> '{action,details}' else '{}'::jsonb end
			|| jsonb_build_object('files', public.qorpera_mail_files_named(p_review #> '{action,files}')));
	end if;
	if p_review ->> 'tool' = 'gmail_block_sender' and v_decision <> 'deny' then
$new$),
		('public.qorpera_action_review_card(public.qorpera_action_reviews)'::regprocedure,
			$old$then p_review.action -> 'details' end,
$old$,
			$new$then p_review.action -> 'details' end,
		'files', public.qorpera_mail_files_shown(p_review.action -> 'files'),
$new$),
		('public.qorpera_member_mail_open_sends(uuid,uuid)'::regprocedure,
			$old$	select review.id, review.staff_agent_id, review.created_at, card.arguments,
$old$,
			$new$	select review.id, review.staff_agent_id, review.created_at, card.arguments
			|| case when review.action ? 'files' then jsonb_build_object('attachments',
				public.qorpera_mail_files_shown(review.action -> 'files')) else '{}'::jsonb end,
$new$),
		('public.qorpera_member_mail_waiting(uuid)'::regprocedure,
			$old$			'cc', open_send.arguments -> 'cc',
$old$,
			$new$			'cc', open_send.arguments -> 'cc',
			'files', case when jsonb_typeof(open_send.arguments -> 'attachments') = 'array'
				then nullif(jsonb_array_length(open_send.arguments -> 'attachments'), 0) end,
$new$),
		('public.qorpera_folder_erasure_step(integer,integer,integer)'::regprocedure,
			$old$from unnest(array['title','target','details','arguments']) k$old$,
			$new$from unnest(array['title','target','details','arguments','files']) k$new$),
		('public.qorpera_claim_company_mail(integer,uuid)'::regprocedure,
			$old$	with candidates as (
		select mail.id, mail.next_attempt_at,$old$,
			$new$	with doomed as materialized (
		select candidate.id from public.qorpera_company_mail_outbox as candidate
		where (candidate.status in ('pending', 'retrying')
				or (candidate.status = 'delivering' and candidate.lease_expires_at <= v_now))
			and candidate.attachments <> '[]'::jsonb
			and exists (select 1 from jsonb_array_elements(candidate.attachments) as file(value)
				where not exists (select 1 from public.qorpera_folder_path_versions as version
					where version.version = (file.value ->> 'version')::uuid and version.environment_id = candidate.environment_id
						and version.manifest_sha256 = file.value ->> 'manifestSha256'))
		order by candidate.id
		limit 200
		for update of candidate skip locked
	)
	update public.qorpera_company_mail_outbox as mail
	set status = 'failed', settled_at = v_now, lease_id = null, lease_expires_at = null,
		last_error = case when mail.attempt_count > 0 then 'A file of this email was erased; an earlier attempt may have gone out'
			else 'A file of this email was erased before it left, so the email was not sent' end
	from doomed
	where mail.id = doomed.id;
	with candidates as (
		select mail.id, mail.next_attempt_at,$new$)) as edit(function, old, new) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001512000 anchor differs in %', v_edit.function; end if;
		execute replace(v_definition, v_edit.old, v_edit.new);
	end loop;
end $patch$;

do $answer$
declare
	v_old constant regprocedure := 'public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)'::regprocedure;
	v_definition text := pg_get_functiondef(v_old);
	v_edit record;
begin
	for v_edit in select * from (values
		($old$p_sponsor_version bigint DEFAULT NULL::bigint)$old$,
			$new$p_sponsor_version bigint DEFAULT NULL::bigint, p_files_shown uuid[] DEFAULT NULL::uuid[])$new$),
		($old$	if p_answer = 'always_allow' then
$old$,
			$new$	if p_answer <> 'deny' and v_review.action ? 'files' and p_files_shown is distinct from array(
		select (file.value ->> 'version')::uuid
		from jsonb_array_elements(v_review.action -> 'files') with ordinality as file(value, n) order by file.n) then
		raise exception 'This email has files that this page did not show you, so nothing was sent. Reload the page, look at the files and answer again'
			using errcode = '55000'; end if;
	if p_answer = 'always_allow' then
$new$)) as edit(old, new) loop
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001512000 anchor differs in %', v_old; end if;
		v_definition := replace(v_definition, v_edit.old, v_edit.new);
	end loop;
	execute format('drop function %s', v_old);
	execute v_definition;
end $answer$;
revoke all on function public.qorpera_answer_action_review(uuid, uuid, text, text, uuid, bigint, uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_answer_action_review(uuid, uuid, text, text, uuid, bigint, uuid[]) to authenticated;
