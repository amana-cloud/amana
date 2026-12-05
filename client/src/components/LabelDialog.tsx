import { type CSSProperties, type FormEvent, useId, useState } from 'react';
import { cx } from '../cx';
import { stripAccents } from '../format';
import { useI18n } from '../i18n';
import type { Label } from '../types';
import { Modal, ModalHeader } from './Modal';

export const LABEL_HUES = [212, 152, 32, 278, 0, 330, 188, 96];

interface Props {
  labels: Label[];
  onCreate: (name: string, hue: number) => void;
  onClose: () => void;
}

const normalize = (name: string) => stripAccents(name.trim()).toLowerCase();

export function LabelDialog({ labels, onCreate, onClose }: Props) {
  const { t } = useI18n();
  const errorId = useId();
  const [name, setName] = useState('');
  // Start on a colour no label uses yet.
  const [hue, setHue] = useState(() => LABEL_HUES.find((h) => !labels.some((l) => l.hue === h)) ?? LABEL_HUES[0]);

  const exists = labels.some((l) => normalize(l.name) === normalize(name));
  const valid = name.trim() !== '' && !exists;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) {
      onCreate(name.trim(), hue);
    }
  };

  return (
    <Modal label={t.newLabel} onClose={onClose} className="w-[min(400px,calc(100vw-32px))]">
      <ModalHeader title={t.newLabel} onClose={onClose} />
      <form className="flex flex-col gap-4 p-6" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="p-0 text-sm font-medium">{t.labelName}</span>
          <input
            className="border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis aria-invalid:border-danger-emphasis h-[38px] rounded-md border px-3"
            value={name}
            maxLength={40}
            data-autofocus
            aria-invalid={exists}
            aria-describedby={exists ? errorId : undefined}
            onChange={(e) => setName(e.target.value)}
          />
          {exists && (
            <span id={errorId} className="text-fg-danger text-xs">
              {t.labelExists}
            </span>
          )}
        </label>

        <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
          <legend className="mb-1 w-full p-0 text-sm font-medium">{t.labelColor}</legend>
          {LABEL_HUES.map((h, i) => (
            <label
              key={h}
              className={cx(
                'relative size-7 cursor-pointer rounded-full bg-[hsl(var(--hue)_60%_50%)]',
                h === hue && 'outline-2 outline-[hsl(var(--hue)_60%_50%)] outline-offset-2',
                'has-[input:focus-visible]:outline-(length:--outline-focus-width) has-[input:focus-visible]:outline-focus has-[input:focus-visible]:outline-offset-2',
              )}
              style={{ '--hue': h } as CSSProperties}
            >
              <input
                type="radio"
                className="pointer-events-none absolute opacity-0"
                name="label-hue"
                aria-label={t.colorN(i + 1)}
                checked={h === hue}
                onChange={() => setHue(h)}
              />
            </label>
          ))}
        </fieldset>

        <div className="flex">
          <span className="chip" style={{ '--hue': hue } as CSSProperties}>
            {name.trim() || t.newLabel}
          </span>
        </div>

        <footer className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!valid}>
            {t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
