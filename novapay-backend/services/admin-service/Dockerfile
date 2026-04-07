FROM node:18-alpine

WORKDIR /app

COPY services/admin-service/package*.json ./
RUN npm install

COPY services/admin-service/src ./src/
COPY shared /shared

EXPOSE 3006

CMD ["npm", "start"]
