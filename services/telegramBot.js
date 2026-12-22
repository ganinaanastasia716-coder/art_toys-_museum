import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { store } from '../data/store.js';
import { computeImageSignature, compareVisualSignatures } from './visualMatcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PHOTOS_DIR = path.resolve(__dirname, '../photos');

const TELEGRAM_API_BASE = 'https://api.telegram.org';

function resolveMiniAppUrl(explicitUrl) {
  const url = (explicitUrl || process.env.TELEGRAM_MINI_APP_URL || '').trim();
  if (!url || url.includes('popov-toy-museum.ai.studio')) {
    return process.env.APP_URL || 'https://ais-pre-z6vd54x7akobp6hnobbcij-851278613227.asia-east1.run.app';
  }
  return url;
}

function resolveBotMode(explicitMode) {
  const m = (explicitMode || process.env.TELEGRAM_BOT_MODE || 'polling').toLowerCase().trim();
  const currentUrl = resolveMiniAppUrl(process.env.TELEGRAM_MINI_APP_URL);
  if (m === 'webhook' && currentUrl.includes('popov-toy-museum.ai.studio')) {
    return 'polling';
  }
  return m;
}

export class TelegramBotService {
  constructor(options = {}) {
    this.token = options.token || process.env.TELEGRAM_BOT_TOKEN || '';
    this.miniAppUrl = resolveMiniAppUrl(options.miniAppUrl);
    this.webhookSecret = options.webhookSecret || process.env.TELEGRAM_WEBHOOK_SECRET || '';
    this.mode = resolveBotMode(options.mode); // 'polling' | 'webhook'
    this.isPolling = false;
    this.pollingAbortController = null;
    this.botInfo = null;
  }

  isConfigured() {
    return Boolean(this.token && this.token.trim().length > 10);
  }

