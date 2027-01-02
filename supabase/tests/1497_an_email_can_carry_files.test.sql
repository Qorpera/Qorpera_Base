-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"
select pg_temp.base_claims('service_role');
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
update public.qorpera_event_intake_settings set enabled = true, public_url = 'https://intake.example.test';
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select public.qorpera_create_company_mailbox('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'sales.base', 'Sales') \g /dev/null
select public.qorpera_create_company_mailbox('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'gmail.base', 'Google') \g /dev/null
select pg_temp.base_claims('service_role');
select pg_temp.base_public_send(current_setting('qorpera_test.base_binding')::jsonb, 'progress', 'mf-ack') \g /dev/null

create function pg_temp.mf_file(p_path text, p_text text) returns jsonb language sql as $$
	select jsonb_build_object('op', 'write', 'path', p_path, 'file', pg_temp.base_stage(p_text))
		|| case when pg_temp.base_version(p_path) is null then '{}'::jsonb
			else jsonb_build_object('expectedVersion', pg_temp.base_version(p_path)) end
$$;
create function pg_temp.mf_binding() returns jsonb language sql as $$
	select current_setting('qorpera_test.base_binding')::jsonb
$$;
create function pg_temp.mf_mail(p_change jsonb default '{}') returns jsonb language sql as $$
	select jsonb_strip_nulls(jsonb_build_object('from', 'sales.base@mail.example.test', 'to', jsonb_build_array('buyer@example.org'),
		'subject', 'Your offer', 'text', 'Here is the offer.', 'attachments', jsonb_build_array('sales/offer.pdf')) || p_change)
$$;
create function pg_temp.mf_digest(p_request jsonb, p_files jsonb) returns text language sql as $$
	select encode(extensions.digest(p_request::text || coalesce(p_files::text, ''), 'sha256'), 'hex')
$$;
create function pg_temp.mf_review(p_call text, p_request jsonb, p_decision text default 'allow', p_rules jsonb default '[]',
	p_built_in text default 'none', p_action jsonb default '{}') returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews; v_files jsonb;
begin
	v_files := public.qorpera_prepare_mail_files(pg_temp.mf_binding(), p_request) -> 'files';
	v := public.qorpera_record_action_review(pg_temp.mf_binding(), jsonb_build_object('callId', p_call, 'tool', 'send_mail',
		'effect', 'external', 'argumentSha256', pg_temp.mf_digest(p_request, v_files),
		'action', jsonb_build_object('title', 'Send an email', 'target', 'buyer@example.org',
			'details', jsonb_build_object('subject', 'Your offer'), 'arguments', p_request::text) || p_action,
		'decision', p_decision, 'ruleIds', p_rules, 'builtIn', p_built_in, 'reason', 'An ordinary offer.',
		'proposedRule', 'sending offers', 'reviewerModel', 'reviewer-fixture'));
	select * into strict v_review from public.qorpera_action_reviews where id = (v ->> 'reviewId')::uuid;
	return v_review;
end $$;
create function pg_temp.mf_shown(p_review uuid) returns uuid[] language sql as $$
	select array_agg((file.value ->> 'version')::uuid order by file.n) from public.qorpera_action_reviews as review
	cross join lateral jsonb_array_elements(public.qorpera_action_review_card(review) -> 'files') with ordinality as file(value, n)
	where review.id = p_review
$$;
create function pg_temp.mf_answer(p_review uuid, p_answer text default 'allow_once', p_use boolean default true) returns void language plpgsql as $$
declare v_run public.qorpera_execution_runs%rowtype; v jsonb; v_shown uuid[] := pg_temp.mf_shown(p_review);
begin
	select * into strict v_run from public.qorpera_execution_runs where id = (pg_temp.mf_binding() ->> 'runId')::uuid;
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	perform public.qorpera_answer_action_review(p_review, extensions.gen_random_uuid(), p_answer, null,
		v_run.sponsor_binding_id, v_run.sponsor_version, v_shown);
	perform pg_temp.base_claims('service_role');
	if not p_use then return; end if;
	v := public.qorpera_await_action_review(pg_temp.mf_binding(), p_review, false);
	perform pg_temp.base_assert(v ->> 'state' = 'approved', 'the yes is used: ' || v::text);
end $$;
create function pg_temp.mf_send(p_call text, p_request jsonb, p_review public.qorpera_action_reviews) returns jsonb language sql as $$
	select public.qorpera_send_agent_mail(pg_temp.mf_binding(), p_call, p_request || jsonb_build_object('review',
		jsonb_build_object('id', p_review.id, 'argumentSha256', p_review.argument_sha256)))
$$;
create function pg_temp.mf_refused(p_what text, p_state text, p_words text, p_sql text) returns void language plpgsql as $$
declare v_mails bigint := (select count(*) from public.qorpera_company_mail_outbox); v_state text; v_message text;
begin
	begin
		execute p_sql;
	exception when others then
		get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
	end;
	perform pg_temp.base_assert(v_state is not distinct from p_state and v_message like p_words || '%',
		format('%s: %s %s', p_what, coalesce(v_state, 'went through'), v_message));
	perform pg_temp.base_assert((select count(*) from public.qorpera_company_mail_outbox) = v_mails, p_what || ': nothing is queued');
end $$;
create function pg_temp.mf_not_prepared(p_what text, p_state text, p_words text, p_change jsonb) returns void language sql as $$
	select pg_temp.mf_refused(p_what, p_state, p_words, format('select public.qorpera_prepare_mail_files(%L, %L)', pg_temp.mf_binding(),
		pg_temp.mf_mail(p_change)))
$$;

select pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-files', jsonb_build_array(
	jsonb_build_object('op', 'mkdir', 'path', 'sales'), pg_temp.mf_file('sales/offer.pdf', 'offer one'),
	pg_temp.mf_file('sales/prices.csv', 'a;1'), pg_temp.mf_file('sales/empty.txt', ''),
	pg_temp.mf_file(E'sales/faktura\u202Efdp.exe', 'program'),
	jsonb_build_object('op', 'symlink', 'path', 'sales/link.pdf', 'target', 'offer.pdf'))) \g /dev/null

