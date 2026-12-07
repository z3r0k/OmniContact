import { rmSync } from 'fs';
import { basename } from 'path';
import type { TestProject } from 'vitest/node';
import { seedDevMfa } from '../scripts/dev-seed-mfa';

/**
 * Preparación única de la corrida:
 *  1. Enrola la fixture TOTP de las cuentas demo privilegiadas (solo desarrollo).
 *  2. Abre UNA sesión verificada con MFA por administrador y la comparte con las pruebas.
 */
export default async function setup(project: TestProject) {
  await seedDevMfa(() => undefined);
  const { createConfiguredApp } = await import('../src/main');
  const { loginFull } = await import('./helpers/login');
  const app = await createConfiguredApp();
  await app.init();
  try {
    const server = app.getHttpServer();
    const acmeAdmin = await loginFull(server, 'admin@acmefin.co', 'acme-fin-co');
    const novaAdmin = await loginFull(server, 'admin@novahealth.mx', 'nova-health-mx');
    project.provide('adminTokens', { acmeAdmin, novaAdmin });
  } finally {
    await app.close();
  }
  // Fase 6: al terminar se elimina el almacén documental temporal de la corrida (datos sintéticos cifrados)
  return () => {
    const dir = process.env.KNOWLEDGE_STORE_DIR;
    if (dir && /^omnicontact-kstore-test-\d+$/.test(basename(dir))) rmSync(dir, { recursive: true, force: true });
  };
}
