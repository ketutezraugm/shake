-- The marketplace database on Neon, applied once to an empty database: the final state of the former Supabase
-- migrations 0001-0005, without Supabase's own parts (RLS for the anon key, the storage bucket), plus photos.
-- Only the relayer connects; money, sealed limits and deal state stay on the contract.

create table listings (
  id               uuid primary key default gen_random_uuid(),
  seller_account   text not null,
  title            text not null check (octet_length(title) between 1 and 100),
  description      text not null check (octet_length(description) <= 1000),
  category         text not null check (category in ('electronics', 'fashion', 'home', 'vehicles', 'hobbies', 'other')),
  photo_paths      text[] not null default '{}' check (cardinality(photo_paths) <= 4),
  max_rounds       smallint not null check (max_rounds between 1 and 3),
  asking_price     bigint not null check (asking_price > 0),
  status           text not null default 'open' check (status in ('open', 'reserved', 'sold', 'closed')),
  -- The deal that holds the reservation, so a second matching deal never reserves the listing again.
  reserved_deal_id bigint,
  created_at       timestamptz not null default now()
);

create index listings_browse_idx on listings (status, created_at desc);
create index listings_seller_idx on listings (seller_account);

-- One slot is one pre-created on-chain deal that a single buyer can claim.
create table slots (
  id            bigint generated always as identity primary key,
  listing_id    uuid not null references listings (id) on delete cascade,
  deal_id       bigint not null unique,
  link_token    text not null,
  buyer_account text,
  claimed_at    timestamptz,
  unique (listing_id, buyer_account)
);

create index slots_buyer_idx on slots (buyer_account);

create table profiles (
  account_id       text primary key,
  handle           text not null unique check (handle ~ '^[a-z0-9](-?[a-z0-9]){1,31}$'),
  display_name     text not null default '' check (octet_length(display_name) <= 60),
  avatar_url       text,
  bio              text not null default '' check (octet_length(bio) <= 300),
  city             text not null default '' check (octet_length(city) <= 60),
  auth             text not null check (auth in ('email', 'wallet')),
  -- A Google or email login linked to the account; unused while sign-in is wallet only.
  supabase_user_id uuid unique,
  created_at       timestamptz not null default now()
);

create table questions (
  id            bigint generated always as identity primary key,
  listing_id    uuid not null references listings (id) on delete cascade,
  asker_account text not null,
  question      text not null check (octet_length(question) between 1 and 500),
  answer        text check (octet_length(answer) between 1 and 1000),
  answered_at   timestamptz,
  created_at    timestamptz not null default now()
);

create index questions_listing_idx on questions (listing_id, answered_at);

create table messages (
  id             bigint generated always as identity primary key,
  deal_id        bigint not null,
  sender_account text not null,
  body           text not null check (octet_length(body) between 1 and 1000),
  created_at     timestamptz not null default now()
);

create index messages_deal_idx on messages (deal_id, id);

-- Proof of each money step, written only by the relayer after it has checked the transaction on chain.
create table receipts (
  deal_id        bigint not null references slots (deal_id),
  kind           text not null check (kind in ('deposit', 'release')),
  tx_hash        text not null unique,
  signer_account text not null,
  amount_yocto   numeric not null,
  recorded_at    timestamptz not null default now(),
  primary key (deal_id, kind)
);

-- A photo is uploaded once by whoever holds its token, then served by the relayer; it goes with its listing.
create table photos (
  path         text primary key,
  listing_id   uuid not null references listings (id) on delete cascade,
  content_type text not null,
  upload_token text not null,
  data         bytea,
  created_at   timestamptz not null default now()
);

create view listing_cards as
select l.*,
       (select count(*) from slots s where s.listing_id = l.id and s.buyer_account is null)::int as free_slots,
       (select p.handle from profiles p where p.account_id = l.seller_account) as seller_handle
from listings l;

-- Returns the buyer's existing slot or locks a free one; no row means the listing is full.
create function claim_slot(p_listing uuid, p_buyer text)
returns table (deal_id bigint, link_token text)
language plpgsql set search_path = public as $$
declare
  s slots%rowtype;
begin
  select * into s from slots where listing_id = p_listing and buyer_account = p_buyer;
  if found then
    return query select s.deal_id, s.link_token;
    return;
  end if;

  select * into s from slots
   where listing_id = p_listing and buyer_account is null
   order by id limit 1
   for update skip locked;
  if not found then
    return;
  end if;

  update slots set buyer_account = p_buyer, claimed_at = now() where id = s.id;
  return query select s.deal_id, s.link_token;
exception when unique_violation then
  -- The same buyer claimed twice at once; hand back the slot the other call won.
  select * into s from slots where listing_id = p_listing and buyer_account = p_buyer;
  return query select s.deal_id, s.link_token;
end;
$$;
