import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { create } from "react-test-renderer";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      return {
        format: "module",
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2020,
            jsx: ts.JsxEmit.ReactJSX,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: DemoNotice } = await import("../components/demoNotice.tsx");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function render(value) {
  if (value === undefined) delete process.env.NEXT_PUBLIC_DEMO_NOTICE;
  else process.env.NEXT_PUBLIC_DEMO_NOTICE = value;

  let renderer;
  await act(async () => {
    renderer = create(React.createElement(DemoNotice));
  });
  return renderer.toJSON();
}

test("the demonstration notice is off by default", async (t) => {
  t.after(() => delete process.env.NEXT_PUBLIC_DEMO_NOTICE);

  for (const value of [undefined, "", "false", "1"]) {
    assert.equal(await render(value), null);
  }
});

test("with true it says that payments are simulated, in a named landmark", async (t) => {
  t.after(() => delete process.env.NEXT_PUBLIC_DEMO_NOTICE);

  const notice = await render("true");

  assert.equal(notice.type, "aside");
  assert.equal(notice.props["aria-label"], "Aviso de demonstração");
  assert.equal(notice.props.lang, "pt-BR");
  assert.equal(
    notice.children.join(""),
    "Projeto de demonstração: os pagamentos são simulados e nenhum valor é cobrado.",
  );
});

test("the root layout renders the notice, so every page has it", () => {
  const layout = readFileSync(
    new URL("../app/layout.tsx", import.meta.url),
    "utf8",
  );

  assert.match(layout, /<body[^>]*>\s*<DemoNotice \/>/);
});
