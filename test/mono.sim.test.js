// Симуляція автооплати monobank без мережі: Telegram і monobank API підмінені.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-'));
process.env.BOT_TOKEN = '1:test'; process.env.MONO_TOKEN = 'x'; process.env.MONO_JAR = 'JAR';
const { Telegram } = require('telegraf');
const calls = [];
Telegram.prototype.callApi = async function (m, p) { calls.push([m, p]); return { message_id: 1 }; };
const http = require('http');
const { bot, checkMonoPayments, createStatsApp, attachMonoWebhook, MONO_WEBHOOK_PATH, setMonoJarId } = require('../bot.js');
const event = require('../event');

const USER = 555001;
const now = () => Math.floor(Date.now() / 1000);
let n = 0;
const msg = extra => ({ update_id: ++n, message: { message_id: n, date: 0, chat: { id: USER, type: 'private' }, from: { id: USER, username: 'buyer', is_bot: false }, ...extra } });
const texts = () => calls.filter(c => c[0] === 'sendMessage').map(c => c[1].text);
const tickets = () => Object.keys(JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'tickets.json'))));
let items = [];
global.fetch = async () => ({ ok: true, json: async () => items });

(async () => {
    bot.botInfo = { id: 1, username: 'b' };
    const price = event.prices['Класичний'];

    // Покупка: дві кнопки оплати з кодом
    await bot.handleUpdate(msg({ web_app_data: { data: JSON.stringify({ ticket: 'Класичний', count: 1 }), button_text: 'x' } }));
    const offer = calls[0][1];
    const code = offer.text.match(/DR-\d{4}/)[0];
    assert.equal(offer.reply_markup.inline_keyboard.length, 2);
    assert.ok(offer.reply_markup.inline_keyboard[0][0].url.includes(`t=${code}`));
    console.log('PASS: purchase offers two pay buttons with the order code');

    // Некоректна кількість відхиляється
    calls.length = 0;
    await bot.handleUpdate(msg({ web_app_data: { data: JSON.stringify({ ticket: 'Класичний', count: -3 }), button_text: 'x' } }));
    assert.match(texts()[0], /Помилка даних/);
    console.log('PASS: invalid ticket count is rejected');

    // Скрін одразу після оплати не йде адмінам
    calls.length = 0;
    await bot.handleUpdate(msg({ photo: [{ file_id: 'f', file_unique_id: 'u', width: 1, height: 1 }] }));
    assert.equal(calls.filter(c => c[0] === 'sendPhoto').length, 0);
    assert.match(texts()[0], /скрін не потрібен/);
    console.log('PASS: early screenshot is not forwarded while auto-check is pending');

    // Недоплата — просимо доплатити, квитків ще немає
    calls.length = 0;
    items = [{ id: 'p1', time: now(), amount: (price - 100) * 100, comment: code.toLowerCase() }];
    await checkMonoPayments(bot.telegram, 'jar');
    assert.ok(texts().some(t => t.includes('Доплати ще 100 ₴')));
    assert.equal(fs.existsSync(path.join(process.env.DATA_DIR, 'tickets.json')) ? tickets().length : 0, 0);
    console.log('PASS: underpayment asks the buyer to top up');

    // Доплата — квиток видано, повторна перевірка нічого не дублює
    calls.length = 0;
    items.push({ id: 'p2', time: now(), amount: 15000, comment: code });
    await checkMonoPayments(bot.telegram, 'jar');
    await checkMonoPayments(bot.telegram, 'jar');
    assert.equal(tickets().length, 1);
    assert.ok(texts().some(t => t.includes('переплата 50.00 ₴')));
    console.log('PASS: top-up completes the order once, overpayment is reported');

    // Платіж без коду — адмінам
    calls.length = 0;
    items.push({ id: 'p3', time: now(), amount: 5000, comment: 'просто так' });
    await checkMonoPayments(bot.telegram, 'jar');
    assert.ok(texts().some(t => t.includes('без відповідного замовлення')));
    console.log('PASS: payment without a code is reported to admins');
    // Webhook: миттєва оплата нового замовлення, чужі рахунки ігноруються
    const app = createStatsApp(null);
    attachMonoWebhook(app, bot.telegram);
    setMonoJarId('jar');
    const server = app.listen(0);
    const port = server.address().port;
    const post = body => new Promise((resolve, reject) => {
        const req = http.request({ port, path: MONO_WEBHOOK_PATH, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.end(JSON.stringify(body));
    });
    calls.length = 0;
    await bot.handleUpdate(msg({ web_app_data: { data: JSON.stringify({ ticket: 'Класичний', count: 2 }), button_text: 'x' } }));
    const code2 = calls[0][1].text.match(/DR-\d{4}/)[0];
    const item = { id: 'w1', time: now(), amount: price * 2 * 100, comment: code2 };
    assert.equal(await post({ type: 'StatementItem', data: { account: 'other-card', statementItem: { ...item, id: 'w0' } } }), 200);
    assert.equal(await post({ type: 'StatementItem', data: { account: 'jar', statementItem: item } }), 200);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(tickets().length, 3);
    // Той самий платіж прийшов ще й через виписку — дубля немає
    items.push(item);
    await checkMonoPayments(bot.telegram, 'jar');
    assert.equal(tickets().length, 3);
    server.close();
    console.log('PASS: webhook issues tickets instantly, other accounts ignored, no duplicate via statement');
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
