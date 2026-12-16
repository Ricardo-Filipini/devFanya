import { useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import {
  signInWithEmail,
  signInWithGoogle,
  signUpWithEmail,
} from '../lib/supabaseAuth.js';

export interface AuthGateProps {
  initialError?: string | null;
  onSuccess?: () => void;
}

type AuthMode = 'signin' | 'signup';

function GoogleMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="h-4 w-4 shrink-0"
    >
      <path
        fill="currentColor"
        d="M21.8 12.23c0-.71-.06-1.4-.18-2.05H12v3.88h5.5a4.7 4.7 0 0 1-2.04 3.08v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.47Z"
      />
      <path
        fill="currentColor"
        d="M12 22c2.75 0 5.06-.91 6.75-2.47l-3.3-2.56c-.91.61-2.08.98-3.45.98-2.65 0-4.9-1.79-5.7-4.2H2.89v2.64A10 10 0 0 0 12 22Z"
      />
      <path
        fill="currentColor"
        d="M6.3 13.75A6.01 6.01 0 0 1 5.99 12c0-.61.11-1.2.31-1.75V7.61H2.89A10 10 0 0 0 2 12c0 1.61.39 3.14 1.09 4.39l3.21-2.64Z"
      />
      <path
        fill="currentColor"
        d="M12 6.05c1.5 0 2.84.52 3.9 1.53l2.92-2.92C17.05 2.99 14.74 2 12 2A10 10 0 0 0 2.89 7.61l3.41 2.64c.8-2.41 3.05-4.2 5.7-4.2Z"
      />
    </svg>
  );
}

export function AuthGate({ initialError = null, onSuccess }: AuthGateProps) {
  const [mode, setMode] = useState<AuthMode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [googleLoading, setGoogleLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  const busy = googleLoading || submitting;

  const handleGoogleSignIn = async () => {
    if (busy) return;
    setError(null);
    setInfoMessage(null);
    setGoogleLoading(true);
    try {
      const res = await signInWithGoogle();
      if (res.error) {
        setError(res.error);
        setGoogleLoading(false);
      }
      // On success, browser redirects to Google OAuth
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao iniciar login com Google.');
      setGoogleLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;

    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Informe seu e-mail.');
      return;
    }
    if (password.length < 6) {
      setError('A senha deve ter pelo menos 6 caracteres.');
      return;
    }

    setError(null);
    setInfoMessage(null);
    setSubmitting(true);

    try {
      if (mode === 'signin') {
        const res = await signInWithEmail(cleanEmail, password);
        if (res.error) {
          setError(res.error);
          return;
        }
        onSuccess?.();
      } else {
        const res = await signUpWithEmail(cleanEmail, password);
        if (res.error) {
          setError(res.error);
          return;
        }
        if (res.needsEmailConfirmation) {
          setInfoMessage(
            'Conta criada. Verifique sua caixa de entrada e confirme o e-mail para entrar.',
          );
          setMode('signin');
          setPassword('');
        } else {
          onSuccess?.();
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível autenticar.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#FAFAFA] px-4 py-8 text-zinc-900">
      <div className="w-full max-w-sm space-y-6">
        {/* Wordmark */}
        <div className="flex flex-col items-center text-center">
          <div className="flex items-center gap-2">
            <span className="text-lg font-semibold tracking-tight text-zinc-900">FANYA</span>
            <span className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-500">
              cloud
            </span>
          </div>
          <h1 className="mt-3 text-base font-semibold tracking-tight text-zinc-900">
            Acesse seu workspace pessoal
          </h1>
          <p className="mt-1 max-w-[34ch] text-sm leading-relaxed text-zinc-600">
            Sua memória, agentes e aplicativos sob medida em qualquer dispositivo.
          </p>
        </div>

        {/* Auth Card */}
        <div className="rounded-lg border border-zinc-200 bg-white p-5 shadow-2xs sm:p-6">
          {/* Primary Cobalt CTA: Google */}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGoogleSignIn()}
            className="inline-flex min-h-[44px] w-full items-center justify-center gap-2.5 rounded-md bg-blue-700 px-4 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-[40px]"
          >
            {googleLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <GoogleMark />
            )}
            <span>Continuar com Google</span>
          </button>

          {/* Clean Divider */}
          <div className="my-5 flex items-center gap-3">
            <span className="h-px flex-1 bg-zinc-200" />
            <span className="text-xs text-zinc-400">ou com e-mail</span>
            <span className="h-px flex-1 bg-zinc-200" />
          </div>

          {/* Mode Switcher */}
          <div className="mb-4 grid grid-cols-2 rounded-md border border-zinc-200 bg-zinc-100 p-0.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode('signin');
                setError(null);
              }}
              className={`min-h-[34px] rounded text-xs font-medium transition-colors sm:min-h-[30px] ${
                mode === 'signin'
                  ? 'bg-white text-zinc-900 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              Entrar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode('signup');
                setError(null);
                setInfoMessage(null);
              }}
              className={`min-h-[34px] rounded text-xs font-medium transition-colors sm:min-h-[30px] ${
                mode === 'signup'
                  ? 'bg-white text-zinc-900 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              Criar conta
            </button>
          </div>

          {infoMessage && (
            <div className="mb-4 flex items-start gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs leading-relaxed text-emerald-800">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{infoMessage}</span>
            </div>
          )}

          {error && (
            <div className="mb-4 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs leading-relaxed text-rose-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div>
              <label
                htmlFor="auth-email"
                className="mb-1 block text-xs font-medium text-zinc-700"
              >
                E-mail
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                required
                disabled={busy}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="voce@exemplo.com"
                className="min-h-[42px] w-full rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900 placeholder:text-zinc-400 sm:min-h-[38px]"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="mb-1 block text-xs font-medium text-zinc-700"
              >
                Senha
              </label>
              <input
                id="auth-password"
                type="password"
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                required
                minLength={6}
                disabled={busy}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Mínimo 6 caracteres"
                className="min-h-[42px] w-full rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900 placeholder:text-zinc-400 sm:min-h-[38px]"
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>{mode === 'signin' ? 'Entrar' : 'Criar conta'}</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
