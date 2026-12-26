"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
if (process.env.NODE_ENV === "production" || !["127.0.0.1","localhost","::1"].includes(HOST)) {
  if (!process.env.SAATHI_ADMIN_EMAIL || !process.env.SAATHI_ADMIN_PASSWORD ||
      process.env.SAATHI_ADMIN_PASSWORD.length < 16 || process.env.SAATHI_ADMIN_PASSWORD === "use-a-strong-private-password") {
    throw Error("Set a private SAATHI_ADMIN_EMAIL and a unique SAATHI_ADMIN_PASSWORD of at least 16 characters.");
  }
}
// Local admin settings are excluded from Git and deployment builds.
const localEnv = path.join(__dirname, ".env.local");
if (process.env.NODE_ENV !== "production" && ["127.0.0.1", "localhost", "::1"].includes(HOST) && fs.existsSync(localEnv)) {
  process.loadEnvFile(localEnv);
}
const adminPassword = process.env.SAATHI_ADMIN_PASSWORD || crypto.randomBytes(18).toString("base64url");
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "saathi.json");
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const sessions = new Map();
// Keep only the latest fix in memory. Reissuing a link revokes the old one.
const shares = new Map();
function pruneShares() {
  for (const [id, share] of shares) {
    if (share.until <= Date.now()) shares.delete(id);
    else if (share.fix && Date.now() - share.fix.at >= 45000) delete share.fix;
  }
}
setInterval(pruneShares, 10000).unref();
const assistantContacts = [
  { name: "Riya Sharma", phone: "+919876543210", initials: "RS" },
  { name: "Aarav Mehta", phone: "+919876543211", initials: "AM" },
  { name: "Neha Kapoor", phone: "+919876543212", initials: "NK" }
];

if (process.env.RENDER && !process.env.DATABASE_URL) {
  throw Error("DATABASE_URL is required on Render; refusing ephemeral storage.");
}
const db = process.env.DATABASE_URL ? new (require("pg").Pool)({
  connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 15000
}) : null;
if (db) db.on("error", error => console.error("Database connection error", error.code));
else fs.mkdirSync(DATA_DIR, { recursive: true });

async function initializeDatabase() {
  await db.query("CREATE TABLE IF NOT EXISTS saathi_users (email text PRIMARY KEY, profile jsonb NOT NULL)");
  await db.query("CREATE TABLE IF NOT EXISTS saathi_bookings (id uuid PRIMARY KEY, customer uuid NOT NULL, details jsonb NOT NULL)");
  await db.query("CREATE INDEX IF NOT EXISTS saathi_customer_idx ON saathi_bookings(customer)");
}

async function findBooking(id) {
  if (!db) return readStore().bookings.find(b => b.id === id);
  const result = await db.query("SELECT details FROM saathi_bookings WHERE id = $1", [id]);
  return result.rows[0]?.details;
}

function readStore() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return {
      users: Array.isArray(data.users) ? data.users : [],
      bookings: Array.isArray(data.bookings) ? data.bookings : []
    };
  } catch (error) {
    if (error.code === "ENOENT") return { users: [], bookings: [] };
    throw error;
  }
}

function writeStore(store) {
  const temporaryFile = DATA_FILE + ".tmp";
  fs.writeFileSync(temporaryFile, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryFile, DATA_FILE);
}

const allowedOrigins = new Set(["https://saathi-uylu.onrender.com", "capacitor://localhost", "https://localhost", "http://localhost"]);
function corsHeaders(request) {
  const origin = request?.headers?.origin;
  return allowedOrigins.has(origin) ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" } : {};
}

function send(response, status, payload, request) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(request || response._saathiRequest)
  });
  response.end(JSON.stringify(payload));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let tooLarge = false;
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
        tooLarge = true;
        body = "";
      }
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        return;
      }
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("Request body must be a JSON object."), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function publicUser(user) {
  return { name: user.name, email: user.email, phone: user.phone || "", role: user.role };
}

function createSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { user, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

function getSession(request) {
  const header = request.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return session;
}

function validString(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

async function handleApi(request, response, url) {
  if (request.method === "POST" && url.pathname === "/api/location") {
    return readBody(request).then(body => {
      pruneShares();
      const share = shares.get(body.id);
      if (!share || share.key !== body.key) return send(response, 403, { error: "Link expired or replaced. Ask the admin for a new link." });
      if (body.stop === true) {
        shares.delete(body.id);
      } else if (body.info === true) {
        return send(response, 200, { trip: share.trip });
      } else {
        const { lat, lng, accuracy } = body;
        if (![lat, lng, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0)
          return send(response, 400, { error: "Invalid coordinates." });
        share.fix = { lat, lng, accuracy, at: Date.now() };
      }
      return send(response, 200, { ok: true });
    });
  }
  if (request.method === "POST" && url.pathname === "/api/signup") {
    return readBody(request).then(async (body) => {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!validString(body.name, 60) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          password.length < 8 || password.length > 200 || !validString(body.phone, 20)) {
        return send(response, 400, { error: "Enter a name, valid email, phone number and password (at least 8 characters)." });
      }
      const store = db ? null : readStore();
      if (store && store.users.some((user) => user.email === email)) {
        return send(response, 409, { error: "An account already exists for that email." });
      }
      const salt = crypto.randomBytes(16).toString("hex");
      const user = {
        id: crypto.randomUUID(),
        name: body.name.trim(),
        email,
        phone: body.phone.trim(),
        salt,
        passwordHash: hashPassword(password, salt),
        role: "customer"
      };
      if (db) {
        const result = await db.query("INSERT INTO saathi_users(email, profile) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING email", [email,user]);
        if (!result.rows.length) return send(response, 409, { error: "An account already exists for that email." });
      } else {
        store.users.push(user);
        writeStore(store);
      }
      return send(response, 201, { token: createSession(user), user: publicUser(user) });
    });
  }

  if (request.method === "POST" && url.pathname === "/api/login") {
    return readBody(request).then(async (body) => {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (body.role === "admin") {
        const adminEmail = (process.env.SAATHI_ADMIN_EMAIL || "admin@saathi.in").toLowerCase();
        if (email !== adminEmail || !safeEqual(password, adminPassword)) {
          return send(response, 401, { error: "Admin email or password is incorrect." });
        }
        const admin = { name: "Saathi Admin", email: adminEmail, role: "admin" };
        return send(response, 200, { token: createSession(admin), user: publicUser(admin) });
      }
      const user = db
        ? (await db.query("SELECT profile FROM saathi_users WHERE email=$1", [email])).rows[0]?.profile
        : readStore().users.find((item) => item.email === email);
      if (!user || !safeEqual(hashPassword(password, user.salt), user.passwordHash)) {
        return send(response, 401, { error: "Email or password is incorrect." });
      }
      return send(response, 200, { token: createSession(user), user: publicUser(user) });
    });
  }

  if (request.method === "POST" && url.pathname === "/api/logout") {
    const header = request.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    sessions.delete(token);
    return send(response, 200, { ok: true });
  }

  const session = getSession(request);
  if (request.method === "GET" && url.pathname === "/api/session") {
    if (!session) return send(response, 401, { error: "Please sign in again." });
    return send(response, 200, { user: publicUser(session.user) });
  }

  if (!session) return send(response, 401, { error: "Please sign in to continue." });

  const invite = url.pathname.match(/^\/api\/bookings\/([a-f0-9-]+)\/share$/i);
  if (request.method === "POST" && invite) {
    if (session.user.role !== "admin") return send(response, 403, { error: "Admin only." });
    const booking = await findBooking(invite[1]);
    if (booking?.status !== "assigned") return send(response, 404, { error: "Assigned booking not found." });
    const key = crypto.randomBytes(32).toString("hex");
    const trip = [assistantContacts[booking.assistantIndex].name, booking.place, booking.date, booking.time].join(" · ");
    shares.set(booking.id, { key, trip, until: Date.now() + 4 * 3600000 });
    return send(response, 200, { key });
  }

  if (request.method === "GET" && url.pathname === "/api/bookings") {
    pruneShares();
    const admin = session.user.role === "admin";
    let bookings;
    if (db) {
      const result = await db.query("SELECT details FROM saathi_bookings" + (admin ? "" : " WHERE customer=$1"), admin ? [] : [session.user.id]);
      bookings = result.rows.map(row => row.details);
    } else {
      bookings = readStore().bookings.filter(b => admin || b.userId === session.user.id);
    }
    if (session.user.role === "customer") {
      for (const booking of bookings) {
        const fix = shares.get(booking.id)?.fix;
        if (booking.status === "assigned" && fix) booking.location = fix;
      }
    }
    return send(response, 200, { bookings });
  }

  if (request.method === "POST" && url.pathname === "/api/bookings") {
    if (session.user.role !== "customer") return send(response, 403, { error: "Only customers can create bookings." });
    return readBody(request).then(async (body) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date) || !/^\d{2}:\d{2}$/.test(body.time) ||
          !validString(body.place, 100) || (body.notes && (typeof body.notes !== "string" || body.notes.length > 180))) {
        return send(response, 400, { error: "Enter a valid date, time and meeting place." });
      }
      const today = new Date().toISOString().slice(0, 10);
      if (body.date < today) return send(response, 400, { error: "Choose today or a future date." });
      const booking = {
        id: crypto.randomUUID(),
        userId: session.user.id,
        userName: session.user.name,
        userEmail: session.user.email,
        userPhone: session.user.phone,
        date: body.date,
        time: body.time,
        place: body.place.trim(),
        notes: (body.notes || "").trim(),
        status: "pending",
        assistantIndex: null,
        createdAt: Date.now()
      };
      if (db) {
        await db.query("INSERT INTO saathi_bookings(id,customer,details) VALUES ($1,$2,$3)", [booking.id, booking.userId, booking]);
      } else {
        const store = readStore();
        store.bookings.push(booking);
        writeStore(store);
      }
      return send(response, 201, { booking });
    });
  }

  const bookingAction = url.pathname.match(/^\/api\/bookings\/([a-f0-9-]+)$/i);
  if (request.method === "PATCH" && bookingAction) {
    if (session.user.role !== "admin") return send(response, 403, { error: "Only admins can update bookings." });
    return readBody(request).then(async (body) => {
      if (body.status !== "assigned" && body.status !== "denied") {
        return send(response, 400, { error: "Choose assigned or denied status." });
      }
      const store = db ? null : readStore();
      const booking = db ? await findBooking(bookingAction[1]) : store.bookings.find((item) => item.id === bookingAction[1]);
      if (!booking) return send(response, 404, { error: "Booking not found." });
      if (booking.status !== "pending") return send(response, 409, { error: "This booking has already been reviewed." });
      if (body.status === "assigned") {
        booking.status = "assigned";
        const count = db
          ? Number((await db.query("SELECT count(*) AS total FROM saathi_bookings WHERE details->>'status'='assigned'")).rows[0].total)
          : store.bookings.filter(item => item.status === "assigned").length;
        booking.assistantIndex = count % assistantContacts.length;
      } else {
        booking.status = "denied";
      }
      if (db) {
        const updated = await db.query("UPDATE saathi_bookings SET details=$1 WHERE id=$2 AND details->>'status'='pending' RETURNING id", [booking, booking.id]);
        if (!updated.rows.length) return send(response, 409, { error: "This booking has already been reviewed." });
      } else writeStore(store);
      return send(response, 200, { booking });
    });
  }

  return send(response, 404, { error: "API route not found." });
}

