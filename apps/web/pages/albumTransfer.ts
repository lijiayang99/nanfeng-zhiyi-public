import type { AlbumRemovalConfirmation } from '../../../packages/contracts/album.ts';
import { ApiError, request, uploadAlbumPhoto } from '../api.ts';

export async function activeAlbumIds(ids: string[], signal: AbortSignal): Promise<Set<string>> {
  const result = await request<{ ids: string[] }>('room/album/active', {
    method: 'POST', signal, body: JSON.stringify({ ids }),
  });
  if (!Array.isArray(result?.ids) || result.ids.some(id => !ids.includes(id)) ||
      new Set(result.ids).size !== result.ids.length) throw Error('invalid_album_response');
  return new Set(result.ids);
}

function denied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function uncertain(error: unknown) {
  return !(error instanceof ApiError) || error.status === 408 || (error.status >= 500 && error.status !== 507);
}

export type AlbumDraft = { id: string; file: File; src: string; failed?: string; unconfirmed?: boolean; reselect?: boolean };

// Recheck only the affected IDs (at most nine). Never infer membership from
// the current page, an uploader filter or an image still accessible in a story.
export async function uploadBatch(items: AlbumDraft[], signal: AbortSignal,
  saved: (draft: AlbumDraft) => void, failed: (draft: AlbumDraft, error?: ApiError) => void, checkIdentity = false) {
  const previous = items.filter(item => checkIdentity || item.unconfirmed).map(item => item.id);
  let known: Set<string> | undefined;
  if (previous.length) {
    try { known = await activeAlbumIds(previous, signal); }
    catch (error) {
      // A manual retry may replay the same ID on an older server. Never
      // send a file after the membership check has rejected this session.
      if (checkIdentity || denied(error)) return 'denied';
    }
  }
  const pending: AlbumDraft[] = [];
  for (const draft of items) {
    if (signal.aborted) return;
    try {
      if (!known?.has(draft.id)) {
        const photo = await uploadAlbumPhoto(draft.id, draft.file, signal);
        if (photo?.id !== draft.id) throw Error('invalid_photo_response');
      }
    } catch (error) {
      if (signal.aborted) return;
      if (denied(error)) {
        for (const item of pending) failed(item);
        return 'denied';
      }
      if (error instanceof ApiError && !uncertain(error)) failed(draft, error);
      else pending.push(draft);
      continue;
    }
    if (!signal.aborted) saved(draft);
  }
  if (!pending.length || signal.aborted) return;
  let active: Set<string>;
  try { active = await activeAlbumIds(pending.map(item => item.id), signal); }
  catch (error) {
    if (signal.aborted) return;
    for (const item of pending) failed(item);
    if (denied(error)) return 'denied';
    return;
  }
  if (signal.aborted) return;
  for (const draft of pending) {
    if (active.has(draft.id)) saved(draft);
    else failed(draft);
  }
}

export async function removeAlbumPhoto(id: string, signal: AbortSignal, confirmation?: AlbumRemovalConfirmation) {
  try {
    const path = 'room/album/' + id + (confirmation ? '/with-notes' : '');
    const result = await request<{ id: string }>(path, {
      method:'DELETE', signal, body:confirmation ? JSON.stringify(confirmation) : undefined,
    });
    if (result?.id === id) return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409)
      return (!confirmation && error.albumConfirmation) || 'review' as const;
    if (signal.aborted || (!uncertain(error) && !(error instanceof ApiError && error.status === 404))) return false;
  }
  const active = await activeAlbumIds([id], signal).catch(() => undefined);
  return active?.has(id) === false;
}
