# Saathi

## Run locally

Install Node.js 18 or newer, then run this from the project folder:

```powershell
node server.js
```

Open `http://localhost:3000`. Keep the server running while using the app. Customer accounts and bookings are stored centrally in `data/saathi.json`, so customers and admins must use the same server address. The default listener is loopback only.

## Admin access

Local admin email defaults to `admin@saathi.in`. Without SAATHI_ADMIN_PASSWORD the local server prints a random temporary password at startup. It changes on restart. For deployment configure both admin environment variables through hosting secrets.

Use HTTPS and a production-grade database and authentication setup before deploying publicly. Existing bookings created by the earlier browser-only prototype are stored in that browser's local storage and do not automatically appear on the shared server; customers need to create an account and booking on the server-backed app.

## Customer and admin apps

Open /customer/ for Saathi Customer or /admin/ for Saathi Admin. Install each from its own page over HTTPS or localhost. Each app has its own icon, launch URL and session. Existing users should sign in again after this upgrade. Both apps share the same server. The admin app includes booking status filters, assignment controls and private sharing links. On iPhone use Safari > Share > Add to Home Screen. After the first online visit, the app shell can load offline. Account access, bookings and tracking require a connection.

## Container deployment

Build the Dockerfile and run one instance behind HTTPS at the domain root. Set SAATHI_ADMIN_EMAIL and a unique SAATHI_ADMIN_PASSWORD (16+ characters) through hosting secrets. Mount writable persistent storage at /app/data for user node. Never publish the data directory. This demo uses a JSON store and in-memory sessions. Restarts invalidate logins and sharing links.

After assigning a booking, create an assistant link in the admin dashboard. Send it privately to the assigned assistant. Anyone holding the link can submit positions for that booking. The assistant must start sharing and leave the page open. My bookings refreshes every ten seconds. The booking card follows the latest GPS position on a Leaflet map. The circle shows GPS accuracy. Map tiles come from OpenStreetMap and require an internet connection. Open in Maps opens a snapshot. The card clears when sharing stops or a fix reaches 45 seconds old.

## Free hosting

Use the saathi branch of https://github.com/seadra11/saathi and render.yaml. Both apps run on one Render Free service. Set DATABASE_URL to the pooled TLS connection string of a dedicated Neon Free database. Set SAATHI_ADMIN_EMAIL and a unique SAATHI_ADMIN_PASSWORD (16+ characters) in Render. Keep all three values out of source control. Tables are initialized at startup.

Use /customer/ and /admin/ on the assigned HTTPS domain. Inactive instances sleep, so the first request can take longer. Accounts and bookings persist in Postgres. Sessions and temporary location shares expire on restart. Local JSON records are not uploaded. Monitor both free tier quotas.
