const { Telegraf, Markup } = require('telegraf');
const { message } = require('telegraf/filters');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const { computeStats, formatStatsMessage, priceFor, TICKET_TYPES, isValidTelegramId, addAdminId, removeAdminId, removeScannerId, isImageDocument, statsToSheetRows, rowsToCsv } = require('./logic');
const event = require('./event'); // усе, що відрізняє Nyako-kon від Dristic-con
const mono = require('./mono');

// Автооплата через банку monobank (вмикається, якщо задані обидві змінні)
const MONO_TOKEN = process.env.MONO_TOKEN;
const MONO_JAR = process.env.MONO_JAR; // sendId банки — частина посилання send.monobank.ua/jar/<sendId>
const MONO_ENABLED = Boolean(MONO_TOKEN && MONO_JAR);

// Бот берет токен из скрытых настроек Railway
const bot = new Telegraf(process.env.BOT_TOKEN);
const DEFAULT_ADMIN_IDS = event.defaultAdminIds; // Використовується лише для первинної міграції admins.json
const APP_URL = event.appUrl;
const TEST_APP_URL = `${APP_URL}&test=1`;
const SCANNER_URL = event.scannerUrl;
// request_id для кнопок вибору контакту
const SCANNER_REQUEST_ID = 1; // "Додати сканера"
const ADMIN_REQUEST_ID = 2;   // "Додати адміна"
const PERFORMER_REQUEST_ID = 3; // "Додати виступаючих"

// На Railway це постійний диск /data. DATA_DIR можна перевизначити (наприклад, для тестів).
const DATA_DIR = process.env.DATA_DIR || '/data';

if (!fs.existsSync(DATA_DIR)) {
    try { fs.mkdirSync(DATA_DIR); } catch (e) { console.log(`Папка ${DATA_DIR} відсутня`); }
}

// Одне правило і для читання, і для запису: якщо DATA_DIR існує — працюємо там, інакше поруч з bot.js.
function dataPath(file) {
    return path.join(fs.existsSync(DATA_DIR) ? DATA_DIR : __dirname, file);
}

function loadJson(file, defaultValue) {
    const currentPath = dataPath(file);
    if (!fs.existsSync(currentPath)) fs.writeFileSync(currentPath, JSON.stringify(defaultValue));
    return JSON.parse(fs.readFileSync(currentPath));
}

function saveJson(file, data) {
    fs.writeFileSync(dataPath(file), JSON.stringify(data, null, 2));
}

function loadDB() { return loadJson('tickets.json', {}); }
function saveDB(data) { saveJson('tickets.json', data); }

function loadReqDB() { return loadJson('requests.json', {}); }
function saveReqDB(data) { saveJson('requests.json', data); }

