import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { defineConfig } from 'vitest/config';

// El globalSetup corre en este proceso (no recibe test.env): se fija aquí también, antes de que
// load-env lea .env (que nunca sobrescribe variables ya definidas). Así ninguna prueba usa el
// broker de desarrollo o producción, solo RABBITMQ_TEST_URL.
process.env.RABBITMQ_URL = process.env.RABBITMQ_TEST_URL ?? '';
// Fase 6: las pruebas nunca escriben en el almacén documental de desarrollo: carpeta temporal y clave
// aleatoria por corrida. El antivirus de pruebas solo viene de CLAMAV_TEST_HOST/CLAMAV_TEST_PORT.
const knowledgeStoreDir = join(tmpdir(), `omnicontact-kstore-test-${process.pid}`);
const knowledgeStoreKey = randomBytes(32).toString('hex');
process.env.KNOWLEDGE_STORE_DIR = knowledgeStoreDir;
process.env.KNOWLEDGE_STORE_KEY = knowledgeStoreKey;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 120000,
    hookTimeout: 60000,
    include: ['test/**/*.spec.ts'],
    globalSetup: ['./test/global-setup.ts'],
    // Las suites comparten una base PostgreSQL real y pasos TOTP de las mismas cuentas:
    // se ejecutan una tras otra para que los resultados sean reproducibles.
    fileParallelism: false,
    // WS-11 espera la revalidación periódica de sesiones (por defecto 15 s): en pruebas se acorta a 2 s
    // Las pruebas NUNCA toman el broker de .env (desarrollo o producción): solo RABBITMQ_TEST_URL,
    // explícita y apuntando a un broker desechable. Sin ella, las pruebas con broker se omiten.
    env: {
      WS_SESSION_RECHECK_MS: process.env.WS_SESSION_RECHECK_MS ?? '2000',
      // M26-004: cada archivo levanta su propia API; con el contador compartido toda la suite (misma IP) agotaría
      // los cupos. La suite general cuenta en memoria; rate-limit-shared.spec.ts prueba el contador compartido.
      RATE_LIMIT_STORE: process.env.RATE_LIMIT_STORE ?? 'memory',
      RABBITMQ_URL: process.env.RABBITMQ_TEST_URL ?? '',
      KNOWLEDGE_STORE_DIR: knowledgeStoreDir,
      KNOWLEDGE_STORE_KEY: knowledgeStoreKey,
    },
  },
});
