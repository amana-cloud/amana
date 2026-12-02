import { useState } from 'react';
import { useI18n } from '../i18n';
import type { Contact, Identity } from '../types';

interface Props {
  identities: Identity[];
  onSave: (identity: Contact, signature: string) => Promise<void>;
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis min-h-20 w-full rounded-md border px-3 py-2';

/** A signature for each address the person sends from, saved one at a time. */
export function SignatureSettings({ identities, onSave }: Props) {
  return (
    <div className="flex flex-col gap-4">
      {identities.map((identity) => (
        <SignatureField key={identity.email} identity={identity} onSave={onSave} />
      ))}
    </div>
  );
}

function SignatureField({ identity, onSave }: { identity: Identity; onSave: Props['onSave'] }) {
  const { t } = useI18n();
  const [text, setText] = useState(identity.signature);
  const [saved, setSaved] = useState(identity.signature);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const save = async () => {
    setState('saving');
    try {
      // Trailing blank lines would end every message with them.
      const signature = text.replace(/\s+$/, '');
      await onSave(identity, signature);
      setText(signature);
      setSaved(signature);
      setState('saved');
    } catch (error) {
      console.error(error);
      setState('failed');
    }
  };
  return (
    <fieldset aria-label={t.signatureFor(identity.email)} className="m-0 flex flex-col gap-2 border-0 p-0">
      <label className="flex flex-col gap-1.5">
        <span className="text-sm">
          <span className="font-medium">{identity.name}</span>
          <span className="text-fg-muted"> &lt;{identity.email}&gt;</span>
        </span>
        <textarea
          className={FIELD}
          value={text}
          maxLength={2000}
          aria-label={t.signatureFor(identity.email)}
          onChange={(e) => {
            setText(e.target.value);
            setState('idle');
          }}
        />
      </label>
      <div className="flex items-center justify-end gap-3">
        {state === 'saved' && (
          <span role="status" className="text-fg-muted text-sm">
            {t.signatureSaved}
          </span>
        )}
        {state === 'failed' && (
          <span role="alert" className="text-fg-danger text-sm">
            {t.signatureFailed}
          </span>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={text === saved || state === 'saving'}
          onClick={save}
        >
          {t.saveChanges}
        </button>
      </div>
    </fieldset>
  );
}
