import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { neon, NeonQueryFunction } from '@neondatabase/serverless';
import { S3Client, HeadBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { configureWebPush, getVapidPublicKey, isWebPushConfigured, sendWebPush } from './server/webpush';

// Load sharp only when an image actually needs resizing. A missing native
// binary must never break the whole API (including sign-in).
type SharpModule = typeof import('sharp');
let sharpModule: SharpModule | null = null;
async function getSharp(): Promise<SharpModule['default'] | null> {
  if (sharpModule) return sharpModule.default;
  try { sharpModule = await import('sharp'); return sharpModule.default; }
  catch (e) { console.error('Image optimization unavailable:', e); return null; }
}

const serverDir = typeof import.meta.dirname === 'string'
  ? import.meta.dirname
  : typeof import.meta.url === 'string'
    ? dirname(fileURLToPath(import.meta.url))
    : '';
const browserDistFolder = serverDir ? join(serverDir, '../browser') : '';
// Cloudflare Workers' nodejs_compat does not implement node:tty, which some
// bundled Node dependencies probe at import time. Provide a safe no-op module.
try {
  const Module = (await import('node:module')).default as any;
  const origLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'node:tty' || request === 'tty') {
      return { isatty: () => false, default: { isatty: () => false } };
    }
    return origLoad.apply(this, [request, parent, isMain]);
  };
} catch {}

const app = express();
const angularApp = new AngularNodeAppEngine();
app.use(express.json({ limit: '8mb' }));

type OrderStatus = 'new' | 'contacted' | 'completed' | 'delivered' | 'cancelled';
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
  deletedAt?: string | null;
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
  discountPrice: string;
  image: string;
  description: string;
  note: string;
  featured: boolean;
  available: boolean;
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
// Hardcoded default credentials are only a local-dev convenience. Once a real
// ADMIN_PASSWORD secret is configured on Cloudflare, they must not be accepted.
const allowDefaultAdmin = !process.env['ADMIN_PASSWORD'] || process.env['ADMIN_PASSWORD'] === DEFAULT_ADMIN_PASSWORD;

// Stateless admin token: works even when no database/file store is available
// (e.g. a Vercel function without DATABASE_URL). The HMAC key is derived from
// server-side secrets so tokens cannot be forged from this public source code.
const ADMIN_EMAILS = new Set([ADMIN_EMAIL, DEFAULT_ADMIN_EMAIL].map((e) => e.toLowerCase()));
function adminTokenKey(): string {
  return process.env['ADMIN_TOKEN_SECRET']
    || `${process.env['ADMIN_PASSWORD'] || DEFAULT_ADMIN_PASSWORD}:${process.env['DATABASE_URL'] || process.env['POSTGRES_URL'] || process.env['NEON_DATABASE_URL'] || ''}:ab-hair-admin-session-v2`;
}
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
  const payload = b64url(JSON.stringify({ email, jti: randomBytes(16).toString('hex'), exp: Date.now() + 24 * 60 * 60 * 1000 }));
  const sig = b64url(createHmac('sha256', adminTokenKey()).update(payload).digest());
  return `adm.${payload}.${sig}`;
}
function readAdminToken(token: string): boolean {
  if (!token.startsWith('adm.')) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const payload = parts[1];
  const sig = parts[2];
  const expected = b64url(createHmac('sha256', adminTokenKey()).update(payload).digest());
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const data = JSON.parse(fromB64url(payload).toString('utf8')) as { email?: string; exp?: number };
    return !!data.email && ADMIN_EMAILS.has(data.email.toLowerCase()) && typeof data.exp === 'number' && data.exp > Date.now();
  } catch { return false; }
}

const DATABASE_URL = process.env['DATABASE_URL'] || process.env['POSTGRES_URL'] || process.env['NEON_DATABASE_URL'] || '';

// Neon service env vars (provisioned by `neon deploy` / pulled into .env.local)
const NEON_BRANCH = process.env['NEON_BRANCH'] || '';
const NEON_FUNCTION_HOST_SUFFIX = process.env['NEON_FUNCTION_HOST_SUFFIX'] || '';
const NEON_REALTIME_URL = process.env['NEON_REALTIME_URL'] || '';
const NEON_REALTIME_SECRET = process.env['NEON_REALTIME_SECRET'] || '';
const NEON_AI_GATEWAY_TOKEN = process.env['NEON_AI_GATEWAY_TOKEN'] || '';
const NEON_AI_GATEWAY_BASE_URL = process.env['NEON_AI_GATEWAY_BASE_URL'] || '';
const AWS_ACCESS_KEY_ID = process.env['AWS_ACCESS_KEY_ID'] || '';
const AWS_SECRET_ACCESS_KEY = process.env['AWS_SECRET_ACCESS_KEY'] || '';
const AWS_ENDPOINT_URL_S3 = process.env['AWS_ENDPOINT_URL_S3'] || '';
const AWS_REGION = process.env['AWS_REGION'] || 'us-east-2';
const NEON_UPLOADS_BUCKET = process.env['NEON_UPLOADS_BUCKET'] || 'uploads';

// Automatic post-order WhatsApp confirmation via Meta WhatsApp Cloud API.
// WhatsApp confirmation is sent to the customer's WhatsApp number (Meta Cloud API).
// number supplied by the customer when placing the order.
const WHATSAPP_ACCESS_TOKEN = process.env['WHATSAPP_ACCESS_TOKEN'] || '';
const WHATSAPP_PHONE_NUMBER_ID = process.env['WHATSAPP_PHONE_NUMBER_ID'] || '';
const WHATSAPP_API_VERSION = process.env['WHATSAPP_API_VERSION'] || 'v21.0';
const WHATSAPP_TEMPLATE_NAME = process.env['WHATSAPP_TEMPLATE_NAME'] || '';
const WHATSAPP_TEMPLATE_LANGUAGE = process.env['WHATSAPP_TEMPLATE_LANGUAGE'] || 'en';
const WHATSAPP_BUSINESS_NUMBER = process.env['WHATSAPP_BUSINESS_NUMBER'] || '';

