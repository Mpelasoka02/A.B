/**
 * Phone helpers for WhatsApp links and customer records.
 * WhatsApp wa.me requires international digits only: country code + number,
 * with no "+" or "@" (e.g. https://wa.me/255712345678).
 */
export function normalizePhoneDigits(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  // Tanzanian local format: 0712345678 -> 255712345678
  if (digits.startsWith('0') && digits.length === 10) return '255' + digits.slice(1);
  if (digits.startsWith('255') && digits.length === 12) return digits;
  if (digits.length === 9 && !digits.startsWith('0')) return '255' + digits;
  // International numbers (never a local number with a leading 0).
  if (digits.length >= 9 && digits.length <= 15 && !digits.startsWith('0')) return digits;
  return '';
}

export function formatPhone(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  return digits ? `+${digits}` : String(raw || '').trim();
}

export function whatsAppChatUrl(raw: string, fallback = '255748201020', text = ''): string {
  const digits = normalizePhoneDigits(raw);
  const base = `https://wa.me/${digits || fallback}`;
  const message = String(text || '').trim();
  return message ? `${base}?text=${encodeURIComponent(message)}` : base;
}

export function telUrl(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  return `tel:${digits ? '+' + digits : String(raw || '').trim()}`;
}
