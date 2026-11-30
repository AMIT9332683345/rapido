'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createOtpProvider } = require('./otp-server.cjs');

const SECRET = 'a'.repeat(64);

async function withProvider(options, run) {
  const provider = createOtpProvider({
    host: '127.0.0.1',
    port: 0,
    secret: SECRET,
    demoMode: true,
    nodeEnv: 'test',
    resendMs: 0,
    ...options,
  });
  await new Promise((resolve, reject) => {
    provider.server.once('error', reject);
    provider.server.listen(0, '127.0.0.1', resolve);
  });
  const address = provider.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run({ baseUrl });
  } finally {
    await new Promise((resolve, reject) => {
      provider.server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function request(baseUrl, path, body, secret = SECRET, headers = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-otp-secret': secret,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const issueBody = {
  appId: 'rapido',
  accountId: 'customer-42',
  identifier: '9332683345',
  intent: 'login',
};

test('issues a random six-digit OTP bound to an account and request id', async () => {
  await withProvider({}, async ({ baseUrl }) => {
    const first = await request(baseUrl, '/otp/issue', issueBody);
    const second = await request(baseUrl, '/otp/issue', { ...issueBody, accountId: 'customer-43' });
    assert.equal(first.status, 200);
    assert.match(first.body.demoOtp, /^\d{6}$/);
    assert.match(first.body.requestId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(first.body.requestId, second.body.requestId);
    assert.equal(first.body.expiresInSeconds, 300);
  });
});

test('rejects incorrect codes, accepts the correct code once, and rejects reuse', async () => {
  await withProvider({}, async ({ baseUrl }) => {
    const issued = await request(baseUrl, '/otp/issue', issueBody);
    const payload = {
      ...issueBody,
      requestId: issued.body.requestId,
      code: '000000' === issued.body.demoOtp ? '000001' : '000000',
    };
    const incorrect = await request(baseUrl, '/otp/verify', payload);
    assert.equal(incorrect.status, 401);
    assert.equal(incorrect.body.code, 'OTP_INCORRECT');

    const correct = await request(baseUrl, '/otp/verify', {
      ...payload,
      code: issued.body.demoOtp,
    });
    assert.equal(correct.status, 200);
    assert.equal(correct.body.verified, true);

    const reused = await request(baseUrl, '/otp/verify', {
      ...payload,
      code: issued.body.demoOtp,
    });
    assert.equal(reused.status, 401);
  });
});

test('expires OTPs', async () => {
  await withProvider({ ttlMs: 1000 }, async ({ baseUrl }) => {
    const issued = await request(baseUrl, '/otp/issue', issueBody);
    await new Promise((resolve) => setTimeout(resolve, 1050));
    const result = await request(baseUrl, '/otp/verify', {
      ...issueBody,
      requestId: issued.body.requestId,
      code: issued.body.demoOtp,
    });
    assert.equal(result.status, 401);
    assert.equal(result.body.code, 'OTP_EXPIRED');
  });
});

test('limits verification attempts', async () => {
  await withProvider({ maxAttempts: 5 }, async ({ baseUrl }) => {
    const issued = await request(baseUrl, '/otp/issue', issueBody);
    const wrong = {
      ...issueBody,
      requestId: issued.body.requestId,
      code: issued.body.demoOtp === '000000' ? '000001' : '000000',
    };
    for (let attempt = 1; attempt < 5; attempt += 1) {
      assert.equal((await request(baseUrl, '/otp/verify', wrong)).status, 401);
    }
    assert.equal((await request(baseUrl, '/otp/verify', wrong)).status, 429);
  });
});

test('resend cooldown applies and resend invalidates the previous code', async () => {
  await withProvider({ resendMs: 1000 }, async ({ baseUrl }) => {
    const first = await request(baseUrl, '/otp/issue', issueBody);
    const tooSoon = await request(baseUrl, '/otp/issue', issueBody);
    assert.equal(tooSoon.status, 429);

    await new Promise((resolve) => setTimeout(resolve, 1050));
    const second = await request(baseUrl, '/otp/issue', issueBody);
    assert.equal(second.status, 200);
    assert.notEqual(first.body.requestId, second.body.requestId);

    const oldCode = await request(baseUrl, '/otp/verify', {
      ...issueBody,
      requestId: first.body.requestId,
      code: first.body.demoOtp,
    });
    assert.equal(oldCode.status, 401);
    const newCode = await request(baseUrl, '/otp/verify', {
      ...issueBody,
      requestId: second.body.requestId,
      code: second.body.demoOtp,
    });
    assert.equal(newCode.status, 200);
  });
});

test('limits OTP sends per account within the hourly window', async () => {
  await withProvider({ maxSends: 2 }, async ({ baseUrl }) => {
    assert.equal((await request(baseUrl, '/otp/issue', issueBody)).status, 200);
    assert.equal((await request(baseUrl, '/otp/issue', issueBody)).status, 200);
    const limited = await request(baseUrl, '/otp/issue', issueBody);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'OTP_RATE_LIMIT');
  });
});

test('isolates challenges between accounts and applications', async () => {
  await withProvider({}, async ({ baseUrl }) => {
    const issued = await request(baseUrl, '/otp/issue', issueBody);
    const isolated = await request(baseUrl, '/otp/verify', {
      ...issueBody,
      appId: 'another-app',
      requestId: issued.body.requestId,
      code: issued.body.demoOtp,
    });
    assert.equal(isolated.status, 401);
    const original = await request(baseUrl, '/otp/verify', {
      ...issueBody,
      requestId: issued.body.requestId,
      code: issued.body.demoOtp,
    });
    assert.equal(original.status, 200);
  });
});

test('requires a server-side secret and rejects production startup', async () => {
  await withProvider({}, async ({ baseUrl }) => {
    const denied = await request(baseUrl, '/otp/issue', issueBody, 'wrong-secret');
    assert.equal(denied.status, 401);
  });
  assert.throws(
    () => createOtpProvider({ secret: SECRET, demoMode: false, nodeEnv: 'production' }),
    /must not run in production/,
  );
  assert.throws(
    () => createOtpProvider({ secret: 'short', demoMode: true, nodeEnv: 'test' }),
    /at least 32 characters/,
  );
});

test('does not issue codes while demo mode is disabled', async () => {
  await withProvider({ demoMode: false }, async ({ baseUrl }) => {
    const result = await request(baseUrl, '/otp/issue', issueBody);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'DEMO_OTP_DISABLED');
    assert.equal(result.body.demoOtp, undefined);
  });
});

test('applies an explicit CORS origin allowlist', async () => {
  await withProvider({ origins: ['http://localhost:5173'] }, async ({ baseUrl }) => {
    const allowed = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const denied = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://untrusted.example' },
    });
    assert.equal(denied.status, 403);
  });
});
