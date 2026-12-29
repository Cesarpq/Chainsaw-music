"""
Chainsaw Music - High Performance Stream URL Resolver, Official Music Catalog & Offline Downloader
Powered by ytmusicapi and yt-dlp for pure studio audio, albums, and ad-free streaming.
"""

import sys
import os
import io
import json
import re
import threading
from concurrent.futures import ThreadPoolExecutor
import yt_dlp
from ytmusicapi import YTMusic

# Enforce UTF-8 on Windows to prevent mangled characters (e.g. Japanese Kanji, accents)
if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stdin.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except AttributeError:
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
        sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8', errors='replace')
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

def clean_artist_name(artist, title=None):
    if not artist:
        return 'Artista'
    
    # Strip YouTube auto-generated channel noise
    artist = re.sub(r'\s*-\s*Topic$', '', artist, flags=re.IGNORECASE)
    artist = re.sub(r'\s*Official\s*(YouTube\s*)?Channel$', '', artist, flags=re.IGNORECASE)
    artist = re.sub(r'\s*Official$', '', artist, flags=re.IGNORECASE)
    artist = re.sub(r'VEVO$', '', artist, flags=re.IGNORECASE)
    artist = re.sub(r'\s*Records$', '', artist, flags=re.IGNORECASE)
    
    # If artist is a video channel or AMV re-uploader and title is "Artist - Title"
    if title and (' - ' in title):
        parts = title.split(' - ', 1)
        potential = parts[0].strip()
        potential = re.sub(r'^\[.*?\]\s*', '', potential).strip()
        noise_words = ['channel', 'amv', 'topic', 'tutorials', 'jamong', 'matawamata', 'goodlight', 'vevo']
        if any(w in artist.lower() for w in noise_words):
            if 1 < len(potential) < 45:
                artist = potential

    artist = re.sub(r'\s+', ' ', artist).strip()
    return artist or 'Artista'

class QuietLogger:
    def debug(self, msg): pass
    def info(self, msg): pass
    def warning(self, msg): pass
    def error(self, msg): pass

silent_logger = QuietLogger()

ydl_opts_stream = {
    'format': 'ba/b',
    'quiet': True,
    'no_warnings': True,
    'noprogress': True,
    'logger': silent_logger,
    'skip_download': True,
    'extract_flat': False,
    'noplaylist': True
}

# The daemon serves requests on several threads (so a download does not block
# searches or playback); YoutubeDL and YTMusic instances are kept per thread
_thread_state = threading.local()

def get_ydl():
    if not hasattr(_thread_state, 'ydl'):
        _thread_state.ydl = yt_dlp.YoutubeDL(ydl_opts_stream)
    return _thread_state.ydl

# Data saver (Android on mobile data): a lighter audio format, about 70 kbps instead of
# about 160 kbps. Falls back to the usual best audio when no light format exists.
ydl_opts_stream_low = {**ydl_opts_stream, 'format': 'ba[abr<=80]/ba/b'}

def get_ydl_low():
    if not hasattr(_thread_state, 'ydl_low'):
        _thread_state.ydl_low = yt_dlp.YoutubeDL(ydl_opts_stream_low)
    return _thread_state.ydl_low

def get_ytm():
    if not hasattr(_thread_state, 'ytm'):
        _thread_state.ytm = YTMusic()
    return _thread_state.ytm

# Spanish texts for browsing (home shelves, genres, artist bios). Searches keep the
# default instance: with language='es' the songs/albums search filters return nothing.
def get_ytm_es():
    if not hasattr(_thread_state, 'ytm_es'):
        _thread_state.ytm_es = YTMusic(language='es')
    return _thread_state.ytm_es

def best_thumb(thumbs, fallback=''):
    if isinstance(thumbs, list) and thumbs:
        return thumbs[-1].get('url') or fallback
    return fallback

