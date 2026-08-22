export const STAGES = [
  { key: 'download', label: 'Download' },
  { key: 'transcribe', label: 'Transcribe' },
  { key: 'score', label: 'Score' },
  { key: 'select', label: 'Select' },
  { key: 'render', label: 'Render' },
  { key: 'notify', label: 'Notify' },
];

export const SETTINGS_FIELDS = [
  'pipelineDir', 'discordWebhookUrl', 'ollamaHost', 'ollamaModel',
  'whisperModel', 'whisperDevice', 'scoreWindowSec', 'ocrIntervalSec',
  'highlightCount', 'highlightPadSec', 'audioWeight', 'ocrWeight', 'renderEncoder',
];

export const AUDIO_EVENT_NAMES = new Set(['loudness-peak']);

export const WIZARD_STEPS = ['orientation', 'length', 'ordering', 'export'];

// Must match scripts/edl.py's EFFECT_CATALOG — the only effect names render_montage.py's
// effects_filters.py actually knows how to render (see that module's docstring for why
// Powder's full 11-effect list isn't all here).
export const EFFECT_CATALOG = ['grayscale', 'saturation', 'shake', 'flash', 'zoom_in'];

// `key` matches checkResourcesReady()'s field names; `progressKey` matches the
// `component` string setup.js sends over setup:progress — they differ for yt-dlp.
export const SETUP_COMPONENTS = [
  { key: 'python', progressKey: 'python', label: 'Python + packages' },
  { key: 'ffmpeg', progressKey: 'ffmpeg', label: 'ffmpeg' },
  { key: 'ytDlp', progressKey: 'yt-dlp', label: 'yt-dlp' },
  { key: 'tesseract', progressKey: 'tesseract', label: 'Tesseract (OCR)' },
];

// Trim floor so a clip can't be dragged to zero/negative length in the Editor timeline.
export const EDITOR_MIN_SECTION_SEC = 0.2;
