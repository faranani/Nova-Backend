FROM node:18-alpine

WORKDIR /app

COPY services/payroll-service/package*.json ./
RUN npm install

COPY services/payroll-service/src ./src/
COPY shared ./shared

EXPOSE 3005

CMD ["npm", "start"]
