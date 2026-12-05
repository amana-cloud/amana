import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import type { PersonalApi, Profile } from '../mail/source';
import { Modal, ModalHeader } from './Modal';

const Context = createContext<{ api: PersonalApi; profile?: Profile; edit: () => void } | null>(null);
export const useOwnProfile = () => useContext(Context);

export function ProfileProvider({ api, children }: { api: PersonalApi; children: ReactNode }) {
  const [profile, setProfile] = useState<Profile>();
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const { t } = useI18n();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the retry button requests a fresh read.
  useEffect(() => {
    let current = true;
    setFailed(false);
    api
      .profile()
      .then((p) => current && setProfile(p))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [api, attempt]);
  return (
    <Context.Provider value={{ api, profile, edit: () => setEditing(true) }}>
      {children}
      {editing && (
        <Modal label={t.editProfile} onClose={() => setEditing(false)}>
          <ModalHeader title={t.editProfile} onClose={() => setEditing(false)} />
          {profile ? (
            <ProfileForm
              initial={profile}
              save={async (p) => {
                await api.saveProfile(p);
                setProfile(p);
                setEditing(false);
              }}
            />
          ) : (
            <div className="p-6">
              {failed ? (
                <button type="button" onClick={() => setAttempt((n) => n + 1)}>
                  {t.retry}
                </button>
              ) : (
                t.loadingList
              )}
            </div>
          )}
        </Modal>
      )}
    </Context.Provider>
  );
}

async function thumbnail(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw Error();
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 160;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw Error();
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 160, 160);
    const side = Math.min(bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 160, 160);
    return canvas.toDataURL('image/jpeg', 0.8);
  } finally {
    bitmap.close();
  }
}

function ProfileForm({ initial, save }: { initial: Profile; save: (profile: Profile) => Promise<void> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="grid gap-4 p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          await save(draft);
        } catch {
          setError(t.profileFailed);
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy} className="grid gap-4">
        {draft.photo && <img className="size-20 rounded-full" src={draft.photo} alt={t.profilePhoto} />}
        <label>
          {t.profilePhoto}
          <input
            className="text-fg-muted file:bg-canvas-muted file:text-fg mt-1 block w-full text-sm file:mr-3 file:cursor-pointer file:rounded-md file:px-3 file:py-2"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) {
                return;
              }
              setBusy(true);
              setError('');
              try {
                const photo = await thumbnail(file);
                setDraft((d) => ({ ...d, photo }));
              } catch {
                setError(t.profileImageFailed);
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
        {draft.photo && (
          <button
            className="btn btn-secondary justify-self-start"
            type="button"
            onClick={() => setDraft({ ...draft, photo: null })}
          >
            {t.removeProfilePhoto}
          </button>
        )}
        {(['firstName', 'lastName'] as const).map((key) => (
          <label key={key}>
            {key === 'firstName' ? t.givenName : t.surname}
            <input
              className="border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis mt-1 block h-10 w-full rounded-md border px-3"
              maxLength={100}
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <button className="btn btn-primary justify-self-end" type="submit">
          {t.saveChanges}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