const RESEND_API_KEY = process.env['RESEND_API_KEY'] || '';
const EMAIL_FROM = process.env['EMAIL_FROM'] || 'A.B Hair & Cosmetics <onboarding@resend.dev>';
const OWNER_NOTIFY_EMAIL = process.env['OWNER_NOTIFY_EMAIL'] || process.env['ADMIN_EMAIL'] || '';

const VAPID_PUBLIC_KEY = process.env['VAPID_PUBLIC_KEY'] || '';
const VAPID_PRIVATE_KEY = process.env['VAPID_PRIVATE_KEY'] || '';
const VAPID_SUBJECT = process.env['VAPID_SUBJECT'] || 'mailto:admin@abhairandcosmetics.co.tz';

const webPushConfigured = configureWebPush(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

function escHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function emailRecipients(value: string): string[] {
  return value.split(',').map((v) => v.trim()).filter(Boolean);
}

async function sendResendEmail(to: string[], subject: string, html: string): Promise<'sent' | 'skipped' | 'failed'> {
  if (!RESEND_API_KEY) return 'skipped';
  const recipients = to.filter(Boolean);
  if (!recipients.length) return 'skipped';
  try {
    const res = await withTimeout(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: EMAIL_FROM, to: recipients, subject, html }),
    }), 8000, 'Resend email');
    if (!res.ok) {
      console.error('Resend email failed:', res.status, (await res.text()).slice(0, 300));
      return 'failed';
    }
    return 'sent';
  } catch (e: any) {
    console.error('Resend email error:', String(e?.message || e).slice(0, 200));
    return 'failed';
  }
}

function orderRef(order: Order): string {
  return `AB-${String(order.id || '').slice(0, 8).toUpperCase()}`;
}

function parseInternalCart(note: string): { items: Array<{ name: string; qty: number; price: string; lineTotal: number }>; subtotal: number; payment: string; plainNote: string } {
  const raw = String(note || '').trim();
  if (!raw) return { items: [], subtotal: 0, payment: '', plainNote: '' };
  if (raw.startsWith('{')) {
    try {
      const cart = JSON.parse(raw)?.ab_cart;
      if (cart && Array.isArray(cart.items)) {
        const items = cart.items.map((it: any) => {
          const qty = Math.max(1, Number(it?.qty) || 1);
          const price = String(it?.price || '');
          const unit = Number(String(price).replace(/[^0-9.]/g, '')) || 0;
          return {
            name: String(it?.name || ''),
            qty,
            price,
            lineTotal: Number(it?.lineTotal) || unit * qty,
          };
        }).filter((it: any) => it.name);
        return {
          items,
          subtotal: Number(cart.subtotal) || items.reduce((s: number, it: any) => s + it.lineTotal, 0),
          payment: String(cart.payment || ''),
          plainNote: '',
        };
      }
    } catch {
      // Not valid JSON — treat as a plain-text note below.
    }
    return { items: [], subtotal: 0, payment: '', plainNote: '' };
  }
  return { items: [], subtotal: 0, payment: '', plainNote: raw };
}

function formatOrderEmail(order: Order, heading: string, intro: string): string {
  const ref = orderRef(order);
  const cart = parseInternalCart(order.note);
  const rows: Array<[string, string]> = [
    ['Order ref', ref],
    ['Customer', order.customerName],
    ['Phone', formatOrderPhone(order.phone) || order.phone],
    ['Email', order.email || '-'],
    ['Product', order.product],
    ['Quantity', String(order.quantity || 1)],
    ['Delivery', order.deliveryMethod || 'Pickup'],
    ['Address', order.address || '-'],
    ['Status', order.status],
  ];
  if (cart.payment) rows.push(['Payment', cart.payment]);
  if (cart.plainNote) rows.push(['Note', cart.plainNote]);
  const table = rows.map(([k, v]) => `<tr><td style="padding:6px 10px;border:1px solid #eee;color:#666;">${escHtml(k)}</td><td style="padding:6px 10px;border:1px solid #eee;color:#111;">${escHtml(v)}</td></tr>`).join('');
  const itemsHtml = cart.items.length > 0
    ? `<h3 style="margin:20px 0 8px;font-size:15px;color:#111">Order items</h3>
       <table style="border-collapse:collapse;width:100%;font-size:14px">
         <tr><th style="padding:6px 10px;border:1px solid #eee;text-align:left;color:#666;">Item</th><th style="padding:6px 10px;border:1px solid #eee;text-align:right;color:#666;">Qty</th><th style="padding:6px 10px;border:1px solid #eee;text-align:right;color:#666;">Total</th></tr>
         ${cart.items.map((it) => `<tr><td style="padding:6px 10px;border:1px solid #eee;color:#111;">${escHtml(it.name)}</td><td style="padding:6px 10px;border:1px solid #eee;text-align:right;color:#111;">${it.qty}</td><td style="padding:6px 10px;border:1px solid #eee;text-align:right;color:#111;">${it.lineTotal ? `TSh ${it.lineTotal.toLocaleString('en-US')}` : '-'}</td></tr>`).join('')}
         ${cart.subtotal ? `<tr><td colspan="2" style="padding:8px 10px;border:1px solid #eee;text-align:right;font-weight:700;color:#111;">Order total</td><td style="padding:8px 10px;border:1px solid #eee;text-align:right;font-weight:700;color:#111;">TSh ${cart.subtotal.toLocaleString('en-US')}</td></tr>` : ''}
       </table>`
    : '';
  return `<div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#222">
    <h2 style="margin:0 0 8px;color:#111">${escHtml(heading)}</h2>
    <p style="margin:0 0 16px;line-height:1.6">${escHtml(intro)}</p>
    <table style="border-collapse:collapse;width:100%;font-size:14px">${table}</table>
    ${itemsHtml}
    <p style="margin:16px 0 0;line-height:1.6;color:#555">A.B Hair & Cosmetics will contact you on your WhatsApp number for confirmation/payment details. Online payment methods are coming soon.</p>
  </div>`;
}

async function notifyOwnerOrderEmail(order: Order): Promise<'sent' | 'skipped' | 'failed'> {
  const to = emailRecipients(OWNER_NOTIFY_EMAIL);
  if (!to.length) return 'skipped';
  const ref = orderRef(order);
  const subject = `New order ${ref} - ${order.customerName}`;
  const html = formatOrderEmail(order, `New order ${ref}`, `A new order has been placed and needs attention.`);
  return sendResendEmail(to, subject, html);
}

