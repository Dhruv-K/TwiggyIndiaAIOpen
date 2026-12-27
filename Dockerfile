# Runs the same app as Vercel, as one Node process. Works on Render, Fly.io or any Docker host.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
USER node
EXPOSE 3000
# Creates the tables and loads the dataset first. Safe to repeat on every start.
CMD ["sh", "-c", "node scripts/db-setup.js && exec node scripts/server.js"]
