import { isolation } from "./isolation.ts";
import { fork } from "node:child_process";
import { storyboardReport } from "../src/report.ts";
import { httpRecorder, requestTrace } from "../src/telemetry.ts";
import { test, after } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createAuth } from "../src/auth.ts";
import { service } from "../src/service.ts";
import { storyboardHttp } from "../src/storyboard-http.ts";
import { sdkTransport, output, deferredReply } from "./sdk-transport.ts";
import type { Page, BrowserContext, Route } from "playwright-core";
import { checkStoryboardApi } from "./storyboard-api.ts";
import { addProject } from "./owner.ts";
import { checkAccess } from "./access.ts";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { resolve } from "node:path";
const db = new Pool({ host: resolve(".preview"), database: "postgres" });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
  args: ["--no-sandbox"],
});
const base = process.env.PREVIEW_URL ?? "https://localhost:4173";
after(async () => {
  await browser.close();
  await db.end();
});
test("Existing account, passkey, project, session and storyboard integration", async () => {
  const email = crypto.randomUUID() + "@example.com";
  const password = crypto.randomUUID();
  let foreignOwner: string | undefined;
  const foreign = crypto.randomUUID();
  const title = "Тест " + Date.now();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1360, height: 930 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);

    await checkAccess(await context.newPage(), base);
    page.on("pageerror", () => console.error("BROWSER_PAGE_ERROR"));
    assert.equal(
      (await (await page.request.get(base + "/mode")).json()).live,
      false,
    );
    assert.equal((await page.request.get(base + "/projects")).status(), 401);
    for (const path of [
      "/app.js?v=123",
      "/mode?check=1",
      "/auth/session?check=1",
    ]) {
      const response = await page.request.get(base + path);
      assert.equal(response.status(), 200);
      assert.equal(response.headers()["x-content-type-options"], "nosniff");
      assert.equal(
        Number(response.headers()["content-length"]),
        (await response.body()).length,
      );
    }
    assert.equal(
      (await page.request.head(base + "/app.css?v=1")).status(),
      200,
    );
    const postOptions = (contentType: string) =>
      page.request.post(base + "/auth/key/options", {
        headers: { origin: base, "content-type": contentType },
        data: "{}",
      });
    assert.equal(
      (await postOptions("Application/JSON; charset=utf-8")).status(),
      200,
    );
    assert.equal((await postOptions("application/jsonp")).status(), 415);
    const referer = base + "/form";
    for (const [headers, status] of [
      [{ referer }, 200],
      [{ origin: base, referer: "https://other.invalid/" }, 200],
      [{ origin: "https://other.invalid", referer }, 403],
      [{ origin: "null", referer }, 403],
      [{ origin: "", referer }, 403],
      [{ referer: "https://other.invalid/" }, 403],
      [{}, 403],
    ] as const) {
      const res = await page.request.post(base + "/auth/key/options", {
        headers,
      });
      assert.equal(res.status(), status, JSON.stringify(headers));
    }
    assert.equal(
      (
        await page.request.post(base + "/auth/key/options", {
          headers: { origin: base },
        })
      ).status(),
      200,
    );
    assert.equal(
      (
        await page.request.post(base + "/auth/key/options", {
          headers: { origin: "https://example.invalid" },
        })
      ).status(),
      403,
    );
    assert.equal(
      (
        await page.request.delete(base + "/projects", {
          headers: { origin: base },
        })
      ).status(),
      401,
    );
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
    assert.equal(
      (await page.request.get(base + "/projects?filter=1")).status(),
      200,
    );
    const sample = await page.locator("select").inputValue();
    await page.locator("article").nth(2).waitFor();
    await page.screenshot({ path: "/tmp/storyboard-screen.png" });
    assert.equal(await page.locator("button:not([type])").count(), 0);
    const modal = page.getByRole("dialog", { name: "Новый проект" });
    const name = modal.getByPlaceholder("Название проекта");
    for (const close of ["escape", "button"]) {
      await button("Новый проект").click();
      await name.fill("Удалить при закрытии");
      if (close === "escape") await page.keyboard.press("Escape");
      else await modal.getByRole("button", { name: "Закрыть" }).click();
      await modal.waitFor({ state: "hidden" });
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLInputElement>(
            'input[aria-label="Название проекта"]',
          )?.value === "",
      );
    }
    let attempts = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/projects", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (++attempts > 1) return route.continue();
      await pending;
      await route.fulfill({ status: 500, json: { error: "SERVER_ERROR" } });
    });
    await button("Новый проект").click();
    await name.fill(title);
    await button("Создать проект").click();
    await button("Создаём проект…").waitFor();
    assert.ok(await button("Создаём проект…").isDisabled());
    await modal
      .locator("form")
      .evaluate((form: HTMLFormElement) => form.requestSubmit());
    release();
    await modal.getByRole("alert").waitFor();
    assert.equal(await name.inputValue(), title);
    assert.equal(attempts, 1);
    await button("Создать проект").click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(attempts, 2);
    let generations = 0;
    page.on("request", (req) => {
      if (req.url().endsWith("/generate")) generations++;
    });
    await page.getByText("Вставить пример").click();
    await page.getByText("Создать раскадровку").click();
    const cards = page.locator("article");
    await cards.nth(2).waitFor();
    await page.getByText("Не сохранено", { exact: true }).waitFor();
    const read = page.waitForRequest((req) =>
      req.url().endsWith("/storyboard/operations"),
    );
    page.once("dialog", (dialog) => dialog.accept());
    await page.reload();
    assert.equal((await read).headers()["content-type"], undefined);
    await page.getByText(/Восстановлена исходная генерация/).waitFor();
    await page.getByText("Не сохранено", { exact: true }).waitFor();
    assert.equal(generations, 1);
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
    await cards
      .nth(1)
      .getByRole("button", { name: "Перегенерировать" })
      .click();
    await page.getByRole("button", { name: "Заменить", exact: true }).click();
    await page.getByText("Замена…").waitFor();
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
    await cards
      .nth(1)
      .getByRole("button", { name: "Перегенерировать" })
      .click();
    const outgoing = page.waitForRequest((req) =>
      req.url().endsWith("/regenerate"),
    );
    await page.getByRole("button", { name: "Заменить", exact: true }).click();
    const key = (await outgoing).headers()["idempotency-key"];
    const state = async () =>
      (
        await page.request.get(
          base + "/projects/" + current + "/storyboard/operations",
          { headers: { "Idempotency-Key": key } },
        )
      ).json();
    const waitForStatus = async (status: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const record = await state();
        if (record.status === status) return record;
      }
      throw new Error("Missing operation status " + status);
    };
    await waitForStatus("IN_PROGRESS");
    await page.locator("select").selectOption(sample);
    assert.equal(
      (await waitForStatus("UNKNOWN_EXPIRED")).error,
      "OUTCOME_UNKNOWN",
    );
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
    await checkStoryboardApi(page.request, base, foreign);
    await button("Профиль").click();
    await button("Удалить аккаунт").click();
    await page.getByPlaceholder("Текущий пароль").fill(password);
    await button("Удалить навсегда").click();
    await button("Войти").waitFor();
    assert.equal((await page.request.get(base + "/projects")).status(), 401);
    assert.equal(
      (await db.query('SELECT id FROM "user" WHERE email=$1', [email]))
        .rowCount,
      0,
    );
    assert.equal(
      (await db.query("SELECT id FROM projects WHERE id=$1", [sample]))
        .rowCount,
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
    await context.close();
    if (foreignOwner)
      await db.query('DELETE FROM "user" WHERE id=$1', [foreignOwner]);
    await db.query('DELETE FROM "user" WHERE email=$1', [email]);
  }
});

