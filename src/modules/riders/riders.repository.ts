import { prisma } from '../../database/prisma';

export class RidersRepository {
  async findById(riderId: string) {
    return prisma.rider.findUnique({ where: { id: riderId } });
  }

  async markRiderOnline(riderId: string, seenAt: Date): Promise<void> {
    await prisma.rider.updateMany({
      where: { id: riderId },
      data: {
        isOnline: true,
        lastSeenAt: seenAt,
      },
    });
  }

  async markRidersOffline(riderIds: string[]): Promise<number> {
    if (riderIds.length === 0) return 0;
    const res = await prisma.rider.updateMany({
      where: {
        id: { in: riderIds },
        isOnline: true,
      },
      data: {
        isOnline: false,
      },
    });
    return res.count;
  }
}

export const ridersRepository = new RidersRepository();
