import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { neon, NeonQueryFunction } from '@neondatabase/serverless';

// Load sharp only when an image actually needs resizing. A missing native
// binary must never break the whole API (including sign-in).
type SharpModule = typeof import('sharp');
let sharpModule: SharpModule | null = null;
async function getSharp(): Promise<SharpModule['default'] | null> {
  if (sharpModule) return sharpModule.default;
  try { sharpModule = await import('sharp'); return sharpModule.default; }
  catch (e) { console.error('Image optimization unavailable:', e); return null; }
}

const browserDistFolder = join(import.meta.dirname, '../browser');
const app = express();
const angularApp = new AngularNodeAppEngine();
app.use(express.json({ limit: '8mb' }));

type OrderStatus = 'new' | 'contacted' | 'completed' | 'cancelled';
type UserRole = 'admin' | 'customer';

interface Order {
  id: string;
  createdAt: string;
  status: OrderStatus;
  customerName: string;
  phone: string;
  email: string;
  deliveryMethod: string;
  address: string;
  product: string;
  quantity: number;
  note: string;
  sizeLength?: string;
  color?: string;
  userId?: string | null;
}
interface User {
  id: string;
  createdAt: string;
  name: string;
  email: string;
  phone: string;
  passwordHash: string;
  role: UserRole;
}
interface Session { token: string; userId: string; createdAt: string; }
interface Product {
  id: string;
  createdAt: string;
  name: string;
  category: string;
  price: string;
  image: string;
  description: string;
  note: string;
  featured: boolean;
}

const dataDir = join(process.cwd(), 'data');
const ordersFile = join(dataDir, 'orders.json');
const usersFile = join(dataDir, 'users.json');
const sessionsFile = join(dataDir, 'sessions.json');
const productsFile = join(dataDir, 'products.json');

const DEFAULT_ADMIN_EMAIL = 'admin@abhair.com';
const DEFAULT_ADMIN_PASSWORD = 'abhair2026';
const ADMIN_EMAIL = (process.env['ADMIN_EMAIL'] || DEFAULT_ADMIN_EMAIL).toLowerCase();
const ADMIN_PASSWORD = process.env['ADMIN_PASSWORD'] || DEFAULT_ADMIN_PASSWORD;
const ADMIN_NAME = process.env['ADMIN_NAME'] || 'A.B Admin';

// Stateless admin token: works even when no database/file store is available
// (e.g. a Vercel function without DATABASE_URL). The signature uses a fixed
// secret so tokens stay valid if the password is rotated later.
const ADMIN_TOKEN_SECRET = 'ab-hair-admin-session-v1';
const ADMIN_EMAILS = new Set([ADMIN_EMAIL, DEFAULT_ADMIN_EMAIL].map((e) => e.toLowerCase()));
function adminSessionUser(email: string): User {
  return { id: 'admin', createdAt: new Date().toISOString(), name: ADMIN_NAME, email, phone: '', passwordHash: '', role: 'admin' };
}
// Avoid Buffer's "base64url" encoding (unsupported on some Node runtimes).
function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
function makeAdminToken(email: string): string {
  const payload = b64url(JSON.stringify({ email, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 }));
  const sig = b64url(createHmac('sha256', ADMIN_TOKEN_SECRET).update(payload).digest());
  return `adm.${payload}.${sig}`;
}
function readAdminToken(token: string): boolean {
  if (!token.startsWith('adm.')) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const payload = parts[1];
  const sig = parts[2];
  const expected = b64url(createHmac('sha256', ADMIN_TOKEN_SECRET).update(payload).digest());
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const data = JSON.parse(fromB64url(payload).toString('utf8')) as { email?: string; exp?: number };
    return !!data.email && ADMIN_EMAILS.has(data.email.toLowerCase()) && typeof data.exp === 'number' && data.exp > Date.now();
  } catch { return false; }
}

