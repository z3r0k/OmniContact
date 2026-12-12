import request from 'supertest';

type HttpServer = Parameters<typeof request>[0];

/**
 * F13-21 — Alta de una persona y elección de su contraseña con el enlace de un solo uso.
 * En pruebas no hay correo configurado, así que la API devuelve el enlace una sola vez al administrador.
 */
export async function createUserWithPassword(
  server: HttpServer,
  adminToken: string,
  body: { email: string; fullName: string; roleIds?: string[]; jobTitle?: string; employeeCode?: string },
  password: string,
) {
  const created = await request(server).post('/api/v1/admin/users').set('Authorization', `Bearer ${adminToken}`).send(body);
  const activation = created.body?.activation as { delivery: string; code?: string } | undefined;
  if (created.status === 201 && activation) {
    if (activation.delivery !== 'SHOWN_ONCE' || !activation.code) throw new Error('La prueba necesita el enlace mostrado una vez (correo de contraseñas sin configurar)');
    const set = await request(server).post('/api/v1/auth/password/setup').send({ token: activation.code, newPassword: password });
    if (set.status !== 201) throw new Error(`No se pudo fijar la contraseña (${set.status}): ${JSON.stringify(set.body)}`);
  }
  return created;
}
