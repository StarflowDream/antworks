import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests. Every test writes Honeykeep to a temporary DB.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] }, test: {
  include: ['tests/**/*.spec.{ts,tsx}'], setupFiles: ['tests/fixtures/honeykeep-env.ts'],
} })
