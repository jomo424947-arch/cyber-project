import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import '@fontsource/alexandria/300.css';
import '@fontsource/alexandria/400.css';
import '@fontsource/alexandria/500.css';
import '@fontsource/alexandria/600.css';
import '@fontsource/alexandria/700.css';
import '@fontsource/alexandria/800.css';
import '@fontsource/cairo/400.css';
import '@fontsource/cairo/600.css';
import '@fontsource/cairo/700.css';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import App from './App';
import { isLocalNetworkHost } from './services/http';

// Load bundled Material Symbols font in Electron Desktop AND on local LAN hosts (192.168.x.x / 10.x.x.x / PC-NAME)
// so kitchen tablets, waiter phones, and partner laptops display all icons 100% offline with zero internet!
if (
  typeof window !== 'undefined' &&
  (!!(window as any).electronAPI ||
    window.location.protocol === 'file:' ||
    isLocalNetworkHost(window.location.hostname))
) {
  void import('material-symbols/outlined.css');
}
import { AuthProvider } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';
import { LanguageProvider } from './context/LanguageContext';
import { SystemSettingsProvider } from './context/SystemSettingsContext';
import { ThemeProvider } from './context/ThemeContext';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <HashRouter>
      <ThemeProvider>
        <ToastProvider>
          <LanguageProvider>
            <SystemSettingsProvider>
              <AuthProvider>
                <App />
              </AuthProvider>
            </SystemSettingsProvider>
          </LanguageProvider>
        </ToastProvider>
      </ThemeProvider>
    </HashRouter>
  </React.StrictMode>
);
