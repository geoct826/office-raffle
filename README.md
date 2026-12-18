# Summit Raffle

A Firebase-hosted interoffice raffle web application for Google Workspace teams. Employees sign in with their company Google account, receive a fixed set of unique 9-digit raffle tickets, and allocate them across prizes. Admins manage prizes, control the raffle schedule, and run cryptographically random winner drawings.

---

## Features

### Participant View (`public/index.html`)
- **Google Workspace Sign-In:** Restricted to verified Google accounts on the configured company domain.
- **Ticket Wallet Header:** Displays the user's name, avatar, Remaining / Entered / Total ticket counters, and a live list of their unallocated 9-digit ticket numbers.
- **Prize Cards:** Shows each prize's photo (or emoji fallback), title, description, the user's entry count, their assigned 9-digit ticket badges, and `+1 Ticket` / `−` / `+All` controls.
- **Instant Optimistic UI:** Ticket adjustments update the UI immediately and sync sequentially via a coalesced queue so rapid clicks never drop or collide.
- **Progressive Loading:** Renders prizes in batches of 12 with automatic scroll-to-load (`IntersectionObserver`), preconnected Storage, and graceful emoji fallbacks if an image fails to load.
- **Winner Announcements:** Once the raffle closes and winners are drawn, each prize card highlights the winner's name and winning ticket number.

### Admin Panel (`public/admin.html`)
- **Admin Allowlist:** Add or remove authorized admins (bootstrap admins are defined in `config.env`).
- **Raffle Schedule & Controls:** Configure the raffle title, automatic close time, default tickets per person (`1–25`, locked while the raffle is open), multiple-wins toggle, and manual Close / Reopen controls.
- **Prize Management:** Add, edit, or delete prizes with optional photos. Uploaded photos are automatically resized (max 600px) and compressed to WebP (with JPEG fallback) with `immutable` browser caching. Deleting a prize releases its tickets back to participants and cleans up its photo from Storage.
- **Winner Selection:** Draw winners for all prizes at once or individually (with Redraw and Clear All Winners support).
- **On-Demand Participant & Entry Tracking:** Loads participant names, emails, ticket usage, and per-prize entry counts on demand via **Load Participants / Refresh** (avoiding unnecessary Firestore reads on page load), with per-participant Delete.

---

## How It Works

### Architecture
- **Frontend:** Static HTML + ES modules (`public/index.html`, `public/admin.html`, `public/shared.js`, `public/config.js`) served via Firebase Hosting.
- **Backend (`functions/index.js`):** Node.js 22 Cloud Functions (2nd gen `onCall`) handle all sensitive mutations inside Firestore transactions:
  - `registerParticipant` — On first sign-in, creates `raffle_participants/{email}` with `defaultTickets` unique random 9-digit ticket numbers and reserves each number in `raffle_tickets/{ticketNumber}` to guarantee global uniqueness.
  - `adjustTickets` — Moves a user's pre-assigned tickets between unallocated (`prizeId: null`) and a target prize while the raffle is open. Reads only 3 documents per call (`config`, target `prize`, caller `participant`).
  - `drawWinners` — Admin-only; requires the raffle to be closed. Flattens all placed tickets for each prize, sorts by 9-digit `ticketNumber` ascending, shuffles prize order with a CSPRNG Fisher-Yates shuffle (when `allowMultipleWins` is off), picks winners via `crypto.randomInt`, writes `winner`, `winnerName`, and `winningTicketNumber` to each prize, and records an immutable entry in `raffle_audit_log`.
  - `clearWinners`, `deletePrize`, `deleteParticipant` — Admin-only lifecycle operations with batched cleanup.
