import { renderToString } from 'react-dom/server';
import { PrivacyPage, SiteApp } from './Site.tsx';

export const renderSite = () => renderToString(<SiteApp />);
export const renderPrivacyPage = () => renderToString(<PrivacyPage />);