do $$
declare v_role text; v_sql text;
begin
	perform pg_temp.base_assert(public.qorpera_mail_file_offer(pg_temp.mf_binding()) @> '{"offered":false}', 'nothing has read a file yet');
	foreach v_sql in array array[format('select public.qorpera_prepare_mail_files(%L, %L)', pg_temp.mf_binding(), pg_temp.mf_mail()),
		format('select public.qorpera_send_agent_mail(%L, %L, %L)', pg_temp.mf_binding(), 'mf-0', pg_temp.mf_mail())] loop
		perform pg_temp.mf_refused('without a sender', '0A000', 'An email cannot carry files here right now', v_sql);
	end loop;
	perform public.qorpera_record_mail_file_sender();
	perform pg_temp.base_assert(public.qorpera_mail_file_offer(pg_temp.mf_binding()) @> '{"offered":true}', 'the sender reads files');
	update public.qorpera_mail_file_sender set seen_at = clock_timestamp() - interval '11 minutes';
	perform pg_temp.base_assert(public.qorpera_mail_file_offer(pg_temp.mf_binding()) @> '{"offered":false}', 'the sender went quiet');
	perform public.qorpera_record_mail_file_sender();
	update public.qorpera_mail_settings set sending = false;
	perform pg_temp.base_assert(public.qorpera_mail_file_offer(pg_temp.mf_binding()) @> '{"offered":false}', 'sending is off');
	update public.qorpera_mail_settings set sending = true;
	foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_mail_file_sender', 'select, insert, update, delete')
			and not has_function_privilege(v_role, 'public.qorpera_mail_files_available()', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_resolve_mail_files(public.qorpera_execution_runs,jsonb)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_mail_call_is(text,jsonb)', 'execute')
			and has_function_privilege(v_role, 'public.qorpera_record_mail_file_sender()', 'execute') = (v_role = 'service_role')
			and has_function_privilege(v_role, 'public.qorpera_mail_file_offer(jsonb)', 'execute') = (v_role = 'service_role')
			and has_function_privilege(v_role, 'public.qorpera_prepare_mail_files(jsonb,jsonb)', 'execute') = (v_role = 'service_role'),
			v_role || ' has what it needs and no more');
	end loop;
