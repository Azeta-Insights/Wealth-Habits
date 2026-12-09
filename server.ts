import express from 'express';
import http from 'http';
import path from 'path';
import { createApiApp } from './server/apiApp';

async function startServer() {
  const app = createApiApp();
  const server = http.createServer(app);
  server.requestTimeout = 130_000;
  server.keepAliveTimeout = 65_000;
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // Vite middleware for development; static dist/client serving in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const clientDistPath = path.join(process.cwd(), 'dist', 'client');
    app.use(
      express.static(clientDistPath, {
        dotfiles: 'ignore',
        index: 'index.html'
      })
    );
    // In Express v5, wildcard SPA route requires '*all'.
    // Return 404 for backend paths, source maps, or any missing file with an extension
    // rather than masking missing artifacts with index.html.
    app.get('*all', (req, res) => {
      const reqPath = req.path || '/';
      const lowerPath = reqPath.toLowerCase();
      if (
        lowerPath === '/server' ||
        lowerPath.startsWith('/server/') ||
        lowerPath === '/dist' ||
        lowerPath.startsWith('/dist/') ||
        path.posix.extname(reqPath) !== ''
      ) {
        return res.status(404).type('text/plain').send('Not Found');
      }
      return res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
