-- Survey rounds are planned before they go out (ניהול סבבים).
--
-- A round now has a state: 'planning' (properties are being assigned to it),
-- 'sent' (נשלח לסקירת שטח: every property in it is "נשלח לסוקר") and 'done'
-- (closed: no more properties can be added). sent_at is only filled once the
-- round goes out, so it loses its not-null and default.
--
-- Additive: one new column with a default. The one existing round already
-- went out, so it is marked 'sent'.

alter table public.survey_rounds
  add column if not exists status text not null default 'planning'
  check (status in ('planning', 'sent', 'done'));

alter table public.survey_rounds alter column sent_at drop not null;
alter table public.survey_rounds alter column sent_at drop default;

update public.survey_rounds set status = 'sent' where sent_at is not null and status = 'planning';