- **Security Rules (`firestore.rules`, `storage.rules`):**
  - Enforce verified Google Sign-In on the configured company domain and pinned `APP_ID`.
  - Participants can only read their own `raffle_participants/{email}` document; all ticket/participant writes go exclusively through Cloud Functions.
  - `winner`, `winnerName`, and `winningTicketNumber` on prizes are locked against direct client edits.
  - `raffle_tickets` is locked (`allow read, write: if false`) — accessed only by Cloud Functions via Admin SDK.
  - Firebase Storage allows workspace reads and admin-only image uploads (`< 5 MB`, `image/*`).

### Firestore Data Model (`/artifacts/{APP_ID}/public/data/...`)
- `raffle_settings/config` — Raffle title, `defaultTickets`, `closeTime`, `isManuallyClosed`, `allowMultipleWins`, `adminEmails`.
- `raffle_prizes/{prizeId}` — Title, description, icon, optional `imageUrl`, `winner`, `winnerName`, `winningTicketNumber`, `createdAt`.
- `raffle_participants/{email}` — `email`, `displayName`, `totalTickets`, and embedded `tickets: [{ ticketNumber, prizeId }]` (1 document per user for minimal read costs).
- `raffle_tickets/{ticketNumber}` — Server-side uniqueness reservation (`{ ticketNumber, email, createdAt }`).
- `raffle_audit_log/{logId}` — Immutable record of every draw and winner-clear action.

---

## Project Structure

```text
├── config.env                  # Single source of truth for company domain, app ID, and bootstrap admins
├── scripts/
│   └── sync-config.js          # Generates functions/.env, public/config.js, firestore.rules, storage.rules
├── rules/
│   ├── firestore.rules.tmpl    # Firestore rules template
│   └── storage.rules.tmpl      # Storage rules template
├── firestore.rules             # Generated — do not edit by hand
├── storage.rules               # Generated — do not edit by hand
├── firebase.json               # Firebase Hosting, Functions, Firestore, Storage, and CSP config
├── functions/
│   ├── index.js                # Cloud Functions (2nd gen onCall)
│   ├── package.json
│   └── .env                    # Generated — do not edit by hand
└── public/
    ├── index.html              # Participant app
    ├── admin.html              # Admin panel
    ├── shared.js               # Shared Firebase init & helpers
    └── config.js               # Generated — do not edit by hand
```

---

## Setup & Deployment

### Prerequisites
- Node.js 22+
- Firebase CLI (`npm install -g firebase-tools`)
- A Firebase project on the **Blaze** plan (required for 2nd gen Cloud Functions and Firebase Storage)