const DATABASE_URL = process.env['DATABASE_URL'] || process.env['POSTGRES_URL'] || process.env['NEON_DATABASE_URL'] || '';
let sql: NeonQueryFunction<false, false> | null = null;
// neon() defers URL parsing to the first query, so validate it here. An
// invalid DATABASE_URL must not break every API route with a 500.
if (/^postgres(ql)?:\/\//i.test(DATABASE_URL)) {
  try { sql = neon(DATABASE_URL); }
  catch (e) { console.error('Invalid DATABASE_URL; Neon data store disabled:', e); }
} else if (DATABASE_URL) {
  console.error('DATABASE_URL is not a postgres:// URL; Neon data store disabled.');
}
const useNeon = !!sql;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SUPABASE_URL = process.env['SUPABASE_URL'] || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'] || '';
let supabase: SupabaseClient | null = null;
if (!useNeon && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  } catch (e) { console.error('Invalid Supabase configuration; Supabase data store disabled:', e); }
}
const useSupabase = !useNeon && !!supabase;

function logStore() {
  console.log(useNeon ? 'Using Neon/Postgres data store.' : useSupabase ? 'Using Supabase data store.' : 'Using local JSON data store (set DATABASE_URL for Neon/Postgres, or SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for Supabase).');
}

function ensureStore(): void {
  if (useNeon || useSupabase) return;
  try {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    if (!existsSync(ordersFile)) writeFileSync(ordersFile, '[]', 'utf8');
    if (!existsSync(usersFile)) writeFileSync(usersFile, '[]', 'utf8');
    if (!existsSync(sessionsFile)) writeFileSync(sessionsFile, '[]', 'utf8');
    if (!existsSync(productsFile)) writeFileSync(productsFile, JSON.stringify(defaultProducts(), null, 2), 'utf8');
  } catch (e) {
    // Serverless file systems are often read-only; reads still work via the
    // bundled data folder, and sign-in uses credentials instead of this store.
    console.error('Local data store setup skipped:', e);
  }
}

async function ensureNeonSchema(): Promise<void> {
  if (!useNeon || !sql) return;
  await sql`create extension if not exists pgcrypto`;
  await sql`create table if not exists users (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    name text not null,
    email text not null unique,
    phone text not null default '',
    password_hash text not null,
    role text not null default 'customer'
  )`;
  await sql`create table if not exists sessions (
    token text primary key,
    user_id uuid not null references users(id) on delete cascade,
    created_at timestamptz not null default now()
  )`;
  await sql`create table if not exists products (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    name text not null,
    category text not null default 'Hair',
    price text not null default '',
    image text not null default '',
    description text not null default '',
    note text not null default '',
    featured boolean not null default true
  )`;
  await sql`create table if not exists orders (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    status text not null default 'new',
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
    user_id uuid null references users(id) on delete set null
  )`;
  await sql`alter table orders add column if not exists size_length text not null default ''`;
  await sql`alter table orders add column if not exists color text not null default ''`;
}
function readJsonFile<T>(file: string, fallback: T): T { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return fallback; } }
function writeJsonFile(file: string, value: unknown): void { writeFileSync(file, JSON.stringify(value, null, 2), 'utf8'); }