const fields = { description: "Свет", imagePrompt: "На улице", durationSec: 5 };
const exampleScene = () => ({ ...fields, id: crypto.randomUUID() });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const scriptInput = (page: Page) =>
  page.getByRole("textbox", { name: "Сценарий" });
const cards = (page: Page) => page.getByRole("article");
const generateButton = (page: Page) => button(page, "Создать раскадровку");
const manualButton = (page: Page) => button(page, "Заполнить вручную");
const addButton = (page: Page) => button(page, "Добавить сцену");
const replaceButton = (page: Page) =>
  cards(page).first().getByRole("button", { name: "Перегенерировать" });
async function manual(page: Page) {
  await scriptInput(page).fill("Вечерний свет");
  await manualButton(page).click();
  await cards(page).first().waitFor();
}
async function fillCard(page: Page, index: number, description: string) {
  const inputs = cards(page).nth(index).getByRole("textbox");
  await inputs.first().fill(description);
  await inputs.last().fill("Панорама");
}
async function replace(page: Page) {
  await replaceButton(page).click();
  await button(page, "Заменить").click();
}
async function save(page: Page) {
  const response = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/storyboard"),
  );
  await button(page, "Сохранить").click();
  const res = await response;
  assert.equal(res.status(), 200);
  await page.getByText("Сохранено", { exact: true }).waitFor();
  return res.json();
}

type Scenario = {
  page: Page;
  context: BrowserContext;
  project: string;
  owner: string;
  url: string;
  open: () => Promise<void>;
  loginAgain: () => Promise<void>;
  seed: (count?: number) => Promise<void>;
  posts: string[];
  useSDK: (
    reply: Parameters<typeof sdkTransport>[0],
    lost?: boolean,
    onCommit?: () => void,
  ) => Promise<ReturnType<typeof sdkTransport>>;
};

