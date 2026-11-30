/**
 * Phone numbers as E.164 (`+447700900123`), the form Twilio and the
 * `contact_addresses` table use. Numbers come from delivery addresses and
 * forms, written every way people write them; UK is the default country.
 */

/** E.164, or null when the input can't be a phone number. */
export function normalisePhone(raw: string | null | undefined, defaultCountry: 'GB' = 'GB'): string | null {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  // Drop an extension ("ext 12", "x12", "#12").
  s = s.replace(/\s*(?:ext\.?|extension|x|#)\s*\d+\s*$/i, '');
  const plus = s.startsWith('+');
  let digits = s.replace(/\D/g, '');
  if (!digits) return null;

  if (plus) {
    // Already international.
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (defaultCountry === 'GB') {
    if (digits.startsWith('44') && digits.length >= 11 && digits.length <= 13) {
      // "44 7700 900123" written without the plus.
    } else if (digits.startsWith('0')) {
      digits = `44${digits.slice(1)}`;
    } else if (digits.length === 10 && digits.startsWith('7')) {
      // A UK mobile with its leading 0 lost (common in spreadsheets).
      digits = `44${digits}`;
    } else {
      return null;
    }
  }
  // UK numbers: "(0)" written inside an international number.
  if (digits.startsWith('440')) digits = `44${digits.slice(3)}`;
  if (digits.length < 8 || digits.length > 15) return null;
  if (digits.startsWith('44') && digits.length !== 12) return null;
  return `+${digits}`;
}

/** A UK mobile (+447…), the only kind of UK number that takes SMS. */
export function isUkMobile(e164: string): boolean {
  return /^\+447\d{9}$/.test(e164);
}

/** For logs and admin lists: keep the country code and last three digits. */
export function maskPhone(e164: string): string {
  return e164.length > 6 ? `${e164.slice(0, 3)}${'•'.repeat(e164.length - 6)}${e164.slice(-3)}` : '•••';
}
