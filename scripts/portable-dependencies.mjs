const platformDirectories = new Map([
  ['@vscode/ripgrep-universal', 'bin'],
  ['foundry-local-sdk', 'prebuilds'],
]);
const platformBinary = /^(?:darwin|linux|win32)-(?:arm|arm64|ia32|ppc64|riscv64|s390x|x64)$/;
const ignoredDirectories = new Set(['node_modules', '.git', 'obj', 'obj.target', '.deps']);
const ignoredBuildFile = /\.(?:map|pdb|iobj|ipdb|obj|lib|exp|ilk|a|o|tlog)$/i;

export function includePortableDependencyFile(packageName, path, platform) {
  const parts = path.split('/');
  if (parts.some(part => ignoredDirectories.has(part)) || ignoredBuildFile.test(path)) return false;

  const [directory, binaryPlatform] = parts;
  if (directory === platformDirectories.get(packageName) && platformBinary.test(binaryPlatform)) {
    return binaryPlatform === platform;
  }
  if (packageName === '@vscode/sqlite3') {
    return directory !== 'deps' && directory !== 'src' && path !== 'binding.gyp';
  }
  return true;
}
