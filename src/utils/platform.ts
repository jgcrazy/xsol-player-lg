// The same bundle ships to LG (webOS), Samsung (Tizen, see Tizen/) and the
// desktop preview. Tizen is the one runtime that announces itself with a global.
export function isTizen(): boolean {
  return typeof window !== 'undefined' && 'tizen' in window;
}
