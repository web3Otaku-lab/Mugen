// ============================================================
//  telegram.js — minimal Telegram Bot API client (zero deps).
//  Long-polling via getUpdates; supports messages, inline
//  keyboards (buttons) and callback queries.
// ============================================================
'use strict';

class Telegram {
  constructor(token) {
    this.token = token;
    this.base = `https://api.telegram.org/bot${token}`;
    this.offset = 0;
  }

  async call(method, params = {}) {
    const res = await fetch(`${this.base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(40000), // must exceed long-poll timeout
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (!data || data.ok === false) {
      const err = new Error(data && data.description ? data.description : `Telegram HTTP ${res.status}`);
      err.code = data && data.error_code;
      throw err;
    }
    return data.result;
  }

  // Long poll: blocks up to `timeout` seconds if nothing happens
  getUpdates(timeout = 25) {
    return this.call('getUpdates', {
      offset: this.offset,
      timeout,
      allowed_updates: ['message', 'callback_query'],
    });
  }

  sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  }

  typing(chatId) {
    return this.call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  }

  answer(callbackQueryId, text) {
    return this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, text }).catch(() => {});
  }
}

module.exports = { Telegram };