function loadAdminsDB() {
    try {
        const parsed = loadJson('admins.json', DEFAULT_ADMIN_IDS);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch (e) { console.log('admins.json пошкоджено — використовую DEFAULT_ADMIN_IDS'); }
    return DEFAULT_ADMIN_IDS;
}

function saveAdminsDB(adminIds) { saveJson('admins.json', adminIds); }

function isAdmin(idStr) {
    return loadAdminsDB().includes(idStr);
}

function loadScannersDB() {
    try {
        const parsed = loadJson('scanners.json', []);
        if (Array.isArray(parsed)) return parsed;
    } catch (e) { console.log('scanners.json пошкоджено — використовую порожній список'); }
    return [];
}

function saveScannersDB(scannerIds) { saveJson('scanners.json', scannerIds); }

function isScanner(idStr) {
    return loadScannersDB().includes(idStr);
}

// Виступаючі: лише вони можуть купити квиток «Для виступаючих»
function loadPerformersDB() {
    try {
        const parsed = loadJson('performers.json', []);
        if (Array.isArray(parsed)) return parsed;
    } catch (e) { console.log('performers.json пошкоджено — використовую порожній список'); }
    return [];
}
function savePerformersDB(ids) { saveJson('performers.json', ids); }
function isPerformer(idStr) { return loadPerformersDB().includes(idStr); }
function loadNotifiedDB() {
    try { const v = loadJson('performers-notified.json', []); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
function saveNotifiedDB(ids) { saveJson('performers-notified.json', ids); }
const PERFORMER_NOTICE = `🎤 Вітаємо! Ти в списку виступаючих ${event.name}.\nТепер можеш купити квиток «Для виступаючих» через кнопку «Купити квиток 🎟».`;

// Імена людей, яких додали через вибір контакту (щоб у списках було видно не лише ID)
function loadPeopleDB() {
    try { return loadJson('people.json', {}); } catch (e) { return {}; }
}
function rememberPeople(users) {
    const people = loadPeopleDB();
    for (const u of users) {
        const name = [u.first_name, u.last_name].filter(Boolean).join(' ');
        const label = [u.username ? `@${u.username}` : '', name].filter(Boolean).join(' ');
        if (label) people[String(u.user_id)] = label;
    }
    saveJson('people.json', people);
}
function personLabel(id) {
    const label = loadPeopleDB()[id];
    return label ? `${label} (${id})` : id;
}

function loadConfigDB() { return loadJson('config.json', { performerTicketsOpen: true }); }
function saveConfigDB(config) { saveJson('config.json', config); }

const TEST_MARK = '🧪 ТЕСТ\n';

bot.start(async (ctx) => {
    // Вбиваємо синю кнопку зліва знизу
    try { await ctx.setChatMenuButton({ type: 'default' }); } catch(e){}

    const userId = ctx.from.id.toString();
    const userIsAdmin = isAdmin(userId);
    const userIsScanner = isScanner(userId);
    const buttons = [[Markup.button.webApp('Купити квиток 🎟', APP_URL)]];
    if (userIsAdmin || userIsScanner) {
        buttons.push([Markup.button.webApp('📷 Сканер квитків (Адмін)', SCANNER_URL)]);
    }
    if (userIsAdmin) {
        buttons.push(['📊 Статистика', Markup.button.webApp('🧪 Тест', TEST_APP_URL)]);
        const named = { request_name: true, request_username: true };
        buttons.push([Markup.button.userRequest('➕ Додати адміна', ADMIN_REQUEST_ID, named), '👥 Адміни']);
        buttons.push([Markup.button.userRequest('➕ Додати сканера', SCANNER_REQUEST_ID, named), '👥 Сканери']);
        buttons.push([Markup.button.userRequest('➕ Додати виступаючих', PERFORMER_REQUEST_ID, { max_quantity: 10, ...named }), '🎤 Виступаючі']);
        buttons.push(['🟢 Увімкнути виступаючих', '🔴 Вимкнути виступаючих']);
        buttons.push(['♻️ Скинути продажі']);
    }
    ctx.reply(`Вітаємо на ${event.name}! 🎫`, Markup.keyboard(buttons).resize());
});

bot.on('message', async (ctx, next) => {
    if (ctx.message && ctx.message.web_app_data) {
        const rawData = ctx.message.web_app_data.data;

        if (rawData.startsWith('SCAN:')) {
            const ticketId = rawData.replace('SCAN:', '');
            const db = loadDB();

            if (!db[ticketId]) return ctx.reply('❌ Паль! Такого квитка не існує.');
            if (db[ticketId].used) return ctx.reply('⚠️ Увага! Квиток вже використано.');

            db[ticketId].used = true;
            saveDB(db);
            return ctx.reply(`✅ Прохід дозволено! Квиток погашено.${db[ticketId].test ? ' (тест)' : ''}\n🎫 ${db[ticketId].type || 'тип невідомий'}`);
        }

        try {
            const data = JSON.parse(rawData);
            const userId = ctx.from.id;

            if (!TICKET_TYPES[data.ticket] || !Number.isInteger(data.count) || data.count < 1 || data.count > 10) {
                return ctx.reply('Помилка даних. Спробуй ще раз.');
            }

            // Тестова покупка можлива лише для головних адмінів — прапорець від інших ігноруємо.
            const isTest = data.test === true && isAdmin(userId.toString());

            if (data.ticket === 'Для виступаючих' && !isTest) {
                const config = loadConfigDB();
                if (config.performerTicketsOpen === false) {
                    return ctx.reply('Продаж квитків для виступаючих ще не відкрито.');
                }
                if (!isPerformer(userId.toString())) {
                    return ctx.reply('🎤 Квиток «Для виступаючих» — лише для тих, хто пройшов відбір.\n\nЯкщо ти пройшов — напиши оргам, щоб тебе додали до списку виступаючих, і спробуй ще раз. Або обери «Класичний».');
                }
            }

            const price = priceFor(data.ticket);
            const totalSum = data.count * price;

            // ЗБЕРІГАЄМО ЯК ЧЕРНЕТКУ
            const reqDb = loadReqDB();
            reqDb[`draft_${userId}`] = { ticketType: data.ticket, count: data.count, ...(isTest ? { test: true } : {}) };
            saveReqDB(reqDb);

            if (MONO_ENABLED) {
                const order = createOrder(userId, ctx.from.username, data.ticket, data.count, totalSum, isTest);
                return ctx.reply(
                    `${isTest ? TEST_MARK : ''}Обрано: ${data.ticket} - ${data.count} шт.\nДо сплати: ${totalSum} ₴\n\n` +
                    `Обери, як платити — сума і код замовлення вже вписані:\n` +
                    `• є monobank — перша кнопка\n` +
                    `• картка іншого банку, Google Pay — друга\n\n` +
                    `Квиток прийде сюди сам — зазвичай за кілька секунд після оплати. Скрін не потрібен.\n` +
                    `Код замовлення: ${order.code} — не видаляй його з коментаря.`,
                    payButtons(totalSum, order.code)
                );
            }

            return ctx.reply(`${isTest ? TEST_MARK : ''}Обрано: ${data.ticket} - ${data.count} шт.\n\nСума: ${totalSum} ₴\nКартка: 💳 ${event.card}\n\nКидай скрін чека!`);
        } catch (e) {
            return ctx.reply('Помилка даних. Спробуй ще раз.');
        }
    }
    return next();
});

// Обробка чека: фото або зображення, надіслане файлом (без стиснення)
async function handleReceipt(ctx, fileId, kind) {
    const userId = ctx.from.id;
    const reqDb = loadReqDB();
    const draft = reqDb[`draft_${userId}`];

    if (!draft) return ctx.reply('Спочатку обери квитки через кнопку!');

    if (MONO_ENABLED && freshUnpaidOrder(reqDb, userId)) {
        return ctx.reply('Оплату за кнопкою бот перевіряє сам — квиток прийде протягом 1–2 хв, скрін не потрібен.\n\nЯкщо за 5 хв квиток не прийде — надішли скрін ще раз, і орги перевірять вручну.');
    }

    // ФІКСУЄМО ТРАНЗАКЦІЮ (ніяких перезаписів)
    const txId = `tx_${Date.now()}_${userId}`;

    reqDb[txId] = {
        userId: userId,
        ticketType: draft.ticketType,
        count: draft.count,
        adminMsgs: [],
        ...(draft.test ? { test: true } : {})
    };

    // Видаляємо чернетку, щоб другий чек не кинули на ті ж дані
    delete reqDb[`draft_${userId}`];
    // Людина пішла ручним шляхом — знімаємо її автозамовлення, щоб не видати квитки двічі
    for (const key of Object.keys(reqDb)) {
        if (key.startsWith('order_') && reqDb[key].userId === userId) delete reqDb[key];
    }

    const caption = `${draft.test ? TEST_MARK : ''}Чек від @${ctx.message.from.username || userId}\nКвитки: ${draft.ticketType} (${draft.count} шт.)`;
    const extra = {
        caption,
        reply_markup: {
            inline_keyboard: [
                [{ text: '✅ Підтвердити', callback_data: `confirm_${txId}` }],
                [{ text: '❌ Відхилити', callback_data: `reject_${txId}` }]
            ]
        }
    };

    for (const adminId of loadAdminsDB()) {
        try {
            const msg = kind === 'document'
                ? await ctx.telegram.sendDocument(adminId, fileId, extra)
                : await ctx.telegram.sendPhoto(adminId, fileId, extra);
            reqDb[txId].adminMsgs.push({ chatId: adminId, messageId: msg.message_id });
        } catch (e) { console.log(e); }
    }

    saveReqDB(reqDb);
    ctx.reply('Чек полетів до оргів! Очікуй.');
}

bot.on('photo', (ctx) => {
    const photo = ctx.message.photo[ctx.message.photo.length - 1];
    return handleReceipt(ctx, photo.file_id, 'photo');
});

bot.on('document', (ctx, next) => {
    if (isImageDocument(ctx.message.document)) {
        return handleReceipt(ctx, ctx.message.document.file_id, 'document');
    }
    return next(); // не зображення — далі розбереться обробник "неправильний формат"
});

// Створює квитки (QR) і надсилає їх покупцю. Спільне для ручного підтвердження і автооплати.
async function issueTickets(telegram, tx) {
    const db = loadDB();
    const ticketsToSend = [];
    const userId = tx.userId;
    const mark = tx.test ? TEST_MARK : '';

    for (let i = 0; i < tx.count; i++) {
        const tId = `${event.ticketPrefix}_${userId}_${Math.random().toString(36).substring(7)}`;
        db[tId] = { used: false, owner: userId, type: tx.ticketType, date: new Date().toISOString(), ...(tx.test ? { test: true } : {}) };
        const qrBuf = await QRCode.toBuffer(tId);
        ticketsToSend.push({ type: 'photo', media: { source: qrBuf } });
    }

    saveDB(db);

    await telegram.sendMessage(userId, `${mark}Оплата підтверджена! Твої квитки (${tx.count} шт.):`);
    await telegram.sendMediaGroup(userId, ticketsToSend);
}

// ---------- Автооплата через банку monobank ----------
// Дві кнопки оплати: застосунок mono і та сама банка всередині Telegram (для будь-якої картки)
function payButtons(amountUah, code, verb = 'Оплатити') {
    return Markup.inlineKeyboard([
        // Звичайне посилання: якщо стоїть mono — відкриється застосунок
        [Markup.button.url(`💳 ${verb} в mono — ${amountUah} ₴`, mono.jarLink(MONO_JAR, amountUah, code))],
        // Те саме всередині Telegram — телефон не перехоплює посилання в mono, можна платити будь-якою карткою
        [Markup.button.webApp(`🏦 Іншою карткою — ${amountUah} ₴`, mono.payPageLink(event.payUrl, MONO_JAR, amountUah, code))]
    ]);
}

// Свіже неоплачене замовлення людини (оплата ще може бути в дорозі)
const FRESH_ORDER_MS = 5 * 60 * 1000;
function freshUnpaidOrder(reqDb, userId) {
    return Object.keys(reqDb)
        .filter(k => k.startsWith('order_') && reqDb[k].userId === userId && Date.now() - reqDb[k].createdAt < FRESH_ORDER_MS)
        .map(k => reqDb[k])[0] || null;
}
// Замовлення зберігаються в requests.json під ключами order_<код> і живуть 3 доби.
const ORDER_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MONO_STATE_FILE = 'mono-state.json';
const MONO_POLL_MS = 65 * 1000; // client-info і виписка — не частіше 1 разу на 60 с

function createOrder(userId, username, ticketType, count, total, isTest) {
    const reqDb = loadReqDB();
    const codes = Object.keys(reqDb).filter(k => k.startsWith('order_')).map(k => reqDb[k].code);
    const code = mono.makeOrderCode('DR', codes);
    reqDb[`order_${code}`] = { code, userId, username: username || null, ticketType, count, total, createdAt: Date.now(), ...(isTest ? { test: true } : {}) };
    saveReqDB(reqDb);
    return reqDb[`order_${code}`];
}

function notifyAdmins(telegram, text) {
    return Promise.all(loadAdminsDB().map(id => telegram.sendMessage(id, text).catch(() => {})));
}

// Платежі обробляються строго по одному: webhook і перевірка виписки можуть принести той самий платіж одночасно
let monoQueue = Promise.resolve();
function runExclusive(fn) {
    const p = monoQueue.then(fn);
    monoQueue = p.catch(() => {});
    return p;
}

// Запасний шлях: раз на хвилину читаємо виписку банки (раптом webhook не дійшов)
async function checkMonoPayments(telegram, jarId) {
    const { lastTime } = loadJson(MONO_STATE_FILE, { lastTime: 0, seen: [] });
    const now = Math.floor(Date.now() / 1000);
    const from = Math.max(lastTime - 120, now - 24 * 3600); // невелике перекриття, щоб нічого не пропустити
    const items = await mono.fetchStatement(MONO_TOKEN, jarId, from);
    return runExclusive(() => processMonoItems(telegram, items, 'виписка'));
}

async function processMonoItems(telegram, items, source = '') {
    const state = loadJson(MONO_STATE_FILE, { lastTime: 0, seen: [] });

    for (const item of items.sort((a, b) => a.time - b.time)) {
        state.lastTime = Math.max(state.lastTime, item.time);
        if (state.seen.includes(item.id) || !(item.amount > 0)) continue;
        state.seen.push(item.id);

        // Свіжий стан замовлень на кожен платіж (поки ми чекали API, могли з'явитися нові)
        const reqDb = loadReqDB();
        for (const key of Object.keys(reqDb)) {
            if (key.startsWith('order_') && Date.now() - reqDb[key].createdAt > ORDER_TTL_MS) delete reqDb[key];
        }
        const orders = Object.keys(reqDb).filter(k => k.startsWith('order_')).map(k => reqDb[k]);
        const code = mono.matchPayment(item, orders);
        const sum = (item.amount / 100).toFixed(2);
        console.log(`monobank (${source}): +${sum} ₴, коментар: "${item.comment || ''}" → ${code || 'не знайдено'}`);

        if (!code) {
            saveReqDB(reqDb);
            await notifyAdmins(telegram, `💸 На банку надійшло ${sum} ₴ без відповідного замовлення.\nКоментар: ${item.comment || '(порожньо)'}\nОпис: ${item.description || ''}`);
            continue;
        }

        const order = reqDb[`order_${code}`];
        order.paidKop = (order.paidKop || 0) + item.amount;
        const leftKop = mono.remainingKop(order);

        if (leftKop > 0) {
            // Недоплата: зараховуємо і просимо доплатити решту з тим самим кодом
            saveReqDB(reqDb);
            saveJson(MONO_STATE_FILE, state);
            const paid = (order.paidKop / 100).toFixed(2);
            const left = Math.ceil(leftKop / 100);
            await telegram.sendMessage(order.userId,
                `Отримали ${paid} з ${order.total} ₴ за замовлення ${code}.\nДоплати ще ${left} ₴ з тим самим кодом у коментарі — і квитки прийдуть автоматично.`,
                payButtons(left, code, 'Доплатити')
            ).catch(e => console.log('Не вдалося написати покупцю про недоплату', e.message));
            await notifyAdmins(telegram, `${order.test ? TEST_MARK : ''}⚠️ Недоплата ${code}: @${order.username || order.userId} надіслав ${sum} ₴, всього ${paid} з ${order.total} ₴. Попросили доплатити.`);
            continue;
        }

        delete reqDb[`order_${code}`];
        delete reqDb[`draft_${order.userId}`]; // скрін уже не потрібен
        saveReqDB(reqDb);
        saveJson(MONO_STATE_FILE, state); // фіксуємо одразу, щоб не видати квитки двічі

        try {
            await issueTickets(telegram, order);
            const totalPaid = (order.paidKop / 100).toFixed(2);
            const extra = order.paidKop > order.total * 100 ? ` (переплата ${((order.paidKop - order.total * 100) / 100).toFixed(2)} ₴)` : '';
            await notifyAdmins(telegram, `${order.test ? TEST_MARK : ''}🤖 Автооплата: @${order.username || order.userId} — ${order.ticketType} (${order.count} шт.), ${totalPaid} ₴${extra}, код ${code}`);
        } catch (e) {
            console.log('Не вдалося видати квитки після автооплати', e);
            await notifyAdmins(telegram, `⚠️ Оплата ${code} прийшла (${sum} ₴), але квитки не надіслались: ${e.message}`);
        }
    }

    state.seen = state.seen.slice(-500);
    saveJson(MONO_STATE_FILE, state);
}

// Одна помилка — не привід панікувати (мережа, ліміт запитів). Сповіщаємо після 3 поспіль (~3 хв).
let monoFailing = false;
let monoErrorsInRow = 0;
async function reportMonoHealth(telegram, error, immediate = false) {
    monoErrorsInRow = error ? monoErrorsInRow + 1 : 0;
    if (error && !monoFailing && (immediate || monoErrorsInRow >= 3)) {
        monoFailing = true;
        await notifyAdmins(telegram, `🚨 Автооплата не працює: ${error.message}\nПокупці не отримають квитки автоматично — підтверджуйте скріни вручну. Перевір MONO_TOKEN / MONO_JAR у Railway.`);
    } else if (!error && monoFailing) {
        monoFailing = false;
        await notifyAdmins(telegram, '✅ Автооплата знову працює.');
    }
}

// Основний шлях: monobank сам надсилає кожну операцію на секретну адресу нашого сервера
let monoJarId = null;
const MONO_WEBHOOK_PATH = `/mono/${crypto.createHash('sha256').update(`mono-webhook:${MONO_TOKEN || ''}`).digest('hex').slice(0, 32)}`;
const PUBLIC_URL = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');

function attachMonoWebhook(app, telegram) {
    app.get(MONO_WEBHOOK_PATH, (req, res) => res.sendStatus(200)); // перевірка адреси від monobank
    app.post(MONO_WEBHOOK_PATH, express.json(), (req, res) => {
        res.sendStatus(200); // відповідаємо одразу — monobank чекає лише 5 с
        const data = req.body && req.body.type === 'StatementItem' ? req.body.data : null;
        console.log(`monobank webhook: подія ${req.body && req.body.type}, ${data && data.account === monoJarId ? 'наша банка' : 'інший рахунок'}`);
        // Токен бачить усі рахунки власника — беремо лише операції нашої банки, решту ігноруємо
        if (!data || !data.statementItem || !monoJarId || data.account !== monoJarId) return;
        runExclusive(() => processMonoItems(telegram, [data.statementItem], 'webhook'))
            .catch(e => console.log('monobank webhook:', e.message));
    });
}

// Вмикаємо webhook не одразу: на Railway новий контейнер отримує трафік лише через кілька секунд після старту,
// а monobank перевіряє адресу в момент запиту. Якщо не вийшло — повторюємо; раз на 30 хв перевіряємо, що webhook на місці.
function scheduleMonoWebhook(knownUrl) {
    if (!PUBLIC_URL) {
        console.log('monobank: немає публічної адреси (PUBLIC_URL / RAILWAY_PUBLIC_DOMAIN) — webhook вимкнено');
        return;
    }
    const url = PUBLIC_URL.replace(/\/$/, '') + MONO_WEBHOOK_PATH;
    let known = knownUrl; // адреса з першого client-info, щоб не питати monobank зайвий раз
    let failures = 0;
    const run = async () => {
        try {
            const current = known !== undefined ? known : (await mono.findJar(MONO_TOKEN, MONO_JAR)).webHookUrl;
            known = undefined;
            if (current !== url) {
                await mono.setWebhook(MONO_TOKEN, url);
                console.log('monobank: webhook увімкнено — оплати приходитимуть миттєво');
            } else if (failures > 0 || knownUrl !== undefined) {
                console.log('monobank: webhook на місці');
            }
            knownUrl = undefined;
            failures = 0;
            setTimeout(run, 30 * 60 * 1000);
        } catch (e) {
            known = undefined;
            failures += 1;
            const waitMin = Math.min(10, 2 ** (failures - 1)); // 1, 2, 4, 8, 10 хв
            console.log(`monobank: webhook поки не вдалося увімкнути (${e.message}), повтор через ${waitMin} хв; до того — перевірка виписки`);
            setTimeout(run, waitMin * 60 * 1000);
        }
    };
    setTimeout(run, 20 * 1000);
}

async function startMonoPolling(telegram) {
    let jarId;
    let currentWebhook = '';
    try {
        const jar = await mono.findJar(MONO_TOKEN, MONO_JAR);
        jarId = jar.id;
        currentWebhook = jar.webHookUrl;
    } catch (e) {
        console.log('monobank: не вдалося запустити —', e.message);
        await reportMonoHealth(telegram, e, true);
        // Спробуємо ще раз за 5 хв (наприклад, після оновлення токена)
        setTimeout(() => startMonoPolling(telegram), 5 * 60 * 1000);
        return;
    }
    await reportMonoHealth(telegram, null);
    // Перший запуск: старі поповнення банки не чіпаємо, стежимо лише за новими
    if (!fs.existsSync(dataPath(MONO_STATE_FILE))) {
        saveJson(MONO_STATE_FILE, { lastTime: Math.floor(Date.now() / 1000), seen: [] });
    }
    monoJarId = jarId;
    console.log('monobank: банку знайдено, запасна перевірка виписки кожні 65 с');

    scheduleMonoWebhook(currentWebhook);
    const tick = () => checkMonoPayments(telegram, jarId)
        .then(() => reportMonoHealth(telegram, null))
        .catch(e => { console.log('monobank:', e.message); return reportMonoHealth(telegram, e); });
    setTimeout(() => { tick(); setInterval(tick, MONO_POLL_MS); }, MONO_POLL_MS);
}

bot.action(/confirm_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');

    const txId = ctx.match[1];
    const reqDb = loadReqDB();
    const tx = reqDb[txId];

    if (!tx) return ctx.answerCbQuery('Запит застарів або вже оброблений.');

    try {
        const mark = tx.test ? TEST_MARK : '';
        await issueTickets(ctx.telegram, tx);

        for (const m of tx.adminMsgs) {
            try {
                await ctx.telegram.editMessageCaption(m.chatId, m.messageId, undefined, `${mark}✅ Схвалено адміном @${ctx.from.username || ctx.from.id}\nКвитки: ${tx.ticketType} (${tx.count} шт.)`);
            } catch (e) { console.log('Не вдалося оновити кнопки'); }
        }

        delete reqDb[txId];
        saveReqDB(reqDb);
    } catch (err) {
        console.log(err);
        ctx.reply('Помилка при створенні квитків.');
    }
});

bot.action(/reject_(.+)/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return;

    const txId = ctx.match[1];
    const reqDb = loadReqDB();
    const tx = reqDb[txId];

    if (tx) {
        const mark = tx.test ? TEST_MARK : '';
        for (const m of tx.adminMsgs) {
            try { await ctx.telegram.editMessageCaption(m.chatId, m.messageId, undefined, `${mark}❌ Відхилено адміном @${ctx.from.username}`); } catch(e){}
        }
        await ctx.telegram.sendMessage(tx.userId, `${mark}Твій чек відхилено. Звернись до оргів.`);

        delete reqDb[txId];
        saveReqDB(reqDb);
    }
});

bot.command('myid', (ctx) => {
    ctx.reply(`Твій ID: ${ctx.from.id}`);
});

bot.command('addadmin', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    const targetId = ctx.message.text.split(' ')[1];
    if (!targetId || !isValidTelegramId(targetId)) return ctx.reply('Використання: /addadmin <telegram_id>');

    const admins = loadAdminsDB();
    const result = addAdminId(admins, targetId);
    if (!result.added) return ctx.reply('Цей користувач вже адмін.');

    saveAdminsDB(result.adminIds);
    ctx.reply(`✅ Додано адміна ${targetId}. Всього адмінів: ${result.adminIds.length}`);
});

