/**
 * Normalizes a phone number someone typed into the dashboard into the
 * exact digit string WhatsApp's own JID always uses, so it actually
 * matches a real sender instead of silently never matching.
 *
 * The one real, recurring mistake this fixes: a Sri Lankan number typed
 * the way you'd naturally dial it locally — a leading 0 (e.g.
 * "0766914650") — instead of the international format WhatsApp's JID
 * always carries (e.g. "94766914650"). Stripping non-digit characters
 * alone (what every add-student/add-admin form here used to do) doesn't
 * fix this: "0766914650" and "94766914650" are genuinely different digit
 * strings, not just different formatting of the same one, so no number
 * of regexes removing spaces/dashes/+ signs closes that gap — the 0 has
 * to be recognized as a local trunk prefix and swapped for the country
 * code. Left alone for anything that isn't this exact 10-digit, 0-led
 * shape, rather than guessing at other countries' numbers.
 */
export function normalizeLkPhoneDigits(raw: string): string {
  const digits = raw.replace(/[^0-9]/g, "");
  if (digits.length === 10 && digits.startsWith("0")) {
    return "94" + digits.slice(1);
  }
  return digits;
}
