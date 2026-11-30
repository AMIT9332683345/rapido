import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env, isDevOtpEnabled } from '../config/env.js';
import { HttpError } from '../utils/httpError.js';

export function generateLoginOtp(): string {
  return String(randomInt(100_000, 1_000_000));
}

export async function hashLoginOtp(otp: string): Promise<string> {
  return bcrypt.hash(otp, 11);
}

export async function verifyLoginOtp(otp: string, hash: string): Promise<boolean> {
  return bcrypt.compare(otp, hash);
}

export function getDevelopmentOtp(otp: string): string | undefined {
  return isDevOtpEnabled ? otp : undefined;
}

export function assertOtpDeliveryConfigured(): void {
  if (!isDevOtpEnabled && (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN)) {
    throw HttpError.unavailable('OTP delivery is not configured for this environment.');
  }

  if (
    !isDevOtpEnabled &&
    !env.TWILIO_FROM_NUMBER &&
    !env.TWILIO_MESSAGING_SERVICE_SID
  ) {
    throw HttpError.unavailable('OTP sender is not configured for this environment.');
  }
}

export async function deliverLoginOtp(mobile: string, otp: string): Promise<void> {
  if (isDevOtpEnabled) return;

  assertOtpDeliveryConfigured();

  const params = new URLSearchParams({
    To: `+91${mobile}`,
    Body: `${env.APP_NAME} login verification code: ${otp}. It expires in ${env.LOGIN_OTP_TTL_MINUTES} minutes.`,
  });
  if (env.TWILIO_MESSAGING_SERVICE_SID) {
    params.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
  } else {
    params.set('From', env.TWILIO_FROM_NUMBER!);
  }

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
    },
  );

  if (!response.ok) {
    throw HttpError.unavailable('OTP could not be delivered. Please try again.');
  }
}