async function sendCustomerOrderEmail(order: Order, subject: string, intro: string): Promise<'sent' | 'skipped' | 'failed'> {
  const to = emailRecipients(order.email || '');
  if (!to.length) return 'skipped';
  const html = formatOrderEmail(order, subject, intro);
  return sendResendEmail(to, subject, html);
}

async function notifyOrderEmails(order: Order): Promise<{ owner: string; customer: string }> {
  const owner = await notifyOwnerOrderEmail(order);
  const customer = await sendCustomerOrderEmail(order, `Order received (${orderRef(order)})`, `Thank you ${order.customerName}. We received your order. We will contact you on ${formatOrderPhone(order.phone) || order.phone} (WhatsApp/call) to confirm your order and delivery/payment details.`);
  return { owner, customer };
}

async function notifyOrderStatusEmail(order: Order): Promise<'sent' | 'skipped' | 'failed'> {
  const ref = orderRef(order);
  const map: Record<OrderStatus, { subject: string; intro: string } | null> = {
    new: null,
    contacted: { subject: `Order update ${ref}`, intro: `We have contacted you about your order ${ref}. If you need help, reply to this email or contact A.B Hair & Cosmetics on WhatsApp.` },
    completed: { subject: `Order completed ${ref}`, intro: `Your order ${ref} is completed/ready. Thank you for shopping with A.B Hair & Cosmetics.` },
    delivered: { subject: `Order delivered ${ref}`, intro: `Your order ${ref} has been delivered/received. Thank you for shopping with A.B Hair & Cosmetics.` },
    cancelled: { subject: `Order cancelled ${ref}`, intro: `Your order ${ref} has been cancelled. Please contact A.B Hair & Cosmetics if this was a mistake.` },
  };
  const msg = map[order.status];
  if (!msg) return 'skipped';
  return sendCustomerOrderEmail(order, msg.subject, msg.intro);
}

type PushSubscriptionRow = { endpoint: string; p256dh: string; auth: string };

async function savePushSubscription(sub: any, userId?: string | null): Promise<void> {
  const endpoint = clean(sub?.endpoint, 1000);
  const p256dh = clean(sub?.keys?.p256dh, 500);
  const auth = clean(sub?.keys?.auth, 500);
  if (!endpoint || !p256dh || !auth) throw new Error('Invalid push subscription.');
  // Stateless admin sessions use the non-UUID id "admin"; user_id is a UUID FK.
  const ownerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(userId || ''))
    ? String(userId)
    : null;
  if (useNeon && sql) {
    await sql`insert into push_subscriptions (endpoint, p256dh, auth, user_id)
      values (${endpoint}, ${p256dh}, ${auth}, ${ownerId})
      on conflict (endpoint) do update set p256dh=excluded.p256dh, auth=excluded.auth, user_id=excluded.user_id`;
    return;
  }
  const file = join(dataDir, 'push-subscriptions.json');
  const list = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8') || '[]') : []) as any[];
  const next = list.filter((x) => x?.endpoint !== endpoint);
  next.unshift({ endpoint, p256dh, auth, userId: ownerId, createdAt: new Date().toISOString() });
  writeFileSync(file, JSON.stringify(next, null, 2));
}

async function listPushSubscriptions(): Promise<PushSubscriptionRow[]> {
  if (useNeon && sql) {
    const rows = await sql`select endpoint, p256dh, auth from push_subscriptions` as any[];
    return rows.map((r) => ({ endpoint: String(r.endpoint || ''), p256dh: String(r.p256dh || ''), auth: String(r.auth || '') })).filter(r => r.endpoint && r.p256dh && r.auth);
  }
  const file = join(dataDir, 'push-subscriptions.json');
  const list = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8') || '[]') : []) as any[];
  return list.map((r) => ({ endpoint: String(r.endpoint || ''), p256dh: String(r.p256dh || ''), auth: String(r.auth || '') })).filter(r => r.endpoint && r.p256dh && r.auth);
}

async function removePushSubscription(endpoint: string): Promise<void> {
  if (!endpoint) return;
  if (useNeon && sql) { await sql`delete from push_subscriptions where endpoint=${endpoint}`; return; }
  const file = join(dataDir, 'push-subscriptions.json');
  const list = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8') || '[]') : []) as any[];
  writeFileSync(file, JSON.stringify(list.filter((x) => x?.endpoint !== endpoint), null, 2));
}

async function sendAdminPush(title: string, body: string, url = '/admin'): Promise<{ sent: number; failed: number; configured: boolean; status?: number; error?: string }> {
  if (!webPushConfigured) return { sent: 0, failed: 0, configured: false };
  const subs = await listPushSubscriptions();
  if (!subs.length) return { sent: 0, failed: 0, configured: true };
  const payload = JSON.stringify({ title, body, url });
  let sent = 0; let failed = 0; let status: number | undefined; let lastError = '';
  await Promise.all(subs.map(async (sub) => {
    try {
      await sendWebPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
      sent++;
    } catch (e: any) {
      failed++;
      status = e?.statusCode || e?.status;
      lastError = String(e?.message || e).slice(0, 200);
      if (status === 404 || status === 410) {
        try { await removePushSubscription(sub.endpoint); } catch {}
      } else {
        console.error('Push send failed:', status, String(e?.body || e?.message || e).slice(0, 200));
      }
    }
  }));
  return { sent, failed, configured: true, status, error: lastError };
}

async function notifyAdminNewOrderPush(order: Order): Promise<{ sent: number; failed: number; configured: boolean } | { skipped: true; configured: boolean }> {
  if (!webPushConfigured) return { skipped: true, configured: false };
  const ref = orderRef(order);
  return sendAdminPush('New order received', `${ref} • ${order.customerName} • ${order.product} x${order.quantity}`, '/admin');
}


function normalizePhoneDigits(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  // Tanzanian local format (0716974357 or 716974357) -> 255716974357
  if (digits.startsWith('0') && digits.length === 10) return '255' + digits.slice(1);
  if (digits.startsWith('255') && digits.length === 12) return digits;
  if (digits.length === 9 && !digits.startsWith('0')) return '255' + digits;
  // International numbers, never a local number missing its country code.
  if (digits.length >= 9 && digits.length <= 15 && !digits.startsWith('0')) return digits;
  return '';
}

