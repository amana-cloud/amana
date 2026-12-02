import type { Draft } from './types';

export const emptyDraft: Draft = { to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] };

export function isEmptyDraft(draft: Draft): boolean {
  return (
    !draft.to.length &&
    !draft.cc.length &&
    !draft.bcc.length &&
    !draft.subject.trim() &&
    !draft.body.trim() &&
    !draft.attachments.length
  );
}
