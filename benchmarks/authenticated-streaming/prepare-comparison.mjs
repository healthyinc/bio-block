import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import ts from 'typescript';

const revision = 'd10a950a30fecd7830bb32adb3ed9a05ef7acc31';
const source = execFileSync(
  'git',
  ['show', `${revision}:nextjs-frontend/lib/streamingEncryption.ts`],
  { encoding: 'utf8' }
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
  },
});
await writeFile(
  new URL('./build/legacy-browser.js', import.meta.url),
  `
(() => {
  const exports = {};
  const require = () => window.CryptoJS;
  const process = { env: { NEXT_PUBLIC_ENCRYPTION_KEY: crypto.randomUUID() } };
  ${outputText}
  window.LegacyStreamingEncryption = exports.default;
})();
`
);
