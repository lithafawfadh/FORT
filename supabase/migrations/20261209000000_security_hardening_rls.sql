/*
  # F.O.R.T Security Hardening — Strict RLS & Plaintext Password Removal

  IMPORTANT ROLLOUT ORDER (Zero Downtime, Zero Data Loss):
    1. Run `node scripts/migrate-users-to-supabase-auth.mjs` first so every user
       has a matching Supabase Auth account with their exact existing UUID.
    2. Deploy the updated web app (with Supabase Auth login).
    3. Update Google Apps Script `Script Properties` to use SUPABASE_SERVICE_ROLE_KEY
       (server-side only, never exposed to browsers).
    4. Run this SQL migration in Supabase SQL Editor.

  SECURITY GUARANTEES:
    - ZERO anonymous access on every table (including `bank_accounts`).
    - Authenticated members: read-only access to the group ledger (can mark own warnings read).
    - Authenticated admins: full INSERT/UPDATE access.
    - STRICT NO-DELETE at DB level on `payments` and `users` (permanently delete-proof).
    - Admins may DELETE only on `loans`, `warnings`, `activity_logs`, `meeting_reports`, `bank_accounts`.
    - Drops plaintext `password` column from `public.users`.
*/

-- 1. Authoritative server-side admin check (uses signed Supabase Auth JWT)
CREATE OR REPLACE FUNCTION public.is_fort_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users
    WHERE id::text = auth.uid()::text
      AND role = 'admin'
      AND COALESCE(status, 'active') = 'active'
  );
$$;

REVOKE ALL ON FUNCTION public.is_fort_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_fort_admin() TO authenticated;

-- 2. Safely drop all legacy permissive policies across all tables
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN (
        'users', 'payments', 'loans', 'donations',
        'bank_accounts', 'warnings', 'meeting_reports',
        'member_exits', 'activity_logs'
      )
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END $$;

-- 3. Ensure RLS is enabled on every table
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users', 'payments', 'loans', 'donations',
    'bank_accounts', 'warnings', 'meeting_reports',
    'member_exits', 'activity_logs'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END $$;

-- 4. USERS: Authenticated read; Admins INSERT/UPDATE; NO DELETE POLICY (permanently blocked)
CREATE POLICY "fort_users_select_authenticated"
  ON public.users FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "fort_users_insert_admin"
  ON public.users FOR INSERT TO authenticated
  WITH CHECK (public.is_fort_admin());

CREATE POLICY "fort_users_update_admin_or_self"
  ON public.users FOR UPDATE TO authenticated
  USING (public.is_fort_admin() OR id::text = auth.uid()::text)
  WITH CHECK (
    public.is_fort_admin()
    OR (id::text = auth.uid()::text AND role = (SELECT u.role FROM public.users u WHERE u.id::text = auth.uid()::text))
  );

-- 5. PAYMENTS: Authenticated read; Admins INSERT/UPDATE; NO DELETE POLICY (permanently blocked)
CREATE POLICY "fort_payments_select_authenticated"
  ON public.payments FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "fort_payments_insert_admin"
  ON public.payments FOR INSERT TO authenticated
  WITH CHECK (public.is_fort_admin());

CREATE POLICY "fort_payments_update_admin"
  ON public.payments FOR UPDATE TO authenticated
  USING (public.is_fort_admin())
  WITH CHECK (public.is_fort_admin());

-- 6. LOANS: Authenticated read; Admins INSERT/UPDATE/DELETE (for fixing mistakes)
CREATE POLICY "fort_loans_select_authenticated"
  ON public.loans FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "fort_loans_insert_admin"
  ON public.loans FOR INSERT TO authenticated
  WITH CHECK (public.is_fort_admin());

CREATE POLICY "fort_loans_update_admin"
  ON public.loans FOR UPDATE TO authenticated
  USING (public.is_fort_admin())
  WITH CHECK (public.is_fort_admin());

CREATE POLICY "fort_loans_delete_admin"
  ON public.loans FOR DELETE TO authenticated
  USING (public.is_fort_admin());

