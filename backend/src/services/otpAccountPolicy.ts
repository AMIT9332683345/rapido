import { HttpError } from '../utils/httpError.js';

export function assertOtpAccountEligible(
  intent: 'login' | 'registration',
  accountExists: boolean,
): void {
  if (intent === 'login' && !accountExists) {
    throw HttpError.notFound('No account found for this mobile number.');
  }
}
