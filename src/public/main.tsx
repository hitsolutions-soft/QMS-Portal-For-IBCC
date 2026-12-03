import React from 'react';
import ReactDOM from 'react-dom/client';
import { PublicApp } from './PublicApp';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PublicApp standaloneMode />
  </React.StrictMode>,
);
