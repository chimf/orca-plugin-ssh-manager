import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

mkdirSync(path.join(rootDir, 'dist'), { recursive: true })
mkdirSync(path.join(rootDir, 'panel'), { recursive: true })

// ssh2 optionally tries to require 'cpu-features' and native sshcrypto.node bindings.
// Stubbing them ensures pure-JS crypto works cleanly with zero native addons or node_modules.
const optionalNativeStubPlugin = {
  name: 'ssh2-optional-native-stubs',
  setup(build) {
    build.onResolve({ filter: /^(cpu-features|.*\.node)$/ }, (args) => ({
      path: args.path,
      namespace: 'optional-native-stub'
    }))
    build.onLoad({ filter: /.*/, namespace: 'optional-native-stub' }, (args) => ({
      contents: `throw new Error("Optional native addon ${args.path} is not bundled; using pure-JS fallback.");`,
      loader: 'js'
    }))
  }
}

const nodeBanner =
  'import { createRequire as __sshMgrCreateRequire } from "node:module"; const require = __sshMgrCreateRequire(import.meta.url); import { fileURLToPath as __sshMgrFileURLToPath } from "node:url"; const __filename = __sshMgrFileURLToPath(import.meta.url); const __dirname = __sshMgrFileURLToPath(new URL(".", import.meta.url));'

// 1. Bundle standalone pure-ESM ssh2 runtime for worker & orca plugin test (zero node_modules required)
await esbuild.build({
  stdin: {
    contents: `import ssh2 from 'ssh2'; export const Client = ssh2.Client; export const Server = ssh2.Server; export const utils = ssh2.utils; export default ssh2;`,
    resolveDir: rootDir,
    loader: 'js'
  },
  outfile: path.join(rootDir, 'dist/ssh2-runtime.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  sourcemap: false,
  plugins: [optionalNativeStubPlugin],
  banner: { js: nodeBanner }
})

writeFileSync(
  path.join(rootDir, 'dist/ssh2-runtime.d.mts'),
  `export { Client, Server, utils } from 'ssh2'\nexport type { ClientChannel, ConnectConfig, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'\n`,
  'utf8'
)

// 2. Bundle trusted-worker (Node ESM)
const workerSsh2AliasPlugin = {
  name: 'worker-ssh2-alias',
  setup(build) {
    build.onResolve({ filter: /ssh2-runtime\.mjs$/ }, () => ({
      path: path.join(rootDir, 'node_modules/ssh2/lib/index.js')
    }))
  }
}

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/worker/index.ts')],
  outfile: path.join(rootDir, 'dist/worker.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  sourcemap: false,
  plugins: [workerSsh2AliasPlugin, optionalNativeStubPlugin],
  banner: { js: nodeBanner },
  external: ['orca', 'orca/*']
})

// 3. Bundle HTML Panel Browser App (includes @xterm/xterm + @xterm/addon-fit locally, zero CDN)
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/panel/main.ts')],
  outfile: path.join(rootDir, 'panel/app.js'),
  bundle: true,
  platform: 'browser',
  target: ['es2022'],
  format: 'esm',
  minify: true,
  sourcemap: false
})

// 4. Copy @xterm/xterm local stylesheet into panel/xterm.css
const xtermCssSrc = path.join(rootDir, 'node_modules/@xterm/xterm/css/xterm.css')
copyFileSync(xtermCssSrc, path.join(rootDir, 'panel/xterm.css'))

const ssh2Bytes = statSync(path.join(rootDir, 'dist/ssh2-runtime.mjs')).size
const workerBytes = statSync(path.join(rootDir, 'dist/worker.mjs')).size
const panelBytes = statSync(path.join(rootDir, 'panel/app.js')).size
const xtermCssBytes = statSync(path.join(rootDir, 'panel/xterm.css')).size
console.log(
  `[ssh-manager] Built dist/ssh2-runtime.mjs (${(ssh2Bytes / 1024).toFixed(1)} KiB), ` +
    `dist/worker.mjs (${(workerBytes / 1024).toFixed(1)} KiB), ` +
    `panel/app.js (${(panelBytes / 1024).toFixed(1)} KiB), ` +
    `panel/xterm.css (${(xtermCssBytes / 1024).toFixed(1)} KiB)`
)