def song_from_item(item, album_name=None, thumb=None, artist_id=None):
    """Map a ytmusicapi track (search, artist, radio, playlist, home) to the app's song shape."""
    vid = item.get('videoId')
    if not vid:
        return None
    artist_list = item.get('artists') or []
    raw_artists = ', '.join(a['name'] for a in artist_list if a.get('name')) or 'Artista'
    first_artist_id = next((a.get('id') for a in artist_list if a.get('id')), None) or artist_id
    alb = item.get('album')
    dur_str = item.get('duration') or item.get('length') or ''
    return {
        'id': vid,
        'videoId': vid,
        'title': item.get('title'),
        'artist': clean_artist_name(raw_artists, item.get('title')),
        'artistId': first_artist_id,
        'album': (alb.get('name') if isinstance(alb, dict) else alb) or album_name or '',
        'albumId': alb.get('id') if isinstance(alb, dict) else None,
        'duration': item.get('duration_seconds') or parse_duration(dur_str),
        'durationStr': dur_str,
        'thumbnail': best_thumb(item.get('thumbnails') or item.get('thumbnail'),
                                thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"),
        'isOnline': True,
        'isStudio': True
    }

def parse_duration(dur_str):
    """Convert 'm:ss' or 'h:mm:ss' to seconds."""
    seconds = 0
    try:
        for part in (dur_str or '').split(':'):
            seconds = seconds * 60 + int(part)
    except ValueError:
        return 0
    return seconds

VIDEO_ID_RE = re.compile(r'^[A-Za-z0-9_-]{11}$')

def is_video_id(video_id):
    """Only YouTube video IDs are accepted: yt-dlp would treat any other text as a URL to fetch."""
    return isinstance(video_id, str) and bool(VIDEO_ID_RE.match(video_id))

def resolve_url(video_id, quality=None):
    if not is_video_id(video_id):
        return {'error': 'Identificador de canción no válido'}
    target = f"https://www.youtube.com/watch?v={video_id}"
    try:
        ydl = get_ydl_low() if quality == 'low' else get_ydl()
        info = ydl.extract_info(target, download=False)
        if not info:
            return None
        
        direct_url = info.get('url')
        if direct_url:
            return {
                'url': direct_url,
                'title': info.get('track') or info.get('title'),
                'artist': clean_artist_name(info.get('artist') or info.get('uploader') or info.get('channel') or '', info.get('title')),
                'album': info.get('album') or '',
                'duration': info.get('duration'),
                'thumbnail': info.get('thumbnail')
            }
        
        formats = info.get('formats', [])
        audio_formats = [f for f in formats if f.get('acodec') != 'none' and f.get('url')]
        if audio_formats:
            audio_formats.sort(key=lambda x: x.get('abr') or 0, reverse=True)
            chosen = audio_formats[0]
            return {
                'url': chosen.get('url'),
                'title': info.get('title'),
                'duration': info.get('duration'),
                'thumbnail': info.get('thumbnail')
            }
        return None
    except Exception as e:
        return {'error': str(e)}

def search_music(query, filter_type='songs'):
    """
    Search official studio music (songs or albums) without video versions.
    """
    try:
        if filter_type == 'albums':
            results = get_ytm().search(query, filter='albums', limit=24)
            albums = []
            for a in results:
                raw_artists = ', '.join([art['name'] for art in a.get('artists', [])]) if a.get('artists') else 'Artista'
                artists = clean_artist_name(raw_artists, a.get('title'))
                thumbs = a.get('thumbnails', [])
                thumb = thumbs[-1].get('url') if thumbs else ''
                albums.append({
                    'browseId': a.get('browseId'),
                    'title': a.get('title'),
                    'artist': artists,
                    'year': a.get('year', ''),
                    'thumbnail': thumb,
                    'isAlbum': True
                })
            return {'albums': albums}
        elif filter_type == 'playlists':
            results = get_ytm().search(query, filter='playlists', limit=24)
            playlists = []
            for p in results:
                pid = p.get('browseId') or p.get('playlistId')
                if not pid:
                    continue
                if pid.startswith('VL'):
                    pid = pid[2:]
                count = p.get('itemCount')
                author = p.get('author') or ''
                if isinstance(author, list):
                    author = ', '.join(a.get('name', '') for a in author if isinstance(a, dict))
                playlists.append({
                    'playlistId': pid,
                    'title': p.get('title'),
                    'author': ' • '.join(x for x in [str(author), f"{count} canciones" if count else ''] if x),
                    'thumbnail': best_thumb(p.get('thumbnails'))
                })
            return {'playlists': playlists}
        elif filter_type == 'artists':
            results = get_ytm().search(query, filter='artists', limit=20)
            return {'artists': [{
                'browseId': a.get('browseId'),
                'name': a.get('artist') or a.get('title') or 'Artista',
                'thumbnail': best_thumb(a.get('thumbnails'))
            } for a in results if a.get('browseId')]}
        else:
            # Official studio songs (no music video intros, no sketches)
            results = get_ytm().search(query, filter='songs', limit=30)
            songs = [song_from_item(s) for s in results]
            return {'songs': [s for s in songs if s]}
    except Exception as e:
        return {'error': str(e)}

def get_album_details(browse_id):
    """
    Get full tracklist and metadata for an official album.
    """
    try:
        alb = get_ytm().get_album(browse_id)
        if not alb:
            return {'error': 'Álbum no encontrado'}

        artists = ', '.join([art['name'] for art in alb.get('artists', [])]) if alb.get('artists') else 'Artista'
        album_artist_id = next((a.get('id') for a in alb.get('artists') or [] if a.get('id')), None)
        thumbs = alb.get('thumbnails', [])
        thumb = thumbs[-1].get('url') if thumbs else ''
        year = alb.get('year', '')

        tracks = []
        for i, t in enumerate(alb.get('tracks', [])):
            vid = t.get('videoId')
            dur_str = t.get('duration') or '0:00'
            dur_sec = parse_duration(dur_str)

            tracks.append({
                'id': vid or f"alb_{browse_id}_{i}",
                'videoId': vid,
                'title': t.get('title'),
                'artist': artists,
                'artistId': next((a.get('id') for a in t.get('artists') or [] if a.get('id')), None) or album_artist_id,
                'album': alb.get('title'),
                'albumId': browse_id,
                'trackNumber': t.get('trackNumber') or (i + 1),
                'duration': dur_sec,
                'durationStr': dur_str,
                'thumbnail': thumb,
                'isOnline': True,
                'isStudio': True
            })

        return {
            'browseId': browse_id,
            'title': alb.get('title'),
            'artist': artists,
            'artistId': album_artist_id,
            'year': year,
            'thumbnail': thumb,
            'description': alb.get('description', ''),
            'tracks': tracks
        }
    except Exception as e:
        return {'error': str(e)}

def get_artist_page(browse_id):
    """Artist header, popular songs, albums and singles."""
    try:
        a = get_ytm_es().get_artist(browse_id)
        name = a.get('name') or 'Artista'

        def releases(section):
            return [{
                'browseId': r.get('browseId'),
                'title': r.get('title'),
                'artist': name,
                'year': r.get('year', ''),
                'type': r.get('type', ''),
                'thumbnail': best_thumb(r.get('thumbnails')),
                'isAlbum': True
            } for r in (a.get(section) or {}).get('results', []) if r.get('browseId')]

        songs = [song_from_item(s, artist_id=browse_id) for s in (a.get('songs') or {}).get('results', [])]
        return {'artist': {
            'id': browse_id,
            'name': name,
            'description': a.get('description') or '',
            'listeners': a.get('monthlyListeners') or a.get('subscribers') or '',
            'thumbnail': best_thumb(a.get('thumbnails')),
            'songs': [s for s in songs if s],
            'songsPlaylistId': (a.get('songs') or {}).get('browseId'),
            'albums': releases('albums'),
            'singles': releases('singles')
        }}
    except Exception as e:
        return {'error': str(e)}

def get_radio(video_id):
    """Songs related to a track, for autoplay and song radio (the seed itself is left out)."""
    if not is_video_id(video_id):
        return {'error': 'Identificador de canción no válido'}
    try:
        watch = get_ytm().get_watch_playlist(videoId=video_id, radio=True, limit=30)
        songs = [song_from_item(t) for t in watch.get('tracks', []) if t.get('videoId') != video_id]
        return {'songs': [s for s in songs if s]}
    except Exception as e:
        return {'error': str(e)}

def get_home_shelves():
    """YouTube Music home: shelves of songs, playlists and albums."""
    try:
        shelves = []
        for shelf in get_ytm_es().get_home(limit=8):
            items = []
            for c in shelf.get('contents') or []:
                if not c:
                    continue
                if c.get('videoId'):
                    song = song_from_item(c)
                    if song:
                        items.append({**song, 'kind': 'song'})
                elif c.get('playlistId'):
                    items.append({
                        'kind': 'playlist',
                        'playlistId': c.get('playlistId'),
                        'title': c.get('title'),
                        'subtitle': c.get('description') or '',
                        'thumbnail': best_thumb(c.get('thumbnails'))
                    })
                elif c.get('browseId'):
                    artist_list = c.get('artists') or []
                    items.append({
                        'kind': 'album',
                        'browseId': c.get('browseId'),
                        'title': c.get('title'),
                        'subtitle': ', '.join(x['name'] for x in artist_list if x.get('name')) or c.get('type') or '',
                        'thumbnail': best_thumb(c.get('thumbnails'))
                    })
            if items:
                shelves.append({'title': shelf.get('title'), 'items': items})
        return {'shelves': shelves}
    except Exception as e:
        return {'error': str(e)}

def get_moods():
    """Mood and genre categories."""
    try:
        cats = get_ytm_es().get_mood_categories()
        return {'categories': [{'title': group, 'items': items} for group, items in cats.items()]}
    except Exception as e:
        return {'error': str(e)}

def get_mood_playlists_list(params):
    try:
        return {'playlists': [{
            'playlistId': p.get('playlistId'),
            'title': p.get('title'),
            'subtitle': p.get('description') or '',
            'thumbnail': best_thumb(p.get('thumbnails'))
        } for p in get_ytm_es().get_mood_playlists(params)[:48] if p.get('playlistId')]}
    except Exception as e:
        return {'error': str(e)}

def get_playlist_details(playlist_id):
    """A YouTube Music playlist with its tracks (unavailable tracks are left out)."""
    try:
        pl = get_ytm_es().get_playlist(playlist_id, limit=200)
        thumb = best_thumb(pl.get('thumbnails'))
        songs = [song_from_item(t) for t in pl.get('tracks') or [] if t.get('isAvailable', True)]
        author = pl.get('author')
        return {'playlist': {
            'id': playlist_id,
            'title': pl.get('title'),
            'author': (author.get('name') if isinstance(author, dict) else author) or '',
            'description': pl.get('description') or '',
            'thumbnail': thumb,
            'tracks': [s for s in songs if s]
        }}
    except Exception as e:
        return {'error': str(e)}

def download_track(video_id, output_dir):
    if not is_video_id(video_id):
        return {'error': 'Identificador de canción no válido'}
    try:
        os.makedirs(output_dir, exist_ok=True)
        opts = {
            'format': 'ba[ext=m4a]/ba',
            # At most 150 bytes of title: Android allows 255 per file name, and a long title
            # in Japanese or with emojis takes 3 or 4 per character
            'outtmpl': os.path.join(output_dir, '%(title).150B-%(id)s.%(ext)s'),
            'quiet': True,
            'no_warnings': True,
            'noprogress': True,
            'logger': silent_logger,
            'noplaylist': True
        }
        with yt_dlp.YoutubeDL(opts) as ydl_inst:
            info = ydl_inst.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
            filename = ydl_inst.prepare_filename(info)
            if not os.path.exists(filename):
                base = os.path.splitext(filename)[0]
                for ext in ['.m4a', '.webm', '.opus', '.aac']:
                    if os.path.exists(base + ext):
                        filename = base + ext
                        break

            uploader = info.get('artist') or info.get('creator') or info.get('uploader') or info.get('channel') or 'Artista'
            cleaned_artist = clean_artist_name(uploader, info.get('title'))
            tag_download(filename, info, cleaned_artist)

            return {
                'id': video_id,
                'videoId': video_id,
                'isDownloaded': True,
                'isLocal': True,
                'path': filename,
                'filePath': filename,
                'title': info.get('title'),
                'artist': cleaned_artist,
                'duration': info.get('duration') or 0,
                'thumbnail': info.get('thumbnail'),
                'cover': info.get('thumbnail'),
                'fileSize': os.path.getsize(filename) if os.path.exists(filename) else 0
            }
    except Exception as e:
        return {'error': str(e)}

COVER_MAX_BYTES = 5 * 1024 * 1024
JPEG_MAGIC = bytes([0xFF, 0xD8])
PNG_MAGIC = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

def _fetch_cover(url):
    """A JPEG or PNG cover (the formats MP4 tags accept), or None."""
    import urllib.request
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=15) as res:
            data = res.read(COVER_MAX_BYTES + 1)
    except Exception:
        return None
    if len(data) > COVER_MAX_BYTES:
        return None
    if data[:2] == JPEG_MAGIC:
        return data, 'jpeg'
    if data[:8] == PNG_MAGIC:
        return data, 'png'
    return None