// Use the same auth handler and a separate synthetic client address per fixture.
// No shared accounts or changes to the running server's rate limits.
const auth = createAuth(
  db,
  base,
  process.env.BETTER_AUTH_SECRET ??
    readFileSync(
      process.env.AUTH_SECRET_PATH ?? ".preview/auth-secret",
      "utf8",
    ).trim(),
  undefined,
  { env: {} },
);
function scenario(
  name: string,
  run: (fixture: Scenario) => Promise<void>,
  title = "QA " + name.slice(0, 40),
) {
  test(name, { timeout: 35000 }, async () => {
    const email = crypto.randomUUID() + "@example.com";
    const password = crypto.randomUUID();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const servers: ReturnType<typeof createServer>[] = [];
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      assert.equal(
        (await (await page.request.get(base + "/mode")).json()).live,
        false,
      );
      const ip = crypto.randomUUID();
      async function authenticate(path: "/register" | "/login") {
        const response = await auth.route(
          new Request(base + path, {
            method: "POST",
            headers: { origin: base, "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
          }),
          ip,
        );
        assert.equal(response.status, 200);
        if (path === "/login") {
          const cookie = response.headers
            .getSetCookie()
            .find((c) => c.startsWith("session="))!
            .split(";")[0];
          const pos = cookie.indexOf("=");
          await context.addCookies([
            {
              name: cookie.slice(0, pos),
              value: cookie.slice(pos + 1),
              url: base,
              httpOnly: true,
              secure: false,
              sameSite: "Lax",
            },
          ]);
        }
      }
      await authenticate("/register");
      await authenticate("/login");
      const owner = (
        await db.query('SELECT id FROM "user" WHERE email=$1', [email])
      ).rows[0].id;
      const created = await page.request.post(base + "/projects", {
        headers: { origin: base },
        data: { title },
      });
      assert.equal(created.status(), 201);
      const project = (await created.json()).id;
      const url = base + "/projects/" + project + "/storyboard";
      const open = async () => {
        await page.goto(base + "/#" + project);
        await page.getByRole("heading", { name: "Раскадровка" }).waitFor();
      };
      const seed = async (count = 2) => {
        const res = await page.request.put(url, {
          headers: { origin: base },
          data: {
            script: "Вечер",
            revision: 0,
            scenes: Array.from({ length: count }, exampleScene),
            operations: [],
          },
        });
        assert.equal(res.status(), 200);
      };
      const posts: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().startsWith(url + "/"))
          posts.push(req.headers()["idempotency-key"]);
      });
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(err.name));
      async function useSDK(
        reply: Parameters<typeof sdkTransport>[0],
        lost = false,
        onCommit?: () => void,
      ) {
        const sdk = sdkTransport(reply, 20000);
        const handle = service(db, sdk.generate, "ai");
        // Execute the real handler and SDK against the same PostgreSQL, then lose
        // the response only after the server has committed the result.
        const recorder = httpRecorder(db);
        const server = createServer(async (req, res) => {
          const trace = requestTrace();
          recorder.watch(res, "POST", trace);
          try {
            const chunks = [];
            for await (const part of req) chunks.push(part);
            const result = await storyboardHttp(
              handle,
              owner,
              "POST",
              new URL(req.url!, base),
              JSON.parse(Buffer.concat(chunks).toString()),
              req.headers["idempotency-key"] as string,
              new AbortController().signal,
              Infinity,
              trace,
            );
            onCommit?.();
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(Buffer.from(await result.arrayBuffer()));
          } catch {
            res.writeHead(500);
            res.end();
          }
        });
        servers.push(server);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address === "object");
        await page.route(
          /\/storyboard\/(generate|scenes\/[^/]+\/regenerate)$/,
          async (route: Route) => {
            const response = await route.fetch({
              url:
                "http://127.0.0.1:" +
                address.port +
                new URL(route.request().url()).pathname,
              maxRetries: 0,
            });
            if (lost) await route.abort("failed");
            else await route.fulfill({ response });
          },
        );
        return sdk;
      }
      await run({
        page,
        context,
        project,
        owner,
        url,
        open,
        loginAgain: async () => {
          await button(page, "Профиль").click();
          await button(page, "Выйти").click();
          await button(page, "Войти").waitFor();
          await authenticate("/login");
          await page.goto("about:blank");
          await open();
        },
        seed,
        posts,
        useSDK,
      });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      await db.query('DELETE FROM "user" WHERE email=$1', [email]);
    }
  });
}

const literal = '<em data-qa="literal">Кадр</em>';
scenario(
  "S1: render project, script and AI and manual fields as literal text",
  async ({ page, open, useSDK }) => {
    const sdk = await useSDK(() =>
      output(
        JSON.stringify({
          scenes: [{ ...fields, description: literal, imagePrompt: literal }],
        }),
      ),
    );
    await open();
    await scriptInput(page).fill(literal);
    assert.equal(await scriptInput(page).inputValue(), literal);
    await generateButton(page).click();
    const list = cards(page);
    await list.first().getByText("Создано ИИ").waitFor();
    await addButton(page).click();
    const manualFields = list.nth(1).getByRole("textbox");
    await manualFields.first().fill(literal);
    await manualFields.last().fill(literal);

    async function assertLiteral() {
      await list.nth(1).getByText("Вручную").waitFor();
      assert.equal(
        await page
          .getByLabel("Проект", { exact: true })
          .locator("option:checked")
          .textContent(),
        literal,
      );
      assert.equal(await page.locator("p.script").textContent(), literal);
      assert.equal(await list.count(), 2);
      for (const card of await list.all()) {
        const inputs = card.getByRole("textbox");
        assert.equal(await inputs.count(), 2);
        assert.equal(await inputs.first().inputValue(), literal);
        assert.equal(await inputs.last().inputValue(), literal);
      }
      assert.equal(await page.locator('em[data-qa="literal"]').count(), 0);
    }

    await assertLiteral();
    await save(page);
    await page.reload();
    await assertLiteral();
    assert.equal(sdk.count(), 1);
  },
  literal,
);

