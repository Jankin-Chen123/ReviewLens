import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.venv/**',
      '**/.cache/**',
      'output/playwright/**',
      'data/local/**',
      'tmp/**',
      '.playwright-cli/**',
    ],
  },
  ...tseslint.configs.recommended,
);
