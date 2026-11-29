import type { Prisma } from '@prisma/client';

export function personDisplayName(person: { firstName: string; lastName: string }): string {
  return `${person.firstName} ${person.lastName}`.trim();
}

export async function readPersonDisplay(client: Prisma.TransactionClient, id: string | undefined) {
  if (!id) return null;
  const person = await client.person.findUnique({ where: { id }, select: { firstName: true, lastName: true, role: true } });
  return person ? { name: personDisplayName(person), role: person.role } : null;
}
