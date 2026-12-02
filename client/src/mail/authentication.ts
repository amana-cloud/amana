/**
 * Whether the receiving server found the sender's domain forged: DMARC or SPF failed in the
 * Authentication-Results it recorded (RFC 8601). Only the topmost header counts: it is the one our
 * server added; any below came with the message, and a sender can write what it likes there.
 */
export function failedAuthentication(results: readonly string[] | null | undefined): boolean {
  const ours = results?.[0];
  return !!ours && /\b(dmarc|spf)\s*=\s*fail\b/i.test(ours);
}
