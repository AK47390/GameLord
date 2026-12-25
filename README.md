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
- **Playtime statistics.** Daily charts (7 and 30 days), today / last 7 days / all-time totals, and a per-game breakdown.
- Favorites, search, filters, and a grid/list library view.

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
