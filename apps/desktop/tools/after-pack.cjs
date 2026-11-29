/*
 * electron-builder leaves node_modules out of extraResources whatever the filter, so the server's
 * (its native modules, the Claude CLI, npm) is copied in here, after packing and before signing.
 */
const { cpSync } = require('node:fs')
const { join } = require('node:path')

exports.default = async function afterPack(context) {
  const resources = context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
  const from = join(__dirname, '..', 'build', 'resources', 'server', 'node_modules')
  cpSync(from, join(resources, 'server', 'node_modules'), { recursive: true, verbatimSymlinks: true })
  console.log(`  • copied the server's node_modules into ${resources}`)
}
