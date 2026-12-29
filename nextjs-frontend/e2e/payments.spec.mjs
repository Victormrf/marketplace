import { test, expect, login, checkout, pay } from "./fixtures.mjs";

test("payment: integral UI creation is captured, confirms the order and persists", async ({
  page,
  database,
}) => {
  await login(page);
  const orderId = await checkout(page);
  await expect(page.getByText(/^PENDING_PAYMENT · /)).toBeVisible();
  const attempt = await pay(page, orderId);
  expect(attempt.amountInCents).toBe(2500);
  expect(attempt.provider).toBe("DEV_SIMULATOR");
  expect(attempt.status).toBe("CAPTURED");
  await expect(
    page.getByRole("heading", { name: "PIX · CAPTURED", exact: true }),
  ).toBeVisible();
  // The order status changes on the same page, without a reload.
  await expect(page.getByText(/^CONFIRMED · /)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Iniciar tentativa", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Consultar status", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "PIX · CAPTURED", exact: true }),
  ).toBeVisible();
  expect(await database.paymentAttempt.count()).toBe(1);
  const reloadResponses = [];
  const onReloadResponse = (response) => {
    const path = new URL(response.url()).pathname;
    const url = new URL(response.url());
    if (
      path === `/api/orders/${orderId}` ||
      (path === `/api/orders/${orderId}/payment-attempts` &&
        !url.searchParams.has("status"))
    ) {
      reloadResponses.push(response);
    }
  };
  page.on("response", onReloadResponse);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "PIX · CAPTURED", exact: true }),
  ).toBeVisible();
  page.off("response", onReloadResponse);
  const orderResponse = reloadResponses.find(
    (response) => new URL(response.url()).pathname === `/api/orders/${orderId}`,
  );
  const attemptsResponse = reloadResponses.find((response) =>
    new URL(response.url()).pathname.endsWith("/payment-attempts"),
  );
  expect(orderResponse?.status()).toBe(200);
  expect(attemptsResponse?.status()).toBe(200);
  const persistedAttempts = await attemptsResponse.json();
  expect(persistedAttempts.data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: attempt.id, status: "CAPTURED" }),
    ]),
  );
  await expect(
    page.getByRole("button", { name: "Iniciar tentativa", exact: true }),
  ).toHaveCount(0);
  expect(
    (await database.order.findUniqueOrThrow({ where: { id: orderId } })).status,
  ).toBe("CONFIRMED");
  expect(await database.paymentAttempt.count()).toBe(1);
  expect(
    await database.orderStatusHistory.count({
      where: { orderId, toStatus: "CONFIRMED" },
    }),
  ).toBe(1);
});
