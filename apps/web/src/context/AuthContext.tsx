import React, { createContext, useContext, useState } from 'react';
import {
  apiFetch,
  AuthUser,
  clearStoredSession,
  getStoredToken,
  getStoredUser,
  setStoredSession,
} from '../api/client';

/** Resultado del primer paso de ingreso (contraseña). */
export type LoginStep =
  | { kind: 'done'; user: AuthUser }
  | { kind: 'mfa'; challengeToken: string }
  | { kind: 'enroll'; enrollmentToken: string; user: AuthUser };

export interface EnrollmentStart {
  factorId: string;
  secret: string;
  otpauthUri: string;
}

interface SessionResponse {
  accessToken: string;
  user: AuthUser;
}

interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  login: (email: string, password: string, tenantSlug: string) => Promise<LoginStep>;
  /** Segundo paso: código TOTP o de recuperación. */
  verifyMfa: (challengeToken: string, code: string) => Promise<AuthUser>;
  startEnrollment: (enrollmentToken: string) => Promise<EnrollmentStart>;
  /** Confirma el enrolamiento; devuelve la sesión (aún sin activar) y los códigos de recuperación. */
  confirmEnrollment: (enrollmentToken: string, code: string) => Promise<{ session: SessionResponse; recoveryCodes: string[] }>;
  /** Activa una sesión ya emitida por el servidor. */
  activateSession: (session: SessionResponse) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const withToken = (token: string) => ({ Authorization: `Bearer ${token}` });

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => getStoredUser());
  const [token, setToken] = useState<string | null>(() => getStoredToken());

  const activateSession = (session: SessionResponse) => {
    setStoredSession(session.accessToken, session.user);
    setToken(session.accessToken);
    setUser(session.user);
  };

  const login = async (email: string, password: string, tenantSlug: string): Promise<LoginStep> => {
    const data = await apiFetch<
      Partial<SessionResponse> & {
        mfaRequired?: boolean;
        challengeToken?: string;
        mfaEnrollmentRequired?: boolean;
        enrollmentToken?: string;
        user?: AuthUser;
      }
    >('/api/v1/auth/session', {
      method: 'POST',
      body: JSON.stringify({ email, password, tenantSlug }),
    });
    if (data.mfaRequired && data.challengeToken) return { kind: 'mfa', challengeToken: data.challengeToken };
    if (data.mfaEnrollmentRequired && data.enrollmentToken && data.user) {
      return { kind: 'enroll', enrollmentToken: data.enrollmentToken, user: data.user };
    }
    activateSession({ accessToken: data.accessToken as string, user: data.user as AuthUser });
    return { kind: 'done', user: data.user as AuthUser };
  };

  const verifyMfa = async (challengeToken: string, code: string): Promise<AuthUser> => {
    const data = await apiFetch<SessionResponse>('/api/v1/auth/mfa/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeToken, code }),
    });
    activateSession(data);
    return data.user;
  };

  const startEnrollment = (enrollmentToken: string) =>
    apiFetch<EnrollmentStart>('/api/v1/auth/mfa/enrollment', { method: 'POST', headers: withToken(enrollmentToken) });

  const confirmEnrollment = async (enrollmentToken: string, code: string) => {
    const data = await apiFetch<SessionResponse & { recoveryCodes: string[] }>('/api/v1/auth/mfa/enrollment/confirm', {
      method: 'POST',
      headers: withToken(enrollmentToken),
      body: JSON.stringify({ code }),
    });
    return { session: { accessToken: data.accessToken, user: data.user }, recoveryCodes: data.recoveryCodes };
  };

  const logout = () => {
    // Revoca la sesión en el servidor; aunque falle la red, se limpia la sesión local.
    if (token) {
      void apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
    }
    clearStoredSession();
    setToken(null);
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, token, login, verifyMfa, startEnrollment, confirmEnrollment, activateSession, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth debe usarse dentro de AuthProvider');
  return ctx;
}