function formatOrderPhone(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  return digits ? `+${digits}` : '';
}

function normalizeCustomerPhone(raw: string): string {
  return normalizePhoneDigits(raw);
}

async function notifyOrderOnWhatsApp(order: Order): Promise<'sent' | 'skipped' | 'failed'> {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) return 'skipped';
  const to = normalizeCustomerPhone(order.phone);
  if (!to) { console.error('WhatsApp order notification skipped: invalid customer phone.'); return 'skipped'; }

  const ref = `AB-${order.id.slice(0, 8).toUpperCase()}`;
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    to,
    ...(WHATSAPP_TEMPLATE_NAME
      ? {
          type: 'template',
          template: {
            name: WHATSAPP_TEMPLATE_NAME,
            language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
            components: [{
              type: 'body',
              parameters: [
                { type: 'text', text: order.customerName },
                { type: 'text', text: ref },
                { type: 'text', text: order.product },
              ],
            }],
          },
        }
      : {
          type: 'text',
          text: `Hello ${order.customerName}, we received your A.B Hair & Cosmetics order (${ref}): ${order.product} x${order.quantity}. We will contact you on this WhatsApp number shortly to confirm your order and payment details. Online payment methods coming soon.`,
        }),
  };

  try {
    const res = await withTimeout(fetch(`https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), 8000, 'WhatsApp order notification');
    if (!res.ok) {
      console.error('WhatsApp order notification failed:', res.status, (await res.text()).slice(0, 300));
      return 'failed';
    }
    return 'sent';
  } catch (e: any) {
    console.error('WhatsApp order notification error:', String(e?.message || e).slice(0, 200));
    return 'failed';
  }
}

let s3: S3Client | null = null;
if (AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY && AWS_ENDPOINT_URL_S3) {
  try {
    s3 = new S3Client({
      region: AWS_REGION,
      endpoint: AWS_ENDPOINT_URL_S3,
      credentials: { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY },
      forcePathStyle: true,
    });
  } catch (e) { console.error('Neon Object Storage client init failed:', e); }
}
const useNeonStorage = !!s3;

async function neonStorageCheck(): Promise<{ ok: boolean; message: string }> {
  if (!s3) return { ok: false, message: 'Object Storage not configured.' };
  const key = `healthchecks/${Date.now()}-${randomUUID()}.txt`;
  try {
    await s3.send(new PutObjectCommand({ Bucket: NEON_UPLOADS_BUCKET, Key: key, Body: 'ok', ContentType: 'text/plain' }));
    await s3.send(new HeadBucketCommand({ Bucket: NEON_UPLOADS_BUCKET }));
    return { ok: true, message: `Bucket "${NEON_UPLOADS_BUCKET}" reachable (write verified).` };
  } catch (e: any) {
    return { ok: false, message: String(e?.message || e).slice(0, 200) };
  }
}

async function neonFunctionCheck(): Promise<{ ok: boolean; message: string; url?: string }> {
  if (!NEON_FUNCTION_HOST_SUFFIX || !NEON_BRANCH) return { ok: false, message: 'Function host/branch env not configured.' };
  const url = `https://${NEON_BRANCH_ID_FALLBACK()}-hello${NEON_FUNCTION_HOST_SUFFIX}/`;
  try {
    const res = await withTimeout(fetch(url), 8000, 'Neon Function');
    const text = await res.text();
    return { ok: res.ok, message: text.slice(0, 120), url };
  } catch (e: any) {
    return { ok: false, message: String(e?.message || e).slice(0, 200), url };
  }
}

function NEON_BRANCH_ID_FALLBACK(): string { return process.env['NEON_BRANCH_ID'] || ''; }

async function neonAiGatewayCheck(): Promise<{ ok: boolean; message: string }> {
  if (!NEON_AI_GATEWAY_BASE_URL || !NEON_AI_GATEWAY_TOKEN) return { ok: false, message: 'AI Gateway not configured.' };
  try {
    const res = await withTimeout(fetch(`${NEON_AI_GATEWAY_BASE_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${NEON_AI_GATEWAY_TOKEN}` },
    }), 8000, 'Neon AI Gateway');
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
    const data = await res.json() as any;
    const count = Array.isArray(data?.data) ? data.data.length : 0;
    return { ok: true, message: `Models available: ${count}` };
  } catch (e: any) {
    return { ok: false, message: String(e?.message || e).slice(0, 200) };
  }
}

