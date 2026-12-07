import { Socket, connect } from 'net';

/**
 * Antivirus de Knowledge Studio (Fase 6, Blueprint §7.2 paso 2).
 *
 * Cliente del demonio ClamAV (clamd) por TCP con el protocolo INSTREAM: el archivo se envía en
 * bloques y clamd responde «stream: OK» o «stream: <firma> FOUND». FALLA CERRADO: si clamd no
 * responde o responde algo inesperado, el resultado es UNAVAILABLE/ERROR y el archivo sigue en
 * cuarentena (no se procesa ni se publica).
 */
export type AvResult = 'CLEAN' | 'INFECTED' | 'ERROR' | 'UNAVAILABLE';

export interface AvScan {
  result: AvResult;
  signature?: string;
  engine: string;
  engineVersion?: string;
  detail?: string;
}

export interface AntivirusScanner {
  readonly engine: string;
  scan(content: Buffer): Promise<AvScan>;
}

export class ClamdScanner implements AntivirusScanner {
  readonly engine = 'CLAMAV';

  constructor(private readonly host: string, private readonly port: number, private readonly timeoutMs = 60_000) {}

  async scan(content: Buffer): Promise<AvScan> {
    let version: string | undefined;
    try {
      version = (await this.command(Buffer.from('zVERSION\0'), 5_000)).replace(/\0/g, '').trim();
    } catch (err) {
      return { result: 'UNAVAILABLE', engine: this.engine, detail: (err as Error).message.slice(0, 200) };
    }
    let reply: string;
    try {
      const chunks: Buffer[] = [Buffer.from('zINSTREAM\0')];
      const size = 64 * 1024;
      for (let o = 0; o < content.length; o += size) {
        const part = content.subarray(o, o + size);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(part.length);
        chunks.push(len, part);
      }
      chunks.push(Buffer.alloc(4)); // fin del flujo
      reply = (await this.command(Buffer.concat(chunks), this.timeoutMs)).replace(/\0/g, '').trim();
    } catch (err) {
      return { result: 'UNAVAILABLE', engine: this.engine, engineVersion: version, detail: (err as Error).message.slice(0, 200) };
    }
    if (/^stream: OK$/.test(reply)) return { result: 'CLEAN', engine: this.engine, engineVersion: version };
    const found = /^stream: (.+) FOUND$/.exec(reply);
    if (found) return { result: 'INFECTED', signature: found[1].slice(0, 200), engine: this.engine, engineVersion: version };
    // Incluye «INSTREAM size limit exceeded» y errores de clamd: no se considera limpio
    return { result: 'ERROR', engine: this.engine, engineVersion: version, detail: reply.slice(0, 200) };
  }

  private command(payload: Buffer, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket: Socket = connect({ host: this.host, port: this.port });
      const out: Buffer[] = [];
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(Buffer.concat(out).toString('utf8'));
      };
      const timer = setTimeout(() => finish(new Error(`clamd no respondió en ${timeoutMs} ms`)), timeoutMs);
      socket.on('connect', () => socket.write(payload));
      socket.on('data', (d) => out.push(d));
      socket.on('end', () => finish());
      socket.on('close', () => finish());
      socket.on('error', (e) => finish(e));
    });
  }
}

/**
 * CLAMAV_HOST / CLAMAV_PORT (por defecto 127.0.0.1:3310). Sin clamd disponible, el escáner
 * devuelve UNAVAILABLE y los archivos quedan en cuarentena.
 */
export function loadAntivirusFromEnv(env: NodeJS.ProcessEnv = process.env): AntivirusScanner {
  return new ClamdScanner(env.CLAMAV_HOST ?? '127.0.0.1', Number(env.CLAMAV_PORT ?? 3310), Number(env.CLAMAV_TIMEOUT_MS ?? 60_000));
}
