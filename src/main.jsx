import { createRoot } from 'react-dom/client';
import './styles/app.css';
import App from './App.jsx';
import { Toaster } from './components/Toaster.jsx';

const REQUIRED = ['PgLogCore', 'PgLogEngine', 'evaluateRecommendations', 'RECOMMENDATION_THRESHOLDS', 'Chart'];

const rootEl = document.getElementById('root');
const missing = REQUIRED.filter((name) => typeof window[name] === 'undefined');

if (missing.length) {
  rootEl.textContent = 'Scripts locais ausentes: ' + missing.join(', ') + '. Verifique as pastas js/ e vendor/.';
} else {
  if (window.ChartDataLabels) {
    window.Chart.register(window.ChartDataLabels);
    window.Chart.defaults.plugins.datalabels.display = false;
  }
  window.Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  createRoot(rootEl).render(
    <Toaster>
      <App />
    </Toaster>
  );
}
