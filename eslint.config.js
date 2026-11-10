import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: [
      'node_modules/**',
      'coverage/**',
      'outputs/**',
      'specs/**',
      '.codegraph/**',
      'src/generated/**',
    ],
  },
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      complexity: ['warn', 25],
      'max-depth': ['warn', 6],
    },
  },
  { files: ['**/*.cjs'], languageOptions: { sourceType: 'commonjs' } },
  {
    files: ['tests/**/*.js', 'vitest.setup.js'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'describe',
          'it',
          'test',
          'expect',
          'beforeEach',
          'afterEach',
          'beforeAll',
          'afterAll',
          'vi',
        ].map((name) => [name, 'readonly'])
      ),
    },
  },
];
