# MPELA (A.B Hair & Cosmetics)

Angular 22 SSR app (Express) for the A.B Hair & Cosmetics storefront and admin.

## Local development

```bash
npm install
npm start
```

Open `http://localhost:4200/`.

## Build

```bash
npm run build
```

Build output goes to `dist/MPELA/` (`browser/` + `server/`).

## Run the SSR server locally

```bash
npm run serve:ssr:MPELA
```

## Deploy to Cloudflare Workers

This project is set up to run on Cloudflare Workers (Node.js compat) with static assets served from `dist/MPELA/browser`.

1. Install deps and log in:
   ```bash
   npm install
   npx wrangler login
   ```
2. Set runtime secrets/vars (matches `.env.example`):
   ```bash
   npx wrangler secret put DATABASE_URL
   npx wrangler secret put ADMIN_EMAIL
   npx wrangler secret put ADMIN_PASSWORD
   # optional: ADMIN_NAME, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
   # automatic WhatsApp order confirmation (see below)
   npx wrangler secret put WHATSAPP_ACCESS_TOKEN
   npx wrangler secret put WHATSAPP_PHONE_NUMBER_ID
   ```
3. Deploy:
   ```bash
   npm run cf:deploy
   ```

For local Worker dev (after a build): `npm run cf:dev`.

Notes:
- The app uses a database for orders/products/users (`DATABASE_URL` / Neon recommended). Configure it before relying on admin/order data in production.
- **Automatic post-order WhatsApp message (optional):** after an order is saved, the server can send a WhatsApp confirmation to the customer's WhatsApp number using the Meta WhatsApp Cloud API. Set `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` (Meta Business Suite). For business-initiated messages Meta requires an approved utility template — set `WHATSAPP_TEMPLATE_NAME` (3 body variables: customer name, order reference, product) once approved; otherwise a plain-text message is attempted. Notification failures never block order creation; check `/api/health` → `whatsappNotifications.configured`.
- Vercel/Render configs were removed in favor of Cloudflare (`wrangler.jsonc` + `worker.mjs`).
