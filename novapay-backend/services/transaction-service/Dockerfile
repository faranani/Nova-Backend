FROM node:18-alpine

WORKDIR /app

COPY services/transaction-service/package*.json ./
RUN npm install

COPY services/transaction-service/src ./src/
COPY shared ./shared
RUN ls -la /app/shared

EXPOSE 3002

CMD ["npm", "start"]