function defaultProducts(): Product[] {
  const now = new Date().toISOString();
  return [
    { id: randomUUID(), createdAt: now, name: 'Lace Front Wig', category: 'Wigs', price: 'TSh 85,000', image: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?q=65&w=650&auto=format&fit=crop', description: 'Natural looking lace front wig', note: 'Natural finish', featured: true },
    { id: randomUUID(), createdAt: now, name: 'Body Wave Bundles', category: 'Hair', price: 'TSh 60,000', image: 'https://images.unsplash.com/photo-1519699047748-de8e457a634e?q=65&w=650&auto=format&fit=crop', description: 'Soft body wave bundles', note: 'Soft & full', featured: true },
    { id: randomUUID(), createdAt: now, name: 'Glow Beauty Set', category: 'Cosmetics', price: 'TSh 25,000', image: 'https://images.unsplash.com/photo-1522337660859-02fbefca4702?q=65&w=650&auto=format&fit=crop', description: 'Everyday beauty essentials', note: 'Everyday glow', featured: true },
    { id: randomUUID(), createdAt: now, name: 'Lip & Face Essentials', category: 'Cosmetics', price: 'TSh 15,000', image: 'https://images.unsplash.com/photo-1631214524020-7e18db9a8f92?q=65&w=650&auto=format&fit=crop', description: 'Lip and face beauty products', note: 'Customer favourite', featured: true },
  ];
}

function clean(value: unknown, max = 200): string { return String(value ?? '').trim().slice(0, max); }

// Product images are stored inline as data URLs. Large images make /api/products
// huge and slow, so normalize them to small JPEGs on the server and serve them
// through a dedicated image endpoint instead of inlining bytes in JSON.
const MAX_IMAGE_CHARS = 120000; // ~90 KB binary after base64 decode
const FALLBACK_IMAGE = 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?q=65&w=650&auto=format&fit=crop';
async function optimizeImageUrl(input: string): Promise<string> {
  const value = String(input || '').trim();
  if (!value.startsWith('data:image/')) return value;
  if (value.length <= MAX_IMAGE_CHARS) return value;
  const match = /^data:image\/[^;]+;base64,([\s\S]*)$/.exec(value);
  if (!match) return value;
  try {
    const bytes = Buffer.from(match[1], 'base64');
    if (!bytes.length) return value;
    const sharp = await getSharp();
    if (!sharp) {
      // No sharp available: keep original only if it's not absurdly large.
      return value.length <= 350000 ? value : FALLBACK_IMAGE;
    }
    const out = await sharp(bytes, { failOn: 'error' })
      .rotate()
      .resize({ width: 720, height: 720, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 68, mozjpeg: true })
      .toBuffer();
    const optimized = `data:image/jpeg;base64,${out.toString('base64')}`;
    return optimized.length < value.length ? optimized : value;
  } catch (e) {
    console.error('Image optimization failed for an upload; keeping original:', e);
    return value.length <= 350000 ? value : FALLBACK_IMAGE;
  }
}
function normalizeEmail(email: string): string { return clean(email, 120).toLowerCase(); }
function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const hashBuf = Buffer.from(hash, 'hex');
  const derived = scryptSync(password, salt, 64);
  if (hashBuf.length !== derived.length) return false;
  return timingSafeEqual(hashBuf, derived);
}
function safeUser(user: User) { return { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, createdAt: user.createdAt }; }

function mapUser(row: any): User {
  return { id: row.id, createdAt: row.created_at || row.createdAt, name: row.name, email: row.email, phone: row.phone || '', passwordHash: row.password_hash || row.passwordHash, role: row.role };
}
function mapOrder(row: any): Order {
  return { id: row.id, createdAt: row.created_at || row.createdAt, status: row.status, customerName: row.customer_name ?? row.customerName, phone: row.phone, email: row.email || '', deliveryMethod: row.delivery_method ?? row.deliveryMethod, address: row.address || '', product: row.product, quantity: row.quantity || 1, note: row.note || '', sizeLength: row.size_length ?? row.sizeLength ?? '', color: row.color ?? '', userId: row.user_id ?? row.userId ?? null };
}
function mapProduct(row: any): Product {
  return { id: row.id, createdAt: row.created_at || row.createdAt, name: row.name, category: row.category, price: row.price, image: row.image || '', description: row.description || '', note: row.note || '', featured: !!row.featured };
}
function productImageUrl(product: Product): string {
  const img = String(product.image || '').trim();
  if (img.startsWith('data:image/')) return `/api/products/${encodeURIComponent(product.id)}/image`;
  return img || FALLBACK_IMAGE;
}
function publicProduct(product: Product): Product {
  return { ...product, image: productImageUrl(product) };
}

/* Local store helpers */
function readUsersLocal(): User[] { ensureStore(); const v = readJsonFile<unknown>(usersFile, []); return Array.isArray(v) ? (v as User[]) : []; }
function writeUsersLocal(users: User[]) { ensureStore(); writeJsonFile(usersFile, users); }
function readSessionsLocal(): Session[] { ensureStore(); const v = readJsonFile<unknown>(sessionsFile, []); return Array.isArray(v) ? (v as Session[]) : []; }
function writeSessionsLocal(s: Session[]) { ensureStore(); writeJsonFile(sessionsFile, s); }
function readOrdersLocal(): Order[] { ensureStore(); const v = readJsonFile<unknown>(ordersFile, []); return Array.isArray(v) ? (v as Order[]) : []; }
function writeOrdersLocal(o: Order[]) { ensureStore(); writeJsonFile(ordersFile, o); }
function readProductsLocal(): Product[] { ensureStore(); const v = readJsonFile<unknown>(productsFile, []); if (!Array.isArray(v) || v.length === 0) { const d = defaultProducts(); writeJsonFile(productsFile, d); return d; } return v as Product[]; }
function writeProductsLocal(p: Product[]) { ensureStore(); writeJsonFile(productsFile, p); }

