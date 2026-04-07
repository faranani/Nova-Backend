FROM node:18-alpine

WORKDIR /app

COPY services/account-service/package*.json ./
RUN npm install

COPY services/account-service/src ./src/
COPY shared ./shared

EXPOSE 3001

CMD ["npm", "start"]
