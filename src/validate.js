const MAX_URL_LENGTH = 2048;
const ALIAS_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const RESERVED_ALIASES = new Set(['api', 'health', 'static', 'admin', 'index']);

function validateUrl(raw, { selfHost } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'Enter the URL you want to shorten.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    return { error: `URL is too long. The limit is ${MAX_URL_LENGTH} characters.` };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: 'Enter a valid URL that starts with http:// or https://' };
  }

  // Only web links. Blocks javascript:, data:, file: and similar schemes.
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { error: 'Only http:// and https:// links can be shortened.' };
  }
  if (parsed.username || parsed.password) {
    return { error: 'Links with a username or password in them are not allowed.' };
  }
  // A short link that points back at this service would create a redirect loop.
  if (selfHost && parsed.host === selfHost) {
    return { error: 'That link already points to this service.' };
  }
  return { url: parsed.toString() };
}

function validateAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    return { error: 'Alias must be 3-32 characters: letters, numbers, - or _.' };
  }
  if (RESERVED_ALIASES.has(alias.toLowerCase())) {
    return { error: 'That alias is reserved. Choose another one.' };
  }
  return { alias };
}

module.exports = { validateUrl, validateAlias };
