import type { Prisma } from "@prisma/client";
import prisma from "../config/db";
import type { DemoStore } from "../demo/demoCatalog";

// Enough to wait for another run that is inserting the same records.
const TRANSACTION_TIMEOUT_MS = 30_000;

export class DemoEmailConflictError extends Error {
  constructor() {
    super("A demonstration e-mail belongs to another user");
  }
}

/** How many records this run created; the others already existed. */
export type DemoCatalogResult = {
  users: number;
  sellers: number;
  products: number;
  inventories: number;
};

export class DemoCatalogRepository {
  /**
   * Inserts what is missing and never updates or deletes. A record whose id
   * already exists stays as it is, with every change made since. A second run
   * at the same time waits on the first insert and then finds all of them.
   */
  async createMissing(
    stores: readonly DemoStore[],
    passwordHash: string,
  ): Promise<DemoCatalogResult> {
    return prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const users = await tx.user.createMany({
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
        const owners = await tx.user.findMany({
          where: {
            normalizedEmail: { in: stores.map((store) => store.email) },
          },
          select: { id: true, normalizedEmail: true },
        });
        const conflict = owners.some(
          (owner) =>
            stores.find((store) => store.email === owner.normalizedEmail)
              ?.userId !== owner.id,
        );
        if (conflict) {
          throw new DemoEmailConflictError();
        }

        const sellers = await tx.seller.createMany({
          data: stores.map((store) => ({
            id: store.id,
            userId: store.userId,
            storeName: store.storeName,
            description: store.description,
          })),
          skipDuplicates: true,
        });
        const products = await tx.product.createMany({
          data: stores.flatMap((store) =>
            store.products.map((product) => ({
              id: product.id,
              sellerId: store.id,
              name: product.name,
              reference: product.reference,
              description: product.description,
              priceInCents: product.priceInCents,
              category: product.category,
            })),
          ),
          skipDuplicates: true,
        });
        const catalog = stores.flatMap((store) => store.products);
        const inventories = await tx.inventory.createManyAndReturn({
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
        await tx.inventoryMovement.createMany({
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
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  }
}