scenario(
  "E1 manual create, focus, delete, save and reopen",
  async ({ page, open, posts, loginAgain }) => {
    await open();
    await manual(page);
    const list = cards(page);
    assert.equal(await list.first().getByRole("spinbutton").inputValue(), "5");
    for (let i = 0; i < 3; i++) {
      if (i) await addButton(page).click();
      assert.ok(
        await list
          .nth(i)
          .getByRole("textbox")
          .first()
          .evaluate((el) => el === document.activeElement),
      );
      await fillCard(page, i, "Кадр " + i);
    }
    await button(page, "Удалить сцену 2").click();
    await page.keyboard.press("Escape");
    assert.equal(await list.count(), 3);
    await button(page, "Удалить сцену 2").click();
    await button(page, "Удалить").click();
    assert.ok(
      await list
        .nth(1)
        .getByRole("textbox")
        .first()
        .evaluate((el) => el === document.activeElement),
    );
    const saved = await save(page);
    assert.equal(saved.scenes.length, 2);
    assert.equal(saved.scenes[1].description, "Кадр 2");
    await loginAgain();
    await list.nth(1).waitFor();
    assert.equal(await page.getByText("Вручную", { exact: true }).count(), 2);
    assert.equal(
      await list.nth(1).getByRole("textbox").first().inputValue(),
      "Кадр 2",
    );
    assert.equal(posts.length, 0);
  },
);

scenario("E2 bounds and required fields", async ({ page, open, posts }) => {
  await open();
  await manual(page);
  assert.ok(await button(page, "Удалить сцену 1").isDisabled());
  assert.ok(await button(page, "Сохранить").isDisabled());
  await fillCard(page, 0, "Поле");
  const duration = cards(page).first().getByRole("spinbutton");
  for (const n of ["0", "61", "1.5"]) {
    await duration.fill(n);
    assert.ok(await button(page, "Сохранить").isDisabled());
  }
  await duration.fill("60");
  assert.ok(await button(page, "Сохранить").isEnabled());
  for (let n = 1; n < 20; n++) await addButton(page).click();
  assert.equal(await cards(page).count(), 20);
  assert.ok(await addButton(page).isDisabled());
  assert.equal(posts.length, 0);
});

const invalidReplies = [
  [
    "refusal",
    () =>
      Response.json({
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "refusal", refusal: "private" }],
          },
        ],
      }),
  ],
  [
    "incomplete",
    () =>
      Response.json({ object: "response", status: "incomplete", output: [] }),
  ],
  ["invalid JSON", () => output("{bad")],
  ["429", () => new Response("", { status: 429 })],
] as const;
for (const [kind, reply] of invalidReplies)
  scenario(
    "E3 manual fallback after " + kind,
    async ({ page, open, useSDK }) => {
      const sdk = await useSDK(reply);
      await open();
      await scriptInput(page).fill("Ручной ввод");
      await generateButton(page).click();
      await page.getByRole("alert").waitFor();
      assert.equal(await scriptInput(page).inputValue(), "Ручной ввод");
      assert.equal(await cards(page).count(), 0);
      await manualButton(page).click();
      await fillCard(page, 0, "Кадр");
      await save(page);
      assert.equal(sdk.count(), 1);
    },
  );

scenario(
  "E4 AI replacement preserves neighboring edits and provenance",
  async ({ page, open, seed, useSDK }) => {
    await seed();
    const gate = deferredReply();
    const sdk = await useSDK(gate.reply);
    await open();
    await replace(page);
    await sdk.accepted;
    assert.ok(await addButton(page).isDisabled());
    assert.ok(await button(page, "Удалить сцену 2").isDisabled());
    assert.ok(
      await cards(page).first().getByRole("textbox").first().isDisabled(),
    );
    await fillCard(page, 1, "Сосед");
    gate.release(output(JSON.stringify({ ...fields, description: "ИИ" })));
    await page.getByText("Создано ИИ", { exact: true }).waitFor();
    await cards(page).first().getByRole("textbox").first().fill("После правки");
    await save(page);
    await page.reload();
    const first = cards(page).first();
    await first.getByText("Создано ИИ").waitFor();
    await first.getByText("Изменено вручную").waitFor();
    assert.equal(
      await cards(page).nth(1).getByRole("textbox").first().inputValue(),
      "Сосед",
    );
    assert.equal(sdk.count(), 1);
  },
);

scenario(
  "E5 rejection and late result after project switch",
  async ({ page, seed, open, project, useSDK }) => {
    await seed();
    const gate = deferredReply();
    let calls = 0;
    let notify!: () => void;
    const committed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let accept!: () => void;
    const second = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const sdk = await useSDK(
      (signal) => {
        if (++calls === 1) return invalidReplies[0][1]();
        accept();
        return gate.reply(signal);
      },
      false,
      () => {
        if (calls === 2) notify();
      },
    );
    await open();
    await replace(page);
    await page.getByRole("alert").waitFor();
    assert.equal(
      await cards(page).first().getByRole("textbox").first().inputValue(),
      fields.description,
    );
    const sent = page.waitForRequest((r) => r.url().endsWith("/regenerate"));
    await replace(page);
    await sent;
    await second;
    await page.locator("select").selectOption({ index: 0 });
    await page.getByText("Источник неизвестен").first().waitFor();
    assert.notEqual(await page.locator("select").inputValue(), project);

    gate.release(output(JSON.stringify({ ...fields, description: "Поздно" })));

    await committed;
    assert.notEqual(
      await cards(page).first().getByRole("textbox").first().inputValue(),
      "Поздно",
    );
    assert.equal(sdk.count(), 2);
  },
);

