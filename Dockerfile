FROM node:24-alpine

WORKDIR /app

# Copiar únicamente los archivos necesarios de la aplicación
COPY package.json server.js ./
COPY index.html styles.css app.js boe_codigos.js sw.js manifest.json ./
COPY favicon.png icon-192.png icon-512.png apple-touch-icon.png ./

# Directorio persistente para la base de datos SQLite
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATA_DIR=/app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
