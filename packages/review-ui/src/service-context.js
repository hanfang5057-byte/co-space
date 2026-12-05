import { createContext } from 'react';
// Dialog focus handlers must be suspended while their surface is unavailable.
export const ServiceBlockedContext = createContext(false);
// Guards are registered by mounted editors; draft contents never leave them.
export const DraftGuardContext = createContext(null);
