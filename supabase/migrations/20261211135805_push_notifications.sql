-- PREPARED LOCALLY ONLY. Requires 202611220001_admin.sql first.
-- Review object absence and role grants before any separately approved staging apply.
-- This migration does not alter remittance, content, Auth users or memberships.
begin;
create table public.push_installations (
  id uuid primary key, secret_hash text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  token text not null unique check (token ~ '^(ExpoPushToken|ExponentPushToken)\[[A-Za-z0-9_-]{10,200}\]$'),
  locale text not null check (locale in ('en','my')), platform text not null check (platform in ('android','ios')),
  project_id uuid not null, active boolean not null default true,
  updated_at timestamptz not null default now(), expires_at timestamptz not null default now()+interval '30 days'
);
create index push_installations_active_expiry on public.push_installations(expires_at) where active;
create table public.push_campaigns (
  id uuid primary key, actor uuid not null, payload jsonb not null,
  audience text not null check (audience in ('all','test')), test_installation_id uuid,
  status text not null default 'draft' check (status in ('draft','queued','complete')),
  created_at timestamptz not null default now(), queued_at timestamptz, queued_by uuid,
  check ((audience='test')=(test_installation_id is not null))
);
create index push_campaigns_created on public.push_campaigns(created_at desc);
create table public.push_deliveries (
  id bigint generated always as identity primary key,
  campaign_id uuid not null references public.push_campaigns(id) on delete cascade,
  installation_id uuid references public.push_installations(id) on delete set null,
  status text not null default 'pending' check (status in ('pending','sending','ticket','accepted','error','unknown','skipped')),
  token_snapshot text, locale text, ticket_id text, error_code text,
  attempts integer not null default 0, attempted_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  unique(campaign_id,installation_id)
);
create index push_deliveries_pending on public.push_deliveries(next_attempt_at,id) where status='pending';
create index push_deliveries_tickets on public.push_deliveries(attempted_at) where status='ticket';
create index push_deliveries_sending on public.push_deliveries(attempted_at) where status='sending';
create index push_deliveries_campaign_status on public.push_deliveries(campaign_id,status);
alter table public.push_installations enable row level security;
alter table public.push_campaigns enable row level security;
alter table public.push_deliveries enable row level security;
revoke all on public.push_installations,public.push_campaigns,public.push_deliveries from public,anon,authenticated;
grant select,insert,update,delete on public.push_installations,public.push_campaigns,public.push_deliveries to service_role;
grant usage,select on sequence public.push_deliveries_id_seq to service_role;

create function public.push_register_installation(p_id uuid,p_secret_hash text,p_token text,p_locale text,p_platform text,p_project_id uuid)
returns void language plpgsql security invoker set search_path='' as $$
declare existing public.push_installations;
begin
  insert into public.push_installations(id,secret_hash,token,locale,platform,project_id)
    values(p_id,p_secret_hash,p_token,p_locale,p_platform,p_project_id) on conflict(id) do nothing;
  select * into existing from public.push_installations where id=p_id for update;
  if existing.secret_hash<>p_secret_hash or existing.project_id<>p_project_id then raise exception 'INSTALLATION_FORBIDDEN'; end if;
  update public.push_installations set token=p_token,locale=p_locale,platform=p_platform,active=true,
    updated_at=now(),expires_at=now()+interval '30 days' where id=p_id;
exception when unique_violation then raise exception 'INSTALLATION_FORBIDDEN';
end $$;

create function public.push_revoke_installation(p_id uuid,p_secret_hash text)
returns void language plpgsql security invoker set search_path='' as $$
begin
  -- Deliberately idempotent and indistinguishable for a missing/wrong credential.
  delete from public.push_installations where id=p_id and secret_hash=p_secret_hash;
end $$;

