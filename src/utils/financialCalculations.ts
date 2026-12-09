import { Donation, Loan, MemberExit, Payment, User } from '../types';
import { MONTHLY_CONTRIBUTION } from '../data/mockData';

export interface FinancialSummary {
  totalMembers: number;
  totalFunds: number;
  monthlyCollection: number;
  activeLoans: number;
  totalLoanAmount: number;
}

/**
 * Pure, deterministic calculation of F.O.R.T group financial totals.
 * Extracted so financial math is 100% unit-tested with zero runtime overhead.
 */
export function calculateGroupFinancials(params: {
  activeMembers: User[];
  payments: Payment[];
  loans: Loan[];
  donations: Donation[];
  memberExits: MemberExit[];
  referenceDate?: Date;
}): FinancialSummary {
  const { activeMembers, payments, loans, donations, memberExits } = params;
  const now = params.referenceDate ?? new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.toLocaleString('default', { month: 'long' });

  const paidPayments = payments.filter((p) => p.paid);
  const totalPaidContributions = paidPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const totalDonations = donations.reduce((sum, d) => sum + Number(d.amount || 0), 0);

  const activeLoansData = loans.filter((l) => l.status === 'active');
  const totalLoanAmount = activeLoansData.reduce(
    (sum, l) => sum + Math.max(0, Number(l.amount || 0) - Number(l.repaidAmount || 0)),
    0
  );

  const totalRefunds = memberExits.reduce((sum, exit) => sum + Number(exit.refundAmount || 0), 0);

  const monthlyPayments = payments.filter(
    (p) => p.year === currentYear && p.month === currentMonth && p.paid
  );

  return {
    totalMembers: activeMembers.length,
    totalFunds: totalPaidContributions + totalDonations - totalLoanAmount - totalRefunds,
    monthlyCollection: monthlyPayments.length * MONTHLY_CONTRIBUTION,
    activeLoans: activeLoansData.length,
    totalLoanAmount
  };
}
