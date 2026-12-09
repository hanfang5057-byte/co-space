import type { SaveInstructionsInput } from './model.ts';

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

export function updateCollaborationInstructions({
  scope = 'global',
  docId,
  content,
  baseVersion,
  currentVersion = 0,
  updatedAt = () => new Date().toISOString(),
}: Pick<SaveInstructionsInput, 'scope' | 'docId' | 'content' | 'baseVersion'> & {
  currentVersion?: number;
  updatedAt?: () => string;
}) {
  if (
    !['global', 'document'].includes(scope) ||
    (scope === 'document' && (typeof docId !== 'string' || !docId))
  )
    fail('INVALID_INPUT', 'Invalid instruction scope');
  if (
    typeof content !== 'string' ||
    content.length > 12000 ||
    !Number.isInteger(baseVersion) ||
    baseVersion < 0
  )
    fail('INVALID_INPUT', 'Invalid collaboration instruction update');
  if (currentVersion !== baseVersion)
    fail('VERSION_CONFLICT', 'Instructions changed; reload before saving');
  return {
    scope,
    ...(scope === 'document' ? { docId } : {}),
    content: content.trim(),
    version: currentVersion + 1,
    updatedAt: updatedAt(),
  };
}
