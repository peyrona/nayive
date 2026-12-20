<div align="center">

# Nayive

**Your own cloud, on your own server.**

Drive, Office, eMail, Chat, Photos, Calendar and more: personal web apps you host yourself.<br>
One small Go program, no database, your data in plain files.

[**Download**](https://github.com/peyrona/nayive/releases/latest) · [Install](#install) · [Built on Ayni](https://github.com/peyrona/ayni)

<img src=".github/launcher.png" alt="The Nayive launcher" width="340">

</div>

## The apps

<table>
<tr><td><b>Files</b></td><td>Drive, Photos, Music, Movies, an image editor</td></tr>
<tr><td><b>Office</b></td><td>Write (.docx), Calc (.xlsx), Text (Markdown), quick notes</td></tr>
<tr><td><b>Talk</b></td><td>eMail, Chat with voice and video calls and translation</td></tr>
<tr><td><b>Plan</b></td><td>Calendar, Tasks, Habits, Trips, Split (shared expenses)</td></tr>
<tr><td><b>Keep</b></td><td>Contacts, Bookmarks, locked documents</td></tr>
<tr><td>✨ <b>Assistant</b></td><td><b>New:</b> an AI helper for your trips, mail and photos: it proposes, you confirm. Any OpenAI-compatible model, the server's or your own</td></tr>
<tr><td><b>Tools</b></td><td>Calculator, Language tools, Find my devices, SOS (alerts the people you choose)</td></tr>
<tr><td><b>More</b></td><td>Games (chess, checkers, solitaire, sudoku and more), search across all apps, your own web sites, an admin panel</td></tr>
</table>

## Why Nayive

- **Yours.** Your files stay on your server, as plain `.docx`, `.ics`, `.vcf` and `.json` you can read without Nayive.
- **Simple.** One static binary and a folder. No database, no containers, nothing to keep in sync.
- **Everywhere.** Installs as an app on phones, tablets and computers, with notifications. Big screens get a real desktop with windows and a taskbar.
- **For the family.** Many users, each with their own space, sharing by link.
- **Android app** for photo backup and location sharing on trips.

Works in any browser from 2024 on: Chrome or Edge 119+, Firefox 128+, Safari 18+ (iPhone and iPad too).

## Install

On a Linux server (Go is not needed):

```sh
unzip nayive.zip -d nayive        # from the latest release
cd nayive
./install.sh                      # sets up the server and a systemd service
```

Then open `http://localhost:4343/nayive/admin.html` and create the admin account.

Optional packages (`sudo apt install ...`): `ffmpeg` converts uploaded videos to MP4, `libreoffice-writer-nogui libreoffice-calc-nogui` give .odt/.ods files a .docx/.xlsx twin, `poppler-utils` lets the Assistant read PDFs.

<details>
<summary>Run from source, build the zip, deploy</summary>

Needs Go 1.27+. The UI library [Ayni](https://github.com/peyrona/ayni) is a git submodule, so clone with it:

```sh
git clone --recurse-submodules https://github.com/peyrona/nayive.git && cd nayive
mkdir -p store/config store/homes
cp store/config/server.example.json store/config/server.json
cd server/go && go run . -config ../../store/config/server.json   # http://localhost:4343/nayive/
```

- `./pack.sh` builds `nayive.zip` (`GOARCH=arm64` for a Raspberry Pi or an ARM server).
- `./deploy.sh` copies it to your own VPS; put your user, host and SSH port in `deploy.local.sh` (copy `deploy.local.sh.example`).
- Write runs on [docx-editor.dev](https://github.com/eigenpal/docx-editor); its bundle is in the repo. To rebuild it see `client/apps/write/lib/docx-editor/BUILD.md`.

| Folder | What it holds |
|---|---|
| `server/go/` | the server (Go) |
| `client/apps/` | what the browser loads |
| `client/apps/shared/ayni/` | Ayni, the UI library (git submodule) |
| `store/` | settings and every user's data (git-ignored) |
| `android/` | the Android app |
| `tools/` | build and check helpers |

</details>

## Licence

[Apache 2.0](LICENSE)
