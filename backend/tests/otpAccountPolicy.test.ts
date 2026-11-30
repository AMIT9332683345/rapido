import test from 'node:test';
import assert from 'node:assert/strict';
import { assertOtpAccountEligible } from '../src/services/otpAccountPolicy.js';

test('rejects login OTP requests when the account does not exist', () => {
  assert.throws(
    () => assertOtpAccountEligible('login', false),
    (error: { status?: number; message?: string }) =>
      error.status === 404 && error.message === 'No account found for this mobile number.',
  );
});

test('allows existing-account login and explicit registration requests', () => {
  assert.doesNotThrow(() => assertOtpAccountEligible('login', true));
  assert.doesNotThrow(() => assertOtpAccountEligible('registration', false));
});
