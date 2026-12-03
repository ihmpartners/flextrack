# Flex Log

Delivery tracker for parcels, pay, mileage and fuel, for any number of drivers.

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
- **Update notices.** Each deploy bumps the app version. Open apps show an "Update available" bar with your release note.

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

- `OWNER_EMAIL`: your email.
- `STRIPE_PRICE_ID`: the price from step 1.
- `PRICE_LABEL`: the text shown to drivers, for example "£1.99 a month".

Then run:

```bash
npm run db:setup                          # tables, your 178 shifts, accounts
npx wrangler secret put STRIPE_SECRET_KEY
npm run deploy -- "Accounts and cloud backup"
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

Open the app, tap the person icon and create an account with your `OWNER_EMAIL`. Your 178 shifts appear, and cloud backup is on with no payment.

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

## Hosting the app on GitHub Pages (optional)

The Cloudflare Worker already serves the app. You can also publish `public/` to GitHub Pages; the workflow in `.github/workflows/pages.yml` does it on every push to `main`. Your site is then https://ihmpartners.github.io/flextrack/.

One-time setup in GitHub:

1. Go to **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
2. Go to **Settings → Secrets and variables → Actions → Variables** and add `FLEXLOG_API_URL`, set to your Worker's address (for example `https://flex-log.<you>.workers.dev`).
3. In `wrangler.toml`, check `ALLOWED_ORIGINS` lists `https://ihmpartners.github.io` (it does by default), then redeploy the Worker.

**What runs where:**

- **GitHub Pages:** the app files.
- **Cloudflare Worker:** accounts, subscriptions and sync.

Without `FLEXLOG_API_URL`, the Pages site still works, in free mode only: shifts stay on the phone, and the account screen says cloud backup isn't available there.

Keep `public/` as part of this repository. A separate git repo inside `public/` stops this repo tracking those files.

## Releasing new code

```bash
npm run deploy -- "What changed, shown in the update bar"
npm run deploy -- --minor "Bigger change"
```

For a change that only touches GitHub Pages, run `npm run release -- "What changed"`, then commit and push to `main`. The version bump is what makes open apps show the update bar.

Data changes go in a new file in `migrations/`. Apply them with `npm run db:setup`.

## Running it locally

```bash
cp .dev.vars.example .dev.vars          # fill in Stripe test keys
npm run db:setup:local
npm run dev                              # http://localhost:8787
```

To send Stripe test events to your machine, use `stripe listen --forward-to localhost:8787/api/billing/webhook`.

## Code map

| Piece | Where |
|---|---|
| App, local storage, sync, account screen | `public/app.js`, `public/index.html` |
| API: accounts, Stripe, sync | `src/worker.js` |
| Database tables and data | `migrations/` |
| Offline caching and update detection | `public/sw.js` |
| Cloud API address (blank = same site) | `public/config.js` |
| GitHub Pages publishing | `.github/workflows/pages.yml` |

**Security:**

- **Passwords:** stored as PBKDF2 hashes. Logins lock for 15 minutes after 10 wrong passwords.
- **Sessions:** last 180 days and are stored hashed.
- **Webhooks:** every Stripe webhook's signature is checked.
- **Access:** sync requires an active subscription, and each request only ever reads or writes the signed-in account's shifts.
