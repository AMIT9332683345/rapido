import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { isDevOtpEnabled } from '../config/env.js';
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
  if (!isDevOtpEnabled) {
    throw HttpError.unavailable('OTP delivery is not configured for this environment.');
  }
}
