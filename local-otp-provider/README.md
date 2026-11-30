# Local OTP Provider

This dependency-free Node.js service issues and verifies six-digit OTPs for
local applications. It never sends SMS, email, or WhatsApp messages, and it
does not issue authentication tokens. Each consuming backend must verify that
the account exists before requesting an OTP and must issue its own normal
session/JWT only after successful verification.

## Run on Windows PowerShell

The provider reads the backend's existing `backend/.env`; it does not replace
that file. Add these values to it, preserving the existing entries:

```dotenv
NODE_ENV=development
DEMO_OTP_MODE=true
OTP_HOST=127.0.0.1
OTP_PORT=4000
OTP_SECRET=<at-least-32-random-characters>
OTP_ALLOWED_ORIGINS=http://localhost:5173,http://localhost:3000
```

Generate a secret locally in PowerShell:

```powershell
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$otpSecret = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
$otpSecret
```

Use the same secret in the provider and consuming backend. Keep it in server
environment configuration; never put it in frontend `.env` variables prefixed
with `VITE_`.

From `backend` start the provider:

```powershell
Set-Location 'D:\my sucessfull complite some project\rapido\backend'
$env:NODE_ENV = 'development'
$env:DEMO_OTP_MODE = 'true'
$env:OTP_SECRET = '<paste-the-generated-secret>'
npm run otp:provider
```

In another PowerShell window, start the existing API:

```powershell
Set-Location 'D:\my sucessfull complite some project\rapido\backend'
$env:NODE_ENV = 'development'
$env:DEMO_OTP_MODE = 'true'
$env:OTP_SECRET = '<paste-the-same-generated-secret>'
$env:MONGODB_URI = 'mongodb://127.0.0.1:27017/rapido_demo'
$env:JWT_SECRET = '<a-separate-random-secret-of-at-least-32-characters>'
npm run dev
```

Use an isolated development database in `MONGODB_URI`; do not run the local
demo backend against the production database.

In a third PowerShell window, start the frontend against the local API:

```powershell
Set-Location 'D:\my sucessfull complite some project\rapido\frontend'
$env:VITE_API_URL = 'http://127.0.0.1:5000/api'
$env:VITE_SOCKET_URL = 'http://127.0.0.1:5000'
npm run dev -- --host 127.0.0.1
```

Open `http://localhost:5173`. Local login OTPs are shown in the existing
verification screen. Existing customer/rider account checks, registration,
and JWT creation remain in the main backend.

## API

All `/otp/*` routes require a server-to-server `x-otp-secret` header.
`/health` is local and does not expose configuration or secrets.

### `POST /otp/issue`

The consuming backend must check account existence first. `accountId` must be
the stable ID from that app's database; `appId` namespaces challenges between
applications.

```json
{
  "appId": "my-local-app",
  "accountId": "customer-42",
  "identifier": "person@example.test",
  "intent": "login"
}
```

Returns a new `requestId`, a five-minute expiry, and a 30-second resend delay.
When `DEMO_OTP_MODE=true`, the protected server response also includes
`demoOtp`. Only the consuming backend should pass that value to its development
frontend.

### `POST /otp/verify`

```json
{
  "appId": "my-local-app",
  "accountId": "customer-42",
  "identifier": "person@example.test",
  "intent": "login",
  "requestId": "<requestId-from-issue>",
  "code": "<six-digit-code>"
}
```

A successful result is `{ "ok": true, "verified": true }`. The consumer must
then issue its own authenticated session. There is no `/validate-token`
endpoint because the provider must not replace an application's authentication
system.

### Other local applications

Call the provider **from the other application's backend**, not from browser
JavaScript. Keep `OTP_SECRET` in that backend's environment. Before `/otp/issue`,
look up the account in that application's database and pass its stable account
ID and an app-specific `appId`. On verification, call `/otp/verify` and create
the app's regular session only after it succeeds.

Example server-side integration:

```js
const account = await users.findByEmail(email);
if (!account) throw new Error('Account not found');

const providerUrl = `http://${process.env.OTP_HOST || '127.0.0.1'}:${process.env.OTP_PORT || 4000}`;
const issuedResponse = await fetch(`${providerUrl}/otp/issue`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-otp-secret': process.env.OTP_SECRET,
  },
  body: JSON.stringify({
    appId: 'other-local-app',
    accountId: String(account.id),
    identifier: account.email,
    intent: 'login',
  }),
});
if (!issuedResponse.ok) throw new Error('OTP request failed');
const challenge = await issuedResponse.json();
```

Keep the `challenge` in server state or pass the `requestId` to the frontend.
In development only, return `challenge.demoOtp` from your own backend response
to the local verification page. Submit the entered code back to your backend;
the browser must never call the provider with `OTP_SECRET`.

The provider binds to `127.0.0.1` by default, so it is reachable only from the
same computer. For another device on a trusted LAN, configure `OTP_HOST` as
`0.0.0.0`, connect using the host computer's LAN IP (not `localhost`), restrict
the firewall and `OTP_ALLOWED_ORIGINS`, and keep the API secret server-side.
Do not expose this service to the public internet.

## Security and lifecycle

- Codes use Node's cryptographic random generator; only an HMAC hash is stored.
- Each app/account/identifier gets an independent challenge and request ID.
- A resend replaces the challenge and invalidates the old code.
- Codes expire after five minutes, allow five attempts, and allow resends every
  30 seconds (with a per-account hourly send limit).
- Successful verification consumes the challenge. Codes are single-use.
- Challenges and rate counters are held in memory; restarting the provider
  invalidates active codes and clears rate counters.
- The provider refuses to start with `NODE_ENV=production`; the application
  also rejects `DEMO_OTP_MODE=true` in production.
- CORS origins are explicit; wildcard CORS and browser-side API secrets are not
  supported.
