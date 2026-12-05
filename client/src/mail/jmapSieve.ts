import { addDays, isoDate } from '../calendar/dates';
import type { Vacation } from '../types';
import { type Args, BLOB, type JmapClient, MAIL, SIEVE, VACATION } from './jmapClient';
import { type JmapMailbox, ROLES } from './jmapMail';
import { buildScript, NO_VACATION, readScript, SCRIPT_NAME, type SieveState, zoneOffset } from './sieve';
import type { FiltersApi, VacationApi } from './source';

/** The automatic reply and the filters of the person's own mailbox (`ownId`), where the server offers them. */
export function sieveApis(jmap: JmapClient, ownId: string): { vacation?: VacationApi; filters?: FiltersApi } {
  const { raw, authFetch, request, blobUrl } = jmap;
  // The automatic reply of the person's own mailbox, and their filters. The mail server runs one
  // Sieve script per account: both live in Amana's (sieve.ts). Its own automatic reply
  // (VacationResponse) is only read, when something else turned it on (a departure, another app).
  const ownCapabilities = (raw.accounts[ownId]?.accountCapabilities as object | undefined) ?? {};
  const hasVacation = VACATION in ownCapabilities;
  const hasSieve = SIEVE in ownCapabilities;

  /** Amana's script on the server: its id, whether it runs, and what it holds. */
  async function readSieve(): Promise<{ id: string | null; active: boolean; state: SieveState | null }> {
    const [result] = await request([SIEVE], [['SieveScript/get', { accountId: ownId }, 'g']]);
    const script = (result.list as { id: string; name: string; blobId: string; isActive: boolean }[]).find(
      (s) => s.name === SCRIPT_NAME,
    );
    if (!script) {
      return { id: null, active: false, state: null };
    }
    const res = await authFetch(blobUrl(ownId, script.blobId, SCRIPT_NAME, 'text/plain'));
    if (!res.ok) {
      throw new Error(`Sieve script: ${res.status}`);
    }
    return { id: script.id, active: script.isActive, state: readScript(await res.text()) };
  }

  /** The server's own automatic reply, as the form shows one. */
  async function serverVacation(): Promise<Vacation | null> {
    if (!hasVacation) {
      return null;
    }
    const [result] = await request([VACATION], [['VacationResponse/get', { accountId: ownId }, 'v']]);
    const v = (result.list as Args[])[0] ?? {};
    const day = (instant: unknown) => (typeof instant === 'string' ? isoDate(new Date(instant)) : null);
    return {
      enabled: v.isEnabled === true,
      from: day(v.fromDate),
      // It stops at the midnight after the last day: that day is the one before.
      until: typeof v.toDate === 'string' ? day(new Date(Date.parse(v.toDate) - 1).toISOString()) : null,
      subject: typeof v.subject === 'string' ? v.subject : '',
      text: typeof v.textBody === 'string' ? v.textBody : '',
    };
  }

  /** What the settings show: Amana's script, unless the server's own reply was turned on since. */
  async function currentSieve(): Promise<SieveState> {
    const [{ state }, server] = await Promise.all([readSieve(), serverVacation()]);
    return {
      rules: state?.rules ?? [],
      vacation: server?.enabled ? server : (state?.vacation ?? NO_VACATION),
    };
  }

  /** Writes Amana's script and makes it the one that runs; removes it when it would do nothing. */
  async function writeSieve(next: SieveState) {
    // Folders and labels of the person's own mailbox, whichever is open.
    const [mailboxResult] = await request(
      [MAIL],
      [['Mailbox/get', { accountId: ownId, properties: ['name', 'role'] }, 'm']],
    );
    const own = mailboxResult.list as JmapMailbox[];
    const target = (id: string) => {
      const role = (ROLES as Record<string, string>)[id];
      const found = role ? own.find((m) => m.role === role) : own.find((m) => m.id === id);
      return found ? { id: found.id, name: found.name } : null;
    };
    const text = buildScript(next, {
      target,
      zone: zoneOffset(next.vacation.from ? new Date(`${next.vacation.from}T12:00`) : new Date()),
    });
    const current = await readSieve();
    // The server's own reply, once copied into Amana's script, must not run instead of it.
    if ((await serverVacation())?.enabled) {
      await request(
        [VACATION],
        [['VacationResponse/set', { accountId: ownId, update: { singleton: { isEnabled: false } } }, 'v']],
      );
    }
    if (text === null) {
      if (!current.id) {
        return;
      }
      if (current.active) {
        await request([SIEVE], [['SieveScript/set', { accountId: ownId, onSuccessDeactivateScript: true }, 'd']]);
      }
      await request([SIEVE], [['SieveScript/set', { accountId: ownId, destroy: [current.id] }, 'x']]);
      return;
    }
    const script = current.id
      ? { update: { [current.id]: { blobId: '#b' } }, onSuccessActivateScript: current.id }
      : { create: { s: { name: SCRIPT_NAME, blobId: '#b' } }, onSuccessActivateScript: '#s' };
    await request(
      [SIEVE, BLOB],
      [
        [
          'Blob/upload',
          { accountId: ownId, create: { b: { data: [{ 'data:asText': text }], type: 'application/sieve' } } },
          'u',
        ],
        ['SieveScript/set', { accountId: ownId, ...script }, 's'],
      ],
    );
  }

  /**
   * Changes the script from what it holds now, one change after the other: the reply and the
   * filters are saved apart, and one saved while the other is would otherwise put it back as it was.
   */
  let sieveQueue: Promise<unknown> = Promise.resolve();
  const changeSieve = (change: (state: SieveState) => SieveState): Promise<void> => {
    const next = sieveQueue.then(async () => writeSieve(change(await currentSieve())));
    sieveQueue = next.catch(() => {});
    return next;
  };

  const vacation: VacationApi = hasSieve
    ? {
        get: async () => (await currentSieve()).vacation,
        set: (next) => changeSieve((state) => ({ ...state, vacation: next })),
      }
    : {
        get: async () => (await serverVacation()) ?? NO_VACATION,
        async set(next) {
          const midnight = (day: string, shift = 0) => addDays(new Date(`${day}T00:00`), shift).toISOString();
          const patch = {
            isEnabled: next.enabled,
            fromDate: next.from ? midnight(next.from) : null,
            toDate: next.until ? midnight(next.until, 1) : null,
            subject: next.subject.trim() || null,
            textBody: next.text,
            htmlBody: null,
          };
          await request(
            [VACATION],
            [['VacationResponse/set', { accountId: ownId, update: { singleton: patch } }, 's']],
          );
        },
      };

  const filters: FiltersApi = {
    list: async () => (await currentSieve()).rules,
    save: (rules) => changeSieve((state) => ({ ...state, rules })),
  };

  return { vacation: hasVacation || hasSieve ? vacation : undefined, filters: hasSieve ? filters : undefined };
}
