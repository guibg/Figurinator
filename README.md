# Figurinator

A lightweight, self-hosted WhatsApp sticker bot built with [Baileys](https://github.com/WhiskeySockets/Baileys) and `ffmpeg`. Converts images, GIFs, videos, and media links into WhatsApp-compliant `512×512` WebP stickers — including **native WhatsApp sound stickers** (stickers with embedded audio).

Designed to stay running 24/7 with minimal idle footprint (~60 MB RAM, ~0% CPU when idle).

## Features

- **Static stickers** from images (JPG, PNG, WebP) — compressed to ≤ 100 KB.
- **Animated stickers** from GIFs and videos (first ~6s) — automatically stepped down in quality/FPS to fit WhatsApp's 500 KB limit.
- **Sound stickers (audio stickers)** — automatically extracts Ogg/Opus audio from videos and links and sends native WhatsApp sound stickers (works on Android, iOS, and WhatsApp Web/Desktop).
  - You can also **reply to any image, GIF, video, or sticker with a voice note/audio** (in self-chat) to combine them into a sound sticker.
- **Media links** — supports Tenor, direct media URLs, and any site supported by [yt-dlp](https://github.com/yt-dlp/yt-dlp) (YouTube, TikTok, Instagram, X, etc.), preserving audio for sound stickers.
- **Group support (`@figurinator`)** — in group chats, the bot stays completely silent unless explicitly triggered with `@figurinator` (on a reply or media caption), so normal conversations are untouched.
- **Flags & filters:**
  - `-s` (or `mute` / `sem som` / `mudo`) — generate a silent sticker (strip audio).
  - `pbn` (or `bw`) — dramatic black-and-white noir filter (high contrast, vignette, film grain).
- **Automatic light background removal** — detects painted white/light backgrounds (common on Tenor GIFs) and removes them via border flood-fill while preserving real alpha channels.

## Requirements

- **Node.js 18+**
- **ffmpeg** and **ffprobe** with `libwebp` and `libopus` encoders (e.g., `sudo apt install ffmpeg` or `sudo pacman -S ffmpeg`)
- **yt-dlp** *(optional, required for YouTube/TikTok/Instagram/X links)*

> **Disclaimer:** This project uses the unofficial [Baileys](https://github.com/WhiskeySockets/Baileys) library, which is not affiliated with or endorsed by WhatsApp. Using automation on a personal account may violate WhatsApp's Terms of Service. Use at your own risk; for heavy or public use, prefer a dedicated secondary number.

## Quick Start

```bash
npm install
npm run build
npm run start:prod
```

On the first run, a **QR code** is displayed in the terminal. Scan it from inside WhatsApp (**Settings → Linked Devices → Link a Device**).

### Alternative: Pairing Code (no QR)

```bash
STICKER_PHONE=5511999999999 npm run start:prod   # country + area code + number, digits only
```

Enter the 8-character code in WhatsApp (**Linked Devices → Link a Device → Link with phone number**).

Session credentials are stored locally in `auth/` (ignored by Git). Only run **one** instance per `auth/` directory at a time.

## Usage

### Self-chat (`STICKER_MODE=self`, default)

Send media directly to your **"You" (self) chat**:
- **Image** → static sticker
- **GIF / Video** → animated sticker (with audio if the video has an audio track)
- **URL** (YouTube, Tenor, TikTok, etc.) → animated sticker (with audio when available)
- **Reply to an image/GIF/video/sticker with a voice note/audio** → sound sticker combining both
- Add `-s` to strip audio, or `pbn` for the noir B&W filter (e.g. caption `pbn -s`, or reply `pbn` to a media/sticker)

### Groups

In any group you're in, tag **`@figurinator`** (works for you and other group members):
- **Reply** to a photo, GIF, video, sticker, or link with `@figurinator`
- Or send a photo/video/link with `@figurinator` in the caption/message
- Combine flags: `@figurinator -s` (no sound), `@figurinator pbn` (noir B&W), `@figurinator -s pbn`

The bot reacts with `⏳` while processing, `✅` on success, and `❌` on failure.

## Running 24/7 on Linux (`systemd --user`)

Build the project (`npm run build`) and create `~/.config/systemd/user/figurinator.service`:

```ini
[Unit]
Description=Figurinator WhatsApp Sticker Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/path/to/Figurinator
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --max-old-space-size=128 /path/to/Figurinator/dist/index.js
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=2
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
MemoryHigh=200M
MemoryMax=512M

[Install]
WantedBy=default.target
```

Enable and start it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now figurinator.service
```

## Configuration (Environment Variables)

| Variable | Default | Description |
|---|---|---|
| `STICKER_MODE` | `self` | `self` = your own account (self-chat + `@figurinator` in groups); `bot` = dedicated number |
| `STICKER_MAX_DURATION` | `6` | Max duration (seconds) for animated stickers |
| `STICKER_MAX_AUDIO_DURATION` | `10` | Max duration (seconds) for standalone audio replies |
| `STICKER_AUTH_DIR` | `auth` | Directory where WhatsApp session credentials are stored |
| `STICKER_PHONE` | — | Phone number (digits only) to pair via code instead of QR |
| `STICKER_WHITE_KEY` | `auto` | Light background removal: `auto`, `on`, or `off` |
| `STICKER_LOG_LEVEL` | `silent` | Baileys pino log level (`warn`, `debug`, etc.) |
| `STICKER_DEBUG` | — | Set to `1` for verbose flow logs |

## Testing (without WhatsApp)

```bash
npm run typecheck     # TypeScript type checking
npm run check         # Local pipeline tests (PNG, GIF, MP4, MP4+Opus, protobuf envelope 134)
npm run check:links   # Live link download tests (Tenor + yt-dlp)
```

## Project Structure

```text
├── src/
│   ├── index.ts              # Baileys connection, message routing & @figurinator handler
│   ├── sticker.ts            # ffmpeg/ffprobe pipeline (WebP, flood-fill, noir, Ogg/Opus)
│   ├── sound-sticker.ts      # WhatsApp sound sticker protobuf wrapper (field 134) & sender
│   ├── link.ts               # Tenor, direct URL & yt-dlp media downloader
│   └── qrcode-terminal.d.ts  # Type declarations for qrcode-terminal
├── scripts/
│   ├── check.ts              # Offline conversion & protobuf roundtrip test suite
│   └── link-check.ts         # Live link download verification
├── tsconfig.json
├── tsconfig.build.json
└── package.json
```

## License

This project is licensed under the **GNU General Public License v3.0** — see [LICENSE](LICENSE) for details.
