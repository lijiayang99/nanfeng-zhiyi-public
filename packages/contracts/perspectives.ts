export const PERSPECTIVE_TEXT_LIMIT = 1_000;

export type PerspectiveSide = { status: 'empty' | 'sealed' | 'cleared'; text?: string };
export type Perspectives = { revision: number; revealed: boolean; mine: PerspectiveSide; theirs: PerspectiveSide };
export type PerspectiveAction =
  | { action: 'seal'; revision: number; text: string }
  | { action: 'withdraw' | 'clear'; revision: number };

export function perspectiveAction(input: Record<string, unknown>): PerspectiveAction | undefined {
  const { action, revision, text } = input;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647) return;
  if ((action === 'withdraw' || action === 'clear') && Object.keys(input).length === 2) return { action, revision };
  if (action !== 'seal' || Object.keys(input).length !== 3 || typeof text !== 'string') return;
  const trimmed = text.trim();
  if (trimmed && trimmed.length <= PERSPECTIVE_TEXT_LIMIT && trimmed.isWellFormed() && !trimmed.includes('\0')) {
    return { action, revision, text: trimmed };
  }
}
