import ts from 'typescript-eslint'
import next from '@next/eslint-plugin-next'
export default ts.config(
  { ignores: ['**/.next/**', '**/dist/**', '**/.expo/**', '**/next-env.d.ts', '**/node_modules/**'] },
  ...ts.configs.recommended,
  {
    files: ['apps/mobile/{metro,tailwind}.config.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    plugins: { '@next/next': next },
    settings: { next: { rootDir: new URL('./apps/web/', import.meta.url).pathname } },
  },
  {
    files: ['**/*.tsx'],
    rules: { ...next.configs.recommended.rules, ...next.configs['core-web-vitals'].rules },
  },
)
