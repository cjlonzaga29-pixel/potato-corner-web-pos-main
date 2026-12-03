import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { JwtPayload } from '@potato-corner/shared';
import { getAccessibleBranchIds } from '../../lib/branch-access.js';
import { prisma } from '../../lib/prisma.js';
import { CashError } from './cash.types.js';

export const drawerEventSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid(),
  direction: z.enum(['cash_in', 'cash_out']),
  amount: z.number().positive().max(9999999999.99).refine((amount) => new Prisma.Decimal(amount).decimalPlaces() <= 2),
  expense_id: z.uuid().optional(),
  occurred_at: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(1).max(500),
}).refine((event) => !event.expense_id || event.direction === 'cash_out', { message: 'Only cash out can be linked to an expense.', path: ['expense_id'] });

export async function recordDrawerEvent(input: z.infer<typeof drawerEventSchema>, actor: JwtPayload) {
  const occurredAt = new Date(input.occurred_at);
  if (occurredAt > new Date()) throw new CashError('DRAWER_EVENT_IN_FUTURE', 'Record a cash movement that has already occurred.', 422);
  const data = { id: input.id, branchId: input.branch_id, actorId: actor.user_id, direction: input.direction,
    amount: new Prisma.Decimal(input.amount), expenseId: input.expense_id ?? null, occurredAt, reason: input.reason };
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const branches = await getAccessibleBranchIds(actor, tx);
        if (branches !== 'all' && !branches.includes(data.branchId)) throw new CashError('BRANCH_ACCESS_DENIED', 'You do not have access to this branch.', 403);
        const existing = await tx.drawerCashEvent.findUnique({ where: { id: data.id } });
        if (existing) {
          if (existing.branchId === data.branchId && existing.actorId === data.actorId && existing.direction === data.direction && existing.expenseId === data.expenseId &&
            existing.amount.eq(data.amount) && existing.occurredAt.getTime() === data.occurredAt.getTime() && existing.reason === data.reason) return existing;
          throw new CashError('DRAWER_EVENT_CONFLICT', 'An event with this ID is already recorded with different details.', 409);
        }
        const branch = await tx.branch.findUnique({ where: { id: data.branchId }, select: { id: true } });
        if (!branch) throw new CashError('BRANCH_NOT_FOUND', 'Branch not found.', 404);
        if (data.expenseId) {
          const expense = await tx.expense.findFirst({ where: { id: data.expenseId, branchId: data.branchId, deletedAt: null }, include: { drawerCashEvent: true } });
          if (!expense || (expense.funding != null && expense.funding !== 'drawer') || !expense.amount.eq(data.amount)) {
            throw new CashError('DRAWER_EXPENSE_MISMATCH', 'The amount and drawer funding must match an existing expense at this branch.', 422);
          }
          if (expense.drawerCashEvent) throw new CashError('DRAWER_EXPENSE_LINKED', 'This expense already has a recorded cash-out.', 409);
        }
        return tx.drawerCashEvent.create({ data });
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || !['P2002', 'P2034'].includes(error.code)) throw error;
      if (attempt >= 2) throw new CashError('DRAWER_EVENT_CONFLICT', 'Cash evidence changed while recording this event. Reload and retry.', 409);
    }
  }
}
