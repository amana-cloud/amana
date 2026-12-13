import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { namedIn } from '../src/timu/named.ts';

test('a message names people by username, groups by name, and everyone or those around', () => {
  const people = [{ id: 'u1', username: 'camille' }];
  const groups = [{ id: 'g1', name: 'support' }];
  assert.deepEqual(namedIn('Merci @camille. Et @support, @here !', people, groups), {
    people: ['u1'],
    groups: ['g1'],
    broadcast: 'here',
  });
  assert.deepEqual(namedIn('@channel puis @here', people, groups).broadcast, 'channel');
  assert.deepEqual(namedIn('ecrire@camille.fr', people, groups), { people: [], groups: [], broadcast: undefined });
});
