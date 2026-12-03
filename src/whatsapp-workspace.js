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

export function registerWhatsAppWorkspace(app, { store, config, member }) {
  const db = store.db;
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
  const tokenFor = req => {
    const id = req.company.id;
    const connection = saved(id);
    if (!connection) throw new AppError('WHATSAPP_NOT_CONFIGURED', 'Сохраните токен канала Whapi.Cloud.', 409);
    return unseal(connection.secret, config.key, scope(id));
  };
  const action = { preHandler: owner };
  const rate = { preHandler: owner, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get(root, action, async req => ({ configured: Boolean(saved(req.company.id)) }));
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
    const data = await provider(tokenFor(req), '/chats?count=100&offset=' + offset);
    return { chats: (data.chats || []).filter(chat => chatId.safeParse(chat.id).success).map(chat => ({
      id: chat.id, name: chat.name || chat.id, archived: Boolean(chat.archive ?? chat.archived)
    })), next: (data.chats || []).length === 100 ? offset + 100 : null };
  });
  app.get(root + '/groups', action, async req => {
    const { offset } = page.parse(req.query);
    const token = tokenFor(req);
    const data = await provider(token, '/groups?count=100&offset=' + offset);
    const tags = db.prepare('SELECT chat_id,city,topic FROM whatsapp_group_labels WHERE merchant_id=? AND channel=?').all(req.company.id, hash(token));
    const byId = new Map(tags.map(tag => [tag.chat_id, tag]));
    return { groups: (data.groups || []).filter(group => groupId.safeParse(group.id).success).map(group => ({
      id: group.id, name: group.name || group.subject || group.id, city: byId.get(group.id)?.city || '', topic: byId.get(group.id)?.topic || ''
    })), next: (data.groups || []).length === 100 ? offset + 100 : null };
  });
  app.put(root + '/groups/:id/labels', action, async req => {
    const id = groupId.parse(req.params.id);
    const token = tokenFor(req);
    const { city, topic } = labels.parse(req.body);
    db.prepare(`INSERT INTO whatsapp_group_labels VALUES (?,?,?,?,?)
      ON CONFLICT (merchant_id,channel,chat_id) DO UPDATE SET city=excluded.city,topic=excluded.topic`)
      .run(req.company.id, hash(token), id, city, topic);
    return { ok: true };
  });
  app.post(root + '/join', rate, async req => {
    const { link } = z.object({ link: z.string().trim().regex(/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{14,22}(?:\?[^\s]*)?$/) }).strict().parse(req.body);
    const token = tokenFor(req);
    const invite_code = new URL(link).pathname.slice(1);
    const result = await provider(token, '/groups', { method: 'PUT', body: { invite_code } });
    const group = groupId.safeParse(result.id ?? result.group_id ?? result.group?.id);
    if (!group.success) return { state: 'unconfirmed' };
    try {
      await provider(token, '/chats/' + encodeURIComponent(group.data), { method: 'POST', body: { archive: true } });
      return { state: 'archived', id: group.data };
    } catch {
      return { state: 'archive_unconfirmed', id: group.data };
    }
  });
  app.get(root + '/chats/:id/messages', action, async req => {
    const id = chatId.parse(req.params.id);
    const { offset } = page.parse(req.query);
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
    await provider(tokenFor(req), '/chats/' + encodeURIComponent(id), { method: 'POST', body });
    return { ok: true };
  });
  app.post(root + '/chats/:id/send', { ...rate, bodyLimit: 4400000 }, async req => {
    const to = chatId.parse(req.params.id);
    const { text, image } = message.parse(req.body);
    const body = image ? { to, media: image, caption: text } : { to, body: text };
    const result = await provider(tokenFor(req), '/messages/' + (image ? 'image' : 'text'), { method: 'POST', body });
    if (result.sent === false) throw new AppError('WHATSAPP_SEND_FAILED', 'Whapi.Cloud не подтвердил отправку.', 502);
    return { accepted: true };
  });
}
