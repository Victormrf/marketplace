import type { Prisma } from "@prisma/client";
import prisma from "../config/db";
import { ConflictError } from "../utils/customErrors";
import { lockActiveReservations } from "./activeReservations";

/** Keyset position of the last order of a page. */
export type UnpaidOrderCandidate = { id: string; createdAt: Date };

// A remote database makes every query of the transaction slower; the default
// of 5 s would be short for an order with many items.
const TRANSACTION_TIMEOUT_MS = 20_000;

/**
 * Unpaid orders whose reservations have all expired. A reservation without a
 * deadline never expires, and an attempt that may still become a payment, or
 * already is one, keeps the order.
 */
function expiredUnpaidOrder(now: Date): Prisma.OrderWhereInput {
  const withReservation = (
    reservation: Prisma.InventoryReservationWhereInput,
  ): Prisma.SellerOrderListRelationFilter => ({
    some: {
      items: {
        some: {
          inventoryReservation: { is: { status: "ACTIVE", ...reservation } },
        },
      },
    },
  });

  return {
    status: "PENDING_PAYMENT",
    sellerOrders: withReservation({}),
    NOT: {
      sellerOrders: withReservation({
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      }),
    },
    paymentAttempts: {
      none: {
        status: { in: ["CREATED", "PROCESSING", "AUTHORIZED", "CAPTURED"] },
      },
    },
  };
}

/** Gives the reserved units back; the units on hand never left. */
async function releaseReservedStock(
  tx: Prisma.TransactionClient,
  orderId: string,
  releasedAt: Date,
): Promise<void> {
  for (const reservation of await lockActiveReservations(tx, orderId)) {
    const released = await tx.inventoryReservation.updateMany({
      where: { id: reservation.id, status: "ACTIVE" },
      data: { status: "EXPIRED", releasedAt },
    });
    if (released.count !== 1) {
      throw new ConflictError("Stock reservation changed concurrently");
    }
    const inventory = await tx.inventory.update({
      where: { id: reservation.inventoryId },
      data: { reservedQuantity: { decrement: reservation.quantity } },
      select: { onHandQuantity: true, reservedQuantity: true },
    });
    await tx.inventoryMovement.create({
      data: {
        inventoryId: reservation.inventoryId,
        orderItemId: reservation.orderItemId,
        movementType: "RELEASE",
        onHandDelta: 0,
        reservedDelta: -reservation.quantity,
        onHandAfter: inventory.onHandQuantity,
        reservedAfter: inventory.reservedQuantity,
        reason: "Unpaid order cancelled",
      },
    });
  }
}

async function cancelSellerOrders(
  tx: Prisma.TransactionClient,
  orderId: string,
  cancelledAt: Date,
): Promise<void> {
  const sellerOrders = await tx.sellerOrder.findMany({
    where: { orderId },
    select: { id: true },
  });
  const cancelled = await tx.sellerOrder.updateMany({
    where: { orderId, status: "PENDING" },
    data: { status: "CANCELLED", cancelledAt },
  });
  if (cancelled.count !== sellerOrders.length) {
    throw new ConflictError("An unpaid order has a seller order in progress");
  }
  await tx.sellerOrderStatusHistory.createMany({
    data: sellerOrders.map(({ id }) => ({
      sellerOrderId: id,
      fromStatus: "PENDING",
      toStatus: "CANCELLED",
      reason: "Payment deadline expired",
    })),
  });
}

export class UnpaidOrderRepository {
  constructor(
    private readonly testHooks: {
      beforeOrderHistory?: (orderId: string) => Promise<void> | void;
    } = {},
  ) {}

  /** One page of expired unpaid orders, oldest first. No row is locked. */
  async findExpired(
    now: Date,
    after: UnpaidOrderCandidate | null,
    take: number,
  ): Promise<UnpaidOrderCandidate[]> {
    return prisma.order.findMany({
      where: {
        ...expiredUnpaidOrder(now),
        ...(after
          ? {
              OR: [
                { createdAt: { gt: after.createdAt } },
                { createdAt: after.createdAt, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      select: { id: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take,
    });
  }

  /**
   * Cancels the order and releases its stock, or returns false when it no
   * longer qualifies. The order is locked before the check, the same lock the
   * creation of an attempt and the capture take: whichever comes first wins,
   * so a captured answer never finds an order cancelled here.
   */
  async cancelExpired(orderId: string, now: Date): Promise<boolean> {
    return prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
        const order = await tx.order.findFirst({
          where: { id: orderId, ...expiredUnpaidOrder(now) },
          select: { id: true },
        });
        if (!order) {
          return false;
        }
        const cancelledAt = new Date();
        await cancelSellerOrders(tx, orderId, cancelledAt);
        await releaseReservedStock(tx, orderId, cancelledAt);
        await tx.order.update({
          where: { id: orderId },
          data: { status: "CANCELLED", cancelledAt },
        });
        await this.testHooks.beforeOrderHistory?.(orderId);
        await tx.orderStatusHistory.create({
          data: {
            orderId,
            fromStatus: "PENDING_PAYMENT",
            toStatus: "CANCELLED",
            reason: "Payment deadline expired",
          },
        });
        return true;
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  }
}
