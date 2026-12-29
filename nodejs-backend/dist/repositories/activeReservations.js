"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.lockActiveReservations = lockActiveReservations;
const reservationSelect = {
    id: true,
    inventoryId: true,
    orderItemId: true,
    quantity: true,
};
/**
 * Locks the inventories the order still reserves and returns its ACTIVE
 * reservations. The locks follow ascending id, the checkout order, so sales,
 * releases and checkouts can run together without deadlock. The caller must
 * already hold the order lock.
 */
function lockActiveReservations(tx, orderId) {
    return __awaiter(this, void 0, void 0, function* () {
        yield tx.$queryRaw `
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
    });
}
