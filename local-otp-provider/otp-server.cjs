'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const BODY_LIMIT = 8 * 1024;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT = 150;
const IDENTIFIER_LIMIT = 254;
const ACCOUNT_ID_LIMIT = 128;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createOtpProvider(options = {}) {
  const nodeEnv = options.nodeEnv || process.env.NODE_ENV || 'development';
  const demoMode = options.demoMode ?? process.env.DEMO_OTP_MODE === 'true';
  const secret = options.secret || process.env.OTP_SECRET || '';
  const origins = options.origins || [
    ...String(process.env.OTP_ALLOWED_ORIGINS || '').split(','),
    ...String(process.env.FRONTEND_URL || '').split(','),
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:3000',
  ].map((origin) => origin.trim()).filter(Boolean);
  const config = {
    host: options.host || process.env.OTP_HOST || '127.0.0.1',
    port: options.port ?? Number(process.env.OTP_PORT || 4000),
    secret,
    demoMode,
    ttlMs: options.ttlMs ?? Number(process.env.LOGIN_OTP_TTL_MINUTES || 5) * 60_000,
    maxAttempts: options.maxAttempts ?? Number(process.env.LOGIN_OTP_MAX_ATTEMPTS || 5),
    resendMs: options.resendMs ?? Number(process.env.LOGIN_OTP_RESEND_SECONDS || 30) * 1_000,
    maxSends: options.maxSends ?? Number(process.env.LOGIN_OTP_MAX_SENDS_PER_HOUR || 5),
    origins,
  };

  if (nodeEnv === 'production') {
    throw new Error('The local OTP provider must not run in production.');
  }
  if (Buffer.byteLength(secret) < 32) {
    throw new Error('OTP_SECRET must contain at least 32 characters.');
  }
  if (origins.includes('*')) {
    throw new Error('OTP_ALLOWED_ORIGINS must list explicit origins; wildcard CORS is not allowed.');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('OTP_PORT must be a valid TCP port.');
  }
  if (!Number.isInteger(config.ttlMs) || config.ttlMs < 1000) {
    throw new Error('OTP validity must be at least one second.');
  }
  if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1) {
    throw new Error('OTP_MAX_ATTEMPTS must be a positive integer.');
  }
  if (!Number.isInteger(config.resendMs) || config.resendMs < 0) {
    throw new Error('OTP_RESEND_SECONDS must be a non-negative integer.');
  }
  if (!Number.isInteger(config.maxSends) || config.maxSends < 1) {
    throw new Error('LOGIN_OTP_MAX_SENDS_PER_HOUR must be a positive integer.');
  }
  if (nodeEnv !== 'test' && (
    config.ttlMs > 5 * 60_000 ||
    config.maxAttempts > 5 ||
    config.resendMs < 30_000 ||
    config.maxSends > 5
  )) {
    throw new Error('Demo OTP limits may not exceed the safe 5-minute, 5-attempt, 30-second and 5-send defaults.');
  }

  const challenges = new Map();
  const requestHits = new Map();

  function digest(key, requestId, code) {
    return crypto
      .createHmac('sha256', config.secret)
      .update(`${key}\0${requestId}\0${code}`)
      .digest();
  }

  function safeEqual(left, right) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function send(res, status, payload) {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(status === 204 ? undefined : JSON.stringify(payload));
  }

  function rateLimited(ip, now) {
    const hits = (requestHits.get(ip) || []).filter((hit) => now - hit < RATE_WINDOW_MS);
    if (hits.length >= RATE_LIMIT) {
      requestHits.set(ip, hits);
      return true;
    }
    hits.push(now);
    requestHits.set(ip, hits);
    return false;
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        const error = new Error('Request body is too large.');
        error.status = 413;
        throw error;
      }
      chunks.push(chunk);
    }

    if (size === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      const error = new Error('Request body must be valid JSON.');
      error.status = 400;
      throw error;
    }
  }

  function validateChallengeBody(body, route) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return 'Request body must be a JSON object.';
    }
    if (typeof body.appId !== 'string' || !/^[a-zA-Z0-9._-]{1,60}$/.test(body.appId)) {
      return 'appId is required and must contain only letters, numbers, dots, underscores or hyphens.';
    }
    if (typeof body.accountId !== 'string' || !body.accountId.trim() || body.accountId.length > ACCOUNT_ID_LIMIT) {
      return 'A valid accountId is required.';
    }
    if (typeof body.identifier !== 'string' || !body.identifier.trim() || body.identifier.length > IDENTIFIER_LIMIT) {
      return 'A valid account identifier is required.';
    }
    if (!['login', 'registration'].includes(body.intent)) {
      return 'intent must be login or registration.';
    }
    if (route === 'verify') {
      if (typeof body.requestId !== 'string' || !UUID_PATTERN.test(body.requestId)) {
        return 'A valid requestId is required.';
      }
      if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) {
        return 'Enter the 6-digit OTP.';
      }
    }
    return null;
  }

  function challengeKey(body) {
    const appId = body.appId.trim();
    const accountId = body.accountId.trim();
    const identifier = body.identifier.trim().toLowerCase();
    return JSON.stringify([appId, accountId, identifier]);
  }

  function issue(body) {
    const now = Date.now();
    const key = challengeKey(body);
    const previous = challenges.get(key);
    let windowStart = now;
    let sends = 1;

    if (previous) {
      const waitMs = config.resendMs - (now - previous.lastSentAt);
      if (waitMs > 0) {
        return {
          status: 429,
          body: {
            error: `Wait ${Math.ceil(waitMs / 1000)} seconds before requesting another OTP.`,
            code: 'OTP_COOLDOWN',
          },
        };
      }
      const inWindow = now - previous.windowStart < 60 * 60 * 1000;
      if (inWindow && previous.sends >= config.maxSends) {
        return {
          status: 429,
          body: { error: 'OTP request limit reached. Try again later.', code: 'OTP_RATE_LIMIT' },
        };
      }
      windowStart = inWindow ? previous.windowStart : now;
      sends = inWindow ? previous.sends + 1 : 1;
    }

    const requestId = crypto.randomUUID();
    const code = String(crypto.randomInt(100_000, 1_000_000));
    challenges.set(key, {
      requestId,
      intent: body.intent,
      hash: digest(key, requestId, code),
      expiresAt: now + config.ttlMs,
      attempts: 0,
      lastSentAt: now,
      windowStart,
      sends,
    });

    return {
      status: 200,
      body: {
        ok: true,
        requestId,
        expiresInSeconds: Math.floor(config.ttlMs / 1000),
        resendInSeconds: Math.ceil(config.resendMs / 1000),
        ...(config.demoMode ? { demoOtp: code } : {}),
      },
    };
  }

  function verify(body) {
    const key = challengeKey(body);
    const challenge = challenges.get(key);
    const now = Date.now();
    if (!challenge || challenge.requestId !== body.requestId || challenge.intent !== body.intent) {
      return { status: 401, body: { error: 'OTP request not found or no longer active.', code: 'OTP_INVALID' } };
    }
    if (now >= challenge.expiresAt) {
      challenges.delete(key);
      return { status: 401, body: { error: 'OTP expired. Request a new one.', code: 'OTP_EXPIRED' } };
    }
    if (challenge.attempts >= config.maxAttempts) {
      return { status: 429, body: { error: 'Too many incorrect attempts. Request a new OTP.', code: 'OTP_LOCKED' } };
    }

    challenge.attempts += 1;
    if (!safeEqual(digest(key, body.requestId, body.code), challenge.hash)) {
      const locked = challenge.attempts >= config.maxAttempts;
      return {
        status: locked ? 429 : 401,
        body: {
          error: locked ? 'Too many incorrect attempts. Request a new OTP.' : 'Incorrect OTP.',
          code: locked ? 'OTP_LOCKED' : 'OTP_INCORRECT',
          attemptsRemaining: Math.max(0, config.maxAttempts - challenge.attempts),
        },
      };
    }

    challenges.delete(key);
    return { status: 200, body: { ok: true, verified: true } };
  }

  async function handle(req, res) {
    const origin = req.headers.origin;
    if (origin && !config.origins.includes(origin)) {
      return send(res, 403, { error: 'Origin is not allowed.', code: 'ORIGIN_DENIED' });
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-otp-secret');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return send(res, 204, {});

    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, { ok: true, service: 'local-otp-provider' });
    }
    if (req.method !== 'POST' || !['/otp/issue', '/otp/verify'].includes(pathname)) {
      return send(res, 404, { error: 'Not found.', code: 'NOT_FOUND' });
    }

    const now = Date.now();
    const ip = req.socket.remoteAddress || 'unknown';
    if (rateLimited(ip, now)) {
      return send(res, 429, { error: 'Too many requests. Slow down and retry.', code: 'RATE_LIMITED' });
    }
    const suppliedSecret = req.headers['x-otp-secret'];
    if (!safeEqual(typeof suppliedSecret === 'string' ? suppliedSecret : '', config.secret)) {
      return send(res, 401, { error: 'Unauthorized.', code: 'UNAUTHORIZED' });
    }
    if (!config.demoMode) {
      return send(res, 503, { error: 'Demo OTP mode is disabled.', code: 'DEMO_OTP_DISABLED' });
    }

    try {
      const body = await readJson(req);
      const route = pathname === '/otp/issue' ? 'issue' : 'verify';
      const validationError = validateChallengeBody(body, route);
      if (validationError) return send(res, 400, { error: validationError, code: 'INVALID_REQUEST' });
      const result = route === 'issue' ? issue(body) : verify(body);
      return send(res, result.status, result.body);
    } catch (error) {
      return send(res, error.status || 400, {
        error: error.status ? error.message : 'Could not process OTP request.',
        code: error.status === 413 ? 'BODY_TOO_LARGE' : 'INVALID_REQUEST',
      });
    }
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('[otp-provider] Unhandled request error:', error.message);
      if (!res.headersSent) {
        send(res, 500, { error: 'Internal OTP provider error.', code: 'INTERNAL_ERROR' });
      } else {
        res.destroy();
      }
    });
  });
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, challenge] of challenges) {
      if (now >= challenge.expiresAt) challenges.delete(key);
    }
    for (const [ip, hits] of requestHits) {
      const activeHits = hits.filter((hit) => now - hit < RATE_WINDOW_MS);
      if (activeHits.length) requestHits.set(ip, activeHits);
      else requestHits.delete(ip);
    }
  }, 60_000);
  cleanupTimer.unref();
  server.on('close', () => clearInterval(cleanupTimer));

  return { server, config };
}

if (require.main === module) {
  try {
    const provider = createOtpProvider();
    provider.server.listen(provider.config.port, provider.config.host, () => {
      console.log(`[otp-provider] Listening on http://${provider.config.host}:${provider.config.port}`);
    });
    provider.server.on('error', (error) => {
      console.error('[otp-provider] Failed to listen:', error.message);
      process.exitCode = 1;
    });
    process.on('SIGINT', () => provider.server.close(() => process.exit(0)));
    process.on('SIGTERM', () => provider.server.close(() => process.exit(0)));
  } catch (error) {
    console.error('[otp-provider] Failed to start:', error.message);
    process.exitCode = 1;
  }
}

module.exports = { createOtpProvider };