const assets = new Map([
  ["/leaflet.js", "text/javascript"],
  ["/leaflet.css", "text/css"],
  ["/admin.webmanifest", "application/manifest+json"],
  ...[180,192,512].map(size => ["/icon-admin-" + size + ".png", "image/png"]),
  ["/manifest.webmanifest", "application/manifest+json"],
  ["/install.js", "text/javascript"],
  ["/sw.js", "text/javascript"],
  ...[180,192,512].map(size => ["/icon-" + size + ".png", "image/png"])
]);

const server = http.createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  response._saathiRequest = request;
  if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
    response.writeHead(204, {
      ...corsHeaders(request),
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400"
    });
    return response.end();
  }
  if (request.method === "GET" && assets.has(url.pathname)) {
    response.writeHead(200, { "Content-Type": assets.get(url.pathname), "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, url.pathname.slice(1))).pipe(response);
  }
  if (request.method === "GET" && url.pathname === "/share") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    return fs.createReadStream(path.join(__dirname, "share.html")).pipe(response);
  }
  if (request.method === "GET" && ["/customer", "/admin"].includes(url.pathname)) {
    response.writeHead(302, { Location: url.pathname + "/" });
    return response.end();
  }
  if (request.method === "GET" && ["/customer/", "/admin/"].includes(url.pathname)) {
    const admin = url.pathname === "/admin/";
    let html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8")
      .replace(/<title>.*?<\/title>/, admin ? "<title>Saathi Admin</title>" : "<title>Saathi Customer</title>");
    if (admin) html = html.replace("/manifest.webmanifest", "/admin.webmanifest").replaceAll('href="/icon-', 'href="/icon-admin-');
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return response.end(html);
  }
  if (url.pathname.startsWith("/api/")) {
    Promise.resolve(handleApi(request, response, url)).catch((error) => {
      if (response.headersSent || response.destroyed) return;
      if (error.status) return send(response, error.status, { error: error.message });
      console.error("Saathi API error:", error);
      send(response, 500, { error: "Something went wrong. Please try again." });
    });
    return;
  }
  if (request.method !== "GET" || (url.pathname !== "/" && url.pathname !== "/index.html")) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff"
  });
  fs.createReadStream(path.join(__dirname, "index.html")).pipe(response);
});

function startServer() {
server.listen(PORT, HOST, () => {
  console.log(`Saathi is available at http://localhost:${PORT}`);
  console.log(`Admin login: ${process.env.SAATHI_ADMIN_EMAIL || "admin@saathi.in"}`);
  if (!process.env.SAATHI_ADMIN_PASSWORD) {
    console.warn("Temporary local admin password:", adminPassword);
  }
});
}
if (db) initializeDatabase().then(startServer).catch(error => {
  console.error("Database initialization failed", error.code);
  process.exit(1);
});
else startServer();