create function public.push_save_campaign(p_actor uuid,p_id uuid,p_payload jsonb,p_audience text,p_test_id uuid default null)
returns void language plpgsql security invoker set search_path='' as $$
declare existing public.push_campaigns;
begin
  perform 1 from public.admin_members where user_id=p_actor and active;
  if not found then raise exception 'ADMIN_REQUIRED'; end if;
  if p_audience not in ('all','test') or (p_audience='test')<>(p_test_id is not null) then raise exception 'INVALID_INPUT'; end if;
  insert into public.push_campaigns(id,actor,payload,audience,test_installation_id)
    values(p_id,p_actor,p_payload,p_audience,p_test_id) on conflict(id) do nothing;
  select * into existing from public.push_campaigns where id=p_id for update;
  if existing.actor<>p_actor or existing.payload<>p_payload or existing.audience<>p_audience or
    existing.test_installation_id is distinct from p_test_id then raise exception 'CAMPAIGN_CONFLICT'; end if;
end $$;

create function public.push_queue_campaign(p_actor uuid,p_id uuid)
returns void language plpgsql security invoker set search_path='' as $$
declare campaign public.push_campaigns; recipients integer;
begin
  perform 1 from public.admin_members where user_id=p_actor and active;
  if not found then raise exception 'ADMIN_REQUIRED'; end if;
  select * into campaign from public.push_campaigns where id=p_id for update;
  if not found then raise exception 'CAMPAIGN_NOT_FOUND'; end if;
  if campaign.status<>'draft' then return; end if; -- Safe retry after a lost response.
  select count(*) into recipients from public.push_installations where active and expires_at>now()
    and (campaign.audience='all' or id=campaign.test_installation_id);
  if recipients=0 then raise exception 'NO_RECIPIENTS'; end if;
  if recipients>100000 then raise exception 'AUDIENCE_TOO_LARGE'; end if;
  insert into public.push_deliveries(campaign_id,installation_id)
    select p_id,id from public.push_installations where active and expires_at>now()
      and (campaign.audience='all' or id=campaign.test_installation_id);
  update public.push_campaigns set status='queued',queued_at=now(),queued_by=p_actor where id=p_id;
end $$;

create function public.push_claim_deliveries(p_limit integer)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  if p_limit<1 or p_limit>100 then raise exception 'INVALID_INPUT'; end if;
  with candidates as (
    select d.id from public.push_deliveries d join public.push_campaigns c on c.id=d.campaign_id
      join public.push_installations i on i.id=d.installation_id join public.admin_members m on m.user_id=c.queued_by and m.active
    where d.status='pending' and d.next_attempt_at<=now() and i.active and i.expires_at>now()
      and c.status='queued' and c.queued_at>now()-interval '1 hour'
    order by d.id limit p_limit for update of d skip locked
  ), claimed as (
    update public.push_deliveries d set status='sending',token_snapshot=i.token,locale=i.locale,attempted_at=now(),attempts=attempts+1
      from candidates q,public.push_installations i where d.id=q.id and i.id=d.installation_id
      returning d.id,d.token_snapshot,d.locale,d.campaign_id
  ) select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'token',d.token_snapshot,'locale',d.locale,'campaignId',d.campaign_id,'payload',c.payload)),'[]'::jsonb)
      into result from claimed d join public.push_campaigns c on c.id=d.campaign_id;
  return result;
end $$;

create function public.push_record_delivery(p_id bigint,p_status text,p_ticket_id text default null,p_error text default null)
returns void language plpgsql security invoker set search_path='' as $$
declare delivery public.push_deliveries; target_status text;
begin
  select * into delivery from public.push_deliveries where id=p_id for update;
  if not found then return; end if;
  if not ((delivery.status='sending' and p_status in ('pending','ticket','error','unknown')) or
    (delivery.status='ticket' and p_status in ('accepted','error'))) then return; end if;
  if p_status='ticket' and (p_ticket_id is null or p_ticket_id !~ '^[a-zA-Z0-9_-]{1,200}$') then raise exception 'INVALID_INPUT'; end if;
  if p_error='DeviceNotRegistered' then
    update public.push_installations set active=false where id=delivery.installation_id and token=delivery.token_snapshot;
  end if;
  target_status:=case when p_status='pending' and delivery.attempts>=5 then 'error' else p_status end;
  update public.push_deliveries set status=target_status,ticket_id=p_ticket_id,error_code=left(p_error,80),
    next_attempt_at=now()+make_interval(secs=>least(900,30*(2^delivery.attempts)::integer)),
    token_snapshot=case when target_status in ('ticket','sending') then token_snapshot else null end where id=p_id;
