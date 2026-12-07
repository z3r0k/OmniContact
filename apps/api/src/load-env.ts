import path from 'path';
import { config as loadEnv } from 'dotenv';

/**
 * Carga .env de la raíz del monorepo ANTES que cualquier otro módulo.
 * Debe ser el primer import de main.ts: los secretos (JWT_SECRET, MFA_ENCRYPTION_KEY)
 * se resuelven al cargar sus módulos. Las variables ya exportadas tienen precedencia.
 */
loadEnv({ path: path.resolve(__dirname, '../../../.env') });
