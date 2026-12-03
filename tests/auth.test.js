// Black-box tests for the auth fixes. Starts server.js against a throwaway
// SQLite file, seeds rows directly in that file, and calls the HTTP API.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const sqlite3 = require('sqlite3');
const bcrypt = require('bcrypt');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;

let tmpDir, server, db;

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => { err ? reject(err) : resolve(row); });
  });
}

async function createUser(email, password, verified) {
  const hash = await bcrypt.hash(password, 4);
  const result = await run(
    'INSERT INTO users (email, username, password_hash, email_verified) VALUES (?, ?, ?, ?)',
    [email, email.split('@')[0], hash, verified ? 1 : 0]
  );
  return result.lastID;
}

async function post(urlPath, body, headers = {}) {
  const res = await fetch(BASE + urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habla-test-'));
  const env = {
    ...process.env,
    PORT: String(PORT),
    DB_PATH: path.join(tmpDir, 'test.db'),
    GEMINI_API_KEY: 'test-key',
    SESSION_SECRET: 'test-secret',
    NODE_ENV: 'development',
    FRONTEND_URL: BASE
  };
  delete env.APP_USER;
  delete env.APP_PASSWORD;
  delete env.RESEND_API_KEY;
  delete env.OPENAI_API_KEY;

  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('Server did not start:\n' + out)), 15000);
    server.stdout.on('data', (d) => {
      out += d;
      if (out.includes('Server running') && out.includes('email verified')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.stderr.on('data', (d) => { out += d; });
    server.on('exit', (code) => reject(new Error(`Server exited with ${code}:\n${out}`)));
  });
  db = new sqlite3.Database(env.DB_PATH);
});

after(async () => {
  if (db) await new Promise((resolve) => db.close(resolve));
  if (server) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

// Bug 1: login never selected email_verified, so every login returned 403.
test('verified user can log in', async () => {
  await createUser('verified@example.test', 'correct-horse', true);
  const res = await post('/api/auth/login', { email: 'verified@example.test', password: 'correct-horse' });
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.success, true);
});

test('wrong password on an unverified account returns 401, not its verification status', async () => {
  await createUser('pending@example.test', 'correct-horse', false);
  const res = await post('/api/auth/login', { email: 'pending@example.test', password: 'wrong-password' });
  assert.strictEqual(res.status, 401, JSON.stringify(res.body));
  assert.ok(!res.body.needsVerification);
});

test('correct password on an unverified account asks for verification', async () => {
  const res = await post('/api/auth/login', { email: 'pending@example.test', password: 'correct-horse' });
  assert.strictEqual(res.status, 403, JSON.stringify(res.body));
  assert.strictEqual(res.body.needsVerification, true);
});

// Bug 2: forgot-password returned the reset token to whoever asked.
test('forgot-password does not return the reset token', async () => {
  const userId = await createUser('reset@example.test', 'correct-horse', true);
  const res = await post('/api/auth/forgot-password', { email: 'reset@example.test' });
  assert.strictEqual(res.status, 200);
  const row = await get('SELECT token FROM reset_tokens WHERE user_id = ?', [userId]);
  assert.ok(row, 'a reset token should still be created');
  assert.ok(!JSON.stringify(res.body).includes(row.token), 'response leaked the token');
  assert.strictEqual(res.body.token, undefined);
});

// Bug 3: admin route accepted admin/secret when APP_USER/APP_PASSWORD were unset.
test('admin route rejects default credentials when none are configured', async () => {
  const res = await fetch(BASE + '/api/admin/users', {
    headers: { Authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') }
  });
  assert.notStrictEqual(res.status, 200);
});

// Bug 4: ISO expiry strings were compared as text to datetime('now'),
// so codes stayed valid until the end of the next day.
test('expired verification code is rejected', async () => {
  await createUser('expired@example.test', 'correct-horse', false);
  const expired = new Date(Date.now() - 60 * 1000).toISOString();
  await run(
    'INSERT INTO verification_codes (email, code, password_hash, username, expires_at) VALUES (?, ?, ?, ?, ?)',
    ['expired@example.test', '111111', 'x', 'expired', expired]
  );
  const res = await post('/api/auth/verify-code', { email: 'expired@example.test', code: '111111' });
  assert.strictEqual(res.status, 400, JSON.stringify(res.body));
});

test('unexpired verification code is accepted', async () => {
  await createUser('fresh@example.test', 'correct-horse', false);
  const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await run(
    'INSERT INTO verification_codes (email, code, password_hash, username, expires_at) VALUES (?, ?, ?, ?, ?)',
    ['fresh@example.test', '222222', 'x', 'fresh', future]
  );
  const res = await post('/api/auth/verify-code', { email: 'fresh@example.test', code: '222222' });
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
});

test('expired reset token is invalid, unexpired one is valid', async () => {
  const userId = await createUser('tokens@example.test', 'correct-horse', true);
  const expired = new Date(Date.now() - 60 * 1000).toISOString();
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await run('INSERT INTO reset_tokens (user_id, token, expires_at) VALUES (?, ?, ?)', [userId, 'expired-token', expired]);
  await run('INSERT INTO reset_tokens (user_id, token, expires_at) VALUES (?, ?, ?)', [userId, 'fresh-token', future]);

  const old = await (await fetch(BASE + '/api/auth/verify-reset-token?token=expired-token')).json();
  assert.strictEqual(old.valid, false);
  const fresh = await (await fetch(BASE + '/api/auth/verify-reset-token?token=fresh-token')).json();
  assert.strictEqual(fresh.valid, true);
});