def tag_download(path, info, artist):
    """Writes title, artist, album, year and cover into a downloaded .m4a, so the file
    shows its song (not 'Title-videoId') in the app after a re-scan and in other players.
    Needs mutagen; without it, or for other formats, the file is left as it is."""
    if not path or not path.lower().endswith('.m4a') or not os.path.exists(path):
        return
    try:
        from mutagen.mp4 import MP4, MP4Cover
    except Exception:
        return
    try:
        audio = MP4(path)
        if audio.tags is None:
            audio.add_tags()
        title = info.get('track') or info.get('title')
        if title:
            audio.tags['©nam'] = [title]
        if artist:
            audio.tags['©ART'] = [artist]
        if info.get('album'):
            audio.tags['©alb'] = [info['album']]
        year = info.get('release_year') or (str(info.get('upload_date') or '')[:4] or None)
        if year:
            audio.tags['©day'] = [str(year)]

        # Largest thumbnails first; YouTube Music's square covers are usually JPEG
        urls = [t.get('url') for t in reversed(info.get('thumbnails') or []) if t.get('url')]
        if info.get('thumbnail'):
            urls.insert(0, info['thumbnail'])
        if info.get('id'):
            urls.append(f"https://i.ytimg.com/vi/{info['id']}/hqdefault.jpg")
        seen = set()
        for url in urls:
            if url in seen:
                continue
            seen.add(url)
            if len(seen) > 4:
                break
            cover = _fetch_cover(url)
            if cover:
                data, kind = cover
                fmt = MP4Cover.FORMAT_JPEG if kind == 'jpeg' else MP4Cover.FORMAT_PNG
                audio.tags['covr'] = [MP4Cover(data, imageformat=fmt)]
                break
        audio.save()
    except Exception:
        pass  # tags are a nicety: the download itself already succeeded

