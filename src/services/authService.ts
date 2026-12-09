import { supabase } from '../lib/supabase';
import { User } from '../types';
import { SAFE_USER_COLUMNS, sanitizeUserForClient, usernameToAuthEmail } from '../utils/authHelpers';

interface UserProfileRow {
  id: string;
  name: string;
  username: string;
  role: string;
  email?: string | null;
  join_date: string;
  avatar_url?: string | null;
  status?: 'active' | 'inactive' | null;
  deactivated_at?: string | null;
  deactivated_by?: string | null;
  deactivation_reason?: string | null;
}

function mapProfileRow(row: UserProfileRow): User {
  return sanitizeUserForClient({
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role as 'admin' | 'member',
    email: row.email || undefined,
    joinDate: row.join_date,
    avatarUrl: row.avatar_url || undefined,
    status: row.status || 'active',
    deactivatedAt: row.deactivated_at || undefined,
    deactivatedBy: row.deactivated_by || undefined,
    deactivationReason: row.deactivation_reason || undefined
  });
}

export const authService = {
  async signUp(email: string, password: string) {
    const { data, error } = await supabase.auth.signUp({
      email,
      password
    });
    return { data, error };
  },

  async signIn(email: string, password: string) {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password
    });
    return { data, error };
  },

  async signOut() {
    const { error } = await supabase.auth.signOut();
    return { error };
  },

  async getCurrentUser() {
    const { data: { user } } = await supabase.auth.getUser();
    return user;
  },

  async updateOwnPassword(newPassword: string): Promise<boolean> {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      console.error('Error updating password:', error.message);
      return false;
    }
    return true;
  },

  /**
   * Verifies the server-signed Supabase Auth JWT session and loads the
   * authoritative profile from `public.users`. Prevents localStorage role spoofing.
   */
  async restoreSession(): Promise<User | null> {
    if (!supabase) return null;
    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error || !session?.user) {
        return null;
      }

      const { data: profile, error: profileError } = await supabase
        .from('users')
        .select(SAFE_USER_COLUMNS)
        .eq('id', session.user.id)
        .single();

      if (profileError || !profile || profile.status === 'inactive') {
        await supabase.auth.signOut();
        return null;
      }

      return mapProfileRow(profile);
    } catch (err) {
      console.error('Session restore error:', err);
      return null;
    }
  },

  /**
   * Authenticates both admins and members via Supabase Auth (bcrypt + JWT)
   * while keeping the familiar username-based login UX.
   */
  async loginWithUsername(
    username: string,
    role: 'admin' | 'member',
    password?: string
  ): Promise<User | null> {
    try {
      if (!username.trim() || !password || !password.trim()) {
        return null;
      }

      const authEmail = usernameToAuthEmail(username);
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: authEmail,
        password: password.trim()
      });

      if (authError || !authData.user) {
        return null;
      }

      const { data: profile, error: profileError } = await supabase
        .from('users')
        .select(SAFE_USER_COLUMNS)
        .eq('id', authData.user.id)
        .single();

      if (profileError || !profile) {
        await supabase.auth.signOut();
        return null;
      }

      // Enforce portal role match and active status
      if (profile.role !== role || profile.status === 'inactive') {
        await supabase.auth.signOut();
        return null;
      }

      return mapProfileRow(profile);
    } catch (error) {
      console.error('Login error:', error);
      return null;
    }
  }
};
