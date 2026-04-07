const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');

const app = express();

app.use('/account', createProxyMiddleware({ target: 'http://account-service:3001', changeOrigin: true }));
app.use('/transaction', createProxyMiddleware({ target: 'http://transaction-service:3002', changeOrigin: true }));
app.use('/ledger', createProxyMiddleware({ target: 'http://ledger-service:3003', changeOrigin: true }));
app.use('/fx', createProxyMiddleware({ target: 'http://fx-service:3004', changeOrigin: true }));
app.use('/payroll', createProxyMiddleware({ target: 'http://payroll-service:3005', changeOrigin: true }));
app.use('/admin', createProxyMiddleware({ target: 'http://admin-service:3006', changeOrigin: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`API Gateway listening on port ${PORT}`));