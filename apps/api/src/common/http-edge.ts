import type { CorsOptions, CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { IncomingMessage } from 'node:http';

/**
 * Borde HTTP de la API: de quién se acepta la IP del cliente y qué orígenes web pueden leer respuestas.
 */

/**
 * Valor de `trust proxy` a partir de TRUST_PROXY (F13-04):
 *  - vacío, `false` o `0`: no hay proxy; X-Forwarded-For se ignora.
 *  - `true` o `1`: UN proxy propio delante. Solo cuenta la última entrada de X-Forwarded-For, la que
 *    escribe ese proxy. Nunca se traduce a `trust proxy = true`, que tomaría la primera (la del cliente).
 *  - `N`: N proxies propios encadenados.
 *  - lista de IP o redes separadas por coma: solo se confía en esas direcciones.
 * Un valor irreconocible detiene el arranque: adivinar aquí abriría el límite de intentos por IP.
 */
export function parseTrustProxy(raw: string | undefined): boolean | number | string[] {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'false' || v === '0') return false;
  if (v === 'true') return 1;
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    if (hops > 10) throw new Error('TRUST_PROXY: número de proxies no válido (máximo 10)');
    return hops;
  }
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length || !list.every((s) => /^(loopback|linklocal|uniquelocal|[0-9a-f.:]+(\/\d{1,3})?)$/.test(s))) {
    throw new Error('TRUST_PROXY debe ser false, true, un número de proxies o una lista de IP o redes');
  }
  return list;
}

/**
 * Tamaño máximo de un cuerpo JSON, igual que el de nginx (client_max_body_size, 1 MB por defecto). Con los
 * 100 KB por defecto de Express, un aviso grande y legítimo de un proveedor pasaba nginx y moría aquí (F13-18).
 */
export const JSON_BODY_LIMIT = '1mb';

/** Contrato público de la API (F13-12): en producción solo con API_DOCS_ENABLED=true; fuera de ella, salvo `false`. */
export function apiDocsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.API_DOCS_ENABLED?.trim().toLowerCase();
  return env.NODE_ENV === 'production' ? v === 'true' : v !== 'false';
}

/** Orígenes de la aplicación interna (escritorio). Nunca '*': se usan con credenciales. */
export const appOrigins = (): string[] =>
  (process.env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:4173').split(',').map((s) => s.trim()).filter(Boolean);

const appCors = (): CorsOptions => ({ origin: appOrigins(), credentials: true, exposedHeaders: ['x-correlation-id'] });

/**
 * El widget vive en el sitio de cada cliente, cuyo origen se registra en la cuenta de canal
 * (config.allowedOrigins) y no en la configuración del servidor (F13-06). La petición previa OPTIONS no
 * identifica la cuenta, así que aquí se refleja el origen SIN credenciales y la autorización real la
 * aplica WebchatService: exige que el origen esté en la cuenta al crear la sesión y que coincida con el
 * de la sesión en cada llamada. El widget no usa cookies; se identifica con su token opaco.
 */
const widgetCors: CorsOptions = {
  origin: true, credentials: false, methods: ['GET', 'POST'], allowedHeaders: ['authorization', 'content-type', 'x-correlation-id'],
  exposedHeaders: ['x-correlation-id'], maxAge: 600,
};

export const httpCors: CorsOptionsDelegate<IncomingMessage> = (req, cb) =>
  cb(null as unknown as Error, (req.url ?? '').startsWith('/webchat/') ? widgetCors : appCors());

/**
 * Socket.IO comparte un único servidor entre /realtime y /webchat, y el handshake HTTP no dice el
 * namespace: la política debe ser la MISMA en los dos gateways. Los orígenes de la aplicación conservan
 * credenciales; los demás se reflejan sin ellas. Ningún namespace usa cookies: /realtime exige el token de
 * acceso y /webchat el token de la sesión junto con su origen.
 */
export const socketCors: CorsOptionsDelegate<IncomingMessage> = (req, cb) => {
  const origin = req.headers.origin;
  cb(null as unknown as Error, origin && appOrigins().includes(origin) ? { origin, credentials: true } : { origin: true, credentials: false });
};