  /**
   * Helper to perform Telegram Bot API calls securely
   */
  async callApi(method, payload = {}) {
    if (!this.isConfigured()) {
      throw new Error('Telegram Bot token is not configured.');
    }

    const url = `${TELEGRAM_API_BASE}/bot${this.token}/${method}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await response.json().catch(() => ({ ok: false, description: 'Invalid JSON response' }));
    if (!data.ok) {
      const err = new Error(`Telegram API [${method}] error: ${data.description || response.statusText}`);
      err.errorCode = data.error_code;
      throw err;
    }
    return data.result;
  }

  /**
   * Fetch bot info (getMe)
   */
  async getMe() {
    if (!this.isConfigured()) return null;
    try {
      this.botInfo = await this.callApi('getMe');
      return this.botInfo;
    } catch (err) {
      console.warn('[Telegram Bot] Failed to fetch getMe:', err.message);
      return null;
    }
  }

  /**
   * Get current webhook status from Telegram
   */
  async getWebhookInfo() {
    if (!this.isConfigured()) return null;
    try {
      return await this.callApi('getWebhookInfo');
    } catch (err) {
      console.warn('[Telegram Bot] Failed to fetch getWebhookInfo:', err.message);
      return { error: err.message };
    }
  }

  /**
   * Set webhook URL and configure mini app menu button
   */
  async setWebhook(webhookUrl) {
    if (!this.isConfigured()) {
      throw new Error('TELEGRAM_BOT_TOKEN is missing');
    }

    const payload = {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query']
    };

    if (this.webhookSecret) {
      payload.secret_token = this.webhookSecret;
    }

    const result = await this.callApi('setWebhook', payload);
    console.log(`[Telegram Bot] Webhook successfully registered to: ${webhookUrl}`);

    // Set Menu Button to open Mini App directly
    try {
      await this.callApi('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: '🏛 Музей',
          web_app: { url: this.miniAppUrl }
        }
      });
      console.log(`[Telegram Bot] Menu button configured with Mini App URL: ${this.miniAppUrl}`);
    } catch (menuErr) {
      console.warn('[Telegram Bot] Note: setChatMenuButton error:', menuErr.message);
    }

    // Set Bot commands list
    try {
      await this.callApi('setMyCommands', {
        commands: [
          { command: 'start', description: 'Запустить гид и открыть меню' },
          { command: 'museum', description: 'Главная витрина ART TOYS MUSEUM' },
          { command: 'scan', description: 'Сканировать экспонат' },
          { command: 'map', description: 'Карта залов музея' },
          { command: 'keeper', description: 'Режим хранителя' },
          { command: 'wishlist', description: 'Закупки фонда (для хранителя)' },
          { command: 'help', description: 'Информация о музее' }
        ]
      });
    } catch (cmdErr) {
      console.warn('[Telegram Bot] Note: setMyCommands error:', cmdErr.message);
    }

    return result;
  }

  /**
   * Remove webhook (required before switching to polling)
   */
  async deleteWebhook() {
    if (!this.isConfigured()) return;
    try {
      await this.callApi('deleteWebhook', { drop_pending_updates: false });
      console.log('[Telegram Bot] Webhook deleted');
    } catch (err) {
      console.warn('[Telegram Bot] Failed to delete webhook:', err.message);
    }
  }

  /**
   * Helper to build the main navigation keyboard for Telegram chat.
   * Includes:
   * - 🏛 Открыть ART TOYS MUSEUM -> /
   * - 🔍 Сканировать экспонат -> /scan
   * - 🗺 Карта залов -> /map
   * - 🗝 Хранитель -> /keeper (только для ID из KEEPER_TELEGRAM_IDS)
   * - 🛍 Закупки -> /admin/wishlist (визуально, только для ID из KEEPER_TELEGRAM_IDS)
   */
  buildMainKeyboard(userId) {
    const base = this.miniAppUrl.replace(/\/$/, '');
    const keeperIds = (process.env.KEEPER_TELEGRAM_IDS || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean);
    const isKeeper = keeperIds.length > 0
      ? Boolean(userId && keeperIds.includes(String(userId)))
      : true;

    // Публичные разделы открываются напрямую в Mini App без зависания на проверке
    const keyboard = [
      [{ text: '🏛 Открыть ART TOYS MUSEUM', web_app: { url: `${base}/` } }],
      [
        { text: '🔍 Сканировать экспонат', web_app: { url: `${base}/scan` } },
        { text: '🗺 Карта залов', web_app: { url: `${base}/map` } }
      ]
    ];

    if (isKeeper) {
      keyboard.push([
        { text: '🗝 Хранитель', web_app: { url: `${base}/keeper?next=${encodeURIComponent('/admin')}` } },
        { text: '🛍 Закупки', web_app: { url: `${base}/keeper?next=${encodeURIComponent('/admin/wishlist')}` } }
      ]);
    }

    return keyboard;
  }

  /**
   * Build welcome message and keyboards for /start
   */
  buildWelcomePayload(chatId, userName = '', userId = null) {
    const greetingName = userName ? `, ${userName}` : '';
    const keeperIds = (process.env.KEEPER_TELEGRAM_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    const isKeeper = Boolean(userId && keeperIds.includes(String(userId)));

    const keeperSection = isKeeper
      ? '\n• 🗝 *Режим хранителя* — служебная консоль и раздел «Закупки»'
      : '';

    const welcomeText = 
`🏛 *Добро пожаловать в ART TOYS MUSEUM${greetingName}!*

Здесь оживает мир авторских дизайнерских арт-игрушек и виниловых скульптур. 

В приложении музея вам доступны:
• 🏛 *Главная витрина* — тематические разделы и экспонаты
• 🔍 *AI-сканер* — мгновенное распознавание игрушки по фото
• 🗺 *Интерактивная карта* — залы, шкафы, полки и витрины${keeperSection}

Нажмите кнопку ниже, чтобы открыть ART TOYS MUSEUM:`;

    const keyboard = this.buildMainKeyboard(userId);

    return {
      chat_id: chatId,
      text: welcomeText,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: keyboard }
    };
  }

  /**
   * Process incoming Telegram update
   */
  async handleUpdate(update) {
    if (!update || typeof update !== 'object') return;

    const message = update.message;
    if (!message || !message.chat) return;

    const chatId = message.chat.id;
    const text = (message.text || '').trim();
    const from = message.from || {};
    const userName = from.first_name || from.username || '';
    const base = this.miniAppUrl.replace(/\/$/, '');
    const keeperIds = (process.env.KEEPER_TELEGRAM_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    const isKeeper = keeperIds.length > 0 ? Boolean(from.id && keeperIds.includes(String(from.id))) : true;

    // Handle /start command
    if (text.startsWith('/start') || text === '/museum' || text === '🏛 Открыть музей') {
      const payload = this.buildWelcomePayload(chatId, userName, from.id);
      await this.callApi('sendMessage', payload);
      return;
    }

    // Handle /help command
    if (text.startsWith('/help')) {
      const helpText = 
`ℹ️ *ART TOYS MUSEUM — Цифровой музей*

Для просмотра коллекции и поиска экспонатов откройте наше веб-приложение по кнопке ниже или воспользуйтесь постоянной кнопкой «🏛 Музей» в меню чата.

Адрес музея: ${this.miniAppUrl}`;

      await this.callApi('sendMessage', {
        chat_id: chatId,
        text: helpText,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: this.buildMainKeyboard(from.id)
        }
      });
      return;
    }

    // Handle /scan command
    if (text.startsWith('/scan')) {
      await this.callApi('sendMessage', {
        chat_id: chatId,
        text: '🔍 *AI-сканер экспонатов музея*\n\nОткройте интерактивный сканер в приложении или отправьте фотографию игрушки прямо сюда в диалог — бот сверит её с коллекцией фонда!',
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔍 Сканировать экспонат', web_app: { url: `${base}/scan` } }]
          ]
        }
      });
      return;
    }

    // Handle /map command
    if (text.startsWith('/map')) {
      await this.callApi('sendMessage', {
        chat_id: chatId,
        text: '🗺 *Интерактивная карта залов музея*\n\nИсследуйте тематические экспозиции, шкафы и полки музея игрушек ART TOYS MUSEUM:',
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🗺 Карта залов', web_app: { url: `${base}/map` } }]
          ]
        }
      });
      return;
    }

    // Handle /keeper or /admin command
    if (text.startsWith('/keeper') || text.startsWith('/admin')) {
      if (isKeeper) {
        await this.callApi('sendMessage', {
          chat_id: chatId,
          text: '🗝 *Панель хранителя фонда*\n\nВам доступен закрытый служебный контур: реестр экспонатов, складской учет упаковки, залы и раздел «Закупки» (Wishlist):',
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🗝 Хранитель', web_app: { url: `${base}/keeper` } },
                { text: '🛍 Закупки', web_app: { url: `${base}/admin/wishlist` } }
              ],
              [
                { text: '🏛 Открыть ART TOYS MUSEUM', web_app: { url: `${base}/` } },
                { text: '🔍 Сканировать экспонат', web_app: { url: `${base}/scan` } }
              ]
            ]
          }
        });
      } else {
        await this.callApi('sendMessage', {
          chat_id: chatId,
          text: 'Доступ к служебному режиму разрешён только зарегистрированным хранителям музея.'
        });
      }
      return;
    }

    // Handle /wishlist command or text 'закупки'
    if (text.startsWith('/wishlist') || text.startsWith('/procurement') || text.toLowerCase() === 'закупки' || text.toLowerCase() === 'закупка' || text.toLowerCase() === '🛍 закупки') {
      if (isKeeper) {
        await this.callApi('sendMessage', {
          chat_id: chatId,
          text: '🛍 *Раздел «Закупки» (Wishlist фонда)*\n\nУчет желаемых коллекционных экспонатов, мониторинг цен, ссылок на лоты и статуса переговоров:',
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🛍 Закупки', web_app: { url: `${base}/admin/wishlist` } },
                { text: '🗝 Хранитель', web_app: { url: `${base}/keeper` } }
              ]
            ]
          }
        });
      } else {
        await this.callApi('sendMessage', {
          chat_id: chatId,
          text: 'Раздел «Закупки» доступен только зарегистрированным хранителям музея.'
        });
      }
      return;
    }

    // Handle photos sent directly to chat (smart toy recognition)
    if (message.photo && Array.isArray(message.photo) && message.photo.length > 0) {
      try {
        await this.callApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
        const photo = message.photo[message.photo.length - 1];
        const fileData = await this.callApi('getFile', { file_id: photo.file_id });

        if (fileData && fileData.file_path) {
          const fileUrl = `${TELEGRAM_API_BASE}/file/bot${this.token}/${fileData.file_path}`;
          const imgResp = await fetch(fileUrl);
          if (imgResp.ok) {
            const buf = Buffer.from(await imgResp.arrayBuffer());
            const tmpPath = path.join(os.tmpdir(), `tg_scan_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
            fs.writeFileSync(tmpPath, buf);

            let sig = null;
            try {
              sig = await computeImageSignature(tmpPath);
            } finally {
              try { fs.unlinkSync(tmpPath); } catch {}
            }

            if (sig) {
              const allToys = store.getAll().map(t => store.formatToy(t));
              let bestMatch = null;
              let bestScore = 0;

              for (const toy of allToys) {
                let sampleSig = null;
                if (toy.image_path) {
                  const fullP = path.join(PHOTOS_DIR, toy.image_path);
                  if (fs.existsSync(fullP)) {
                    sampleSig = await computeImageSignature(fullP);
                  }
                }
                if (!sampleSig && toy.photo_thumb) {
                  sampleSig = await computeImageSignature(toy.photo_thumb);
                }
                if (sampleSig) {
                  const match = compareVisualSignatures(sig, sampleSig);
                  if (match.score > bestScore) {
                    bestScore = match.score;
                    bestMatch = { toy, score: match.score, reasons: match.reasons };
                  }
                }
              }

              if (bestScore >= 50 && bestMatch) {
                const reasonsText = bestMatch.reasons && bestMatch.reasons.length ? `\n_${bestMatch.reasons.join(', ')}_` : '';
                const invLine = isKeeper && bestMatch.toy.inventory_number ? `• *Инв. №*: \`${bestMatch.toy.inventory_number}\`\n` : '';
                const storageLine = isKeeper && (bestMatch.toy.rack || bestMatch.toy.shelf || bestMatch.toy.slot)
                  ? `• *Хранение*: ${bestMatch.toy.hall || 'Зал'} · Стеллаж ${bestMatch.toy.rack || '—'} · Полка ${bestMatch.toy.shelf || '—'}\n`
                  : '';

                const matchText = `🎯 *Экспонат найден в коллекции музея!*\n\n` +
                  `*${bestMatch.toy.name}*\n` +
                  `• *Бренд*: ${bestMatch.toy.brand || '—'}\n` +
                  `• *Серия*: ${bestMatch.toy.series || '—'}\n` +
                  invLine +
                  `• *Локация*: ${bestMatch.toy.hall || 'Основная экспозиция'}\n` +
                  storageLine +
                  `• *Сходство*: ${bestScore}%${reasonsText}\n\n` +
                  `Нажмите кнопку ниже, чтобы открыть карточку экспоната:`;

                const buttons = [
                  [{ text: '📖 Открыть паспорт экспоната', web_app: { url: `${base}/toy/${bestMatch.toy.id}` } }]
                ];
                if (isKeeper) {
                  buttons.push([
                    { text: '🗝 Хранитель', web_app: { url: `${base}/keeper?next=${encodeURIComponent('/admin')}` } },
                    { text: '🛍 Закупки', web_app: { url: `${base}/keeper?next=${encodeURIComponent('/admin/wishlist')}` } }
                  ]);
                }

                await this.callApi('sendMessage', {
                  chat_id: chatId,
                  text: matchText,
                  parse_mode: 'Markdown',
                  reply_markup: { inline_keyboard: buttons }
                });
                return;
              } else {
                const notFoundText = `🔍 *Экспонат не найден в фонде музея*\n\n` +
                  `Максимальное сходство с экспонатами коллекции составило ${bestScore}% (порог распознавания 50%).\n` +
                  `Возможно, эта арт-игрушка ещё не поступила в фонд музея.`;

                const buttons = [
                  [{ text: '🏛 Открыть ART TOYS MUSEUM', web_app: { url: `${base}/` } }],
                  [{ text: '🔍 Сканировать экспонат', web_app: { url: `${base}/scan` } }]
                ];
                if (isKeeper) {
                  buttons.push([
                    { text: '🛍 Закупки (Wishlist)', web_app: { url: `${base}/admin/wishlist` } },
                    { text: '🗝 Хранитель', web_app: { url: `${base}/keeper` } }
                  ]);
                }

                await this.callApi('sendMessage', {
                  chat_id: chatId,
                  text: notFoundText,
                  parse_mode: 'Markdown',
                  reply_markup: { inline_keyboard: buttons }
                });
                return;
              }
            }
          }
        }
      } catch (photoErr) {
        console.warn('[Telegram Bot] Error processing photo update:', photoErr.message);
      }
    }

    // Default polite response with Mini App launch buttons
    await this.callApi('sendMessage', {
      chat_id: chatId,
      text: 'Нажмите кнопку ниже, чтобы открыть ART TOYS MUSEUM или перейти в нужный раздел:',
      reply_markup: {
        inline_keyboard: this.buildMainKeyboard(from.id)
      }
    });
  }

  /**
   * Start long-polling mode (used ONLY when explicitly chosen instead of webhook)
   */
  async startPolling() {
    if (this.isPolling) return;
    if (!this.isConfigured()) {
      console.warn('[Telegram Bot] Cannot start polling: TELEGRAM_BOT_TOKEN not provided.');
      return;
    }

    // Ensure webhook is removed first to avoid 409 Conflict
    await this.deleteWebhook();

    // Configure Menu Button and Bot Commands in polling mode
    try {
      await this.callApi('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: '🏛 Музей',
          web_app: { url: this.miniAppUrl }
        }
      });
      await this.callApi('setMyCommands', {
        commands: [
          { command: 'start', description: 'Запустить гид и открыть меню' },
          { command: 'museum', description: 'Главная витрина ART TOYS MUSEUM' },
          { command: 'scan', description: 'Сканировать экспонат' },
          { command: 'map', description: 'Карта залов музея' },
          { command: 'keeper', description: 'Режим хранителя' },
          { command: 'wishlist', description: 'Закупки фонда (для хранителя)' },
          { command: 'help', description: 'Информация о музее' }
        ]
      });
    } catch (cmdErr) {
      console.warn('[Telegram Bot] Note setting commands/menu:', cmdErr.message);
    }

    this.isPolling = true;
    this.pollingAbortController = new AbortController();
    let offset = 0;

    console.log('[Telegram Bot] Started Long-Polling loop');

    const poll = async () => {
      while (this.isPolling) {
        try {
          const response = await fetch(`${TELEGRAM_API_BASE}/bot${this.token}/getUpdates`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              offset,
              timeout: 25,
              allowed_updates: ['message', 'callback_query']
            }),
            signal: this.pollingAbortController.signal
          });

          if (!response.ok) {
            await new Promise(r => setTimeout(r, 4000));
            continue;
          }

          const data = await response.json();
          if (data.ok && Array.isArray(data.result)) {
            for (const update of data.result) {
              offset = update.update_id + 1;
              try {
                await this.handleUpdate(update);
              } catch (updateErr) {
                console.error('[Telegram Bot] Error processing update:', updateErr.message);
              }
            }
          }
        } catch (err) {
          if (err.name === 'AbortError') break;
          console.warn('[Telegram Bot] Polling request warning:', err.message);
          await new Promise(r => setTimeout(r, 4000));
        }
      }
    };

    poll().catch(err => {
      console.error('[Telegram Bot] Polling fatal error:', err);
    });
  }

  /**
   * Stop long-polling
   */
  stopPolling() {
    if (!this.isPolling) return;
    this.isPolling = false;
    if (this.pollingAbortController) {
      this.pollingAbortController.abort();
      this.pollingAbortController = null;
    }
    console.log('[Telegram Bot] Stopped Long-Polling');
  }

  reloadConfig() {
    this.token = process.env.TELEGRAM_BOT_TOKEN || this.token || '';
    this.miniAppUrl = resolveMiniAppUrl(process.env.TELEGRAM_MINI_APP_URL || this.miniAppUrl);
    this.webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET || this.webhookSecret || '';
    this.mode = resolveBotMode(process.env.TELEGRAM_BOT_MODE || this.mode);
  }

  /**
   * Attach endpoints and initialize bot lifecycle in Express app
   */
  attachToExpress(app) {
    this.reloadConfig();
    const isWebhookMode = this.mode !== 'polling';

    // Status / Health check endpoint for bot diagnostics (safe, hides secret token)
    app.get('/api/telegram/status', async (req, res) => {
      this.reloadConfig();
      const configured = this.isConfigured();
      let tgBotInfo = null;
      let tgWebhookInfo = null;

      if (configured) {
        tgBotInfo = await this.getMe();
        if (isWebhookMode) {
          tgWebhookInfo = await this.getWebhookInfo();
        }
      }

      res.json({
        ok: true,
        configured,
        mode: this.mode,
        isPolling: this.isPolling,
        miniAppUrl: this.miniAppUrl,
        hasWebhookSecret: Boolean(this.webhookSecret),
        bot: tgBotInfo ? {
          id: tgBotInfo.id,
          username: tgBotInfo.username,
          first_name: tgBotInfo.first_name,
          can_join_groups: tgBotInfo.can_join_groups
        } : null,
        webhook: tgWebhookInfo
      });
    });

    // Webhook receiver endpoint
    app.post('/api/telegram/webhook', async (req, res) => {
      // 1. Check if token is configured
      if (!this.isConfigured()) {
        return res.status(503).json({ ok: false, error: 'Telegram bot token is not configured on server' });
      }

      // 2. Secret token check for security (if configured)
      if (this.webhookSecret) {
        const receivedSecret = req.headers['x-telegram-bot-api-secret-token'];
        if (receivedSecret !== this.webhookSecret) {
          console.warn('[Telegram Bot] Unauthorized webhook call: secret mismatch');
          return res.status(403).json({ ok: false, error: 'Forbidden' });
        }
      }

      // 3. Immediately send 200 OK to Telegram to confirm receipt
      res.status(200).json({ ok: true });

      // 4. Process update asynchronously
      try {
        await this.handleUpdate(req.body);
      } catch (err) {
        console.error('[Telegram Bot] Error processing webhook update:', err.message);
      }
    });

    // Manual or programmatic webhook setup endpoint
    app.post('/api/telegram/setup-webhook', async (req, res) => {
      if (!req.session?.admin && req.headers['x-admin-key'] !== process.env.ADMIN_PASSWORD) {
        return res.status(401).json({ ok: false, error: 'Admin authentication required' });
      }

      if (!this.isConfigured()) {
        return res.status(400).json({
          ok: false,
          error: 'TELEGRAM_BOT_TOKEN is not set in environment variables'
        });
      }

      const defaultWebhookUrl = `${this.miniAppUrl.replace(/\/$/, '')}/api/telegram/webhook`;
      const webhookUrl = req.body?.url || defaultWebhookUrl;

      try {
        const result = await this.setWebhook(webhookUrl);
        const webhookInfo = await this.getWebhookInfo();
        res.json({
          ok: true,
          message: 'Webhook configured successfully',
          registeredUrl: webhookUrl,
          telegramResult: result,
          webhookInfo
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: err.message
        });
      }
    });

    // Startup lifecycle
    if (this.isConfigured()) {
      console.log(`🤖 Telegram Bot module loaded in [${this.mode.toUpperCase()}] mode.`);
      if (this.mode === 'polling') {
        this.startPolling();
      } else {
        // Webhook mode: register webhook with the public HTTPS URL if not yet set
        const defaultWebhookUrl = `${this.miniAppUrl.replace(/\/$/, '')}/api/telegram/webhook`;
        this.getWebhookInfo().then(info => {
          if (!info || info.url !== defaultWebhookUrl) {
            console.log(`[Telegram Bot] Syncing webhook to: ${defaultWebhookUrl}`);
            this.setWebhook(defaultWebhookUrl).catch(err => {
              console.warn('[Telegram Bot] Webhook auto-registration note:', err.message);
            });
          } else {
            console.log(`[Telegram Bot] Webhook is already verified and pointing to: ${info.url}`);
          }
        }).catch(err => {
          console.warn('[Telegram Bot] Could not verify initial webhook status:', err.message);
        });
      }
    } else {
      console.log('🤖 Telegram Bot module initialized (inactive until TELEGRAM_BOT_TOKEN is configured in environment variables).');
    }
  }
}

export const telegramBot = new TelegramBotService();
