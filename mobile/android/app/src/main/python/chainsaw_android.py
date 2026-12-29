"""
Chainsaw Music for Android: entry points the Java side calls through Chaquopy.

The music service itself is the desktop stream_resolver.py (copied here at build
time). This module adds what the desktop app does with pip: yt-dlp can be updated
from PyPI into the app's own files, and the newest copy is loaded on start.
"""

import hashlib
import json
import os
import re
import shutil
import sys
import urllib.request
import zipfile

_files_dir = None
_pylib = None
_loaded_from_update = False


def _wheel_path():
    return os.path.join(_pylib, 'yt_dlp.whl')


def _older_than_bundled(wheel):
    """True when the downloaded yt-dlp is not newer than the one inside the APK."""
    try:
        from importlib import metadata
        bundled = metadata.version('yt-dlp')
        with zipfile.ZipFile(wheel) as z:
            text = z.read('yt_dlp/version.py').decode('utf-8')
        downloaded = re.search(r"__version__ = '([^']+)'", text).group(1)
        return _version_key(downloaded) <= _version_key(bundled)
    except Exception:
        return False  # unknown: setup() tries it and discards it if it does not import


def setup(files_dir):
    """Called once before any request: loads an updated yt-dlp if one was downloaded."""
    global _files_dir, _pylib, _loaded_from_update
    _files_dir = files_dir
    _pylib = os.path.join(files_dir, 'pylib')
    os.makedirs(_pylib, exist_ok=True)
    wheel = _wheel_path()
    if os.path.isfile(wheel) and _older_than_bundled(wheel):
        # A new version of the app can bring a newer yt-dlp than the one downloaded before
        os.remove(wheel)
    if os.path.isfile(wheel):
        sys.path.insert(0, wheel)
        try:
            import yt_dlp  # noqa: F401  (checks that the update can be imported)
            _loaded_from_update = True
        except Exception:
            # A broken update must not break the app: forget it and use the bundled copy
            sys.path.remove(wheel)
            for name in [m for m in sys.modules if m == 'yt_dlp' or m.startswith('yt_dlp.')]:
                del sys.modules[name]
            os.remove(wheel)
    return json.dumps({'ytdlp': ytdlp_version(), 'updated': _loaded_from_update})


def call(request_json):
    """Runs one stream_resolver action. Request and answer are JSON text."""
    import stream_resolver
    req = json.loads(request_json)
    if req.get('action') == 'download':
        # Downloads always go to the app's own folder, whatever the page asks
        req['outputDir'] = os.path.join(_files_dir, 'downloads')
    result = stream_resolver.run_action(req)
    if isinstance(result, dict) and result.get('path') and not result.get('filePath'):
        result['filePath'] = result['path']
    return json.dumps(result if result is not None else {'error': 'Sin respuesta'})


def ytdlp_version():
    try:
        import yt_dlp
        return yt_dlp.version.__version__
    except Exception:
        return None


def _version_key(v):
    return tuple(int(p) if p.isdigit() else 0 for p in str(v).split('.'))


def update_ytdlp():
    """Downloads the newest yt-dlp wheel from PyPI (checked against PyPI's SHA-256).
    It is used from the next start of the app."""
    before = ytdlp_version()
    req = urllib.request.Request('https://pypi.org/pypi/yt-dlp/json', headers={'User-Agent': 'chainsaw-music'})
    with urllib.request.urlopen(req, timeout=30) as res:
        info = json.load(res)
    latest = info['info']['version']
    if before and _version_key(latest) <= _version_key(before):
        return json.dumps({'before': before, 'after': before, 'updated': False})

    wheel = next((f for f in info['urls'] if f.get('packagetype') == 'bdist_wheel'
                  and f['filename'].endswith('-py3-none-any.whl')), None)
    if not wheel or not wheel['url'].startswith('https://files.pythonhosted.org/'):
        raise RuntimeError('PyPI no ofrece un paquete de yt-dlp compatible')

    tmp = _wheel_path() + '.tmp'
    digest = hashlib.sha256()
    with urllib.request.urlopen(urllib.request.Request(wheel['url'], headers={'User-Agent': 'chainsaw-music'}), timeout=120) as res, open(tmp, 'wb') as out:
        while True:
            chunk = res.read(256 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            out.write(chunk)
    if digest.hexdigest() != wheel['digests']['sha256']:
        os.remove(tmp)
        raise RuntimeError('La descarga de yt-dlp está dañada')
    os.replace(tmp, _wheel_path())
    return json.dumps({'before': before, 'after': latest, 'updated': True, 'restart': True})


def clean_partial_downloads():
    """Leftovers of interrupted downloads (only at start, when none is running)."""
    folder = os.path.join(_files_dir, 'downloads')
    if not os.path.isdir(folder):
        return
    for name in os.listdir(folder):
        low = name.lower()
        if low.endswith('.part') or low.endswith('.ytdl') or '.part-frag' in low:
            try:
                os.remove(os.path.join(folder, name))
            except OSError:
                pass


def reset_update():
    """Removes a downloaded yt-dlp update (back to the version inside the APK)."""
    if _pylib and os.path.isdir(_pylib):
        shutil.rmtree(_pylib, ignore_errors=True)
