/**
 * Client-side interaction script for the offline asset library page.
 *
 * The assembled string is byte-identical to the previous single-module version.
 */
import { buildAssetsClientCore } from './assets-ui-script-core.js'
import { ASSETS_CLIENT_TABS } from './assets-ui-script-tabs.js'
import { buildAssetsClientBoot } from './assets-ui-script-boot.js'
import type { AssetsClientCoreDeps } from './assets-ui-script-core.js'
import type { AssetsClientBootDeps } from './assets-ui-script-boot.js'

export type AssetsClientJsDeps = AssetsClientCoreDeps & AssetsClientBootDeps

export function buildAssetsClientJs({ iconDataUri, parseTagInputValue, isExpiredOn }: AssetsClientJsDeps) {
  const parts = [
    buildAssetsClientCore({ parseTagInputValue, isExpiredOn }),
    ASSETS_CLIENT_TABS,
    buildAssetsClientBoot({ iconDataUri }),
  ]
  return `\n${parts.join('\n')}\n`
}
