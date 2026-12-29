import { test, expect, login, checkout, pay, ids } from "./fixtures.mjs";

const deliverySteps = [
  // Delivery status and the SellerOrder status it leads to.
  ["PROCESSING", "PROCESSING"],
  ["SHIPPED", "SHIPPED"],
  ["COLLECTED", "SHIPPED"],
  ["ARRIVED_AT_CENTER", "SHIPPED"],
  ["DELIVERED", "DELIVERED"],
];

// Every step is a click in the interface; the database is only read.
test("purchase: from checkout to the review, through payment and delivery", async ({
  page,
  browser,
  database,
}) => {
  await login(page);
  const orderId = await checkout(page);
  await pay(page, orderId);
  await expect(page.getByText(/^CONFIRMED · /)).toBeVisible();

  const stock = await database.inventory.findUniqueOrThrow({
    where: { productId: ids.product },
  });
  expect(stock.onHandQuantity).toBe(4);
  expect(stock.reservedQuantity).toBe(0);

  const { id: sellerOrderId } = await database.sellerOrder.findFirstOrThrow({
    where: { orderId },
  });
  const sellerContext = await browser.newContext();

  try {
    const store = await sellerContext.newPage();
    await login(store, "seller");
    await store.goto(`/store/${ids.seller}/orders`);
    await store.locator(`a[href$="/orders/${sellerOrderId}"]`).first().click();
    for (const status of ["CONFIRMED", "PROCESSING"]) {
      await store
        .getByRole("button", { name: `Avançar para ${status}`, exact: true })
        .click();
      await expect(store.getByText(new RegExp(`^${status} · `))).toBeVisible();
    }

    const delivery = store.getByRole("region", { name: "Gestão da entrega" });
    await delivery
      .getByRole("button", { name: "Criar entrega", exact: true })
      .click();
    for (const [status, sellerOrderStatus] of deliverySteps) {
      await delivery
        .getByRole("button", { name: `Alterar para ${status}`, exact: true })
        .click();
      await expect(
        delivery.locator("dd").getByText(status, { exact: true }),
      ).toBeVisible();
      await expect(
        store.getByText(new RegExp(`^${sellerOrderStatus} · `)),
      ).toBeVisible();
    }

    await store.goto(`/store/${ids.seller}`);
    await expect(
      store
        .getByText("Receita bruta reconhecida", { exact: true })
        .locator(".."),
    ).toContainText("25,00");
    await expect(
      store.getByText("SellerOrders entregues", { exact: true }).locator(".."),
    ).toContainText("1");
  } finally {
    await sellerContext.close();
  }

  await page.goto(`/orders/${orderId}`);
  await expect(page.getByText(/^COMPLETED · /)).toBeVisible();
  const review = page.locator("form").filter({ hasText: "Avaliar E2E Book 1" });
  await review
    .getByRole("combobox", { name: "Nota para E2E Book 1", exact: true })
    .selectOption("4");
  await review
    .getByLabel("Comentário (opcional)", { exact: false })
    .fill("E2E review");
  await review
    .getByRole("button", { name: "Enviar avaliação", exact: true })
    .click();
  await expect(
    page.getByText("Avaliação enviada.", { exact: true }),
  ).toBeVisible();

  const saved = await database.review.findFirstOrThrow({
    where: { productId: ids.product },
  });
  expect(saved.rating).toBe(4);
  expect(
    (await database.order.findUniqueOrThrow({ where: { id: orderId } })).status,
  ).toBe("COMPLETED");
});
