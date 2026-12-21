// Build-time values electron-vite exposes to the main process (MAIN_VITE_* prefix).
// See colab-oauth-client.ts for what fills them.
interface ImportMetaEnv {
  readonly MAIN_VITE_COLAB_OAUTH_CLIENT_ID?: string
  readonly MAIN_VITE_COLAB_OAUTH_CLIENT_SECRET?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
