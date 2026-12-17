const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const file = process.env.SESSION_DB_PATH || path.resolve(__dirname, '../../data/sessions.sqlite');
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new Database(file);
const idleLimit = 30 * 86400000;
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, data BLOB NOT NULL, sequence INTEGER DEFAULT 0, updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS system_names (
    account_gateway TEXT PRIMARY KEY, name TEXT NOT NULL
  );
`);
const purge = db.prepare('DELETE FROM sessions WHERE updated < ?');
purge.run(Date.now() - idleLimit);

function sessionId(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Only the browser holds the random key needed to recover the provider credentials.
function encrypt(token, session) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(token, 'hex'), iv);
  const { token: bearer, sessionId, systems, gatewayId, userId } = session;
  const data = JSON.stringify({ token: bearer, sessionId, systems, gatewayId, userId });
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

function createSession(providerSession) {
  const token = crypto.randomBytes(32).toString('hex');
  purge.run(Date.now() - idleLimit);
  db.prepare('INSERT INTO sessions (id, data, updated) VALUES (?, ?, ?)')
    .run(sessionId(token), encrypt(token, providerSession), Date.now());
  return token;
}

function saveSession(token, providerSession) {
  db.prepare('UPDATE sessions SET data = ? WHERE id = ?')
    .run(encrypt(token, providerSession), sessionId(token));
}

function getSession(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const id = sessionId(token);
  const row = db.prepare('SELECT data FROM sessions WHERE id = ? AND updated >= ?')
    .get(id, Date.now() - idleLimit);
  if (!row) return null;
  const { data } = row;
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(token, 'hex'), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(-16));
  const providerSession = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString());
  return {
    providerSession,
    seqState: {
      queueKey: id,
      next() {
        const result = db.prepare('UPDATE sessions SET sequence = sequence + 1 WHERE id = ? RETURNING sequence').get(id);
        if (!result) throw new Error('Session ended');
        return result.sequence;
      },
    },
  };
}

function systemNameKey(userId, gatewayId) {
  return sessionId(JSON.stringify([String(userId), String(gatewayId)]));
}

function getSystemName(userId, gatewayId) {
  if (!userId) return null;
  return db.prepare('SELECT name FROM system_names WHERE account_gateway = ?')
    .get(systemNameKey(userId, gatewayId))?.name;
}

function setSystemName(userId, gatewayId, name) {
  db.prepare('INSERT OR REPLACE INTO system_names (account_gateway, name) VALUES (?, ?)')
    .run(systemNameKey(userId, gatewayId), name);
}

function deleteSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId(token));
}

function extractTokenFromRequest(req) {
  const explicit = req.headers['x-session-token'];
  if (typeof explicit === 'string' && explicit.length > 0) {
    return explicit;
  }

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice('Bearer '.length);
  }

  return null;
}

function sanitizeProviderLogin(raw) {
  const clone = JSON.parse(JSON.stringify(raw || {}));
  if (clone && clone.D && clone.D.JT) {
    clone.D.JT = '[REDACTED]';
  }
  return clone;
}

function touchSession(token) {
  const session = getSession(token);
  if (session) {
    db.prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(Date.now(), sessionId(token));
  }
  return session;
}

function stats() {
  return {
    activeSessions: db.prepare('SELECT count(*) AS n FROM sessions WHERE updated >= ?').get(Date.now() - idleLimit).n,
  };
}

module.exports = {
  getSystemName,
  setSystemName,
  createSession,
  saveSession,
  getSession,
  deleteSession,
  extractTokenFromRequest,
  sanitizeProviderLogin,
  touchSession,
  stats,
};
