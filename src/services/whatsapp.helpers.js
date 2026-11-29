import path from 'path';

// Guide: strip every char except letters, numbers, _ and - (path traversal protection)
export const cleanTenantId = (tenantId) =>
  String(tenantId || 'main').replace(/[^a-zA-Z0-9_-]/g, '');

export const sessionPath = (tenantId) =>
  path.join(process.cwd(), '.wa_sessions', `session_${cleanTenantId(tenantId)}`);

// Guide: digits only, 00 -> strip, 10 digits -> add 91 (India default in guide).
// Pakistan addition: 11 digits starting with 0 (03xx...) -> 0 hata kar 92 lagao.
// 10 digits starting with 3 (3xx...) -> 92 lagao. Valid length 10-15.
export const cleanPhone = (rawPhone) => {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.substring(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = '92' + digits.substring(1);
  else if (digits.length === 10 && digits.startsWith('3')) digits = '92' + digits;
  else if (digits.length === 10) digits = '91' + digits; // guide default
  return digits;
};

export const chatIdFor = (rawPhone) => `${cleanPhone(rawPhone)}@s.whatsapp.net`;

export const isImageName = (name = '') => /\.(png|jpe?g|webp)$/i.test(name);
