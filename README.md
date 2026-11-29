# Stylist App (web)

The Closet Stylist web app, served by GitHub Pages. This folder is generated: do not edit it by hand.

- Source: the app is `closet/index.html` + `closet/rules.js` in the project, wrapped by `closet/dev/build-web.mjs`. `platform.js` swaps the Claude artifact's storage for the owner's Dropbox.
- Closet data and photos live in the owner's Dropbox (`Apps/<app name>/closet.json` and `photos/`), never in this repo.
- `spike/` is the earlier test page for Pages, Safari and Dropbox.

Never commit API keys, tokens or closet data here.
