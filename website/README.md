# Amana website

The presentation site: static files in `dist/`, in French (`index.html`) and English (`en.html`). No build step.

Preview it locally:

```sh
cd website/dist
python3 -m http.server 8000   # http://localhost:8000
```

## Screenshots

The images in `dist/assets/fr/` and `dist/assets/en/` are taken from the web app on the running development stack and its test fixtures (`client/e2e/fixtures`), on a desktop and on a phone, by the client's Playwright project `site`:

```sh
cd client
bun run site:screenshots
```

Look at them before committing: they replace the previous ones. The fixture mail is French in both languages; only the interface changes.

## Font

`dist/assets/onest.woff2` is [Onest](https://github.com/simpals/onest), under the SIL Open Font License 1.1: see `dist/assets/onest-OFL.txt`.
