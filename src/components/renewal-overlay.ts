import type { Action } from '../types';
import { CONFIG } from '../config';
import { html } from '../utils/dom';
import { morph } from '../utils/morph';
import { qrDataUrl } from '../utils/qr';
import { t } from '../i18n';
import { createLogger } from '../utils/logger';
import { PanelClient } from '../services/xsol/panel-client';
import { RenewalClient } from '../services/xsol/renewal-client';
import { ActivationService } from '../services/xsol/activation-service';
import {
  checkAmountFormatted,
  checkDueDateFormatted,
  decidePollState,
  offerAmountFormatted,
  type RenewalCheck,
  type RenewalOffer,
  type RenewalScreenState,
} from '../services/xsol/renewal-decision';

const log = createLogger('RenewalOverlay');

/**
 * Tela do QR Pix de renovação (Fase 2 — contrato em
 * `.superpowers/sdd/tv-renewal-painel-apps/contrato-fase2.md`).
 *
 * Fechar/Voltar SEMPRE fecham, vencido ou não — quem decide o que acontece
 * depois é quem chamou `show()` (o Access já está aberto para `blocked`;
 * para `expiring` a tela de origem continua embaixo sem mudar de view).
 * Quem desbloqueia de fato é o re-check de ativação que esta tela dispara
 * sozinha quando o pagamento é confirmado.
 */
export class RenewalOverlay {
  private el: HTMLElement | null = null;
  private pendingCheck: RenewalCheck | null = null;
  private offer: RenewalOffer | null = null;
  private blocked = false;
  private busy = false;
  private screenState: RenewalScreenState = 'awaitingPayment';
  private message: string | null = null;
  private focus: 'action' | 'close' = 'close';
  private awaitingSince = 0;
  private confirmedAt = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activationTimer: ReturnType<typeof setInterval> | null = null;

  get visible(): boolean {
    return this.el !== null && !this.el.classList.contains('hidden');
  }