bot.command('removeadmin', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    const targetId = ctx.message.text.split(' ')[1];
    if (!targetId || !isValidTelegramId(targetId)) return ctx.reply('Використання: /removeadmin <telegram_id>');

    const admins = loadAdminsDB();
    const result = removeAdminId(admins, targetId);
    if (!result.removed) {
        if (result.reason === 'last_admin') return ctx.reply('❌ Не можна видалити останнього адміна.');
        return ctx.reply('Цей ID не є адміном.');
    }

    saveAdminsDB(result.adminIds);
    ctx.reply(`✅ Видалено адміна ${targetId}. Всього адмінів: ${result.adminIds.length}`);
});

function openPerformerSales(ctx) {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
    const config = loadConfigDB();
    config.performerTicketsOpen = true;
    saveConfigDB(config);
    ctx.reply('🟢 Продаж квитків для виступаючих відкрито.');
}

function closePerformerSales(ctx) {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
    const config = loadConfigDB();
    config.performerTicketsOpen = false;
    saveConfigDB(config);
    ctx.reply('🔴 Продаж квитків для виступаючих закрито.');
}

function sendStats(ctx) {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    const ticketsDb = loadDB();
    const requestsDb = loadReqDB();
    const config = loadConfigDB();
    const stats = computeStats(ticketsDb, requestsDb);

    ctx.reply(formatStatsMessage(stats, config.performerTicketsOpen));
}

