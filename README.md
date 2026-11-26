# Classroom

## Overview

> **Note:** It is recommended that you fork the repository. Sometimes we keep it private.

This extension makes it easier to watch videos on N Prep!
When a video ends, it automatically moves to the next video.
You can enable or disable this extension from the right-click menu.

## Notice

<!-- This application supports full background playback by editing a flag in the internal code, but this may violate N Prep's terms of service, so please use at your own risk. -->

In no event shall the author or copyright holder be liable for any claim, damages or other obligation, whether in contract, tort or otherwise, arising out of or in connection with the Software or the use or other processing of the Software.

> **Disclaimer:** This extension is intended for study assistance only. The developer is not responsible for any abuse by users.

## Supported Browsers

> **Note:** For iOS devices, please use the Orion browser

- Chrome
- Edge
- Firefox
- Orion (Install from Google Webstore)

<!-- Tested on all browsers! Orion is complicated, so contact me (if you want to contact me on N-High School's Slack, follow this link https://n-highschool.slack.com/archives/C06T3T1E3C1) -->
## To School Officials

This application does not interfere in any way with ZEN Study's servers.

All data will be analyzed from the currently displayed web page and moved to the next video

## How to use

Use Node.js 24 LTS and pnpm 12.16.1 (pinned in `package.json`).
Only Biome and esbuild dependency build scripts are permitted by `pnpm-workspace.yaml`.

Install the required packages

```bash
pnpm install
```

Build the extension.

```bash
pnpm build
```

### Play reports for one month

1. Open **My Course** and select the report month you want to study.
2. On the monthly report page, click the `○月を再生` button.
3. The extension plays available required videos for that month only.

The selected month is remembered, and its button remains available on every
ZEN Study page. You can use the same button to stop or restart that month's
playback without returning to the monthly report page. Stopping, disabling the
extension, or leaving the scheduled video pauses automatic progression; it does
not fall back to ordinary chapter playback. Click the month button to rescan and
restart. If the owner tab was closed or left ZEN Study, another tab can restart
that month using the same button.

When the next required material is a confirmation test or report, the
extension leaves that chapter pending and moves to another available video in
the same month. When no known playable videos remain, it checks pending
chapters once for newly available videos and continues if it finds one. If none
are available, playback stops. Complete any remaining required tests yourself,
then click the rescan button. It never advances to another month automatically.

The month scheduler only reads the selected month's report and chapter data.
It does not directly submit playback positions, completion states, tests, or
reports.

The following process is different for each browser, so please refer to the section for your browser

### Chrome

1. clone this repository
2. Open Chrome and go to `chrome://extensions/`.
3. enable developer mode
4. click `Load unpacked`.
5. select the directory where you cloned this repository.
6. go to [https://www.nnn.ed.nico/](https://www.nnn.ed.nico/) and enjoy!

### Edge

1. clone this repository.
2. open Chrome and go to `edge://extensions/`.
3. enable developer mode.
4. click `expand and load`.
5. select the directory where you cloned this repository.
6. go to [https://www.nnn.ed.nico/](https://www.nnn.ed.nico/) and enjoy!

### Firefox

1. clone this repository
2. open Firefox and go to `about:debugging#/runtime/this-firefox`.
3. click `load temporary add-ons`
4. select `dist/firefox.zip` in the directory where you cloned this repository
5. go to `about:addons` and open the extension management.
6. enable `https://www.nnn.ed.nico access to stored data`.
7. go to [https://www.nnn.ed.nico/](https://www.nnn.ed.nico/) and enjoy!

## Acknowledgements

Special thanks to [minagishl](https://github.com/minagishl), who originally created this extension.
