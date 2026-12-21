import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildSync } from 'esbuild'
import type { Plugin } from 'vite'

/** The one-shot browser response cannot depend on another request for CSS or fonts. */
export function colabPagePlugin(): Plugin {
  const id = resolve('src/main/colab/colab-page-style.ts')
  return {
    name: 'colab-page-style',
    enforce: 'pre',
    load(source: string): string | undefined {
      if (resolve(source) !== id) return undefined
      const result = buildSync({
        entryPoints: [resolve('src/main/colab/sign-in.css')],
        bundle: true, write: false, minify: true, metafile: true,
        loader: { '.woff2': 'dataurl' }
      })
      for (const input of Object.keys(result.metafile.inputs)) this.addWatchFile(resolve(input))
      const license = readFileSync(resolve('node_modules/@fontsource/vt323/LICENSE'), 'utf8')
      return `export default ${JSON.stringify(`${result.outputFiles[0].text}\n/* ${license} */`)}`
    }
  }
}
