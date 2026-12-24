import { addProject } from "./owner.ts";
import { checkAccess } from "./access.ts";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { resolve } from "node:path";
const db = new Pool({ host: resolve(".preview"), database: "postgres" });
const email = crypto.randomUUID() + "@example.com";
const password = crypto.randomUUID();
let foreignOwner: string | undefined;
const foreign = crypto.randomUUID();
const title = "Тест " + Date.now();
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  args: ["--no-sandbox"],
});
try {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1360, height: 930 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const base = process.env.PREVIEW_URL ?? "https://localhost:4173";
  await checkAccess(await context.newPage(), base);
  page.on("pageerror", (err) => console.error(err.message));
  assert.equal(
    (await (await page.request.get(base + "/mode")).json()).live,
    false,
  );
  assert.equal((await page.request.get(base + "/projects")).status(), 401);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto(base);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("Создать аккаунт").click();
  assert.equal(await page.locator("input[type=checkbox]").isChecked(), false);
  await page.locator("input[type=email]").fill(email);
  await page.locator("input[type=password]").fill(password);
  await button("Зарегистрироваться").click();
  await page.getByText(/Войдите с email/).waitFor();
  await page.locator("input[type=password]").fill(password);
  await button("Войти").click();
  await button("Профиль").click();
  await button("Добавить ключ доступа").click();
  await page.getByText("Ключ доступа добавлен").waitFor();
  await button("Выйти").click();
  await button("Войти с ключом доступа").click();
  await page.locator("article").nth(2).waitFor();
  const sample = await page.locator("select").inputValue();
  await page.locator("article").nth(2).waitFor();
  await page.screenshot({ path: "/tmp/storyboard-screen.png" });
  await page.getByText("Новый проект").first().click();
  await page.getByPlaceholder("Название проекта").fill(title);
  await page.getByText("Создать проект").click();
  await page.getByText("Вставить пример").click();
  await page.getByText("Создать раскадровку").click();
  const cards = page.locator("article");
  await cards.nth(2).waitFor();
  await cards.nth(0).locator("textarea").first().fill("Лена у подъезда");
  await cards.nth(0).locator("input").fill("5");
  assert.equal(
    await cards.first().locator("textarea").first().getAttribute("rows"),
    "2",
  );
  const current = await page.locator("select").inputValue();
  await page.locator("select").selectOption(sample);
  await page.getByRole("button", { name: "Отмена" }).click();
  assert.equal(await page.locator("select").inputValue(), current);
  assert.equal(
    await cards.first().locator("textarea").first().inputValue(),
    "Лена у подъезда",
  );
  await page.getByText("Новый проект").first().click();
  await page.getByRole("dialog", { name: "Отбросить изменения?" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await cards.nth(1).locator("button").click();
  await page.getByRole("button", { name: "Заменить", exact: true }).click();
  await cards.nth(2).locator("textarea").last().fill("зелёный фон");
  await page.getByText("Замена…").waitFor({ state: "hidden" });
  assert.match(
    await cards.nth(1).locator("textarea").last().inputValue(),
    /^Крупный план/,
  );
  await page.getByText("Сохранить", { exact: true }).click();
  await page.getByText("Сохранено", { exact: true }).waitFor();
  await page.reload();
  assert.equal(
    await cards.first().locator("textarea").first().inputValue(),
    "Лена у подъезда",
  );
  assert.equal(
    await cards.last().locator("textarea").last().inputValue(),
    "зелёный фон",
  );
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width: 390, height: 844 });
  await tab.goto(page.url());
  await tab.locator("article").first().waitFor();
  assert.equal(
    await tab.evaluate(() => document.documentElement.scrollWidth),
    390,
  );
  await cards.first().locator("input").fill("7");
  await page.getByText("Сохранить", { exact: true }).click();
  await page.getByText("Сохранено", { exact: true }).waitFor();
  await tab.locator("article input").first().fill("9");
  await tab.getByText("Сохранить", { exact: true }).click();
  await tab.getByRole("alert").waitFor({ timeout: 3000 });
  assert.equal(await tab.locator("article input").first().inputValue(), "9");
  await tab.getByText("Обновить").click();
  await tab.getByRole("button", { name: "Продолжить" }).click();
  await tab.locator("article").first().waitFor();
  assert.equal(await tab.locator("article input").first().inputValue(), "7");
  await cards.nth(1).locator("button").click();
  const outgoing = page.waitForRequest((req) =>
    req.url().endsWith("/regenerate"),
  );
  await page.getByRole("button", { name: "Заменить", exact: true }).click();
  const key = (await outgoing).headers()["idempotency-key"];
  for (let i = 0; i < 25; i++) {
    const claim = await db.query(
      "SELECT 1 FROM storyboard_requests WHERE request_key=$1 AND result IS NULL",
      [key],
    );
    if (claim.rowCount) break;
    await page.waitForTimeout(10);
  }
  await page.locator("select").selectOption(sample);
  await page.waitForTimeout(700);
  const cancelled = await db.query(
    "SELECT result FROM storyboard_requests WHERE request_key=$1",
    [key],
  );
  assert.equal(cancelled.rows[0]?.result?.error, "OUTCOME_UNKNOWN");
  assert.equal(await page.locator("select").inputValue(), sample);
  assert.equal(await page.getByText("Сохранено", { exact: true }).count(), 1);
  foreignOwner = await addProject(db, foreign);
  const denied = await page.request.get(
    base + "/projects/" + foreign + "/storyboard",
  );
  const forbidden = await page.request.post(
    base + "/projects/" + foreign + "/storyboard/generate",
    { headers: { origin: base }, data: { script: "blocked" } },
  );
  assert.equal(forbidden.status(), 404);
  assert.equal(
    (
      await page.request.post(base + "/auth/logout", {
        headers: { origin: "https://elsewhere.invalid" },
        data: {},
      })
    ).status(),
    403,
  );
  assert.equal(denied.status(), 404);
  await button("Профиль").click();
  await button("Удалить аккаунт").click();
  await page.getByPlaceholder("Текущий пароль").fill(password);
  await button("Удалить навсегда").click();
  await button("Войти").waitFor();
  assert.equal((await page.request.get(base + "/projects")).status(), 401);
  assert.equal(
    (await db.query('SELECT id FROM "user" WHERE email=$1', [email])).rowCount,
    0,
  );
  assert.equal(
    (await db.query("SELECT id FROM projects WHERE id=$1", [sample])).rowCount,
    0,
  );
  assert.equal(
    (
      await db.query(
        'SELECT p.id FROM passkey p LEFT JOIN "user" u ON p."userId"=u.id WHERE u.id IS NULL',
      )
    ).rowCount,
    0,
  );
  console.log("Browser flow OK");
} finally {
  await browser.close();
  if (foreignOwner)
    await db.query('DELETE FROM "user" WHERE id=$1', [foreignOwner]);
  await db.query('DELETE FROM "user" WHERE email=$1', [email]);
  await db.end();
}
