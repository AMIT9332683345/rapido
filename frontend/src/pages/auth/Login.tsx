import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, Info, Phone } from 'lucide-react';
import { AuthLayout } from './AuthLayout';
import { RoleTabs } from './RoleTabs';
import { Button, Field, FullPageLoader, Input, PasswordInput } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { errorMessage } from '../../lib/api';
import { homeForRole } from '../../lib/session';
import type { Role } from '../../types';
import { APP_NAME } from '../../config';

function coerceRole(value: string | null): Role {
  return value === 'rider' || value === 'admin' ? value : 'customer';
}

export default function Login() {
  const [params, setParams] = useSearchParams();
  const role = coerceRole(params.get('role'));
  const next = params.get('next');
  const { session, isRestoringSession, login, requestOtp, verifyOtp } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();

  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [developmentOtp, setDevelopmentOtp] = useState<string | null>(null);
  const [resendCountdown, setResendCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (resendCountdown <= 0) return;
    const timer = window.setTimeout(() => setResendCountdown((seconds) => seconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [resendCountdown]);

  if (isRestoringSession) return <FullPageLoader label="Restoring your session…" />;

  if (session) {
    return <Navigate to={next && next.startsWith(homeForRole(session.role)) ? next : homeForRole(session.role)} replace />;
  }

  const changeRole = (value: Role) => {
    const updated = new URLSearchParams(params);
    updated.set('role', value);
    updated.delete('next');
    setParams(updated, { replace: true });
    setError(null);
    setOtpRequested(false);
    setDevelopmentOtp(null);
    setOtp('');
    setResendCountdown(0);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (mobile.replace(/\D/g, '').length !== 10) {
      setError('Enter a valid 10 digit Indian mobile number.');
      return;
    }
    if (role === 'admin' && !password) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    try {
      if (role !== 'admin' && !otpRequested) {
        const result = await requestOtp(role, mobile);
        if (result.registrationRequired) {
          navigate(`/register?role=${role}`, {
            state: {
              mobile,
              otpRequested: true,
              developmentOtp: result.developmentOtp,
              resendInSeconds: result.resendInSeconds,
            },
          });
          return;
        }
        setDevelopmentOtp(result.developmentOtp ?? null);
        setOtpRequested(true);
        setResendCountdown(result.resendInSeconds);
        toast.success('OTP sent. Enter it below to continue.');
        return;
      }
      if (role !== 'admin' && otp.length !== 6) {
        setError('Enter the 6-digit OTP.');
        return;
      }
      const result = role === 'admin' ? await login(mobile, password) : await verifyOtp(role, mobile, otp);
      toast.success(`Welcome back, ${result.user.name.split(' ')[0]}.`);
      navigate(
        next && next.startsWith(homeForRole(result.role)) ? next : homeForRole(result.role),
        { replace: true },
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const resendOtp = async () => {
    setError(null);
    setBusy(true);
    try {
      const result = await requestOtp(role as 'customer' | 'rider', mobile);
      setDevelopmentOtp(result.developmentOtp ?? null);
      setResendCountdown(result.resendInSeconds);
      toast.success('A new OTP has been sent.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const titles: Record<Role, { title: string; subtitle: string }> = {
    customer: {
      title: 'Welcome back',
      subtitle: 'Sign in to book a bike across Gosaba. Your rides and saved places are waiting.',
    },
    rider: {
      title: 'Rider sign in',
      subtitle: 'Go online, accept nearby requests and track your daily earnings.',
    },
    admin: {
      title: 'Operations sign in',
      subtitle: 'Admin access is provisioned by the operator. Use your assigned credentials.',
    },
  };

  return (
    <AuthLayout title={titles[role].title} subtitle={titles[role].subtitle}>
      <RoleTabs value={role} onChange={changeRole} />

      <form onSubmit={submit} className="mt-5 space-y-4">
        <Field label="Mobile number" hint="+91 · 10 digits">
          <Input
            value={mobile}
            onChange={(event) => setMobile(event.target.value.replace(/[^\d]/g, '').slice(0, 10))}
            placeholder="98765 43210"
            inputMode="numeric"
            autoComplete="tel"
            icon={<Phone size={17} />}
            disabled={busy || otpRequested}
          />
        </Field>

        {role === 'admin' ? <Field label="Password">
          <PasswordInput
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Your password"
            autoComplete="current-password"
            disabled={busy}
          />
        </Field> : otpRequested ? <Field label="One-time password" hint="Valid for 5 minutes">
          <Input value={otp} onChange={(event) => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit OTP" inputMode="numeric" autoComplete="one-time-code" disabled={busy} />
        </Field> : null}

        {developmentOtp ? (
          <div className="rounded-2xl border border-mango/40 bg-mango-100 px-3.5 py-3 text-[12.5px] text-ink">
            <p className="font-semibold">Development OTP</p>
            <p className="mt-1 font-mono text-lg font-bold tracking-[0.2em]">{developmentOtp}</p>
            <p className="mt-1 text-[11px] text-muted">Visible only outside production. Connect SMS/WhatsApp before launch.</p>
          </div>
        ) : null}

        {error ? (
          <p className="rounded-2xl bg-danger-100 px-3.5 py-2.5 text-[12.5px] font-medium leading-relaxed text-danger">
            {error}
          </p>
        ) : null}

        <Button type="submit" size="lg" block loading={busy} icon={<ArrowRight size={18} />}>
          {role === 'admin' ? 'Sign in' : otpRequested ? 'Verify OTP' : 'Send OTP'}
        </Button>
      </form>

      {role !== 'admin' && otpRequested ? (
        <div className="mt-4 flex items-center justify-between gap-3 text-[12px] text-muted">
          <span>
            {resendCountdown > 0 ? `Resend code in ${resendCountdown}s` : 'Didn’t receive a code?'}
          </span>
          <button
            type="button"
            onClick={() => void resendOtp()}
            disabled={busy || resendCountdown > 0}
            className="font-semibold text-ink underline decoration-mango decoration-2 underline-offset-4 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Resend OTP
          </button>
        </div>
      ) : null}

      {role === 'admin' ? (
        <div className="mt-5 flex gap-2.5 rounded-2xl border border-line bg-white p-3.5 text-[12px] leading-relaxed text-muted">
          <Info size={16} className="mt-0.5 shrink-0 text-teal" />
          <p>
            There is no default admin password. An admin account is created once by the
            operator from the backend environment variables.
          </p>
        </div>
      ) : (
        <div className="mt-6 text-center text-[13px] text-muted">
          {otpRequested ? <button type="button" onClick={() => { setOtpRequested(false); setOtp(''); setDevelopmentOtp(null); }} className="font-semibold text-ink underline decoration-mango decoration-2 underline-offset-4">Use a different number</button> : null}
          {!otpRequested ? <p>
          New to {APP_NAME}?{' '}
          <Link
            to={`/register?role=${role}`}
            className="font-semibold text-ink underline decoration-mango decoration-2 underline-offset-4"
          >
            {role === 'rider' ? 'Register as a rider' : 'Create an account'}
          </Link>
          </p> : null}
        </div>
      )}

      <div className="mt-6 flex items-center justify-center gap-4 text-[11.5px] text-muted">
        <Link to="/" className="hover:text-ink">
          Back to home
        </Link>
        <span className="h-3 w-px bg-line" />
        <Link to={`/login?role=${role === 'customer' ? 'rider' : 'customer'}`} className="hover:text-ink">
          {role === 'customer' ? 'Rider access' : 'Customer access'}
        </Link>
      </div>
    </AuthLayout>
  );
}
