export interface AuthUser {
  userId: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  email: string;
  fullName: string;
  roles: string[];
  permissions: string[];
  timezone: string;
  sessionId?: string;
  /** La sesión superó la verificación en dos pasos. */
  mfaVerified?: boolean;
  /** Tiene un segundo factor activo (cambiar la contraseña pide su código). */
  mfaEnabled?: boolean;
  /** La política exige MFA a este usuario (rol privilegiado o acceso de emergencia). */
  mfaRequired?: boolean;
  sessionScope?: 'FULL' | 'MFA_ENROLLMENT';
  /** Accesos de emergencia vigentes en esta sesión. */
  breakGlassRequestIds?: string[];
}

/** Permisos de la sesión (la autorización real la decide el servidor). */
export function can(user: AuthUser | null, ...perms: string[]): boolean {
  if (!user) return false;
  return perms.some((p) => user.permissions.includes(p));
}

export interface DemoAccount {
  email: string;
  fullName: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  jobTitle: string;
  roles: string[];
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
    public readonly code?: string,
    public readonly correlationId?: string,
  ) {
    super(detail);
    this.name = 'ApiError';
  }
}

const TOKEN_KEY = 'omnicontact_token';
const USER_KEY = 'omnicontact_user';

export function getStoredToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): AuthUser | null {
  const raw = sessionStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuthUser;
  } catch {
    return null;
  }
}

export function setStoredSession(token: string, user: AuthUser): void {
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearStoredSession(): void {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
}

const API_BASE = import.meta.env.VITE_API_URL ?? '';

/** URL absoluta de la API (p. ej. enlaces de descarga de un solo uso, que no llevan el token de sesión). */
export const apiUrl = (path: string): string => `${API_BASE}${path}`;

export async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers);
  // Con FormData (carga de archivos) el navegador fija multipart/form-data y su boundary
  if (!headers.has('Content-Type') && options.body && !(typeof FormData !== 'undefined' && options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  // Un llamador puede enviar su propio token (p. ej. el de enrolamiento MFA, que no se guarda como sesión)
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && token && !path.startsWith('/api/v1/auth/')) {
    // Sesión vencida o revocada en el servidor: se limpia y se vuelve al ingreso.
    clearStoredSession();
    if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
      window.location.assign('/login?expired=1');
    }
  }

  if (!res.ok) {
    let detail = `Error HTTP ${res.status}`;
    let code: string | undefined;
    let correlationId: string | undefined;
    try {
      const errBody = (await res.json()) as {
        detail?: string;
        message?: string;
        code?: string;
        correlationId?: string;
      };
      detail = errBody.detail ?? errBody.message ?? detail;
      code = errBody.code;
      correlationId = errBody.correlationId;
    } catch {
      // ignore non-json error
    }
    throw new ApiError(res.status, detail, code, correlationId);
  }

  return (await res.json()) as T;
}
