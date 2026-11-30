/**
 * Netplay status: one short line for the two-player climb (connecting, waiting for the other player, connected, the
 * other player left, the connection dropped, or why the two could not play together). While a host waits, it also
 * shows the room code and the link to send, with a button that copies the link.
 *
 * Why a component of its own: the game only writes a string key (`snapshot.netplayKey`) and, for a host, the room and
 * link (`snapshot.netplayShare`); the words live in strings.ts like every player-facing text. In solo play neither is
 * set, so nothing shows. Removing this component changes nothing about play.
 */
import { STRINGS, t, type StringKey } from '../../strings';
import type { UiComponent } from '../../types';
import type { GameSnapshot } from '../../../shared/contracts/game-state';
import './netplay-status.css';

/** The key whose line carries the room code and the link. */
const SHARE_KEY = 'netplay.waiting.share';

export const netplayStatus: UiComponent = {
  id: 'netplay-status',
  visibleIn: ['menu', 'playing', 'paused', 'finished'],
  mount(root, { stores }) {
    const box = document.createElement('div');
    box.className = 'netplay-status';
    box.setAttribute('role', 'status');
    box.hidden = true;
    const line = document.createElement('div');
    const share = document.createElement('div');
    share.className = 'netplay-status__share';
    const link = document.createElement('input');
    link.className = 'netplay-status__link';
    link.readOnly = true;
    link.setAttribute('aria-label', t('netplay.copyLink'));
    link.addEventListener('focus', () => link.select());
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'netplay-status__copy';
    copy.textContent = t('netplay.copyLink');
    copy.addEventListener('click', () => {
      link.select();
      // Copied: give the keys back to the game (the button would take Space; the box would keep the focus).
      const done = (): void => { copy.textContent = t('netplay.copied'); link.blur(); };
      // The clipboard needs a secure page (https or localhost); without it the link stays selected for Ctrl+C.
      void navigator.clipboard?.writeText(link.value).then(done, () => undefined);
      copy.blur();
    });
    share.append(link, copy);
    box.append(line, share);
    root.append(box);

    let shown = '';
    const render = (snapshot: GameSnapshot): void => {
      const key = snapshot.netplayKey;
      const known = key !== undefined && Object.hasOwn(STRINGS, key);
      const room = snapshot.netplayShare;
      const withShare = known && key === SHARE_KEY && room !== undefined;
      const signature = `${known ? key : ''}|${withShare ? `${room.room}|${room.joinUrl}` : ''}`;
      if (signature === shown) return;
      shown = signature;
      box.hidden = !known;
      box.dataset.key = known ? key : '';
      line.textContent = known ? t(key as StringKey).replace('{room}', withShare ? room.room : '') : '';
      share.hidden = !withShare;
      if (withShare && link.value !== room.joinUrl) { link.value = room.joinUrl; copy.textContent = t('netplay.copyLink'); }
    };
    render(stores.snapshot.get());
    const unsubscribe = stores.snapshot.subscribe(render);
    return () => { unsubscribe(); box.remove(); };
  },
};