bot.command('performer_open', openPerformerSales);
bot.command('performer_close', closePerformerSales);
bot.command('stats', sendStats);

bot.hears('📊 Статистика', sendStats);
bot.hears('🟢 Увімкнути виступаючих', openPerformerSales);
bot.hears('🔴 Вимкнути виступаючих', closePerformerSales);


// Кнопки "➕ Додати адміна" / "➕ Додати сканера" відкривають список контактів;
// Telegram повертає вибраних користувачів з request_id тієї кнопки, яку натиснули.
const CONTACT_PICKERS = {
    [ADMIN_REQUEST_ID]: { load: loadAdminsDB, save: saveAdminsDB, addedLabel: 'адміна', countLabel: 'адмінів', alreadyLabel: 'Вже адмін' },
    [SCANNER_REQUEST_ID]: { load: loadScannersDB, save: saveScannersDB, addedLabel: 'сканера', countLabel: 'сканерів', alreadyLabel: 'Вже сканер' },
    [PERFORMER_REQUEST_ID]: {
        load: loadPerformersDB, save: savePerformersDB, addedLabel: 'виступаючих', countLabel: 'виступаючих', alreadyLabel: 'Вже у списку',
        note: '🤫 Їм нічого не надіслано. Коли оголосите результати — відкрий «🎤 Виступаючі» і натисни «📣 Повідомити».'
    }
};

