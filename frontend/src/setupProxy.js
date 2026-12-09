const { createProxyMiddleware } = require('http-proxy-middleware');

const LOCAL_BACKEND = 'http://127.0.0.1:8001';
const ONLINE_BACKEND = 'https://booktime-uo15.onrender.com';

/**
 * Uniquement pour le serveur de dev ouvert via le tunnel HTTPS.
 * Le catalogue local part sur ce PC. Le reste de l'API part sur Render.
 * Les appels absolus vers localhost:8001 (usage habituel) ne passent pas ici.
 */
module.exports = function setupProxy(app) {
  const common = { changeOrigin: true, timeout: 120000, proxyTimeout: 120000 };
  app.use(
    createProxyMiddleware('/api/catalog/local', {
      ...common,
      target: LOCAL_BACKEND,
    })
  );
  app.use(
    createProxyMiddleware(['/api', '/health', '/ping'], {
      ...common,
      target: ONLINE_BACKEND,
      secure: true,
    })
  );
};
