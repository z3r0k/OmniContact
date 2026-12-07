import { fork } from 'child_process';
import { setPriority } from 'os';
import { join } from 'path';
import { ExtractionResult } from './document-model';
import { DEFAULT_EXTRACT_OPTIONS, ExtractOptions } from './extractors';
import { DocFormat } from './inspection';

export interface IsolationLimits {
  timeoutMs: number;
  maxHeapMb: number;
}

export const DEFAULT_ISOLATION: IsolationLimits = { timeoutMs: 60_000, maxHeapMb: 512 };

export type IsolatedOutcome =
  | { ok: true; result: ExtractionResult; durationMs: number }
  | { ok: false; code: string; message: string; durationMs: number };

/**
 * Ejecuta la extracción en un proceso Node separado (Fase 6, tarea 5):
 *  - memoria: --max-old-space-size (un archivo que la agote mata solo al hijo);
 *  - tiempo: SIGKILL al vencer el plazo;
 *  - CPU: prioridad baja (nice 10);
 *  - entorno: solo PATH y NODE_ENV (sin credenciales de base, broker ni claves);
 *  - un archivo por proceso. Nunca se ejecutan macros ni scripts del documento.
 */
export function runExtractionIsolated(format: DocFormat, data: Buffer, limits: IsolationLimits = DEFAULT_ISOLATION,
  options: ExtractOptions = DEFAULT_EXTRACT_OPTIONS): Promise<IsolatedOutcome> {
  const started = Date.now();
  const ts = __filename.endsWith('.ts');
  const runner = join(__dirname, ts ? 'extraction-runner.ts' : 'extraction-runner.js');
  return new Promise((resolve) => {
    let settled = false;
    const child = fork(runner, [], {
      execArgv: [...(ts ? ['--import', 'tsx'] : []), `--max-old-space-size=${limits.maxHeapMb}`],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: process.env.NODE_ENV ?? 'development' },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 2_000) stderr += d.toString('utf8');
    });
    try {
      if (child.pid) setPriority(child.pid, 10);
    } catch {
      /* sin permisos para cambiar la prioridad: se continúa */
    }
    const done = (o: IsolatedOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve(o);
    };
    const timer = setTimeout(() => done({ ok: false, code: 'EXTRACTION_RESOURCE_LIMIT',
      message: `La extracción superó ${limits.timeoutMs} ms y se detuvo`, durationMs: Date.now() - started }), limits.timeoutMs);
    child.on('message', (m: { ok: boolean; result?: ExtractionResult; code?: string; message?: string }) => {
      if (m.ok && m.result) done({ ok: true, result: m.result, durationMs: Date.now() - started });
      else done({ ok: false, code: m.code ?? 'EXTRACTION_FAILED', message: m.message ?? 'Error de extracción', durationMs: Date.now() - started });
    });
    child.on('exit', (code, signal) => {
      const oom = /heap out of memory|Allocation failed/i.test(stderr);
      done({ ok: false, code: oom || signal ? 'EXTRACTION_RESOURCE_LIMIT' : 'EXTRACTION_FAILED',
        message: oom ? `El extractor superó ${limits.maxHeapMb} MB de memoria` : `El extractor terminó (código ${code}, señal ${signal ?? '-'})`,
        durationMs: Date.now() - started });
    });
    child.on('error', (err) => done({ ok: false, code: 'EXTRACTION_FAILED', message: err.message, durationMs: Date.now() - started }));
    child.send({ format, data, options });
  });
}
