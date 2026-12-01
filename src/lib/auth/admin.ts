import type { SessionData } from './types';

/**
 * Parses comma-separated admin email addresses from env.
 */
export function parseAdminEmails(raw = process.env.ADMIN_EMAILS): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Checks whether an email address is authorized as an admin.
 */
export function isAdminEmail(
  email?: string | null,
  rawAdminEmails = process.env.ADMIN_EMAILS
): boolean {
  const normalized = email?.trim().toLowerCase();
  if (!normalized) return false;
  return parseAdminEmails(rawAdminEmails).includes(normalized);
}

/**
 * Checks whether an authenticated session carries verified-email provenance.
 * - Web sessions must explicitly carry `emailVerified === true` so pre-fix web
 *   cookies issued before `verified_email` enforcement cannot access admin routes.
 * - Mobile sessions (`kind === 'mobile'`) have always enforced `verified_email === true`
 *   during native exchange, so existing mobile sessions remain verified unless
 *   explicitly marked `emailVerified: false`.
 */
export function hasVerifiedEmailProvenance(session: SessionData | null): boolean {
  if (!session) return false;
  if (session.emailVerified === true) return true;
  return session.kind === 'mobile' && session.emailVerified !== false;
}

/**
 * Checks whether the current authenticated session belongs to an admin user
 * with verified-email provenance.
 */
export function isAdminSession(
  session: SessionData | null,
  rawAdminEmails = process.env.ADMIN_EMAILS
): boolean {
  return Boolean(
    session &&
      hasVerifiedEmailProvenance(session) &&
      isAdminEmail(session.user?.email, rawAdminEmails)
  );
}
