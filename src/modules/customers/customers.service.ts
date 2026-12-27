import { NotFoundError } from '../../utils/errors';
import { customersRepository } from './customers.repository';

export class CustomersService {
  async getCustomerOrders(customerId: string, page = 1, limit = 20) {
    const customer = await customersRepository.findById(customerId);
    if (!customer) {
      throw new NotFoundError('Customer not found', 'CUSTOMER_NOT_FOUND');
    }
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safePage = Math.max(page, 1);
    const skip = (safePage - 1) * safeLimit;
    const orders = await customersRepository.listOrders(customerId, skip, safeLimit);
    return { orders, page: safePage, limit: safeLimit };
  }
}

export const customersService = new CustomersService();
