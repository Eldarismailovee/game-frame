import assert from "node:assert/strict";
import { test } from "node:test";
import { ESLint } from "eslint";

const eslint = new ESLint();
async function diagnostics(code: string, filePath = "src/example.tsx") {
  const [result] = await eslint.lintText(code, { filePath });
  assert.equal(result.fatalErrorCount, 0);
  return result.messages.map(({ ruleId, severity }) => ({ ruleId, severity }));
}

for (const tag of ["div", "Card", "UI.Card"]) {
  test("storyboard/no-danger on " + tag, async () => {
    assert.deepEqual(
      await diagnostics(
        `<${tag} dangerouslySetInnerHTML={{ __html: text }} />`,
      ),
      [{ ruleId: "storyboard/no-danger", severity: 2 }],
    );
  });
}

test("reject HTML passed through an inline JSX spread", async () => {
  assert.deepEqual(
    await diagnostics(
      `<Card {...{["dangerouslySet" + "InnerHTML"]: value}} />`,
    ),
    [{ ruleId: "storyboard/no-danger", severity: 2 }],
  );
});

const blocked = [{ ruleId: "storyboard/no-html-writes", severity: 2 }];
for (const code of [
  "el.innerHTML = text",
  "el['innerHTML'] = text",
  "el.outerHTML = text",
  "el['outer' + 'HTML'] += text",
  "const key = 'inner' + 'HTML'; el[key] = text",
  "el.insertAdjacentHTML('beforeend', text)",
  "el['insertAdjacentHTML']('beforeend', text)",
  "document.write(text)",
  "document['wr' + 'ite'](text)",
  "window.document['write'](text)",
]) {
  test("reject " + code, async () => {
    assert.deepEqual(await diagnostics(code), blocked);
  });
}

test("lint TS, TSX and MTS in every source directory", async () => {
  for (const dir of ["src", "release", "tests"]) {
    for (const ext of ["ts", "tsx", "mts"]) {
      assert.deepEqual(
        await diagnostics("el.innerHTML = text", `${dir}/example.${ext}`),
        blocked,
      );
    }
  }
});

test("allow text rendering and unrelated writes", async () => {
  assert.deepEqual(
    await diagnostics(`
    const text: string = el.innerHTML;
    el.textContent = text;
    stream.write(text);
    const view = <div>{text}<input value={text} /></div>;
  `),
    [],
  );
});
