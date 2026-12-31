'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

// ------------------------------------------------------------
// Load .env (optional, for local runs; ignored by Git)
// ------------------------------------------------------------
try {
  const envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
} catch (_) {}

// ------------------------------------------------------------
// CONFIG (set these on your live server)
// ------------------------------------------------------------
const PORT = Number(process.env.PORT || 3000);
const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || 'rzp_live_TgdmsHZApPXErX').trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();
const RAZORPAY_WEBHOOK_SECRET = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const CEO_EMAIL = (process.env.CEO_EMAIL || 'marchub2026@gmail.com').trim();
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const ROOT = __dirname;
// For permanent storage on hosts with a persistent disk (e.g. Render Disk), set DATA_DIR=/var/data
const DATA_DIR = (process.env.DATA_DIR || path.join(ROOT, 'data')).trim();
const DATA_FILE = path.join(DATA_DIR, 'db.json');

const paymentConfigured = Boolean(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);
const paymentMode = RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'live' : 'test';

// ------------------------------------------------------------
// STORAGE (MongoDB when MONGODB_URI is set, otherwise local JSON file)
// ------------------------------------------------------------
let mongoDb = null;
let fileData = null;
let storageMode = 'file';

const DEFAULT_COURSES = [
  { id: 'dsa-2week', name: 'DSA Classes (2-Week)', feePaise: 100, description: '7 PM – 8 PM · Internships for the best learners', active: true },
];

const DEFAULT_SETTINGS = {
  programTitle: '2-Week Program',
  programDesc: 'Structured sessions that build strong fundamentals fast.',
  classTime: '7 PM – 8 PM',
  classDesc: 'Evening timings that fit around your college schedule.',
  classLink: '',
  paymentEnabled: false,
  confirmationMessage: 'Thank you! Your payment is verified. We will email you once your registration is confirmed.',
  registrationMessage: 'Thank you! Your registration details have been saved. We will contact you soon with payment and class details.',
};

async function initStorage() {
  await fsp.mkdir(DATA_DIR, { recursive: true });

  if (MONGODB_URI) {
    try {
      let MongoClient;
      try {
        ({ MongoClient } = require('mongodb'));
      } catch (_) {
        throw new Error('mongodb package missing. Run npm install.');
      }
      const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 6000 });
      await client.connect();
      mongoDb = client.db(process.env.MONGODB_DB || 'marchub_dsa');
      storageMode = 'mongodb';
      const courses = mongoDb.collection('courses');
      const settings = mongoDb.collection('settings');
      const regCount = await mongoDb.collection('registrations').countDocuments();

      // Seed defaults
      if ((await courses.countDocuments()) === 0) {
        await courses.insertMany(DEFAULT_COURSES.map(c => ({ ...c })));
      }
      let seedSettings = { ...DEFAULT_SETTINGS };
      // Migrate local file data into MongoDB once (safe, non-destructive)
      try {
        const raw = await fsp.readFile(DATA_FILE, 'utf8');
        const local = JSON.parse(raw);
        if (local && local.settings && typeof local.settings === 'object') seedSettings = { ...seedSettings, ...local.settings };
        if (regCount === 0 && local && Array.isArray(local.registrations) && local.registrations.length) {
          await mongoDb.collection('registrations').insertMany(local.registrations.map(r => ({ ...r })));
          console.log('Migrated', local.registrations.length, 'local registrations to MongoDB');
        }
        if (local && Array.isArray(local.courses) && local.courses.length) {
          for (const c of local.courses) {
            await courses.updateOne({ id: c.id }, { $setOnInsert: c }, { upsert: true });
          }
        }
      } catch (_) { /* no local file */ }

      if (!(await settings.findOne({ _id: 'main' }))) {
        await settings.insertOne({ _id: 'main', ...seedSettings });
      }
      console.log('Storage: MongoDB connected (permanent)');
      return;
    } catch (err) {
      console.error('MongoDB connection failed, falling back to local file:', err.message);
      mongoDb = null;
    }
  }

  storageMode = 'file';
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    fileData = JSON.parse(raw);
  } catch (_) {
    fileData = { courses: DEFAULT_COURSES.map(c => ({ ...c })), registrations: [], settings: { ...DEFAULT_SETTINGS } };
    await persistFile();
  }
  if (!Array.isArray(fileData.courses) || fileData.courses.length === 0) {
    fileData.courses = DEFAULT_COURSES.map(c => ({ ...c }));
  }
  if (!Array.isArray(fileData.registrations)) fileData.registrations = [];
  if (!fileData.settings) fileData.settings = { ...DEFAULT_SETTINGS };
  await persistFile();
  console.warn('WARNING: Using local file storage (' + DATA_FILE + '). On Render free hosting this is temporary and can be lost on restart/redeploy. Set MONGODB_URI for permanent storage.');
  console.log('Storage: local file (' + DATA_FILE + ')');
}