for (const regen of [false, true])
  scenario(
    "E6 lost response " + (regen ? "regenerate" : "generate"),
    async ({ page, open, seed, useSDK, posts }) => {
      if (regen) await seed();
      const card = { ...fields, description: "Восстановлено" };
      const sdk = await useSDK(
        () => output(JSON.stringify(regen ? card : { scenes: [card] })),
        true,
      );
      await open();
      const recovery = page.waitForRequest((r) =>
        r.url().endsWith("/operations"),
      );
      if (regen) await replace(page);
      else {
        await scriptInput(page).fill("Тестовый сценарий");
        await generateButton(page).click();
      }
      assert.equal((await recovery).headers()["idempotency-key"], posts[0]);
      await cards(page).first().getByText("Создано ИИ").waitFor();
      assert.equal(
        await cards(page).first().getByRole("textbox").first().inputValue(),
        "Восстановлено",
      );
      const stored = await page.evaluate(() =>
        sessionStorage.getItem("storyboard.operation")!,
      );
      assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), [
        "key",
        "project",
        "target",
        "time",
        "type",
      ]);
      assert.doesNotMatch(stored, /Тестовый|Восстановлено|Свет|На улице/);
      const restored = page.waitForRequest((r) =>
        r.url().endsWith("/operations"),
      );
      page.once("dialog", (d) => d.accept());
      await page.reload();
      await restored;
      await cards(page).first().getByText("Создано ИИ").waitFor();
      assert.equal(
        await cards(page).first().getByRole("textbox").first().inputValue(),
        "Восстановлено",
      );
      await save(page);
      assert.equal(
        await page.evaluate(() =>
          sessionStorage.getItem("storyboard.operation"),
        ),
        null,
      );
      assert.equal(sdk.count(), 1);
      assert.equal(posts.length, 1);
    },
  );

scenario(
  "E7 ambiguous failure, reload and explicit check without another POST",
  async ({ page, open, posts, useSDK }) => {
    const sdk = await useSDK(() => {
      throw new Error("connection lost");
    }, true);
    let checks = 0;
    await page.route("**/storyboard/operations", async (route) => {
      if (++checks <= 2) return route.abort();
      return route.continue();
    });
    await open();
    await scriptInput(page).fill("Не отправлять повторно");
    await generateButton(page).click();
    await button(page, "Проверить результат").waitFor();
    page.once("dialog", (d) => d.accept());
    await page.reload();
    await button(page, "Проверить результат").click();
    await page.getByText(/Результат запроса неизвестен/).waitFor();
    assert.equal(posts.length, 1);
    assert.equal(sdk.count(), 1);
    assert.equal(checks, 3);
  },
);

scenario(
  "E7 bounded polling and manual check",
  async ({ page, open, posts }) => {
    await page.route("**/storyboard/generate", (route) => route.abort());
    let checks = 0;
    await page.route("**/storyboard/operations", (route) => {
      checks++;
      return route.fulfill({
        json: { status: "IN_PROGRESS", operationId: crypto.randomUUID() },
      });
    });
    await open();
    await scriptInput(page).fill("Тест");
    await generateButton(page).click();
    await button(page, "Проверить результат").waitFor({ timeout: 23000 });
    assert.equal(checks, 5);
    await manualButton(page).click();
    await cards(page).first().waitFor();
    assert.equal(posts.length, 1);
  },
);

scenario(
  "E9 concurrent structural edits preserve the losing draft and allow copying",
  async ({ context, page, seed, open }) => {
    await seed();
    await open();
    const tab = await context.newPage();
    await tab.goto(page.url());
    await addButton(tab).click();
    await fillCard(tab, 2, "Моя правка");
    await button(page, "Удалить сцену 2").click();
    await button(page, "Удалить").click();
    await save(page);
    const response = tab.waitForResponse((r) => r.request().method() === "PUT");
    await button(tab, "Сохранить").click();
    assert.equal((await response).status(), 409);
    await tab.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async () => {
            throw new Error("Clipboard blocked");
          },
        },
      }),
    );
    await button(tab, "Скопировать правки").click();
    assert.match(
      await tab.getByLabel("Текст для копирования").inputValue(),
      /Моя правка/,
    );
    await button(tab, "Обновить").click();
    await button(tab, "Отмена").click();
    assert.equal(await cards(tab).count(), 3);
    assert.equal(
      await cards(tab).last().getByRole("textbox").first().inputValue(),
      "Моя правка",
    );
    await button(tab, "Обновить").click();
    await button(tab, "Продолжить").click();
    await tab.getByText("Сохранено", { exact: true }).waitFor();
    assert.equal(await cards(tab).count(), 1);
  },
);

scenario(
  "E11 Retry-After affects the countdown only",
  async ({ page, open, useSDK, posts }) => {
    await page.clock.install();
    let calls = 0;
    const sdk = await useSDK(() =>
      ++calls === 1
        ? Response.json(
            { error: { message: "limit" } },
            { status: 429, headers: { "Retry-After": "60" } },
          )
        : output(JSON.stringify({ scenes: [fields] })),
    );
    await open();
    await scriptInput(page).fill("Квота");
    const started = Date.now();
    await generateButton(page).click();
    await page.getByText(/Повторить можно через/).waitFor();
    assert.ok(await generateButton(page).isDisabled());
    assert.ok(await manualButton(page).isEnabled());
    await page.clock.fastForward(61000);
    await page.getByText(/Повторить можно через/).waitFor({ state: "hidden" });
    assert.equal(sdk.count(), 1);
    assert.equal(posts.length, 1);
    await generateButton(page).click();
    await cards(page).first().waitFor();
    assert.notEqual(posts[0], posts[1]);
    assert.equal(sdk.count(), 2);
    assert.ok(Date.now() - started < 60000);
  },
);

