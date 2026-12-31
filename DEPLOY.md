# marchub DSA Registration — Razorpay + Admin Panel

Small one-service website: public registration page with Razorpay Checkout, server-side payment signature verification, persistent registration storage, and a password-protected admin panel where you can view registrations and change course names.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Public registration page (courses loaded from server, Razorpay Checkout) |
| `admin.html` | Admin panel (registrations, CSV export, course names/fees, settings) |
| `server.js` | Node.js API, Razorpay order creation & HMAC verification, storage |
| `package.json` | Dependencies (`mongodb`) and start script |
| `render.yaml` | One-click Render Blueprint config |

## 1. Required environment variables

| Variable | Value |
| --- | --- |
| `RAZORPAY_KEY_ID` | Your Razorpay key ID (defaults to `rzp_live_TgdmsHZApPXErX`) |
| `RAZORPAY_KEY_SECRET` | **Required.** The secret that matches the key ID above, from Razorpay Dashboard → Settings → API Keys |
| `ADMIN_PASSWORD` | **Required.** Password for `/admin.html` |
| `MONGODB_URI` | **Recommended.** MongoDB Atlas connection string so registrations persist across server restarts |
| `MONGODB_DB` | `marchub_dsa` (keeps data separate from your main `marchub` database) |

> **Important:** If `MONGODB_URI` is not set, registrations are stored in `data/db.json`. On Render the filesystem is ephemeral, so data **WILL be lost** on restart/redeploy/sleep. The admin panel shows a storage warning in this mode. Use MongoDB Atlas (recommended) or a Render persistent disk.

> A `rzp_live_...` key ID must be paired with its **live** secret. If you only have test keys, set **both** `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` to the test pair.

## 2. Deploy to Render (live server, free)

**Option A — Blueprint (recommended)**
1. Push this repository (with `render.yaml` at the repo root) to GitHub.
2. Open <https://dashboard.render.com> → **New** → **Blueprint**.
3. Connect the GitHub repo. Render detects `render.yaml` and asks for the `sync: false` secrets:
   - `RAZORPAY_KEY_SECRET`
   - `ADMIN_PASSWORD`
   - `MONGODB_URI`
4. Click **Apply**. Your site goes live at `https://marchub-dsa-registration.onrender.com`.

**Option B — Manual Web Service**
1. Render Dashboard → **New** → **Web Service** → connect repo.
2. Settings:
   - Root Directory: `dsa-payment`
   - Runtime: `Node`
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Health Check Path: `/api/health`
3. Add the environment variables from the table above.
4. Click **Create Web Service**.

## 3. Local testing

```powershell
cd dsa-payment
npm install
$env:RAZORPAY_KEY_SECRET = "your_razorpay_secret"
$env:ADMIN_PASSWORD = "choose-a-strong-password"
# optional:
$env:MONGODB_URI = "mongodb+srv://..."
npm start
```

Open:
- Website: <http://localhost:3000>
- Admin: <http://localhost:3000/admin.html>
- Health check: <http://localhost:3000/api/health>

## 4. Using the admin panel

- Sign in at `/admin.html` with `ADMIN_PASSWORD`.
- **Registrations**: search/filter, change status (Pending / Confirmed / Rejected), add notes, delete, export CSV. Only payments whose Razorpay signature verified successfully are marked `PAID`.
- **Courses**: add a course, rename it, change fee, or hide/delete it. The public registration page loads its course list live from `/api/courses`, so changes appear immediately. Past registrations keep the course name they signed up with.
- **Settings**: edit the two highlight blocks on the public page (program heading + description, class timing heading + description), class meeting link, the registration confirmation message (when payments are off), the post-payment confirmation message, and the **Enable Razorpay online payments** toggle.

### Disconnecting / reconnecting Razorpay checkout
Online payment is **OFF by default**. In that mode the form saves registrations directly via `POST /api/registrations` (shown as `PENDING` in the admin panel) and never opens Razorpay Checkout or creates an order.
After your domain is approved in Razorpay Dashboard, open **Admin Panel → Settings**, tick **Enable Razorpay online payments**, and click **Save Settings**. The form immediately switches to Razorpay checkout again — no code change or redeploy needed. Untick it anytime to disconnect payment again.

## 5. Payment flow (security notes)

1. Browser submits student details → `POST /api/orders`.
2. Server creates a Razorpay order through `https://api.razorpay.com/v1/orders` using Basic Auth with your key ID + secret, and saves a `PENDING` registration with the order ID.
3. Razorpay Checkout collects payment and returns `razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`.
4. Browser calls `POST /api/verify`. Server recomputes `HMAC-SHA256(order_id + "|" + payment_id, secret)` and compares with `timingSafeEqual`. Only on a match is the registration marked `PAID`.
5. Admin endpoints require a 24-hour HMAC-signed bearer token; the password is never sent to the browser.

### If Razorpay checkout stays on the UPI / QR scanner after payment
Some UPI/QR payments complete on the server but Razorpay's browser callback doesn't fire, leaving the scanner open. This app handles that in three ways:
- `POST /api/verify-order` queries Razorpay's `GET /v1/payments?order_id=...` API and marks the registration `PAID` as soon as the payment is `captured`.
- The page polls this endpoint every 5 seconds while checkout is open and automatically closes the scanner and shows the success screen once payment is captured.
- An **"Already paid? Check payment status"** button lets the student manually reconcile at any time.

Optional webhook for extra reliability: in Razorpay Dashboard → **Webhooks**, add `https://<your-service>.onrender.com/api/razorpay/webhook` for `payment.captured` and `order.paid` events, set a webhook secret, and set `RAZORPAY_WEBHOOK_SECRET` in your server env vars.

### If UPI fails with "Payment blocked as website does not match registered website(s)"
This is a **Razorpay account-level domain restriction**, not a code bug. Razorpay marks the payment `failed` (`captured: false`) and no money is debited, so the registration correctly stays `PENDING`. Fix it in your Razorpay Dashboard:
1. Go to **Settings → Account and product settings → Business website details → App/Website URLs**.
2. Add and get approved for your live domain: `https://marchub-dsa-registration-1.onrender.com` (and your custom domain if you use one).
3. If it is already listed, contact Razorpay Support with the failed order ID (e.g. `order_UIGt2aMEfZP8KM`) and ask which domain was rejected.

The checkout now closes the scanner automatically on `payment.failed` and shows the exact Razorpay error instead of leaving the scanner open.

## 6. Verify deployment

- `GET https://your-url/api/health` → `paymentConfigured: true`, `adminPasswordSet: true`, `storage: "mongodb"` (or `"file"`).
- Register once with a small real payment, then check `/admin.html` for the `PAID` record and its Razorpay payment ID in the dashboard (and in Razorpay Dashboard → Payments).


## Permanent storage setup (fix for disappearing registrations)

1. Fix/create MongoDB Atlas credentials (Database Access user + password). In Network Access allow `0.0.0.0/0` (or Render egress IPs).
2. Build the URI (URL-encode password if it has special chars):
   `mongodb+srv://<user>:<password>@marchub.nuu7uqj.mongodb.net/?retryWrites=true&w=majority&appName=marchub`
3. In Render → service → Environment, set:
   - `MONGODB_URI` = the URI above
   - `MONGODB_DB` = `marchub_dsa`
4. Save and redeploy. Verify:
   - `GET /api/health` shows `"storage":"mongodb","persistent":true`
   - Admin dashboard shows green "Storage: MongoDB connected (permanent)".
5. Once connected, registrations are permanent and survive restarts/redeploys. Any existing local `data/db.json` records are auto-migrated to MongoDB on first connect.
