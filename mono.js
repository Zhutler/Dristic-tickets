// Автоматична перевірка оплати через особистий API monobank (банка).
// Документація: https://api.monobank.ua/docs/ — заголовок X-Token, виписка і client-info не частіше 1 разу на 60 с.

const API = 'https://api.monobank.ua';

// Посилання на банку з уже вписаною сумою і коментарем.
// УВАГА: параметри a (сума) і t (коментар) — не з офіційної документації, їх і перевіряємо тестом.
function jarLink(sendId, amountUah, comment) {
    return `https://send.monobank.ua/jar/${sendId}?a=${amountUah}&t=${encodeURIComponent(comment)}`;
}

// Наша сторінка-завантажувач (pay.html), яка одразу показує «Відкриваємо оплату…» і перекидає на банку
function payPageLink(payUrl, sendId, amountUah, comment) {
    const sep = payUrl.includes('?') ? '&' : '?';
    return `${payUrl}${sep}jar=${encodeURIComponent(sendId)}&a=${amountUah}&t=${encodeURIComponent(comment)}`;
}

// Короткий код замовлення, який людина бачить у коментарі: DR-4821
function makeOrderCode(prefix, existingCodes) {
    for (;;) {
        const code = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
        if (!existingCodes.includes(code)) return code;
    }
}

// Шукає, до якого замовлення належить платіж (за кодом у коментарі; регістр і пробіли не важливі).
// Повертає код замовлення або null. Суму перевіряє вже бот: недоплата накопичується в замовленні.
function matchPayment(item, orders) {
    if (!item || !(item.amount > 0)) return null;
    const comment = String(item.comment || '').toUpperCase().replace(/\s+/g, '');
    for (const order of orders) {
        if (comment.includes(order.code.toUpperCase())) return order.code;
    }
    return null;
}

// Скільки копійок ще треба доплатити (0 — оплачено повністю)
function remainingKop(order) {
    return Math.max(0, order.total * 100 - (order.paidKop || 0));
}

async function apiGet(token, urlPath) {
    const res = await fetch(API + urlPath, { headers: { 'X-Token': token } });
    if (!res.ok) throw new Error(`monobank ${urlPath}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
}

// Знаходить банку за її sendId (частина посилання send.monobank.ua/jar/<sendId>).
// Повертає { id, webHookUrl } — id банки і поточну адресу webhook цього токена.
async function findJar(token, sendId) {
    const info = await apiGet(token, '/personal/client-info');
    const jar = (info.jars || []).find(j => j.sendId === sendId || j.sendId === `jar/${sendId}`);
    if (!jar) {
        const known = (info.jars || []).map(j => `${j.title} → ${j.sendId}`).join(', ') || 'немає банок';
        throw new Error(`Банку ${sendId} не знайдено. Є: ${known}`);
    }
    return { id: jar.id, webHookUrl: info.webHookUrl || '' };
}

// Просимо monobank надсилати кожну нову операцію на нашу адресу (банк спершу перевіряє її GET-запитом)
async function setWebhook(token, url) {
    const res = await fetch(API + '/personal/webhook', {
        method: 'POST',
        headers: { 'X-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ webHookUrl: url })
    });
    if (!res.ok) throw new Error(`monobank webhook: HTTP ${res.status} ${await res.text()}`);
}

async function fetchStatement(token, accountId, fromSec) {
    return apiGet(token, `/personal/statement/${accountId}/${fromSec}`);
}

module.exports = { jarLink, payPageLink, makeOrderCode, matchPayment, remainingKop, findJar, setWebhook, fetchStatement };
