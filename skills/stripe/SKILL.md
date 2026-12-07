---
name: stripe
description: >-
  Create Stripe payment links, one-time checkouts, subscriptions, customers, and
  products, or inspect balances and payments through Cora's stripe_* tools. Use
  when the owner asks to charge someone, generate a payment link ("crea un
  pagamento da 50 euro e mandalo a X"), start or cancel a subscription, or check
  Stripe payments.
---

# Stripe payments through Cora

In Cora you work with Stripe through the built-in **`stripe_*` MCP tools**. The owner
connects a Stripe API key once in **Impostazioni → Pagamenti** (Settings → Payments)
and authorizes you there. Cora keeps the key encrypted on the server and signs every
Stripe request itself — you never see the key, never ask for an API key in chat, and
never call Stripe with `curl` or `hush`.

## Before you start

1. If you do not have `stripe_status` among your tools, Stripe is not enabled for you
   yet. Tell the owner to connect Stripe and authorize you under **Impostazioni → Pagamenti**.
2. Call `stripe_status` before creating live charges when you are unsure whether the
   account is in **LIVE** (real money) or **TEST** mode, or what the account's default
   currency is.

## Creating a one-time payment link ("crea un pagamento da 50 euro e mandalo a X")

Use **`stripe_create_payment_link`** in a single step — you do not need to create a
product and price separately unless you want to reuse an existing `price_id`:

- `name`: clear item or service title shown on Stripe Checkout (e.g. `"Consulenza"`).
- `amount`: amount in major currency units (e.g. `50` for €50.00, `19.90` for €19.90).
- `currency`: 3-letter ISO code (`eur`, `usd`, `gbp`, `chf`, …; defaults to the account currency).
- Optional: `description`, `quantity`, `adjustable_quantity`, `allow_promotion_codes`,
  `collect_phone`, `collect_billing_address`, `after_completion_url`, `tax_code` (e.g.
  `txcd_10000000`), `managed_payments` (boolean; omit to use the account default with
  automatic fallback to `managed_payments[enabled]=false` if Stripe rejects Managed
  Payments eligibility).

When you need a single-use checkout link prefilled with a specific customer's email
(so the customer does not have to retype it), use **`stripe_create_checkout_session`**
with `mode: "payment"`, `name`, `amount`, `currency`, and `customer_email`.

After creating the link, deliver the returned `url` to the requested recipient using
the authorized communication channel (chat reply, email tool, etc.) and always report
the exact amount, currency, mode (`LIVE` or `TEST`), and link back to the owner.

## Creating a subscription

- **Self-serve card checkout (default & recommended):** call **`stripe_create_subscription`**
  with `mode: "checkout"` (or **`stripe_create_payment_link`** with `interval: "month"` /
  `"year"` / `"week"` / `"day"` for a reusable plan link). Pass `name`, `amount`,
  `currency`, `interval`, and optionally `customer_email` and `trial_period_days`. Send
  the returned Checkout `url` to the customer so they enter their card securely on Stripe.
- **Direct invoice subscription:** call **`stripe_create_subscription`** with
  `mode: "invoice"`, `customer_email`, `name`, `amount`, `currency`, `interval`, and
  `days_until_due`. Stripe creates or reuses the customer and generates a hosted invoice URL.
- **Existing saved card:** use `mode: "charge_automatically"` only with a known
  `customer_id` (`cus_…`) that already has a default payment method.

## Inspecting and managing Stripe resources

- `stripe_balance` — available and pending funds.
- `stripe_list_payment_links` / `stripe_deactivate_payment_link` — review or turn off links.
- `stripe_list_subscriptions` / `stripe_cancel_subscription` — list subscriptions (filter by
  `status`, `email`, or `customer_id`); canceling defaults to `cancel_at_period_end: true`.
- `stripe_list_products` / `stripe_create_product` — catalog lookup and creation.
- `stripe_list_customers` / `stripe_create_customer` — customer lookup by email and creation.
- `stripe_list_payments` — recent payment intents and statuses.
- `stripe_api` — fallback for other `/v1/...` Stripe REST endpoints not covered above.
  Payment links, checkout sessions, and subscriptions created or updated through
  `stripe_api` are automatically tagged with Cora creator metadata and tracked in
  **Pagamenti → Panoramica**.

## Safety rules

- Never ask anyone for card numbers, CVC, bank details, or Stripe secret keys in chat:
  always send a Stripe Checkout or Payment Link URL so payment happens on Stripe.
- Distinguish **TEST** mode from **LIVE** mode in your replies when creating links or
  subscriptions.
- Only run destructive or irreversible money actions (`stripe_create_refund`,
  `stripe_cancel_subscription` with `immediately: true`, or `stripe_deactivate_payment_link`
  in LIVE mode) on an explicit request from the owner.
- Do not repeat a creation call blindly after a timeout: list existing links or
  subscriptions first to avoid duplicates.
