import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const TESTS = ['**/__tests__/**', 'src/test/**', 'tests/**'];

/** Everything that ships to (or is shared with) the browser. */
const CLIENT_CODE = [
  'src/components/**',
  'src/contexts/**',
  'src/hooks/**',
  'src/lib/**',
  'src/providers/**',
  'src/utils/**',
  'src/workers/**',
];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    '.next/**',
    'out/**',
    'build/**',
    'desktop/dist/**',
    'desktop/release/**',
    'next-env.d.ts',
    'tests/provider/mock-provider.js',
    'public/sw.js',
    // Git worktrees the tooling creates in-repo. They hold whole checkouts,
    // build output included, and linting one lints this repo a second time —
    // over files that appear and vanish mid-run.
    '.claude/**',
  ]),
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['**/*.{ts,tsx,mts}'],
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'import/no-duplicates': ['error', { 'prefer-inline': true }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: TESTS,
    rules: {
      // Tests are exempt: `jest.mock` calls have to come before the imports they affect.
      'import/first': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    // The browser may know the server's *types* and nothing else. Importing a
    // value from these folders would pull the database client into the bundle.
    files: CLIENT_CODE.map((glob) => `${glob}/*.{ts,tsx}`),
    ignores: TESTS,
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/db/*', '@/controllers/*', '@/server/*', '@/config/auth'],
              allowTypeImports: true,
              message: 'Client code may only import types from server modules.',
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
