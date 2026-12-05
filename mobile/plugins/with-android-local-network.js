const { AndroidConfig, withAndroidManifest, withDangerousMod } = require('expo/config-plugins');
const fs = require('node:fs/promises');
const path = require('node:path');

const reference = '@xml/amana_local_network';
const policy = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">issuerd.localhost</domain>
        <domain includeSubdomains="false">keycloak.localhost</domain>
    </domain-config>
</network-security-config>
`;

// The local Compose stack uses HTTP on loopback. adb reverse connects only
// the selected device to those ports. Other origins must still use TLS.
module.exports = function withAndroidLocalNetwork(config) {
  const local = process.env.AMANA_ANDROID_LOCAL_PREVIEW === '1';
  config = withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    if (local) {
      app.$['android:networkSecurityConfig'] = reference;
    } else if (app.$['android:networkSecurityConfig'] === reference) {
      delete app.$['android:networkSecurityConfig'];
    }
    return mod;
  });
  return withDangerousMod(config, [
    'android',
    async (mod) => {
      const dir = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/res/xml');
      const file = path.join(dir, 'amana_local_network.xml');
      if (local) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(file, policy);
      } else {
        await fs.rm(file, { force: true });
      }
      return mod;
    },
  ]);
};
