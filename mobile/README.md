# Amana mobile

The Android, iOS and web app uses Expo and TypeScript. Edit `App.tsx` to change the home screen.

From `mobile/`, install dependencies and start the development server with Bun.

```sh
bun install --frozen-lockfile
bun start
```

Open the QR code in Expo Go on a device connected to the same Wi-Fi network. For local development with an Android emulator, press `a` in the terminal. On macOS with Xcode installed, press `i` to open the iOS Simulator.

Press `w` in the running Expo terminal to open the app in a browser. To start directly in the browser, run `bun run web`.

Run `bun run typecheck` to check the TypeScript sources.
