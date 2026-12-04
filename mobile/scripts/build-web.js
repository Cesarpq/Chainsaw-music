// Builds mobile/www from the desktop renderer (../src) plus the Android pieces:
// the chainsawAPI bridge (replaces Electron's preload) and the mobile stylesheet.
// The desktop files are copied as they are; only index.html gets the extra tags.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, '..', 'src');
const web = path.join(root, 'web');
const out = path.join(root, 'www');

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
fs.cpSync(web, out, { recursive: true });

const indexFile = path.join(out, 'index.html');
let html = fs.readFileSync(indexFile, 'utf8');

const css = '  <link rel="stylesheet" href="styles/mobile.css">\n</head>';
// mobile-ui.js adds the phone navigation (menu drawer, bottom tabs, player sheet) and
// mobile-screens.js the screen extras (home tiles, search categories, cover colors).
// native-audio.js takes the place of audio.js: the music plays in the native player
// (PlaybackService) instead of the WebView, behind the same AudioEngine interface.
const bridge = '  <script src="js/android-bridge.js"></script>\n  <script src="js/mobile-ui.js"></script>\n  <script src="js/mobile-screens.js"></script>\n  <script src="js/native-audio.js"></script>';
if (!html.includes('</head>') || !html.includes('<script src="js/audio.js"></script>')) {
  throw new Error('index.html changed: update scripts/build-web.js');
}
html = html.replace('</head>', css).replace('  <script src="js/audio.js"></script>', bridge);
html = html.replace('<html lang="es">', '<html lang="es" class="is-android">');
html = html.replace('<meta name="viewport" content="width=device-width, initial-scale=1.0">',
  '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">');
fs.writeFileSync(indexFile, html, 'utf8');

// The Python music service is the desktop one, unchanged
const pyDir = path.join(root, 'android', 'app', 'src', 'main', 'python');
if (fs.existsSync(path.join(root, 'android'))) {
  fs.mkdirSync(pyDir, { recursive: true });
  fs.copyFileSync(path.join(root, '..', 'stream_resolver.py'), path.join(pyDir, 'stream_resolver.py'));
}

console.log('www listo:', path.relative(process.cwd(), out));
