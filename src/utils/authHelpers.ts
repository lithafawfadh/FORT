import { User } from '../types';

export const INTERNAL_AUTH_DOMAIN = 'fort.local';

/**
 * Maps a F.O.R.T username to its deterministic internal Supabase Auth email.
 * Keeps the user-facing login screen username-only while using real bcrypt + JWT auth.
 */
export function usernameToAuthEmail(username: string): string {
  const normalized = String(username || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');

  if (!normalized) {
    throw new Error('Username cannot be empty');
  }

  return `${normalized}@${INTERNAL_AUTH_DOMAIN}`;
}

/**
 * Strips any `password` field from a user object before storing in state or localStorage.
 */
export function sanitizeUserForClient(user: User): Omit<User, 'password'> {
  const { password: _removed, ...safeUser } = user;
  void _removed;
  return safeUser;
}

/**
 * Explicit safe column list for querying `public.users` — never selects `password`.
 */
export const SAFE_USER_COLUMNS =
  'id, name, username, role, email, join_date, avatar_url, status, deactivated_at, deactivated_by, deactivation_reason';
