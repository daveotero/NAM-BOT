import { buildSync } from 'esbuild'
import { expect, it } from 'vitest'

it('bundles the standalone checker without executing it or loading browser assets', () => {
  const bundle = buildSync({
    entryPoints: ['src/main/colab/testing/live-check.ts'],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], write: false
  })
  expect(bundle.outputFiles[0].text).not.toContain('virtual:colab-page-style')
})