for (const mismatch of ["revision", "fingerprint"])
  scenario(
    "E6 incompatible " + mismatch + " on reload offers a preview",
    async ({ page, open, seed, useSDK, url, posts }) => {
      await seed();
      const sdk = await useSDK(() =>
        output(JSON.stringify({ ...fields, description: "Из генерации" })),
      );
      await open();
      if (mismatch === "fingerprint")
        await cards(page)
          .first()
          .getByRole("textbox")
          .first()
          .fill("Локальная правка");
      await replace(page);
      await page.getByText("Создано ИИ", { exact: true }).waitFor();
      if (mismatch === "revision") {
        const { revision, scenes, script } = await (
          await page.request.get(url)
        ).json();
        const response = await page.request.put(url, {
          headers: { origin: base },
          data: { revision, scenes, script },
        });
        assert.equal(response.status(), 200);
      }
      page.once("dialog", (d) => d.accept());
      await page.reload();
      const preview = page.getByLabel("Текст для копирования");
      assert.match(await preview.inputValue(), /Из генерации/);
      assert.equal(
        await cards(page).first().getByRole("textbox").first().inputValue(),
        fields.description,
      );
      assert.equal(posts.length, 1);
      assert.equal(sdk.count(), 1);
    },
  );

scenario(
  "E5 manual entry invalidates a delayed generation",
  async ({ page, open, useSDK }) => {
    const gate = deferredReply();
    let notify!: () => void;
    const committed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const sdk = await useSDK(gate.reply, false, notify);
    await open();
    await scriptInput(page).fill("Сценарий");
    await generateButton(page).click();
    await sdk.accepted;
    await manualButton(page).click();
    await fillCard(page, 0, "Ручная карточка");
    gate.release(output(JSON.stringify({ scenes: [fields] })));
    await committed;
    const saved = await save(page);
    assert.equal(saved.scenes[0].description, "Ручная карточка");
    assert.equal(saved.provenance[saved.scenes[0].id].source, "manual");
    assert.equal(sdk.count(), 1);
  },
);

scenario(
  "E6 session storage denied, restore in memory",
  async ({ page, open, useSDK }) => {
    await page.addInitScript(() =>
      Object.defineProperty(window, "sessionStorage", {
        get() {
          throw new DOMException("Denied", "SecurityError");
        },
      }),
    );
    const sdk = await useSDK(
      () => output(JSON.stringify({ scenes: [fields] })),
      true,
    );
    await open();
    await page.getByText(/Хранилище вкладки недоступно/).waitFor();
    await scriptInput(page).fill("Тест");
    await generateButton(page).click();
    await page.getByText("Создано ИИ", { exact: true }).waitFor();
    assert.equal(sdk.count(), 1);
  },
);

scenario(
  "E7 expired result and sign-out clear operation metadata",
  async ({ page, open, posts }) => {
    await open();
    await scriptInput(page).fill("Пример для проверки срока хранения");
    await generateButton(page).click();
    await cards(page).first().getByText("Демо", { exact: true }).waitFor();
    await page.route("**/storyboard/operations", (route) =>
      route.fulfill({ status: 410, json: { error: "RESULT_EXPIRED" } }),
    );
    page.once("dialog", (d) => d.accept());
    await page.reload();
    await page.getByText(/Срок хранения результата истёк/).waitFor();
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("storyboard.operation")),
      null,
    );
    assert.equal(posts.length, 1);
    await scriptInput(page).fill("Второй запрос");
    await generateButton(page).click();
    await cards(page).first().waitFor();
    assert.ok(
      await page.evaluate(
        () => !!sessionStorage.getItem("storyboard.operation"),
      ),
    );
    await button(page, "Профиль").click();
    await button(page, "Выйти").click();
    await button(page, "Выйти без сохранения").click();
    await button(page, "Войти").waitFor();
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("storyboard.operation")),
      null,
    );
  },
);