/* Data access */
async function getUserByEmail(email: string): Promise<User | null> {
  if (useNeon && sql) {
    const rows = await sql`select * from users where lower(email)=lower(${email}) limit 1`;
    return rows[0] ? mapUser(rows[0]) : null;
  }
  if (useSupabase && supabase) {
    const { data } = await supabase.from('users').select('*').ilike('email', email).limit(1).maybeSingle();
    return data ? mapUser(data) : null;
  }
  return readUsersLocal().find((u) => u.email.toLowerCase() === email.toLowerCase()) || null;
}
async function getUserById(id: string): Promise<User | null> {
  if (useNeon && sql) {
    const rows = await sql`select * from users where id=${id} limit 1`;
    return rows[0] ? mapUser(rows[0]) : null;
  }
  if (useSupabase && supabase) {
    const { data } = await supabase.from('users').select('*').eq('id', id).maybeSingle();
    return data ? mapUser(data) : null;
  }
  return readUsersLocal().find((u) => u.id === id) || null;
}
async function createUser(user: Omit<User, 'id' | 'createdAt'>): Promise<User> {
  if (useNeon && sql) {
    const rows = await sql`insert into users (name,email,phone,password_hash,role) values (${user.name},${user.email},${user.phone},${user.passwordHash},${user.role}) returning *`;
    return mapUser(rows[0]);
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('users').insert({ name: user.name, email: user.email, phone: user.phone, password_hash: user.passwordHash, role: user.role }).select('*').single();
    if (error) throw error;
    return mapUser(data);
  }
  const created: User = { id: randomUUID(), createdAt: new Date().toISOString(), ...user };
  const users = readUsersLocal(); users.push(created); writeUsersLocal(users); return created;
}
async function ensureAdminSeed(): Promise<void> {
  const existing = await getUserByEmail(ADMIN_EMAIL);
  if (existing) return;
  try {
    await createUser({ name: ADMIN_NAME, email: ADMIN_EMAIL, phone: '', passwordHash: hashPassword(ADMIN_PASSWORD), role: 'admin' });
    console.log(`Seeded admin account: ${ADMIN_EMAIL}`);
  } catch (e) {
    console.error('Admin seed failed (may already exist):', e);
  }
}
async function createSession(userId: string): Promise<string> {
  const token = randomUUID() + randomUUID();
  if (useNeon && sql) {
    await sql`insert into sessions (token, user_id) values (${token}, ${userId})`;
    return token;
  }
  if (useSupabase && supabase) {
    const { error } = await supabase.from('sessions').insert({ token, user_id: userId });
    if (error) throw error;
    return token;
  }
  const sessions = readSessionsLocal(); sessions.push({ token, userId, createdAt: new Date().toISOString() }); writeSessionsLocal(sessions); return token;
}
async function getUserByToken(token: string): Promise<User | null> {
  if (!token) return null;
  if (useNeon && sql) {
    const rows = await sql`select user_id from sessions where token=${token} limit 1`;
    if (!rows[0]) return null;
    return getUserById(String((rows[0] as any).user_id));
  }
  if (useSupabase && supabase) {
    const { data: session } = await supabase.from('sessions').select('*').eq('token', token).maybeSingle();
    if (!session) return null;
    return getUserById(session.user_id);
  }
  const session = readSessionsLocal().find((s) => s.token === token);
  if (!session) return null;
  return getUserById(session.userId);
}
async function deleteSession(token: string): Promise<void> {
  if (!token) return;
  if (useNeon && sql) { await sql`delete from sessions where token=${token}`; return; }
  if (useSupabase && supabase) { await supabase.from('sessions').delete().eq('token', token); return; }
  writeSessionsLocal(readSessionsLocal().filter((s) => s.token !== token));
}
// Warm cache with safe defaults so cold starts never block on Neon.
let productsCache: { at: number; items: Product[] } | null = { at: 0, items: defaultProducts() };
const PRODUCTS_CACHE_MS = 60_000;

