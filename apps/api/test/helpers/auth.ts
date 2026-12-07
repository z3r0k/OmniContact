import { inject } from 'vitest';

export * from './login';

declare module 'vitest' {
  export interface ProvidedContext {
    adminTokens: { acmeAdmin: string; novaAdmin: string };
  }
}

/** Tokens verificados con MFA de los administradores demo (abiertos por el globalSetup). */
export function adminTokens(): { acmeAdmin: string; novaAdmin: string } {
  return inject('adminTokens');
}
