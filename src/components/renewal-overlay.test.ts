// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RenewalOverlay } from './renewal-overlay';
import { PanelClient } from '../services/xsol/panel-client';
import { RenewalClient } from '../services/xsol/renewal-client';
import { ActivationService } from '../services/xsol/activation-service';
import type { RenewalCheck, RenewalOffer } from '../services/xsol/renewal-decision';

vi.mock('../utils/qr', () => ({
  qrDataUrl: vi.fn((text: string) => `data:qr,${text}`),
}));
vi.mock('../services/xsol/panel-client', () => ({
  PanelClient: { renewalTicket: vi.fn() },
}));
vi.mock('../services/xsol/renewal-client', () => ({
  RenewalClient: { charge: vi.fn(), pollStatus: vi.fn() },
}));
const activationState = vi.hoisted(() => ({ locked: true }));
vi.mock('../services/xsol/activation-service', () => ({
  ActivationService: { refresh: vi.fn(async () => false), get locked() { return activationState.locked; } },
}));

const CHECK: RenewalCheck = {
  state: 'expiring', amountCents: 2000, currency: 'BRL', plan: 'Mensal 1 Tela', dueDate: '2026-12-02',
};
const OFFER: RenewalOffer = {
  key: 'k1', brCode: '000201...', amountCents: 2000, currency: 'BRL', plan: 'Mensal 1 Tela',
  username: 'abc***', statusUrl: 'https://gestor/status/1', qrPngUrl: '', pollAfterSeconds: 5, expiresAt: null,
};

let overlay: RenewalOverlay;
const text = (selector: string): string => document.querySelector(selector)?.textContent?.trim() ?? '';
const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  // Fresh call history per test — only `vi.mock` factories, not spies, so
  // `restoreAllMocks` in afterEach does not clear call counts on its own.
  vi.clearAllMocks();
  vi.mocked(PanelClient.renewalTicket).mockResolvedValue({ status: 200, data: { ticket: 'tic_123' } });
  vi.mocked(RenewalClient.charge).mockResolvedValue(OFFER);
  vi.mocked(RenewalClient.pollStatus).mockResolvedValue('awaiting');
  activationState.locked = true;
  overlay = new RenewalOverlay();
});

