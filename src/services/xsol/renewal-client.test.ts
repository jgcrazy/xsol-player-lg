// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../../config';
import { StorageService } from '../storage-service';
import { RenewalClient } from './renewal-client';

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

const GESTOR = CONFIG.XSOL.GESTAO_BASE_URL;
let calls: Call[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

function installFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const rawBody = typeof init.body === 'string' ? init.body : '';
    calls.push({ url, init, body: rawBody ? JSON.parse(rawBody) : {} });
    return {
      status: reply.status,
      json: async () => reply.body,
    };
  }));
}

beforeEach(() => {
  localStorage.clear();
  calls = [];
  reply = { status: 200, body: {} };
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RenewalClient.check', () => {
  it('sends ticket+mode:check, sem assinatura device/v1', async () => {
    reply = {
      status: 200,
      body: { eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal 1 Tela Extra', due_date: '2026-12-02' },
    };

    const check = await RenewalClient.check('tic_123');

    expect(calls[0].url).toBe(`${GESTOR}/api/tv/renewal`);
    expect(calls[0].body).toEqual({ ticket: 'tic_123', mode: 'check' });
    expect(calls[0].init.headers).not.toHaveProperty('X-Device-Signature');
    expect(check?.state).toBe('expiring');
  });

  it('eligible:false grava o cache negativo de 24h', async () => {
    reply = { status: 200, body: { eligible: false } };

    const check = await RenewalClient.check('tic_123');

    expect(check).toBeNull();
    expect(StorageService.getDeviceLink().renewalCheckNegativeAt).toBeTypeOf('number');
  });

  it('ticket vazio nao chama a rede', async () => {
    expect(await RenewalClient.check('  ')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('401/429/503 nao oferecem nada (fail-closed)', async () => {
    for (const status of [401, 429, 503]) {
      calls = [];
      reply = { status, body: {} };
      expect(await RenewalClient.check('tic_123')).toBeNull();
    }
  });

  it('timeout nao derruba o app (fail-closed)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new DOMException('aborted', 'AbortError')), 5);
    })));
    expect(await RenewalClient.check('tic_123')).toBeNull();
  });
});

describe('RenewalClient.charge', () => {
  it('manda ticket+mode:charge+blocked', async () => {
    reply = {
      status: 200,
      body: {
        eligible: true, key: 'k1', br_code: '000201...', amount_cents: 2500, currency: 'BRL',
        plan: 'Mensal 1 Tela', username: 'abc***', status_url: 'https://x/status/1',
        qr_png_url: 'https://x/qr/1', poll_after_seconds: 5,
      },
    };

    const offer = await RenewalClient.charge('tic_123', true);

    expect(calls[0].body).toEqual({ ticket: 'tic_123', mode: 'charge', blocked: true });
    expect(offer?.brCode).toBe('000201...');
  });

  it('eligible:false nao oferece nada (fail-closed)', async () => {
    reply = { status: 200, body: { eligible: false } };
    expect(await RenewalClient.charge('tic_123', false)).toBeNull();
  });
});

describe('RenewalClient.pollStatus', () => {
  it('le o status da URL do gestor', async () => {
    reply = { status: 200, body: { status: 'confirmed' } };
    const status = await RenewalClient.pollStatus(`${GESTOR}/api/tv/renewal/k1/status`);
    expect(status).toBe('confirmed');
  });

  it('erro HTTP devolve unknown (mantem esperando)', async () => {
    reply = { status: 503, body: {} };
    expect(await RenewalClient.pollStatus(`${GESTOR}/api/tv/renewal/k1/status`)).toBe('unknown');
  });

  it('recusa URL de host diferente do gestor (sem GET)', async () => {
    expect(await RenewalClient.pollStatus('http://169.254.169.254/latest/meta-data')).toBe('unknown');
    expect(calls).toHaveLength(0);
  });

  it('recusa URL do mesmo host com esquema mais fraco (anti-downgrade)', async () => {
    const downgraded = GESTOR.replace('https://', 'http://');
    expect(await RenewalClient.pollStatus(`${downgraded}/api/tv/renewal/k1/status`)).toBe('unknown');
    expect(calls).toHaveLength(0);
  });

  it('URL vazia -> unknown sem chamar a rede', async () => {
    expect(await RenewalClient.pollStatus('')).toBe('unknown');
    expect(calls).toHaveLength(0);
  });
});
