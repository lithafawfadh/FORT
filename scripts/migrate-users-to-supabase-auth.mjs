#!/usr/bin/env node
/**
 * One-time, non-destructive migration script:
 * Creates Supabase Auth accounts (`auth.users`) for all existing rows in `public.users`,
 * preserving every user's exact existing UUID (`id`) so zero payments/loans/sheet links break.
 *
 * USAGE (PowerShell):
 *   $env:SUPABASE_URL = "https://<project>.supabase.co"
 *   $env:SUPABASE_SERVICE_ROLE_KEY = "<your-service-role-key>"
 *   node scripts/migrate-users-to-supabase-auth.mjs
 *
 * SAFETY:
 *   - Strictly additive (creates missing auth.users accounts only).
 *   - Never deletes or modifies any payments, loans, donations, or user rows.
 */

import crypto from 'node:crypto';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const INTERNAL_DOMAIN = 'fort.local';

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables.');
  process.exit(1);
}

const headers = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json'
};

function usernameToEmail(username) {
  const clean = String(username || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  return `${clean}@${INTERNAL_DOMAIN}`;
}

function generateTempPassword() {
  // Readable 10-char password for initial member distribution
  return 'FORT-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

async function main() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/users?select=id,name,username,role,password,status`, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch public.users: HTTP ${res.status} ${await res.text()}`);
  }
  const users = await res.json();
  console.log(`Found ${users.length} users in public.users.\n`);

  const summary = [];

  for (const user of users) {
    const email = usernameToEmail(user.username);
    const hasExistingPassword = Boolean(user.password && String(user.password).trim().length >= 6);
    const password = hasExistingPassword ? String(user.password).trim() : generateTempPassword();

    const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: user.id, // Preserve exact UUID so all foreign keys & Google Sheet Member_IDs stay 100% valid!
        email,
        password,
        email_confirm: true,
        user_metadata: {
          name: user.name,
          username: user.username,
          role: user.role
        }
      })
    });

    if (createRes.ok) {
      summary.push({
        username: user.username,
        role: user.role,
        status: 'CREATED',
        initialPassword: hasExistingPassword ? '(kept existing admin password)' : password
      });
    } else {
      const errText = await createRes.text();
      if (errText.toLowerCase().includes('already') || createRes.status === 422) {
        summary.push({
          username: user.username,
          role: user.role,
          status: 'ALREADY_EXISTS',
          initialPassword: '(unchanged)'
        });
      } else {
        summary.push({
          username: user.username,
          role: user.role,
          status: `ERROR (${createRes.status})`,
          initialPassword: errText.slice(0, 80)
        });
      }
    }
  }

  console.table(summary);
  console.log('\nDone! Zero existing records were modified or deleted.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
