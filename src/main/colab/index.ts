// Colab remote training: the one entry point the app uses. Everything Electron-specific
// (opening the browser, encrypted token storage, the userData state file) comes in as deps.
import log from 'electron-log/main'
import type { ColabTrainingService, ColabTrainingServiceDeps } from '../types/colab'
import { ColabAuthManager } from './auth-manager'
import { ColabApiClient } from './colab-api'
import { systemClock, TransportFactory } from './engine-types'
import { JupyterRuntimeClient, RuntimeConnectionProvider } from './jupyter-transport'
import { ColabSessionEngine } from './session-engine'

export { effectiveKeepWarmMinutes } from './session-policy'
export { ColabSessionEngine } from './session-engine'

export function createColabTrainingService(deps: ColabTrainingServiceDeps): ColabTrainingService {
  const logger = deps.logger ?? log
  const auth = new ColabAuthManager({
    oauthClient: deps.oauthClient,
    tokenStore: deps.tokenStore,
    openExternal: deps.openExternal,
    logger,
    clock: systemClock
  })
  const api = new ColabApiClient(() => auth.getAccessToken())
  const createTransport: TransportFactory = (runtime) => {
    if (!runtime.connectionInfo) {
      throw new Error('Colab runtime has no connection info')
    }
    return new JupyterRuntimeClient(new RuntimeConnectionProvider(api, runtime.name, runtime.connectionInfo))
  }
  return new ColabSessionEngine({
    auth,
    api,
    createTransport,
    stateStore: deps.stateStore,
    clock: systemClock,
    logger,
    settings: deps.settings
  })
}