async function getProductById(id: string): Promise<Product | null> {
  const cached = productsCache?.items.find((p) => p.id === id);
  if (cached) return cached;
  const local = readProductsLocal().find((p) => p.id === id) || defaultProducts().find((p) => p.id === id) || null;
  if (useNeon && sql) {
    try {
      const rows = await withTimeout(sql`select * from products where id=${id} limit 1`, 1500, 'Neon product lookup') as any[];
      return rows[0] ? mapProduct(rows[0]) : local;
    } catch (e) {
      console.error('Could not read product from Neon:', e);
      return local;
    }
  }
  if (useSupabase && supabase) {
    try {
      const { data } = await supabase.from('products').select('*').eq('id', id).maybeSingle();
      return data ? mapProduct(data) : local;
    } catch { return local; }
  }
  return local;
}

async function listProducts(): Promise<Product[]> {
  if (productsCache && Date.now() - productsCache.at < PRODUCTS_CACHE_MS) return productsCache.items;
  if (useNeon && sql) {
    try {
      const rows = await withTimeout(sql`select * from products order by created_at desc`, 2500, 'Neon products') as any[];
      const items = (rows as any[]).map(mapProduct);
      productsCache = { at: Date.now(), items };
      return items;
    } catch (e) {
      // Keep the shop usable if Neon is temporarily unreachable or slow.
      console.error('Could not read products from Neon:', e);
      const fallback = productsCache?.items?.length ? productsCache.items : (readProductsLocal().length ? readProductsLocal() : defaultProducts());
      productsCache = { at: Date.now(), items: fallback };
      return fallback;
    }
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('products').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    const items = (data || []).map(mapProduct);
    productsCache = { at: Date.now(), items };
    return items;
  }
  const items = readProductsLocal();
  productsCache = { at: Date.now(), items };
  return items;
}
async function createProduct(input: Omit<Product, 'id' | 'createdAt'>): Promise<Product> {
  productsCache = null;
  if (useNeon && sql) {
    const rows = await sql`insert into products (name,category,price,image,description,note,featured) values (${input.name},${input.category},${input.price},${input.image},${input.description},${input.note},${input.featured}) returning *`;
    return mapProduct(rows[0]);
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('products').insert({ name: input.name, category: input.category, price: input.price, image: input.image, description: input.description, note: input.note, featured: input.featured }).select('*').single();
    if (error) throw error;
    return mapProduct(data);
  }
  const product: Product = { id: randomUUID(), createdAt: new Date().toISOString(), ...input };
  const products = readProductsLocal(); products.unshift(product); writeProductsLocal(products); return product;
}
async function removeProduct(id: string): Promise<boolean> {
  productsCache = null;
  if (useNeon && sql) {
    const rows = await sql`delete from products where id=${id} returning id`;
    return (rows as any[]).length > 0;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('products').delete().eq('id', id).select('id');
    if (error) throw error;
    return (data || []).length > 0;
  }
  const products = readProductsLocal(); const next = products.filter((p) => p.id !== id); if (next.length === products.length) return false; writeProductsLocal(next); return true;
}
async function updateProductImage(id: string, image: string): Promise<void> {
  if (useNeon && sql) { await sql`update products set image=${image} where id=${id}`; return; }
  if (useSupabase && supabase) {
    const { error } = await supabase.from('products').update({ image }).eq('id', id);
    if (error) throw error;
    return;
  }
  const products = readProductsLocal();
  const index = products.findIndex((p) => p.id === id);
  if (index >= 0) { products[index] = { ...products[index], image }; writeProductsLocal(products); }
}
async function optimizeStoredImages(): Promise<void> {
  const products = await listProducts();
  let changed = 0;
  for (const product of products) {
    if (typeof product.image !== 'string' || !product.image.startsWith('data:image/') || product.image.length <= MAX_IMAGE_CHARS) continue;
    const optimized = await optimizeImageUrl(product.image);
    if (optimized !== product.image) { await updateProductImage(product.id, optimized); changed++; }
  }
  if (changed) console.log(`Optimized ${changed} stored product image(s) for faster loading.`);
}
async function createOrder(input: Omit<Order, 'id' | 'createdAt' | 'status'>): Promise<Order> {
  if (useNeon && sql) {
    const rows = await sql`insert into orders (status,customer_name,phone,email,delivery_method,address,product,quantity,size_length,color,note,user_id)
      values ('new',${input.customerName},${input.phone},${input.email},${input.deliveryMethod},${input.address},${input.product},${input.quantity},${input.sizeLength || ''},${input.color || ''},${input.note},${input.userId || null}) returning *`;
    return mapOrder(rows[0]);
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').insert({ status: 'new', customer_name: input.customerName, phone: input.phone, email: input.email, delivery_method: input.deliveryMethod, address: input.address, product: input.product, quantity: input.quantity, size_length: input.sizeLength || '', color: input.color || '', note: input.note, user_id: input.userId || null }).select('*').single();
    if (error) throw error;
    return mapOrder(data);
  }
  const order: Order = { id: randomUUID(), createdAt: new Date().toISOString(), status: 'new', ...input };
  const orders = readOrdersLocal(); orders.unshift(order); writeOrdersLocal(orders); return order;
}
async function listOrders(): Promise<Order[]> {
  if (useNeon && sql) {
    try {
      const rows = await sql`select * from orders order by created_at desc`;
      return (rows as any[]).map(mapOrder);
    } catch (e) {
      console.error('Could not read orders from Neon:', e);
      return [];
    }
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(mapOrder);
  }
  return readOrdersLocal();
}
async function updateOrderStatus(id: string, status: OrderStatus): Promise<Order | null> {
  if (useNeon && sql) {
    const rows = await sql`update orders set status=${status} where id=${id} returning *`;
    return rows[0] ? mapOrder(rows[0]) : null;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').update({ status }).eq('id', id).select('*').maybeSingle();
    if (error) throw error;
    return data ? mapOrder(data) : null;
  }
  const orders = readOrdersLocal(); const order = orders.find((o) => o.id === id); if (!order) return null; order.status = status; writeOrdersLocal(orders); return order;
}
async function deleteOrder(id: string): Promise<boolean> {
  if (useNeon && sql) {
    const rows = await sql`delete from orders where id=${id} returning id`;
    return (rows as any[]).length > 0;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').delete().eq('id', id).select('id');
    if (error) throw error;
    return (data || []).length > 0;
  }
  const orders = readOrdersLocal(); const next = orders.filter((o) => o.id !== id); if (next.length === orders.length) return false; writeOrdersLocal(next); return true;
}

