import { renderToString } from 'react-dom/server';
import { PrivacyPage, SiteApp } from './Site.tsx';
import type { Lang } from './copy.tsx';

export const renderSite = (lang: Lang, version: string) =>
  renderToString(<SiteApp lang={lang} version={version} />);
export const renderPrivacyPage = () => renderToString(<PrivacyPage />);
