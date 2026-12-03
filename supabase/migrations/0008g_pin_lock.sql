-- 0008g: the PIN lock counts a try BEFORE the PIN is checked, in one step, so many guesses sent at the same
-- time cannot get past the limit (before, each one read the count first, and they all saw the same count).
-- Called only by the auth-login and change-pin Edge Functions (service key). Safe to run twice.

-- Counts one try for this mobile. Returns {locked: true, locked_until} when it must be refused without checking.
-- Otherwise {locked: false, tries_left}: tries left if this one is wrong. The last allowed try sets the lock at once
-- (with locked_until), so tries sent at the same moment are refused; if its PIN is right, the login clears the lock.
create or replace function public.pin_try(p_mobile text, p_max int default 5, p_lock_min int default 15)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.login_attempts;
begin
  insert into public.login_attempts as t (mobile, failed_count) values (p_mobile, 1)
  on conflict (mobile) do update set
    failed_count = case when t.locked_until > now() then t.failed_count
                        when t.locked_until is not null then 1          -- an old lock has run out: start again
                        else t.failed_count + 1 end,
    locked_until = case when t.locked_until > now() then t.locked_until end,
    updated_at = now()
  returning * into a;
  if a.locked_until is not null then
    return jsonb_build_object('locked', true, 'locked_until', a.locked_until);
  end if;
  if a.failed_count >= p_max then
    update public.login_attempts set locked_until = now() + make_interval(mins => p_lock_min), failed_count = 0
    where mobile = p_mobile returning * into a;
    return jsonb_build_object('locked', false, 'tries_left', 0, 'locked_until', a.locked_until);
  end if;
  return jsonb_build_object('locked', false, 'tries_left', p_max - a.failed_count);
end $$;
revoke execute on function public.pin_try(text, int, int) from public, anon, authenticated;
grant execute on function public.pin_try(text, int, int) to service_role;
