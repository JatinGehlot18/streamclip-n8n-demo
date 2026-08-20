const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const AdmZip = require('adm-zip');

const {
  paths,
  readManifest,
  updateManifest,
  readTesseractMarker,
  writeTesseractMarker,
} = require('./resourcePaths');

const PYTHON_VERSION = '3.12.10';
const PYTHON_ZIP_URL = `https://www.python.org/ftp/python/${PYTHON_VERSION}/python-${PYTHON_VERSION}-embed-amd64.zip`;
const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';
const FFMPEG_ZIP_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const YTDLP_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
const TESSERACT_INSTALLER_URL = 'https://github.com/tesseract-ocr/tesseract/releases/download/5.5.3/tesseract-ocr-w64-setup-5.5.3.20260724.exe';

async function downloadFile(url, destPath, onProgress) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${url}`);
  }
  const total = Number(res.headers.get('content-length')) || 0;
  let received = 0;

  const fileStream = fs.createWriteStream(destPath);
  const nodeStream = Readable.fromWeb(res.body);

  await new Promise((resolve, reject) => {
    nodeStream.on('data', (chunk) => {
      received += chunk.length;
      if (onProgress) onProgress({ received, total });
    });
    nodeStream.on('error', reject);
    fileStream.on('error', reject);
    fileStream.on('finish', resolve);
    nodeStream.pipe(fileStream);
  });
}

function runCommand(exe, args, options = {}) {
  const { timeoutMs, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, ...spawnOptions });
    let stderr = '';
    let settled = false;
    let timer;

    if (timeoutMs) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`${exe} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${exe} exited with code ${code}: ${stderr.slice(-2000)}`));
    });
  });
}

function extractZipTo(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  new AdmZip(zipPath).extractAllTo(destDir, true);
}

function findFileRecursive(dir, filename) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(fullPath, filename);
      if (found) return found;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return fullPath;
    }
  }
  return null;
}

// The embeddable Python's `python3XX._pth` file locks sys.path to exactly what it lists,
// which means the interpreter does NOT auto-add the directory of the script being run —
// unlike a normal Python install. `scripts/run_pipeline.py` (and everything it shells out
// to internally, like `transcribe.py`) does `from common import ...`, a sibling-module
// import that depends on that auto-add. A `.pth` file inside site-packages fixes this for
// every invocation, at the interpreter level: once `import site` runs (already enabled in
// the top-level ._pth), the `site` module scans site-packages for `*.pth` files and adds
// each listed directory to sys.path — that mechanism is unaffected by the ._pth
// restriction, which only governs the *initial* path before `site` runs.
function syncScriptsPath(scriptsDir) {
  const p = paths();
  if (!fs.existsSync(p.sitePackages)) return;
  fs.writeFileSync(path.join(p.sitePackages, 'streamclip.pth'), `${scriptsDir}\n`);
}

function waitForFile(filePath, timeoutMs, intervalMs = 1000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (fs.existsSync(filePath)) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(check, intervalMs);
    };
    check();
  });
}

async function ensurePython(requirementsPath, onProgress) {
  const p = paths();
  if (fs.existsSync(p.pythonExe) && readManifest().pythonReady) {
    onProgress && onProgress({ component: 'python', status: 'ready' });
    return;
  }

  fs.mkdirSync(p.pythonDir, { recursive: true });
  const zipPath = path.join(p.root, '_tmp_python.zip');

  onProgress && onProgress({ component: 'python', status: 'downloading' });
  await downloadFile(PYTHON_ZIP_URL, zipPath, (progress) => {
    onProgress && onProgress({ component: 'python', status: 'downloading', ...progress });
  });

  onProgress && onProgress({ component: 'python', status: 'extracting' });
  extractZipTo(zipPath, p.pythonDir);
  fs.rmSync(zipPath, { force: true });

  const pthFile = fs.readdirSync(p.pythonDir).find((f) => /^python3\d+\._pth$/.test(f));
  if (pthFile) {
    const pthPath = path.join(p.pythonDir, pthFile);
    let contents = fs.readFileSync(pthPath, 'utf-8');
    contents = contents.replace('#import site', 'import site');
    if (!contents.includes('Lib\\site-packages')) {
      contents += '\nLib\\site-packages\n';
    }
    fs.writeFileSync(pthPath, contents);
  }

  onProgress && onProgress({ component: 'python', status: 'bootstrapping-pip' });
  const getPipPath = path.join(p.pythonDir, 'get-pip.py');
  await downloadFile(GET_PIP_URL, getPipPath);
  await runCommand(p.pythonExe, [getPipPath, '--no-warn-script-location'], { cwd: p.pythonDir });

  onProgress && onProgress({ component: 'python', status: 'installing-packages' });
  await runCommand(p.pythonExe, ['-m', 'pip', 'install', '-r', requirementsPath], { cwd: p.pythonDir });

  syncScriptsPath(path.join(path.dirname(requirementsPath), 'scripts'));

  updateManifest({
    pythonReady: true,
    pythonVersion: PYTHON_VERSION,
    pythonFetchedAt: new Date().toISOString(),
  });
  onProgress && onProgress({ component: 'python', status: 'ready' });
}

async function ensureFfmpeg(onProgress) {
  const p = paths();
  if (fs.existsSync(p.ffmpegExe) && fs.existsSync(p.ffprobeExe)) {
    onProgress && onProgress({ component: 'ffmpeg', status: 'ready' });
    return;
  }

  fs.mkdirSync(p.binDir, { recursive: true });
  const zipPath = path.join(p.root, '_tmp_ffmpeg.zip');
  const extractDir = path.join(p.root, '_tmp_ffmpeg_extract');

  onProgress && onProgress({ component: 'ffmpeg', status: 'downloading' });
  await downloadFile(FFMPEG_ZIP_URL, zipPath, (progress) => {
    onProgress && onProgress({ component: 'ffmpeg', status: 'downloading', ...progress });
  });

  onProgress && onProgress({ component: 'ffmpeg', status: 'extracting' });
  extractZipTo(zipPath, extractDir);

  const ffmpegSrc = findFileRecursive(extractDir, 'ffmpeg.exe');
  const ffprobeSrc = findFileRecursive(extractDir, 'ffprobe.exe');
  if (!ffmpegSrc || !ffprobeSrc) {
    throw new Error('ffmpeg.exe/ffprobe.exe not found inside the downloaded archive');
  }
  fs.copyFileSync(ffmpegSrc, p.ffmpegExe);
  fs.copyFileSync(ffprobeSrc, p.ffprobeExe);

  fs.rmSync(zipPath, { force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });

  updateManifest({ ffmpegReady: true, ffmpegFetchedAt: new Date().toISOString() });
  onProgress && onProgress({ component: 'ffmpeg', status: 'ready' });
}

async function ensureYtDlp(onProgress) {
  const p = paths();
  if (fs.existsSync(p.ytDlpExe)) {
    onProgress && onProgress({ component: 'yt-dlp', status: 'ready' });
    return;
  }

  onProgress && onProgress({ component: 'yt-dlp', status: 'downloading' });
  await downloadFile(YTDLP_URL, p.ytDlpExe, (progress) => {
    onProgress && onProgress({ component: 'yt-dlp', status: 'downloading', ...progress });
  });

  updateManifest({ ytDlpFetchedAt: new Date().toISOString() });
  onProgress && onProgress({ component: 'yt-dlp', status: 'ready' });
}

// yt-dlp self-update, run before each pipeline job — this is the actual fix for YouTube's
// bot-detection 403s drifting back over time, not just the one-time initial download above.
function updateYtDlp() {
  const p = paths();
  if (!fs.existsSync(p.ytDlpExe)) return Promise.resolve();
  return runCommand(p.ytDlpExe, ['-U'], { timeoutMs: 20000 }).catch(() => {});
}

async function ensureTesseractInstallerDownloaded(onProgress) {
  const p = paths();
  if (fs.existsSync(p.tesseractInstallerExe)) {
    onProgress && onProgress({ component: 'tesseract', status: 'installer-ready' });
    return;
  }

  fs.mkdirSync(p.tesseractDir, { recursive: true });
  onProgress && onProgress({ component: 'tesseract', status: 'downloading' });
  await downloadFile(TESSERACT_INSTALLER_URL, p.tesseractInstallerExe, (progress) => {
    onProgress && onProgress({ component: 'tesseract', status: 'downloading', ...progress });
  });
  onProgress && onProgress({ component: 'tesseract', status: 'installer-ready' });
}

// Explicit, user-triggered: runs the (already downloaded) installer silently. Still shows
// one UAC prompt since it writes to Program Files — that's why this is separate from the
// fully-automatic ensure* functions above.
async function installTesseract(onProgress) {
  const p = paths();
  await ensureTesseractInstallerDownloaded(onProgress);

  onProgress && onProgress({ component: 'tesseract', status: 'installing' });
  await runCommand(p.tesseractInstallerExe, ['/S'], {});

  const exePath = path.join(p.defaultTesseractInstallDir, 'tesseract.exe');
  const found = await waitForFile(exePath, 20000);
  if (!found) {
    throw new Error(`Tesseract installer finished but ${exePath} wasn't found — the install may have been cancelled.`);
  }

  writeTesseractMarker({ installDir: p.defaultTesseractInstallDir, installedAt: new Date().toISOString() });
  onProgress && onProgress({ component: 'tesseract', status: 'ready' });
}

function checkResourcesReady() {
  const p = paths();
  const manifest = readManifest();
  const marker = readTesseractMarker();
  const tesseractExe = path.join(
    (marker && marker.installDir) || p.defaultTesseractInstallDir,
    'tesseract.exe',
  );

  const status = {
    python: fs.existsSync(p.pythonExe) && !!manifest.pythonReady,
    ffmpeg: fs.existsSync(p.ffmpegExe) && fs.existsSync(p.ffprobeExe),
    ytDlp: fs.existsSync(p.ytDlpExe),
    tesseract: fs.existsSync(tesseractExe),
  };
  status.allReady = status.python && status.ffmpeg && status.ytDlp && status.tesseract;
  return status;
}

async function runAutoSetup(requirementsPath, onProgress) {
  await ensurePython(requirementsPath, onProgress);
  await ensureFfmpeg(onProgress);
  await ensureYtDlp(onProgress);
  await ensureTesseractInstallerDownloaded(onProgress);
}

module.exports = {
  checkResourcesReady,
  runAutoSetup,
  installTesseract,
  updateYtDlp,
  syncScriptsPath,
};
