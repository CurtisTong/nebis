/**
 * Client-side interaction script for the offline asset library page.
 *
 * The assembled string is byte-identical to the previous single-module version.
 */
import { buildAssetsClientCore } from './assets-ui-script-core.mjs'
import { ASSETS_CLIENT_TABS } from './assets-ui-script-tabs.mjs'
import { buildAssetsClientBoot } from './assets-ui-script-boot.mjs'

export function buildAssetsClientJs({ iconDataUri, parseTagInputValue, isExpiredOn }) {
  const parts = [
    buildAssetsClientCore({ parseTagInputValue, isExpiredOn }),
    ASSETS_CLIENT_TABS,
    buildAssetsClientBoot({ iconDataUri }),
  ]
  return `\n${parts.join('\n')}\n`
}
