import { hydrateRoot } from 'react-dom/client';
import { SiteApp } from './Site.tsx';
import type { Lang } from './copy.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('Site root element is missing');
const lang: Lang = document.documentElement.lang.toLowerCase().startsWith('en') ? 'en' : 'zh';
const version =
  typeof __COSPACE_DSH_VERSION__ === 'undefined' ? undefined : __COSPACE_DSH_VERSION__;
hydrateRoot(root, <SiteApp lang={lang} version={version} />);
