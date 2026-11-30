// ESLint for the web app: JavaScript's recommended rules, typescript-eslint's
// type-aware recommended rules, React's hooks rules (including the React
// Compiler checks in eslint-plugin-react-hooks 7) and Vite's fast refresh rule.
// Run with `npm run lint`; CI fails on any warning.
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules"] },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // A missing dependency can leave an effect using stale state: an error, not a warning
      "react-hooks/exhaustive-deps": "error",
      // Leaving out a key by destructuring it ({ [id]: _, ...rest }) is how state maps drop an entry
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true, varsIgnorePattern: "^_", argsIgnorePattern: "^_" }],
    },
  },
  {
    // Test files and their helpers: mocks stand in for async functions without
    // awaiting anything, and helpers are never hot reloaded
    files: ["src/**/*.test.{ts,tsx}", "src/test/**"],
    rules: {
      "@typescript-eslint/require-await": "off",
      "react-refresh/only-export-components": "off",
    },
  },
  {
    // Node, not the browser
    files: ["vite.config.ts", "eslint.config.js"],
    languageOptions: { globals: globals.node },
  },
);
