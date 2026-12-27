import { prisma } from '../../database/prisma';

export class CustomersRepository {
  async findById(customerId: string) {
    return prisma.customer.findUnique({ where: { id: customerId } });
  }

  async listOrders(customerId: string, skip: number, take: number) {
    return prisma.order.findMany({
      where: { customerId },
      include: { items: true },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    });
  }
}

export const customersRepository = new CustomersRepository();