end $$;

create function public.push_due_receipts()
returns jsonb language sql security invoker set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',q.id,'ticketId',q.ticket_id)),'[]'::jsonb) from
    (select id,ticket_id from public.push_deliveries where status='ticket' and attempted_at<now()-interval '15 minutes'
       order by attempted_at limit 100) q;
$$;

create function public.push_cleanup()
returns void language plpgsql security invoker set search_path='' as $$
begin
  delete from public.push_installations where expires_at<=now();
  delete from public.push_campaigns where created_at<now()-interval '30 days';
  update public.push_deliveries set status='unknown',error_code='ATTEMPT_INTERRUPTED',token_snapshot=null
    where status='sending' and attempted_at<now()-interval '15 minutes';
  update public.push_deliveries set status='unknown',error_code='RECEIPT_EXPIRED',token_snapshot=null
    where status='ticket' and attempted_at<now()-interval '24 hours';
  update public.push_deliveries d set status='skipped',error_code='NO_LONGER_ELIGIBLE',token_snapshot=null
    from public.push_campaigns c where c.id=d.campaign_id and d.status='pending' and
      (c.queued_at<=now()-interval '1 hour' or not exists(select 1 from public.push_installations i where i.id=d.installation_id and i.active and i.expires_at>now())
       or not exists(select 1 from public.admin_members m where m.user_id=c.queued_by and m.active));
  update public.push_campaigns c set status='complete' where c.status='queued' and
    not exists(select 1 from public.push_deliveries d where d.campaign_id=c.id and d.status in ('pending','sending','ticket'));
end $$;

create function public.push_admin_overview(p_actor uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select 1 from public.admin_members where user_id=p_actor and active) then raise exception 'ADMIN_REQUIRED'; end if;
  select jsonb_build_object('recipients',(select count(*) from public.push_installations where active and expires_at>now()),
    'campaigns',(select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'payload',c.payload,'audience',c.audience,
      'testInstallationId',c.test_installation_id,'status',c.status,'actor',c.actor,'createdAt',c.created_at,'queuedAt',c.queued_at,'queuedBy',c.queued_by,
      'counts',(select jsonb_object_agg(s.status,(select count(*) from public.push_deliveries d where d.campaign_id=c.id and d.status=s.status))
        from unnest(array['pending','sending','ticket','accepted','error','unknown','skipped']) s(status))) order by c.created_at desc),'[]'::jsonb)
      from (select * from public.push_campaigns order by created_at desc limit 20) c)) into result;
  return result;
end $$;

-- Invoker functions and all private rows are callable only through the backend.
do $$ declare fn regprocedure; begin
  foreach fn in array array[
    'public.push_register_installation(uuid,text,text,text,text,uuid)'::regprocedure,
    'public.push_revoke_installation(uuid,text)'::regprocedure,
    'public.push_save_campaign(uuid,uuid,jsonb,text,uuid)'::regprocedure,
    'public.push_queue_campaign(uuid,uuid)'::regprocedure,
    'public.push_claim_deliveries(integer)'::regprocedure,
    'public.push_record_delivery(bigint,text,text,text)'::regprocedure,
    'public.push_due_receipts()'::regprocedure,
    'public.push_cleanup()'::regprocedure,
    'public.push_admin_overview(uuid)'::regprocedure
  ] loop
    execute format('revoke all on function %s from public,anon,authenticated',fn);
    execute format('grant execute on function %s to service_role',fn);
  end loop;
end $$;
commit;
