FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY leaflet.js leaflet.css leaflet-LICENSE.txt index.html share.html server.js sw.js install.js manifest.webmanifest admin.webmanifest icon-*.png ./
RUN mkdir /app/data && chown node:node /app/data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
USER node
EXPOSE 3000
CMD ["node", "server.js"]
