import React from 'react';
import ReactDOM from 'react-dom/client';
import { publicApiOrigin } from './api';
import { loadPublicFonts, preconnect } from './boot';
import { PublicApp } from './PublicApp';

preconnect(publicApiOrigin);
loadPublicFonts();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PublicApp standaloneMode />
  </React.StrictMode>,
);
