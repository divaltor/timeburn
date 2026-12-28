// Ultracite + Starlight oxlint rules adapted for Timeburn (vanilla TS Obsidian plugin).
import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import jsPlugins, { jsPluginSettings } from "ultracite/oxlint/js-plugins";

// `bun lint` implements neither the jsdoc plugin nor this type-aware rule, and exits 2 on unsupported rules.
const unsupportedByBunLint = (rule: string) =>
  rule.startsWith("jsdoc/") || rule === "typescript/no-unsafe-class-instance-assignment";

const nonReactJsPlugins = {
  ...jsPlugins,
  jsPlugins: jsPlugins.jsPlugins.filter(
    (plugin) => !(typeof plugin === "string" ? plugin : plugin.specifier).includes("react-doctor"),
  ),
  rules: Object.fromEntries(
    Object.entries(jsPlugins.rules ?? {}).filter(([rule]) => !rule.startsWith("react-doctor/")),
  ),
};

export default defineConfig({
  extends: [
    {
      ...core,
      plugins: core.plugins?.filter((plugin) => plugin !== "jsdoc"),
      rules: Object.fromEntries(Object.entries(core.rules ?? {}).filter(([rule]) => !unsupportedByBunLint(rule))),
    },
    nonReactJsPlugins,
    antiSlop,
  ],
  options: { typeAware: true },
  ignorePatterns: [...(core.ignorePatterns ?? []), "main.js", "eslint.config.mjs", "oxlint.config.ts"],
  jsPlugins: [...nonReactJsPlugins.jsPlugins, { name: "landmines-testing", specifier: "@interfere/landmines/testing" }],
  settings: jsPluginSettings,
  rules: {
    "eslint/func-style": "off",
    "oxc/no-barrel-file": "off",
    "eslint/curly": "off",
    "eslint/no-use-before-define": "off",
    "sonarjs/function-name": "off",
    "github/array-foreach": "off",
    "github/no-then": "off",
    "promise/prefer-await-to-then": "off",
    "promise/prefer-await-to-callbacks": "off",
    "unicorn/catch-error-name": ["error", { ignore: ["^cause$"] }],
    "typescript/no-non-null-assertion": "off",
    "eslint/no-plusplus": "off",
    "eslint/no-await-in-loop": "off",
    "sonarjs/array-constructor": "off",
    "node/callback-return": "off",
    "sonarjs/no-wildcard-import": "off",
    "anti-slop/require-safety-comment-for-type-assertion": "off",
    "anti-slop/no-known-value-widening": "off",
    "anti-slop/no-runtime-typeof": "off",
    "eslint/max-classes-per-file": "off",
    "typescript/no-namespace": "off",
    "eslint/no-inner-declarations": "off",
    "eslint/func-names": "off",
    "eslint/no-redeclare": "off",
    "sonarjs/no-built-in-override": "off",
    "typescript/no-extraneous-class": "off",
    "unicorn/no-static-only-class": "off",
    "eslint/no-eq-null": "off",
    "eslint/eqeqeq": ["error", "always", { null: "ignore" }],
    "sonarjs/pseudo-random": "off",
    "sonarjs/todo-tag": "off",
    "sonarjs/shorthand-property-grouping": "off",
    "eslint/no-warning-comments": "off",
    "import/no-namespace": "error",
    // Obsidian API idioms: ItemView overrides return literals, `new Notice`/`new Setting` act via construction,
    // `void promise` marks intentional fire-and-forget in DOM callbacks, and `Component#removeChild` is not DOM.
    "eslint/class-methods-use-this": "off",
    "eslint/no-new": "off",
    "eslint/no-void": "off",
    "unicorn/prefer-dom-node-remove": "off",
    // Tests run real code; doubles and raised timeouts hide the bugs TESTING.md asks tests to find.
    "landmines-testing/no-test-doubles": "error",
    "landmines-testing/no-flake-masking": "error",
  },
});
