import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';

export function DemoOtpPanel({
  code,
  expiresInSeconds,
}: {
  code: string;
  expiresInSeconds: number;
}) {
  const [remaining, setRemaining] = useState(expiresInSeconds);
  const [copyMessage, setCopyMessage] = useState('');

  useEffect(() => {
    const expiresAt = Date.now() + expiresInSeconds * 1000;
    setRemaining(expiresInSeconds);
    const timer = window.setInterval(() => {
      setRemaining(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [code, expiresInSeconds]);

  if (!import.meta.env.DEV) return null;

  const copyOtp = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyMessage('Copied');
    } catch {
      setCopyMessage('Copy unavailable — select the code to copy it.');
    }
  };

  return (
    <div className="rounded-2xl border border-mango/40 bg-mango-100 px-3.5 py-3 text-[12.5px] text-ink">
      <p className="font-bold">DEMO OTP — DEVELOPMENT MODE</p>
      <div className="mt-1 flex flex-wrap items-center gap-3">
        <p className="font-mono text-lg font-bold tracking-[0.2em]">{code}</p>
        <button
          type="button"
          onClick={() => void copyOtp()}
          className="inline-flex items-center gap-1 rounded-lg border border-ink/20 bg-white px-2.5 py-1.5 font-semibold"
          aria-label="Copy demo OTP"
        >
          <Copy size={14} />
          Copy
        </button>
      </div>
      <p className="mt-1 text-[11px] text-muted">
        {remaining > 0 ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` : 'This OTP has expired. Request a new one.'}
        {copyMessage ? ` · ${copyMessage}` : ''}
      </p>
    </div>
  );
}
