import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useI18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import { type AdminApi, AdminError, ForbiddenError } from '../mail/source';

/**
 * The administration's server state, through TanStack Query: the directory is one query, each
 * change a mutation that reads the directory back once it is done. The mail does not use it: JMAP
 * keeps its own state, pushed by the server.
 */
const ADMIN = ['admin'] as const;
const DIRECTORY = [...ADMIN, 'directory'] as const;
const DOMAINS = [...ADMIN, 'domains'] as const;
const SETTINGS = [...ADMIN, 'settings'] as const;

export function createAdminQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // A missing role will not come back on its own; anything else is tried once more.
        retry: (failures, error) => !(error instanceof ForbiddenError) && failures < 1,
      },
    },
  });
}

/** The organization's people and groups, kept current while the administration is open. */
export function useDirectory(admin: AdminApi) {
  return useQuery({ queryKey: DIRECTORY, queryFn: () => admin.directory() });
}

/** The mail domains and the records each needs. */
export function useDomains(admin: AdminApi, enabled = true) {
  return useQuery({ queryKey: DOMAINS, queryFn: () => admin.domains(), enabled });
}

/** The instance's settings, as kept. */
export function useSettings(admin: AdminApi) {
  return useQuery({ queryKey: SETTINGS, queryFn: () => admin.settings() });
}

/** Whether a domain's records are published; asked again on demand, the DNS changing slowly. */
export function useDnsCheck(admin: AdminApi, id: string) {
  return useQuery({ queryKey: [...DOMAINS, id, 'check'], queryFn: () => admin.checkDomain(id), staleTime: 60_000 });
}

/** What to tell the admin when the directory turned a change down. */
export function failureText(t: Messages, error: unknown): string {
  if (error instanceof ForbiddenError) {
    return t.adminForbidden;
  }
  if (!(error instanceof AdminError)) {
    return t.adminSaveFailed;
  }
  switch (error.refusal) {
    case 'taken':
      return t.adminUsernameTaken;
    case 'kept':
      return t.adminGroupKept;
    case 'self':
      return t.adminSelfHint;
    case 'missing':
      return t.adminMissing;
    case 'invalid':
      return t.adminRefused(error.detail);
    default:
      return t.adminSaveFailed;
  }
}

/**
 * One change at a time: busy while it runs and until the directory is read back, its failure kept
 * to show. `run` resolves to whether it went through.
 */
export function useChange(explain: (t: Messages, error: unknown) => string = failureText) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (change: () => Promise<void>) => change(),
    // Everything the administration read: a change may show anywhere (a domain in the aliases).
    onSuccess: () => client.invalidateQueries({ queryKey: ADMIN }),
    onError: (error) => console.error(error),
  });
  const run = (change: () => Promise<void>): Promise<boolean> =>
    mutation.mutateAsync(change).then(
      () => true,
      () => false,
    );
  return { busy: mutation.isPending, error: mutation.error ? explain(t, mutation.error) : null, run };
}
