import { hydrateRoot } from 'react-dom/client';
import { SiteApp } from './Site.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('Site root element is missing');
hydrateRoot(root, <SiteApp />);
