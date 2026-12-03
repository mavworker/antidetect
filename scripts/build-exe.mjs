import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUILD_DIR = path.join(ROOT, '.build');
const DIST_DIR = path.join(ROOT, 'dist');
const EXE_OUT = path.join(DIST_DIR, 'AntiDetectStudio.exe');

fs.mkdirSync(BUILD_DIR, { recursive: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

const runtimeJs = fs.readFileSync(path.join(ROOT, 'src', 'inject', 'runtime.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'index.html'), 'utf8');
const syncCaPath = path.join(ROOT, 'src', 'sync-ca.pem');
const syncCaPem = fs.existsSync(syncCaPath) ? fs.readFileSync(syncCaPath, 'utf8') : null;

const inlineAssetsPlugin = {
  name: 'inline-assets',
  setup(build) {
    build.onLoad({ filter: /assets\.mjs$/ }, () => ({
      contents: `
        export const getRuntimeJs = () => ${JSON.stringify(runtimeJs)};
        export const getIndexHtml = () => ${JSON.stringify(indexHtml)};
        export const getSyncCaPem = () => ${JSON.stringify(syncCaPem)};
      `,
      loader: 'js',
    }));
  },
};

const entryPath = path.join(BUILD_DIR, 'sea-entry.mjs');
fs.writeFileSync(
  entryPath,
  `import { runCliAndExit } from '../src/cli.mjs';\nrunCliAndExit(process.argv.slice(2));\n`,
  'utf8'
);

const bundlePath = path.join(BUILD_DIR, 'bundle.cjs');
await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: bundlePath,
  plugins: [inlineAssetsPlugin],
  external: ['../test/*'],
  logLevel: 'info',
});

const seaConfigPath = path.join(BUILD_DIR, 'sea-config.json');
const blobPath = path.join(BUILD_DIR, 'sea-prep.blob');
fs.writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2
  ),
  'utf8'
);

console.log('1/3 Generating SEA blob...');
execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

console.log('2/3 Copying node binary...');
fs.copyFileSync(process.execPath, EXE_OUT);

console.log('3/3 Injecting SEA blob with postject...');
const postjectCli = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
execFileSync(
  process.execPath,
  [
    postjectCli,
    EXE_OUT,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ],
  { stdio: 'inherit' }
);

// Switch PE OptionalHeader.Subsystem from IMAGE_SUBSYSTEM_WINDOWS_CUI (3) to
// IMAGE_SUBSYSTEM_WINDOWS_GUI (2) so double-clicking AntiDetectStudio.exe
// opens ONLY the GUI window without a black console window.
{
  const fd = fs.openSync(EXE_OUT, 'r+');
  try {
    const hdr = Buffer.alloc(64);
    fs.readSync(fd, hdr, 0, 64, 0);
    const peOff = hdr.readUInt32LE(0x3c);
    const subBuf = Buffer.alloc(2);
    fs.readSync(fd, subBuf, 0, 2, peOff + 0x5c);
    if (subBuf.readUInt16LE(0) === 3) {
      subBuf.writeUInt16LE(2, 0);
      fs.writeSync(fd, subBuf, 0, 2, peOff + 0x5c);
      console.log('4/4 Switched PE subsystem to WINDOWS_GUI (no console window)');
    }
  } finally {
    fs.closeSync(fd);
  }
}

const stat = fs.statSync(EXE_OUT);
try {
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
} catch {
  /* ignore */
}
console.log(`\n✓ Built: ${EXE_OUT} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
