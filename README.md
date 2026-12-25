# Game Lord

A Windows desktop app for launching your games and tracking how long you play them.
It is built from the Game Lord "Archive" concept: Home, All games, Favorites, and Playtime pages.

## Features

- **`games` folder.** On first launch Game Lord creates a `games` folder in its data directory
  (Windows: `%APPDATA%\Game Lord\games`; the path is also shown via "Open games folder" in the sidebar).
  The built-in games are seeded there, one subfolder per game with a `meta.json` file.
- **Name, picture, and background.** Every game can be renamed, given a profile picture (shown on its
  cover card and detail view), and a background image (replaces the generated cover art).
- **Real launching.** Set a game's executable (`.exe`, `.bat`, `.cmd`) and press **Play**. Game Lord starts it
  and tracks the session automatically; the time is saved when the process exits.
- **Playtime statistics.** Daily charts (7 and 30 days), today / last 7 days / all-time totals,
  and a per-game breakdown. Sessions that cross midnight are split across days.
- Favorites, search, genre and source filters, and a grid/list library view.

## Development

```bash
npm install
npm start          # run in development
```

## Building the Windows app

```bash
npm install
npm run dist       # produces dist/win-unpacked/Game Lord.exe
```

`npm run dist` uses electron-builder with the `dir` target, which produces an unpacked folder containing
`Game Lord.exe` (no installer, so no Wine is needed). Run it on Windows, or on Linux/macOS with
internet access to the Electron release host. The build downloads the Windows Electron runtime.

## Data layout

```
<userData>/games/
  emberfall/
    meta.json        # title, genre, theme, description, favorite, executable path, playtime history
    pfp.png          # profile picture (optional)
    bg.png           # background image (optional)
```