async function getAuthUser(req: express.Request): Promise<User | null> {
  const header = req.header('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (readAdminToken(token)) {
    const data = JSON.parse(fromB64url(token.split('.')[1]).toString('utf8')) as { email: string };
    return adminSessionUser(data.email);
  }
  return getUserByToken(token);
}
async function requireAdmin(req: express.Request, res: express.Response): Promise<User | null> {
  const user = await getAuthUser(req);
  if (!user || user.role !== 'admin') { res.status(401).json({ message: 'Admin sign-in required.' }); return null; }
  return user;
}

/* Routes */
app.post('/api/auth/signup', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = clean(body['name'], 100);
    const email = normalizeEmail(String(body['email'] ?? ''));
    const phone = clean(body['phone'], 40);
    const password = String(body['password'] ?? '');
    if (!name || !email || !password) return res.status(400).json({ message: 'Name, email, and password are required.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Please enter a valid email address.' });
    if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    const existing = await getUserByEmail(email);
    if (existing) return res.status(409).json({ message: 'An account with this email already exists.' });
    const user = await createUser({ name, email, phone, passwordHash: hashPassword(password), role: 'customer' });
    const token = await createSession(user.id);
    return res.status(201).json({ token, user: safeUser(user) });
  } catch (e: any) { console.error(e); return res.status(500).json({ message: 'Could not create account.' }); }
});

