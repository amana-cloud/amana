import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { follow, originOf, publicAddress } from '../src/shared/instanceAddress.ts';

test('takes an address as typed', () => {
  assert.equal(originOf(' Amana.Example.org/ '), 'https://amana.example.org');
  assert.equal(originOf('http://127.0.0.1:5317'), 'http://127.0.0.1:5317');
  assert.equal(originOf('ftp://example.org'), null);
});

test('takes a public address over HTTPS, or on this device', () => {
  assert.equal(publicAddress('https://Amana.example.org/'), 'https://amana.example.org');
  assert.equal(publicAddress('http://127.0.0.1:5317'), 'http://127.0.0.1:5317');
  assert.equal(publicAddress('http://localhost:5317'), 'http://localhost:5317');
  assert.equal(publicAddress('http://amana.example.org'), null);
  assert.equal(publicAddress('not an address'), null);
  assert.equal(publicAddress(undefined), null);
});

const amana = (publicUrl, rest = {}) => ({ publicUrl, ...rest });

test('goes to the public address where the same Amana answers', async () => {
  const asked = [];
  const chosen = await follow('http://127.0.0.1:8590', amana('https://amana.example.org/'), async (origin) => {
    asked.push(origin);
    return amana('https://amana.example.org', { issuer: 'there' });
  });
  assert.deepEqual(asked, ['https://amana.example.org']);
  assert.equal(chosen.origin, 'https://amana.example.org');
  assert.equal(chosen.described.issuer, 'there');
});

test('stays where it was given when the public address is not the same Amana, or does not answer', async () => {
  for (const describe of [
    async () => amana('https://other.example.org'),
    async () => amana(undefined),
    async () => null,
    async () => {
      throw new Error('unreachable');
    },
  ]) {
    const chosen = await follow('http://127.0.0.1:8590', amana('https://amana.example.org'), describe);
    assert.equal(chosen.origin, 'http://127.0.0.1:8590');
  }
});

test('asks nothing more without a public address, or at the one given', async () => {
  const never = async () => assert.fail('asked');
  assert.equal(
    (await follow('https://amana.example.org', amana('https://amana.example.org'), never)).origin,
    'https://amana.example.org',
  );
  assert.equal(
    (await follow('https://amana.example.org', amana('http://evil.example.org'), never)).origin,
    'https://amana.example.org',
  );
});
