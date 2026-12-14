# Flex Log API

The server side of Flex Log, the delivery tracker for parcels, pay, mileage and fuel: accounts, Stripe billing, cloud sync and the D1 database.

The phone app is in its own repo, **[flexlogapp](https://github.com/ihmpartners/flexlogapp)**. Deploy this API first, then the app.

**What a shift records:**

- **Date and station.**
- **Mileage:** start and end odometer readings.
- **Parcels and pay.**
- **Fuel, if the driver filled up:** litres, price per litre and cost. Any two work out the third.

**What the app shows:**

- **Earnings:** pay, pay per shift, per parcel and per mile.
- **Fuel:** fuel spend, average fuel price, and fuel cost per mile (average price ÷ all-time mpg).
- **Pay after fuel (estimate).**

- **Free, no account.** The app works fully offline. Shifts are kept on the phone only.
- **Cloud backup (subscription).** A driver creates an account and subscribes through Stripe. Their shifts then back up to Cloudflare D1 and sync between their devices whenever there's signal. Each account sees only its own shifts.
- **Owner account.** The email set as `OWNER_EMAIL` gets cloud backup free, and takes over the original 178 shifts when that account is created.
- **Update notices.** Handled by the app repo: each app deploy bumps its version and open apps show an "Update available" bar.

## One-time setup (on a computer)

You need Node.js 18+, a free Cloudflare account and a Stripe account.

### 1. Stripe

1. In Stripe, create a **Product** (for example "Flex Log cloud backup") with a **recurring monthly price**, such as £1.99. Copy the price ID (`price_…`).
2. Under **Developers → API keys**, copy the secret key (`sk_live_…`, or `sk_test_…` while testing).
3. Under **Settings → Billing → Customer portal**, turn the portal on, so subscribers can cancel or change their card.

### 2. Cloudflare

```bash
npm install
npx wrangler login
npx wrangler d1 create flex-log          # paste the database_id into wrangler.toml
```

Edit `[vars]` in `wrangler.toml`:

- `APP_ORIGIN`: the address the app is served from (see flexlogapp), with no trailing slash.
- `OWNER_EMAIL`: your email.
- `STRIPE_PRICE_ID`: the price from step 1.
- `PRICE_LABEL`: the text shown to drivers, for example "£1.99 a month".

Then run:

```bash
npm run db:setup                          # tables, your 178 shifts, accounts
npx wrangler secret put STRIPE_SECRET_KEY
npm run deploy
```

### 3. Stripe webhook

In Stripe, go to **Developers → Webhooks → Add endpoint**:

- **URL:** `https://<your-worker>.workers.dev/api/billing/webhook`
- **Events:** `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`

Copy its signing secret (`whsec_…`), then run:

```bash
npx wrangler secret put STRIPE_WEBHOOK_SECRET
```

### 4. Your own account

Deploy the app from flexlogapp, open it, tap the person icon and create an account with your `OWNER_EMAIL`. Your 178 shifts appear, and cloud backup is on with no payment.

**Already using the earlier single-user version?** `npm run db:setup` moves your existing shifts across. The old access code is no longer used, so you can delete it with `npx wrangler secret delete APP_TOKEN`.

## How it behaves

| Situation | What happens |
|---|---|
| No account | Everything works offline. Shifts stay on that phone only. |
| Account, no subscription | Same as free. The account screen offers **Subscribe**. |
| Subscribed | Shifts sync to the cloud. A second phone signed into the same account gets them all. |
| Card payment fails | Sync keeps working for 7 days while Stripe retries. The app asks the driver to update their card. |
| Subscription ends | Sync stops. Shifts stay on the phone. The cloud copy is kept, and syncing resumes if they subscribe again. |
| Signing out | Shifts are removed from that phone. If any aren't in the cloud, the app warns first and offers CSV export. |
| Deleting an account | Cancels the subscription and deletes the account and its cloud shifts. Shifts on the phone are kept. |

Shifts already on a phone when someone creates an account or signs in are added to that account.

## Before you charge people

- **Password reset isn't built in yet.** It needs an email service, such as Resend or Cloudflare Email. Until then, a driver who forgets their password can't get back into their account.
- **Privacy notice and terms.** You'll be storing drivers' emails and work records and taking payments, so you need a privacy notice and simple terms. In the UK, the ICO has a guide for small businesses.
- **Test mode first.** Use Stripe test mode (`sk_test_…` key, card `4242 4242 4242 4242`) before switching to live keys.

## Releasing new code

```bash
npm run deploy
```

Data changes go in a new file in `migrations/`. Apply them with `npm run db:setup`. App changes are released from flexlogapp.

## Running it locally

```bash
cp .dev.vars.example .dev.vars          # fill in Stripe test keys
npm run db:setup:local
npm run dev                              # API on http://localhost:8787
```

To send Stripe test events to your machine, use `stripe listen --forward-to localhost:8787/api/billing/webhook`.

## Code map

| Piece | Where |
|---|---|
| API: accounts, Stripe, sync, CORS for the app | `src/worker.js` |
| Database tables and data | `migrations/` |
| The phone app | [flexlogapp](https://github.com/ihmpartners/flexlogapp) |

**Security:**

- **Passwords:** stored as PBKDF2 hashes. Logins lock for 15 minutes after 10 wrong passwords.
- **Sessions:** last 180 days and are stored hashed.
- **Webhooks:** every Stripe webhook's signature is checked.
- **Access:** sync requires an active subscription, and each request only ever reads or writes the signed-in account's shifts.
