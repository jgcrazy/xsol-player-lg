import { CONFIG } from '../../config';
import { createLogger } from '../../utils/logger';
import { StorageService } from '../storage-service';
import {
  parsePollStatus,
  parseRenewalCheckResponse,
  parseRenewalOfferResponse,
  type RenewalCheck,
  type RenewalOffer,
  type RenewalPollStatus,
} from './renewal-decision';

const log = createLogger('Renewal');
const ENDPOINT = '/api/tv/renewal';

/** Cliente do gestor (Fase 2 — QR de renovação). SEM assinatura device/v1: só
 * o ticket de uso único (emitido pelo painel) vai no corpo. Timeout curto e
 * sem retry automático — qualquer falha é fail-closed; quem chama trata
 * `null`/`'unknown'` como "não oferece QR" / "continua esperando". */

function shortTicket(ticket: string): string {
  return ticket.slice(0, 12);
}

async function post(ticket: string, fields: Record<string, unknown>): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.XSOL.GESTAO_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(CONFIG.XSOL.GESTAO_BASE_URL + ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ticket, ...fields }),
      signal: controller.signal,
    });
    if (response.status !== 200) {
      log.warn('Gestor request refused', `event=renewal.${String(fields.mode)}.refused`,
        `status=${response.status}`, `ticket=${shortTicket(ticket)}…`);
      return null;
    }
    try {
      return await response.json();
    } catch {
      return null;
    }
  } catch (error) {
    log.warn('Gestor unreachable', `event=renewal.${String(fields.mode)}.failed`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const RenewalClient = {
  /** `mode:check` — barato, NÃO cria cobrança nem aviso ao admin. */
  async check(ticket: string, activeAccountId = ''): Promise<RenewalCheck | null> {
    const tkt = ticket.trim();
    if (!tkt) return null;
    const data = await post(tkt, { mode: 'check' });
    if (data && typeof data === 'object' && (data as Record<string, unknown>).eligible === false) {
      const link = StorageService.getDeviceLink();
      link.renewalCheckNegativeAt = Date.now();
      link.renewalCheckNegativeAccountId = activeAccountId; // cache por login
      StorageService.setDeviceLink(link);
    }
    return parseRenewalCheckResponse(data);
  },

  /**
   * `mode:charge` — CRIA Pix REAL em produção. Só chamar ao efetivamente
   * mostrar o QR. `blocked` = (`state=="expired"`); `false` nunca gera o
   * aviso de admin "TV bloqueada com assinatura em dia".
   */
  async charge(ticket: string, blocked: boolean): Promise<RenewalOffer | null> {
    const tkt = ticket.trim();
    if (!tkt) return null;
    const data = await post(tkt, { mode: 'charge', blocked });
    return parseRenewalOfferResponse(data);
  },

  /**
   * `GET {status_url}` — devolve `'unknown'` em qualquer falha (fail-closed:
   * a tela continua "aguardando pagamento", nunca assume sucesso). Só segue
   * uma `status_url` do MESMO host+esquema do gestor configurado — nunca um
   * GET numa URL arbitrária dirigida por rede.
   */
  async pollStatus(statusUrl: string): Promise<RenewalPollStatus> {
    const url = statusUrl.trim();
    if (!url) return 'unknown';
    let target: URL;
    let base: URL;
    try {
      target = new URL(url);
      base = new URL(CONFIG.XSOL.GESTAO_BASE_URL);
    } catch {
      return 'unknown';
    }
    if (target.host.toLowerCase() !== base.host.toLowerCase() || target.protocol !== base.protocol) {
      return 'unknown';
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.XSOL.GESTAO_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (response.status !== 200) return 'unknown';
      let data: unknown = null;
      try {
        data = await response.json();
      } catch {
        return 'unknown';
      }
      return parsePollStatus(data);
    } catch (error) {
      log.warn('Gestor poll failed', 'event=renewal.poll.failed', error);
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  },
};