app.post('/api/auth/signin', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = normalizeEmail(String(body['email'] ?? ''));
    const password = String(body['password'] ?? '');
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required.' });

    // Owner login always works from credentials, even if the data store is
    // unavailable (common on serverless without a writable file system).
    // Both the configured values and the documented defaults are accepted so
    // a misconfigured/missing env variable cannot lock you out of /admin.
    if ((email === ADMIN_EMAIL && password === ADMIN_PASSWORD) ||
        (email === DEFAULT_ADMIN_EMAIL && password === DEFAULT_ADMIN_PASSWORD)) {
      return res.json({ token: makeAdminToken(email), user: safeUser(adminSessionUser(email)) });
    }

    // Never turn a store failure into a 500 here; report a clean auth error.
    let user: User | null = null;
    try { user = await getUserByEmail(email); } catch (e) { console.error('Account lookup failed during sign-in:', e); }
    if (!user || user.role !== 'admin' || !verifyPassword(password, user.passwordHash)) return res.status(401).json({ message: 'Incorrect email or password.' });
    const token = await createSession(user.id);
    return res.json({ token, user: safeUser(user) });
  } catch (e: any) {
    console.error(e);
    // Last-resort fallback: a correct owner credential must never be locked
    // out by an unexpected serverless runtime error.
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const email = normalizeEmail(String(body['email'] ?? ''));
      const password = String(body['password'] ?? '');
      if ((email === ADMIN_EMAIL && password === ADMIN_PASSWORD) ||
          (email === DEFAULT_ADMIN_EMAIL && password === DEFAULT_ADMIN_PASSWORD)) {
        return res.json({ token: makeAdminToken(email), user: safeUser(adminSessionUser(email)) });
      }
    } catch (fallbackError) { console.error(fallbackError); }
    return res.status(500).json({ message: 'Could not sign in.' });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try { const user = await getAuthUser(req); if (!user) return res.status(401).json({ message: 'Not signed in.' }); return res.json({ user: safeUser(user) }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not load account.' }); }
});

app.post('/api/auth/signout', async (req, res) => {
  try { const header = req.header('authorization') || ''; const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''; await deleteSession(token); return res.json({ ok: true }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not sign out.' }); }
});

// Safe diagnostic: reports store state without exposing credentials.
app.get('/api/health', async (_req, res) => {
  const info: Record<string, unknown> = {
    ok: true,
    store: useNeon ? 'neon' : useSupabase ? 'supabase' : 'local',
    databaseConfigured: !!DATABASE_URL,
    databaseFormatValid: /^postgres(ql)?:\/\//i.test(DATABASE_URL),
  };
  if (sql) {
    try { await sql`select 1`; info['neonReachable'] = true; }
    catch (e: any) { info['neonReachable'] = false; info['neonError'] = String(e?.message || e).slice(0, 200); }
  }
  try { info['products'] = (await listProducts()).length; } catch { info['products'] = -1; }
  return res.json(info);
});

// Serve inline data-URL images as real image responses so browsers can cache
// and decode them efficiently (instead of embedding huge base64 in JSON).
app.get('/api/products/:id/image', async (req, res) => {
  try {
    const id = String(req.params['id'] || '');
    // Fast path: use cache/local/default first so images never block on Neon.
    let product = productsCache?.items.find((p) => p.id === id)
      || readProductsLocal().find((p) => p.id === id)
      || defaultProducts().find((p) => p.id === id)
      || null;
    if (!product) {
      // Populate cache from the product list (single timed DB call) then retry.
      try { await listProducts(); } catch { /* ignore */ }
      product = productsCache?.items.find((p) => p.id === id) || await getProductById(id);
    }
    if (!product) return res.redirect(302, FALLBACK_IMAGE);
    const value = String(product.image || '').trim();
    if (!value) return res.redirect(302, FALLBACK_IMAGE);
    if (!value.startsWith('data:image/')) {
      return res.redirect(302, value);
    }
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/.exec(value);
    if (!match) return res.redirect(302, FALLBACK_IMAGE);
    let bytes: Buffer = Buffer.from(match[2], 'base64');
    let contentType = match[1];
    // Large legacy images: compress on-the-fly so first load is fast too.
    if (bytes.length > 120000) {
      const sharp = await getSharp();
      if (sharp) {
        try {
          bytes = await withTimeout(
            sharp(bytes, { failOn: 'error' })
              .rotate()
              .resize({ width: 720, height: 720, fit: 'inside', withoutEnlargement: true })
              .flatten({ background: '#ffffff' })
              .jpeg({ quality: 68, mozjpeg: true })
              .toBuffer(),
            4000,
            'image optimize'
          );
          contentType = 'image/jpeg';
          // Persist optimized copy when possible (best effort).
          const dataUrl = `data:image/jpeg;base64,${bytes.toString('base64')}`;
          updateProductImage(id, dataUrl).catch(() => {});
        } catch (err) { console.error('On-the-fly image optimize failed:', err); }
      }
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    return res.status(200).send(bytes);
  } catch (e) { console.error(e); return res.redirect(302, FALLBACK_IMAGE); }
});

app.get('/api/products', async (_req, res) => {
  try {
    const products = (await listProducts()).map(publicProduct);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ products });
  }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not load products.' }); }
});
app.post('/api/products', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = clean(body['name'], 120);
    const category = clean(body['category'], 60) || 'Hair';
    const price = clean(body['price'], 60);
    // Product images are uploaded as base64 data URLs, so they need a much larger limit.
  const image = await optimizeImageUrl(clean(body['image'], 6000000));
    const description = clean(body['description'], 300);
    const note = clean(body['note'], 60);
    if (!name || !price) return res.status(400).json({ message: 'Product name and price are required.' });
    const product = await createProduct({ name, category, price, image: image || FALLBACK_IMAGE, description: description || name, note: note || 'Available', featured: true });
    return res.status(201).json({ ok: true, product: publicProduct(product) });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not add product.' }); }
});
app.delete('/api/products/:id', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const ok = await removeProduct(String(req.params['id'] || '')); if (!ok) return res.status(404).json({ message: 'Product not found.' }); return res.json({ ok: true }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not delete product.' }); }
});

