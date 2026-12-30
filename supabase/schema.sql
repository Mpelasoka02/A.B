-- A.B Hair & Cosmetics - Supabase schema
-- Run this in Supabase SQL Editor

create extension if not exists pgcrypto;

create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null,
  email text not null unique,
  phone text not null default '',
  password_hash text not null,
  role text not null default 'customer' check (role in ('admin', 'customer'))
);

create table if not exists public.sessions (
  token text primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null,
  category text not null default 'Hair',
  price text not null default '',
  image text not null default '',
  description text not null default '',
  note text not null default '',
  featured boolean not null default true
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new','contacted','completed','cancelled')),
  customer_name text not null,
  phone text not null,
  email text not null default '',
  delivery_method text not null default 'Pickup',
  address text not null default '',
  product text not null,
  quantity integer not null default 1,
  size_length text not null default '',
  color text not null default '',
  note text not null default '',
  user_id uuid null references public.users(id) on delete set null
);

-- Adds the order-question columns to databases created before they existed.
alter table public.orders add column if not exists size_length text not null default '';
alter table public.orders add column if not exists color text not null default '';

-- Optional: seed default products (run once)
insert into public.products (name, category, price, image, description, note, featured)
select * from (
  values
    ('Lace Front Wig', 'Wigs', 'TSh 85,000', 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?q=80&w=900&auto=format&fit=crop', 'Lace front wig styled for a natural looking hairline', 'Natural finish', true),
    ('Body Wave Bundles', 'Hair', 'TSh 60,000', 'https://images.unsplash.com/photo-1519699047748-de8e457a634e?q=80&w=900&auto=format&fit=crop', 'Soft body wave hair bundles with full, natural movement', 'Soft & full', true),
    ('Glow Beauty Set', 'Cosmetics', 'TSh 25,000', 'https://images.unsplash.com/photo-1522337660859-02fbefca4702?q=80&w=900&auto=format&fit=crop', 'Everyday makeup and beauty essentials set', 'Everyday glow', true),
    ('Lip & Face Essentials', 'Cosmetics', 'TSh 15,000', 'https://images.unsplash.com/photo-1631214524020-7e18db9a8f92?q=80&w=900&auto=format&fit=crop', 'Lip and face makeup essentials', 'Everyday picks', true)
) as v(name, category, price, image, description, note, featured)
where not exists (select 1 from public.products);

-- RLS: keep tables private (server uses service role key)
alter table public.users enable row level security;
alter table public.sessions enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
