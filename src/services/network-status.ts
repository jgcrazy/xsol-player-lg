import { isLunaAvailable, lunaRequest, type LunaResponse } from './luna';

interface ConnectionStatus extends LunaResponse {
  wired?: { state?: string };
  wifi?: { state?: string };
}

/**
 * Reports the TV losing and regaining its network link, once per change.
 * webOS asks its connection manager, since the engine's own online/offline
 * events are not dependable there; everything else uses those events (the
 * Tizen shim raises them from Samsung's network API).
 */
export function watchNetwork(onChange: (online: boolean) => void): void {
  let online = true;
  const set = (next: boolean): void => {
    if (next === online) return;
    online = next;
    onChange(next);
  };

  if (isLunaAvailable()) {
    lunaRequest<ConnectionStatus>('luna://com.webos.service.connectionmanager', {
      method: 'getStatus',
      subscribe: true,
      // Link state, not internet reachability: a playlist served from the LAN
      // still plays with the router's uplink down.
      onSuccess: (status) => set(
        status.wired?.state === 'connected' || status.wifi?.state === 'connected',
      ),
    });
    return;
  }

  window.addEventListener('offline', () => set(false));
  window.addEventListener('online', () => set(true));
  if (navigator.onLine === false) set(false);
}