_stdout_lock = threading.Lock()

def write_line(text):
    with _stdout_lock:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()

ACTIONS = {
    'search_music': lambda r: search_music(r.get('query'), r.get('filter', 'songs')),
    'get_album': lambda r: get_album_details(r.get('browseId')),
    'download': lambda r: download_track(r.get('videoId'), r.get('outputDir')),
    'artist': lambda r: get_artist_page(r.get('browseId')),
    'radio': lambda r: get_radio(r.get('videoId')),
    'home': lambda r: get_home_shelves(),
    'moods': lambda r: get_moods(),
    'mood_playlists': lambda r: get_mood_playlists_list(r.get('params')),
    'playlist': lambda r: get_playlist_details(r.get('playlistId')),
    'suggestions': lambda r: {'suggestions': get_ytm().get_search_suggestions(r.get('query') or '')[:8]},
}

def run_action(req):
    try:
        handler = ACTIONS.get(req.get('action', 'resolve'))
        return handler(req) if handler else resolve_url(req.get('videoId'), req.get('quality'))
    except Exception as err:
        return {'error': str(err)}

def handle_request(req):
    # Errors carry the request id too, so the app can fall back right away
    write_line(json.dumps({'id': req.get('id'), 'result': run_action(req)}))

def daemon_mode():
    executor = ThreadPoolExecutor(max_workers=4)
    write_line("READY")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        if line == "PING":
            write_line("PONG")
            continue
        try:
            req = json.loads(line)
        except Exception as err:
            write_line(json.dumps({'id': None, 'result': {'error': str(err)}}))
            continue
        executor.submit(handle_request, req)
    executor.shutdown(wait=True)

if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--daemon':
        daemon_mode()
    elif len(sys.argv) > 2 and sys.argv[1] == '--request':
        # One-shot fallback for any daemon action: the request is passed as JSON
        print(json.dumps(run_action(json.loads(sys.argv[2]))))
    elif len(sys.argv) > 2 and sys.argv[1] == '--search':
        filter_type = sys.argv[3] if len(sys.argv) > 3 else 'songs'
        res = search_music(sys.argv[2], filter_type)
        print(json.dumps(res))
    elif len(sys.argv) > 2 and sys.argv[1] == '--album':
        res = get_album_details(sys.argv[2])
        print(json.dumps(res))
    elif len(sys.argv) > 2 and sys.argv[1] == '--download':
        res = download_track(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else '.')
        print(json.dumps(res))
    elif len(sys.argv) > 1:
        res = resolve_url(sys.argv[1])
        print(json.dumps(res))
    else:
        print("Usage: python stream_resolver.py <command>")