-- 7. DONATIONS: Authenticated read; Admins INSERT/UPDATE
CREATE POLICY "fort_donations_select_authenticated"
  ON public.donations FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "fort_donations_insert_admin"
  ON public.donations FOR INSERT TO authenticated
  WITH CHECK (public.is_fort_admin());

CREATE POLICY "fort_donations_update_admin"
  ON public.donations FOR UPDATE TO authenticated
  USING (public.is_fort_admin())
  WITH CHECK (public.is_fort_admin());

-- 8. BANK ACCOUNTS: Authenticated read; Admins only for write/delete (prevents account hijacking!)
DO $$
BEGIN
  IF to_regclass('public.bank_accounts') IS NOT NULL THEN
    CREATE POLICY "fort_bank_accounts_select_authenticated"
      ON public.bank_accounts FOR SELECT TO authenticated USING (true);
    CREATE POLICY "fort_bank_accounts_insert_admin"
      ON public.bank_accounts FOR INSERT TO authenticated WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_bank_accounts_update_admin"
      ON public.bank_accounts FOR UPDATE TO authenticated
      USING (public.is_fort_admin()) WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_bank_accounts_delete_admin"
      ON public.bank_accounts FOR DELETE TO authenticated USING (public.is_fort_admin());
  END IF;
END $$;

-- 9. WARNINGS, MEETING REPORTS, MEMBER EXITS, ACTIVITY LOGS (if present)
DO $$
BEGIN
  IF to_regclass('public.warnings') IS NOT NULL THEN
    CREATE POLICY "fort_warnings_select_authenticated"
      ON public.warnings FOR SELECT TO authenticated USING (true);
    CREATE POLICY "fort_warnings_insert_admin"
      ON public.warnings FOR INSERT TO authenticated WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_warnings_update_admin_or_recipient"
      ON public.warnings FOR UPDATE TO authenticated
      USING (public.is_fort_admin() OR member_id::text = auth.uid()::text)
      WITH CHECK (public.is_fort_admin() OR member_id::text = auth.uid()::text);
    CREATE POLICY "fort_warnings_delete_admin"
      ON public.warnings FOR DELETE TO authenticated USING (public.is_fort_admin());
  END IF;

  IF to_regclass('public.meeting_reports') IS NOT NULL THEN
    CREATE POLICY "fort_meeting_reports_select_authenticated"
      ON public.meeting_reports FOR SELECT TO authenticated USING (true);
    CREATE POLICY "fort_meeting_reports_insert_admin"
      ON public.meeting_reports FOR INSERT TO authenticated WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_meeting_reports_update_admin"
      ON public.meeting_reports FOR UPDATE TO authenticated
      USING (public.is_fort_admin()) WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_meeting_reports_delete_admin"
      ON public.meeting_reports FOR DELETE TO authenticated USING (public.is_fort_admin());
  END IF;

  IF to_regclass('public.member_exits') IS NOT NULL THEN
    CREATE POLICY "fort_member_exits_select_authenticated"
      ON public.member_exits FOR SELECT TO authenticated USING (true);
    CREATE POLICY "fort_member_exits_insert_admin"
      ON public.member_exits FOR INSERT TO authenticated WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_member_exits_update_admin"
      ON public.member_exits FOR UPDATE TO authenticated
      USING (public.is_fort_admin()) WITH CHECK (public.is_fort_admin());
  END IF;

  IF to_regclass('public.activity_logs') IS NOT NULL THEN
    CREATE POLICY "fort_activity_logs_select_authenticated"
      ON public.activity_logs FOR SELECT TO authenticated USING (true);
    CREATE POLICY "fort_activity_logs_insert_admin"
      ON public.activity_logs FOR INSERT TO authenticated WITH CHECK (public.is_fort_admin());
    CREATE POLICY "fort_activity_logs_delete_admin"
      ON public.activity_logs FOR DELETE TO authenticated USING (public.is_fort_admin());
  END IF;
END $$;

-- 10. Remove plaintext password column from public.users
ALTER TABLE public.users DROP COLUMN IF EXISTS password;