  /**
   * `check`: resultado do `mode:check` (plano/valor/vencimento). `blocked`:
   * `state=="expired"` — muda só o TEXTO ("seu acesso venceu") e o destino do
   * Fechar; NÃO cobra sozinho. Tanto vencendo quanto vencido mostram "Renovar
   * agora" primeiro: a cobrança (`charge`) só nasce quando o cliente toca nele.
   */
  show(check: RenewalCheck, blocked: boolean): void {
    this.pendingCheck = check;
    this.offer = null;
    this.blocked = blocked;
    this.busy = false;
    this.screenState = 'awaitingPayment';
    this.message = null;
    // Foco inicial no "Renovar agora" (sempre há ação ao abrir); sem ação, Fechar.
    this.focus = this.hasActionButton() ? 'action' : 'close';
    this.confirmedAt = 0;
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'renewal-overlay';
      this.el.setAttribute('data-self-activate', '');
      document.body.appendChild(this.el);
      this.bindEvents();
    }
    this.el.classList.remove('hidden');
    this.render();
    this.startTick();
  }

  hide(): void {
    this.el?.classList.add('hidden');
    this.pendingCheck = null;
    this.offer = null;
    this.stopTick();
    this.stopActivationRecheck();
    if (this.pollTimer !== null) { clearTimeout(this.pollTimer); this.pollTimer = null; }
  }

  handleAction(action: Action): void {
    if (!this.visible) return;
    switch (action) {
      case 'left':
        if (this.hasActionButton()) { this.focus = 'action'; this.render(); }
        break;
      case 'right':
        if (this.hasActionButton()) { this.focus = 'close'; this.render(); }
        break;
      case 'select':
        // Durante a cobrança (busy), um 2º OK (duplo-clique/impaciência) NÃO
        // fecha a tela de dinheiro: ignora até o charge resolver. Sem isso,
        // focus ainda vale 'action' mas hasActionButton() já é false → caía no
        // else hide() e sumia com a cobrança em trânsito.
        if (this.busy) break;
        if (this.focus === 'action' && this.hasActionButton()) void this.requestNewQr();
        else this.hide();
        break;
      case 'back':
        this.hide();
        break;
    }
  }

  private hasActionButton(): boolean {
    return !this.busy && (!this.offer || this.screenState === 'expiredRetry');
  }

  private startTick(): void {
    if (this.tickTimer !== null) return;
    this.tickTimer = setInterval(() => this.render(), 1000);
  }

  private stopTick(): void {
    if (this.tickTimer === null) return;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  /**
   * Só roda depois de `confirmed`. Teto de ~3 min: passado isso, o cliente já
   * está liberado ou o re-check normal do app (`ACTIVATION_RECHECK_INTERVAL_MS`)
   * assume — esta tela nunca martela o painel para sempre.
   */
  private startActivationRecheck(): void {
    if (this.activationTimer !== null) return;
    const startedAt = Date.now();
    const attempt = (): void => {
      void ActivationService.refresh()
        .then(() => {
          if (!this.visible) return;
          if (!ActivationService.locked) { this.hide(); return; } // cliente já liberado
          if (Date.now() - startedAt >= 3 * 60 * 1000) this.stopActivationRecheck();
        })
        .catch(err => log.warn('Activation re-check failed:', err));
    };
    attempt();
    this.activationTimer = setInterval(attempt, CONFIG.XSOL.RENEWAL_ACTIVATION_RECHECK_INTERVAL_MS);
  }

  private stopActivationRecheck(): void {
    if (this.activationTimer === null) return;
    clearInterval(this.activationTimer);
    this.activationTimer = null;
  }

  private schedulePoll(): void {
    if (!this.offer) return;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(), this.offer.pollAfterSeconds * 1000);
  }

  private async poll(): Promise<void> {
    const offer = this.offer;
    if (!this.visible || !offer) return;
    const status = await RenewalClient.pollStatus(offer.statusUrl);
    if (!this.visible || this.offer !== offer) return;
    const elapsed = Date.now() - this.awaitingSince;
    const decision = decidePollState(status, elapsed);
    this.screenState = decision.state;
    this.message = decision.message;
    this.render();
    if (this.screenState === 'releasing') {
      // Status não muda mais depois de confirmado: para de perguntar ao
      // gestor para sempre; só o re-check de ativação continua (com teto).
      if (!this.confirmedAt) this.confirmedAt = Date.now();
      this.startActivationRecheck();
      return;
    }
    if (this.screenState === 'expiredRetry') return; // cliente pede QR novo manualmente
    this.schedulePoll();
  }

  /** Pede ticket NOVO (uso único) e cobra — "Renovar agora"/"Gerar código novo", ou automático em `blocked`. */
  private async requestNewQr(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    let offer: RenewalOffer | null = null;
    try {
      const ticketResponse = await PanelClient.renewalTicket();
      const ticket = ticketResponse.status === 200 && typeof ticketResponse.data.ticket === 'string'
        ? ticketResponse.data.ticket.trim()
        : '';
      if (ticket) offer = await RenewalClient.charge(ticket, this.blocked);
    } catch (error) {
      log.warn('Renewal charge failed:', error);
    }
    if (!this.visible) return;
    this.busy = false;
    if (offer) {
      this.offer = offer;
      this.screenState = 'awaitingPayment';
      this.message = null;
      this.awaitingSince = Date.now();
      this.focus = 'close';
      this.schedulePoll();
    }
    // offer nulo: fail-closed — mantém o aviso de dupla cobrança (expiredRetry), cliente tenta de novo ou fecha.
    this.render();
  }

  private mainText(): string {
    if (this.screenState === 'releasing') {
      return this.confirmedAt && Date.now() - this.confirmedAt > 3 * 60 * 1000
        ? t('renewal.releasingDelayed')
        : t('renewal.releasing');
    }
    if (this.screenState === 'expiredRetry') return t('renewal.expiredRetry');
    if (!this.offer) return this.busy ? t('renewal.generating') : t('renewal.tapToRenew');
    return t('renewal.instruction');
  }

  private bindEvents(): void {
    this.el!.addEventListener('click', (event: MouseEvent) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-renewal-action]');
      if (!target) return;
      if (target.dataset.renewalAction === 'close') this.hide();
      else if (target.dataset.renewalAction === 'retry' && this.hasActionButton()) void this.requestNewQr();
    });
    this.el!.addEventListener('mouseover', (event: MouseEvent) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-renewal-action]');
      if (!target) return;
      const focus = target.dataset.renewalAction === 'retry' ? 'action' : 'close';
      if (focus === this.focus) return;
      this.focus = focus;
      this.render();
    });
  }

  private render(): void {
    if (!this.el || !this.pendingCheck) return;
    const check = this.pendingCheck;
    const offer = this.offer;
    const plan = offer?.plan || check.plan;
    const amount = offer ? offerAmountFormatted(offer) : checkAmountFormatted(check);
    const dueDate = offer ? null : checkDueDateFormatted(check);
    const showQr = offer && this.screenState === 'awaitingPayment';
    const showRetry = this.hasActionButton();
    morph(this.el, html`
      <div class="renewal-dialog" role="dialog" aria-modal="true">
        <h2 class="renewal-plan">${plan}</h2>
        <p class="renewal-amount">${amount}</p>
        ${!offer && this.blocked
          ? html`<p class="renewal-due-date">${t('renewal.expiredNotice')}</p>`
          : (dueDate ? html`<p class="renewal-due-date">${t('renewal.dueDate', { date: dueDate })}</p>` : '')}
        ${showQr
          ? html`<img class="renewal-qr" alt="${t('renewal.qrAlt')}" src="${qrDataUrl(offer.brCode)}">`
          : ''}
        <p class="renewal-status">${this.mainText()}</p>
        ${this.message ? html`<p class="renewal-message">${this.message}</p>` : ''}
        <div class="renewal-buttons">
          ${showRetry ? html`
            <button class="renewal-btn ${this.focus === 'action' ? 'focused' : ''}" data-renewal-action="retry"
                    ${this.busy ? 'disabled' : ''}>${t(offer ? 'renewal.newCode' : 'renewal.renewNow')}</button>
          ` : ''}
          <button class="renewal-btn ${this.focus === 'close' ? 'focused' : ''}"
                  data-renewal-action="close">${t('common.close')}</button>
        </div>
      </div>
    `);
  }
}
