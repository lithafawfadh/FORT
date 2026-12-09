import { describe, expect, it } from 'vitest';
import {
  INTERNAL_AUTH_DOMAIN,
  SAFE_USER_COLUMNS,
  sanitizeUserForClient,
  usernameToAuthEmail
} from '../authHelpers';
import { calculateGroupFinancials } from '../financialCalculations';
import { Donation, Loan, MemberExit, Payment, User } from '../../types';

describe('Security Helpers (Auth & Sanitization)', () => {
  it('maps usernames to deterministic internal auth emails', () => {
    expect(usernameToAuthEmail('Lithaf')).toBe(`lithaf@${INTERNAL_AUTH_DOMAIN}`);
    expect(usernameToAuthEmail('  Rakisthu  ')).toBe(`rakisthu@${INTERNAL_AUTH_DOMAIN}`);
    expect(usernameToAuthEmail('Admin_01')).toBe(`admin_01@${INTERNAL_AUTH_DOMAIN}`);
  });

  it('strips unexpected special characters from usernames safely', () => {
    expect(usernameToAuthEmail("lithaf' OR 1=1--")).toBe(`lithafor11--@${INTERNAL_AUTH_DOMAIN}`);
  });

  it('throws on empty usernames', () => {
    expect(() => usernameToAuthEmail('')).toThrow();
    expect(() => usernameToAuthEmail('   ')).toThrow();
  });

  it('strips password from user objects before client storage', () => {
    const rawUser: User = {
      id: '02a39141-b47f-4a40-936d-34f9bb62b17b',
      name: 'Lithaf',
      username: 'lithaf',
      role: 'admin',
      password: 'super-secret-plaintext',
      joinDate: '2024-01-01',
      status: 'active'
    };

    const sanitized = sanitizeUserForClient(rawUser);
    expect('password' in sanitized).toBe(false);
    expect(sanitized.id).toBe(rawUser.id);
    expect(sanitized.role).toBe('admin');
  });

  it('never includes password in SAFE_USER_COLUMNS', () => {
    const cols = SAFE_USER_COLUMNS.split(',').map((c) => c.trim().toLowerCase());
    expect(cols).not.toContain('password');
    expect(cols).toContain('id');
    expect(cols).toContain('role');
  });
});

describe('Financial Calculations (F.O.R.T Ledger Integrity)', () => {
  const activeMembers: User[] = [
    { id: 'u1', name: 'Lithaf', username: 'lithaf', role: 'member', joinDate: '2024-01-01', status: 'active' },
    { id: 'u2', name: 'Rakisthu', username: 'rakisthu', role: 'member', joinDate: '2024-01-01', status: 'active' }
  ];

  const payments: Payment[] = [
    { id: 'u1_May_2026', memberId: 'u1', month: 'May', year: 2026, amount: 300, paid: true, paidDate: '2026-05-02' },
    { id: 'u2_May_2026', memberId: 'u2', month: 'May', year: 2026, amount: 300, paid: true, paidDate: '2026-05-05' },
    { id: 'u1_June_2026', memberId: 'u1', month: 'June', year: 2026, amount: 300, paid: false }
  ];

  const donations: Donation[] = [
    { id: 'd1', amount: 10000, date: '2026-01-10', description: 'Opening reserve', addedBy: 'admin1' }
  ];

  const loans: Loan[] = [
    {
      id: 'l1',
      memberId: 'u1',
      amount: 5000,
      repaidAmount: 2000,
      issueDate: '2026-04-01',
      dueDate: '2026-06-01',
      status: 'active',
      issuedBy: 'admin1'
    },
    {
      id: 'l2',
      memberId: 'u2',
      amount: 4000,
      repaidAmount: 4000,
      issueDate: '2026-02-01',
      dueDate: '2026-03-01',
      status: 'repaid',
      issuedBy: 'admin1'
    }
  ];

  const memberExits: MemberExit[] = [
    {
      id: 'e1',
      memberId: 'u3',
      memberName: 'Exited Member',
      exitDate: '2026-03-01',
      totalPaidMonths: 2,
      refundAmount: 600,
      processedBy: 'admin1'
    }
  ];

  it('computes totalFunds, activeLoans, totalLoanAmount, and monthlyCollection accurately', () => {
    const result = calculateGroupFinancials({
      activeMembers,
      payments,
      loans,
      donations,
      memberExits,
      referenceDate: new Date('2026-05-15T00:00:00Z')
    });

    // Paid contributions: 600 + Donations: 10000 - Active loan outstanding (5000 - 2000 = 3000) - Refunds: 600 = 7000
    expect(result.totalMembers).toBe(2);
    expect(result.activeLoans).toBe(1);
    expect(result.totalLoanAmount).toBe(3000);
    expect(result.totalFunds).toBe(7000);
    expect(result.monthlyCollection).toBe(600);
  });

  it('never produces negative outstanding balance if repaidAmount exceeds principal', () => {
    const overpaidLoans: Loan[] = [
      { ...loans[0], amount: 5000, repaidAmount: 6000, status: 'active' }
    ];
    const result = calculateGroupFinancials({
      activeMembers,
      payments,
      loans: overpaidLoans,
      donations: [],
      memberExits: [],
      referenceDate: new Date('2026-05-15T00:00:00Z')
    });

    expect(result.totalLoanAmount).toBe(0);
    expect(result.totalFunds).toBe(600);
  });
});
