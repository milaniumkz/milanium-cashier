import { registerWhatsAppCampaigns } from './whatsapp-campaigns.js';
import { groupCategories, registerWhatsAppGroupImport } from './whatsapp-group-import.js';
import { createWhatsAppChannel } from './whatsapp-channel.js';
import { z } from 'zod';
import { AppError } from './db.js';
import { hash, seal, unseal } from './crypto.js';

const root = '/account/whatsapp-workspace';
const chatId = z.string().regex(/^\d[\d-]{8,30}@(g\.us|s\.whatsapp\.net|c\.us|lid)$/);
const groupId = chatId.refine(id => id.endsWith('@g.us'));
const page = z.object({ offset: z.coerce.number().int().min(0).max(100000).default(0) });
const labels = z.object({ city: z.string().trim().max(80), topic: z.string().trim().max(80) });
const message = z.object({
  text: z.string().trim().max(4000),
  image: z.string().max(4200000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional()
}).strict().refine(value => value.text || value.image);
const scope = id => 'whatsapp-workspace:' + id;

async function provider(token, path, { method = 'GET', body, accept = 'application/json' } = {}) {
  let response;
  try {
    response = await fetch('https://gate.whapi.cloud' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, Accept: accept, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new AppError('WHATSAPP_UNAVAILABLE', 'Связь с Whapi.Cloud прервалась. Перед повтором проверьте результат в WhatsApp.', 503);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    const message = {
      401: 'Whapi.Cloud не принял токен или аккаунт ещё не привязан.',
      403: 'Whapi.Cloud отклонил действие. Проверьте подключение и права.',
      404: 'Чат или приглашение недоступны.',
      409: 'Действие недоступно в текущем состоянии подключения.',
      429: 'Whapi.Cloud ограничил частоту запросов. Повторите позже.'
    }[status] || 'Whapi.Cloud отклонил запрос. Проверьте результат перед повтором.';
    throw new AppError('WHATSAPP_PROVIDER_ERROR', message, status === 429 ? 429 : 502);
  }
  if (accept === 'image/png') {
    if (!response.headers.get('content-type')?.startsWith('image/png')) {
      await response.body?.cancel();
      throw new AppError('WHATSAPP_QR_UNAVAILABLE', 'QR недоступен. Проверьте состояние канала Whapi.Cloud.', 502);
    }
    return Buffer.from(await response.arrayBuffer());
  }
  if (response.status === 204) return {};
  try { return await response.json(); }
  catch { throw new AppError('WHATSAPP_INVALID_RESPONSE', 'Whapi.Cloud вернул неожиданный ответ. Проверьте результат перед повтором.', 502); }
}

export function registerWhatsAppWorkspace(app, { store, config, member, background }) {
  const db = store.db;
  const channel = createWhatsAppChannel({ store, config });
  const direct = id => channel.status(id).state === 'connected';
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_workspaces (
      merchant_id TEXT PRIMARY KEY REFERENCES merchants(id), secret TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whatsapp_group_labels (
      merchant_id TEXT NOT NULL REFERENCES merchants(id), channel TEXT NOT NULL,
      chat_id TEXT NOT NULL, city TEXT NOT NULL, topic TEXT NOT NULL,
      PRIMARY KEY (merchant_id, channel, chat_id)
    );
  `);
  const owner = async (req, reply) => {
    await member(req);
    if (!req.member.is_owner) throw new AppError('PERMISSION_DENIED', 'Доступ только владельцу компании.', 403);
    reply.header('Cache-Control', 'no-store');
  };
  const saved = merchant => db.prepare('SELECT secret FROM whatsapp_workspaces WHERE merchant_id=?').get(merchant);
  const legacyToken = id => {
    if (channel.status(id).state !== 'disconnected') {
      throw new AppError('WHATSAPP_NOT_CONNECTED', 'Возобновите подключение WhatsApp по QR.', 409);
    }
    const connection = saved(id);
    if (!connection) throw new AppError('WHATSAPP_NOT_CONFIGURED', 'Сохраните токен канала Whapi.Cloud.', 409);
    return unseal(connection.secret, config.key, scope(id));
  };
  const tokenFor = req => legacyToken(req.company.id);
  const withChannel = async operation => {
    try { return await operation(); }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('WHATSAPP_OPERATION_UNCONFIRMED', 'WhatsApp не подтвердил действие. Проверьте результат перед повтором.', 502);
    }
  };
  const action = { preHandler: owner };
  const rate = { preHandler: owner, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  async function sendLegacy(token, to, { text, image }) {
    const body = image ? { to, media: image, caption: text } : { to, body: text };
    const result = await provider(token, '/messages/' + (image ? 'image' : 'text'), { method: 'POST', body });
    if (result.sent === false) throw new AppError('WHATSAPP_SEND_FAILED', 'Whapi.Cloud не подтвердил отправку.', 502);
  }

  function campaignConnection(id, { resume = false } = {}) {
    const state = channel.status(id).state;
    if (state === 'connected') return {
      key: channel.identity(id),
      groups: () => withChannel(() => channel.groups(id)),
      send: (to, { text, image }) => channel.send(id, to, text, image)
    };
    if (state === 'offline' && resume) {
      try { channel.start(id); } catch { /* Wait for a connection slot. */ }
    }
    if (state !== 'disconnected' || !saved(id)) return null;
    const token = legacyToken(id);
    return {
      key: hash(token),
      async groups() {
        const groups = [];
        for (let offset = 0; offset < 5000; offset += 100) {
          const result = await provider(token, '/groups?count=100&offset=' + offset);
          const batch = result.groups || [];
          groups.push(...batch.map(group => ({ id: group.id, name: group.name || group.subject })));
          if (batch.length < 100) break;
        }
        return groups;
      },
      send: (to, content) => sendLegacy(token, to, content)
    };
  }

  const closeImport = registerWhatsAppGroupImport(app, { root, store, channel, action, background });
  const closeCampaigns = registerWhatsAppCampaigns(app, { root, store, action, connection: campaignConnection, background, message, groupId });
  app.addHook('onClose', async () => {
    await Promise.all([closeImport(), closeCampaigns()]);
    channel.close();
  });

  app.get(root, action, async req => {
    const id = req.company.id;
    const state = channel.status(id).state;
    return { configured: direct(id) || (state === 'disconnected' && Boolean(saved(id))), legacy: Boolean(saved(id)), direct: direct(id) };
  });
  app.get(root + '/channel', action, async req => channel.status(req.company.id));
  app.post(root + '/channel', rate, async req => {
    channel.start(req.company.id);
    return channel.status(req.company.id);
  });
  app.get(root + '/channel/qr', rate, async (req, reply) => reply.type('image/png').send(await channel.qr(req.company.id)));
  app.put(root, action, async req => {
    const { token } = z.object({ token: z.string().trim().min(16).max(1024).regex(/^[A-Za-z0-9_.~+\/=-]+$/) }).strict().parse(req.body);
    await provider(token, '/health?wakeup=false');
    const id = req.company.id;
    db.prepare('INSERT INTO whatsapp_workspaces VALUES (?,?) ON CONFLICT (merchant_id) DO UPDATE SET secret=excluded.secret')
      .run(id, seal(token, config.key, scope(id)));
    return { configured: true };
  });
  app.delete(root, action, async req => {
    db.prepare('DELETE FROM whatsapp_workspaces WHERE merchant_id=?').run(req.company.id);
    return { configured: false };
  });
  app.get(root + '/qr', rate, async (req, reply) => {
    const data = await provider(tokenFor(req), '/users/login/image?wakeup=true&size=280', { accept: 'image/png' });
    return reply.type('image/png').send(data);
  });
  app.get(root + '/chats', action, async req => {
    const { offset } = page.parse(req.query);
    const id = req.company.id;
    const data = direct(id) ? { chats: channel.chats(id).slice(offset, offset + 100) } :
      await provider(tokenFor(req), '/chats?count=100&offset=' + offset);
    return { chats: (data.chats || []).filter(chat => chatId.safeParse(chat.id).success).map(chat => ({
      id: chat.id, name: chat.name || chat.id, archived: Boolean(chat.archive ?? chat.archived)
    })), next: (data.chats || []).length === 100 ? offset + 100 : null };
  });
  app.get(root + '/groups', action, async req => {
    const { offset } = page.parse(req.query);
    const id = req.company.id;
    const connected = direct(id);
    const token = connected ? null : tokenFor(req);
    const all = connected && req.query.all === '1';
    const data = connected ? { groups: (await withChannel(() => channel.groups(id))).slice(offset, all ? undefined : offset + 100) } :
      await provider(token, '/groups?count=100&offset=' + offset);
    const tags = db.prepare('SELECT chat_id,city,topic FROM whatsapp_group_labels WHERE merchant_id=? AND channel=?').all(id, connected ? channel.identity(id) : hash(token));
    const byId = new Map(tags.map(tag => [tag.chat_id, tag]));
    return { groups: (data.groups || []).filter(group => groupId.safeParse(group.id).success).map(group => {
      const name = group.name || group.subject || group.id;
      const categories = byId.get(group.id) || groupCategories(name);
      return { id: group.id, name, city: categories.city, topic: categories.topic };
    }), next: !all && (data.groups || []).length === 100 ? offset + 100 : null };
  });
  app.put(root + '/groups/:id/labels', action, async req => {
    const id = groupId.parse(req.params.id);
    const channelKey = direct(req.company.id) ? channel.identity(req.company.id) : hash(tokenFor(req));
    const { city, topic } = labels.parse(req.body);
    db.prepare(`INSERT INTO whatsapp_group_labels VALUES (?,?,?,?,?)
      ON CONFLICT (merchant_id,channel,chat_id) DO UPDATE SET city=excluded.city,topic=excluded.topic`)
      .run(req.company.id, channelKey, id, city, topic);
    return { ok: true };
  });
  app.post(root + '/join', rate, async req => {
    const { link } = z.object({ link: z.string().trim().regex(/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{14,22}(?:\?[^\s]*)?$/) }).strict().parse(req.body);
    const id = req.company.id;
    const connected = direct(id);
    const token = connected ? null : tokenFor(req);
    const invite_code = new URL(link).pathname.slice(1);
    const directResult = connected ? await channel.join(id, invite_code) : null;
    if (directResult && directResult.state !== 'joined') return directResult;
    const result = connected ? { group_id: directResult.id } :
      await provider(token, '/groups', { method: 'PUT', body: { invite_code } });
    const group = groupId.safeParse(result.id ?? result.group_id ?? result.group?.id);
    if (!group.success) return { state: 'unconfirmed' };
    try {
      if (connected) await channel.archive(id, group.data, true);
      else await provider(token, '/chats/' + encodeURIComponent(group.data), { method: 'POST', body: { archive: true } });
      return { state: 'archived', id: group.data };
    } catch {
      return { state: 'archive_unconfirmed', id: group.data };
    }
  });
  app.get(root + '/chats/:id/messages', action, async req => {
    const id = chatId.parse(req.params.id);
    const { offset } = page.parse(req.query);
    if (direct(req.company.id)) {
      const messages = channel.messages(req.company.id, id).slice(offset, offset + 50);
      return { messages, next: messages.length === 50 ? offset + 50 : null };
    }
    const data = await provider(tokenFor(req), '/messages/list/' + encodeURIComponent(id) + '?count=50&offset=' + offset);
    const messages = data.messages || [];
    return { messages: messages.map(item => ({
      id: item.id, from_me: item.from_me, sender: item.from_name || item.from || '', timestamp: item.timestamp,
      text: item.text?.body || item.image?.caption || '', type: item.type
    })), next: messages.length === 50 ? offset + 50 : null };
  });
  app.post(root + '/chats/:id/archive', rate, async req => {
    const id = chatId.parse(req.params.id);
    const body = z.object({ archive: z.boolean() }).strict().parse(req.body);
    if (direct(req.company.id)) await withChannel(() => channel.archive(req.company.id, id, body.archive));
    else await provider(tokenFor(req), '/chats/' + encodeURIComponent(id), { method: 'POST', body });
    return { ok: true };
  });
  app.post(root + '/chats/:id/send', { ...rate, bodyLimit: 4400000 }, async req => {
    const to = chatId.parse(req.params.id);
    const { text, image } = message.parse(req.body);
    if (direct(req.company.id)) {
      await withChannel(() => channel.send(req.company.id, to, text, image));
      return { accepted: true };
    }
    await sendLegacy(tokenFor(req), to, { text, image });
    return { accepted: true };
  });
}
