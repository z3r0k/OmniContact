import request from 'supertest';
import { bearer, login } from './login';
import { createUserWithPassword } from './users';

type HttpServer = Parameters<typeof request>[0];
const PWD = 'ClaveSegura2026!';

/**
 * Persona sintética con sesión. `role` es un rol de sistema o, si la organización no lo trae (Nova solo tiene
 * administración), un rol nuevo con los permisos indicados.
 */
export async function newPerson(server: HttpServer, adminToken: string, org: { slug: string; domain: string }, label: string,
  role: string | { code: string; permissions: string[] }): Promise<{ id: string; token: string; name: string }> {
  const get = (u: string) => request(server).get(u).set(bearer(adminToken));
  const post = (u: string, b: object) => request(server).post(u).set(bearer(adminToken)).send(b);
  let roleId: string;
  if (typeof role === 'string') {
    const found = ((await get('/api/v1/admin/roles')).body.items as Array<{ id: string; code: string }>).find((r) => r.code === role);
    if (!found) throw new Error(`Rol ${role} no disponible`);
    roleId = found.id;
  } else {
    const all = (await get('/api/v1/admin/permissions')).body.items as Array<{ id: string; code: string }>;
    const ids = all.filter((p) => role.permissions.includes(p.code)).map((p) => p.id);
    if (ids.length !== role.permissions.length) throw new Error('Permisos no encontrados');
    const created = await post('/api/v1/admin/roles', { code: role.code, name: `Rol ${role.code} (sintético)`, permissionIds: ids });
    if (created.status !== 201) throw new Error(`Rol: ${created.status} ${JSON.stringify(created.body)}`);
    roleId = created.body.id;
  }
  const email = `${label}@${org.domain}`;
  const u = await createUserWithPassword(server, adminToken, { email, fullName: `Sintético ${label}`, roleIds: [roleId] }, PWD);
  if (u.status !== 201) throw new Error(`Usuario: ${u.status} ${JSON.stringify(u.body)}`);
  const s = await login(server, email, org.slug, PWD);
  if (s.status !== 201) throw new Error(`Ingreso: ${s.status} ${JSON.stringify(s.body)}`);
  return { id: u.body.id, token: s.body.accessToken, name: `Sintético ${label}` };
}
