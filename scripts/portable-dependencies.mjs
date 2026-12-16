const platformBinary = /^(?:darwin|linux|win32)-(?:arm|arm64|ia32|ppc64|riscv64|s390x|x64)$/;
const ignoredDirectories = new Set([
  'node_modules', '.git', 'obj', 'obj.target', '.deps',
  'test', 'tests', '__tests__', 'example', 'examples', 'docs',
]);
const ignoredBuildFile = /\.(?:map|pdb|iobj|ipdb|obj|lib|exp|ilk|a|o|tlog)$/i;
const developmentSource = /\.(?:[cm]?ts|tsx|c|cc|cpp|h|hpp|gyp|gypi)$/i;
const developmentDoc = /^(?:readme|changelog|history|contributing|support|code_of_conduct)\.(?:md|markdown)$/i;
const noticeFile = /^(?:licen[cs]es?|notices?|copying|copyright|third[-_ ]?party|authors|patents)(?:[._ -]|$)/i;
// Keep the grammars shipped by the pinned Code-OSS desktop build.
const treeSitterGrammars = new Set(['typescript', 'regex', 'ini', 'css', 'powershell', 'bash']);

export function includePortableDependency(packageName) {
  return !/^(?:@github\/copilot(?:-sdk)?(?:-|$)|@koromix\/koffi-)/.test(packageName)
    && !['foundry-local-sdk', '@anthropic-ai/sdk', 'koffi'].includes(packageName);
}

export function includePortableDependencyFile(packageName, path, platform) {
  const parts = path.split('/');
  const name = parts.at(-1);
  if (noticeFile.test(name)) return true;
  if (parts.some(part => ignoredDirectories.has(part))
    || ignoredBuildFile.test(name) || developmentSource.test(name) || developmentDoc.test(name)) return false;

  const [directory, binaryPlatform] = parts;
  if (packageName === '@vscode/ripgrep-universal' && directory === 'bin' && platformBinary.test(binaryPlatform)) {
    return binaryPlatform === platform;
  }
  if (packageName === '@vscode/sqlite3') {
    return directory !== 'deps' && directory !== 'src';
  }
  if (packageName === '@vscode/tree-sitter-wasm' && directory === 'wasm') {
    const grammar = /^tree-sitter-(.+)\.wasm$/.exec(name);
    if (grammar) return treeSitterGrammars.has(grammar[1]);
  }
  return true;
}

export function includePortableBundleFile(path) {
  if (path.endsWith('.map') || path === 'nls.metadata.json') return false;
  const disabled = [
    'vs/sessions',
    'vs/platform/agentHost',
    'vs/platform/localTranscription/node',
    'vs/workbench/contrib/welcomeOnboarding',
  ];
  return !disabled.some(directory => path === directory || path.startsWith(directory + '/'));
}
