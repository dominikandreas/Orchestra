import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  { ignores: ['dist/**', 'node_modules/**', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      // Enforced by tsc --build (noUnusedLocals / noUnusedParameters); ESLint flags unused catch bindings.
      '@typescript-eslint/no-unused-vars': 'off',
      // Codebase intentionally uses `any` across Row / TypeBox / Pi adapter boundaries (deferred).
      '@typescript-eslint/no-explicit-any': 'off',
      // Deliberate empty catch blocks for best-effort cleanup and ANSI/control-char stripping regexes.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
      // Warn-only for pre-existing patterns to avoid M3/server behavior churn in Phase 3B.
      'preserve-caught-error': 'off',
      'no-unsafe-finally': 'warn',
      'no-useless-assignment': 'warn',
      'prefer-const': 'warn'
    }
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn'
    }
  }
];
