const assert = require('assert/strict');
const { jarLink, makeOrderCode, matchPayment, remainingKop } = require('../mono');

const orders = [{ code: 'DR-1234', total: 300 }, { code: 'DR-5678', total: 500 }];

assert.equal(matchPayment({ amount: 30000, comment: 'DR-1234' }, orders), 'DR-1234');
assert.equal(matchPayment({ amount: 30000, comment: 'квиток dr - 1234 дякую' }, orders), 'DR-1234', 'case and spaces ignored');
assert.equal(matchPayment({ amount: 29900, comment: 'DR-1234' }, orders), 'DR-1234', 'underpaid still matched (topped up later)');
assert.equal(remainingKop({ total: 300, paidKop: 20000 }), 10000);
assert.equal(remainingKop({ total: 300, paidKop: 35000 }), 0);
assert.equal(remainingKop({ total: 300 }), 30000);
assert.equal(matchPayment({ amount: 50000, comment: 'DR-5678' }, orders), 'DR-5678');
assert.equal(matchPayment({ amount: 30000, comment: '' }, orders), null, 'no comment');
assert.equal(matchPayment({ amount: -30000, comment: 'DR-1234' }, orders), null, 'outgoing ignored');

assert.equal(jarLink('abc123', 300, 'DR-1234'), 'https://send.monobank.ua/jar/abc123?a=300&t=DR-1234');
const code = makeOrderCode('DR', ['DR-1000']);
assert.match(code, /^DR-\d{4}$/);
console.log('PASS: mono matching and links');
