# Game Lord

A Windows desktop app for launching your games and tracking how long you play them.
It is built from the Game Lord "Archive" concept: Home, All games, Favorites, and Playtime pages.

## Features

- **First launch setup.** Game Lord asks where to create a folder named `Game`. Every game is stored inside it.
- **Everything is saved in the Game folder.** Each game has its own subfolder with its name, genre, pictures,
  executable path, favorite flag, and daily playtime. Uninstalling the app leaves this folder alone, so reinstalling
  and choosing the same location restores your library and statistics.
- **Name, picture, and background.** Every game can be renamed, given a profile picture, and a background image.
- **Real launching.** Set a game's executable (`.exe`, `.bat`, `.cmd`) and press **Play**. Playtime is tracked
  automatically and saved when the process exits.
- **Playtime statistics.** Daily charts (7 and 30 days, or all time from the first day you played), today / last 7 days /
  all-time totals, a per-game breakdown, a year calendar of daily playtime, and a day breakdown listing which games you
  played on any chosen day and for how long. Pick a day with the arrows or the date box, or click a bar in the daily
  chart, a point on the timeline, or a day in the calendar; the running session is included live.
- **Saved sessions.** Each game's detail shows its finished sessions: date, time, length, and the per-minute CPU and
  memory samples recorded while it ran. Session history is kept for the last 40 sessions per game.
- **Fixing playtime by hand.** *Add playtime* on a day card, or *Adjust playtime* in a game's detail, sets how long a
  game was played on one day; it can also clear a day that was recorded by mistake.
- **Export playtime.** Settings → *Export playtime* saves every played day as CSV or JSON (hidden games stay out).
- Favorites, search, filters, and a grid/list library view. The library filter also narrows by status.
- **Status.** Each game can be marked Playing, Backlog, Completed, or Dropped, and the library can be filtered by it.
- **Select and edit many at once.** *Select games* in the library turns on multi-select: tick cards to set a genre,
  favorite, or tag on all of them, or remove them together.
- **Ratings, notes, and tags.** Rate each game, write personal notes, and add tags. Each tag appears under
  Collections in the sidebar, where *Manage* renames, deletes, or merges tags. Genres are not limited to the built-in
  six: pick “+ New genre…” in a game's editor to add your own.
- **Drag and drop.** Drop an image onto a game's editor to use it as the background or profile picture, or drop an
  `.exe` or `.lnk` file to set the executable.
- **Process monitor.** While a game runs, a small window shows its CPU, memory, and event log. Turn *Open the process
  monitor when a game starts* on in Settings to show it automatically.
- **Scan a folder for games.** Settings → *Scan a folder for games* finds `.exe` files (and `.lnk` shortcuts, which
  resolve to the game they point at). Review the list, then add only the ones you approve.
- **Vault.** Hide a game from the library behind a PIN. The Vault hides games inside the app; the files themselves
  stay in the Game folder, so it is a privacy screen, not encryption.
- **Backups.** Settings → *Export backup* copies the whole Game folder. *Import backup* adds games from a backup
  (games that clash with an existing id get a new one). The Vault PIN file is never part of a backup.
- **Launchers.** If a game starts through a launcher that exits right away, Game Lord keeps tracking until the
  game's executable closes (Windows).
- **Robust saves.** A game's `meta.json` is written next to a `.bak` copy, so a failed write never loses the game.
  If a folder cannot be read, Settings says which one and why.
- **Comfort settings.** Larger text for small screens, a remembered window size, position, and full screen state,
  and a confirmation before closing the app while a game is still running.
- **Keyboard shortcuts.** `Ctrl+K` search, `Ctrl+P` playtime, `Ctrl+H` home, `Ctrl+G` all games, `Ctrl+F` favorites,
  `Ctrl+N` add game, `Ctrl+,` settings, `F11` full screen, `Esc` close.

## Development

```bash
npm install
npm start          # run in development
```

## Tests

```bash
npm test           # unit tests for the library, backups, folder scan, and playtime splitting
```

## Installer

`npm run dist` produces an installer (`dist/GameLord-Setup-<version>.exe`) and an unpacked build.
The installer lets you choose the install folder and does not delete your library on uninstall.
The app is not code-signed. The publisher name is "Master Mango".

## Building the Windows app

```bash
npm install
npm run dist       # produces dist/win-unpacked/Game Lord.exe
```

The GitHub Actions workflow in `.github/workflows/build-windows.yml` builds the app on a Windows runner
and publishes it as a downloadable artifact.

## Data layout

```
<chosen location>/Game/
  <game-id>/
    meta.json        # name, genre, theme, description, favorite, executable path, playtime history
    pfp.png          # profile picture (optional)
    bg.png           # background image (optional)

<per-user app data>/config.json   # remembers which Game folder to use
```
