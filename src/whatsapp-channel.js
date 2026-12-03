import { joinError, joinReply } from './whatsapp-join-result.js';
import makeSocket, { Browsers, BufferJSON, DisconnectReason, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import QRCode from 'qrcode';
import { AppError } from './db.js';
import { hash, seal, unseal } from './crypto.js';

const logger = { level: 'silent', child() { return this; }, fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} };
const pairingTimeout = 180000;
const disconnected = () => new AppError('WHATSAPP_NOT_CONNECTED', 'Подключите WhatsApp по QR и дождитесь подтверждения.', 409);
const byDate = (a, b) => Number(b.messageTimestamp || 0) - Number(a.messageTimestamp || 0);

export function createWhatsAppChannel({ store, config, socketFactory = makeSocket }) {
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_channel_auth (
      merchant_id TEXT NOT NULL REFERENCES merchants(id), name TEXT NOT NULL, secret TEXT NOT NULL,
      PRIMARY KEY (merchant_id, name)
    );
  `);
  const entries = new Map();
  const proxy = getProxyForUrl('https://web.whatsapp.com/ws/chat');
  const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
  const lookup = db.prepare('SELECT secret FROM whatsapp_channel_auth WHERE merchant_id=? AND name=?');
  const write = db.prepare('INSERT INTO whatsapp_channel_auth VALUES (?,?,?) ON CONFLICT (merchant_id,name) DO UPDATE SET secret=excluded.secret');
  const erase = db.prepare('DELETE FROM whatsapp_channel_auth WHERE merchant_id=? AND name=?');
  const eraseAll = db.prepare('DELETE FROM whatsapp_channel_auth WHERE merchant_id=?');
  const scope = (id, name) => JSON.stringify(['whatsapp-channel', id, name]);
  const read = (id, name) => {
    const row = lookup.get(id, name);
    return row && JSON.parse(unseal(row.secret, config.key, scope(id, name)), BufferJSON.reviver);
  };
  const save = (id, name, value) => write.run(id, name, seal(JSON.stringify(value, BufferJSON.replacer), config.key, scope(id, name)));

  function stop(entry) {
    clearTimeout(entry.timeout);
    const socket = entry.socket;
    entry.socket = null;
    entry.qr = null;
    socket?.end(undefined);
  }

  function remember(entry, item) {
    const { remoteJid, id } = item.key || {};
    if (!remoteJid || !id) return;
    let thread = entry.messages.get(remoteJid);
    if (!thread) {
      if (entry.messages.size >= 250) entry.messages.delete(entry.messages.keys().next().value);
      thread = new Map();
      entry.messages.set(remoteJid, thread);
    }
    thread.set(id, item);
    if (thread.size > 60) {
      const latest = [...thread.values()].sort(byDate).slice(0, 60);
      entry.messages.set(remoteJid, new Map(latest.map(message => [message.key.id, message])));
    }
    if (!entry.chats.has(remoteJid) && entry.chats.size < 1500) entry.chats.set(remoteJid, { id: remoteJid });
  }

  function updateChats(entry, chats) {
    for (const item of chats) {
      if (!entry.chats.has(item.id) && entry.chats.size >= 1500) continue;
      entry.chats.set(item.id, { ...entry.chats.get(item.id), ...item });
    }
  }

  function connect(id, entry, creds, restarted = false) {
    const keys = {
      get: async (type, ids) => Object.fromEntries(ids.flatMap(key => {
        let value = read(id, type + ':' + key);
        if (value && type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value);
        return value ? [[key, value]] : [];
      })),
      set: async values => {
        if (entries.get(id) !== entry || entry.socket !== socket) return;
        store.transaction(() => {
          for (const [type, records] of Object.entries(values)) {
            for (const [key, value] of Object.entries(records)) {
              const name = type + ':' + key;
              if (value == null) erase.run(id, name);
              else save(id, name, value);
            }
          }
        });
      }
    };
    const socket = socketFactory({
      auth: { creds, keys }, logger, agent, browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false, syncFullHistory: false, connectTimeoutMs: 25000,
      defaultQueryTimeoutMs: 20000,
      getMessage: async key => entry.messages.get(key.remoteJid)?.get(key.id)?.message
    });
    entry.socket = socket;
    const current = () => entries.get(id) === entry && entry.socket === socket;
    socket.ev.on('creds.update', update => {
      if (!current()) return;
      Object.assign(creds, update);
      save(id, 'creds', creds);
    });
    socket.ev.on('messaging-history.set', history => {
      if (!current()) return;
      updateChats(entry, history.chats || []);
      for (const item of history.messages || []) remember(entry, item);
    });
    socket.ev.on('chats.upsert', chats => { if (current()) updateChats(entry, chats); });
    socket.ev.on('chats.update', chats => { if (current()) updateChats(entry, chats); });
    socket.ev.on('chats.delete', ids => {
      if (current()) for (const key of ids) { entry.chats.delete(key); entry.messages.delete(key); }
    });
    socket.ev.on('messages.upsert', ({ messages }) => {
      if (current()) for (const item of messages) remember(entry, item);
    });
    socket.ev.on('connection.update', update => {
      if (!current()) return;
      if (update.qr) { entry.qr = update.qr; entry.state = 'qr'; }
      if (update.connection === 'open') {
        entry.qr = null;
        entry.state = 'connected';
        clearTimeout(entry.timeout);
        save(id, 'creds', creds);
      }
      if (update.connection !== 'close') return;
      clearTimeout(entry.timeout);
      entry.qr = null;
      entry.socket = null;
      const code = update.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        eraseAll.run(id);
        entries.delete(id);
      } else if (code === DisconnectReason.restartRequired && !restarted) {
        entry.state = 'connecting';
        try { connect(id, entry, read(id, 'creds') || creds, true); }
        catch { entry.state = 'error'; }
      } else {
        entry.state = 'error';
      }
    });
    entry.timeout = setTimeout(() => {
      if (!current() || entry.state === 'connected') return;
      stop(entry);
      entry.state = 'expired';
    }, pairingTimeout);
    entry.timeout.unref();
  }

  function start(id) {
    const old = entries.get(id);
    if (old?.socket) return;
    if ([...entries.values()].filter(entry => entry.socket).length >= 8) {
      throw new AppError('WHATSAPP_CAPACITY', 'Все подключения WhatsApp заняты. Попробуйте позже.', 503);
    }
    // A failed pairing can leave temporary Signal keys. Start the next pairing with fresh keys.
    const stored = read(id, 'creds');
    if (!stored?.me?.id) eraseAll.run(id);
    for (const [key, entry] of entries) if (!entry.socket && key !== id) entries.delete(key);
    const entry = old || { chats: new Map(), messages: new Map() };
    entry.state = 'connecting';
    entries.set(id, entry);
    try { connect(id, entry, stored?.me?.id ? stored : initAuthCreds()); }
    catch { entry.state = 'error'; throw new AppError('WHATSAPP_START_FAILED', 'Не удалось запустить подключение WhatsApp.', 502); }
  }

  function ready(id) {
    const entry = entries.get(id);
    if (entry?.state !== 'connected' || !entry.socket) throw disconnected();
    return entry;
  }

  async function archive(id, jid, archived) {
    const entry = ready(id);
    const lastMessages = [...(entry.messages.get(jid)?.values() || [])].sort(byDate).slice(0, 1);
    await entry.socket.chatModify({ archive: archived, lastMessages }, jid);
    updateChats(entry, [{ id: jid, archived }]);
  }

  return {
    start,
    status: id => {
      const entry = entries.get(id);
      return { state: entry?.state || (lookup.get(id, 'creds') ? 'offline' : 'disconnected') };
    },
    qr: async id => {
      const value = entries.get(id)?.qr;
      if (!value) throw new AppError('WHATSAPP_QR_NOT_READY', 'QR ещё не готов или уже использован.', 409);
      return QRCode.toBuffer(value, { width: 360, margin: 4 });
    },
    identity: id => hash(String(ready(id).socket.user.id).replace(/:\d+@/, '@')),
    chats: id => [...ready(id).chats.values()].map(chat => ({
      id: chat.id, name: chat.name || chat.displayName || chat.id, archived: Boolean(chat.archived)
    })),
    groups: async id => Object.values(await ready(id).socket.groupFetchAllParticipating()).map(group => ({
      id: group.id, name: group.subject
    })),
    messages: (id, jid) => [...(ready(id).messages.get(jid)?.values() || [])].sort(byDate).map(item => ({
      id: item.key.id, from_me: Boolean(item.key.fromMe), sender: item.pushName || item.key.participant || '',
      timestamp: Number(item.messageTimestamp), text: item.message?.conversation || item.message?.extendedTextMessage?.text ||
        item.message?.imageMessage?.caption || '', type: Object.keys(item.message || {})[0] || ''
    })),
    join: async (id, code) => {
      let socket;
      try {
        socket = ready(id).socket;
        if (!socket.ws.isOpen) return joinError({ message: 'Connection Closed' });
        const reply = await socket.query({
          tag: 'iq', attrs: { type: 'set', xmlns: 'w:g2', to: '@g.us' },
          content: [{ tag: 'invite', attrs: { code } }]
        }, 20000);
        if (!reply) return joinError({ output: { statusCode: 408 } });
        const result = joinReply(reply);
        if (result.state !== 'joined' || result.name) return result;
        try { result.name = (await socket.groupMetadata(result.id)).subject; }
        catch { /* A failed lookup must not overwrite the successful join response. */ }
        return result;
      } catch (error) {
        return joinError(error);
      }
    },
    archive,
    send: async (id, jid, text, image) => {
      const entry = ready(id);
      const result = await entry.socket.sendMessage(jid, image ? {
        image: Buffer.from(image.split(',', 2)[1], 'base64'), caption: text
      } : { text });
      if (!result?.key?.id) throw new AppError('WHATSAPP_SEND_UNKNOWN', 'Результат отправки неизвестен. Проверьте чат перед повтором.', 502);
      remember(entry, result);
    },
    close: () => { for (const entry of entries.values()) stop(entry); entries.clear(); agent?.destroy(); }
  };
}
