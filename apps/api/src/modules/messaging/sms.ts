/**
 * SMS text (docs/messaging/SPEC.md 5.2): how long a message is, and the
 * wording every text carries — the shop's name first, and on marketing
 * "Reply STOP to opt out" at the end.
 */

// GSM 03.38: one septet each; the extension table costs two.
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€\f';

export interface SmsLength {
  encoding: 'GSM-7' | 'UCS-2';
  /** Characters as the network counts them (an extended GSM character is 2). */
  units: number;
  segments: number;
  /** Left in the last segment. */
  remaining: number;
}

export function smsLength(text: string): SmsLength {
  let units = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) units += 1;
    else if (GSM_EXTENDED.includes(ch)) units += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (!gsm) {
    // UTF-16 code units: an emoji is two.
    units = text.length;
    const segments = units <= 70 ? 1 : Math.ceil(units / 67);
    return { encoding: 'UCS-2', units, segments, remaining: (segments === 1 ? 70 : segments * 67) - units };
  }
  const segments = units <= 160 ? 1 : Math.ceil(units / 153);
  return { encoding: 'GSM-7', units, segments, remaining: (segments === 1 ? 160 : segments * 153) - units };
}

export const STOP_LINE = 'Reply STOP to opt out';

/** The text as sent: "<Shop>: <text>", plus the STOP line on marketing. */
export function composeSms(input: { shopName: string; text: string; marketing: boolean }): string {
  const text = input.text.trim();
  const named = text.toLowerCase().startsWith(input.shopName.toLowerCase()) ? text : `${input.shopName}: ${text}`;
  if (!input.marketing || /reply stop/i.test(named)) return named;
  return `${named} ${STOP_LINE}`;
}

/** Keywords that withdraw consent, and that restore delivery (Twilio's own list). */
export const STOP_WORDS = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE', 'STOP ALL'];
export const START_WORDS = ['START', 'UNSTOP', 'YES'];

export function keywordOf(body: string | undefined): 'stop' | 'start' | null {
  const w = (body ?? '').trim().toUpperCase().replace(/[.!]+$/, '');
  if (STOP_WORDS.includes(w)) return 'stop';
  if (START_WORDS.includes(w)) return 'start';
  return null;
}
