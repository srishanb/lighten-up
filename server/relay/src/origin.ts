/**
 * Which web pages may use the relay: the browser sends the page's origin with every WebSocket request, and the relay
 * accepts only the game's own pages. This stops another website from using the relay from its visitors' browsers.
 * It does not stop a program that writes its own Origin header; the per-connection limits are for that.
 */
import type { RelayConfig } from './config.ts';

const LOCALHOST = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/** True when a connection from this origin (the header's value, or undefined when absent) is allowed. */
export function originAllowed(origin: string | undefined, config: Pick<RelayConfig, 'origins' | 'allowLocalhost' | 'allowNoOrigin'>): boolean {
  if (origin === undefined || origin === '') return config.allowNoOrigin;
  if (config.origins.includes(origin)) return true;
  return config.allowLocalhost && LOCALHOST.test(origin);
}