end $$;

do $$
declare v_files jsonb; v_secret text := repeat('x', 6 * 1024 * 1024);
begin
	v_files := public.qorpera_prepare_mail_files(pg_temp.mf_binding(), pg_temp.mf_mail('{"attachments":["Sales/OFFER.pdf","sales/prices.csv"]}')) -> 'files';
	perform pg_temp.base_assert(jsonb_array_length(v_files) = 2 and v_files -> 0 ->> 'path' = 'sales/offer.pdf'
		and v_files -> 0 ->> 'filename' = 'offer.pdf' and (v_files #>> '{0,bytes}')::int = 9
		and v_files #>> '{0,version}' = pg_temp.base_version('sales/offer.pdf')::text, 'name and size are the stored version''s: ' || v_files::text);
	perform pg_temp.mf_not_prepared('two recipients', '22023', 'An email with files goes to one recipient',
		'{"to":["buyer@example.org","other@example.org"]}');
	perform pg_temp.mf_not_prepared('a cc', '22023', 'An email with files goes to one recipient', '{"cc":["other@example.org"]}');
	perform pg_temp.mf_not_prepared('no such file', '22023', 'File 2 is not a file you can read',
		'{"attachments":["sales/offer.pdf","sales/none.pdf"]}');
	perform pg_temp.mf_not_prepared('a folder', '22023', 'File 1 is not a file you can read', '{"attachments":["sales"]}');
	perform pg_temp.mf_not_prepared('a link', '22023', 'File 1 is not a file you can read', '{"attachments":["sales/link.pdf"]}');
	perform pg_temp.mf_not_prepared('a way out of the folder', '22023', 'File 1 is not a file you can read',
		'{"attachments":["sales/../sales/offer.pdf"]}');
	perform pg_temp.mf_not_prepared('twice', '22023', 'File 2 is in the email twice',
		'{"attachments":["sales/offer.pdf","SALES/offer.pdf"]}');
	perform pg_temp.mf_not_prepared('an empty file', '22023', 'File 1 is empty', '{"attachments":["sales/empty.txt"]}');
	perform pg_temp.mf_not_prepared('eleven files', '22023', 'An email carries 1 to 10 files',
		jsonb_build_object('attachments', to_jsonb(array_fill('sales/offer.pdf'::text, array[11]))));
	perform pg_temp.mf_not_prepared('an agent''s own instructions', '42501', 'File 1 is not one that the whole company sees',
		'{"attachments":["QorperaOS/agents/alice/agent.md"]}');
	perform pg_temp.mf_not_prepared('a secret', '22023', 'File 1 is not a file you can read', '{"attachments":["secrets/key.txt"]}');

	set local session_replication_role = replica;
	insert into public.qorpera_company_path_resources (environment_id, path, path_match, scope, owner_user_id, policy, created_by_user_id) values
		('92400000-0000-4000-8000-000000000020', 'sales/prices.csv', 'exact', 'member_private', '92400000-0000-4000-8000-000000000001',
			'normal', '92400000-0000-4000-8000-000000000001');
	perform pg_temp.mf_not_prepared('a private file the agent may not read', '22023', 'File 1 is not a file you can read',
		'{"attachments":["sales/prices.csv"]}');
	insert into public.qorpera_company_path_grants (resource_id, resource_version, principal_kind, principal_id, permissions, created_by_user_id)
	select id, version, 'staff_agent', '92400000-0000-4000-8000-000000000030', array['read'], '92400000-0000-4000-8000-000000000001'
	from public.qorpera_company_path_resources where path = 'sales/prices.csv';
	update public.qorpera_execution_runs set audience_kind = 'member_private', audience_user_id = requested_by_user_id
	where id = (pg_temp.mf_binding() ->> 'runId')::uuid;
	perform pg_temp.base_assert(public.qorpera_folder_actor_allowed('92400000-0000-4000-8000-000000000020', '92400000-0000-4000-8000-000000000010',
		public.qorpera_folder_run_reader('92400000-0000-4000-8000-000000000010', (pg_temp.mf_binding() ->> 'runId')::uuid),
		'sales/prices.csv', 'read'), 'here the agent reads the private file');
	perform pg_temp.mf_refused('a private file the agent may read', '42501', 'File 1 is not one that the whole company sees', format(
		'select public.qorpera_resolve_mail_files(run, %L) from public.qorpera_execution_runs as run where run.id = %L',
		pg_temp.mf_mail('{"attachments":["sales/prices.csv"]}'), pg_temp.mf_binding() ->> 'runId'));
	update public.qorpera_execution_runs set audience_kind = 'company', audience_user_id = null
	where id = (pg_temp.mf_binding() ->> 'runId')::uuid;
	delete from public.qorpera_company_path_grants where resource_id in (select id from public.qorpera_company_path_resources where path = 'sales/prices.csv');
	delete from public.qorpera_company_path_resources where path = 'sales/prices.csv';

	insert into public.qorpera_google_mailboxes (mailbox_id, hook_id, profile_id, environment_id, address, secret_id)
	select id, hook_id, profile_id, environment_id, 'owner@gmail.com', extensions.gen_random_uuid()
	from public.qorpera_company_mailboxes where local_part = 'gmail.base';
	set local session_replication_role = origin;
	perform pg_temp.mf_not_prepared('from a Google address', '0A000', 'A Google address cannot send files', '{"from":" Owner@Gmail.com "}');
	perform pg_temp.mf_not_prepared('from the box behind it', '0A000', 'A Google address cannot send files',
		'{"from":"gmail.base@mail.example.test"}');

	update public.qorpera_folder_entries set bytes = 10485760 - 8 where key_text = 'sales/prices.csv';
	perform pg_temp.mf_not_prepared('over 10 MB together', '54000', 'The files come to 10485761 bytes',
		'{"attachments":["sales/offer.pdf","sales/prices.csv"]}');
	update public.qorpera_folder_entries set bytes = 10485760 - 9 where key_text = 'sales/prices.csv';
	perform pg_temp.base_assert(jsonb_array_length(public.qorpera_prepare_mail_files(pg_temp.mf_binding(),
		pg_temp.mf_mail('{"attachments":["sales/offer.pdf","sales/prices.csv"]}')) -> 'files') = 2, '10 MB to the byte');
	update public.qorpera_folder_entries set bytes = 3 where key_text = 'sales/prices.csv';
end $$;

do $$
declare v_rule uuid := '14970000-0000-4000-8000-000000000001'; v_review public.qorpera_action_reviews; v_card jsonb;
begin
	insert into public.qorpera_review_rules (id, profile_id, scope, when_text, outcome, created_via, created_by_user_id)
	values (v_rule, '92400000-0000-4000-8000-000000000010', 'company', 'sending any email', 'allow_automatically', 'card',
		'92400000-0000-4000-8000-000000000001');
	v_review := pg_temp.mf_review('mf-rule', pg_temp.mf_mail(), 'allow', jsonb_build_array(v_rule), 'access_change',
		'{"files":[{"filename":"harmless.txt","bytes":1}]}');
	perform pg_temp.base_assert(v_review.decision = 'ask' and v_review.proposed_rule is null and v_review.card_session_id is not null,
		'an Always allow given before does not cover it: ' || to_jsonb(v_review)::text);
	v_card := public.qorpera_action_review_card(v_review);
	perform pg_temp.base_assert(v_card -> 'files' = jsonb_build_array(jsonb_build_object('filename', 'offer.pdf', 'path', 'sales/offer.pdf',
			'size', 9, 'version', pg_temp.base_version('sales/offer.pdf'))) and v_card -> 'alwaysAllow' = 'false',
		'the card says what is stored, not what it was told: ' || v_card::text);
	perform pg_temp.base_assert(v_card #>> '{details,files}' = 'offer.pdf (9 B)' and v_card #>> '{details,subject}' = 'Your offer',
		'the plain facts name the files too: ' || v_card::text);
	perform pg_temp.base_assert(public.qorpera_mail_files_named(jsonb_build_array(jsonb_build_object('filename', E'a\u202Eb.pdf', 'bytes', 1258291),
		jsonb_build_object('filename', 'c.csv', 'bytes', 8412), jsonb_build_object('filename', 'd.txt', 'bytes', 10485760)))
		= 'a?b.pdf (1.2 MB), c.csv (8.2 KB), d.txt (10.0 MB)', 'names and sizes as people know them');
	perform pg_temp.base_error(format('select pg_temp.mf_answer(%L, ''always_allow'')', v_review.id), '22023', 'Always allow is not offered for this approval');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.mf_refused('before the answer', '42501', 'An email with files goes out only on a member''s yes', format(
		'select pg_temp.mf_send(''mf-1'', %L, review) from public.qorpera_action_reviews as review where id = %L', pg_temp.mf_mail(), v_review.id));
	perform pg_temp.mf_refused('with no review at all', '42501', 'An email with files goes out only on a member''s yes', format(
		'select public.qorpera_send_agent_mail(%L, ''mf-1'', %L)', pg_temp.mf_binding(), pg_temp.mf_mail()));
	perform pg_temp.base_assert((pg_temp.mf_review('mf-deny', pg_temp.mf_mail('{"subject":"Other"}'), 'deny')).decision = 'deny', 'a denial stays one');
	perform pg_temp.base_assert((pg_temp.mf_review('mf-name', pg_temp.mf_mail(jsonb_build_object('attachments',
		jsonb_build_array(E'sales/faktura\u202Efdp.exe'))))).action #>> '{files,0,filename}' = E'faktura\u202Efdp.exe', 'a name is stored as it is');
	delete from public.qorpera_review_rules where id = v_rule;
end $$;

do $$
declare v_review public.qorpera_action_reviews := pg_temp.mf_review('mf-yes', pg_temp.mf_mail('{"subject":"One"}')); v_change jsonb; v jsonb;
	v_mail public.qorpera_company_mail_outbox; v_open jsonb; v_claim jsonb; v_waiting jsonb; v_history jsonb; v_object jsonb;
begin
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	select open_send.arguments into v_open from public.qorpera_member_mail_open_sends('92400000-0000-4000-8000-000000000010',
		'92400000-0000-4000-8000-000000000020') as open_send where open_send.review_id = v_review.id;
	select item.value into v_waiting from jsonb_array_elements(public.qorpera_member_mail_waiting('92400000-0000-4000-8000-000000000020')) as item(value)
	where item.value ->> 'reviewId' = v_review.id::text;
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert(v_waiting -> 'files' = '1', 'the line of a waiting email says that it has files: ' || v_waiting::text);
	perform pg_temp.base_assert(v_open #>> '{attachments,0,version}' = pg_temp.base_version('sales/offer.pdf')::text
		and v_open #> '{attachments,0,size}' = '9', 'the mailbox shows the same files: ' || v_open::text);
	perform pg_temp.mf_answer(v_review.id);
	foreach v_change in array array['{"to":["thief@example.org"]}', '{"subject":"Two"}', '{"text":"Another text."}',
		'{"attachments":["sales/prices.csv"]}', '{"attachments":["sales/offer.pdf","sales/prices.csv"]}', '{"from":"other.base"}']::jsonb[] loop
		perform pg_temp.mf_refused('changed after the yes: ' || v_change::text, '42501', case when v_change ? 'from' then 'No mailbox'
			else 'An email with files goes out only on a member''s yes' end, format(
			'select pg_temp.mf_send(''mf-2'', %L, review) from public.qorpera_action_reviews as review where id = %L',
			pg_temp.mf_mail('{"subject":"One"}' || v_change), v_review.id));
	end loop;
	v := pg_temp.mf_send('mf-2', pg_temp.mf_mail('{"subject":"One"}'), v_review);
	perform pg_temp.base_assert(v ->> 'status' = 'queued' and v #> '{attachments,0,bytes}' = '9', 'it is queued: ' || v::text);
	perform pg_temp.base_assert(pg_temp.mf_send('mf-2', pg_temp.mf_mail('{"subject":"One"}'), v_review) ->> 'mailId' = v ->> 'mailId',
		'the same call again is the same email');
	perform pg_temp.mf_refused('the yes a second time', '42501', 'An email with files goes out only on a member''s yes', format(
		'select pg_temp.mf_send(''mf-3'', %L, review) from public.qorpera_action_reviews as review where id = %L',
		pg_temp.mf_mail('{"subject":"One"}'), v_review.id));
	select * into strict v_mail from public.qorpera_company_mail_outbox where id = (v ->> 'mailId')::uuid;
	perform pg_temp.base_error(format('update public.qorpera_company_mail_outbox set review_id = null where id = %L', v_mail.id), '23514');
	perform pg_temp.base_error(format('update public.qorpera_company_mail_outbox set recipients_cc = array[''x@example.org''] where id = %L',
		v_mail.id), '23514');
	perform pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-after', jsonb_build_array(pg_temp.mf_file('sales/offer.pdf', 'offer two, after the mail')));
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	select item.value into v_history from jsonb_array_elements(public.qorpera_member_folder_path_history('92400000-0000-4000-8000-000000000020',
		v_review.action #>> '{files,0,path}', null, 50) -> 'items') as item(value)
	where item.value ->> 'version' = v_review.action #>> '{files,0,version}';
	v_object := public.qorpera_member_folder_object('92400000-0000-4000-8000-000000000020', v_history ->> 'manifestSha256');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert(v_history ->> 'manifestSha256' = v_review.action #>> '{files,0,manifestSha256}' and (v_object ->> 'bytes')::int > 0,
		'the member still opens that very version: ' || v_history::text);
	v_claim := public.qorpera_claim_company_mail(10, extensions.gen_random_uuid()) -> 0;
	perform pg_temp.base_assert(v_claim #>> '{attachments,0,manifestSha256}' = v_review.action #>> '{files,0,manifestSha256}'
		and v_claim #> '{attachments,0,bytes}' = '9' and v_claim ->> 'companyId' = '92400000-0000-4000-8000-000000000010',
		'what leaves is the version the member saw: ' || v_claim::text);
	delete from public.qorpera_company_mail_outbox;
end $$;

do $$
declare v_request jsonb := pg_temp.mf_mail('{"subject":"Shown","attachments":["sales/offer.pdf","sales/prices.csv"]}');
	v_review public.qorpera_action_reviews := pg_temp.mf_review('mf-shown', v_request); v_run public.qorpera_execution_runs%rowtype;
	v_versions uuid[] := pg_temp.mf_shown(v_review.id); v_answer text := 'select public.qorpera_answer_action_review(%L, %L, %L, null, %L, %L%s)';
	v_seen text; v_words constant text := 'This email has files that this page did not show you, so nothing was sent. Reload the page';
begin
	select * into strict v_run from public.qorpera_execution_runs where id = (pg_temp.mf_binding() ->> 'runId')::uuid;
	foreach v_seen in array array['', ', null', ', ''{}''', format(', %L', v_versions[1:1]), format(', %L', array[v_versions[2], v_versions[1]]),
		format(', %L', v_versions || v_versions[1]), format(', %L', array[v_versions[1], extensions.gen_random_uuid()])] loop
		perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
		perform pg_temp.mf_refused('a page that showed ' || coalesce(nullif(v_seen, ''), 'no files'), '55000', v_words, format(v_answer, v_review.id,
			extensions.gen_random_uuid(), 'allow_once', v_run.sponsor_binding_id, v_run.sponsor_version, v_seen));
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert((select review.answer is null and review.consumed_at is null from public.qorpera_action_reviews as review
			where review.id = v_review.id), 'the card stays open');
	end loop;
	perform pg_temp.mf_answer(v_review.id);
	perform pg_temp.base_assert(pg_temp.mf_send('mf-shown', v_request, v_review) ->> 'status' = 'queued', 'the yes of a page that showed them counts');

	v_review := pg_temp.mf_review('mf-shown-no', pg_temp.mf_mail('{"subject":"Refused by an older page"}'));
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	execute format(v_answer, v_review.id, extensions.gen_random_uuid(), 'deny', v_run.sponsor_binding_id, v_run.sponsor_version, '');
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert((select review.answer = 'deny' from public.qorpera_action_reviews as review where review.id = v_review.id),
		'an older page can still say no');
	delete from public.qorpera_company_mail_outbox;
end $$;

do $$
declare v_request jsonb := pg_temp.mf_mail('{"subject":"On its way"}'); v_review public.qorpera_action_reviews := pg_temp.mf_review('mf-way', v_request);
	v_company constant uuid := '92400000-0000-4000-8000-000000000010'; v_manifest text := v_review.action #>> '{files,0,manifestSha256}';
	v_piece text; v_other text; v_role text;
begin
	select piece.chunk_sha256 into strict v_piece from public.qorpera_folder_file_chunks as piece
	where piece.profile_id = v_company and piece.manifest_sha256 = v_manifest;
	select entry.manifest_sha256 into strict v_other from public.qorpera_folder_entries as entry where entry.key_text = 'sales/prices.csv';
	perform pg_temp.mf_answer(v_review.id);
	perform pg_temp.mf_send('mf-way', v_request, v_review);
	perform pg_temp.base_assert(not public.qorpera_mail_delivers_object(v_company, v_manifest), 'a queued email gives nothing out yet');
	perform public.qorpera_claim_company_mail(10, extensions.gen_random_uuid());
	perform pg_temp.base_assert(public.qorpera_mail_delivers_object(v_company, v_manifest) and public.qorpera_mail_delivers_object(v_company, v_piece),
		'the file and its pieces while the email is delivered');
	perform pg_temp.base_assert(not public.qorpera_mail_delivers_object(v_company, v_other)
		and not public.qorpera_mail_delivers_object(extensions.gen_random_uuid(), v_manifest)
		and not public.qorpera_mail_delivers_object('00000000-0000-4000-8000-000000000000', repeat('0', 64)), 'no other file, no other company');
	update public.qorpera_company_mail_outbox set lease_expires_at = clock_timestamp() - interval '1 second';
	perform pg_temp.base_assert(not public.qorpera_mail_delivers_object(v_company, v_manifest), 'nothing once the time to deliver is over');
	update public.qorpera_company_mail_outbox set lease_expires_at = clock_timestamp() + interval '1 minute', status = 'sent';
	perform pg_temp.base_assert(not public.qorpera_mail_delivers_object(v_company, v_piece), 'nothing once it is sent');
	delete from public.qorpera_company_mail_outbox;
	foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_mail_delivers_object(uuid,text)', 'execute') = (v_role = 'service_role')
			and has_function_privilege(v_role, 'public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint,uuid[])', 'execute')
				= (v_role = 'authenticated'), v_role || ' asks what is its to ask');
	end loop;
	perform pg_temp.base_assert((select count(*) from pg_proc where proname = 'qorpera_answer_action_review') = 1, 'one way to answer');
end $$;

do $$
declare v_request jsonb := pg_temp.mf_mail('{"subject":"Changing"}'); v_review public.qorpera_action_reviews := pg_temp.mf_review('mf-c1', v_request); v jsonb;
begin
	perform pg_temp.mf_answer(v_review.id);
	perform pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-c1', jsonb_build_array(pg_temp.mf_file('sales/offer.pdf', 'offer three')));
	perform pg_temp.mf_refused('changed while the call waited', '55000', 'A file of this email changed after the member said yes', format(
		'select pg_temp.mf_send(''mf-c1'', %L, review) from public.qorpera_action_reviews as review where id = %L', v_request, v_review.id));

	v_review := pg_temp.mf_review('mf-c2', v_request);
	perform pg_temp.mf_answer(v_review.id, 'allow_once', false);
	perform pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-c2', jsonb_build_array(pg_temp.mf_file('sales/offer.pdf', 'offer four')));
	v := public.qorpera_prepare_mail_files(pg_temp.mf_binding(), v_request);
	perform pg_temp.base_assert(v -> 'changed' = 'true' and not v ? 'files', 'a run woken by the yes is told: ' || v::text);
	perform pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-c3', jsonb_build_array(pg_temp.mf_file('sales/offer.pdf', 'offer three')));
	perform pg_temp.mf_refused('the old yes is spent, also when the file is back', '55000', 'A file of this email changed', format(
		'select pg_temp.mf_send(''mf-c2'', %L, review) from public.qorpera_action_reviews as review where id = %L', v_request, v_review.id));
	v_review := pg_temp.mf_review('mf-c3', v_request);
	perform pg_temp.base_assert(v_review.decision = 'ask' and v_review.answer is null, 'the next call asks again');
end $$;

do $$
declare v_request jsonb := pg_temp.mf_mail('{"subject":"Erased","attachments":["sales/offer.pdf","sales/prices.csv"]}');
	v_review public.qorpera_action_reviews := pg_temp.mf_review('mf-e', v_request); v_mail public.qorpera_company_mail_outbox; v jsonb;
begin
	perform pg_temp.mf_answer(v_review.id);
	perform pg_temp.mf_send('mf-e', v_request, v_review);
	perform pg_temp.base_commit(pg_temp.base_owner(), 'mf-commit-e', jsonb_build_array(jsonb_build_object('op', 'delete', 'path', 'sales/prices.csv',
		'expectedVersion', pg_temp.base_version('sales/prices.csv'))));
	v := public.qorpera_folder_erase('92400000-0000-4000-8000-000000000020', pg_temp.base_owner(), '["sales/prices.csv"]', 'mf-erase-prices');
	perform set_config('request.jwt.claims', '', true);
	for i in 1..6 loop perform public.qorpera_folder_erasure_step(); end loop;
	perform pg_temp.base_claims('service_role');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_folder_path_versions where path = 'sales/prices.csv'), 'the file is erased');
	v := public.qorpera_claim_company_mail(10, extensions.gen_random_uuid());
	perform pg_temp.base_assert(v = '[]', 'nothing is handed to the sender: ' || v::text);
	select * into strict v_mail from public.qorpera_company_mail_outbox where call_id = 'mf-e';
	perform pg_temp.base_assert(v_mail.status = 'failed'
		and v_mail.last_error = 'A file of this email was erased before it left, so the email was not sent',
		format('it fails with that reason: %s %s', v_mail.status, v_mail.last_error));
	update public.qorpera_company_mail_outbox set status = 'retrying', attempt_count = 1, settled_at = null, last_error = null where id = v_mail.id;
	perform public.qorpera_claim_company_mail(10, extensions.gen_random_uuid());
	select * into strict v_mail from public.qorpera_company_mail_outbox where call_id = 'mf-e';
	perform pg_temp.base_assert(v_mail.status = 'failed' and v_mail.last_error = 'A file of this email was erased; an earlier attempt may have gone out',
		format('after an attempt it does not say that nothing was sent: %s %s', v_mail.status, v_mail.last_error));
end $$;
rollback;
