import { defineProject, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config.ts'

export default mergeConfig(
  viteConfig,
  defineProject({
    test: {
      name: 'web',
      include: ['src/**/*.test.ts'],
      // Component tests that click, type or move focus run in a DOM: they start with
      // `// @vitest-environment happy-dom` and mount with src/test/mount.ts.
      environment: 'node',
      // tokens.test.ts reads tokens.css as text to check contrast.
      css: { include: [/tokens\.css/] },
    },
  }),
)
