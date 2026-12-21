import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildSync } from 'esbuild'
import type { Plugin } from 'vite'

/** The one-shot browser response cannot depend on another request for CSS or fonts. */
export function colabPagePlugin(): Plugin {
  const id = 'virtual:colab-page-style'
  return {
    name: 'colab-page-style',
    resolveId(source: string): string | undefined { return source === id ? `\0${id}` : undefined },
    load(source: string): string | undefined {
      if (source !== `\0${id}`) return undefined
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
