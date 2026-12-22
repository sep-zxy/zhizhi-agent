const excludedDirectories = new Set([
  '.aws', '.azure', '.bundle', '.cache', '.docker', '.git', '.git-crypt', '.gnupg', '.gradle', '.kube',
  '.next', '.nuxt', '.output', '.pnpm-store', '.ssh', '.svelte-kit', '.terraform', '.tox', '.turbo',
  '.venv', '.yarn', '__pycache__', 'bower_components', 'build', 'coverage', 'deps', 'dist',
  'node_modules', 'out', 'target', 'third_party', 'vendor', 'venv',
])
const excludedNames = new Set([
  '.authinfo', '.dockercfg', '.dockerconfigjson', '.envrc', '.gitattributes', '.gitconfig', '.git-credentials',
  '.gitmodules', '.htpasswd', '.lfsconfig', '.netrc', '.npmrc', '.pgpass', '.pypirc', 'go.sum',
  'local.settings.json', 'npm-shrinkwrap.json', 'package.resolved', 'settings.local.json',
])
const credentials = /(?:^|[._-])(?:secrets?|credentials?|creds?|passwords?|tokens?|private[._-]?keys?|service[._-]?accounts?)(?:$|[._-])/
const sensitiveExtension = /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|tfvars|tfstate)(?:$|\.)/
const generatedFile = /(?:[.-]lock(?:$|\.)|\.lockb$|\.lockfile$|\.min\.(?:js|css)$|\.map$)/
const binaryExtensions = new Set([
  '7z', 'a', 'avi', 'bin', 'bmp', 'class', 'dat', 'dll', 'dylib', 'exe', 'gif', 'gz', 'ico', 'jar',
  'jpeg', 'jpg', 'mov', 'mp3', 'mp4', 'o', 'otf', 'pdf', 'png', 'so', 'tar', 'ttf', 'wasm', 'wav',
  'webm', 'webp', 'woff', 'woff2', 'xz', 'zip',
])

export function hasKnownBinaryExtension(path: string): boolean {
  const dot = path.lastIndexOf('.')
  return dot !== -1 && binaryExtensions.has(path.slice(dot + 1).toLowerCase())
}

export function includePath(path: string): boolean {
  // Only well-formed relative paths. U+FFFD includes undecodable UTF-8 from Git's raw output.
  if (/[\\:�]/.test(path)) {
    return false
  }
  return path.split('/').every((part) => {
    const name = part.normalize('NFKC').toLowerCase().trim().replace(/\.+$/, '')
    return name !== '' && !/[\\/:]/.test(name)
      && !excludedDirectories.has(name) && !excludedNames.has(name)
      && !/(?:^|\.)env(?:$|[._-])/.test(name) && !/^id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])/.test(name)
      && !credentials.test(name) && !sensitiveExtension.test(name) && !generatedFile.test(name)
  })
}

export function isRegularMode(mode: string): boolean {
  return mode === '100644' || mode === '100755'
}
