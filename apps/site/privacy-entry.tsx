import { hydrateRoot } from 'react-dom/client';
import { PrivacyPage } from './Site.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('Privacy page root element is missing');
hydrateRoot(root, <PrivacyPage />);
