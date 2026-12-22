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

  // M4 — photo download for the vision layer
  getFile(fileId) {
    return this.call('getFile', { file_id: fileId });
  }

  async downloadPhoto(fileId) {
    const info = await this.getFile(fileId);
    if (!info || !info.file_path) throw new Error('Telegram file path unavailable');
    // NOTE: Telegram's download URL is /file/bot<token>/<path> — NOT /bot<token>/file/<path>
    const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${info.file_path}`, {
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`photo download failed (HTTP ${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.toString('base64');
  }
}

module.exports = { Telegram };
