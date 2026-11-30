import { env } from '../config/env.js';
import { HttpError } from '../utils/httpError.js';

interface ProviderIssueResponse {
  ok: true;
  requestId: string;
  expiresInSeconds: number;
  resendInSeconds: number;
  demoOtp?: string;
}

interface ProviderVerifyResponse {
  ok: true;
  verified: true;
}

interface ProviderError {
  error?: string;
  code?: string;
}

const appId =
  env.APP_NAME.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 60) || 'app';

function providerUrl(path: string): string {
  const host = env.OTP_HOST === '0.0.0.0' ? '127.0.0.1' : env.OTP_HOST;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `http://${formattedHost}:${env.OTP_PORT}${path}`;
}

async function providerRequest<T>(
  path: string,
  body: object,
): Promise<T> {
  if (!env.OTP_SECRET) {
    throw HttpError.unavailable('OTP_SECRET is not configured for the local OTP provider.');
  }

  let response: Response;
  try {
    response = await fetch(providerUrl(path), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-otp-secret': env.OTP_SECRET,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw HttpError.unavailable(
      'The local OTP provider is unreachable. Start it with npm run otp:provider.',
    );
  }

  let payload: ProviderIssueResponse | ProviderVerifyResponse | ProviderError;
  try {
    payload = await response.json() as typeof payload;
  } catch {
    throw HttpError.unavailable('The local OTP provider returned an invalid response.');
  }

  if (!response.ok) {
    const error = payload as ProviderError;
    throw new HttpError(
      response.status,
      error.error || 'The local OTP provider rejected the request.',
      error.code || 'OTP_PROVIDER_ERROR',
    );
  }

  return payload as T;
}

export function issueLoginOtp(input: {
  accountId: string;
  identifier: string;
  intent: 'login' | 'registration';
}): Promise<ProviderIssueResponse> {
  return providerRequest<ProviderIssueResponse>('/otp/issue', {
    appId,
    ...input,
  });
}

export async function verifyLoginOtp(input: {
  accountId: string;
  identifier: string;
  requestId: string;
  intent: 'login' | 'registration';
  code: string;
}): Promise<void> {
  await providerRequest<ProviderVerifyResponse>('/otp/verify', {
    appId,
    ...input,
  });
}
