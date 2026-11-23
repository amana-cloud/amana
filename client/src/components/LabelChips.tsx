import type { CSSProperties } from 'react';
import type { Label } from '../types';

export function LabelChips({ ids, labelsById }: { ids: string[]; labelsById: Map<string, Label> }) {
  return ids.map((id) => {
    const label = labelsById.get(id);
    return label ? (
      <span key={id} className="chip" style={{ '--hue': label.hue } as CSSProperties}>
        {label.name}
      </span>
    ) : null;
  });
}