scenario(
  "G07: a 20-scene storyboard, reload and replacement cost two SDK calls",
  async ({ open, page, project, useSDK, posts }) => {
    const from = new Date(
      (await db.query("SELECT clock_timestamp() AS ts")).rows[0].ts,
    ).toISOString();
    const tariffs = [
      {
        model: "gpt-test",
        version: "fixture-v1",
        valid_from: "2000-01-01T00:00:00Z",
        input_rate: 2,
        cached_rate: 1,
        output_rate: 4,
      },
    ];
    let calls = 0;
    const sdk = await useSDK(() => {
      const first = ++calls === 1;
      const value = first
        ? {
            scenes: Array.from({ length: 20 }, (_, i) => ({
              ...fields,
              description: "Кадр " + (i + 1),
            })),
          }
        : { ...fields, description: "Новая сцена" };
      return Response.json({
        object: "response",
        status: "completed",
        model: "gpt-test",
        usage: first
          ? {
              input_tokens: 1200,
              input_tokens_details: { cached_tokens: 1024 },
              output_tokens: 80,
            }
          : null,
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify(value) }],
          },
        ],
      });
    });
    await open();
    await scriptInput(page).fill("Двадцать кадров");
    await generateButton(page).click();
    await cards(page).nth(19).waitFor();
    const first = await save(page);
    assert.equal(first.scenes.length, 20);
    await page.reload();
    await cards(page).nth(19).waitFor();
    const replaced = page.waitForResponse(
      (r) => r.url().endsWith("/regenerate") && r.request().method() === "POST",
    );
    await replace(page);
    assert.equal((await replaced).status(), 200);
    await page.waitForFunction(
      () =>
        document.querySelector("article textarea") instanceof
          HTMLTextAreaElement &&
        document.querySelector<HTMLTextAreaElement>("article textarea")
          ?.value === "Новая сцена",
    );
    const second = await save(page);
    assert.equal(second.scenes[0].id, first.scenes[0].id);
    assert.equal(second.scenes[0].description, "Новая сцена");
    assert.equal(second.scenes.length, 20);
    assert.equal(posts.length, 2);
    assert.equal(sdk.count(), 2);
    const audit = await db.query(
      "SELECT count(*)::int AS n FROM storyboard_put_audit WHERE project_id=$1",
      [project],
    );
    assert.equal(audit.rows[0].n, 40);
    const to = (
      await db.query("SELECT clock_timestamp() + interval '1 ms' AS ts")
    ).rows[0].ts.toISOString();
    const report = await storyboardReport(db, { from, to, project, tariffs });
    assert.equal(report.total.sdk_calls, 2);
    assert.equal(report.total.operations, 2);
    assert.equal(report.total.usage_coverage, 0.5);
    assert.equal(report.total.input_tokens, 1200);
    assert.equal(report.total.output_tokens, 80);
    assert.equal(report.total.cached_tokens, 1024);
    assert.equal(report.total.estimated_cost, 0.001696);
    assert.equal(report.total.cost_complete, false);
    assert.equal(report.total.reliability, 1);
    assert.equal(report.groups.length, 2);
    const [generation, replacement] = report.groups;
    assert.equal(generation.action, "generate");
    assert.equal(generation.sdk_calls, 1);
    assert.equal(replacement.action, "regenerate");
    assert.equal(replacement.sdk_calls, 1);
    assert.equal(replacement.input_tokens, null);
    assert.equal(replacement.estimated_cost, null);
    const empty = await storyboardReport(db, {
      from: "1999-01-01T00:00:00Z",
      to: "2000-01-01T00:00:00Z",
      project,
      tariffs,
    });
    assert.equal(empty.total.sdk_calls, 0);
    assert.equal(empty.total.reliability, "нет данных");
    assert.equal(empty.total.usage_coverage, "нет данных");
    assert.deepEqual(empty.groups, []);
  },
);

