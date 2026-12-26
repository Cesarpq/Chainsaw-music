const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Subscribes to a main-process event and returns a function that unsubscribes.
// The raw IPC event is never passed to the page.
function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('chainsawAPI', {
  // Window controls
  minimize: () => ipcRenderer.invoke('window-minimize'),
  maximize: () => ipcRenderer.invoke('window-maximize'),
  close: () => ipcRenderer.invoke('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  onWindowStateChange: (callback) => subscribe('window-state-changed', callback),

  // Python resolver health
  getResolverError: () => ipcRenderer.invoke('get-resolver-error'),
  onResolverError: (callback) => subscribe('resolver-error', callback),

  // Online Streaming, Official Music & Search
  searchOnline: (query) => ipcRenderer.invoke('search-online', query),
  searchMusic: (query, filter = 'songs') => ipcRenderer.invoke('search-music', { query, filter }),
  getAlbum: (browseId) => ipcRenderer.invoke('get-album', browseId),
  getArtist: (browseId) => ipcRenderer.invoke('music-api', 'artist', { browseId }),
  getRadio: (videoId) => ipcRenderer.invoke('music-api', 'radio', { videoId }),
  getHome: () => ipcRenderer.invoke('music-api', 'home'),
  getMoods: () => ipcRenderer.invoke('music-api', 'moods'),
  getMoodPlaylists: (params) => ipcRenderer.invoke('music-api', 'mood_playlists', { params }),
  getPlaylist: (playlistId) => ipcRenderer.invoke('music-api', 'playlist', { playlistId }),
  getSuggestions: (query) => ipcRenderer.invoke('music-api', 'suggestions', { query }),

  // Import playlists from other services and files
  readExternalPlaylist: (link) => ipcRenderer.invoke('read-external-playlist', link),
  readPlaylistFile: () => ipcRenderer.invoke('read-playlist-file'),

  // yt-dlp (YouTube audio extractor) updates
  getYtDlpVersion: () => ipcRenderer.invoke('get-ytdlp-version'),
  updateYtDlp: () => ipcRenderer.invoke('update-ytdlp'),

  // Library backup
  exportLibrary: (library) => ipcRenderer.invoke('export-library', library),
  importLibrary: () => ipcRenderer.invoke('import-library'),

  // Playlist covers
  pickPlaylistCover: (playlistId) => ipcRenderer.invoke('pick-playlist-cover', playlistId),
  removePlaylistCover: (playlistId) => ipcRenderer.invoke('remove-playlist-cover', playlistId),

  // Tray, mini player and full screen
  updatePlayerState: (state) => ipcRenderer.send('player-state', state),
  onPlayerCommand: (callback) => subscribe('player-command', callback),
  setMiniMode: (enabled) => ipcRenderer.invoke('set-mini-mode', enabled),
  toggleFullscreen: (enabled) => ipcRenderer.invoke('toggle-fullscreen', enabled),
  resolveStream: (videoId) => ipcRenderer.invoke('resolve-stream', videoId),
  forgetStream: (videoId) => ipcRenderer.invoke('forget-stream', videoId ?? null),
  prefetchStream: (videoId) => ipcRenderer.invoke('prefetch-stream', videoId),

  // Offline Downloads
  downloadSong: (song) => ipcRenderer.invoke('download-song', song),
  openDownloadsFolder: () => ipcRenderer.invoke('open-downloads-folder'),
  deleteDownloadedSong: (filePath) => ipcRenderer.invoke('delete-downloaded-song', filePath),

  // Local Music
  selectFolderDialog: () => ipcRenderer.invoke('select-folder-dialog'),
  scanFolder: (folderPath) => ipcRenderer.invoke('scan-folder', folderPath),
  forgetFolder: (folderPath) => ipcRenderer.invoke('forget-folder', folderPath),
  setCloseToTray: (enabled) => ipcRenderer.invoke('set-close-to-tray', !!enabled),
  // Installed app: { status, version, current }; check: true looks for a new version now
  getAppUpdate: (check) => ipcRenderer.invoke('get-app-update', check === true),
  // A downloaded version: closes the app, installs it and opens it again
  installAppUpdate: () => ipcRenderer.invoke('install-app-update'),
  onAppNotice: (callback) => subscribe('app-notice', callback),
  // Files and folders dropped on the window: their paths (the page can't see them)
  addDroppedFiles: (files) => {
    const paths = Array.from(files || []).slice(0, 500).map((file) => {
      try { return webUtils.getPathForFile(file); } catch (e) { return ''; }
    }).filter(Boolean);
    return paths.length ? ipcRenderer.invoke('add-dropped-paths', paths) : Promise.resolve({ songs: [], folders: [] });
  },

  // Persistent User Data (Library, Playlists, Settings)
  loadUserData: () => ipcRenderer.invoke('load-user-data'),
  saveUserData: (data) => ipcRenderer.invoke('save-user-data', data)
});