afterEach(() => {
  overlay.hide();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('RenewalOverlay — expiring (dispensable, não cobra na hora)', () => {
  it('is not visible before show', () => {
    expect(overlay.visible).toBe(false);
  });

  it('mostra plano, valor e vencimento sem QR, sem cobrar automaticamente', async () => {
    overlay.show(CHECK, false);
    await settle();
    expect(overlay.visible).toBe(true);
    expect(text('.renewal-plan')).toBe('Mensal 1 Tela');
    expect(text('.renewal-amount')).toBe('R$ 20,00');
    expect(text('.renewal-due-date')).toContain('02/12');
    expect(document.querySelector('.renewal-qr')).toBeNull();
    expect(PanelClient.renewalTicket).not.toHaveBeenCalled();
  });

  it('back sempre fecha, mesmo sem ter cobrado ainda', () => {
    overlay.show(CHECK, false);
    overlay.handleAction('back');
    expect(overlay.visible).toBe(false);
  });

  it('"Renovar agora" pede ticket novo e cobra (blocked:false)', async () => {
    overlay.show(CHECK, false);
    overlay.handleAction('left'); // foca o botão de ação
    overlay.handleAction('select');
    await settle();
    expect(PanelClient.renewalTicket).toHaveBeenCalledTimes(1);
    expect(RenewalClient.charge).toHaveBeenCalledWith('tic_123', false);
    expect(document.querySelector('.renewal-qr')).not.toBeNull();
  });

  it('2º "select" durante a cobrança em trânsito (busy) NÃO fecha a tela de dinheiro', async () => {
    let resolveTicket!: (v: { status: number; data: { ticket: string } }) => void;
    vi.mocked(PanelClient.renewalTicket).mockReturnValue(
      new Promise(resolve => { resolveTicket = resolve; }),
    );
    overlay.show(CHECK, false);
    overlay.handleAction('left');
    overlay.handleAction('select'); // dispara o charge; busy=true, botão de ação some
    overlay.handleAction('select'); // 2º OK: sem o guard, cairia no hide()
    expect(overlay.visible).toBe(true);
    resolveTicket({ status: 200, data: { ticket: 'tic_123' } });
    await settle();
    expect(document.querySelector('.renewal-qr')).not.toBeNull();
  });

  it('falha ao cobrar (ticket vazio) e falls-closed: continua mostrando o aviso, sem travar', async () => {
    vi.mocked(PanelClient.renewalTicket).mockResolvedValue({ status: 200, data: {} });
    overlay.show(CHECK, false);
    overlay.handleAction('left');
    overlay.handleAction('select');
    await settle();
    expect(RenewalClient.charge).not.toHaveBeenCalled();
    expect(overlay.visible).toBe(true);
    expect(document.querySelector('.renewal-qr')).toBeNull();
  });
});

describe('RenewalOverlay — expired (aviso primeiro, nao cobra na hora)', () => {
  it('NAO cobra ao abrir no expired; cobra (blocked:true) so ao tocar "Renovar"', async () => {
    overlay.show({ ...CHECK, state: 'expired' }, true);
    await settle();
    expect(RenewalClient.charge).not.toHaveBeenCalled();
    expect(document.querySelector('.renewal-qr')).toBeNull();
    overlay.handleAction('left'); overlay.handleAction('select');
    await settle();
    expect(RenewalClient.charge).toHaveBeenCalledWith('tic_123', true);
    expect(document.querySelector('.renewal-qr')).not.toBeNull();
  });
});

describe('RenewalOverlay — polling e anti-pagamento-duplo', () => {
  it('nunca regenera o QR enquanto awaiting, mesmo passando o tempo', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(RenewalClient.charge).toHaveBeenCalledTimes(1);
    expect(RenewalClient.pollStatus).toHaveBeenCalled();
  });

  it('para de chamar a rede depois de hide() (sem timer vazando)', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    overlay.hide();
    const callsBefore = vi.mocked(RenewalClient.pollStatus).mock.calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(RenewalClient.pollStatus).toHaveBeenCalledTimes(callsBefore);
  });

  it('confirmed -> estado "liberando" e dispara re-check de ativação', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    vi.mocked(RenewalClient.pollStatus).mockResolvedValue('confirmed');
    await vi.advanceTimersByTimeAsync(5000);
    expect(text('.renewal-status')).toContain('Payment received');
    await vi.advanceTimersByTimeAsync(5000);
    expect(ActivationService.refresh).toHaveBeenCalled();
  });

  it('confirmed -> para de perguntar o status_url ao gestor para sempre', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    vi.mocked(RenewalClient.pollStatus).mockResolvedValue('confirmed');
    await vi.advanceTimersByTimeAsync(5000); // poll que detecta confirmed
    const callsAtConfirm = vi.mocked(RenewalClient.pollStatus).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000); // 10 min — nenhum poll novo
    expect(RenewalClient.pollStatus).toHaveBeenCalledTimes(callsAtConfirm);
  });

  it('confirmed + ainda bloqueado -> re-check de ativação para sozinho depois de ~3 min', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    vi.mocked(RenewalClient.pollStatus).mockResolvedValue('confirmed');
    await vi.advanceTimersByTimeAsync(5000); // vira releasing, começa o re-check
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000 + 1000); // passa o teto de 3 min, continua bloqueado
    const callsAfterCap = vi.mocked(ActivationService.refresh).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // nenhuma chamada nova depois do teto
    expect(ActivationService.refresh).toHaveBeenCalledTimes(callsAfterCap);
    expect(overlay.visible).toBe(true); // não fecha sozinha sem desbloquear, mas também não martela pra sempre
  });

  it('confirmed + desbloqueia durante o re-check -> fecha a tela sozinha', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    vi.mocked(RenewalClient.pollStatus).mockResolvedValue('confirmed');
    await vi.advanceTimersByTimeAsync(5000); // vira releasing, 1ª chamada de refresh já dispara aqui
    activationState.locked = false; // a próxima chamada de refresh já encontra liberado
    await vi.advanceTimersByTimeAsync(5000);
    expect(overlay.visible).toBe(false);
  });

  it('expired/not_found no polling mostra aviso de dupla cobranca e permite gerar outro QR', async () => {
    overlay.show(CHECK, true);
    await settle();
    overlay.handleAction('left'); overlay.handleAction('select'); await settle(); // vencido agora exige tocar "Renovar"
    vi.mocked(RenewalClient.pollStatus).mockResolvedValue('expired');
    await vi.advanceTimersByTimeAsync(5000);
    expect(text('.renewal-status')).toContain('expired');
    expect(document.querySelector('[data-renewal-action="retry"]')).not.toBeNull();
  });
});