let writeChain = Promise.resolve();
function persistFile() {
  // Serialize writes so concurrent requests never corrupt the JSON file.
  writeChain = writeChain.then(async () => {
    const tmp = DATA_FILE + '.tmp';
    const content = JSON.stringify(fileData, null, 2);
    await fsp.writeFile(tmp, content, 'utf8');
    try {
      await fsp.rename(tmp, DATA_FILE);
    } catch (err) {
      // OneDrive / antivirus can briefly lock the target on Windows
      await new Promise(r => setTimeout(r, 80));
      try {
        await fsp.rename(tmp, DATA_FILE);
      } catch (_) {
        await fsp.writeFile(DATA_FILE, content, 'utf8');
        await fsp.unlink(tmp).catch(() => {});
      }
    }
  });
  return writeChain;
}

const Store = {
  async getCourses(includeInactive = false) {
    if (mongoDb) {
      const q = includeInactive ? {} : { active: { $ne: false } };
      return mongoDb.collection('courses').find(q).sort({ name: 1 }).toArray();
    }
    return fileData.courses
      .filter(c => includeInactive || c.active !== false)
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  },
  async getCourse(id) {
    if (mongoDb) return mongoDb.collection('courses').findOne({ id });
    return fileData.courses.find(c => c.id === id) || null;
  },
  async addCourse(course) {
    if (mongoDb) {
      await mongoDb.collection('courses').insertOne(course);
      return course;
    }
    fileData.courses.push(course);
    await persistFile();
    return course;
  },
  async updateCourse(id, patch) {
    if (mongoDb) {
      const r = await mongoDb.collection('courses').updateOne({ id }, { $set: patch });
      return r.matchedCount > 0;
    }
    const c = fileData.courses.find(x => x.id === id);
    if (!c) return false;
    Object.assign(c, patch);
    await persistFile();
    return true;
  },
  async deleteCourse(id) {
    if (mongoDb) {
      const r = await mongoDb.collection('courses').deleteOne({ id });
      return r.deletedCount > 0;
    }
    const idx = fileData.courses.findIndex(x => x.id === id);
    if (idx < 0) return false;
    fileData.courses.splice(idx, 1);
    await persistFile();
    return true;
  },
  async getRegistrations() {
    if (mongoDb) {
      return mongoDb.collection('registrations').find({}).sort({ createdAt: -1 }).toArray();
    }
    return fileData.registrations.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  },
  async getRegistration(id) {
    if (mongoDb) return mongoDb.collection('registrations').findOne({ id });
    return fileData.registrations.find(r => r.id === id) || null;
  },
  async getRegistrationByOrder(orderId) {
    if (mongoDb) return mongoDb.collection('registrations').findOne({ orderId });
    return fileData.registrations.find(r => r.orderId === orderId) || null;
  },
  async addRegistration(reg) {
    if (mongoDb) {
      await mongoDb.collection('registrations').insertOne(reg);
      return reg;
    }
    fileData.registrations.push(reg);
    await persistFile();
    return reg;
  },
  async updateRegistration(id, patch) {
    if (mongoDb) {
      const r = await mongoDb.collection('registrations').updateOne({ id }, { $set: patch });
      return r.matchedCount > 0;
    }
    const reg = fileData.registrations.find(x => x.id === id);
    if (!reg) return false;
    Object.assign(reg, patch);
    await persistFile();
    return true;
  },
  async deleteRegistration(id) {
    if (mongoDb) {
      const r = await mongoDb.collection('registrations').deleteOne({ id });
      return r.deletedCount > 0;
    }
    const idx = fileData.registrations.findIndex(x => x.id === id);
    if (idx < 0) return false;
    fileData.registrations.splice(idx, 1);
    await persistFile();
    return true;
  },
  async getSettings() {
    if (mongoDb) {
      const s = await mongoDb.collection('settings').findOne({ _id: 'main' });
      return s ? { ...DEFAULT_SETTINGS, ...s } : { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS, ...(fileData.settings || {}) };
  },
  async saveSettings(patch) {
    if (mongoDb) {
      await mongoDb.collection('settings').updateOne({ _id: 'main' }, { $set: patch }, { upsert: true });
      return;
    }
    fileData.settings = { ...DEFAULT_SETTINGS, ...(fileData.settings || {}), ...patch };
    await persistFile();
  },
};

// ------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------
function send(res, status, data, isJson = true) {
  const body = isJson ? JSON.stringify(data) : String(data);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(body);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function readBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch (_) { throw new Error('Invalid JSON body'); }
}

function signToken() {
  const payload = Buffer.from(JSON.stringify({ sub: 'admin', exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_PASSWORD).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifyToken(token) {
  if (!token || !ADMIN_PASSWORD) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const expected = crypto.createHmac('sha256', ADMIN_PASSWORD).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return payload.sub === 'admin' && typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch (_) { return false; }
}

function isAuthed(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') && verifyToken(h.slice(7).trim());
}

function clean(str, max = 120) {
  return typeof str === 'string' ? str.trim().slice(0, max) : '';
}

function validEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Razorpay order creation using Node built-in fetch (Node 18+)
async function createRazorpayOrder(amountPaise, receipt, notes) {
  const auth = Buffer.from(RAZORPAY_KEY_ID + ':' + RAZORPAY_KEY_SECRET).toString('base64');
  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + auth,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt,
      notes,
    }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.id) {
    throw new Error(json.error && json.error.description ? json.error.description : 'Razorpay order creation failed (' + response.status + ')');
  }
  return json;
}

// Check Razorpay's server-side payment status for an order.
// Used when Checkout's browser callback never fires (e.g. UPI QR / scanner stays open).
async function fetchRazorpayPayment(orderId) {
  const auth = Buffer.from(RAZORPAY_KEY_ID + ':' + RAZORPAY_KEY_SECRET).toString('base64');
  const res = await fetch('https://api.razorpay.com/v1/payments?order_id=' + encodeURIComponent(orderId), {
    headers: { 'Authorization': 'Basic ' + auth },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error && json.error.description ? json.error.description : 'Razorpay status check failed (' + res.status + ')');
  }
  const items = Array.isArray(json.items) ? json.items : [];
  return items.find(p => p.status === 'captured' || p.status === 'authorized') || items[0] || null;
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function markRegistrationPaid(reg, paymentId, signature) {
  if (reg.status === 'PAID') return reg;
  await Store.updateRegistration(reg.id, {
    status: 'PAID',
    paymentId: paymentId || null,
    signature: signature || reg.signature || null,
    paidAt: new Date().toISOString(),
  });
  return { ...reg, status: 'PAID', paymentId };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.resolve(ROOT, '.' + rel);
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
    return send(res, 403, { error: 'Forbidden' });
  }
  try {
    const stat = await fsp.stat(full);
    if (stat.isDirectory()) return serveStatic(req, res, path.join(rel, 'index.html'));
    const buf = await fsp.readFile(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch (_) {
    send(res, 404, { error: 'Not found' });
  }
}

// ------------------------------------------------------------
// ROUTER
// ------------------------------------------------------------
async function handle(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;
  const method = req.method;

  if (method === 'OPTIONS') return send(res, 204, '');

  // ---- PUBLIC ----
  if (method === 'GET' && pathname === '/api/health') {
    return send(res, 200, {
      ok: true,
      paymentConfigured,
      paymentMode,
      razorpayKeyId: RAZORPAY_KEY_ID || null,
      adminPasswordSet: Boolean(ADMIN_PASSWORD),
      storage: storageMode,
      persistent: storageMode === 'mongodb',
      storageWarning: storageMode === 'mongodb' ? null : 'Local file storage is temporary on Render and may be lost on restart/redeploy. Set MONGODB_URI to MongoDB Atlas for permanent registration storage.',
    });
  }

  if (method === 'GET' && pathname === '/api/config') {
    const s = await Store.getSettings();
    return send(res, 200, {
      keyId: RAZORPAY_KEY_ID,
      mode: paymentMode,
      paymentConfigured,
      paymentEnabled: Boolean(paymentConfigured && s.paymentEnabled === true),
      adminEmail: CEO_EMAIL,
    });
  }

  if (method === 'GET' && pathname === '/api/courses') {
    return send(res, 200, { courses: await Store.getCourses(false) });
  }

  if (method === 'GET' && pathname === '/api/settings') {
    const s = await Store.getSettings();
    return send(res, 200, {
      programTitle: s.programTitle,
      programDesc: s.programDesc,
      classTime: s.classTime,
      classDesc: s.classDesc,
      paymentEnabled: Boolean(paymentConfigured && s.paymentEnabled === true),
      confirmationMessage: s.confirmationMessage,
      registrationMessage: s.registrationMessage,
    });
  }

  // Shared validation for public registration submission
  async function parseRegistration(body) {
    const name = clean(body.name, 80);
    const email = clean(body.email, 120).toLowerCase();
    const phone = clean(body.phone, 20);
    const year = clean(body.year, 40);
    const courseId = clean(body.courseId, 80);

    if (name.length < 2) return { error: 'Please enter your full name.' };
    if (!validEmail(email)) return { error: 'Please enter a valid email address.' };
    if (!year) return { error: 'Please select your year of studying.' };

    const course = await Store.getCourse(courseId);
    if (!course || course.active === false) return { error: 'Please select a valid course.' };

    return {
      name,
      email,
      phone,
      year,
      courseId: course.id,
      courseName: course.name,
      amountPaise: Number.isInteger(course.feePaise) && course.feePaise >= 100 ? course.feePaise : 100,
    };
  }

  // Save registration details without starting Razorpay checkout
  if (method === 'POST' && pathname === '/api/registrations') {
    const s = await Store.getSettings();
    if (s.paymentEnabled === true) {
      return send(res, 403, { error: 'Online payment is enabled. Please complete payment to register.' });
    }
    const body = await readBody(req);
    const parsed = await parseRegistration(body);
    if (parsed.error) return send(res, 400, { error: parsed.error });

    const reg = {
      id: crypto.randomUUID(),
      ...parsed,
      currency: 'INR',
      orderId: null,
      paymentId: null,
      signature: null,
      status: 'PENDING',
      adminStatus: 'Pending',
      notes: '',
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    await Store.addRegistration(reg);
    return send(res, 200, {
      ok: true,
      registrationId: reg.id,
      courseName: reg.courseName,
      message: s.registrationMessage,
    });
  }

  // Create Razorpay order
  if (method === 'POST' && pathname === '/api/orders') {
    const s = await Store.getSettings();
    if (s.paymentEnabled !== true) {
      return send(res, 403, { error: 'Online payment is currently disabled. Please submit your registration details.' });
    }
    if (!paymentConfigured) {
      return send(res, 503, {
        error: 'Razorpay is not configured on this server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET environment variables.',
      });
    }
    const body = await readBody(req);
    const parsed = await parseRegistration(body);
    if (parsed.error) return send(res, 400, { error: parsed.error });
    const { name, email, phone, year, courseId, courseName, amountPaise } = parsed;
    const id = crypto.randomUUID();
    const receipt = 'dsa_' + Date.now().toString(36) + '_' + id.slice(0, 8);

    let order;
    try {
      order = await createRazorpayOrder(amountPaise, receipt, {
        registration_id: id,
        course: courseName,
        email,
      });
    } catch (err) {
      console.error('Razorpay order error:', err.message);
      return send(res, 502, { error: 'Could not start payment: ' + err.message });
    }

    const reg = {
      id,
      name,
      email,
      phone,
      year,
      courseId,
      courseName,
      amountPaise,
      currency: 'INR',
      orderId: order.id,
      paymentId: null,
      signature: null,
      status: 'PENDING',
      adminStatus: 'Pending',
      notes: '',
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    await Store.addRegistration(reg);

    return send(res, 200, {
      orderId: order.id,
      amount: amountPaise,
      currency: 'INR',
      keyId: RAZORPAY_KEY_ID,
      registrationId: id,
      courseName,
    });
  }

  // Verify Razorpay payment signature & mark registration PAID
  if (method === 'POST' && pathname === '/api/verify') {
    if (!paymentConfigured) return send(res, 503, { error: 'Razorpay is not configured.' });
    const body = await readBody(req);
    const orderId = clean(body.razorpay_order_id, 80);
    const paymentId = clean(body.razorpay_payment_id, 80);
    const signature = clean(body.razorpay_signature, 200);
    if (!orderId || !paymentId || !signature) {
      return send(res, 400, { error: 'Missing payment details.' });
    }

    const expected = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(orderId + '|' + paymentId)
      .digest('hex');
    if (!safeEqualHex(signature, expected)) {
      return send(res, 400, { error: 'Payment signature verification failed.' });
    }

    const reg = await Store.getRegistrationByOrder(orderId);
    if (!reg) return send(res, 404, { error: 'Registration for this order was not found.' });
    if (reg.status === 'PAID') {
      return send(res, 200, { ok: true, registrationId: reg.id, paymentId: reg.paymentId, alreadyVerified: true });
    }

    await markRegistrationPaid(reg, paymentId, signature);
    return send(res, 200, { ok: true, registrationId: reg.id, paymentId });
  }

  // Reconcile payment status from Razorpay's server-side Payments API.
  // Fixes the case where UPI / QR checkout shows "scanner" after payment without firing the browser callback.
  if (method === 'POST' && pathname === '/api/verify-order') {
    if (!paymentConfigured) return send(res, 503, { error: 'Razorpay is not configured.' });
    const body = await readBody(req);
    const orderId = clean(body.orderId, 80);
    if (!/^order_[A-Za-z0-9]+$/.test(orderId)) {
      return send(res, 400, { error: 'Invalid order ID.' });
    }
    const reg = await Store.getRegistrationByOrder(orderId);
    if (!reg) return send(res, 404, { error: 'Registration for this order was not found.' });
    if (reg.status === 'PAID') {
      return send(res, 200, { ok: true, paid: true, registrationId: reg.id, paymentId: reg.paymentId, alreadyVerified: true });
    }
    try {
      const payment = await fetchRazorpayPayment(orderId);
      if (!payment) {
        return send(res, 200, { ok: false, paid: false, message: 'Payment not received yet.' });
      }
      if (payment.status === 'captured' || payment.status === 'authorized') {
        await markRegistrationPaid(reg, payment.id, null);
        return send(res, 200, { ok: true, paid: true, registrationId: reg.id, paymentId: payment.id });
      }
      if (payment.status === 'failed') {
        return send(res, 200, {
          ok: false,
          paid: false,
          failed: true,
          errorCode: payment.error_code || null,
          errorDescription: payment.error_description || 'Payment failed at Razorpay.',
          message: payment.error_description || 'Payment failed at Razorpay.',
        });
      }
      return send(res, 200, { ok: false, paid: false, message: 'Payment is processing.' });
    } catch (err) {
      console.error('Razorpay status check failed:', err.message);
      return send(res, 502, { error: 'Could not check payment status with Razorpay. Please try again shortly.' });
    }
  }

  // Optional Razorpay webhook (set RAZORPAY_WEBHOOK_SECRET in Razorpay Dashboard -> Webhooks)
  if (method === 'POST' && pathname === '/api/razorpay/webhook') {
    if (!RAZORPAY_WEBHOOK_SECRET) {
      return send(res, 503, { error: 'Webhook secret not configured.' });
    }
    const raw = await readRawBody(req);
    const expected = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
    if (!safeEqualHex(req.headers['x-razorpay-signature'], expected)) {
      return send(res, 400, { error: 'Invalid webhook signature.' });
    }
    let payload;
    try { payload = JSON.parse(raw); } catch (_) { return send(res, 400, { error: 'Invalid payload.' }); }
    const event = payload.event || '';
    const entity = payload.payload && payload.payload.payment && payload.payload.payment.entity;
    if ((event === 'payment.captured' || event === 'order.paid') && entity && entity.order_id) {
      const reg = await Store.getRegistrationByOrder(entity.order_id);
      if (reg) await markRegistrationPaid(reg, entity.id, null);
    }
    return send(res, 200, { ok: true });
  }

  // ---- ADMIN ----
  if (method === 'POST' && pathname === '/api/admin/login') {
    if (!ADMIN_PASSWORD) {
      return send(res, 503, { error: 'Admin password is not set on the server (ADMIN_PASSWORD env var).' });
    }
    const body = await readBody(req);
    const pwd = typeof body.password === 'string' ? body.password : '';
    const a = Buffer.from(pwd);
    const b = Buffer.from(ADMIN_PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return send(res, 401, { error: 'Incorrect password.' });
    }
    return send(res, 200, { ok: true, token: signToken() });
  }

  // Everything below /api/admin/ requires auth
  if (pathname.startsWith('/api/admin/')) {
    if (!isAuthed(req)) return send(res, 401, { error: 'Unauthorized. Please log in again.' });

    if (method === 'GET' && pathname === '/api/admin/registrations') {
      return send(res, 200, { registrations: await Store.getRegistrations() });
    }

    const regMatch = pathname.match(/^\/api\/admin\/registrations\/([^/]+)$/);
    if (regMatch) {
      const id = decodeURIComponent(regMatch[1]);
      if (method === 'PATCH') {
        const body = await readBody(req);
        const patch = {};
        if (typeof body.adminStatus === 'string') {
          const allowed = ['Pending', 'Confirmed', 'Rejected'];
          const st = allowed.includes(body.adminStatus) ? body.adminStatus : null;
          if (!st) return send(res, 400, { error: 'Invalid status.' });
          patch.adminStatus = st;
        }
        if (typeof body.notes === 'string') patch.notes = clean(body.notes, 500);
        const ok = await Store.updateRegistration(id, patch);
        return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Registration not found.' });
      }
      if (method === 'DELETE') {
        const ok = await Store.deleteRegistration(id);
        return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Registration not found.' });
      }
    }

    if (method === 'GET' && pathname === '/api/admin/export.csv') {
      const regs = await Store.getRegistrations();
      const headers = ['Created At', 'Name', 'Email', 'Phone', 'Year', 'Course', 'Amount (INR)', 'Payment Status', 'Razorpay Payment ID', 'Admin Status', 'Notes'];
      const lines = [headers.map(csvCell).join(',')];
      for (const r of regs) {
        lines.push([
          r.createdAt, r.name, r.email, r.phone, r.year, r.courseName,
          ((r.amountPaise || 0) / 100).toFixed(2),
          r.status, r.paymentId || '', r.adminStatus || 'Pending', r.notes || '',
        ].map(csvCell).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="marchub-registrations.csv"',
        'Cache-Control': 'no-store',
      });
      return res.end('\uFEFF' + lines.join('\r\n'));
    }

    if (method === 'GET' && pathname === '/api/admin/courses') {
      return send(res, 200, { courses: await Store.getCourses(true) });
    }

    if (method === 'POST' && pathname === '/api/admin/courses') {
      const body = await readBody(req);
      const name = clean(body.name, 100);
      if (name.length < 2) return send(res, 400, { error: 'Course name must be at least 2 characters.' });
      const feePaise = Number.isInteger(body.feePaise) && body.feePaise >= 100 ? body.feePaise : 100;
      const course = {
        id: crypto.randomUUID().slice(0, 12),
        name,
        feePaise,
        description: clean(body.description, 200),
        active: body.active !== false,
      };
      await Store.addCourse(course);
      return send(res, 201, { ok: true, course });
    }

    const courseMatch = pathname.match(/^\/api\/admin\/courses\/([^/]+)$/);
    if (courseMatch) {
      const id = decodeURIComponent(courseMatch[1]);
      if (method === 'PUT' || method === 'PATCH') {
        const body = await readBody(req);
        const patch = {};
        if (body.name !== undefined) {
          const name = clean(body.name, 100);
          if (name.length < 2) return send(res, 400, { error: 'Course name must be at least 2 characters.' });
          patch.name = name;
        }
        if (body.description !== undefined) patch.description = clean(body.description, 200);
        if (body.active !== undefined) patch.active = Boolean(body.active);
        if (body.feePaise !== undefined) {
          const fee = Number(body.feePaise);
          if (!Number.isInteger(fee) || fee < 100) return send(res, 400, { error: 'Fee must be at least ₹1 (100 paise).' });
          patch.feePaise = fee;
        }
        if (Object.keys(patch).length === 0) return send(res, 400, { error: 'Nothing to update.' });
        const ok = await Store.updateCourse(id, patch);
        return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Course not found.' });
      }
      if (method === 'DELETE') {
        const ok = await Store.deleteCourse(id);
        return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Course not found.' });
      }
    }

    if (method === 'GET' && pathname === '/api/admin/settings') {
      return send(res, 200, { settings: await Store.getSettings() });
    }

    if (method === 'PUT' && pathname === '/api/admin/settings') {
      const body = await readBody(req);
      const patch = {};
      if (body.programTitle !== undefined) patch.programTitle = clean(body.programTitle, 80);
      if (body.programDesc !== undefined) patch.programDesc = clean(body.programDesc, 200);
      if (body.classTime !== undefined) patch.classTime = clean(body.classTime, 80);
      if (body.classDesc !== undefined) patch.classDesc = clean(body.classDesc, 200);
      if (body.classLink !== undefined) patch.classLink = clean(body.classLink, 500);
      if (body.paymentEnabled !== undefined) patch.paymentEnabled = body.paymentEnabled === true;
      if (body.confirmationMessage !== undefined) patch.confirmationMessage = clean(body.confirmationMessage, 500);
      if (body.registrationMessage !== undefined) patch.registrationMessage = clean(body.registrationMessage, 500);
      await Store.saveSettings(patch);
      return send(res, 200, { ok: true, settings: await Store.getSettings() });
    }
  }

  // Static files
  if (method === 'GET' || method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }
  return send(res, 404, { error: 'Not found' });
}

// ------------------------------------------------------------
// START
// ------------------------------------------------------------
initStorage().then(() => {
  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      console.error('Server error:', err);
      if (!res.headersSent) send(res, 500, { error: 'Internal server error' });
      else res.end();
    });
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log('marchub DSA registration running on port ' + PORT);
    console.log('Razorpay: ' + (paymentConfigured ? paymentMode + ' mode (' + RAZORPAY_KEY_ID + ')' : 'NOT CONFIGURED'));
    console.log('Admin password: ' + (ADMIN_PASSWORD ? 'set' : 'NOT SET'));
  });
}).catch(err => {
  console.error('Startup failed:', err);
  process.exit(1);
});
