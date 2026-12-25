import { getPropertyName } from "@eslint-community/eslint-utils";
import tseslint from "typescript-eslint";

// Apply the same restriction to DOM tags and arbitrary component names.
const noDanger = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unsafe: "Render text as JSX children instead of passing HTML.",
    },
  },
  create(context) {
    function reject(node) {
      context.report({ node, messageId: "unsafe" });
    }
    return {
      JSXAttribute(node) {
        if (node.name.name === "dangerouslySetInnerHTML") reject(node);
      },
      JSXSpreadAttribute(node) {
        if (node.argument.type !== "ObjectExpression") return;
        for (const prop of node.argument.properties) {
          if (
            prop.type === "Property" &&
            getPropertyName(prop, context.sourceCode.getScope(prop)) ===
              "dangerouslySetInnerHTML"
          )
            reject(prop);
        }
      },
    };
  },
};

const noHtmlWrites = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      unsafe: "Use JSX text, value or textContent instead of {{name}}.",
    },
  },
  create(context) {
    // Resolve constant keys in the lexical scope of each access.
    const key = (node) =>
      getPropertyName(node, context.sourceCode.getScope(node));
    function check(node, write) {
      if (node.type !== "MemberExpression") return;
      const name = key(node);
      const object = node.object;
      const isDocument =
        (object.type === "Identifier" && object.name === "document") ||
        (object.type === "MemberExpression" && key(object) === "document");
      const unsafe = write
        ? name === "innerHTML" || name === "outerHTML"
        : name === "insertAdjacentHTML" || (name === "write" && isDocument);
      if (unsafe) context.report({ node, messageId: "unsafe", data: { name } });
    }
    return {
      AssignmentExpression(node) {
        check(node.left, true);
      },
      CallExpression(node) {
        check(node.callee, false);
      },
    };
  },
};

export default [
  {
    files: ["{src,release,tests,load}/**/*.{ts,tsx,mts}"],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: {
      storyboard: {
        rules: { "no-html-writes": noHtmlWrites, "no-danger": noDanger },
      },
    },
    rules: {
      "storyboard/no-danger": "error",
      "storyboard/no-html-writes": "error",
    },
  },
];