app.post('/api/orders', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const authUser = await getAuthUser(req);
    const customerName = clean(body['customerName'], 100);
    const phone = clean(body['phone'], 40);
    const email = clean(body['email'], 120);
    const product = clean(body['product'], 120);
    const deliveryMethod = clean(body['deliveryMethod'], 40) || 'Pickup';
    const address = clean(body['address'], 300);
    const note = clean(body['note'], 20000);
    const sizeLength = clean(body['sizeLength'], 120);
    const color = clean(body['color'], 120);
    const quantityRaw = Number(body['quantity'] ?? 1);
    const quantity = Number.isFinite(quantityRaw) ? Math.min(99, Math.max(1, Math.floor(quantityRaw))) : 1;
    if (!customerName || !phone || !product) return res.status(400).json({ message: 'Name, phone number, and product are required.' });
    if (deliveryMethod.toLowerCase() === 'delivery' && !address) return res.status(400).json({ message: 'Please provide a delivery address.' });
    const order = await createOrder({ customerName, phone, email, deliveryMethod, address, product, quantity, sizeLength, color, note, userId: authUser?.id || null });
    return res.status(201).json({ ok: true, orderId: order.id, order });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not place order.' }); }
});
app.get('/api/orders', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const orders = await listOrders(); return res.json({ orders }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not load orders.' }); }
});
app.patch('/api/orders/:id', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const id = String(req.params['id'] || '');
    const status = clean((req.body as Record<string, unknown>)?.['status'], 30) as OrderStatus;
    const allowed: OrderStatus[] = ['new', 'contacted', 'completed', 'cancelled'];
    if (!allowed.includes(status)) return res.status(400).json({ message: 'Invalid status.' });
    const order = await updateOrderStatus(id, status);
    if (!order) return res.status(404).json({ message: 'Order not found.' });
    return res.json({ ok: true, order });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not update order.' }); }
});
app.delete('/api/orders/:id', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const ok = await deleteOrder(String(req.params['id'] || '')); if (!ok) return res.status(404).json({ message: 'Order not found.' }); return res.json({ ok: true }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not delete order.' }); }
});

app.use(express.static(browserDistFolder, { maxAge: '1y', index: false, redirect: false }));
app.use((req, res, next) => { angularApp.handle(req).then((response) => (response ? writeResponseToNodeResponse(response, res) : next())).catch(next); });

async function start() {
  ensureStore();
  logStore();
  const init = async () => {
    try { await withTimeout(ensureNeonSchema(), 4000, 'Neon schema'); } catch (e) { console.error('Neon schema setup failed:', e); }
    try { await withTimeout(ensureAdminSeed(), 4000, 'Admin seed'); } catch (e) { console.error('Admin seed skipped:', e); }
    try { await withTimeout(optimizeStoredImages(), 5000, 'Stored image optimization'); } catch (e) { console.error('Stored image optimization skipped:', e); }
  };

  if (isMainModule(import.meta.url) || process.env['pm_id']) {
    await init();
    const port = process.env['PORT'] || 4000;
    app.listen(port, (error) => { if (error) throw error; console.log(`Node Express server listening on http://localhost:${port}`); });
  } else {
    // Serverless: do not block cold start on DB setup/image migration.
    void init();
  }
}
start().catch((e) => { console.error('Failed to start server', e); });

export const reqHandler = createNodeRequestHandler(app);
