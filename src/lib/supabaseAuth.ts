import {
  createClient,
  type Session,
  type SupabaseClient,
  type Subscription,
  type User,
} from '@supabase/supabase-js';
import type { AuthBootstrap } from '../../shared/contracts.js';

export interface AuthUser {
  id: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
}

export interface AuthState {
  initialized: boolean;
  loading: boolean;
  cloudMode: boolean;
  hasCentralAiKey: boolean;
  user: AuthUser | null;
  accessToken: string | null;
  error: string | null;
}

const initialState: AuthState = {
  initialized: false,
  loading: true,
  cloudMode: false,
  hasCentralAiKey: false,
  user: null,
  accessToken: null,
  error: null,
};

let currentState: AuthState = { ...initialState };
let supabaseClient: SupabaseClient | null = null;
let authSubscription: Subscription | null = null;
let initPromise: Promise<AuthState> | null = null;
const listeners = new Set<(state: AuthState) => void>();

function notifyListeners(): void {
  const snapshot = { ...currentState };
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function setState(patch: Partial<AuthState>): AuthState {
  currentState = { ...currentState, ...patch };
  notifyListeners();
  return { ...currentState };
}

function mapSupabaseUser(user: User | null | undefined): AuthUser | null {
  if (!user) return null;
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const rawName =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    null;
  const rawAvatar =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    (typeof meta.picture === 'string' && meta.picture.trim()) ||
    null;
  return {
    id: user.id,
    email: user.email ?? null,
    name: rawName,
    avatarUrl: rawAvatar,
  };
}

function applySession(session: Session | null): void {
  setState({
    user: mapSupabaseUser(session?.user),
    accessToken: session?.access_token ?? null,
    error: null,
  });
}

function translateAuthError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'E-mail ou senha incorretos.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Confirme seu e-mail pelo link enviado antes de entrar.';
  }
  if (lower.includes('user already registered')) {
    return 'Este e-mail já está cadastrado. Tente entrar com sua senha.';
  }
  if (lower.includes('password should be at least')) {
    return 'A senha deve ter pelo menos 6 caracteres.';
  }
  if (lower.includes('unable to validate email address') || lower.includes('invalid email')) {
    return 'Informe um endereço de e-mail válido.';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests')) {
    return 'Muitas tentativas seguidas. Aguarde alguns instantes.';
  }
  return message;
}

export async function initAuth(): Promise<AuthState> {
  if (currentState.initialized) {
    return { ...currentState };
  }
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    setState({ loading: true, error: null });

    try {
      const res = await fetch('/api/auth/bootstrap', {
        headers: { Accept: 'application/json' },
      });

      if (!res.ok) {
        return setState({
          initialized: true,
          loading: false,
          cloudMode: false,
          hasCentralAiKey: false,
          user: null,
          accessToken: null,
          error: null,
        });
      }

      const bootstrap = (await res.json()) as AuthBootstrap;
      const cloudMode = Boolean(bootstrap.cloudMode);
      const hasCentralAiKey = Boolean(bootstrap.hasCentralAiKey);

      if (!cloudMode || !bootstrap.supabaseUrl || !bootstrap.supabasePublishableKey) {
        return setState({
          initialized: true,
          loading: false,
          cloudMode,
          hasCentralAiKey,
          user: null,
          accessToken: null,
          error: cloudMode
            ? 'Modo nuvem ativo sem credenciais públicas do Supabase configuradas.'
            : null,
        });
      }

      if (!supabaseClient) {
        supabaseClient = createClient(
          bootstrap.supabaseUrl,
          bootstrap.supabasePublishableKey,
          {
            auth: {
              persistSession: true,
              autoRefreshToken: true,
              detectSessionInUrl: true,
            },
          },
        );
      }

      if (!authSubscription) {
        const { data } = supabaseClient.auth.onAuthStateChange((_event, session) => {
          applySession(session);
        });
        authSubscription = data.subscription;
      }

      const { data: sessionData, error: sessionError } = await supabaseClient.auth.getSession();
      if (sessionError) {
        return setState({
          initialized: true,
          loading: false,
          cloudMode: true,
          hasCentralAiKey,
          user: null,
          accessToken: null,
          error: translateAuthError(sessionError.message),
        });
      }

      return setState({
        initialized: true,
        loading: false,
        cloudMode: true,
        hasCentralAiKey,
        user: mapSupabaseUser(sessionData.session?.user),
        accessToken: sessionData.session?.access_token ?? null,
        error: null,
      });
    } catch (err) {
      return setState({
        initialized: true,
        loading: false,
        cloudMode: false,
        hasCentralAiKey: false,
        user: null,
        accessToken: null,
        error: err instanceof Error ? err.message : 'Erro ao inicializar autenticação.',
      });
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export function getAuthState(): AuthState {
  return { ...currentState };
}

export function getAccessToken(): string | null {
  return currentState.accessToken;
}

export function subscribeAuth(cb: (state: AuthState) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export async function signInWithGoogle(): Promise<{ error: string | null }> {
  if (!supabaseClient) {
    await initAuth();
  }
  if (!supabaseClient) {
    return { error: 'Autenticação em nuvem não está configurada neste servidor.' };
  }

  const redirectTo =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : undefined;

  const { error } = await supabaseClient.auth.signInWithOAuth({
    provider: 'google',
    options: redirectTo ? { redirectTo } : undefined,
  });

  if (error) {
    return { error: translateAuthError(error.message) };
  }
  return { error: null };
}

export async function signInWithEmail(
  email: string,
  password: string,
): Promise<{ error: string | null }> {
  if (!supabaseClient) {
    await initAuth();
  }
  if (!supabaseClient) {
    return { error: 'Autenticação em nuvem não está configurada neste servidor.' };
  }

  const { data, error } = await supabaseClient.auth.signInWithPassword({
    email: email.trim(),
    password,
  });

  if (error) {
    return { error: translateAuthError(error.message) };
  }

  if (data.session) {
    applySession(data.session);
  }
  return { error: null };
}

export async function signUpWithEmail(
  email: string,
  password: string,
): Promise<{ error: string | null; needsEmailConfirmation?: boolean }> {
  if (!supabaseClient) {
    await initAuth();
  }
  if (!supabaseClient) {
    return { error: 'Autenticação em nuvem não está configurada neste servidor.' };
  }

  const emailRedirectTo =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : undefined;

  const { data, error } = await supabaseClient.auth.signUp({
    email: email.trim(),
    password,
    options: emailRedirectTo ? { emailRedirectTo } : undefined,
  });

  if (error) {
    return { error: translateAuthError(error.message) };
  }

  if (data.session) {
    applySession(data.session);
    return { error: null, needsEmailConfirmation: false };
  }

  return { error: null, needsEmailConfirmation: true };
}

export async function signOut(): Promise<void> {
  if (supabaseClient) {
    await supabaseClient.auth.signOut().catch(() => {});
  }
  setState({
    user: null,
    accessToken: null,
    error: null,
  });
}
