FROM node:18-alpine

WORKDIR /app

COPY services/api-gateway/package*.json ./
RUN npm install

COPY services/api-gateway/src ./src/
COPY shared /shared

EXPOSE 3000

CMD ["npm", "start"]
