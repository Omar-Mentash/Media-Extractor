# Media Grabber

A Chrome/Edge/Brave extension (Manifest V3) that finds the images, videos, audio and subtitles on the current page and lets you download the ones you pick. Videos that load as separate video and audio files, or as many small pieces, are joined into one file.

## Install

1. Unzip `media-grabber.zip`.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder. When updating, click the reload button on the extension instead.
4. Refresh the page you want to scan. The extension only sees network files loaded after it is active.

## Use

1. Open a page and, for videos, let them play for a few seconds.
2. Click the extension icon. Everything it found appears as cards. New videos appear automatically while the popup is open, and the icon badge shows how many videos were detected on the tab.
3. Select cards: click one, **Shift+click** to select a range, or **Ctrl/Cmd+A** for everything shown. **Double-click** (or press `P`) to preview an image, video or audio file.
4. Click **Download**. Files go into a `MediaGrabber` folder inside Downloads (change it in settings ⚙).

Each card also has hover buttons to open the file in a tab, copy its URL, or download just that one.

**Finding things:** use the type chips (Images, Videos, Audio, Streams, Subtitles), the search box (matches name, format or URL, e.g. `webp`), the sort menu, the "hide small images" menu, and the S/M/L thumbnail size. Your choices are remembered.

**Progress:** merges run in a hidden background tab. Their progress appears at the bottom of the popup, and the tab closes itself when the file is saved.

## What it finds

| Source | How | What you get |
|---|---|---|
| Images | `<img>` (incl. `srcset` and lazy-load attributes), `<picture>`, CSS backgrounds and `image-set`, favicons, `og:image`/`twitter:image`, inline `<svg>`, `<canvas>`, links to image files | The file as is; inline SVG/canvas are saved as `.svg`/`.png` |
| Video, audio, subtitles in the page | `<video>`, `<audio>`, `<source>`, `<track>`, `<embed>`/`<object>`, links to media files, `og:video`/`og:audio` (also inside open shadow DOM) | The file as is |
| Video loaded by scripts (blob videos) | Network watcher | The file as is |
| Separate video and audio files (Facebook style) | Network watcher | One `.mp4` with sound |
| Numbered pieces (`seg-001.ts`, `chunk_2.m4s`, …) | Grouped into one card | One `.ts`, `.mp4` or `.webm` |
| HLS playlists (`.m3u8`) | Network watcher | One `.ts` or `.mp4` (separate audio is merged in) |
| DASH manifests (`.mpd`) | Network watcher | One `.mp4`/`.webm` with audio merged in for MP4 |

Recognised file formats include: images `jpg png gif webp avif bmp svg ico tiff apng`; video `mp4 webm mov mkv m4v avi ogv flv 3gp wmv mpg`; audio `mp3 wav flac ogg opus m4a aac wma`; subtitles `vtt srt ass ssa`.

**Convert images:** in settings, choose PNG or JPG to convert downloaded images (useful for WebP/AVIF). Animated GIFs and SVGs are always kept as they are.

Notes:
- Numbered pieces: only pieces your browser requested are known. Let the video play to the end or seek through it. Missing pieces in the middle are fetched automatically, and the card warns if some are missing. A playlist (`.m3u8`/`.mpd`) is more complete when the site has one.
- `.ts` files play in VLC. To convert: `ffmpeg -i in.ts -c copy out.mp4`.
- If a merge fails, the background tab stays open with the reason and, where possible, an `ffmpeg` command you can run instead.

## Not supported

- **YouTube** is deliberately excluded.
- DRM-protected video (Netflix, Disney+, etc.).
- Encrypted HLS, protected DASH, live streams, byte-range HLS playlists, multi-period DASH, and single-file DASH layouts. For these use **Copy URLs** and `ffmpeg -i "<url>" -c copy out.mp4`.
- Separate video and audio **WebM** files can't be merged in the extension.
- `blob:` addresses can't be downloaded directly; use the network-detected entries instead.
- Files that need a login for the media request itself may fail.

## Permissions

| Permission | Why |
|---|---|
| `activeTab`, `scripting` | Scan the current page when you click the icon |
| `webRequest`, access to all sites | Watch network responses to spot video and audio files |
| `downloads` | Save files to your computer |
| `storage` | Keep per-tab detections (in memory, cleared on navigation) and your settings |
| `tabs` | Open and close the background merge tab |

Nothing is sent anywhere except the requests the extension makes to the media URLs you choose to download.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Extension definition and permissions |
| `popup.html`, `popup.css`, `popup.js` | The popup: page scan, cards, filters, grouping, download actions |
| `background.js` | Service worker: records media network responses per tab and sets the icon badge |
| `shared.js` | File-type lists and the numbered-piece detector, used by popup and background |
| `merge.html`, `merge.js` | Background tab that downloads pieces, joins them, converts images and saves results |
| `mux.js` | Combines video-only and audio-only fragmented MP4 into one file (no re-encoding) |
| `icons/` | Toolbar icons |

## Limitations

- Joining and manifest parsing were tested against sample HLS, DASH and fragmented-MP4 files made with ffmpeg, and the popup was tested in Chromium against a simulated extension API. Real sites differ, so some may need adjustments.
- Large videos are held in memory while merging.
- Only use it on content you have the right to save.
