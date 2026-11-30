/**
 * Which line the two-player status shows, as a string key (the UI lane turns it into words, src/ui/strings.ts).
 *
 * Why its own file: the choice reads only the session and how long its status has lasted, so tests can check every
 * line without a Phaser scene. Order: what the connection says (the relay is unreachable, busy, full, or the game is
 * (re)connecting) comes first; then a guest hearing a host of another climb; then the session's own status.
 */
import type { NetplayConfig } from '../../config/netplay.config';
import type { NetplaySession, SessionStatus } from './session';

export type StatusKey = 'netplay.waiting' | 'netplay.waiting.share' | 'netplay.noHost' | 'netplay.otherWorld' | 'netplay.connected' | 'netplay.back'
  | 'netplay.left' | 'netplay.refused.version' | 'netplay.refused.full' | 'netplay.refused.timeout' | 'netplay.connecting' | 'netplay.reconnecting'
  | 'netplay.unreachable' | 'netplay.busy';

type SessionView = Pick<NetplaySession, 'role' | 'link' | 'otherWorld' | 'refusedReason' | 'peerId' | 'resumed'>;

/** What the connection itself says (the relay only): it comes before the session's own line, except a refusal. */
function linkKey(session: SessionView): StatusKey | undefined {
  const link = session.link();
  if (link.trouble === 'full') return 'netplay.refused.full';
  if (link.trouble === 'busy') return 'netplay.busy';
  if (link.trouble === 'unreachable') return 'netplay.unreachable';
  if (link.trouble === 'reconnecting' && link.state !== 'open') return 'netplay.reconnecting';
  if (link.state === 'connecting') return 'netplay.connecting';
  return undefined;
}

/** The key for `status`, shown for `shownForMs` so far; undefined hides the line. */
export function netplayStatusKey(session: SessionView, status: SessionStatus, shownForMs: number,
  config: Pick<NetplayConfig, 'noHostAfterMs' | 'connectedNoticeMs' | 'leftNoticeMs'>): StatusKey | undefined {
  if (status !== 'refused') { const key = linkKey(session); if (key) return key; }
  // A host of this room is in another climb (it changed its link): this game cannot join it without the new link.
  if (session.role === 'guest' && session.otherWorld() && status !== 'connected') return 'netplay.otherWorld';
  switch (status) {
    // A full room keeps asking (it frees up when a silent guest is replaced): say so while waiting. A host waiting
    // for its guest shows the room code and the link to send (the UI reads them from `netplayShare`).
    case 'waiting': {
      if (session.refusedReason() === 'full') return 'netplay.refused.full';
      if (session.role === 'host') return 'netplay.waiting.share';
      // A guest nobody answers: the relay says the room is empty, or nothing came for a while (a wrong or old code).
      const others = session.link().others;
      return session.peerId() === null && (others === 0 || shownForMs >= config.noHostAfterMs) ? 'netplay.noHost' : 'netplay.waiting';
    }
    case 'connected': return shownForMs >= config.connectedNoticeMs ? undefined : session.resumed() ? 'netplay.back' : 'netplay.connected';
    case 'left': return shownForMs < config.leftNoticeMs ? 'netplay.left' : undefined;
    case 'refused': return session.refusedReason() === 'timeout' ? 'netplay.refused.timeout' : 'netplay.refused.version';
  }
}