function neonRealtimeCheck(): { ok: boolean; message: string } {
  if (!NEON_REALTIME_URL) return { ok: false, message: 'Realtime URL not configured.' };
  const hasSecret = !!NEON_REALTIME_SECRET;
  return { ok: NEON_REALTIME_URL.startsWith('wss://') && hasSecret, message: `URL configured (${NEON_REALTIME_URL.replace(/^(wss:\/\/[^.]+).*/, '$1...')}); secret ${hasSecret ? 'present' : 'missing'}.` };
}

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
    discount_price text not null default '',
    image text not null default '',
    description text not null default '',
    note text not null default '',
    featured boolean not null default true,
    available boolean not null default true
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
    user_id uuid null references users(id) on delete set null,
    deleted_at timestamptz null
  )`;
  await sql`create table if not exists push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    endpoint text not null unique,
    p256dh text not null,
    auth text not null,
    user_id uuid null references users(id) on delete set null
  )`;
  await sql`alter table orders add column if not exists size_length text not null default ''`;
  await sql`alter table orders add column if not exists color text not null default ''`;
  await sql`alter table orders add column if not exists deleted_at timestamptz null`;
  await sql`alter table products add column if not exists available boolean not null default true`;
  await sql`alter table products add column if not exists discount_price text not null default ''`;
  // Seed the starter catalogue once on a fresh database so the shop is never empty.
  const productCount = await sql`select count(*)::int as n from products`;
  if (!Number((productCount[0] as any)?.['n'] || 0)) {
    for (const p of defaultProducts()) {
      await sql`insert into products (name,category,price,discount_price,image,description,note,featured,available) values (${p.name},${p.category},${p.price},${p.discountPrice},${p.image},${p.description},${p.note},${p.featured},${p.available})`;
    }
  }
}
let neonSchemaReady: Promise<void> | null = null;
function ensureNeonSchemaOnce(): Promise<void> | null {
  if (!sql) return null;
  neonSchemaReady ??= ensureNeonSchema().catch((e) => {
    neonSchemaReady = null; // allow retry on a later request
    console.error('Neon schema setup failed:', e);
  });
  return neonSchemaReady;
}
// In Cloudflare Workers start() never runs, so initialize the schema lazily
// on the first request (idempotent, cached per isolate).
app.use(async (_req, _res, next) => {
  try { await ensureNeonSchemaOnce(); } catch {}
  next();
});
function readJsonFile<T>(file: string, fallback: T): T { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return fallback; } }
function writeJsonFile(file: string, value: unknown): void { writeFileSync(file, JSON.stringify(value, null, 2), 'utf8'); }

// Offline fallback snapshot matching the live Neon `production` catalog so a
// fresh checkout (without DATABASE_URL or local data/products.json) shows the
// same products as https://abhairandcosmetics.co.tz.
function defaultProducts(): Product[] {
  return [
    { id: '5ca8a7c9-4c30-4432-9adb-35746245f81c', createdAt: '2026-12-22T14:04:18.210Z', name: 'Lip & Face Essentials', category: 'Cosmetics', price: 'TSh 15,000', discountPrice: 'TSh 12500', image: '/products/v2/lip-face.webp', description: 'Lip & Face Essentials', note: 'Customer favourite', featured: true, available: true },
    { id: '234c8511-1b0a-48db-b86a-ba959bc347ce', createdAt: '2026-12-22T14:04:17.958Z', name: 'Glow Beauty Set', category: 'Cosmetics', price: 'TSh 25,000', discountPrice: 'TSh 13000', image: '/products/v2/glow-beauty.webp', description: 'Everyday beauty essentials', note: 'Everyday glow', featured: true, available: true },
    { id: 'e8a0a7ca-ed76-4e68-baab-c2602c474f88', createdAt: '2026-12-22T14:04:17.700Z', name: 'Body Wave Bundles', category: 'Hair', price: 'TSh 60,000', discountPrice: '', image: '/products/v2/body-wave.webp', description: 'Soft body wave bundles', note: 'Soft & full', featured: true, available: true },
    { id: '92c304d6-4837-4d8d-b125-9c76527ded60', createdAt: '2026-12-22T14:04:17.449Z', name: 'Lace Front Wig', category: 'Wigs', price: 'TSh 85,000', discountPrice: '', image: '/products/v2/lace-front-wig.webp', description: 'Natural looking lace front wig', note: 'Natural finish', featured: true, available: true },
  ];
}

function clean(value: unknown, max = 200): string { return String(value ?? '').trim().slice(0, max); }

// Product images are stored inline as data URLs. Large images make /api/products
// huge and slow, so normalize them to small JPEGs on the server and serve them
// through a dedicated image endpoint instead of inlining bytes in JSON.
const MAX_IMAGE_CHARS = 120000; // ~90 KB binary after base64 decode
const FALLBACK_IMAGE = '/products/v2/lace-front-wig.webp';
// Serve the known catalogue images from our own Cloudflare assets so they load
// fast and stay cached without repeated third-party fetches.
const LOCAL_IMAGES: Array<[string, string]> = [
  ['photo-1631214524020-7e18db9a8f92', '/products/v2/lip-face.webp'],
  ['photo-1522337660859-02fbefca4702', '/products/v2/glow-beauty.webp'],
  ['photo-1519699047748-de8e457a634e', '/products/v2/body-wave.webp'],
  ['photo-1522337360788-8b13dee7a37e', '/products/v2/lace-front-wig.webp'],
];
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
  return { id: row.id, createdAt: row.created_at || row.createdAt, status: row.status, customerName: row.customer_name ?? row.customerName, phone: formatOrderPhone(row.phone) || row.phone || '', email: row.email || '', deliveryMethod: row.delivery_method ?? row.deliveryMethod, address: row.address || '', product: row.product, quantity: row.quantity || 1, note: row.note || '', sizeLength: row.size_length ?? row.sizeLength ?? '', color: row.color ?? '', userId: row.user_id ?? row.userId ?? null, deletedAt: row.deleted_at ?? row.deletedAt ?? null };
}
function mapProduct(row: any): Product {
  return { id: row.id, createdAt: row.created_at || row.createdAt, name: row.name, category: row.category, price: row.price, discountPrice: row.discount_price ?? row.discountPrice ?? '', image: row.image || '', description: row.description || '', note: row.note || '', featured: !!row.featured, available: row.available !== false };
}
function productImageUrl(product: Product): string {
  const img = String(product.image || '').trim();
  if (img.startsWith('data:image/')) return `/api/products/${encodeURIComponent(product.id)}/image`;
  const local = LOCAL_IMAGES.find(([needle]) => img.includes(needle));
  if (local) return local[1];
  return img || FALLBACK_IMAGE;
}
function publicProduct(product: Product): Product {
  return { ...product, image: productImageUrl(product) };
}

/* Local store helpers */
function readUsersLocal(): User[] { try { ensureStore(); const v = readJsonFile<unknown>(usersFile, []); return Array.isArray(v) ? (v as User[]) : []; } catch { return []; } }
function writeUsersLocal(users: User[]) { try { ensureStore(); writeJsonFile(usersFile, users); } catch (e) { console.error('Local users store write skipped:', e); } }
function readSessionsLocal(): Session[] { try { ensureStore(); const v = readJsonFile<unknown>(sessionsFile, []); return Array.isArray(v) ? (v as Session[]) : []; } catch { return []; } }
function writeSessionsLocal(s: Session[]) { try { ensureStore(); writeJsonFile(sessionsFile, s); } catch (e) { console.error('Local sessions store write skipped:', e); } }
function readOrdersLocal(): Order[] { try { ensureStore(); const v = readJsonFile<unknown>(ordersFile, []); return Array.isArray(v) ? (v as Order[]) : []; } catch { return []; } }
function writeOrdersLocal(o: Order[]) { try { ensureStore(); writeJsonFile(ordersFile, o); } catch (e) { console.error('Local orders store write skipped:', e); } }
function readProductsLocal(): Product[] {
  try {
    ensureStore();
    const v = readJsonFile<unknown>(productsFile, []);
    if (!Array.isArray(v) || v.length === 0) {
      const d = defaultProducts();
      try { writeJsonFile(productsFile, d); } catch {}
      return d;
    }
    return v as Product[];
  } catch {
    return defaultProducts();
  }
}
function writeProductsLocal(p: Product[]) { try { ensureStore(); writeJsonFile(productsFile, p); } catch (e) { console.error('Local products store write skipped:', e); } }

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
    const run = () => sql`insert into products (name,category,price,discount_price,image,description,note,featured,available) values (${input.name},${input.category},${input.price},${input.discountPrice},${input.image},${input.description},${input.note},${input.featured},${input.available}) returning *`;
    let rows;
    try {
      rows = await run();
    } catch (e) {
      // Self-heal older databases missing newer product columns.
      await sql`alter table products add column if not exists discount_price text not null default ''`;
      await sql`alter table products add column if not exists available boolean not null default true`;
      rows = await run();
    }
    return mapProduct(rows[0]);
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('products').insert({ name: input.name, category: input.category, price: input.price, discount_price: input.discountPrice, image: input.image, description: input.description, note: input.note, featured: input.featured, available: input.available }).select('*').single();
    if (error) throw error;
    return mapProduct(data);
  }
  const product: Product = { id: randomUUID(), createdAt: new Date().toISOString(), ...input };
  const products = readProductsLocal(); products.unshift(product); writeProductsLocal(products); return product;
}
async function updateProduct(id: string, patch: Partial<Pick<Product, 'name' | 'category' | 'price' | 'discountPrice' | 'image' | 'description' | 'note' | 'featured' | 'available'>>): Promise<Product | null> {
  productsCache = null;
  if (useNeon && sql) {
    const run = async () => {
      const existing = await getProductById(id);
      if (!existing) return null;
      const next = { ...existing, ...patch };
      const rows = await sql`update products set name=${next.name}, category=${next.category}, price=${next.price}, discount_price=${next.discountPrice}, image=${next.image}, description=${next.description}, note=${next.note}, featured=${next.featured}, available=${next.available} where id=${id} returning *`;
      return rows[0] ? mapProduct(rows[0]) : null;
    };
    try {
      return await run();
    } catch (e) {
      // Self-heal older databases missing newer product columns.
      await sql`alter table products add column if not exists discount_price text not null default ''`;
      await sql`alter table products add column if not exists available boolean not null default true`;
      return await run();
    }
  }
  if (useSupabase && supabase) {
    const mapped: Record<string, unknown> = {};
    if (patch.name !== undefined) mapped['name'] = patch.name;
    if (patch.category !== undefined) mapped['category'] = patch.category;
    if (patch.price !== undefined) mapped['price'] = patch.price;
    if (patch.discountPrice !== undefined) mapped['discount_price'] = patch.discountPrice;
    if (patch.image !== undefined) mapped['image'] = patch.image;
    if (patch.description !== undefined) mapped['description'] = patch.description;
    if (patch.note !== undefined) mapped['note'] = patch.note;
    if (patch.featured !== undefined) mapped['featured'] = patch.featured;
    if (patch.available !== undefined) mapped['available'] = patch.available;
    const { data, error } = await supabase.from('products').update(mapped).eq('id', id).select('*').maybeSingle();
    if (error) throw error;
    return data ? mapProduct(data) : null;
  }
  const products = readProductsLocal();
  const index = products.findIndex((p) => p.id === id);
  if (index < 0) return null;
  products[index] = { ...products[index], ...patch };
  writeProductsLocal(products);
  return products[index];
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
async function listOrders(trashed = false): Promise<Order[]> {
  if (useNeon && sql) {
    try {
      const rows = trashed
        ? await sql`select * from orders where deleted_at is not null order by deleted_at desc`
        : await sql`select * from orders where deleted_at is null order by created_at desc`;
      return (rows as any[]).map(mapOrder);
    } catch (e) {
      console.error('Could not read orders from Neon:', e);
      return [];
    }
  }
  if (useSupabase && supabase) {
    const q = supabase.from('orders').select('*');
    const { data, error } = trashed
      ? await q.not('deleted_at', 'is', null).order('created_at', { ascending: false })
      : await q.is('deleted_at', null).order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(mapOrder);
  }
  return readOrdersLocal().filter((o) => trashed ? !!o.deletedAt : !o.deletedAt);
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
// Soft delete: keep the order in Trash so the admin can recover it.
async function trashOrder(id: string): Promise<boolean> {
  if (useNeon && sql) {
    const rows = await sql`update orders set deleted_at=now() where id=${id} and deleted_at is null returning id`;
    return (rows as any[]).length > 0;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').update({ deleted_at: new Date().toISOString() }).eq('id', id).is('deleted_at', null).select('id');
    if (error) throw error;
    return (data || []).length > 0;
  }
  const orders = readOrdersLocal(); const order = orders.find((o) => o.id === id && !o.deletedAt);
  if (!order) return false; order.deletedAt = new Date().toISOString(); writeOrdersLocal(orders); return true;
}
async function restoreOrder(id: string): Promise<Order | null> {
  if (useNeon && sql) {
    const rows = await sql`update orders set deleted_at=null where id=${id} and deleted_at is not null returning *`;
    return rows[0] ? mapOrder(rows[0]) : null;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').update({ deleted_at: null }).eq('id', id).not('deleted_at', 'is', null).select('*').maybeSingle();
    if (error) throw error;
    return data ? mapOrder(data) : null;
  }
  const orders = readOrdersLocal(); const order = orders.find((o) => o.id === id && !!o.deletedAt);
  if (!order) return null; order.deletedAt = null; writeOrdersLocal(orders); return order;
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
async function emptyOrderTrash(): Promise<number> {
  if (useNeon && sql) {
    const rows = await sql`delete from orders where deleted_at is not null returning id`;
    return (rows as any[]).length;
  }
  if (useSupabase && supabase) {
    const { data, error } = await supabase.from('orders').delete().not('deleted_at', 'is', null).select('id');
    if (error) throw error;
    return (data || []).length;
  }
  const orders = readOrdersLocal(); const next = orders.filter((o) => !o.deletedAt);
  const removed = orders.length - next.length; if (removed) writeOrdersLocal(next); return removed;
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

// Best-effort per-isolate rate limiting for abuse-prone public endpoints.
// Cloudflare's edge WAF provides additional protection across isolates.
const rateBuckets = new Map<string, number[]>();
function clientIp(req: express.Request): string {
  return String(req.header('cf-connecting-ip') || req.header('x-forwarded-for')?.split(',')[0]?.trim() || req.ip || 'unknown').slice(0, 80);
}
function rateLimit(name: string, max: number, windowMs: number): express.RequestHandler {
  return (req, res, next) => {
    const key = `${name}:${clientIp(req)}`;
    const now = Date.now();
    const hits = (rateBuckets.get(key) || []).filter((t) => t > now - windowMs);
    if (hits.length >= max) {
      if (rateBuckets.size > 5000) rateBuckets.clear();
      res.status(429).json({ message: 'Too many requests. Please try again shortly.' });
      return;
    }
    hits.push(now);
    rateBuckets.set(key, hits);
    next();
  };
}

// Never let browsers or proxies cache private order/admin/auth responses.
app.use('/api', (req, res, next) => {
  const p = req.path;
  if (!p.startsWith('/products')) res.setHeader('Cache-Control', 'no-store');
  next();
});

/* Routes */
const signinLimit = rateLimit('signin', 12, 5 * 60 * 1000);
const signupLimit = rateLimit('signup', 6, 10 * 60 * 1000);
const orderLimit = rateLimit('order', 30, 10 * 60 * 1000);
app.post('/api/auth/signup', signupLimit, async (req, res) => {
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

app.post('/api/auth/signin', signinLimit, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = normalizeEmail(String(body['email'] ?? ''));
    const password = String(body['password'] ?? '');
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required.' });

    // Owner login works from credentials even if the data store is unavailable,
    // but documented defaults are disabled once a custom ADMIN_PASSWORD is set.
    if ((email === ADMIN_EMAIL && password === ADMIN_PASSWORD) || (allowDefaultAdmin && email === DEFAULT_ADMIN_EMAIL && password === DEFAULT_ADMIN_PASSWORD)) {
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
          (allowDefaultAdmin && email === DEFAULT_ADMIN_EMAIL && password === DEFAULT_ADMIN_PASSWORD)) {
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
  info['whatsappNotifications'] = {
    configured: !!(WHATSAPP_ACCESS_TOKEN && WHATSAPP_PHONE_NUMBER_ID),
    from: WHATSAPP_BUSINESS_NUMBER,
    template: !!WHATSAPP_TEMPLATE_NAME,
  };
  info['emailNotifications'] = {
    configured: !!RESEND_API_KEY,
    ownerConfigured: emailRecipients(OWNER_NOTIFY_EMAIL).length > 0,
    from: EMAIL_FROM,
  };
  info['pushNotifications'] = {
    configured: webPushConfigured,
  };
  info['neon'] = {
    branch: NEON_BRANCH || null,
    services: {
      postgres: useNeon,
      objectStorage: useNeonStorage,
      functions: !!(NEON_FUNCTION_HOST_SUFFIX && process.env['NEON_BRANCH_ID']),
      realtime: !!NEON_REALTIME_URL,
      aiGateway: !!(NEON_AI_GATEWAY_BASE_URL && NEON_AI_GATEWAY_TOKEN),
    },
  };
  return res.json(info);
});

// End-to-end Neon service checks (no secrets returned).
app.get('/api/neon/services', async (_req, res) => {
  const checks: Record<string, unknown> = {};
  checks['postgres'] = await (async () => {
    if (!sql) return { ok: false, message: 'DATABASE_URL not configured for Neon.' };
    try { await sql`select 1 as ok`; return { ok: true, message: 'select 1 ok' }; }
    catch (e: any) { return { ok: false, message: String(e?.message || e).slice(0, 200) }; }
  })();
  checks['objectStorage'] = await neonStorageCheck();
  checks['function'] = await neonFunctionCheck();
  checks['aiGateway'] = await neonAiGatewayCheck();
  checks['realtime'] = neonRealtimeCheck();
  const ok = Object.values(checks).every((v: any) => v && v.ok === true);
  return res.status(ok ? 200 : 207).json({ ok, branch: NEON_BRANCH || null, checks });
});

app.get('/api/push/public-key', (_req, res) => {
  return res.json({ ok: true, configured: webPushConfigured, publicKey: getVapidPublicKey() });
});

app.post('/api/admin/push-subscribe', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    if (!webPushConfigured) return res.status(503).json({ message: 'Push notifications are not configured.' });
    const body = (req.body || {}) as Record<string, unknown>;
    const sub = body['subscription'] ?? body;
    await savePushSubscription(sub, (await getAuthUser(req))?.id || null);
    return res.json({ ok: true });
  } catch (e: any) {
    console.error(e);
    return res.status(400).json({ message: e?.message || 'Could not save push subscription.' });
  }
});

app.post('/api/admin/push-unsubscribe', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const sub = (body['subscription'] ?? body) as Record<string, unknown> | undefined;
    const endpoint = clean(sub?.['endpoint'], 1000);
    if (!endpoint) return res.status(400).json({ message: 'Invalid push subscription.' });
    await removePushSubscription(endpoint);
    return res.json({ ok: true });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not turn off order alerts.' }); }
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
      const safeUrl = /^https:\/\/[^\s]+$/i.test(value) || (/^\/(?!\/)/.test(value) && !/[\\]/.test(value));
      return res.redirect(302, safeUrl ? value : FALLBACK_IMAGE);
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
    const discountPrice = clean(body['discountPrice'], 60);
    // Product images are uploaded as base64 data URLs, so they need a much larger limit.
    const image = await optimizeImageUrl(clean(body['image'], 6000000));
    const description = clean(body['description'], 300);
    const note = clean(body['note'], 60);
    if (!name || !price) return res.status(400).json({ message: 'Product name and price are required.' });
    const available = body['available'] === false ? false : true;
    const product = await createProduct({ name, category, price, discountPrice, image: image || FALLBACK_IMAGE, description: description || name, note: note || 'Available', featured: true, available });
    return res.status(201).json({ ok: true, product: publicProduct(product) });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not add product.' }); }
});
app.patch('/api/products/:id', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const id = String(req.params['id'] || '');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Partial<Pick<Product, 'name' | 'category' | 'price' | 'discountPrice' | 'image' | 'description' | 'note' | 'featured' | 'available'>> = {};
    if (body['name'] !== undefined) patch.name = clean(body['name'], 120);
    if (body['category'] !== undefined) patch.category = clean(body['category'], 60) || 'Hair';
    if (body['price'] !== undefined) patch.price = clean(body['price'], 60);
    if (body['discountPrice'] !== undefined) patch.discountPrice = clean(body['discountPrice'], 60);
    if (body['description'] !== undefined) patch.description = clean(body['description'], 300);
    if (body['note'] !== undefined) patch.note = clean(body['note'], 60);
    if (body['featured'] !== undefined) patch.featured = body['featured'] !== false;
    if (body['available'] !== undefined) patch.available = body['available'] !== false;
    if (body['image'] !== undefined) patch.image = await optimizeImageUrl(clean(body['image'], 6000000));
    if (patch.name === '' || patch.price === '') return res.status(400).json({ message: 'Product name and price are required.' });
    const product = await updateProduct(id, patch);
    if (!product) return res.status(404).json({ message: 'Product not found.' });
    return res.json({ ok: true, product: publicProduct(product) });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not update product.', detail: String((e as any)?.message || e).slice(0, 180) }); }
});
app.delete('/api/products/:id', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const ok = await removeProduct(String(req.params['id'] || '')); if (!ok) return res.status(404).json({ message: 'Product not found.' }); return res.json({ ok: true }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not delete product.' }); }
});

app.post('/api/orders', orderLimit, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const authUser = await getAuthUser(req);
    const customerName = clean(body['customerName'], 100);
    const rawPhone = clean(body['phone'], 40);
    const email = clean(body['email'], 120);
    const product = clean(body['product'], 120);
    const deliveryMethod = clean(body['deliveryMethod'], 40) || 'Pickup';
    const address = clean(body['address'], 300);
    const note = clean(body['note'], 20000);
    const sizeLength = clean(body['sizeLength'], 120);
    const color = clean(body['color'], 120);
    const quantityRaw = Number(body['quantity'] ?? 1);
    const quantity = Number.isFinite(quantityRaw) ? Math.min(99, Math.max(1, Math.floor(quantityRaw))) : 1;
    if (!customerName || !rawPhone || !email || !product) return res.status(400).json({ message: 'Name, WhatsApp number, email, and product are required.' });
    if (!normalizePhoneDigits(rawPhone)) return res.status(400).json({ message: 'Please enter a valid WhatsApp number with country code (e.g. 0712 345 678 or +255 712 345 678).' });
    // Always store E.164 (+255...) so WhatsApp chat links work on every device.
    const phone = formatOrderPhone(rawPhone);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Please enter a valid email address.' });
    if (deliveryMethod.toLowerCase() === 'delivery' && !address) return res.status(400).json({ message: 'Please provide a delivery address.' });
    // Admin sessions use the non-UUID id "admin"; user_id is a UUID FK in Postgres.
    const userId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(authUser?.id || ''))
      ? String(authUser?.id)
      : null;
    const order = await createOrder({ customerName, phone, email, deliveryMethod, address, product, quantity, sizeLength, color, note, userId });
    const whatsappNotification = await notifyOrderOnWhatsApp(order);
    const emailNotifications = await notifyOrderEmails(order);
    const pushNotification = await notifyAdminNewOrderPush(order).catch((e) => { console.error('Push notify failed:', e); return { skipped: true, configured: webPushConfigured }; });
    return res.status(201).json({ ok: true, orderId: order.id, order, whatsappNotification, emailNotifications, pushNotification });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not place order.' }); }
});
app.get('/api/orders', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const orders = await listOrders(); return res.json({ orders }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not load orders.' }); }
});
app.get('/api/orders/trash', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const orders = await listOrders(true); return res.json({ orders }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not load trash.' }); }
});
app.post('/api/orders/trash/empty', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const deleted = await emptyOrderTrash(); return res.json({ ok: true, deleted }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not empty trash.' }); }
});
app.post('/api/orders/:id/restore', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const order = await restoreOrder(String(req.params['id'] || ''));
    if (!order) return res.status(404).json({ message: 'Order not found in trash.' });
    return res.json({ ok: true, order });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not restore order.' }); }
});
app.delete('/api/orders/trash/:id', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const ok = await deleteOrder(String(req.params['id'] || ''));
    if (!ok) return res.status(404).json({ message: 'Order not found in trash.' });
    return res.json({ ok: true });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not delete order permanently.' }); }
});
app.patch('/api/orders/:id', async (req, res) => {
  try {
    if (!await requireAdmin(req, res)) return;
    const id = String(req.params['id'] || '');
    const status = clean((req.body as Record<string, unknown>)?.['status'], 30) as OrderStatus;
    const allowed: OrderStatus[] = ['new', 'contacted', 'completed', 'delivered', 'cancelled'];
    if (!allowed.includes(status)) return res.status(400).json({ message: 'Invalid status.' });
    const order = await updateOrderStatus(id, status);
    if (!order) return res.status(404).json({ message: 'Order not found.' });
    const emailNotification = await notifyOrderStatusEmail(order);
    return res.json({ ok: true, order, emailNotification });
  } catch (e) { console.error(e); return res.status(500).json({ message: 'Could not update order.' }); }
});
app.delete('/api/orders/:id', async (req, res) => {
  try { if (!await requireAdmin(req, res)) return; const ok = await trashOrder(String(req.params['id'] || '')); if (!ok) return res.status(404).json({ message: 'Order not found.' }); return res.json({ ok: true, trashed: true }); }
  catch (e) { console.error(e); return res.status(500).json({ message: 'Could not move order to trash.' }); }
});

if (browserDistFolder) {
  app.use(express.static(browserDistFolder, { maxAge: '1y', index: false, redirect: false }));
}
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
