-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"
select pg_temp.base_claims('service_role');
update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
update public.qorpera_event_intake_settings set enabled = true, public_url = 'https://intake.example.test';
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select public.qorpera_create_company_mailbox('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'hej.base', 'Customers') \g /dev/null
select public.qorpera_create_company_mailbox('92400000-0000-4000-8000-000000000010', '92400000-0000-4000-8000-000000000020',
	'salg.base', 'Sales') \g /dev/null
select pg_temp.base_claims('service_role');

create function pg_temp.wl_message(p_n integer, p_from text, p_checked text) returns text language sql as $$
	select (jsonb_build_object('schema', 'qorpera.mail/v1', 'emailId', '14820000-0000-4000-8000-' || lpad(p_n::text, 12, '0'),
		'subject', 'Cups', 'from', p_from, 'to', jsonb_build_array('hej.base@mail.example.test'), 'automated', false,
		'messageId', '<' || p_n || '@mail.example.test>',
		'text', case when p_checked = 'unchecked' then E'Nobody checked.\n\n' else '' end || 'Letter ' || p_n,
		'authentication', jsonb_build_object('spf', p_checked, 'dkim', p_checked, 'dmarc', p_checked))
		|| case when p_checked = 'unchecked' then '{"websiteForm":"Nobody checked."}'::jsonb else '{}'::jsonb end)::text
$$;
create function pg_temp.wl_hash(p_value text) returns text language sql as $$
	select encode(extensions.digest(p_value, 'sha256'), 'hex')
$$;
create function pg_temp.wl_send(p_n integer, p_network text, p_box text default 'hej.base@mail.example.test',
	p_from text default 'Anna <anna@example.org>', p_carrier text default null) returns text language sql as $$
	select public.qorpera_receive_website_letter('14820000-0000-4000-8000-' || lpad(p_n::text, 12, '0'), p_box,
		pg_temp.wl_hash(p_network), pg_temp.wl_hash(coalesce(p_carrier, p_network)), pg_temp.wl_message(p_n, p_from, 'unchecked')) ->> 'outcome'
$$;
create function pg_temp.wl_email(p_n integer, p_from text default 'Bo <bo@example.org>') returns text language sql as $$
	select public.qorpera_receive_mail('14820000-0000-4000-8000-' || lpad(p_n::text, 12, '0'),
		array['hej.base@mail.example.test'], pg_temp.wl_message(p_n, p_from, 'pass')) #>> '{results,0,outcome}'
$$;
create function pg_temp.wl_try(p_box text, p_network text) returns text language sql as $$
	select public.qorpera_receive_website_letter('14820000-0000-4000-8000-000000000000', p_box, pg_temp.wl_hash(p_network),
		pg_temp.wl_hash(p_network), null, true) ->> 'outcome'
$$;
create function pg_temp.wl_is(p_got text, p_want text, p_what text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_want then raise exception '%: got %, want %', p_what, p_got, p_want; end if;
end $$;
create function pg_temp.wl_usage() returns text language sql as $$
	select coalesce(string_agg((to_jsonb(used) - 'hour')::text, ',' order by used.profile_id, used.hour), '')
	from public.qorpera_event_intake_usage as used
$$;
do $$
declare v_door constant text := pg_get_functiondef('public.qorpera_receive_website_letter(text,text,text,text,text,boolean)'::regprocedure);
begin
	if v_door !~ 'v_minute timestamptz := date_trunc\(''minute'', clock_timestamp\(\)\)' then raise exception 'The letters'' minute begins elsewhere'; end if;
	execute replace(v_door, 'clock_timestamp()', 'transaction_timestamp()');
end $$;
create function pg_temp.wl_fresh() returns void language sql as $$
	delete from public.qorpera_website_letter_counts
$$;
create function pg_temp.wl_delivery(p_n integer) returns public.qorpera_event_deliveries language sql as $$
	select * from public.qorpera_event_deliveries where delivery_key = 'mail:14820000-0000-4000-8000-' || lpad(p_n::text, 12, '0')
$$;

do $$
declare v_hook uuid := (select hook_id from public.qorpera_company_mailboxes where local_part = 'hej.base'); v_usage text;
begin
	perform pg_temp.wl_fresh();
	perform pg_temp.wl_is(pg_temp.wl_send(1, '203.0.113.1'), 'accepted', 'a letter');
	perform pg_temp.wl_is(pg_temp.wl_send(1, '203.0.113.1'), 'duplicate', 'the same letter again');
	if not (pg_temp.wl_delivery(1)).website_letter or (pg_temp.wl_delivery(1)).headers ->> 'authentication-results'
			<> 'spf=unchecked dkim=unchecked dmarc=unchecked'
		or not exists (select 1 from public.qorpera_mail_received where delivery_id = (pg_temp.wl_delivery(1)).id
			and sender_unchecked and authentication ->> 'dmarc' = 'unchecked') then
		raise exception 'The letter does not carry that nobody checked its sender'; end if;
	perform pg_temp.wl_is(pg_temp.wl_email(2), 'accepted', 'an email');
	if (pg_temp.wl_delivery(2)).website_letter or exists (select 1 from public.qorpera_mail_received
		where delivery_id = (pg_temp.wl_delivery(2)).id and sender_unchecked) then
		raise exception 'An email is marked as a website letter'; end if;

	perform pg_temp.wl_fresh();
	for i in 11..14 loop perform pg_temp.wl_is(pg_temp.wl_send(i, '203.0.113.1'), 'accepted', 'letter ' || i); end loop;
	perform pg_temp.wl_is(pg_temp.wl_send(15, '203.0.113.1'), 'limited', 'one network fills a form');
	perform pg_temp.wl_is(pg_temp.wl_send(16, '203.0.113.2'), 'accepted', 'another network');

	perform pg_temp.wl_fresh();
	v_usage := pg_temp.wl_usage();
	if v_usage = '' then raise exception 'The email before this counted nowhere'; end if;
	for i in 21..32 loop perform pg_temp.wl_is(pg_temp.wl_send(i, '198.51.100.' || i), 'accepted', 'letter ' || i); end loop;
	perform pg_temp.wl_is(pg_temp.wl_send(33, '198.51.100.33'), 'limited', 'a mailbox''s minute');
	perform pg_temp.wl_is(pg_temp.wl_send(34, '198.51.100.34', 'salg.base@mail.example.test'), 'accepted', 'the other mailbox');
	perform pg_temp.wl_is(pg_temp.wl_usage(), v_usage, 'letters use nothing of what hooks or email may use');
	update public.qorpera_event_hooks set per_minute = 1 where id = v_hook;
	delete from public.qorpera_event_deliveries where hook_id = v_hook and not website_letter;
	perform pg_temp.wl_is(pg_temp.wl_email(35), 'accepted', 'an email after a flood in the same minute');
	perform pg_temp.wl_is(pg_temp.wl_email(36), 'limited', 'the mailbox''s own minute still holds for email');
	update public.qorpera_event_hooks set per_minute = 120 where id = v_hook;

	perform pg_temp.wl_fresh();
	update public.qorpera_event_intake_settings set company_hourly_deliveries = 40;
	perform pg_temp.wl_is(pg_temp.wl_send(41, '198.51.100.41'), 'accepted', 'the first of the company''s share');
	perform pg_temp.wl_is(pg_temp.wl_send(42, '198.51.100.42', 'salg.base@mail.example.test'), 'accepted', 'the second');
	perform pg_temp.wl_is(pg_temp.wl_send(43, '198.51.100.43', 'salg.base@mail.example.test'), 'limited', 'the share over all mailboxes');
	perform pg_temp.wl_is(pg_temp.wl_email(44), 'accepted', 'an email when the share is used');
	update public.qorpera_event_intake_settings set company_hourly_deliveries = 2000;

	perform pg_temp.wl_fresh();
	for i in 1..4 loop
		for n in 1..10 loop perform pg_temp.wl_is(pg_temp.wl_send(1000 + i * 10 + n, 'v' || i || '-' || (n % 3), p_carrier => 'one carrier'),
			'accepted', 'letter ' || n || ' of round ' || i); end loop;
		delete from public.qorpera_website_letter_counts where scope like '%-minute' or scope = 'company-hour';
	end loop;
	perform pg_temp.wl_is(pg_temp.wl_send(1100, 'v9', p_carrier => 'one carrier'), 'limited', 'a carrier''s day at one mailbox');
	perform pg_temp.wl_is(pg_temp.wl_send(1101, 'v9', p_carrier => 'another'), 'accepted', 'another carrier');
	perform pg_temp.wl_is(pg_temp.wl_send(1102, 'v9', 'salg.base@mail.example.test', p_carrier => 'one carrier'), 'accepted', 'another mailbox');
end $$;

create function pg_temp.wl_counts() returns text language sql as $$
	select string_agg(scope || starts_at || key || letters || '/' || bytes, ',' order by scope, key, starts_at)
	from public.qorpera_website_letter_counts
$$;
do $$
declare v_scope text; v_before text; v_most integer;
begin
	for v_scope, v_most in select * from (values ('visitor-minute', 4), ('visitor-day', 20), ('carrier-day', 40),
			('mailbox-minute', 12), ('mailbox-day', 200), ('company-hour', 100)) as limits(scope, most) loop
		perform pg_temp.wl_fresh();
		perform pg_temp.wl_send(1200 + v_most, '198.51.100.51');
		update public.qorpera_website_letter_counts set letters = v_most where scope = v_scope;
		v_before := pg_temp.wl_counts();
		for i in 1..3 loop perform pg_temp.wl_is(pg_temp.wl_send(1500 + v_most * 4 + i, '198.51.100.51'), 'limited', v_scope); end loop;
		perform pg_temp.wl_is(pg_temp.wl_counts(), v_before, 'a letter refused by ' || v_scope || ' counts nowhere');
	end loop;
	perform pg_temp.wl_fresh();
	perform pg_temp.wl_send(1901, '198.51.100.51');
	update public.qorpera_website_letter_counts set letters = 200 where scope = 'mailbox-day';
	for i in 1..150 loop perform pg_temp.wl_send(2000 + i, 'flood ' || i); end loop;
	perform pg_temp.wl_is(pg_temp.wl_send(1902, '198.51.100.52', 'salg.base@mail.example.test'), 'accepted',
		'the company''s other mailbox beside a full one');
end $$;

do $$
begin
	perform pg_temp.wl_fresh();
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@mail.example.test', 'a'), 'open', 'a mailbox that takes letters');
	for i in 1..50 loop
		perform pg_temp.wl_is(pg_temp.wl_try('nobody' || i || '@mail.example.test', 'a'), 'unknown', 'no such mailbox'); end loop;
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@other.example.test', 'a'), 'unknown', 'another domain');
	perform pg_temp.wl_is(pg_temp.wl_send(60, 'a', 'nobody@mail.example.test'), 'unknown', 'a letter to no mailbox');
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@mail.example.test', 'a'), 'open', 'wrong addresses stop no trial of a mailbox');
	perform pg_temp.wl_is(pg_temp.wl_send(61, 'a'), 'accepted', 'and no letter to one');
	for i in 1..18 loop perform pg_temp.wl_try('hej.base@mail.example.test', 'a'); end loop;
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@mail.example.test', 'a'), 'limited', 'a session that tries without end');
	perform pg_temp.wl_is(pg_temp.wl_try('salg.base@mail.example.test', 'a'), 'open', 'stops nobody else on its network');
	perform pg_temp.wl_is(pg_temp.wl_send(62, 'a'), 'accepted', 'and no letter');
	update public.qorpera_event_hooks set status = 'paused'
	where id = (select hook_id from public.qorpera_company_mailboxes where local_part = 'hej.base');
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@mail.example.test', 'b'), 'unknown', 'a paused mailbox answers like none');
	update public.qorpera_event_hooks set status = 'active'
	where id = (select hook_id from public.qorpera_company_mailboxes where local_part = 'hej.base');
	update public.qorpera_mail_settings set enabled = false;
	perform pg_temp.wl_is(pg_temp.wl_try('hej.base@mail.example.test', 'b'), 'unavailable', 'company mail switched off');
	update public.qorpera_mail_settings set enabled = true;
	if exists (select 1 from public.qorpera_event_deliveries where delivery_key = 'mail:14820000-0000-4000-8000-000000000000') then
		raise exception 'A trial stored a letter'; end if;

	delete from public.qorpera_website_letter_counts;
	insert into public.qorpera_website_letter_counts(scope, key, starts_at)
	select scope, 'k' || n, at from (values ('mailbox-day', clock_timestamp() - interval '3 days'),
		('mailbox-minute', clock_timestamp() - interval '11 minutes'), ('mailbox-minute', clock_timestamp() - interval '1 minute'),
		('mailbox-day', clock_timestamp() - interval '11 minutes')) as rows(scope, at), generate_series(1, 5) as n;
	perform public.qorpera_purge_event_deliveries(4);
	perform pg_temp.wl_is((select count(*) from public.qorpera_website_letter_counts)::text, '16', 'a purge takes no more than it may');
	perform public.qorpera_purge_event_deliveries();
	perform pg_temp.wl_is((select count(*) from public.qorpera_website_letter_counts)::text, '10', 'old days and old minutes go');
end $$;

create function pg_temp.wl_review(p_call text, p_to text, p_decision text, p_tool text default 'send_mail') returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews; v_gmail boolean := p_tool like 'gmail%';
begin
	v := public.qorpera_record_action_review(current_setting('qorpera_test.base_binding')::jsonb, jsonb_build_object(
		'callId', p_call, 'tool', p_tool, 'effect', 'external',
		'argumentSha256', encode(extensions.digest(p_call, 'sha256'), 'hex'),
		'action', jsonb_build_object('title', 'Send an email', 'target', p_to, 'details', jsonb_build_object('subject', 'Cups'),
			'arguments', case when v_gmail then jsonb_build_object('idempotencyKey', p_call, 'input', jsonb_build_object(
				'to', jsonb_build_array('bo@example.org'), 'bcc', jsonb_build_array(p_to), 'subject', 'Cups', 'body', 'Four.'))::text
				else pg_temp.wl_mail(p_to)::text end),
		'decision', p_decision, 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'An ordinary answer.', 'proposedRule', null,
		'reviewerModel', 'reviewer-fixture'));
	select * into strict v_review from public.qorpera_action_reviews where id = (v ->> 'reviewId')::uuid;
	return v_review;
end $$;
create function pg_temp.wl_block(p_arguments jsonb, p_decision text default 'allow') returns public.qorpera_action_reviews language plpgsql as $$
declare v jsonb; v_review public.qorpera_action_reviews; v_call text := extensions.gen_random_uuid()::text;
begin
	v := public.qorpera_record_action_review(current_setting('qorpera_test.base_binding')::jsonb, jsonb_build_object(
		'callId', v_call, 'tool', 'gmail_block_sender', 'effect', 'external',
		'argumentSha256', encode(extensions.digest(v_call, 'sha256'), 'hex'),
		'action', jsonb_build_object('title', 'Block a Gmail sender', 'arguments', p_arguments::text),
		'decision', p_decision, 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'Noise.', 'proposedRule', 'block noise',
		'reviewerModel', 'reviewer-fixture'));
	select * into strict v_review from public.qorpera_action_reviews where id = (v ->> 'reviewId')::uuid;
	return v_review;
end $$;
create function pg_temp.wl_mail(p_to text) returns jsonb language sql as $$
	select jsonb_build_object('from', 'hej.base@mail.example.test', 'to', jsonb_build_array(p_to), 'subject', 'Cups', 'text', 'Four it is.')
$$;

do $$
declare v_binding jsonb := current_setting('qorpera_test.base_binding')::jsonb; v_review public.qorpera_action_reviews; v jsonb; v_tool text; v_thread text; v_block jsonb;
begin
	perform pg_temp.wl_fresh();
	perform pg_temp.wl_is(pg_temp.wl_send(71, 'c', p_from => 'Vera <Vera@Example.org>'), 'accepted', 'a letter to answer');
	perform pg_temp.wl_email(72, 'Vera <vera@example.org>');
	v_review := pg_temp.wl_review('wl-unchecked', ' VERA@example.org ', 'allow');
	if v_review.decision <> 'ask' or v_review.reason not like 'Somebody typed this address into a form on a website,% An ordinary answer.'
		or v_review.action #>> '{details,uncheckedAddress}' <> 'vera@example.org' or v_review.action #>> '{details,subject}' <> 'Cups'
		or v_review.proposed_rule is not null then
		raise exception 'The answer to an unchecked address: %', to_jsonb(v_review); end if;
	foreach v_tool in array array['gmail_send_message', 'gmail_send_draft'] loop
		if (pg_temp.wl_review(v_tool || '-1', 'Vera <vera@example.org>', 'allow', v_tool)).decision <> 'ask' then
			raise exception '% does not ask', v_tool; end if;
	end loop;
	perform pg_temp.wl_is((pg_temp.wl_review('gmail-bo', 'bo@example.org', 'allow', 'gmail_send_message')).decision, 'allow', 'gmail to an ordinary address');
	perform pg_temp.wl_is((pg_temp.wl_review('gmail-draft', 'vera@example.org', 'allow', 'gmail_create_draft')).decision, 'allow', 'a draft sends nothing');
	perform pg_temp.wl_is((pg_temp.wl_review('wl-denied', 'vera@example.org', 'deny')).decision, 'deny', 'a denial stays one');
	perform pg_temp.wl_is((pg_temp.wl_review('wl-known', 'bo@example.org', 'allow')).decision, 'allow', 'an ordinary address');
	perform pg_temp.base_error(format('select public.qorpera_send_agent_mail(%L, %L, %L)', v_binding, 'wl-unchecked',
		pg_temp.wl_mail('vera@example.org')), '42501');
	update public.qorpera_action_reviews set answer = 'allow_once', answered_by_user_id = '92400000-0000-4000-8000-000000000001',
		answered_at = clock_timestamp(), consumed_at = clock_timestamp(), consumed_run_id = (v_binding ->> 'runId')::uuid
	where id = v_review.id;
	perform pg_temp.base_error(format('select public.qorpera_send_agent_mail(%L, %L, %L)', v_binding, 'wl-other',
		pg_temp.wl_mail('vera@example.org') || '{"cc":["anna@example.org"]}'), '42501');
	perform public.qorpera_send_agent_mail(v_binding, 'wl-unchecked', pg_temp.wl_mail('vera@example.org'));
	perform pg_temp.wl_is((pg_temp.wl_review('wl-second', 'vera@example.org', 'allow')).decision, 'allow',
		'an address the company has written to');
	perform public.qorpera_send_agent_mail(v_binding, 'wl-ordinary', pg_temp.wl_mail('bo@example.org'));

	perform pg_temp.base_error(format('select public.qorpera_manage_agent_mail(%L, %L, %L)', v_binding, 'wl-block',
		'{"action":"block_sender","sender":"Vera <vera@example.org>"}'), '42501');
	perform pg_temp.base_error(format('select public.qorpera_manage_agent_mail(%L, %L, %L)', v_binding, 'wl-block-domain',
		'{"action":"block_sender","sender":"@example.org"}'), '42501');
	perform public.qorpera_manage_agent_mail(v_binding, 'wl-block-other', '{"action":"block_sender","sender":"noise@ads.example"}');
	foreach v_block in array array['{"input":{"sender":"vera@example.org"}}', '{"input":{"sender":"@example.org","trash_existing":false}}',
		'{"sender":"Vera <VERA@example.org>","unblock":false}']::jsonb[] loop
		v_review := pg_temp.wl_block(v_block);
		if v_review.decision <> 'ask' or v_review.reason not like 'Somebody typed this address into a form on a website,% Noise.'
			or v_review.proposed_rule is not null then raise exception 'A block through Gmail: %', to_jsonb(v_review); end if;
	end loop;
	foreach v_block in array array['{"input":{"sender":"vera@example.org","unblock":true}}', '{"input":{"sender":"noise@ads.example"}}',
		'{"input":{"sender":"not an address","unblock":true}}']::jsonb[] loop
		perform pg_temp.wl_is((pg_temp.wl_block(v_block)).decision, 'allow', 'Gmail: ' || v_block::text);
	end loop;
	foreach v_block in array array['{"input":{"sender":"not an address"}}', '{"input":{"sender":"vera@example.org\n"}}', '{"input":{}}']::jsonb[] loop
		v_review := pg_temp.wl_block(v_block);
		if v_review.decision <> 'ask' or v_review.reason <> 'It could not be read whom this blocks, so a member decides. Noise.'
			or v_review.proposed_rule is not null then raise exception 'A block nobody can read: %', to_jsonb(v_review); end if;
	end loop;
	perform pg_temp.wl_is((pg_temp.wl_block('{"input":{"sender":"vera@example.org"}}', 'deny')).decision, 'deny', 'a denied block stays one');
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	select thread_id into v_thread from public.qorpera_mail_received where delivery_id = (pg_temp.wl_delivery(71)).id;
	select item into v from jsonb_array_elements(public.qorpera_member_mail_threads('92400000-0000-4000-8000-000000000020', '{}') -> 'threads') as item
	where item ->> 'thread' = v_thread;
	if v -> 'senderUnchecked' is distinct from 'true'::jsonb or v ->> 'snippet' <> 'Letter 71' then raise exception 'The list: %', v; end if;
	v := public.qorpera_member_mail_thread('92400000-0000-4000-8000-000000000020', v_thread, null) #> '{messages,0}';
	if v -> 'senderUnchecked' is distinct from 'true'::jsonb or v ->> 'text' <> E'Nobody checked.\n\nLetter 71' then
		raise exception 'The thread: %', v; end if;
	select item into v from jsonb_array_elements(public.qorpera_member_mail_threads('92400000-0000-4000-8000-000000000020', '{}') -> 'threads') as item
	where item ->> 'thread' = (select thread_id from public.qorpera_mail_received where delivery_id = (pg_temp.wl_delivery(72)).id);
	if v ? 'senderUnchecked' or v ->> 'snippet' <> 'Letter 72' then raise exception 'An ordinary email in the list: %', v; end if;
	v := public.qorpera_member_mail_block_sender('92400000-0000-4000-8000-000000000020', 'vera@example.org', false);
	perform pg_temp.wl_is(v ->> 'blocked', 'true', 'a member may block it');
	perform pg_temp.base_claims('service_role');
end $$;

select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select pg_temp.base_error($q$select pg_temp.wl_send(91, 'd')$q$, '42501');
select pg_temp.base_assert(not has_function_privilege(role, 'public.' || name, 'EXECUTE'), role || ' may call ' || name)
from (values ('anon'), ('authenticated')) as roles(role), (values
	('qorpera_receive_website_letter(text,text,text,text,text,boolean)'),
	('qorpera_count_website_letter(text,text,timestamptz,integer,bigint,bigint)'),
	('qorpera_mail_unchecked_recipients(uuid,text[])')) as functions(name);
