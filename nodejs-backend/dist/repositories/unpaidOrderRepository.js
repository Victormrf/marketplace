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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.UnpaidOrderRepository = void 0;
const db_1 = __importDefault(require("../config/db"));
const customErrors_1 = require("../utils/customErrors");
const activeReservations_1 = require("./activeReservations");
// A remote database makes every query of the transaction slower; the default
// of 5 s would be short for an order with many items.
const TRANSACTION_TIMEOUT_MS = 20000;
/**
 * Unpaid orders whose reservations have all expired. A reservation without a
 * deadline never expires, and an attempt that may still become a payment, or
 * already is one, keeps the order.
 */
function expiredUnpaidOrder(now) {
    const withReservation = (reservation) => ({
        some: {
            items: {
                some: {
                    inventoryReservation: { is: Object.assign({ status: "ACTIVE" }, reservation) },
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
function releaseReservedStock(tx, orderId, releasedAt) {
    return __awaiter(this, void 0, void 0, function* () {
        for (const reservation of yield (0, activeReservations_1.lockActiveReservations)(tx, orderId)) {
            const released = yield tx.inventoryReservation.updateMany({
                where: { id: reservation.id, status: "ACTIVE" },
                data: { status: "EXPIRED", releasedAt },
            });
            if (released.count !== 1) {
                throw new customErrors_1.ConflictError("Stock reservation changed concurrently");
            }
            const inventory = yield tx.inventory.update({
                where: { id: reservation.inventoryId },
                data: { reservedQuantity: { decrement: reservation.quantity } },
                select: { onHandQuantity: true, reservedQuantity: true },
            });
            yield tx.inventoryMovement.create({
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
    });
}
function cancelSellerOrders(tx, orderId, cancelledAt) {
    return __awaiter(this, void 0, void 0, function* () {
        const sellerOrders = yield tx.sellerOrder.findMany({
            where: { orderId },
            select: { id: true },
        });
        const cancelled = yield tx.sellerOrder.updateMany({
            where: { orderId, status: "PENDING" },
            data: { status: "CANCELLED", cancelledAt },
        });
        if (cancelled.count !== sellerOrders.length) {
            throw new customErrors_1.ConflictError("An unpaid order has a seller order in progress");
        }
        yield tx.sellerOrderStatusHistory.createMany({
            data: sellerOrders.map(({ id }) => ({
                sellerOrderId: id,
                fromStatus: "PENDING",
                toStatus: "CANCELLED",
                reason: "Payment deadline expired",
            })),
        });
    });
}
class UnpaidOrderRepository {
    constructor(testHooks = {}) {
        this.testHooks = testHooks;
    }
    /** One page of expired unpaid orders, oldest first. No row is locked. */
    findExpired(now, after, take) {
        return __awaiter(this, void 0, void 0, function* () {
            return db_1.default.order.findMany({
                where: Object.assign(Object.assign({}, expiredUnpaidOrder(now)), (after
                    ? {
                        OR: [
                            { createdAt: { gt: after.createdAt } },
                            { createdAt: after.createdAt, id: { gt: after.id } },
                        ],
                    }
                    : {})),
                select: { id: true, createdAt: true },
                orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                take,
            });
        });
    }
    /**
     * Cancels the order and releases its stock, or returns false when it no
     * longer qualifies. The order is locked before the check, the same lock the
     * creation of an attempt and the capture take: whichever comes first wins,
     * so a captured answer never finds an order cancelled here.
     */
    cancelExpired(orderId, now) {
        return __awaiter(this, void 0, void 0, function* () {
            return db_1.default.$transaction((tx) => __awaiter(this, void 0, void 0, function* () {
                var _a, _b;
                yield tx.$queryRaw `SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
                const order = yield tx.order.findFirst({
                    where: Object.assign({ id: orderId }, expiredUnpaidOrder(now)),
                    select: { id: true },
                });
                if (!order) {
                    return false;
                }
                const cancelledAt = new Date();
                yield cancelSellerOrders(tx, orderId, cancelledAt);
                yield releaseReservedStock(tx, orderId, cancelledAt);
                yield tx.order.update({
                    where: { id: orderId },
                    data: { status: "CANCELLED", cancelledAt },
                });
                yield ((_b = (_a = this.testHooks).beforeOrderHistory) === null || _b === void 0 ? void 0 : _b.call(_a, orderId));
                yield tx.orderStatusHistory.create({
                    data: {
                        orderId,
                        fromStatus: "PENDING_PAYMENT",
                        toStatus: "CANCELLED",
                        reason: "Payment deadline expired",
                    },
                });
                return true;
            }), { timeout: TRANSACTION_TIMEOUT_MS });
        });
    }
}
exports.UnpaidOrderRepository = UnpaidOrderRepository;
