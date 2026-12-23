export default [
  {
    files: ["*.js", "lib/**/*.js", "tools/**/*.js", "tests/**/*.mjs", "scripts/**/*.mjs"],
    languageOptions: { ecmaVersion: 2022, sourceType: "module" },
    rules: {
      "no-unused-vars": ["error", { args: "none" }],
    },
  },
];
