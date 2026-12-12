-- Adds the owner-scoped Max AI connection used by Settings > Integrations.
-- Derived from Max integrations/stayops/source-adapter.sql (main 86451ef).
-- Safe to apply again: existing connection tokens and receipts are preserved.
-- The owner creates/rotates/revokes keys through their authenticated StayOps session.
create schema if not exists max_stayops_private;
revoke all on schema max_stayops_private from public,anon,authenticated;
create table if not exists max_stayops_private.tokens(owner uuid primary key references auth.users(id) on delete cascade, digest text not null unique);
create table if not exists max_stayops_private.receipts(owner uuid not null references auth.users(id) on delete cascade, request_id uuid not null,
  digest text not null, result jsonb not null, primary key(owner,request_id));
alter table max_stayops_private.tokens enable row level security;
alter table max_stayops_private.receipts enable row level security;
revoke all on all tables in schema max_stayops_private from public,anon,authenticated;
create or replace function public.max_stayops_pair(revoke_access boolean default false) returns text
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); secret text;
begin
  if actor is null then raise exception 'Sign in to the source'; end if;
  if revoke_access then delete from max_stayops_private.tokens where owner=actor; return 'revoked'; end if;
  secret:='mx_'||translate(rtrim(encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'base64'),'='),'+/','-_');
  insert into max_stayops_private.tokens values(actor,encode(sha256(convert_to(secret,'UTF8')),'hex'))
    on conflict(owner) do update set digest=excluded.digest;
  return secret;
end $$;
revoke all on function public.max_stayops_pair(boolean) from public,anon,authenticated;
grant execute on function public.max_stayops_pair(boolean) to authenticated;
create or replace function public.max_stayops_records(credential text,request jsonb,expected_owner uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid; cols text[]; writable text[]; table_name text:=request->>'resource'; projection text; col text;
  fields jsonb:=request->'values'; old jsonb:=request->'previous'; row_data jsonb; result jsonb;
  marker text; assigns text[]:='{}'; receipt max_stayops_private.receipts%rowtype;
  envelope jsonb; key uuid; needle text:=request->>'query';
begin
  if credential is null or credential !~ '^mx_[A-Za-z0-9_-]{43}$' then raise exception 'Access denied' using errcode='42501'; end if;
  select owner into actor from max_stayops_private.tokens where owner=expected_owner and digest=encode(sha256(convert_to(credential,'UTF8')),'hex');
  if actor is null then raise exception 'Access denied' using errcode='42501'; end if;
  envelope:=jsonb_build_object('app','stayops','owner',actor,'version',1);
  if request->>'op'='check' then return envelope; end if;
  case table_name
    when 'properties' then cols:=array['id','name','address','suburb','state','timezone','bedrooms','bathrooms','max_guests']; writable:=array[]::text[];
    when 'bookings' then cols:=array['id','property_id','checkin','checkout','guest_name','guests','platform','status','phone','email','notes']; writable:=array['notes']::text[];
    when 'cleans' then cols:=array['id','property_id','clean_date','guest_name','cleaner','done','cleaner_confirmed','notes']; writable:=array['notes']::text[];
    when 'maintenance' then cols:=array['id','property_id','description','status','contractor','date','cost']; writable:=array['description','contractor','date']::text[];
    when 'inventory' then cols:=array['id','property_id','name','stock','threshold','unit']; writable:=array['stock','threshold','unit']::text[];
    when 'cleaners' then cols:=array['id','name','email','phone','active']; writable:=array[]::text[];
    when 'expenses' then cols:=array['id','property_id','date','merchant','description','category','amount','reconciled','payment_status']; writable:=array[]::text[];
    when 'notes' then cols:=array['id','property_id','content','updated_at']; writable:=array['content']::text[];
    else raise exception 'Unsupported resource';
  end case;
  select string_agg(format('t.%I',c),',') into projection from unnest(cols) c;
  if request->>'op'='read' then
    if length(needle)>160 or length(request->>'after')>100 or length(request->>'id')>100 then raise exception 'Invalid selector'; end if;
    execute format('select coalesce(jsonb_agg(to_jsonb(r) order by r.id::text collate "C"),''[]''::jsonb) from
      (select %s from public.%I t where t.user_id=$1 and ($2 is null or t.id::text=$2)
      and ($3 is null or t.id::text collate "C">$3 collate "C")
      and ($4 is null or strpos(lower(to_jsonb((select x from (select %s) x))::text),lower($4))>0)
      order by t.id::text collate "C" limit 21) r',projection,table_name,projection)
      into row_data using actor,request->>'id',request->>'after',needle;
    marker:=case when jsonb_array_length(row_data)>20 then row_data->19->>'id' end;
    if marker is not null then row_data:=row_data-20; end if;
    return envelope||jsonb_build_object('records',row_data,'next_cursor',marker);
  end if;
  if request->>'op' is distinct from 'edit' or jsonb_typeof(fields) is distinct from 'object' or fields='{}'
    or jsonb_typeof(old) is distinct from 'object' or length(request::text)>12000 then raise exception 'Invalid request'; end if;
  key:=(request->>'request_id')::uuid;
  if key is null then raise exception 'Missing approval reference'; end if;
  marker:=encode(sha256(convert_to(request::text,'UTF8')),'hex');
  perform pg_advisory_xact_lock(hashtextextended(actor::text||key::text,0));
  select * into receipt from max_stayops_private.receipts where owner=actor and request_id=key;
  if found then
    if receipt.digest<>marker then raise exception 'Approval already used'; end if;
    return receipt.result;
  end if;
  -- Only the fixed tables, columns, and owner-filtered row selected above can be accessed.
  execute format('select to_jsonb(r) from (select %s from public.%I t where t.user_id=$1 and t.id::text=$2 for update) r',projection,table_name)
    into row_data using actor,request->>'id';
  if row_data is null then raise exception 'Unknown record'; end if;
  for col in select jsonb_object_keys(fields) loop
    if not col=any(writable) or not (old ? col) then raise exception 'Unsupported field'; end if;
    if row_data->col is distinct from old->col then return envelope||jsonb_build_object('state','conflict'); end if;
    if col in ('category_id','priority','stock','threshold') then
      if jsonb_typeof(fields->col)<>'number' or (fields->>col)!~ '^[0-9]{1,10}$' or (fields->>col)::numeric>2147483647 then raise exception 'Invalid integer'; end if;
    elsif col='is_active' then
      if jsonb_typeof(fields->col)<>'boolean' then raise exception 'Invalid boolean'; end if;
    elsif jsonb_typeof(fields->col)<>'string' or length(trim(fields->>col)) not between 1 and 1500 then raise exception 'Invalid text'; end if;
    assigns:=array_append(assigns,format('%I=edited.%I',col,col));
  end loop;
  assigns:=array_append(assigns,'updated_at=now()');
  execute format('update public.%I t set %s from jsonb_populate_record(null::public.%I,$3) edited
    where t.user_id=$1 and t.id::text=$2 returning (select to_jsonb(v) from (select %s) v)',table_name,array_to_string(assigns,','),table_name,projection)
    into row_data using actor,request->>'id',fields;
  if row_data is null or not row_data @> fields then raise exception 'Source verification failed'; end if;
  result:=envelope||jsonb_build_object('state','completed','fields',fields);
  insert into max_stayops_private.receipts values(actor,key,marker,result);
  return result;
end $$;
revoke all on function public.max_stayops_records(text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.max_stayops_records(text,jsonb,uuid) to anon;

notify pgrst, 'reload schema';
