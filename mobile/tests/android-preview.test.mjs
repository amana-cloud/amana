import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

test('only the Android local preview permits HTTP to the Compose loopback hosts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'amana-network-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['app.json', 'package.json', 'assets', 'public', 'plugins']) {
    await cp(join(root, name), join(dir, name), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const prebuild = (local) =>
    execFileSync(
      process.execPath,
      [
        join(root, 'node_modules/expo/bin/cli'),
        'prebuild',
        '--no-install',
        '--platform',
        'android',
        '--template',
        join(root, 'node_modules/expo/template.tgz'),
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          CI: '1',
          EXPO_OFFLINE: '1',
          EXPO_NO_TELEMETRY: '1',
          AMANA_ANDROID_LOCAL_PREVIEW: local,
        },
        stdio: 'pipe',
      },
    );
  const main = join(dir, 'android/app/src/main');
  const file = join(main, 'res/xml/amana_local_network.xml');
  prebuild('1');
  assert.match(
    await readFile(join(main, 'AndroidManifest.xml'), 'utf8'),
    /android:networkSecurityConfig="@xml\/amana_local_network"/,
  );
  const policy = await readFile(file, 'utf8');
  assert.match(policy, /<base-config cleartextTrafficPermitted="false"/);
  assert.match(policy, /<domain-config cleartextTrafficPermitted="true">/);
  assert.deepEqual(
    [...policy.matchAll(/<domain includeSubdomains="false">([^<]+)<\/domain>/g)].map((match) => match[1]),
    ['127.0.0.1', 'issuerd.localhost', 'keycloak.localhost'],
  );
  prebuild('0');
  assert.doesNotMatch(await readFile(join(main, 'AndroidManifest.xml'), 'utf8'), /@xml\/amana_local_network/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
