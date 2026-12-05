import { createContext } from 'react';
// Dialog focus handlers must be suspended while their surface is unavailable.
export const ServiceBlockedContext = createContext(false);
