# Mary's helper kiosk

A picture frame for Mary that also keeps her oriented, shows her day, and reminds her to take her pills, with Gary alerted on his Pixel when a dose goes unconfirmed. It runs as a full-screen web app on an Amazon Fire HD 10 (originally an Acer Chromebook 713 in tent mode), served by one Cloudflare Worker.

The spec and the screen mockups are the source of truth for behaviour and look:
[spec](https://claude.ai/artifact/K57eXxiatQcpppEQsm9KJq) · [screens](https://claude.ai/artifact/HVf8ThLPEtNsRxqWVxEgxr).

| Frame | Menu | Today |
|---|---|---|
| ![](docs/screens/1-frame.png) | ![](docs/screens/2-menu.png) | ![](docs/screens/3-today.png) |
| **Coming up** | **Reminder** | **Done** |
| ![](docs/screens/4-coming.png) | ![](docs/screens/5-reminder.png) | ![](docs/screens/6-done.png) |

## How it fits together

```
Fire tablet (kiosk PWA) ──device token──▶  Worker  ──▶ D1 (events, schedule, dose log, heartbeats, alerts)
                                             │  ├──▶ R2 (photos, pillbox photos; private)
Gary's browser (/admin) ──password──────────▶│  ├──▶ Google Calendar secret iCal address (every 15 min)
                                             │  ├──▶ ntfy or Pushover ──▶ Gary's Pixel
Mary's phone ◀──text──▶ Twilio ◀────────────▶│  └──▶ Twilio (reminder texts; replies come back to /sms/twilio)
                                Cron, every minute: dose watcher, watchdog, sync
```

| Path | What |
|---|---|
| `src/index.ts` | Routes (kiosk API, admin API, optional Google sign-in) and the cron handler |
| `src/doses.ts` | Dose rows, the watcher (re-remind, alert at the window), confirmations, overrides, test doses |
| `src/calendar.ts` | The `(Mary)` event sync and its sources: iCal address, mock, optional Google OAuth |
| `src/ical.ts` | Reads the iCal feed: keeps only `(Mary)` events, expands repeats and exceptions in Mary's time zone |
| `src/sms.ts`, `src/smstext.js` | Text reminders through Twilio: sending, reading Mary's replies, Connect Twilio |
| `src/alerts.ts` | ntfy / Pushover delivery; every alert is also logged in D1 |
| `src/password.ts` | Admin sign-in with `ADMIN_PASSWORD` (30-day signed cookie, lockout after 10 wrong tries) |
| `src/access.ts` | Optional: verifies a Cloudflare Access JWT on admin routes |
| `public/app/` | The kiosk: `app.js` (screens and loop), `style.css` |
| `public/app/shared/` | Wording ("11:30 in the morning") and dose logic, used by both the kiosk and the Worker |
| `public/admin/` | Gary's admin page |
| `mock/events.json` | Phase 2 mock calendar (`CALENDAR_SOURCE=mock`) |
| `migrations/` | D1 schema |
| `docs/dry-run.md` | The medication dry-run plan |
| `.github/workflows/deploy.yml` | Tests, sets up Cloudflare and deploys on every merge to `main` |

### Behaviour worth knowing

- **Doses** are created a day ahead from the schedule, so the kiosk can run a whole day offline from its cache. A dose turned on or moved after its time has passed starts the next day (no surprise alerts).
- **Reminder**: Mary gets a text at the dose time and confirms by replying OK; the kiosk has no confirm button (decided 2026-12-13: two ways to confirm was confusing). The kiosk shows "Time for your … pills" silently, with no buttons, for a minute at the dose time and again at +30 min ("Remind again"), then goes back to the pictures (Settings → Pill reminder on the kiosk: Brief or Off). At +60 min (the "window") Gary gets a push if the dose isn't confirmed. A missed dose never shows Mary an error.
- **Double-dose guard**: once she replies OK, that dose can't remind again, and the frame strip shows "Noon pills done" until the next dose comes due. If Gary was already alerted and her reply arrives later, he gets a "confirmed late" follow-up.
- **Gary's overrides**: Mark done, Skip, or Undo any dose in the admin page.
- **Night screen** (default 9 PM to 7 AM, set in Settings): photos and menus give way to a dim clock with the day and date. A tap says "It's night-time." Medication reminders still come up over it. In Fully Kiosk Browser with its JavaScript Interface on, the backlight is turned down too.
- **Proactive Today**: shown once each morning (default 8:30) and 60 minutes before each timed event, then back to the frame after 60 s.
- **Offline**: photos, today's items and dose times are cached; taps are queued and sent on reconnect. The server alerts Gary after 15 minutes without a heartbeat, and after 2 failed calendar syncs in a row.
- **Watchdog** (src/watch.ts) catches things that are on but not working: the kiosk checking in by day without showing a photo for 20 minutes (it reports what it shows with each heartbeat), and the text phone not checking in with SMS Gateway's cloud for 45 minutes (asked every 10 minutes). Each alerts once, and again when it clears. A quiet **daily check** (default 9:00 AM, Settings) sums up the kiosk, the text phone and yesterday's doses; if it doesn't arrive, the Worker or the alerts are down.
- **Nightly reload** at 3 AM picks up new versions.
- **Event-linked photos**: a photo's "People" (e.g. Molly) are matched against today's event text; matching photos come up every other turn.

## Deploy

Everything happens in the Cloudflare and GitHub websites. You don't need wrangler, Node or a terminal. A GitHub Action (`.github/workflows/deploy.yml`) does the work:

- It runs the tests.
- It creates the D1 database and R2 photo bucket if they're missing, and applies database migrations.
- It generates the kiosk key once, copies your other secrets (admin password, alerts, Google) to the Worker, and deploys.
- It runs on every merge to `main`, and whenever you press **Run workflow**. After you change a secret or variable, press **Run workflow** so the change takes effect.

### 1. Prepare Cloudflare (once)

1. Sign in at [dash.cloudflare.com](https://dash.cloudflare.com). The free plan is enough.
2. Open **Workers & Pages** once. If it asks you to choose a `workers.dev` subdomain, pick one. The kiosk will live at `https://mary-kiosk.<subdomain>.workers.dev`.
3. Open **R2 Object Storage** and enable it. Cloudflare asks for a payment method even on the free tier (10 GB free, far more than the photos need).
4. Copy your **Account ID**. It's on the account home page, and on the right side of Workers & Pages.

### 2. Create a Cloudflare API token

Click your profile icon (top right), then **My Profile → API Tokens → Create Token**:

1. Use the **Edit Cloudflare Workers** template.
2. Under **Permissions**, click **+ Add more** and add **Account → D1 → Edit**. The template already includes Workers Scripts and Workers R2 Storage.
3. Under **Account Resources**, choose your account. Under **Zone Resources**, leave **All zones**.
4. Click **Continue to summary**, then **Create Token**, and copy the token. Cloudflare only shows it once.

### 3. Add the token to GitHub and deploy

In the repository on GitHub, go to **Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | the token from step 2 |
| `CLOUDFLARE_ACCOUNT_ID` | the Account ID from step 1 |

Then go to **Actions → Deploy → Run workflow**. When it finishes, its summary shows the kiosk address, the admin address and the Google redirect URI. The kiosk itself already works now. The admin page stays locked until step 4, and that's intended.

### 4. Set the admin password

1. In the repository on GitHub, go to **Settings → Secrets and variables → Actions → New repository secret**.
2. Name: `ADMIN_PASSWORD`. Secret: a password you'll remember, ideally four or more random words. Click **Add secret**.
3. Go to **Actions → Deploy → Run workflow**.

Now `/admin/` shows a sign-in box. You stay signed in on that browser for 30 days, and there's a **Sign out** link next to the title. After 10 wrong tries in 15 minutes, sign-in pauses for 15 minutes. To change the password, update the secret and run the workflow again.

<details><summary>Optional: Cloudflare Access instead of (or as well as) the password</summary>

In Zero Trust, add a Self-hosted application for your `workers.dev` host with the paths `admin`, `api/admin` and `oauth`, allowing only your email. Then add the repository variables `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the application's AUD tag), and run the workflow. Once both are set, either an Access sign-in or the password opens the admin page.
</details>

### 5. Phone alerts (Pixel)

Nothing to set up in GitHub. The Worker makes up its own private ntfy topic, and the admin page's **Phone alerts** section walks you through it on the phone:

1. Install the ntfy app from the Play Store and allow notifications.
2. Open the admin page on the Pixel and tap **Subscribe in the ntfy app**.
3. Tap **Send a test alert**.

Keep the topic private: anyone who knows it can read the alerts. To use a topic of your own instead, add it as a GitHub secret named `NTFY_TOPIC` and run the workflow.

**Pushover** instead: create an application at pushover.net and add these to GitHub:

- the secrets `PUSHOVER_TOKEN` (the app token) and `PUSHOVER_USER` (your user key)
- the variable `ALERT_PROVIDER` set to `pushover`

Then **Run workflow**.

### 5b. Text reminders to Mary's phone (Twilio)

The Worker can text Mary at each dose time, and again at "remind again" if she hasn't answered, from a dedicated Android phone running SMS Gateway for Android (or, optionally, a Twilio number). Her reply of OK (or yes, done, I took them, 👍) confirms the dose, so the 60-minute alert to your phone still works the same way. Anything else she texts is passed on to your phone. If none of a dose's texts can be sent, you're alerted; Mary never gets an error.

1. Create a Twilio account, upgrade it, buy a local number and register it for texting (A2P 10DLC, Sole Proprietor). Follow the [step-by-step setup guide](https://claude.ai/artifact/KyuxvgXMKMCQuwYg2kkbfe). Use `<kiosk address>/texting-privacy` and `<kiosk address>/texting-terms` as the privacy policy and terms links in the registration.
2. Add two GitHub secrets: `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` (both on the Twilio Console home page), then **Run workflow**.
3. In the admin page's **Text reminders** section, click **Connect Twilio**. It finds your number and points its incoming texts at `/sms/twilio`, so you never paste a webhook address into Twilio.
4. Add your own phone as the **Test number** and Mary's mobile, and do the text part of the dry run. Then tick **Text Mary her reminders** and Save.

Incoming texts are checked against Twilio's `X-Twilio-Signature`, so nobody else can confirm a dose. Every text in and out is listed under **Recent texts**.

### 6. Connect Google Calendar

The kiosk reads the calendar through its **secret address**, so there's no Google Cloud project and no sign-in. Do this on a computer, with the admin page open.

1. Open [Google Calendar settings](https://calendar.google.com/calendar/r/settings).
2. On the left, under **Settings for my calendars**, click your calendar (usually your name).
3. Click **Integrate calendar**. Find **Secret address in iCal format** and click the copy icon at its right end.
4. In the admin page's **Calendar** box, paste it and click **Save**. The page checks the address and lists the first few `(Mary)` events it found.

Only events whose title starts with `(Mary)` reach the kiosk. Changes show up within 15 minutes (Google itself can take a few minutes longer to update the feed); **Sync calendar now** fetches at once. The address is stored encrypted. If you ever click **Reset** next to it in Google, paste the new one.

<details><summary>Advanced: Google sign-in instead</summary>

The older route reads the Calendar API with a read-only OAuth sign-in. It needs a Google Cloud project: enable the Calendar API, publish an External OAuth consent screen with the `calendar.readonly` scope, create a Web client with the redirect URI `https://mary-kiosk.<subdomain>.workers.dev/oauth/google/callback`, and add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as GitHub secrets. A **Connect with Google sign-in** button then appears in the admin page's Status box. A saved iCal address takes priority over it.
</details>

If you'd like to try the screens before connecting a calendar, set the variable `CALENDAR_SOURCE` to `mock` and run the workflow. That uses `mock/events.json`. Delete the variable afterwards and run it again.

### Optional settings (repository variables)

| Variable | Default | What it does |
|---|---|---|
| `TIMEZONE` | `America/New_York` (in `wrangler.jsonc`) | Mary's time zone. Every dose time and "Tuesday morning" uses it. |
| `CALENDAR_ID` | `primary` | Google sign-in route only: use another calendar. (With the iCal address, just paste that calendar's address.) |
| `CALENDAR_SOURCE` | `google` | `mock` for the sample events |
| `ALERT_PROVIDER` | `ntfy` | `pushover` to use Pushover |
| `PUBLIC_URL` | worked out from your subdomain | Set this only if you add a custom domain |

The kiosk key and the key that encrypts the calendar address are generated on the first deploy and kept on the Worker. You never need to see them: the admin page's **Kiosk setup** gives you the link for the Chromebook.

### 7. Fill in the admin page

- **Photos**: easiest from the Pixel. Once, open the admin page in Chrome on the phone and tap **Add Mary's kiosk to this phone** in the Photos box (or ⋮ → Add to Home screen → Install). From then on, in Google Photos select pictures → **Share** → **Mary's kiosk**. They're shrunk to screen size and uploaded; duplicates are skipped. Captions ("Molly, your niece") and People (for event-linked photos) are optional and can be added later under each photo. **Choose photos to add** in the admin page works too.
- **Medication schedule**: set the three times, upload a photo of each pillbox compartment, tick **On**, Save. Nothing reminds until a dose is on.
- **Settings**: Coming up 3 or 7 days, morning Today time, minutes before events, and the night screen's hours.
- **Events**: add display text where the calendar title isn't what Mary should read.

### 8. Set up the Chromebook

The kiosk only needs Chrome. Linux on the Chromebook isn't used.

1. Check its Auto Update Expiration date: Settings → About ChromeOS → Additional details. Past that date Chrome keeps working but gets no security updates, so plan on replacing the device eventually.
2. Plug it in. Settings → Device → Power: **When idle: Keep display on** (for both charging and battery), and turn off "Sleep when cover is closed".
3. Sign in with the dedicated Google account (spec option A).
4. In the admin page, **Kiosk setup → Show setup link**, and open that link once in Chrome on the Chromebook. It stores the key and removes it from the address bar.
5. Chrome menu → **Cast, save and share → Install page as app**. Open the installed app, then make it full screen (the full-screen key, or right-click its shelf icon → New window → Full screen). Pin it to the shelf. If the app's settings (Settings → Apps → Manage your apps) offer **Open at login**, turn that on so it comes back after a restart.
6. Tap the screen once after each start: that unlocks the chime, which ChromeOS blocks until a first touch. (With option B, the managed kiosk license, autoplay can be allowed by policy.)
7. Turn the volume to low-medium, flip into tent mode, and watch for the first heartbeat under Status.

### 8b. Or an Amazon Fire HD 10 (the current display)

1. Install **Fully Kiosk Browser** (or use Chrome), and keep the tablet plugged in with the screen set never to turn off.
2. Open the setup link from **Kiosk setup** once on the tablet, then set the kiosk address as Fully's start page.
3. In Fully's settings, turn on **Advanced Web Settings → Enable JavaScript Interface** if your licence allows it, so the night screen can lower the backlight. Without it, the night screen is just very dark.
4. Tap the screen once after each start to unlock the chime.

### 9. Do the dry run

Before anyone relies on the medication loop, follow [docs/dry-run.md](docs/dry-run.md).

## Local development (optional)

Only needed if you change the code on a computer that runs Node 20+.

```sh
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open http://127.0.0.1:8790/admin/ (the sign-in is skipped locally by `ADMIN_DEV_BYPASS=1`), turn on the doses, then open http://127.0.0.1:8790/#setup=dev-kiosk-token-change-me for the kiosk. The mock calendar is used locally. `curl http://127.0.0.1:8790/__scheduled` runs the cron once.

```sh
npm test          # wording and dose logic
npm run type-check
```

When you change kiosk code, bump `APP_VERSION` in both `src/env.ts` and `public/app/app.js`, and the cache name in `public/sw.js` if you add files.

## Not built yet

The optional MCP endpoint (asking Claude "Did Mary take her noon pills?") from phase 4. It needs the same OAuth setup as the Spotify MCP server, so it's a separate piece of work. The menu has room for a third button when one is wanted.
