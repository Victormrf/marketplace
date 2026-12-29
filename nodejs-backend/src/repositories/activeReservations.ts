import type { Prisma } from "@prisma/client";

const reservationSelect = {
  id: true,
  inventoryId: true,
  orderItemId: true,
  quantity: true,
} satisfies Prisma.InventoryReservationSelect;

export type ActiveReservation = Prisma.InventoryReservationGetPayload<{
  select: typeof reservationSelect;
}>;

/**
 * Locks the inventories the order still reserves and returns its ACTIVE
 * reservations. The locks follow ascending id, the checkout order, so sales,
 * releases and checkouts can run together without deadlock. The caller must
 * already hold the order lock.
 */
export async function lockActiveReservations(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<ActiveReservation[]> {
  await tx.$queryRaw`
    SELECT "id" FROM "inventory"
    WHERE "id" IN (
      SELECT r."inventoryId"
      FROM "inventory_reservation" r
      JOIN "order_item" oi ON oi."id" = r."orderItemId"
      JOIN "seller_order" so ON so."id" = oi."sellerOrderId"
      WHERE so."orderId" = ${orderId} AND r."status" = 'ACTIVE'
    )
    ORDER BY "id" ASC
    FOR UPDATE
  `;
  return tx.inventoryReservation.findMany({
    where: { status: "ACTIVE", orderItem: { sellerOrder: { orderId } } },
    select: reservationSelect,
    orderBy: [{ inventoryId: "asc" }, { id: "asc" }],
  });
}
