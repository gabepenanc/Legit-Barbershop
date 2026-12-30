-- Legit Barbershop: add Chino and send barbers an alert for every online booking and cancellation.
-- Run once against the booking database (project iqphkrpxccwzxaeljzth), together with the
-- send-reminders edge function in supabase/functions/send-reminders.

-- 1. Chino books through the Legit booking system, like Jerry.
--    Hours are copied from Jerry's (the shop's hours) until Chino's real schedule is known.
--    His alert email and mobile number are kept out of this public repo; they are set
--    directly in the database at go-live (barbers.email, barbers.phone as +1XXXXXXXXXX).
insert into barbers (shop_id, name, role, booking_mode, active, sort)
select s.id, 'Chino', 'barber', 'custom', true, 3
  from shops s
 where s.slug = 'legit'
   and not exists (select 1 from barbers b where b.shop_id = s.id and b.name = 'Chino');

insert into working_hours (barber_id, weekday, start_time, end_time)
select c.id, w.weekday, w.start_time, w.end_time
  from barbers c
  join barbers j on j.shop_id = c.shop_id and j.name = 'Jerry M.'
  join working_hours w on w.barber_id = j.id
 where c.name = 'Chino'
   and not exists (select 1 from working_hours x where x.barber_id = c.id);

-- 2. New notification kinds for the barber.
alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind = any (array['confirm','remind_24h','remind_2h','cancelled','barber_new','barber_cancelled']));

-- 3. Queue barber alerts (email to barbers.email, text to barbers.phone) alongside the client texts.
--    Barber alerts don't depend on the client's text opt-in. Walk-ins the barber adds himself are skipped.
create or replace function public._queue_notifications()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare opted boolean; bar record;
begin
  -- client texts (unchanged)
  select sms_opt_in into opted from clients where id = new.client_id;
  if coalesce(opted, false) then
    if tg_op = 'INSERT' and new.status = 'booked' and new.starts_at > now() then
      if new.source <> 'walk_in' then
        insert into notifications(appointment_id, kind, send_at) values (new.id, 'confirm', now());
      end if;
      if new.starts_at - interval '24 hours' > now() + interval '1 hour' then
        insert into notifications(appointment_id, kind, send_at) values (new.id, 'remind_24h', new.starts_at - interval '24 hours');
      end if;
      if new.starts_at - interval '2 hours' > now() + interval '15 minutes' then
        insert into notifications(appointment_id, kind, send_at) values (new.id, 'remind_2h', new.starts_at - interval '2 hours');
      end if;
    elsif tg_op = 'UPDATE' and new.status = 'cancelled' and old.status = 'booked' then
      update notifications set status = 'skipped' where appointment_id = new.id and status = 'pending';
      if new.starts_at > now() then
        insert into notifications(appointment_id, kind, send_at) values (new.id, 'cancelled', now());
      end if;
    elsif tg_op = 'UPDATE' and new.status in ('completed','no_show') then
      update notifications set status = 'skipped' where appointment_id = new.id and status = 'pending';
    end if;
  end if;

  -- barber alerts (after the client part, so a cancellation doesn't skip its own barber alert)
  select email, phone into bar from barbers where id = new.barber_id;
  if tg_op = 'INSERT' and new.status = 'booked' and new.source = 'online' and new.starts_at > now() then
    if bar.email is not null then
      insert into notifications(appointment_id, kind, channel, send_at) values (new.id, 'barber_new', 'email', now());
    end if;
    if bar.phone is not null then
      insert into notifications(appointment_id, kind, channel, send_at) values (new.id, 'barber_new', 'sms', now());
    end if;
  elsif tg_op = 'UPDATE' and new.status = 'cancelled' and old.status = 'booked' and new.starts_at > now() then
    if bar.email is not null then
      insert into notifications(appointment_id, kind, channel, send_at) values (new.id, 'barber_cancelled', 'email', now());
    end if;
    if bar.phone is not null then
      insert into notifications(appointment_id, kind, channel, send_at) values (new.id, 'barber_cancelled', 'sms', now());
    end if;
  end if;
  return new;
end $function$;

-- 4. Let the sender claim only one channel (email works before Twilio is set up) and
--    return what a barber alert needs.
drop function if exists public.claim_due_notifications(integer);
create function public.claim_due_notifications(p_limit integer default 50, p_channel text default null)
 returns json
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare res json;
begin
  -- stale reminders (appointment already started, or very late) are skipped
  update notifications n set status = 'skipped', error = 'stale'
   from appointments a where a.id = n.appointment_id and n.status = 'pending'
     and (a.starts_at < now() or (n.kind like 'remind%' and n.send_at < now() - interval '3 hours'));
  with due as (
    select n.id from notifications n
     where n.status = 'pending' and n.send_at <= now() and n.attempts < 5
       and (p_channel is null or n.channel = p_channel)
     order by n.send_at limit p_limit for update skip locked
  ), upd as (
    update notifications n set attempts = attempts + 1 from due where n.id = due.id returning n.*
  )
  select coalesce(json_agg(json_build_object('id', u.id, 'kind', u.kind, 'channel', u.channel,
      'phone', case when u.kind like 'barber_%' then b.phone else c.phone end,
      'email', case when u.kind like 'barber_%' then b.email else c.email end,
      'first_name', split_part(c.name,' ',1), 'client_name', c.name, 'client_phone', c.phone,
      'starts_at', a.starts_at, 'ends_at', a.ends_at, 'service', a.service_name, 'price_cents', a.price_cents,
      'notes', a.notes, 'barber', b.name, 'shop', s.name, 'shop_phone', s.phone, 'address', s.address,
      'timezone', s.timezone, 'site_url', s.site_url, 'manage_token', a.manage_token)), '[]'::json) into res
  from upd u join appointments a on a.id = u.appointment_id join clients c on c.id = a.client_id
       join barbers b on b.id = a.barber_id join shops s on s.id = a.shop_id;
  return res;
end $function$;

revoke all on function public.claim_due_notifications(integer, text) from public, anon, authenticated;
grant execute on function public.claim_due_notifications(integer, text) to service_role;
