import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setStoredSession, clearStoredSession } from '../api/client';
import { AuthProvider } from '../context/AuthContext';
import { KnowledgePage } from '../pages/KnowledgePage';

/**
 * Fase 6 — la interfaz distingue extracción real, OCR requerido/no extraído, Markdown manual y datos demo,
 * y declara los embeddings como integración pendiente. Red SIMULADA solo para esta prueba de interfaz
 * (el backend real está cubierto en apps/api/test/knowledge-ingestion.spec.ts).
 */
const SUPERVISOR = {
  userId: 'u2', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'sup@acme.co', fullName: 'Supervisora',
  roles: ['SUPERVISOR'], permissions: ['knowledge.documents.publish'], timezone: 'America/Bogota', mfaVerified: true,
};

const row = (o: Record<string, unknown>) => ({
  document_code: 'DOC-1', document_type: 'POLICY', classification: 'INTERNAL', version_number: 1, created_by_name: 'Editor',
  approved_by_name: null, active_chunks: 2, source_file_status: 'CLEAN', av_result: 'CLEAN', ingestion_status: 'SUCCEEDED', ...o,
});

const DOCS = {
  total: 4,
  items: [
    row({ id: 'd1', title: 'Tarifas sintéticas', latest_version_id: 'v1', version_status: 'IN_REVIEW', is_demo: false, source_kind: 'FILE_UPLOAD',
      extraction_mode: 'TEXT_EXTRACTION', quality_status: 'WARNINGS', detected_format: 'XLSX' }),
    row({ id: 'd2', title: 'Manual escaneado', latest_version_id: 'v2', version_status: 'DRAFT', is_demo: false, source_kind: 'FILE_UPLOAD',
      extraction_mode: 'NOT_EXTRACTED', quality_status: 'BLOCKED', detected_format: 'PDF', active_chunks: 0 }),
    row({ id: 'd3', title: 'Política de ejemplo', latest_version_id: 'v3', version_status: 'PUBLISHED', is_demo: true, source_kind: 'LEGACY_SEED',
      extraction_mode: 'LEGACY_UNVERIFIED', quality_status: 'NOT_VERIFIED', source_file_status: null, av_result: null, detected_format: null }),
    row({ id: 'd4', title: 'Archivo infectado', latest_version_id: 'v4', version_status: 'REVOKED', is_demo: false, source_kind: 'FILE_UPLOAD',
      extraction_mode: 'NOT_EXTRACTED', quality_status: 'BLOCKED', source_file_status: 'QUARANTINED', av_result: 'INFECTED', detected_format: 'TXT' }),
  ],
};

const REVIEW = {
  version: {
    id: 'v1', document_id: 'd1', version_number: 1, title: 'Tarifas sintéticas', status: 'IN_REVIEW', source_kind: 'FILE_UPLOAD',
    extraction_mode: 'TEXT_EXTRACTION', quality_status: 'WARNINGS', quality_ack_reason: null, allowed_roles: ['AGENT'], allowed_channels: ['WHATSAPP'],
    valid_to: null, parser_version: 'exceljs@4.4.0', original_file_name: 'tarifas.xlsx', original_sha256: 'a'.repeat(64), is_demo: false, ocr_applied: false,
    quality_findings: [{ code: 'HIDDEN_SHEETS', severity: 'WARNING', detail: 'Hojas ocultas incluidas: Notas' }],
  },
  sourceFile: { original_file_name: 'tarifas.xlsx', detected_format: 'XLSX', size_bytes: '7000', sha256: 'a'.repeat(64), status: 'CLEAN', av_result: 'CLEAN',
    av_engine: 'CLAMAV', av_engine_version: 'ClamAV 1.4.7', av_signature: null, active_content: [] },
  jobs: [],
  originalUnits: [{ kind: 'sheet', id: 'sheet-1', label: 'Hoja «Tarifas»', charCount: 40, text: 'A1: Plan | B1: Cargo' }],
  markdown: '| Plan | Cargo |\n| --- | --- |\n| Básico | 10 |',
  chunks: [{ id: 'c1', chunk_index: 0, section_title: 'Tarifas', content_preview: '| Plan | Cargo |', page_number: null, sheet_name: 'Tarifas',
    cell_range: 'A2:B4', slide_number: null, table_identifier: 'Tarifas!T1', is_active: true }],
  embeddings: { model: 'DEV_DETERMINISTIC_1536_V0', isProduction: false, notice: 'pendiente' },
};

function mockApi() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    let body: unknown = { detail: 'no simulado' };
    let status = 200;
    if (url.includes('/api/v1/knowledge/documents?')) body = DOCS;
    else if (url.includes('/api/v1/knowledge/search')) body = { query: 'x', embeddingModel: 'DEV_DETERMINISTIC_1536_V0', embeddingIsProduction: false, aclRolesApplied: ['SUPERVISOR'], results: [] };
    else if (url.endsWith('/api/v1/knowledge/versions/v1/review')) body = REVIEW;
    else if (url.endsWith('/api/v1/knowledge/documents/d1/approve')) body = { id: 'v1', status: 'APPROVED' };
    else status = 404;
    return { ok: status < 400, status, json: async () => body };
  }));
  return calls;
}

function renderPage() {
  setStoredSession('token-prueba', SUPERVISOR as never);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <KnowledgePage />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('Fase 6 — Knowledge Studio en la interfaz', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearStoredSession();
  });

  it('distingue extracción real, no extraído, heredado/demo y cuarentena; los embeddings figuran como pendientes', async () => {
    mockApi();
    renderPage();
    expect(await screen.findByText('Tarifas sintéticas')).toBeInTheDocument();
    expect(screen.getByText('Extracción real')).toBeInTheDocument();
    expect(screen.getAllByText('No extraído')).toHaveLength(2);
    expect(screen.getByText('Heredado sin verificar')).toBeInTheDocument();
    expect(screen.getByText('Demo')).toBeInTheDocument();
    expect(screen.getByText(/en cuarentena/)).toBeInTheDocument();
    expect(screen.getByText('Embeddings: integración pendiente')).toBeInTheDocument();
    // Un borrador bloqueado no ofrece «Enviar revisión» y un supervisor sin permiso de edición no carga archivos
    expect(screen.queryByRole('button', { name: 'Enviar revisión' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Cargar archivo/ })).toBeNull();
  });

  it('revisión: original frente a Markdown, localizadores y aprobación con reconocimiento motivado de advertencias', async () => {
    const calls = mockApi();
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Revisar' }))[0]);
    expect(await screen.findByText('Hoja «Tarifas»')).toBeInTheDocument();
    expect(screen.getByText('Markdown normalizado')).toBeInTheDocument();
    expect(screen.getByText(/hoja «Tarifas» · A2:B4 · tabla Tarifas!T1/)).toBeInTheDocument();
    // F13-19: el hallazgo se lee en claro y conserva su código en el aviso emergente
    expect(screen.getByText('Hojas ocultas')).toHaveAttribute('title', 'HIDDEN_SHEETS');
    expect(screen.getByText(/desarrollo, integración pendiente/)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Aprobar reconociendo advertencias' });
    expect(approve).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/Explica por qué/), { target: { value: 'La hoja oculta no contiene datos operativos' } });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/documents/d1/approve'))).toBe(true));
    const sent = JSON.parse(String(calls.find((c) => c.url.endsWith('/documents/d1/approve'))!.init!.body));
    expect(sent).toEqual({ acknowledgeQualityWarnings: true, reason: 'La hoja oculta no contiene datos operativos' });
  });
});
