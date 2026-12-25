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
- **Ratings, notes, and tags.** Rate each game, write personal notes, and add tags. Each tag appears under
  Collections in the sidebar.
- **Scan a folder for games.** Settings → *Scan a folder for games* finds `.exe` files. Review the list, then add
  only the ones you approve.
- **Backups.** Settings → *Export backup* copies the whole Game folder. *Import backup* adds games from a backup
  (games that clash with an existing id get a new one).
- **Launchers.** If a game starts through a launcher that exits right away, Game Lord keeps tracking until the
  game's executable closes (Windows).

## Development

```bash
npm install
npm start          # run in development
```

## Tests

```bash
npm test           # unit tests for the library, backups, folder scan, and playtime splitting
```

## Installer and code signing

`npm run dist` produces an installer (`dist/GameLord-Setup-<version>.exe`) and an unpacked build.
The installer lets you choose the install folder and does not delete your library on uninstall.

Code signing is optional. To sign the app in GitHub Actions, add two repository secrets:

- `WIN_CSC_LINK`: your code-signing certificate (`.pfx`), base64-encoded or as a URL
- `WIN_CSC_KEY_PASSWORD`: the certificate password

Without these secrets, the build is unsigned and the workflow says so in its log. The publisher name is
"Master Mango".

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
