import tsParser from '@typescript-eslint/parser';

export default [
  {
    files: [
      'src/**/*.{ts,tsx}',
      'tests/**/*.cjs',
      'build/intovo-*.cjs',
      'license-manager/**/*.{ts,tsx,cjs}',
      'resources/tab-extension/worker.js'
    ],
    languageOptions: { parser: tsParser, ecmaVersion: 'latest' },
    rules: {
      'no-async-promise-executor': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-dupe-else-if': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-import-assign': 'error',
      'no-loss-of-precision': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-optional-chaining': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error'
    }
  }
];
