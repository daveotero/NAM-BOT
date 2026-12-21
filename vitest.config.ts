import { trainingReportPlugin } from './build/training-report-plugin'
import { colabPagePlugin } from './build/colab-page-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [trainingReportPlugin(), colabPagePlugin()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
