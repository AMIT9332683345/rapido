import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { isDemoOtpMode } from '../config/env.js';

export function generateLoginOtp(): string {
  return String(randomInt(100_000, 1_000_000));
}

export async function hashLoginOtp(otp: string): Promise<string> {
  return bcrypt.hash(otp, 11);
}

export async function verifyLoginOtp(otp: string, hash: string): Promise<boolean> {
  return bcrypt.compare(otp, hash);
}

export function getDemoOtp(otp: string): string | undefined {
  return isDemoOtpMode ? otp : undefined;
}
