# Media Extractor

A Chrome/Edge/Brave extension (Manifest V3) that finds the images, videos and audio on the current page and lets you download the ones you pick. Videos that load as separate video and audio files, or as many small pieces, are merged into one file.

## Install

1. Unzip `media-grabber.zip`.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.
4. After installing or updating, reload the extension and refresh the page you want to scan.

## Use

1. Open the page and let the video play for a few seconds.
2. Click the extension icon. It lists everything it found as cards.
3. Click cards to select them. Use the dropdown to filter by Images, Videos, Audio or Streams, and **Select all** / **Clear** to change the selection.
4. Click **Download**. Files are saved in a `MediaGrabber` folder inside your Downloads folder.

**Copy URLs** copies the addresses of the selected items to the clipboard.

## What it finds

| Source | How it is found | What you get |
|---|---|---|
| Images, video, audio on the page | Page scan: `<img>`, `<picture>`, `srcset`, `<video>`, `<audio>`, `<source>`, CSS backgrounds, `og:image` / `og:video` | The file as is |
| Video loaded by scripts (blob videos) | Network watcher records media responses per tab | The file as is |
| Separate video and audio files (Facebook style) | Network watcher; Facebook labels each stream in the URL | One `.mp4` with sound (merged in the extension) |
| Numbered pieces (`seg-001.ts`, `chunk_2.m4s`, ...) | Pieces with a numbered pattern are grouped into one card | One `.ts` (from `.ts` pieces) or `.mp4` (from `.m4s` pieces) |
| HLS playlists (`.m3u8`) | Network watcher; shown as a stream | One `.ts` or `.mp4`, with a separate audio track merged in if present |

Notes:
- Numbered pieces: only pieces your browser requested are known. Let the video play to the end, or seek through it. The extension tries to fetch missing pieces in the middle, and shows a warning on the card if some are missing.
- `.ts` files play in VLC. To convert: `ffmpeg -i in.ts -c copy out.mp4`.
- Merging happens in a background tab that shows progress and closes itself when the file is saved. If a merge fails, the tab stays open with the reason and, where possible, an `ffmpeg` command you can run instead.

## Not supported

- **YouTube.** YouTube streams are deliberately excluded.
- DRM-protected video (Netflix, Disney+, etc.).
- Encrypted HLS, live streams, byte-range playlists, and DASH `.mpd` manifests. For HLS and DASH you can use **Copy URLs** and `ffmpeg -i "<url>" -c copy out.mp4`.
- `blob:` addresses can't be downloaded directly; use the network-detected entries instead.
- Pages that need a login for the media file itself may fail to download.

## Permissions

| Permission | Why |
|---|---|
| `activeTab`, `scripting` | Scan the current page when you click the icon |
| `webRequest`, host access to all sites | Watch network responses to spot video and audio files |
| `downloads` | Save files to your computer |
| `storage` | Keep the list of detected media per tab (in memory, cleared on navigation or when the tab closes) |
| `tabs` | Open and close the background merge tab |

Nothing is sent anywhere except the requests the extension makes to the media URLs you choose to download.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Extension definition and permissions |
| `popup.html`, `popup.js` | The popup UI, page scan, grouping of numbered pieces, download actions |
| `background.js` | Service worker that records video/audio network responses per tab |
| `merge.html`, `merge.js` | Background tab that downloads pieces, joins them and saves the result |
| `mux.js` | Combines a video-only and audio-only fragmented MP4 into one file (no re-encoding) |

## Limitations to know about

- The merging and grouping were tested on sample files, not on every site. Sites differ, so some may need adjustments.
- Large videos are held in memory while merging.
- Only use it on content you have the right to save.
