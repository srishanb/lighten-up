/**
 * Room codes for the two-player climb: six characters a person can read aloud or type without mistakes.
 *
 * The alphabet has no vowels (so a code never spells a word) and none of the look-alikes 0/O, 1/I/L. 27 symbols and
 * 6 places give about 387 million codes: two players who start at the same moment never meet by chance.
 */
export const ROOM_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ23456789';
export const ROOM_CODE_LENGTH = 6;

/** A new code; `randomInt(n)` returns a whole number from 0 to n - 1 (the browser's crypto in the game). */
export function makeRoomCode(randomInt: (n: number) => number): string {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) code += ROOM_ALPHABET[Math.max(0, Math.min(ROOM_ALPHABET.length - 1, randomInt(ROOM_ALPHABET.length)))];
  return code;
}

/** A random whole number below `n` from the browser's crypto (falls back to Math.random where there is none). */
export function cryptoInt(n: number): number {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') {
    const word = new Uint32Array(1);
    c.getRandomValues(word);
    return word[0]! % n;
  }
  return Math.floor(Math.random() * n);
}
