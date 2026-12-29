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
exports.DemoCatalogRepository = exports.DemoEmailConflictError = void 0;
const db_1 = __importDefault(require("../config/db"));
// Enough to wait for another run that is inserting the same records.
const TRANSACTION_TIMEOUT_MS = 30000;
class DemoEmailConflictError extends Error {
    constructor() {
        super("A demonstration e-mail belongs to another user");
    }
}
exports.DemoEmailConflictError = DemoEmailConflictError;
class DemoCatalogRepository {
    /**
     * Inserts what is missing and never updates or deletes. A record whose id
     * already exists stays as it is, with every change made since. A second run
     * at the same time waits on the first insert and then finds all of them.
     */
    createMissing(stores, passwordHash) {
        return __awaiter(this, void 0, void 0, function* () {
            return db_1.default.$transaction((tx) => __awaiter(this, void 0, void 0, function* () {
                const users = yield tx.user.createMany({
                    data: stores.map((store) => ({
                        id: store.userId,
                        name: store.userName,
                        email: store.email,
                        normalizedEmail: store.email,
                        password: passwordHash,
                        role: "SELLER",
                    })),
                    skipDuplicates: true,
                });
                // The insert also skips an e-mail in use, so check who owns each one.
                const owners = yield tx.user.findMany({
                    where: {
                        normalizedEmail: { in: stores.map((store) => store.email) },
                    },
                    select: { id: true, normalizedEmail: true },
                });
                const conflict = owners.some((owner) => {
                    var _a;
                    return ((_a = stores.find((store) => store.email === owner.normalizedEmail)) === null || _a === void 0 ? void 0 : _a.userId) !== owner.id;
                });
                if (conflict) {
                    throw new DemoEmailConflictError();
                }
                const sellers = yield tx.seller.createMany({
                    data: stores.map((store) => ({
                        id: store.id,
                        userId: store.userId,
                        storeName: store.storeName,
                        description: store.description,
                    })),
                    skipDuplicates: true,
                });
                const products = yield tx.product.createMany({
                    data: stores.flatMap((store) => store.products.map((product) => ({
                        id: product.id,
                        sellerId: store.id,
                        name: product.name,
                        reference: product.reference,
                        description: product.description,
                        priceInCents: product.priceInCents,
                        category: product.category,
                    }))),
                    skipDuplicates: true,
                });
                const catalog = stores.flatMap((store) => store.products);
                const inventories = yield tx.inventory.createManyAndReturn({
                    data: catalog.map((product) => ({
                        id: product.inventoryId,
                        productId: product.id,
                        onHandQuantity: product.stock,
                    })),
                    skipDuplicates: true,
                    select: { id: true },
                });
                const created = new Set(inventories.map((inventory) => inventory.id));
                // Only the stock that entered now has a movement to record.
                yield tx.inventoryMovement.createMany({
                    data: catalog
                        .filter((product) => created.has(product.inventoryId))
                        .map((product) => ({
                        id: product.movementId,
                        inventoryId: product.inventoryId,
                        movementType: "RESTOCK",
                        onHandDelta: product.stock,
                        reservedDelta: 0,
                        onHandAfter: product.stock,
                        reservedAfter: 0,
                        reason: "Initial demonstration stock",
                    })),
                });
                return {
                    users: users.count,
                    sellers: sellers.count,
                    products: products.count,
                    inventories: created.size,
                };
            }), { timeout: TRANSACTION_TIMEOUT_MS });
        });
    }
}
exports.DemoCatalogRepository = DemoCatalogRepository;