const reportButton = "Пожаловаться на результат генерации";
scenario(
  "G08: gated reports, unsaved AI replacement, lost receipt and feature rollback",
  async ({ page, project, open, useSDK, url, owner }) => {
    const servers = new Set<ReturnType<typeof fork>>();
    let deliveries = 0;
    async function preview(mode: "on" | "off" | "missing") {
      const child = fork(
        new URL("./report-preview.ts", import.meta.url),
        [mode],
        { silent: true },
      );
      servers.add(child);
      child.on("message", (msg: { delivery?: boolean }) => {
        if (msg.delivery) deliveries++;
      });
      const [{ origin }] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw new Error("Report preview startup failed");
        }),
      ]);
      assert.ok(origin);
      const modeInfo = await (await page.request.get(origin + "/mode")).json();
      assert.deepEqual(modeInfo, {
        live: false,
        reportsEnabled: mode === "on",
      });
      return origin as string;
    }
    const count = async () =>
      (
        await db.query("SELECT 1 FROM storyboard_reports WHERE project_id=$1", [
          project,
        ])
      ).rowCount;
    const endpoint = (origin: string) =>
      origin + "/projects/" + project + "/storyboard/reports";
    const post = (origin: string, data: unknown) =>
      page.request.post(endpoint(origin), {
        headers: { origin },
        data: data as object,
      });
    const load = async (origin: string) => {
      await page.goto(origin + "/#" + project);
      await cards(page)
        .first()
        .getByText("Создано ИИ", { exact: true })
        .waitFor();
    };
    try {
      // The user's actual preview must also gate the route before reading a session.
      const mode = await (await page.request.get(base + "/mode")).json();
      const real = await page.request.post(url + "/reports", {
        headers: { origin: base },
        data: {},
      });
      assert.equal(real.status(), mode.reportsEnabled ? 422 : 404);
      await open();
      let generation = 0;
      await useSDK(() =>
        output(
          JSON.stringify(
            ++generation === 1
              ? { scenes: [fields] }
              : { ...fields, description: "Замена" },
          ),
        ),
      );
      await scriptInput(page).fill("Пример");
      await generateButton(page).click();
      await cards(page).first().waitFor();
      const board = await save(page);
      const sceneId = board.scenes[0].id;
      const initial = board.provenance[sceneId].operationId;
      const reason = "irrelevant";
      const original = { sceneId, operationId: initial, reason };
      for (const flag of ["off", "missing"] as const) {
        const origin = await preview(flag);
        await load(origin);
        assert.equal(await button(page, reportButton).count(), 0);
        assert.equal((await post(origin, original)).status(), 404);
        assert.equal(await count(), 0);
        assert.equal(deliveries, 0);
      }
      const origin = await preview("on");
      await load(origin);
      const anonymous = await browser.newContext({ ignoreHTTPSErrors: true });
      try {
        assert.equal(
          (
            await anonymous.request.post(endpoint(origin), {
              headers: { origin },
              data: original,
            })
          ).status(),
          401,
        );
      } finally {
        await anonymous.close();
      }
      // Exercise the real authenticated POST for invalid pairs as well as
      // checking the registry directly in scene-reports.test.ts.
      const foreign = crypto.randomUUID();
      const foreignOwner = await addProject(db, foreign);
      try {
        const response = await page.request.post(
          origin + "/projects/" + foreign + "/storyboard/reports",
          { headers: { origin }, data: original },
        );
        assert.equal(response.status(), 404);
      } finally {
        await db.query('DELETE FROM "user" WHERE id=$1', [foreignOwner]);
      }
      const created = await page.request.post(origin + "/projects", {
        headers: { origin },
        data: { title: "G08 negative cases" },
      });
      const other = (await created.json()).id;
      const otherBase = origin + "/projects/" + other + "/storyboard";
      const demo = await page.request.post(otherBase + "/generate", {
        headers: { origin, "Idempotency-Key": crypto.randomUUID() },
        data: { script: "Demo" },
      });
      const demoBoard = await demo.json();
      const manualScene = exampleScene();
      const demoRef = {
        sceneId: demoBoard.scenes[0].id,
        operationId: demo.headers()["storyboard-operation-id"],
      };
      const saved = await page.request.put(otherBase, {
        headers: { origin },
        data: {
          ...demoBoard,
          scenes: [...demoBoard.scenes, manualScene],
          operations: [demoRef],
        },
      });
      assert.equal(saved.status(), 200);
      for (const scene of [demoRef, { ...demoRef, sceneId: manualScene.id }]) {
        const denied = await page.request.post(otherBase + "/reports", {
          headers: { origin },
          data: { ...scene, reason },
        });
        assert.equal(denied.status(), 422);
      }
      await page.goto("about:blank");
      await page.goto(origin + "/#" + other);
      await cards(page).nth(1).waitFor();
      assert.equal(await button(page, reportButton).count(), 0);
      await page.goto("about:blank");
      await load(origin);
      assert.equal(
        (await post(origin, { ...original, comment: "extra" })).status(),
        422,
      );
      assert.equal(deliveries, 0);
      const saveButton = button(page, "Сохранить");
      assert.ok(await saveButton.isDisabled());
      const regenerated = page.waitForResponse((r) =>
        r.url().endsWith("/regenerate"),
      );
      await replace(page);
      const operationId = (await regenerated).headers()[
        "storyboard-operation-id"
      ];
      assert.ok(operationId && operationId !== initial);
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLTextAreaElement>("article textarea")
            ?.value === "Замена",
      );
      await fillCard(page, 0, "Сохранить локальную правку");
      const sent: unknown[] = [];
      const tickets: string[] = [];
      await page.route(endpoint(origin), async (route) => {
        sent.push(route.request().postDataJSON());
        const res = await route.fetch({ maxRetries: 0 });
        const receipt = await res.json();
        tickets.push(receipt.reportId);
        if (tickets.length === 1) await route.abort("failed");
        else await route.fulfill({ response: res });
      });
      await button(page, reportButton).click();
      const dialog = page.getByRole("dialog", { name: "Жалоба на генерацию" });
      await dialog.getByRole("combobox").selectOption(reason);
      await button(page, "Отправить жалобу").click();
      await dialog.getByRole("alert").waitFor();
      assert.ok(await saveButton.isEnabled());
      await button(page, "Повторить запрос").click();
      await dialog.getByText(/Принято/).waitFor();
      const expected = { operationId, sceneId, reason };
      assert.deepEqual(sent, [expected, expected]);
      assert.ok(tickets[0]);
      assert.deepEqual(tickets, [tickets[0], tickets[0]]);
      assert.ok(
        (await dialog.getByRole("status").innerText()).includes(tickets[0]),
      );
      await dialog.getByRole("button", { name: "Закрыть" }).click();
      assert.equal(deliveries, 1);
      assert.equal(await count(), 1);
      assert.ok(await saveButton.isEnabled());
      assert.equal(
        (await save(page)).scenes[0].description,
        "Сохранить локальную правку",
      );
      assert.ok(await saveButton.isDisabled());
      // Invalidate a new, unsaved replacement proof without aging the saved origin.
      const run = service(db, async () => fields, "ai");
      let expired = "";
      await run(
        owner,
        project,
        "regenerate",
        { revision: 2, script: board.script, scenes: board.scenes },
        crypto.randomUUID(),
        sceneId,
        undefined,
        (id) => (expired = id),
      );
      await db.query(
        "UPDATE storyboard_scene_evidence SET expires_at=now()-interval '1 second' WHERE operation_id=$1",
        [expired],
      );
      assert.equal(
        (await post(origin, { ...expected, operationId: expired })).status(),
        422,
      );
      assert.equal(await count(), 1);
      assert.equal(deliveries, 1);
      const off = await preview("off");
      await load(off);
      assert.equal(await button(page, reportButton).count(), 0);
      assert.equal((await post(off, expected)).status(), 404);
      assert.equal(deliveries, 1);
      assert.equal(await count(), 1);
    } finally {
      await Promise.all(
        [...servers].map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exit = once(child, "exit");
          child.disconnect();
          await exit;
        }),
      );
    }
  },
);

for (const enabled of [false, true]) {
  test(
    `S5: two-owner isolation, reportsEnabled=${enabled}`,
    { timeout: 60000 },
    () => isolation(browser, db, enabled),
  );
}
