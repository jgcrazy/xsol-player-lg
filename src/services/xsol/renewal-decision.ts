/**
 * QR de renovação na TV (Fase 2 — contrato em
 * `.superpowers/sdd/tv-renewal-painel-apps/contrato-fase2.md`).
 *
 * Lógica PURA, sem rede/DOM, para ser testável sem subir o app: decide quando
 * oferecer o QR e traduz as respostas do gestor em estados de tela. Fail-closed
 * sempre — qualquer dúvida devolve "nada" ou mantém o estado de espera, nunca
 * inventa um estado de sucesso. Porta 1:1 de `tv_renewal_decision.dart`
 * (02-Nova_IPTV_Flutter_App), já testado e em produção.
 */

/** `amount_cents` em BRL formatado (`2500` → `R$ 25,00`). */
export function formatAmountCents(amountCents: number): string {
  const reais = Math.floor(amountCents / 100);
  const centavos = String(amountCents % 100).padStart(2, '0');
  return `R$ ${reais},${centavos}`;
}

/** Resposta do gestor a `mode:check` (`eligible:true`) — barata, não cria cobrança. */
export interface RenewalCheck {
  /** `"expiring"` (vence em ≤3 dias) ou `"expired"` (já vencido). */
  state: 'expiring' | 'expired';
  amountCents: number;
  currency: string;
  plan: string;
  /** Só a DATA (`AAAA-MM-DD`) da assinatura no gestor; `null`/ausente = não mostra data. */
  dueDate: string | null;
}

/** `amount_cents` em BRL formatado. */
export function checkAmountFormatted(check: RenewalCheck): string {
  return formatAmountCents(check.amountCents);
}

/**
 * `due_date` (`AAAA-MM-DD`) → `DD/MM` para "Sua assinatura vence em DD/MM".
 * `null` em qualquer formato inesperado — fail-closed: só deixa de mostrar a
 * data, nunca quebra a tela.
 */
export function checkDueDateFormatted(check: RenewalCheck): string | null {
  const raw = check.dueDate;
  if (!raw) return null;
  const parts = raw.split('-');
  if (parts.length !== 3) return null;
  const [, mes, dia] = parts;
  if (mes.length !== 2 || dia.length !== 2) return null;
  if (!/^\d+$/.test(mes) || !/^\d+$/.test(dia)) return null;
  return `${dia}/${mes}`;
}

/**
 * `POST /api/tv/renewal` com `mode:check` → `null` cobre todo caso fail-closed
 * do contrato (`eligible:false`, `state` fora do esperado, 401/429/503,
 * timeout, corpo malformado).
 */
export function parseRenewalCheckResponse(data: unknown): RenewalCheck | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  if (rec.eligible !== true) return null;
  const state = typeof rec.state === 'string' ? rec.state : '';
  if (state !== 'expiring' && state !== 'expired') return null;
  // Tela de dinheiro: sem valor não se oferece renovação (evita "R$ 0,00").
  const amountCents = typeof rec.amount_cents === 'number' ? rec.amount_cents : 0;
  if (amountCents <= 0) return null;
  return {
    state,
    amountCents,
    currency: typeof rec.currency === 'string' ? rec.currency : 'BRL',
    plan: typeof rec.plan === 'string' ? rec.plan : '',
    dueDate: typeof rec.due_date === 'string' ? rec.due_date : null,
  };
}

/** Oferta de renovação devolvida pelo gestor (`eligible:true` no `mode:charge`). */
export interface RenewalOffer {
  key: string;
  brCode: string;
  amountCents: number;
  currency: string;
  plan: string;
  username: string;
  statusUrl: string;
  qrPngUrl: string;
  pollAfterSeconds: number;
  expiresAt: string | null;
}

export function offerAmountFormatted(offer: RenewalOffer): string {
  return formatAmountCents(offer.amountCents);
}

/**
 * `POST /api/tv/renewal` com `mode:charge` → `null` cobre qualquer caso
 * fail-closed do contrato (`eligible:false`, 401/429/503, timeout, corpo malformado).
 */
