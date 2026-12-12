drop function public.qorpera_friends_leaderboard();
drop function public.qorpera_set_leaderboard_hidden(boolean);
drop function public.qorpera_leaderboard_week(timestamptz);

alter table public.qorpera_account_presence drop column leaderboard_hidden;