bot.on(message('users_shared'), async (ctx, next) => {
    const shared = ctx.message.users_shared;
    const picker = CONTACT_PICKERS[shared.request_id];
    if (!picker) return next();
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    let ids = picker.load();
    const added = [];
    const already = [];
    for (const user of shared.users) {
        const id = user.user_id.toString();
        const result = addAdminId(ids, id);
        if (result.added) {
            ids = result.adminIds;
            added.push(id);
        } else {
            already.push(id);
        }
    }

    if (added.length) picker.save(ids);
    rememberPeople(shared.users);

    const lines = [];
    if (added.length) lines.push(`✅ Додано ${picker.addedLabel}: ${added.map(personLabel).join(', ')}. Всього ${picker.countLabel}: ${ids.length}`);
    if (already.length) lines.push(`${picker.alreadyLabel}: ${already.map(personLabel).join(', ')}`);

    if (picker.note && added.length) lines.push(picker.note);
    return ctx.reply(lines.join('\n'));
});

// ---------- Списки людей з кнопками «❌ видалити» ----------
const ROLE_LISTS = {
    admin: {
        title: '👥 Адміни', addButton: '➕ Додати адміна', load: loadAdminsDB, save: saveAdminsDB,
        remove: (ids, id) => { const r = removeAdminId(ids, id); return { removed: r.removed, ids: r.adminIds, reason: r.reason }; }
    },
    scanner: {
        title: '👥 Сканери', addButton: '➕ Додати сканера', load: loadScannersDB, save: saveScannersDB,
        remove: (ids, id) => { const r = removeScannerId(ids, id); return { removed: r.removed, ids: r.scannerIds }; }
    },
    perf: {
        title: '🎤 Виступаючі', addButton: '➕ Додати виступаючих', load: loadPerformersDB, save: savePerformersDB, clearable: true,
        remove: (ids, id) => { const r = removeScannerId(ids, id); return { removed: r.removed, ids: r.scannerIds }; }
    }
};

