// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  decideFromCheck,
  decidePollState,
  isRenewalCheckNegativeCacheFresh,
  parsePollStatus,
  parseRenewalCheckResponse,
  parseRenewalOfferResponse,
  checkAmountFormatted,
  checkDueDateFormatted,
  offerAmountFormatted,
  RENEWAL_AWAITING_PATIENCE_MESSAGE,
  RENEWAL_NEW_QR_DOUBLE_PAYMENT_WARNING,
} from './renewal-decision';

// Gatilho do QR de renovação (Fase 2, precisão do dono 02/12): o app pergunta
// ao gestor (`mode:check`) em vez de olhar a validade do aparelho. Testes
// puros, sem rede — identificadores sintéticos.
describe('parseRenewalCheckResponse', () => {
  it('eligible:false -> null', () => {
    expect(parseRenewalCheckResponse({ eligible: false })).toBeNull();
  });

  it('state:expired -> check com state expired', () => {
    const check = parseRenewalCheckResponse({
      eligible: true,
      state: 'expired',
      amount_cents: 2000,
      currency: 'BRL',
      plan: 'Mensal 1 Tela Extra',
      due_date: '2026-12-02',
    });
    expect(check).not.toBeNull();
    expect(check?.state).toBe('expired');
    expect(check?.amountCents).toBe(2000);
    expect(check?.currency).toBe('BRL');
    expect(check?.plan).toBe('Mensal 1 Tela Extra');
    expect(check?.dueDate).toBe('2026-12-02');
  });

  it('state:expiring -> check com state expiring', () => {
    const check = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal 1 Tela',
    });
    expect(check?.state).toBe('expiring');
  });

  it('state desconhecido -> null (fail-closed)', () => {
    expect(parseRenewalCheckResponse({ eligible: true, state: 'renovado' })).toBeNull();
  });

  it('eligible ausente -> null (fail-closed)', () => {
    expect(parseRenewalCheckResponse({ state: 'expired' })).toBeNull();
  });

  it('corpo malformado (nao e objeto) -> null', () => {
    expect(parseRenewalCheckResponse('oops')).toBeNull();
    expect(parseRenewalCheckResponse(null)).toBeNull();
    expect(parseRenewalCheckResponse(undefined)).toBeNull();
  });

  it('amount_cents ausente ou <= 0 -> null (tela de dinheiro)', () => {
    expect(parseRenewalCheckResponse({ eligible: true, state: 'expiring' })).toBeNull();
    expect(parseRenewalCheckResponse({ eligible: true, state: 'expiring', amount_cents: 0 })).toBeNull();
  });
});

describe('decideFromCheck', () => {
  it('null -> none', () => {
    expect(decideFromCheck(null)).toBe('none');
  });

  it('state expired -> blockScreen', () => {
    const check = parseRenewalCheckResponse({
      eligible: true, state: 'expired', amount_cents: 2000, currency: 'BRL', plan: 'Mensal',
    });
    expect(decideFromCheck(check)).toBe('blockScreen');
  });

  it('state expiring -> overlay', () => {
    const check = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal',
    });
    expect(decideFromCheck(check)).toBe('overlay');
  });
});

describe('amountFormatted', () => {
  it('RenewalCheck: 2000 -> R$ 20,00', () => {
    const check = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal',
    })!;
    expect(checkAmountFormatted(check)).toBe('R$ 20,00');
  });

  it('RenewalOffer: 2000 -> R$ 20,00 (comportamento preservado)', () => {
    const offer = parseRenewalOfferResponse({
      eligible: true, key: 'k1', br_code: '000201...', status_url: 'https://tst.gestao.xyz/api/tv/renewal/k1/status',
      amount_cents: 2000,
    })!;
    expect(offerAmountFormatted(offer)).toBe('R$ 20,00');
  });
});

describe('checkDueDateFormatted', () => {
  it('2026-12-02 -> 02/12', () => {
    const check = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal', due_date: '2026-12-02',
    })!;
    expect(checkDueDateFormatted(check)).toBe('02/12');
  });

  it('ausente/ilegivel -> null (fail-closed, so nao mostra a data)', () => {
    const semData = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal',
    })!;
    expect(checkDueDateFormatted(semData)).toBeNull();

    const malformada = parseRenewalCheckResponse({
      eligible: true, state: 'expiring', amount_cents: 2000, currency: 'BRL', plan: 'Mensal', due_date: 'lixo',
    })!;
    expect(checkDueDateFormatted(malformada)).toBeNull();
  });
});

