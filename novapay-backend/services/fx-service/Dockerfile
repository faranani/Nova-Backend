FROM node:18-alpine

WORKDIR /app

COPY services/fx-service/package*.json ./
RUN npm install

COPY services/fx-service/src ./src/
COPY shared ./shared

EXPOSE 3004

CMD ["npm", "start"]
