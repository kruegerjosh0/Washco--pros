# WashCo Pros — Stripe Webhook Setup

`webhook/worker.js` is a standalone Cloudflare Worker (zero dependencies) that listens for Stripe billing events, verifies the `Stripe-Signature` header, and updates the matching listing document in Firestore (`directories/washco-pros/listings/{listingId}`).

## Environment Variables / Secrets

Configure these exact 4 variables in your Cloudflare Worker (**Settings → Variables and Secrets** or via `wrangler secret put`):

| Variable | Description |
| --- | --- |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_...`) from your Stripe Webhook endpoint. |
| `FIREBASE_PROJECT_ID` | Your Firebase project ID (e.g. `kpwebsite-83a6b`). |
| `FIREBASE_CLIENT_EMAIL` | Service account email from Firebase Console → Project Settings → Service Accounts. |
| `FIREBASE_PRIVATE_KEY` | Service account private key PEM (`-----BEGIN PRIVATE KEY-----\n...`). Keep escaped `\n` or paste the full multiline key. |

## Stripe Events to Enable

In the Stripe Dashboard (**Developers → Webhooks → Add endpoint**), point the webhook to your deployed Worker URL and subscribe to:

- `checkout.session.completed` → sets `status` to `"featured"` and stores `currentPeriodEnd`
- `invoice.paid` → sets `status` to `"featured"` and stores `currentPeriodEnd`
- `customer.subscription.updated`:
  - `active` or `trialing` → sets `status` to `"featured"` and stores `currentPeriodEnd`
  - `canceled` or `unpaid` → sets `status` to `"legacy"` (never modifies listings with `status: "free"`)
- `customer.subscription.deleted` → sets `status` to `"legacy"` (never modifies listings with `status: "free"`)

## Linking Stripe Events to a Firestore Listing

Include the Firestore listing document ID (slug) on the Checkout Session or Subscription using one of:

- `metadata.listingId` (recommended)
- `metadata.slug`
- `client_reference_id` (on Checkout Sessions)

## Deploy with Wrangler

```bash
wrangler deploy webhook/worker.js --name washco-pros-stripe-webhook
wrangler secret put STRIPE_WEBHOOK_SECRET
wrangler secret put FIREBASE_PROJECT_ID
wrangler secret put FIREBASE_CLIENT_EMAIL
wrangler secret put FIREBASE_PRIVATE_KEY
```
