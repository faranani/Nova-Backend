const request = require('supertest');
const app = require('../src/index');

describe('Transaction Service', () => {
  it('should handle idempotent transfers', async () => {
    const payload = {
      idempotency_key: 'test-key',
      from_account: 'acc1',
      to_account: 'acc2',
      amount: 100,
      currency: 'USD'
    };

    const res1 = await request(app).post('/transfers').send(payload);
    expect(res1.status).toBe(201);

    const res2 = await request(app).post('/transfers').send(payload);
    expect(res2.status).toBe(200);
    expect(res2.body.id).toBe(res1.body.id);
  });
});