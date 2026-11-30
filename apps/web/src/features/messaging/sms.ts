/**
 * SMS length, as the API counts it (apps/api/src/modules/messaging/sms.ts):
 * GSM-7 160 / 153 per part, anything else UCS-2 70 / 67. Kept in step by
 * sms.test.ts.
 */
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€\f';

export function smsLength(text: string): { encoding: 'GSM-7' | 'UCS-2'; units: number; segments: number } {
  let units = 0;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) units += 1;
    else if (GSM_EXTENDED.includes(ch)) units += 2;
    else {
      const u = text.length;
      return { encoding: 'UCS-2', units: u, segments: u <= 70 ? 1 : Math.ceil(u / 67) };
    }
  }
  return { encoding: 'GSM-7', units, segments: units <= 160 ? 1 : Math.ceil(units / 153) };
}

/** The text as sent: "<Shop>: <text>", plus the STOP line on marketing. */
export function composeSms(shopName: string, text: string, marketing: boolean): string {
  const t = text.trim();
  const named = t.toLowerCase().startsWith(shopName.toLowerCase()) ? t : `${shopName}: ${t}`;
  return !marketing || /reply stop/i.test(named) ? named : `${named} Reply STOP to opt out`;
}
