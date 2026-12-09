import { createContext } from 'react';
// Dialog focus handlers must be suspended while their surface is unavailable.
export const ServiceBlockedContext = createContext(false);
// Guards are registered by mounted editors; draft contents never leave them.
export interface DraftGuard {
  isDirty(): boolean;
  prepare(): Promise<boolean>;
}
export interface DraftGuardRegistry {
  register(guard: DraftGuard): () => void;
  prepare(): Promise<boolean>;
}
export const DraftGuardContext = createContext<DraftGuardRegistry | null>(null);