function roleListView(role) {
    const def = ROLE_LISTS[role];
    const ids = def.load();
    if (!ids.length) return { text: `${def.title}: список порожній.\nДодай кнопкою «${def.addButton}».`, extra: {} };
    const notified = role === 'perf' ? loadNotifiedDB() : [];
    const mark = id => (notified.includes(id) ? ' ✉️' : '');
    const rows = ids.map(id => [Markup.button.callback(`❌ ${personLabel(id)}`.slice(0, 60), `ppl:rm:${role}:${id}`)]);
    let legend = '';
    if (role === 'perf') {
        const fresh = ids.filter(id => !notified.includes(id)).length;
        if (fresh) rows.push([Markup.button.callback(`📣 Повідомити виступаючих (${fresh})`, 'ppl:notify:perf')]);
        legend = '\n✉️ — уже отримав повідомлення.';
    }
    if (def.clearable) rows.push([Markup.button.callback('🧹 Очистити весь список', `ppl:clear:${role}`)]);
    return {
        text: `${def.title} (${ids.length}):\n${ids.map((id, i) => `${i + 1}. ${personLabel(id)}${mark(id)}`).join('\n')}\n\nНатисни ❌, щоб видалити людину.${legend}`,
        extra: Markup.inlineKeyboard(rows)
    };
}

