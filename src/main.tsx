import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AppErrorBoundary } from './components/layout/AppErrorBoundary';
import './styles/liquid-glass.css';

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <AppErrorBoundary title="Cortex 界面渲染出错">
      <App />
    </AppErrorBoundary>
  </React.StrictMode>
);
