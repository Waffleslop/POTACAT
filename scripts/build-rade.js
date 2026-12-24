#!/usr/bin/env node
/**
 * Build script for rade_native (FreeDV's RADE V1 and V2).
 *
 * Two steps: CMake builds RADE and the Opus it uses as static libraries from
 * the vendored sources (lib/rade_native/CMakeLists.txt, VENDORED.md) into
 * lib/rade_native/rade_lib/, then node-gyp builds the addon on them. The
 * libraries are kept, and rebuilt when a source or the target arch changes.
 *
 * Works on Windows, macOS, and Linux.
 * Requirements: C compiler (MSVC/gcc/clang), CMake, node-gyp. On Windows the
 * CMake that comes with Visual Studio Build Tools is found by itself.
 */

const { execSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', 'lib', 'rade_native');

// --arch=x64|arm64: the target, passed through to node-gyp and, on macOS, to
// CMake (the x64 DMG may be built on an Apple Silicon host; both halves must
// be the same arch or the link fails or the addon will not load on an Intel
// Mac). Same flag build-natives.js passes to node-gyp.
const ARCH = (process.argv.find((a) => a.startsWith('--arch=')) || '').slice(7) || os.arch();
const MAC_ARCH = { x64: 'x86_64', arm64: 'arm64' }[ARCH];
const WIN_ARCH = { x64: 'x64', arm64: 'ARM64' }[ARCH];
const BUILD_DIR = path.join(ROOT, 'rade_build_tmp');
const LIB_DIR = path.join(ROOT, 'rade_lib');
const LIB_FILES = process.platform === 'win32' ? ['rade.lib', 'opus.lib'] : ['librade.a', 'libopus.a'];
const STAMP = path.join(LIB_DIR, 'stamp');

function run(file, args, opts = {}) {
  console.log(`  $ ${file} ${args.join(' ')}`);
  execFileSync(file, args, { stdio: 'inherit', ...opts });
}

function works(file) {
  try { execFileSync(file, ['--version'], { stdio: 'pipe' }); return true; } catch { return false; }
}

// CMake on the PATH. On Windows first the one Visual Studio brings along: one
// on the PATH may be MinGW's, which does not build with Visual Studio by default.
function findCmake() {
  if (process.platform !== 'win32') return works('cmake') ? 'cmake' : null;
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [path.join(pf, 'CMake', 'bin', 'cmake.exe')];
  try {
    const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    const out = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' });
    for (const dir of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      candidates.unshift(path.join(dir, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'CMake', 'bin', 'cmake.exe'));
    }
  } catch { /* no Visual Studio installer: the candidates above are all there is */ }
  return candidates.find((c) => fs.existsSync(c) && works(c)) || (works('cmake') ? 'cmake' : null);
}

// The target arch and every source the libraries are built from.
function sourceStamp() {
  const hash = crypto.createHash('sha256');
  const add = (p) => {
    if (fs.statSync(p).isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) add(path.join(p, name));
    } else {
      hash.update(path.relative(ROOT, p).split(path.sep).join('/') + '\0');
      hash.update(fs.readFileSync(p));
    }
  };
  for (const p of ['CMakeLists.txt', 'opus_src', 'rade_src']) add(path.join(ROOT, p));
  return `${process.platform} ${ARCH} ${hash.digest('hex')}`;
}

function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const hit = findFile(p, name); if (hit) return hit; }
    else if (e.name === name) return p;
  }
  return null;
}

function buildLibraries() {
  const stamp = sourceStamp();
  const have = LIB_FILES.every((f) => fs.existsSync(path.join(LIB_DIR, f)));
  if (have && fs.existsSync(STAMP) && fs.readFileSync(STAMP, 'utf8').trim() === stamp) {
    console.log(`[build-rade] RADE and Opus libraries are up to date: ${LIB_DIR}`);
    return;
  }

  const cmake = findCmake();
  if (!cmake) {
    console.error('[build-rade] CMake not found. Install it:');
    console.error('  macOS:  brew install cmake');
    console.error('  Linux:  sudo apt install cmake  (or dnf/pacman)');
    console.error('  Windows: add "C++ CMake tools" in the Visual Studio Installer, or cmake.org');
    process.exit(1);
  }

  console.log(`[build-rade] Building RADE and Opus from source for ${process.platform} ${ARCH}...`);
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.rmSync(LIB_DIR, { recursive: true, force: true });

  if (process.platform === 'win32') delete process.env.CMAKE_GENERATOR; // -A below is for Visual Studio, the default
  const args = ['-S', ROOT, '-B', BUILD_DIR, '-DCMAKE_BUILD_TYPE=Release'];
  if (process.platform === 'win32') args.push('-A', WIN_ARCH);
  if (process.platform === 'darwin' && MAC_ARCH) args.push(`-DCMAKE_OSX_ARCHITECTURES=${MAC_ARCH}`);
  run(cmake, args);
  run(cmake, ['--build', BUILD_DIR, '--config', 'Release', '--target', 'rade', 'opus', '--parallel', String(Math.max(2, os.cpus().length - 1))]);

  fs.mkdirSync(LIB_DIR, { recursive: true });
  for (const f of LIB_FILES) {
    const built = findFile(BUILD_DIR, f);
    if (!built) {
      console.error(`[build-rade] ${f} was not built in ${BUILD_DIR}`);
      process.exit(1);
    }
    fs.copyFileSync(built, path.join(LIB_DIR, f));
  }
  fs.writeFileSync(STAMP, `${stamp}\n`);
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  console.log(`[build-rade] RADE and Opus libraries built: ${LIB_DIR}`);
}

function buildAddon() {
  console.log('[build-rade] Building rade_native addon...');
  execSync(`npx node-gyp rebuild --arch=${ARCH}`, { cwd: ROOT, stdio: 'inherit' });
  console.log('[build-rade] rade_native build complete!');
}

// --- Main ---
console.log('[build-rade] RADE V1 and V2 native addon build');
console.log(`  Platform: ${process.platform} ${os.arch()} (target ${ARCH})`);
console.log(`  Node: ${process.version}`);

try {
  buildLibraries();
  buildAddon();
} catch (err) {
  console.error('[build-rade] Build failed:', err.message);
  process.exit(1);
}
