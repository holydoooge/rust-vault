<p align="center">
  <img src="src-tauri/icons/128x128.png" width="80" height="80" alt="">
</p>

<h1 align="center">RustVault</h1>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md" lang="zh-CN">简体中文</a>
</p>

<p align="center">
  An encrypted file vault for Windows with built-in media playback and optional access over your local network.
</p>

<p align="center">
  <a href="https://github.com/holydoooge/rust-vault/releases/latest">Download for Windows</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="#create-your-first-vault">Create your first vault</a> ·
  <a href="#local-network-access">Local network access</a> ·
  <a href="#development-and-testing">Development and testing</a>
</p>

RustVault stores your files in a local folder you choose. Open photos, play music and videos, or edit notes directly in the vault without exporting a copy first. To browse from your phone, start the HTTPS server in the desktop app and open the address it shows in your mobile browser.

The Windows app uses Rust and Tauri 2. The desktop and web interfaces share a React and TypeScript codebase and support English, Simplified Chinese, and Japanese.

**Windows x64** · Get the [latest release](https://github.com/holydoooge/rust-vault/releases/latest). The installer uses your Windows profile. For the [portable edition](#portable-edition), extract the portable ZIP to a writable folder and run `RustVault-Portable.exe`, identified by the wing inside its shield. Both editions require Microsoft Edge WebView2. Releases include checksums, source code and third-party notices.

[RustVault 0.1.12](https://github.com/holydoooge/rust-vault/releases/tag/v0.1.12) adds [in-app updates from GitHub](#software-updates) for both Windows editions and a [login countdown](#login-cooldown) after five incorrect passwords. If you use a previous public release, upgrade manually once to enable future in-app updates.

## Screenshots

[![RustVault Portable library with pinned folders, tags and file thumbnails](docs/screenshots/library.jpg)](docs/screenshots/library.jpg?raw=1)

| Video player | Photo viewer |
| :---: | :---: |
| [![Grand Prismatic Spring time-lapse with a timeline, speed controls and video navigation](docs/screenshots/video.jpg)](docs/screenshots/video.jpg?raw=1) | [![Lakeside cabin in the photo viewer with keyboard shortcuts below the image](docs/screenshots/photo.jpg)](docs/screenshots/photo.jpg?raw=1) |

| Music player | Code preview |
| :---: | :---: |
| [![Music player in cover view showing the song title, artist, audio format and timeline](docs/screenshots/music.jpg)](docs/screenshots/music.jpg?raw=1) | [![TypeScript preview in dark mode with line numbers, syntax highlighting and a Copy Code button](docs/screenshots/code.jpg)](docs/screenshots/code.jpg?raw=1) |

<details>
<summary>About the sample files</summary>

These screenshots use a separate demo vault and the English interface. The landscape photos and sample cover art come from [Unsplash](https://unsplash.com/license). The video player shows [Grand Prismatic Spring Overlook](https://commons.wikimedia.org/wiki/File:Grand_Prismatic_Spring_Overlook_timelapse_%2836254802534%29.webm), filmed by Jacob W. Frank for the National Park Service. The library also shows a thumbnail of [Earth Illuminated](https://commons.wikimedia.org/wiki/File:Earth_Illuminated-_ISS_Time-lapse_Photography.webm) from NASA Johnson Space Center. The demo tracks and videos are not distributed with RustVault.

</details>

## Features

| Task | What you can do |
| --- | --- |
| Organize files | Drag in files or entire folders while preserving their structure. Pin folders, search, move or export items in bulk, and restore items from the Recycle Bin. |
| Browse photos | Browse in the current sort order, rotate photos, and inspect dimensions and EXIF metadata. Click or tap the photo to hide or show the side arrows and shortcut bar. Double-click or double-tap to zoom. |
| Play media | Play videos at their original quality or transcode them on the fly with FFmpeg. Move the pointer over a video or tap the screen to show the previous and next buttons on either side of the play button. Music playback includes album art and synchronized lyrics. |
| Edit text | Preview Markdown alongside the source, format JSON, and preserve supported text encodings when saving. |
| Manage the vault | Set an idle timeout, check file integrity, and generate an offline recovery key. |

### Import filters and original files

- Open **Settings → Import** on the desktop and save your changes. The encrypted vault index stores the rules for that vault. The next desktop or WebUI import uses them, including individual file selections and folder drops.
- By default RustVault skips `.DS_Store`, `Thumbs.db`, `desktop.ini`, `ehthumbs.db` and `ehthumbs_vista.db`. You can turn this off. Additional macOS metadata and names starting with a dot have separate switches, so `.env` and `.git` are included by default.
- Enter one file or folder name per line, such as `*.tmp`, `backup-??.log` or `node_modules`. Matches ignore case. Use `*` for any number of characters and `?` for one. A matching folder and its contents are skipped together and reported once. WebUI sends relative paths to the vault host for filtering before uploading file contents. Excluded contents stay on the browser's device.
- Select **View Details** after import or **Last import report** in the sidebar. Search by name or path to see skipped items, reasons and any cleanup issues. Each window keeps only the latest report with skips or cleanup issues in memory for the unlocked session. You can clear it at any time.
- If you select shredding, the desktop app first checks the vault header, the index and their latest backups. If a check fails, cleanup pauses and the remaining originals stay in place. Before deleting an original, RustVault reads back the vault copy and verifies both files. Large files take longer to verify. Skipped files, changed or replaced originals, files with additional hard links and nonempty folders remain in place.

### Search and tags

- Press `Ctrl+F` or tap the magnifying glass to search part of a file name, folder name, or tag. Search covers the entire vault at the root and includes subfolders inside a folder. You can limit it to the current folder or switch to the entire vault. Results show the parent path.
- Right-click an item or tap `⋮` and choose **Edit tags**. Select multiple files and folders to add or remove tags in one step. A label marked `1/3` applies to one of the three selected items. Untouched labels stay as they are. Tagging a folder leaves its contents unchanged.
- Click a tag on an item or choose tags in the search bar. **Any tag** finds items tagged Travel, Family, or both. **All tags** requires both. Combine tags with a keyword and a file category to narrow results.
- Tags live in the encrypted index. Existing vaults open directly. After adding folder tags, avoid writing to that vault with an older build that lacks folder tag support. It may discard the new labels when it saves the index.

### Organizing a large vault

- **Browse** by name in ascending order. The footer shows the total and page number. Enter a page number to jump, choose 50, 100 (default), or 200 items per page, or switch to continuous scrolling. On narrow screens, use the arrow beside the second column to change its field.
- **Import from disk** by dropping files into **All Files**. Choose the current folder or pick another destination from the folder tree. From a category or search result, choose the destination first. Dropping keeps the source files on disk.
- **Reveal in Folder** opens the exact file’s location from search or a category. The file comes into view and is briefly highlighted, even on a later page or in continuous scrolling mode.
- **Select with a mouse** in the desktop app or a writable WebUI session. Drag from a gap between cards or the blank part of an unselected row in the Name column. Hold `Ctrl` as you start dragging to toggle the items in the box. Move the pointer to the top or bottom edge to scroll. Click empty space or press `Esc` to clear the selection. On touchscreens, use **Select**.
- **Drag to move** one item or a selection onto a folder, a pinned sidebar folder, or a parent in the breadcrumb trail. Drop on **All Files** to move to the root. Check the destination shown by the pointer before releasing. Press `Esc` during a drag to cancel and keep the selection.
- **Track desktop exports** by filename, bytes written and percentage. Exports with multiple files also show a completed file count. If you close a preview while exporting, progress stays visible in the library.
- **Select → Batch rename** previews prefixes, suffixes, literal replacements, or numbered names in display order. Files keep their extensions. On numbered pages, selection applies to the current page. Use continuous scrolling to select across loaded pages.
- **File tools → Name conflicts** previews a fix for older vaults. Files and folders share a case-insensitive namespace within each folder. The oldest keeps its name. Imports, moves, and restores add numbers such as `photo (1).jpg`, while creation and manual renaming report conflicts.
- **File tools → Space usage** shows nested folders with gray headers. Block area indicates size and color identifies file type. Select a header to zoom in, or choose a file to see its path, size and share, then locate it in the library. You can also group by type or view the largest files. Encrypted size includes thumbnails. Original size uses the bytes before encryption. The Recycle Bin is listed separately. The map excludes the index, backups and filesystem allocation overhead.
- **File tools → Duplicates** excludes the Recycle Bin. Quick scan hashes decrypted chunks in memory for files with matching sizes. **Same size** lets you compare two different versions. On the **Exact** tab, remove one copy or select several. After confirmation RustVault checks each file byte for byte against a retained copy before moving it to the Recycle Bin. Permanent deletion reclaims the space.
- **Deep scan** also looks for similar images, videos, audio and text, even when sizes differ. It samples image colors, four video frames, three audio segments, or text fragments locally. Filter by type, compare previews or inspect skipped files. Always review the originals, even at a score of 100. Large collections use candidate filtering and show up to 1,000 pairs. Samples and fingerprints stay in memory.
- **Review results** by file type in Exact, Same size, Similar files and Skipped. A matching group keeps all its members visible for comparison. Circles pick two versions to compare. In a writable session, use a file’s bin icon to move it alone, or tick checkboxes and confirm the listed paths together. Each file counts once, even in multiple pairs. Switching filters clears the selection. Review unverified files carefully before confirming.
- **File tools** opens in the main pane. Use the back arrow to return to your previous file list. You can browse while a scan runs, then return to **Duplicates** to check progress or review the results. Rescan for new or edited content. Results stay in memory until you lock the vault, sign out, close the app or reload the page.
- **Video playback mode** cycles through **Stop at end** (default), **Repeat one** and **Play in order** using the button beside Settings. Sequential playback follows the current filters and sort order, skips other file types, continues across pages and stops at the last video.
- **File tools → Browsing preferences** controls file and folder thumbnails separately. Turn on **Blur thumbnails** to adjust blur strength and transparency using a sample image. Higher transparency makes thumbnails fainter. These settings apply to lists, grids, folder covers and scan results. Previews and side-by-side comparisons stay clear. The desktop app and each browser save their own preferences.
- **Photo preloading** starts as soon as the current photo is decoded. RustVault prepares up to 12 nearby photos, favouring the direction you’re browsing, and reuses recently viewed photos when space permits. It estimates the extra memory needed from pixel dimensions and file sizes, with a budget of up to 512 MiB on desktop and smaller budgets on touch or low-memory devices. It drops preloads when the preview closes or the page is hidden, and pauses them when the browser reports Data Saver or a 2G connection.

## Portable edition

The portable app keeps its preferences in `Data/prefs.json`, its default vault in `Data/Vault` and its WebView2 profile in `Data/WebView` next to the executable. Separate folders have independent settings. Windows and the browser runtime may still keep system records.

- **Existing vault** · ZIPs published through v0.1.6 shared the installed app’s settings. On the portable login screen, choose **Switch** to open your existing vault in place. RustVault leaves the original files where they are.
- **Moving** · Fully exit RustVault from the tray and copy the entire portable folder. Vaults inside it use relative paths. External vaults keep their original locations and need a separate backup.
- **Manual updates** · Back up your vault, quit the app, then replace the executable. Keep `Data` and any custom vault folders. Deleting the portable folder also deletes the default vault.

## Software updates

On Windows x64, unlock the desktop app and open **Settings → About → Check for updates**. RustVault checks the [latest stable GitHub release](https://github.com/holydoooge/rust-vault/releases/latest) and selects the matching edition. Optional startup checks run once on the first desktop unlock after launch. They are off by default. Checking sends no vault contents, paths or credentials. The LAN WebUI cannot update the host.

Choose **Download update** to verify the publisher’s signed checksum list and the package’s SHA-256. Confirm when you are ready to lock the vault and stop WebUI. The installed edition opens the Windows installer. The portable edition replaces its program in place and restarts, keeping `Data` and custom vault folders. Versions up to 0.1.11 need a manual upgrade to get this feature.

Maintainers can follow the [signed release instructions](docs/software-updates.md) to prepare both editions.

## Start at Windows sign-in

In **Settings → General**, each edition can start when the current Windows user signs in. Enabling this option creates a shortcut in `shell:startup` named `RustVault.lnk` or `RustVault Portable.lnk`. Disabling it removes that edition’s shortcut. Choose **Minimize to System Tray** to start in the tray. RustVault still requires you to unlock the vault.

This setting stays on the computer. Turn it off before moving or removing the app. If you move a portable copy first, enable startup from its new location and confirm the change. The drive must be available at sign-in.

RustVault does not write to the registry for startup. If an older installation already has a registry startup entry, turn off startup in that version first to avoid launching twice.

## Build from source

Run these commands in **PowerShell on 64-bit Windows**. The desktop app embeds the web interface, so build `ui/dist` before compiling the app. To run only the core library tests, skip to [Development and testing](#development-and-testing).

### 1. Set up the toolchain

- Git, stable Rust with the MSVC toolchain, Visual Studio C++ Build Tools, and the Windows SDK
- Node.js with npm. Use version 24.15 or later in the 24.x series, or 26.x.
- vcpkg, LLVM with `libclang.dll`, and the Microsoft Edge WebView2 Runtime

```powershell
git clone https://github.com/holydoooge/rust-vault.git
Set-Location rust-vault
vcpkg install "ffmpeg[avcodec,avformat,swresample,swscale,x264]:x64-windows-static-md"
```

Set the `VCPKG_ROOT` and `LIBCLANG_PATH` environment variables as shown in the [sample Cargo configuration](.cargo/config.toml.example). Alternatively, copy the sample and edit both paths to match your installation. Git ignores the local configuration file.

```powershell
if (-not (Test-Path .cargo/config.toml)) {
    Copy-Item .cargo/config.toml.example .cargo/config.toml
}
```

### 2. Build and run

```powershell
npm.cmd --prefix ui ci
npm.cmd --prefix ui run build
.\scripts\check-toolchain.cmd
cargo build --locked --release -p rust-vault-app -p rust-vault-portable --bins
.\target\release\rust-vault-app.exe
```

For portable use, copy `target/release/rust-vault-portable.exe` out of the build directory before running it. This protects your vault when you clear build artifacts. Both launchers share the same Rust library. The portable launcher compiles its [SVG source](crates/rust-vault-portable/portable.svg) into Windows icons.

If the toolchain check reports missing FFmpeg headers, verify the vcpkg installation path and the `x64-windows-static-md` triplet. If it cannot find `libclang.dll`, point `LIBCLANG_PATH` to the directory containing that file.

## Create your first vault

1. Choose an empty folder outside the source tree and set a master password.
2. Open **Settings → Security & Recovery** and select **Generate Recovery Key**. Keep the `.rvkey` file or a printed recovery card offline, separate from the vault.
3. Import a few sample files and keep the originals. Lock and unlock the vault, preview the files, then export them and compare the copies with the originals. Do this before enabling the option to delete originals after import.

> [!IMPORTANT]
> A recovery key can reset your master password. You still need a separate backup of your files. Quit RustVault completely, then back up the entire vault folder to another location. If you lose both the master password and a valid recovery key, there is no online recovery service.

### Login cooldown

After five incorrect master passwords, wait 10 seconds before trying again. Each further mistake doubles the wait, up to five minutes. A successful login or 15 minutes without another failure resets that counter. A valid recovery key still works during the wait.

The desktop app keeps a separate counter for each vault, including across normal restarts. The LAN WebUI counts failures in memory by client IP address. Refreshing the page keeps the countdown. The limit applies to sign-in through RustVault. Keep using a strong master password to protect copies of your vault.

### Inside the vault folder

RustVault uses Argon2id to derive a key from your master password and XChaCha20-Poly1305 to encrypt data. Files are stored in chunks so the player can read just the sections it needs.

| Path | Contents |
| --- | --- |
| `vault.meta.json` | Vault header needed to unlock the vault |
| `index.enc` | Encrypted file and folder index, including tags and Recycle Bin entries |
| `blobs/` | Encrypted file contents and thumbnails |
| `.meta_backups/` | Rolling backups of the vault header and index |
| `vault.config.json`, `tls/` | Local settings, the HTTPS certificate, and its private key |
| `.rustvault-login.json` | Desktop failure count and last failure time, removed on successful desktop login |

Exported files are unencrypted. Manage them separately, along with any originals you keep, clipboard contents, and copies saved on other devices.

## Local network access

1. Unlock the vault on your PC and open **Settings → LAN WebUI**. For browsing photos or playing videos, you can enable **LAN Read-Only Mode**.
2. Select **Start HTTPS Server**. On a device connected to the same network, open one of the addresses shown in the app. The default port is `8443`.
3. The server uses a self-signed certificate. Before entering your master password, compare the certificate’s SHA-256 fingerprint in the browser with the one in the desktop app. Sign in only if you can verify they match.
4. In the desktop app, you can review connected devices, end individual sessions, or stop the server. Use this feature only on a trusted local network and keep the port off the public internet.

**Download to your phone or another device** by choosing **Download** from the file menu or preview toolbar. Your browser saves the decrypted original on the device you are using. A single folder downloads as `FolderName.zip`. A ZIP of multiple items preserves the folder structure and includes the vault host’s local time in its name, for example `RustVault_2026-12-30_02-31-54.zip`. Use the browser to track or cancel the transfer. LAN Read-Only Mode disables WebUI downloads. Only save unencrypted copies on trusted devices.

**To use your phone while away from your PC**, enable **Allow Web Sign-In While the Desktop App Is Locked** in **Settings → LAN WebUI**. Start the server, choose **Lock Now** on the desktop, and leave RustVault running. Entering the master password on your phone signs in only that browser. The option is off by default, so new web sessions normally require an unlocked desktop.

The desktop and each browser session have separate idle timers. Locking the desktop leaves active browsers signed in. Signing out ends only the current browser session, including tabs that share its login cookie. To disconnect all browsers, revoke all LAN sessions or stop the server. Quitting the app or switching vaults ends all sessions. The server holds the vault keys in memory while any session is active and releases them when the last session ends.

**If you sign out while offline**, the current tab hides the vault immediately. It remembers only that sign-out is pending and retries when the connection returns. Until the server confirms sign-out, other tabs may still have access. To end the session from the PC, revoke it in LAN WebUI settings.

## Development and testing

### Core library

From the repository root, run the following commands with Rust and the platform build tools installed. These tests run without Node.js, FFmpeg, or a frontend build.

```powershell
.\scripts\check-toolchain.cmd --headless
cargo test --locked -p vault-core --no-default-features --lib --test listing_regressions --test organization --test search_tags --test storage_consistency --test operation_lifecycle --test import_rules
```

### Frontend

After installing the frontend dependencies, run the type checks and unit tests.

```powershell
npm.cmd --prefix ui run typecheck:tests
npm.cmd --prefix ui test
```

### Project layout

| Directory | Contents |
| --- | --- |
| [crates/rust-vault-portable](crates/rust-vault-portable) | Portable Windows launcher and SVG icon resources |
| [crates/vault-core](crates/vault-core) | Encrypted storage, file indexing, media processing, the LAN server, and integration tests |
| [src-tauri](src-tauri) | Desktop windows, system tray, OS integration, and Tauri commands |
| [ui/src](ui/src) | Shared desktop and web interface, media players, and API adapters |
| [scripts](scripts) | Windows toolchain checks |

## Reporting issues

Include your OS and browser versions, steps to reproduce the problem, and the expected and actual results. For file-specific issues, use a small sample you can share publicly. Redact usernames, local paths, filenames, and network addresses from screenshots and logs. Never upload a real vault, master password, recovery key, recovery card, or private key.

## Contributors

[**holydoooge**](https://github.com/holydoooge) maintains RustVault and guides its design. Two AI assistants contributed to development.

- **GPT** (OpenAI Codex) helped review code, fix bugs, run tests, and prepare releases.
- **Gemini** (Google) helped implement features and fix bugs.