function showRoleList(role) {
    return (ctx) => {
        if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
        const view = roleListView(role);
        return ctx.reply(view.text, view.extra);
    };
}
bot.hears('👥 Адміни', showRoleList('admin'));
bot.hears('➖ Видалити адміна', showRoleList('admin')); // стара кнопка, якщо в когось ще не оновилась клавіатура
bot.hears('👥 Сканери', showRoleList('scanner'));
bot.hears('🎤 Виступаючі', showRoleList('perf'));
bot.hears('📋 Виступаючі', showRoleList('perf'));
bot.command('performers', showRoleList('perf'));

async function editView(ctx, view) {
    try { await ctx.editMessageText(view.text, view.extra); } catch (e) { /* повідомлення не змінилось */ }
}

bot.action(/^ppl:view:(admin|scanner|perf)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    await editView(ctx, roleListView(ctx.match[1]));
    return ctx.answerCbQuery();
});

bot.action(/^ppl:rm:(admin|scanner|perf):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    const [, role, id] = ctx.match;
    const def = ROLE_LISTS[role];
    const result = def.remove(def.load(), id);
    if (!result.removed) {
        await editView(ctx, roleListView(role));
        return ctx.answerCbQuery(result.reason === 'last_admin' ? '❌ Не можна видалити останнього адміна' : 'Вже видалено');
    }
    def.save(result.ids);
    if (role === 'perf') saveNotifiedDB(loadNotifiedDB().filter(x => x !== id));
    await editView(ctx, roleListView(role));
    return ctx.answerCbQuery(`Видалено: ${personLabel(id)}`.slice(0, 190));
});

bot.action(/^ppl:notify:perf$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    const notified = loadNotifiedDB();
    const fresh = loadPerformersDB().filter(id => !notified.includes(id));
    if (!fresh.length) { await editView(ctx, roleListView('perf')); return ctx.answerCbQuery('Усі вже повідомлені'); }
    const closed = loadConfigDB().performerTicketsOpen === false;
    await editView(ctx, {
        text: `📣 Надіслати повідомлення ${fresh.length} виступаючим?\n\n«${PERFORMER_NOTICE}»` +
            (closed ? '\n\n⚠️ Продаж квитків для виступаючих зараз вимкнено — після розсилки натисни «🟢 Увімкнути виступаючих», щоб вони могли купити.' : ''),
        extra: Markup.inlineKeyboard([
            [Markup.button.callback('✅ Надіслати', 'ppl:notify:perf:yes')],
            [Markup.button.callback('↩️ Скасувати', 'ppl:view:perf')]
        ])
    });
    return ctx.answerCbQuery();
});

bot.action(/^ppl:notify:perf:yes$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    await ctx.answerCbQuery('Надсилаю…');
    const notified = loadNotifiedDB();
    const fresh = loadPerformersDB().filter(id => !notified.includes(id));
    const sent = [];
    const unreachable = [];
    for (const id of fresh) {
        try { await ctx.telegram.sendMessage(id, PERFORMER_NOTICE); sent.push(id); } catch (e) { unreachable.push(personLabel(id)); }
    }
    saveNotifiedDB([...loadNotifiedDB(), ...sent]);
    const view = roleListView('perf');
    const report = `✅ Повідомлено: ${sent.length}.` +
        (unreachable.length ? `\nℹ️ Не вдалося написати: ${unreachable.join(', ')} — вони ще не запускали бота. Попроси їх відкрити бота і натисни «📣 Повідомити» ще раз (тоді отримають лише вони).` : '');
    await editView(ctx, { text: `${report}\n\n${view.text}`, extra: view.extra });
});

bot.action(/^ppl:clear:perf$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    const count = loadPerformersDB().length;
    await editView(ctx, {
        text: `🧹 Очистити список виступаючих (${count})?\nВони не зможуть купити квиток «Для виступаючих», поки їх не додадуть знову.`,
        extra: Markup.inlineKeyboard([
            [Markup.button.callback('✅ Так, очистити', 'ppl:clear:perf:yes')],
            [Markup.button.callback('↩️ Скасувати', 'ppl:view:perf')]
        ])
    });
    return ctx.answerCbQuery();
});

bot.action(/^ppl:clear:perf:yes$/, async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    savePerformersDB([]);
    saveNotifiedDB([]);
    await editView(ctx, { text: '✅ Список виступаючих очищено.', extra: {} });
    return ctx.answerCbQuery('Очищено');
});

bot.command('removeperformer', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
    const targetId = ctx.message.text.split(' ')[1];
    if (!targetId || !isValidTelegramId(targetId)) return ctx.reply('Використання: /removeperformer <telegram_id>');
    const result = removeScannerId(loadPerformersDB(), targetId);
    if (!result.removed) return ctx.reply('Цього ID немає у списку виступаючих.');
    savePerformersDB(result.scannerIds);
    saveNotifiedDB(loadNotifiedDB().filter(x => x !== targetId));
    ctx.reply(`✅ Видалено з виступаючих: ${personLabel(targetId)}. Залишилось: ${result.scannerIds.length}`);
});

bot.command('addscanner', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    const targetId = ctx.message.text.split(' ')[1];
    if (!targetId || !isValidTelegramId(targetId)) return ctx.reply('Використання: /addscanner <telegram_id>');

    const scanners = loadScannersDB();
    const { adminIds: newScanners, added } = addAdminId(scanners, targetId);
    if (!added) return ctx.reply('Цей користувач вже сканер.');

    saveScannersDB(newScanners);
    ctx.reply(`✅ Додано сканера ${targetId}. Всього сканерів: ${newScanners.length}`);
});

