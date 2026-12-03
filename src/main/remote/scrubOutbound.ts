export function scrubOutbound(text: string): string {
  return text.replace(/__KEYCHAIN_ENC__:[A-Za-z0-9+/=_-]+|\b(?:sk|rk)-[A-Za-z0-9_-]{4,}|\bBearer\s+[A-Za-z0-9._~+=/-]+|\b\d{6,12}:[A-Za-z0-9_-]{20,}/gi,
    '***REDACTED***');
}
