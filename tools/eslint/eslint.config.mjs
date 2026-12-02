// ESLint for DitCopy: the bug-class rules (undefined names, unused code, likely mistakes) plus the leak rules, like Proxymity's
// ruff.toml and leak_lint.py. No style rules: formatting opinions are not bugs. Run through tools/lint.sh.
import leak from "./leak-rules.mjs";

const node = {
  require: "readonly", module: "writable", exports: "writable", process: "readonly", __dirname: "readonly", __filename: "readonly",
  Buffer: "readonly", console: "readonly", setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
  setImmediate: "readonly", URL: "readonly", URLSearchParams: "readonly", TextDecoder: "readonly", TextEncoder: "readonly", fetch: "readonly",
  AbortController: "readonly", structuredClone: "readonly", globalThis: "readonly",
};
const browser = {
  window: "readonly", EventSource: "readonly", document: "readonly", self: "readonly", fetch: "readonly", performance: "readonly", console: "readonly", alert: "readonly",
  setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", URL: "readonly", URLSearchParams: "readonly",
  Notification: "readonly", localStorage: "readonly", location: "readonly", module: "writable", DitDest: "readonly", DitRoles: "readonly", DitAttach: "readonly",
  DitJobForm: "readonly", DitDraft: "readonly", globalThis: "readonly", MutationObserver: "readonly", navigator: "readonly",
};

const bugs = {
  "no-undef": "error", "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }],
  "no-unreachable": "error", "no-dupe-keys": "error", "no-dupe-args": "error", "no-duplicate-case": "error", "no-func-assign": "error",
  "no-self-assign": "error", "no-self-compare": "error", "no-unsafe-negation": "error", "use-isnan": "error", "valid-typeof": "error",
  "no-cond-assign": "error", "no-const-assign": "error", "no-constant-condition": ["error", { checkLoops: false }], "no-dupe-else-if": "error",
  "no-empty": ["error", { allowEmptyCatch: true }], "no-extra-boolean-cast": "error", "no-fallthrough": "error", "no-inner-declarations": "off",
  "no-irregular-whitespace": "error", "no-loss-of-precision": "error", "no-prototype-builtins": "error", "no-redeclare": "error",
  "no-sparse-arrays": "error", "no-unsafe-finally": "error", "no-unused-labels": "error", "no-useless-catch": "error", "require-yield": "error",
  "no-shadow-restricted-names": "error", "no-async-promise-executor": "error", "no-misleading-character-class": "error",
  "eqeqeq": ["error", "always", { null: "ignore" }], "no-throw-literal": "error", "no-return-await": "off",
};
const leakRules = { "leak/leak-spawn": "error", "leak/leak-open": "error", "leak/leak-timer": "error", "leak/leak-grows": "error" };

export default [
  { ignores: ["**/node_modules/**", "engine/**", "app/**", "dist/**", "logs/**"] },
  { files: ["server/**/*.js", "scripts/**/*.js", "ditcopy.js"], languageOptions: { sourceType: "commonjs", ecmaVersion: 2023, globals: node }, plugins: { leak }, rules: { ...bugs, ...leakRules } },
  { files: ["tools/ui-audit-run.js"], languageOptions: { sourceType: "commonjs", ecmaVersion: 2023, globals: { ...node, document: "readonly", Event: "readonly" } }, plugins: { leak }, rules: { ...bugs, ...leakRules } },
  { files: ["server/**/*.test.js", "scripts/**/*.test.js", "ui/**/*.test.js"], languageOptions: { sourceType: "commonjs", ecmaVersion: 2023, globals: node }, plugins: { leak }, rules: { ...bugs } },
  { files: ["ui/**/*.js"], ignores: ["ui/**/*.test.js"], languageOptions: { sourceType: "script", ecmaVersion: 2023, globals: browser }, plugins: { leak }, rules: { ...bugs, "leak/leak-timer": "error" } },
  { files: ["mcp/**/*.js"], languageOptions: { sourceType: "module", ecmaVersion: 2023, globals: node }, plugins: { leak }, rules: { ...bugs, ...leakRules } },
];
