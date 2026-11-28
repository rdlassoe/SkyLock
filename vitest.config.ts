import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Los tests usan el código fuente de shared, sin depender de un build previo.
    alias: { '@skylock/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)) },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'tests/unit/**/*.test.ts'],
    environment: 'node',
    // Determinismo (§10): nada de dependencias de tiempo real en unit tests.
    testTimeout: 5000,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/index.ts'],
      reportsDirectory: 'artifacts/coverage',
      reporter: ['text-summary', 'json-summary', 'html'],
      // Medido el 2026-11-28: dominio 87–96 % de líneas; total 53.8 % (la infraestructura se valida
      // con los checkpoints contra el stack real, no con tests unitarios). El umbral protege el dominio.
      thresholds: {
        'packages/*/src/domain/**': { lines: 85, functions: 75, branches: 75 },
      },
    },
  },
});
