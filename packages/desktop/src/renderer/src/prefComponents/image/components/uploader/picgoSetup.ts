// Keep the command pinned and independent of user-entered paths and settings.
// Folira displays these strings, never executes them.
export const coreSetup = (platform: string) => {
  const windows = platform === 'win32'
  const prefix = '$HOME/.folira/picgo-core'
  const executable = prefix + '/node_modules/.bin/' + (windows ? 'picgo.cmd' : 'picgo')
  const run = (windows ? '& ' : '') + '"' + executable + '"'
  return {
    shell: windows ? 'PowerShell' : 'Terminal',
    locate: windows ? 'Get-Command picgo.cmd,picgo.exe,picgo.bat -All -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source' : 'command -v picgo',
    install: (windows ? 'npm.cmd' : 'npm') + ' install --prefix "' + prefix + '" --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org picgo@3.2.0',
    executable: windows ? executable.replace('$HOME', '%USERPROFILE%').replaceAll('/', '\\') : executable.replace('$HOME', '~'),
    configure: run + ' set uploader',
    inspect: run + ' get uploader --format json'
  }
}

// A successful test can return a signed URL. Do not show its credentials
// in a shared screenshot of Preferences. The inserted document link is intact.
export const testUrlLabel = (value: string) => {
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol)) return ''
    return url.origin + url.pathname
  } catch {
    return ''
  }
}
