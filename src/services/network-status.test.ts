// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchNetwork } from './network-status';

type Bridge = { onservicecallback: ((message: string) => void) | null; call: ReturnType<typeof vi.fn> };
const host = window as unknown as { PalmServiceBridge?: unknown };

afterEach(() => { delete host.PalmServiceBridge; });

describe('watchNetwork', () => {
  it('follows the browser events and reports each change once', () => {
    const onChange = vi.fn();
    watchNetwork(onChange);
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    expect(onChange.mock.calls).toEqual([[false], [true]]);
  });

  it('on webOS follows the connection manager link state instead', () => {
    let bridge: Bridge | null = null;
    host.PalmServiceBridge = function (this: Bridge) {
      this.onservicecallback = null;
      this.call = vi.fn();
      bridge = this;
    };
    const onChange = vi.fn();
    watchNetwork(onChange);
    const push = (status: object) => bridge!.onservicecallback!(JSON.stringify({ returnValue: true, ...status }));

    expect(bridge!.call).toHaveBeenCalledWith(
      'luna://com.webos.service.connectionmanager/getStatus', '{"subscribe":true}');
    push({ wired: { state: 'disconnected' }, wifi: { state: 'connected' } });
    push({ wired: { state: 'disconnected' }, wifi: { state: 'disconnected' } });
    push({ wired: { state: 'connected' }, wifi: { state: 'disconnected' } });
    window.dispatchEvent(new Event('offline')); // ignored on webOS
    expect(onChange.mock.calls).toEqual([[false], [true]]);
  });
});
