set local lock_timeout = '3s';

alter table public.qorpera_coding_executors
	alter column session_cpu_millis set default 250,
	alter column session_memory_bytes set default 536870912,
	alter column max_attached_sessions set default 16;
