const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function resourcesRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'streamclip-resources');
  }
  return path.join(__dirname, '..', '..', 'resources');
}

function paths() {
  const root = resourcesRoot();
  const pythonDir = path.join(root, 'python');
  const sitePackages = path.join(pythonDir, 'Lib', 'site-packages');
  const tesseractDir = path.join(root, 'tesseract');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

  return {
    root,
    pythonDir,
    pythonExe: path.join(pythonDir, 'python.exe'),
    sitePackages,
    nvidiaCublasBin: path.join(sitePackages, 'nvidia', 'cublas', 'bin'),
    nvidiaCudnnBin: path.join(sitePackages, 'nvidia', 'cudnn', 'bin'),
    binDir: path.join(root, 'bin'),
    ffmpegExe: path.join(root, 'bin', 'ffmpeg.exe'),
    ffprobeExe: path.join(root, 'bin', 'ffprobe.exe'),
    ytDlpDir: path.join(root, 'yt-dlp'),
    ytDlpExe: path.join(root, 'yt-dlp', 'yt-dlp.exe'),
    tesseractDir,
    tesseractInstallerExe: path.join(tesseractDir, 'tesseract-installer.exe'),
    tesseractMarkerPath: path.join(tesseractDir, 'install-marker.json'),
    defaultTesseractInstallDir: path.join(programFiles, 'Tesseract-OCR'),
    manifestPath: path.join(root, 'manifest.json'),
  };
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    return null;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function readManifest() {
  return readJson(paths().manifestPath) || {};
}

function updateManifest(partial) {
  const merged = { ...readManifest(), ...partial };
  writeJson(paths().manifestPath, merged);
  return merged;
}

function readTesseractMarker() {
  return readJson(paths().tesseractMarkerPath);
}

function writeTesseractMarker(data) {
  writeJson(paths().tesseractMarkerPath, data);
}

function tesseractInstallDir() {
  const marker = readTesseractMarker();
  return (marker && marker.installDir) || paths().defaultTesseractInstallDir;
}

module.exports = {
  resourcesRoot,
  paths,
  readManifest,
  updateManifest,
  readTesseractMarker,
  writeTesseractMarker,
  tesseractInstallDir,
};
