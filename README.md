# webterm

Use a web UI from a terminal. webterm drives a headless Chromium and draws the
page in character cells, so a browser-only admin console can be used over SSH
on a machine where you only have a shell.

```
curl -fsSL https://raw.githubusercontent.com/prashanshan6/webterm/main/install.sh | sh
webterm https://grafana.example.internal
```

[![webterm in Windows Terminal: a Google search, Wikipedia, and copying text in Select mode](docs/demo.gif)](docs/demo.mp4)

The recording above is webterm running in Windows Terminal; click it for the
[video](docs/demo.mp4).

Page text is drawn as real terminal characters, so it is as sharp as anything
else in your terminal. Backgrounds, images and icons are shown at full
resolution in terminals with an image protocol, and with block characters
everywhere else (cmd, macOS Terminal); see [Sharper images](#sharper-images).

## Install

On Linux (x86-64, including WSL) and macOS (Apple Silicon or Intel):

```
curl -fsSL https://raw.githubusercontent.com/prashanshan6/webterm/main/install.sh | sh
```

This downloads the latest release (100 to 200 MB: webterm and the browser it
drives), checks it against its checksum, and installs it for your user in
`~/.local/lib/webterm`, with the `webterm` command in `~/.local/bin`. Root is
not needed. It finishes by checking that the browser can run here and, if
shared libraries are missing, prints the command that installs them.

- **Update**: run the same command again.
- **A particular version**: `curl ... | WEBTERM_VERSION=0.1.1 sh`.
- **Remove**: `rm -rf ~/.local/lib/webterm ~/.local/bin/webterm`, and
  `~/.local/share/webterm` for the saved browser profile.
- **Prefer to read a script before running it?** It is
  [install.sh](install.sh), about a hundred lines.

Other ways to run it: [Docker](#run-it-with-docker), a
[machine without internet access](#deploy-to-a-machine-without-internet-access),
or [from source](#run-it-from-source). There is no ready-made build for
Linux on ARM (no browser build exists for it) or for Windows outside WSL.

On macOS, the default Terminal shows images as coloured blocks; use iTerm2
or another terminal with an image protocol for sharp ones (see
[Sharper images](#sharper-images)).

## How it works

1. A stylesheet injected into every page swaps all fonts for a generated font
   whose glyphs are blank and exactly half an em wide. The browser then lays
   text out on the same grid the terminal uses, and no text appears in
   screenshots.
2. Each frame takes a screenshot (backgrounds, images, borders) and a DOM
   snapshot (where every piece of text is, its colour, what covers it).
3. The two are merged into a grid of cells, and only the cells that changed
   are written to the terminal.
4. Keys and mouse events from the terminal are sent to the page as real input
   events, so forms, shortcuts and JavaScript handlers behave as in a browser.

Because the page is re-laid-out on a character grid, all text is one size and
pages look like a terminal rendition of the site, not a pixel copy.

## Run it from source

Requires [Bun](https://bun.sh) and any Chromium-family browser (Chrome, Edge,
Chromium, or `chrome-headless-shell`).

```
bun install
bun src/cli.ts https://example.com
bun src/cli.ts --dump --plain https://example.com    # print one frame and exit
```

## Run it with Docker

The image holds webterm, the browser and the libraries the browser needs
(linux/amd64).

```
docker run -it --rm ghcr.io/prashanshan6/webterm https://example.com
```

- **A service on the Docker host**: add `--network host` (Linux) and use
  `http://localhost:8080`, or use `http://host.docker.internal:8080` with
  Docker Desktop.
- **Keep sign-ins between runs**: `-v webterm-data:/data`. Without it every
  run starts with a fresh browser profile.
- **Downloads and uploads**: `-v "$PWD":/work`. Downloads appear in
  `webterm-downloads` in that directory; upload paths are relative to it.
  The image runs as user 1000, which must be able to write there.
- **In Kubernetes**, as a throwaway pod that can reach in-cluster services:

  ```
  kubectl run webterm -it --rm --restart=Never \
    --image=ghcr.io/prashanshan6/webterm -- http://my-app.my-namespace.svc
  ```

The browser runs without its own sandbox inside the container (see
[Security](#security)); the container is the boundary. Pull the image again
from time to time: it contains the Chromium that was current when it was
built.

## Deploy to a machine without internet access

On a machine with internet access, download `webterm-linux-x64.tar.gz` from
the [latest release](https://github.com/prashanshan6/webterm/releases/latest),
or build it yourself:

```
bun run bundle
```

Either way you have `webterm-linux-x64.tar.gz` (about 170 MB): the webterm
executable plus `chrome-headless-shell`. Node and Bun are not required on the
target. Copy the archive over, then:

```
tar xzf webterm-linux-x64.tar.gz
./webterm/webterm --doctor            # checks the browser's shared libraries
./webterm/webterm http://localhost:8080
```

**The browser needs system libraries that a minimal server does not have.**
Chromium links against NSS, ATK, GBM, ALSA and several X11 libraries even
when headless. `--doctor` lists the ones that are missing and prints the
install command. The archive does not contain them, so on a machine with no
package repository they have to be brought over separately.

Measured on a minimal Rocky Linux 8.10 image (glibc 2.28), 16 libraries were
missing; after this, webterm ran:

```
dnf install alsa-lib at-spi2-atk at-spi2-core atk libX11 libXcomposite libXdamage \
  libXext libXfixes libXrandr libxcb libxkbcommon mesa-libgbm nspr nss nss-util
```

The same libraries on Ubuntu 24.04 (drop the `t64` suffixes on older
releases):

```
apt-get install libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
  libgbm1 libnspr4 libnss3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
  libxfixes3 libxkbcommon0 libxrandr2
```

Tested on Ubuntu 24.04 and Rocky Linux 8.10, x86-64. Systems older than
glibc 2.28 (RHEL 7, for example) have not been tried.

Notes for servers:

- **root**: Chromium cannot sandbox itself as root, so webterm starts it with
  `--no-sandbox` when run as root. Prefer an unprivileged user where possible.
- **Self-signed TLS**: pass `--insecure` to accept invalid certificates.
- **No fonts installed**: handled. webterm gives the browser one bundled font,
  without which Chromium crashes on any page containing a form control.
- **Logins** persist in the profile under `~/.local/share/webterm`. Use
  `--temp-profile` for a throwaway session, and `--profile <dir>` to run more
  than one session at a time (a profile can only be open once).
- **ARM**: Chrome for Testing publishes no Linux ARM build. Install the
  distribution's Chromium and pass `--browser <path>`.

## Keys

| Key | Action |
| --- | --- |
| `Ctrl+L` | Enter an address (clicking the status bar does the same) |
| `Ctrl+F` | Label everything clickable; type a label to activate it |
| `Alt+Left`, `Alt+Right` | Back, forward (or click `<` and `>` in the status bar) |
| `Ctrl+R`, `F5` | Reload (or click `Reload` in the status bar) |
| `Tab`, `Shift+Tab` | Move focus between fields and links |
| `Enter` or `Space` on a drop-down | Open it as a menu |
| `Ctrl+S`, or click `Select` in the status bar | Select mode: drag over text to copy it |
| `Ctrl+C` | Copy the selected text to your clipboard |
| `Ctrl+Q` | Quit (`Ctrl+C` never quits) |

Everything else goes to the page, including the mouse (click, drag, wheel)
where the terminal reports it. Pasting into the terminal pastes into the
focused field.

Normally the mouse only clicks: pressing and releasing is a click at the cell
that was pressed, even if the pointer slips a little, so a link is never
mistaken for the start of a drag. Releasing more than a few cells away
cancels the click. Dragging things on a page (sliders, drag and drop) is not
supported; a focused slider can be moved with the arrow keys.

To copy text, enter Select mode with `Ctrl+S` or the `Select` button, then
drag over the text. The selection follows the page's text the way a browser's
does, not the screen rows: dragging down a column or a panel selects that
column or panel only, whatever is beside it, and dragging from one panel onto
another selects everything between the two in page order. The characters
under both ends are included, in either direction. An end that is not on a
character (past the end of a short line, on a blank row, in a panel's
padding) takes the nearest text of the panel it is in.

Releasing the button copies the highlighted text and returns to normal; `Esc`
leaves without copying. Nothing on the page is clicked while in Select mode.
A line the page wrapped is copied as one line, so a long value or command
comes out whole. The text is read from the screen, so anything visible can be
copied (link text, field values, labels a page marks as unselectable) and
only what is visible: text scrolled out of view is not included.
Double-clicking a word, or `Ctrl+A` in a field, followed by `Ctrl+C` also
copies.

Copied text is sent to the clipboard of the terminal you are sitting at
(OSC 52), so it works over SSH; Windows Terminal, WezTerm, kitty and iTerm2
support it, macOS Terminal does not. Holding `Shift` while dragging uses the
terminal's own selection instead, which sweeps whole screen rows.

While a page loads or has requests in flight, the status bar shows a spinner
and "Loading". The caret is drawn as a solid block.

Page dialogs appear in the status bar: `alert` waits for Enter, `confirm` for
`y` or `n`, and `prompt` asks for text there. Activating a file input asks for
a path, relative to the directory webterm was started in. Downloads are saved
in `webterm-downloads` under that directory (`--downloads <dir>` changes
where); a download never replaces a file that is already there.

## Options

```
--dump             Print one frame to stdout and exit (no interaction)
--plain            With --dump: text only, no colour codes
--cols, --rows     Size in cells (default: the terminal's size)
--cell <px>        CSS pixels per cell width, 6-12 (default 8); larger values
                   fit more of a page on screen
--color <mode>     truecolor, 256, 16 or none (default: detect)
--graphics <mode>  auto, kitty, iterm, sixel or off (default auto)
--insecure         Accept invalid or self-signed TLS certificates, on every
                   site visited in the session
--downloads <dir>  Where downloads are saved (default: webterm-downloads)
--no-sandbox       Run the browser without its sandbox (see Security)
--browser <path>   Browser binary to use
--profile <dir>    Browser profile directory
--temp-profile     Use a throwaway profile
--log <file>       Write a diagnostic log of input and actions; typed
                   characters and URL query strings are not recorded
--install-browser  Download chrome-headless-shell for this machine
--doctor           Check that the browser and its libraries are usable here
```

Colour depth is detected by asking the terminal, because environment
variables such as `COLORTERM` are not forwarded over SSH. If colours look
wrong, set `--color` explicitly.

## Sharper images

By default (`--graphics auto`) webterm asks the terminal which image protocol
it has (Kitty graphics, iTerm2 inline images, or Sixel) and sends the page
picture through it. Text is still drawn as characters on top, so it stays
selectable and cheap to update; only the strips of the picture that changed
are re-sent. Terminals with no image protocol get block characters.

Sixel has been used in Windows Terminal; the Kitty and iTerm2 paths are
covered by tests but have not been tried in those terminals. Images need more
bandwidth than block characters; `--graphics off` turns them off on a slow
link.

With Sixel and iTerm2 images, each character is an opaque cell over the
picture, so a border that passes directly behind a label is interrupted
there.

## Security

webterm shows you pages you do not control, in a terminal, which acts on
control sequences in what it is sent. What it does about that:

- **Nothing a page says reaches the terminal as a control sequence.** Page
  text, titles, dialog messages, the default answer of a `prompt`, menu
  entries and download names are stripped of control characters (and of
  text-direction overrides) before they are drawn. The log and error
  messages are treated the same way.
- **A page cannot write among your files.** A page can start a download on
  its own, under any name. Downloads go to their own directory, under a
  cleaned name (no path, not hidden), and never replace an existing file.
- **The clipboard is only written when you copy.** Pages cannot read it.
- **The browser is controlled over a private pipe**, not a network port.
  Setting `WEBTERM_WEBSOCKET` switches to a local debugging port, which any
  user on the machine can connect to; it is for debugging only.
- **The profile directory is readable only by you.** It holds sign-in
  cookies. Use `--temp-profile` on a shared account.

What remains yours to decide:

- **The sandbox.** As root, and with `--no-sandbox` (which most containers
  need), Chromium runs without its sandbox: a page that exploits a browser
  bug then has that user's access to the machine. Run as an unprivileged
  user where you can, and keep `--no-sandbox` for containers and sites you
  trust.
- **The browser's age.** The bundle contains the Chromium that was current
  when it was built and does not update itself. Rebuild the bundle (or pull
  a new image) regularly; `webterm --doctor` prints the version in use.
- **`--insecure`** turns off certificate checking for every site in the
  session, not only the one you meant it for.

## Known limits

- One tab. Links that open a new window load in the same view.
- Content inside cross-site iframes is shown as blocky pixels, without
  readable text.
- Native pop-ups that headless Chromium does not draw (date and colour
  pickers) are not shown; type the value instead. Drop-downs are handled.
- HTTP basic authentication: an address you enter that needs it asks for a
  user name and password in the status bar (or put them in the URL,
  `http://user:password@host/`). A link that leads to a protected page shows
  the browser's error page instead; enter that address directly.
- A page's own "copy" buttons do not reach your clipboard; select the text
  and press `Ctrl+C` instead.
- No audio or video.
- Running webterm natively on Windows has only been exercised through the
  test suite, not in a console window; mouse input may not work there.
  Connecting from Windows to webterm on a Linux machine over SSH is the
  intended setup.

## Development

```
bun test                 # unit tests and end-to-end tests against a real browser
bun run typecheck
bun scripts/preview.ts <url> out.png    # draw the cell grid as an image
python tools/make_font.py               # regenerate the layout font (needs fonttools)
```

Source layout:

| File | Role |
| --- | --- |
| `src/chrome.ts`, `src/cdp.ts` | Find and launch the browser; DevTools protocol client |
| `src/inject.ts` | Stylesheet and scripts that run inside the page |
| `src/scene.ts` | DOM snapshot to drawing operations (text, boxes, clipping, stacking) |
| `src/compose.ts`, `src/grid.ts` | Screenshot plus scene to cells; cells to escape sequences |
| `src/session.ts` | One browser tab: frames, input, dialogs, crash handling |
| `src/app.ts` | The interactive screen: status bar, prompts, link labels, menus |
| `src/select.ts` | Select mode: which cells a drag selects, and their text |
| `src/terminal.ts`, `src/input.ts`, `src/keys.ts` | Terminal setup, input decoding, key translation |
| `src/graphics.ts` | Kitty, iTerm2 and Sixel image encoders |

## License

[MIT](LICENSE). The bundle and the container image also contain
chrome-headless-shell, which is distributed under Chromium's own licences.