describe('isRenewalCheckNegativeCacheFresh', () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  it('null -> nao esta fresco (nunca cacheado)', () => {
    expect(isRenewalCheckNegativeCacheFresh(null, 'acc1', 'acc1', now)).toBe(false);
  });

  it('ha 30min, mesma conta -> fresco (nao repetir)', () => {
    const at = now - 30 * 60 * 1000;
    expect(isRenewalCheckNegativeCacheFresh(at, 'acc1', 'acc1', now)).toBe(true);
  });

  it('ha 2h -> nao e mais fresco (pode checar de novo)', () => {
    const at = now - 2 * 60 * 60 * 1000;
    expect(isRenewalCheckNegativeCacheFresh(at, 'acc1', 'acc1', now)).toBe(false);
  });

  it('conta ativa diferente da cacheada -> nao esta fresco (re-verifica)', () => {
    const at = now - 30 * 60 * 1000;
    expect(isRenewalCheckNegativeCacheFresh(at, 'acc1', 'acc2', now)).toBe(false);
  });
});

describe('parseRenewalOfferResponse', () => {
  it('eligible:false -> null (fail-closed)', () => {
    expect(parseRenewalOfferResponse({ eligible: false })).toBeNull();
  });

  it('sem br_code ou status_url -> null', () => {
    expect(parseRenewalOfferResponse({ eligible: true, br_code: '', status_url: 'x' })).toBeNull();
    expect(parseRenewalOfferResponse({ eligible: true, br_code: 'x', status_url: '' })).toBeNull();
  });

  it('amount_cents ausente ou <= 0 -> null (tela de dinheiro, evita R$ 0,00)', () => {
    expect(parseRenewalOfferResponse({ eligible: true, br_code: '000201', status_url: 'https://x/status' })).toBeNull();
    expect(parseRenewalOfferResponse({
      eligible: true, br_code: '000201', status_url: 'https://x/status', amount_cents: 0,
    })).toBeNull();
  });

  it('poll_after_seconds <= 0 -> default 5', () => {
    const offer = parseRenewalOfferResponse({
      eligible: true, br_code: '000201', status_url: 'https://x/status', amount_cents: 2000, poll_after_seconds: 0,
    });
    expect(offer?.pollAfterSeconds).toBe(5);
  });
});

describe('parsePollStatus', () => {
  it('reconhece os 4 estados', () => {
    expect(parsePollStatus({ status: 'awaiting' })).toBe('awaiting');
    expect(parsePollStatus({ status: 'confirmed' })).toBe('confirmed');
    expect(parsePollStatus({ status: 'expired' })).toBe('expired');
    expect(parsePollStatus({ status: 'not_found' })).toBe('not_found');
  });

  it('corpo malformado ou status desconhecido -> unknown (fail-closed)', () => {
    expect(parsePollStatus(null)).toBe('unknown');
    expect(parsePollStatus('oops')).toBe('unknown');
    expect(parsePollStatus({ status: 'paid' })).toBe('unknown');
  });
});

describe('decidePollState', () => {
  it('confirmed -> releasing, sem aviso', () => {
    expect(decidePollState('confirmed')).toEqual({ state: 'releasing', message: null });
  });

  it('expired/not_found -> expiredRetry com aviso de dupla cobranca', () => {
    expect(decidePollState('expired')).toEqual({ state: 'expiredRetry', message: RENEWAL_NEW_QR_DOUBLE_PAYMENT_WARNING });
    expect(decidePollState('not_found')).toEqual({ state: 'expiredRetry', message: RENEWAL_NEW_QR_DOUBLE_PAYMENT_WARNING });
  });

  it('awaiting recente -> awaitingPayment sem aviso', () => {
    expect(decidePollState('awaiting', 10_000)).toEqual({ state: 'awaitingPayment', message: null });
  });

  it('awaiting por mais de 2 minutos -> acrescenta aviso de paciencia', () => {
    expect(decidePollState('awaiting', 2 * 60 * 1000)).toEqual({
      state: 'awaitingPayment', message: RENEWAL_AWAITING_PATIENCE_MESSAGE,
    });
  });

  it('unknown se comporta como awaiting (nunca assume pagamento)', () => {
    expect(decidePollState('unknown', 0)).toEqual({ state: 'awaitingPayment', message: null });
  });
});
