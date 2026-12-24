import assert from "node:assert/strict";
import type { Page } from "playwright-core";

export async function checkAccess(page: Page, base: string) {
  page.setDefaultTimeout(5000);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let fail = true;
  await page.route("**/auth/session", async (route) => {
    await gate;
    if (fail) return route.abort();
    await route.fulfill({
      json: {
        user: null,
        providers: ["google", "github", "apple"],
        resetEnabled: true,
      },
    });
  });
  await page.goto(base);
  await page.getByText("Проверяем сеанс…").waitFor();
  assert.equal(await page.locator("form").count(), 0);
  resume();
  await page.getByRole("alert").waitFor();
  fail = false;
  await button("Повторить").click();
  await button("Войти").waitFor();
  assert.equal(await page.locator("button:not([type])").count(), 0);
  let loginSent = false;
  await page.route("**/login", (route) => {
    loginSent = true;
    return route.fulfill({ status: 401, json: { error: "INVALID_LOGIN" } });
  });
  await page.locator("input[type=email]").fill("test@example.com");
  await page.locator("input[type=password]").fill("old");
  await button("Войти").click();
  await page.getByText("Неверный email или пароль").waitFor();
  assert.ok(loginSent);
  await button("Создать аккаунт").click();
  await page.locator("input[type=password]").fill(" ".repeat(12));
  await button("Зарегистрироваться").click();
  await page.getByText(/только из пробелов/).waitFor();
  await button("Войти").click();
  let payload: object = {};
  await page.route("**/auth/social", (route) =>
    route.fulfill({ json: payload }),
  );
  for (const [provider, value] of [
    ["Google", {}],
    ["GitHub", { url: "" }],
    ["Apple", { url: "https://example.invalid/" }],
  ] as const) {
    payload = value;
    const completed = page.waitForResponse((r) =>
      r.url().endsWith("/auth/social"),
    );
    await button("Продолжить через " + provider).click();
    await completed;
    await page.getByText(/Не удалось открыть страницу входа/).waitFor();
    assert.equal(page.url(), base + "/");
  }
  const resetURL = base + "/#reset=synthetic-test";
  await page.goto("about:blank");
  await page.goto(resetURL);
  await button("Сохранить пароль").waitFor();
  await page.reload();
  await button("Сохранить пароль").waitFor();
  assert.equal(page.url(), resetURL);
  let accepted = false;
  await page.route("**/reset-password/confirm", (route) => {
    assert.equal(route.request().postDataJSON().token, "synthetic-test");
    return route.fulfill(
      accepted
        ? { json: { ok: true } }
        : { status: 400, json: { error: "RESET_FAILED" } },
    );
  });
  await page.locator("input[type=password]").fill(" ".repeat(12));
  await button("Сохранить пароль").click();
  await page.getByText(/только из пробелов/).waitFor();
  await page.locator("input[type=password]").fill(crypto.randomUUID());
  await button("Сохранить пароль").click();
  await page.getByText(/Ссылка недействительна/).waitFor();
  assert.equal(page.url(), resetURL);
  accepted = true;
  await button("Сохранить пароль").click();
  await page.getByText(/Пароль изменён/).waitFor();
  assert.equal(page.url(), base + "/");
  await page.close();
}