### 1. Configure Firebase Services (One-Time)
In the [Firebase Console](https://console.firebase.google.com/):
1. **Authentication:** Enable **Google** sign-in provider. Under **Settings → Authorized domains**, ensure `<project-id>.firebaseapp.com` (and any custom domain) is listed.
2. **Firestore Database:** Create a Standard edition Firestore database.
3. **Firebase Storage:** Click **Get Started** in Storage (choose `us-central1`, `us-west1`, or `us-east1` to stay within the monthly no-cost quota).
4. **Web App Config:** Register a Web App under **Project settings → Your apps** and copy its config values into `config.env` below.

### 2. Configure `config.env`
Edit `config.env` at the project root. Every company-, project-, and deployment-specific value lives here:

```env
APP_ID=default-office-raffle
COMPANY_DOMAIN=yourcompany.com
ADMIN_EMAILS=admin1@yourcompany.com,admin2@yourcompany.com

RAFFLE_TITLE_DEFAULT=Office Raffle
MAX_TICKETS_PER_PERSON=25
FUNCTIONS_REGION=us-central1
STORAGE_MAX_UPLOAD_MB=5

FIREBASE_API_KEY=your-api-key
FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
FIREBASE_PROJECT_ID=your-project
FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
FIREBASE_MESSAGING_SENDER_ID=123456789012
FIREBASE_APP_ID=1:123456789012:web:abcdef123456

# Optional: redirect .web.app to .firebaseapp.com so origin matches authDomain
REDIRECT_FROM_HOST=your-project.web.app
REDIRECT_TO_HOST=your-project.firebaseapp.com
```

#### Configuration Reference

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `APP_ID` | Yes | — | Firestore and Storage path segment (`artifacts/{APP_ID}/...`) for this raffle instance. Letters, digits, and dashes only. |
| `COMPANY_DOMAIN` | Yes | — | Bare Google Workspace domain allowed to sign in (no `@`, e.g. `yourcompany.com`). Enforced in client UI, Cloud Functions, and security rules. |
| `ADMIN_EMAILS` | Yes | — | Comma-separated bootstrap admin emails on `@COMPANY_DOMAIN`. Additional admins can be managed in `/admin.html`. |
| `RAFFLE_TITLE_DEFAULT` | No | `Office Raffle` | Fallback page title and header shown before an admin sets a custom title in `/admin.html`. |
| `MAX_TICKETS_PER_PERSON` | No | `25` | Server-side upper bound on tickets per participant (positive integer). Enforced in Cloud Functions. |
| `FUNCTIONS_REGION` | No | `us-central1` | Cloud Functions deployment region (e.g. `us-central1`, `us-east1`, `europe-west1`). Used by both `functions/index.js` and the browser client. |
| `STORAGE_MAX_UPLOAD_MB` | No | `5` | Maximum prize photo upload size in MB (positive integer). Enforced in `storage.rules`. |
| `FIREBASE_API_KEY` | Yes | — | Firebase Web App `apiKey`. |
| `FIREBASE_AUTH_DOMAIN` | Yes | — | Firebase Web App `authDomain` (typically `<project-id>.firebaseapp.com`). Also added to the Hosting CSP `frame-src`. |
| `FIREBASE_PROJECT_ID` | Yes | — | Firebase project ID. Written to `public/config.js`, `.firebaserc`, and the Hosting CSP `frame-src` in `firebase.json`. |
| `FIREBASE_STORAGE_BUCKET` | Yes | — | Firebase Storage bucket (typically `<project-id>.firebasestorage.app`). |
| `FIREBASE_MESSAGING_SENDER_ID` | Yes | — | Firebase Web App `messagingSenderId`. |
| `FIREBASE_APP_ID` | Yes | — | Firebase Web App `appId`. |
| `REDIRECT_FROM_HOST` | No | *(blank)* | Optional hostname to redirect away from (e.g. `<project-id>.web.app`). Must be set together with `REDIRECT_TO_HOST`; leave both blank to disable. |
| `REDIRECT_TO_HOST` | No | *(blank)* | Optional target hostname for the redirect (e.g. `<project-id>.firebaseapp.com`). |

Then run the sync script to generate `functions/.env`, `public/config.js`, `firestore.rules`, `storage.rules`, `firebase.json`, and `.firebaserc`:

```bash
node scripts/sync-config.js
```

### 3. Install Function Dependencies
```bash
cd functions && npm install && cd ..
```

### 4. Deploy
```bash
firebase login
firebase deploy --only firestore:rules,storage,functions,hosting
```

> **Note:** `scripts/sync-config.js` writes `.firebaserc` from `FIREBASE_PROJECT_ID`, so `firebase use` is optional unless you manage multiple environments. Anytime you change `config.env`, re-run `node scripts/sync-config.js` before deploying.

---

## Running a Raffle

1. **Before opening:** Visit `/admin.html`, set the **Raffle Title**, **Default Tickets per Person** (must be set while the raffle is closed), **Close Time**, and add prizes (with optional photos).
2. **Open the raffle:** Click **Reopen Raffle** in `/admin.html` and share the site URL with participants.
3. **Close & Draw:** Once the close time passes (or you click **Close Raffle Now**), click **Draw All Winners** or draw prizes individually.
---

## License

This project is licensed under the [MIT License](LICENSE). You are free to use, copy, modify, and redistribute it, provided the copyright notice is kept.