export function parseRenewalOfferResponse(data: unknown): RenewalOffer | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  if (rec.eligible !== true) return null;
  const brCode = typeof rec.br_code === 'string' ? rec.br_code.trim() : '';
  const statusUrl = typeof rec.status_url === 'string' ? rec.status_url.trim() : '';
  if (!brCode || !statusUrl) return null;
  const amountCents = typeof rec.amount_cents === 'number' ? rec.amount_cents : 0;
  // Tela de dinheiro: sem valor não se oferece QR (evita "R$ 0,00"), igual a parseRenewalCheckResponse.
  if (amountCents <= 0) return null;
  const pollAfter = typeof rec.poll_after_seconds === 'number' ? rec.poll_after_seconds : 5;
  return {
    key: typeof rec.key === 'string' ? rec.key.trim() : '',
    brCode,
    amountCents,
    currency: typeof rec.currency === 'string' ? rec.currency : 'BRL',
    plan: typeof rec.plan === 'string' ? rec.plan : '',
    username: typeof rec.username === 'string' ? rec.username : '',
    statusUrl,
    qrPngUrl: typeof rec.qr_png_url === 'string' ? rec.qr_png_url : '',
    pollAfterSeconds: pollAfter <= 0 ? 5 : pollAfter,
    expiresAt: typeof rec.expires_at === 'string' ? rec.expires_at : null,
  };
}

export type RenewalAction = 'none' | 'overlay' | 'blockScreen';

/**
 * Gatilho único do QR de renovação: obedece à resposta do gestor, não à
 * validade do aparelho. `null` (qualquer falha/`eligible:false`) → `none`;
 * `expired` → `blockScreen` (caminho principal); `expiring` → `overlay` dispensável.
 */
export function decideFromCheck(check: RenewalCheck | null): RenewalAction {
  if (!check) return 'none';
  if (check.state === 'expired') return 'blockScreen';
  if (check.state === 'expiring') return 'overlay';
  return 'none';
}

/**
 * Cache negativo do `check` (`eligible:false`): não repete antes de 1h (evita
 * martelar o gestor em quem não é cliente, mas curto o bastante para um cliente
 * que acabou de vencer ver o QR logo). É validado POR LOGIN (o chamador confere
 * a conta ativa contra a conta gravada). Positivo nunca cacheia.
 */
export function isRenewalCheckNegativeCacheFresh(
  negativeCheckedAt: number | null | undefined,
  cachedAccountId: string | null | undefined,
  activeAccountId: string,
  now = Date.now(),
): boolean {
  if (negativeCheckedAt == null) return false;
  if ((cachedAccountId ?? '') !== activeAccountId) return false; // outro login → re-verifica
  return now - negativeCheckedAt < 60 * 60 * 1000;
}

/** `GET {status_url}` → `status`. */
export type RenewalPollStatus = 'awaiting' | 'confirmed' | 'expired' | 'not_found' | 'unknown';

export function parsePollStatus(data: unknown): RenewalPollStatus {
  if (!data || typeof data !== 'object') return 'unknown';
  const status = (data as Record<string, unknown>).status;
  if (status === 'awaiting' || status === 'confirmed' || status === 'expired' || status === 'not_found') return status;
  return 'unknown';
}

/** Estado de tela a partir do polling. `unknown`/`awaiting` mantêm a espera. */
export type RenewalScreenState = 'awaitingPayment' | 'releasing' | 'expiredRetry';

/**
 * Anti-pagamento-duplo (adendo confirmado com o backend): enquanto `awaiting`,
 * NUNCA regenerar o QR nem desistir do polling — se o webhook se perder, a
 * conciliação do servidor confirma sozinha em até ~25 min.
 */
export const RENEWAL_AWAITING_PATIENCE_MESSAGE =
  'Se você já pagou, aguarde alguns minutos — a confirmação pode demorar.';

/** Só se oferece QR novo quando o status vira `expired`/`not_found`. */
export const RENEWAL_NEW_QR_DOUBLE_PAYMENT_WARNING =
  'Se você acabou de pagar o código anterior, aguarde alguns minutos antes de pagar novamente.';

/** A partir de quanto tempo em `awaiting` a tela acrescenta o aviso de paciência. */
export const RENEWAL_AWAITING_PATIENCE_THRESHOLD_MS = 2 * 60 * 1000;

export interface RenewalPollDecision {
  state: RenewalScreenState;
  message: string | null;
}

/**
 * `elapsedAwaitingMs`: há quanto tempo a tela está em `awaiting` (desde que a
 * cobrança atual foi aberta) — só decide a mensagem de paciência, nunca troca
 * o QR nem para o polling.
 */
export function decidePollState(status: RenewalPollStatus, elapsedAwaitingMs = 0): RenewalPollDecision {
  switch (status) {
    case 'confirmed':
      return { state: 'releasing', message: null };
    case 'expired':
    case 'not_found':
      return { state: 'expiredRetry', message: RENEWAL_NEW_QR_DOUBLE_PAYMENT_WARNING };
    case 'awaiting':
    case 'unknown':
    default:
      return {
        state: 'awaitingPayment',
        message: elapsedAwaitingMs >= RENEWAL_AWAITING_PATIENCE_THRESHOLD_MS ? RENEWAL_AWAITING_PATIENCE_MESSAGE : null,
      };
  }
}