bot.command('removescanner', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');

    const targetId = ctx.message.text.split(' ')[1];
    if (!targetId || !isValidTelegramId(targetId)) return ctx.reply('Використання: /removescanner <telegram_id>');

    const scanners = loadScannersDB();
    const result = removeScannerId(scanners, targetId);
    if (!result.removed) return ctx.reply('Цей ID не є сканером.');

    saveScannersDB(result.scannerIds);
    ctx.reply(`✅ Видалено сканера ${targetId}. Всього сканерів: ${result.scannerIds.length}`);
});

// Обнулення між івентами: квитки, незавершені покупки і список виступаючих ідуть в архів.
function resetWarning() {
    const count = Object.keys(loadDB()).length;
    const performers = loadPerformersDB().length;
    return {
        text: `⚠️ Скинути продажі?\n\n• ${count} квитків і всі незавершені покупки перейдуть в архів, статистика почнеться з нуля\n• список виступаючих (${performers}) буде очищено\n\nАдміни і сканери залишаться.`,
        extra: Markup.inlineKeyboard([
            [Markup.button.callback('✅ Так, скинути', 'reset:yes')],
            [Markup.button.callback('↩️ Скасувати', 'reset:no')]
        ])
    };
}

function doReset() {
    const ticketsDb = loadDB();
    const requestsDb = loadReqDB();
    const performers = loadPerformersDB();
    const count = Object.keys(ticketsDb).length;
    // Спершу архів, потім очищення: якщо архів не запишеться, нічого не зітреться.
    const archivedAt = new Date().toISOString();
    const archiveFile = `archive-${archivedAt.replace(/[:.]/g, '-')}.json`;
    saveJson(archiveFile, { archivedAt, tickets: ticketsDb, requests: requestsDb, performers });
    saveDB({});
    saveReqDB({});
    savePerformersDB([]);
    saveNotifiedDB([]);
    return `✅ Продажі скинуто. ${count} квитків перенесено в архів (${archiveFile}), список виступаючих очищено.`;
}

function askReset(ctx) {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
    const w = resetWarning();
    return ctx.reply(w.text, w.extra);
}
bot.hears('♻️ Скинути продажі', askReset);

bot.command('reset_tickets', (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.reply('Тільки для оргів!');
    if (ctx.message.text.split(' ')[1] === 'confirm') return ctx.reply(doReset());
    return askReset(ctx);
});

bot.action('reset:yes', async (ctx) => {
    if (!isAdmin(ctx.from.id.toString())) return ctx.answerCbQuery('Тільки для оргів!');
    await editView(ctx, { text: doReset(), extra: {} });
    return ctx.answerCbQuery('Готово');
});

bot.action('reset:no', async (ctx) => {
    await editView(ctx, { text: '↩️ Скасовано, нічого не змінено.', extra: {} });
    return ctx.answerCbQuery();
});

// Останній обробник: усе, що не розпізнали вище. Якщо людина чекає на оплату,
// а надіслала не зображення (посилання, текст, PDF, стікер...) — кажемо, що потрібне саме фото.
bot.on('message', (ctx) => {
    const reqDb = loadReqDB();
    if (MONO_ENABLED && freshUnpaidOrder(reqDb, ctx.from.id)) {
        return ctx.reply('Чекаю на оплату за кнопкою вище — квиток прийде сам протягом 1–2 хв після оплати.');
    }
    if (reqDb[`draft_${ctx.from.id}`]) {
        return ctx.reply('⚠️ Потрібен саме скріншот чека — зображенням (фото).\nПосилання, текст чи інші файли не підходять. Надішли, будь ласка, скріншот.');
    }
});

bot.catch((err, ctx) => {
    console.log('Помилка обробки оновлення:', err);
});

// Статистика для Google-таблиці (кошторису): таблиця тягне її формулою IMPORTDATA.
// Доступ лише з правильним ключем (?key=...), тестові квитки не враховуються.
function keyMatches(given, expected) {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(String(expected));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createStatsApp(statsKey) {
    const app = express();
    if (!statsKey) return app;
    app.get('/stats.csv', (req, res) => {
        if (!keyMatches(req.query.key, statsKey)) return res.status(403).send('Forbidden');
        const stats = computeStats(loadDB(), loadReqDB());
        const updatedAt = new Date().toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' });
        res.type('text/csv; charset=utf-8').send(rowsToCsv(statsToSheetRows(stats, updatedAt)));
    });
    return app;
}

if (require.main === module) {
    bot.launch();
    console.log(`Бот ${event.name}: запущено!`);

    const app = createStatsApp(process.env.STATS_KEY);
    if (MONO_ENABLED) attachMonoWebhook(app, bot.telegram);

    const startMono = () => {
        if (MONO_ENABLED) startMonoPolling(bot.telegram);
        else console.log('monobank: вимкнено (немає MONO_TOKEN / MONO_JAR)');
    };

    if (process.env.STATS_KEY || MONO_ENABLED) {
        const port = process.env.PORT || 3000;
        // Сервер має вже слухати, коли monobank перевірятиме адресу webhook
        app.listen(port, () => { console.log(`HTTP-сервер: порт ${port}`); startMono(); });
    } else {
        startMono();
    }

    process.once('SIGINT', () => bot.stop('SIGINT'));
    process.once('SIGTERM', () => bot.stop('SIGTERM'));
}

module.exports = { bot, createStatsApp, checkMonoPayments, attachMonoWebhook, MONO_WEBHOOK_PATH, setMonoJarId: id => { monoJarId = id; } };
