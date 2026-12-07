import { z } from 'zod';
import { AppError } from './db.js';
import { hash } from './crypto.js';

export function registerWhatsAppCampaigns(app, { root, store, action, connection, background, message, groupId }) {
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_campaigns (
      id TEXT NOT NULL, merchant_id TEXT NOT NULL REFERENCES merchants(id), channel TEXT NOT NULL,
      body TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      created_at INTEGER NOT NULL, PRIMARY KEY (merchant_id,id)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_campaign_destinations (
      merchant_id TEXT NOT NULL, campaign_id TEXT NOT NULL, chat_id TEXT NOT NULL, name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', detail TEXT,
      PRIMARY KEY (merchant_id,campaign_id,chat_id),
      FOREIGN KEY (merchant_id,campaign_id) REFERENCES whatsapp_campaigns(merchant_id,id)
    );
    CREATE INDEX IF NOT EXISTS whatsapp_campaign_pending ON whatsapp_campaign_destinations(merchant_id,campaign_id,state);
    UPDATE whatsapp_campaign_destinations SET state='unknown',detail='Сервер перезапустился во время передачи сообщения.'
      WHERE state='sending';
  `);

  const base = root + '/campaigns';
  const ids = z.array(groupId).min(1).max(5000).transform(value => [...new Set(value)]);
  const schema = z.object({ id: z.uuid(), group_ids: ids, body: message }).strict();
  const find = db.prepare('SELECT * FROM whatsapp_campaigns WHERE merchant_id=? AND id=?');
  const setCampaign = db.prepare('UPDATE whatsapp_campaigns SET state=? WHERE merchant_id=? AND id=?');
  const setDestination = db.prepare('UPDATE whatsapp_campaign_destinations SET state=?,detail=? WHERE merchant_id=? AND campaign_id=? AND chat_id=?');
  const queued = db.prepare("SELECT chat_id FROM whatsapp_campaign_destinations WHERE merchant_id=? AND campaign_id=? AND state='queued' ORDER BY rowid LIMIT 1");
  const count = db.prepare('SELECT state,COUNT(*) AS total FROM whatsapp_campaign_destinations WHERE merchant_id=? AND campaign_id=? GROUP BY state');

  function finish(merchant, id) {
    if (queued.get(merchant, id)) return;
    db.prepare("UPDATE whatsapp_campaigns SET state='finished',body='' WHERE merchant_id=? AND id=?").run(merchant, id);
  }

  app.post(base, { ...action, bodyLimit: 4700000 }, async req => {
    const merchant = req.company.id;
    const input = schema.parse(req.body);
    const current = connection(merchant);
    if (!current) throw new AppError('WHATSAPP_NOT_CONNECTED', 'Подключите WhatsApp.', 409);
    const fingerprint = hash(JSON.stringify(input));
    const replay = () => {
      const existing = find.get(merchant, input.id);
      if (!existing) return false;
      if (existing.channel !== current.key || existing.fingerprint !== fingerprint) {
        throw new AppError('CAMPAIGN_CONFLICT', 'Этот запуск уже сохранён с другим содержимым.', 409);
      }
      return true;
    };
    if (replay()) return { id: input.id };
    const groups = new Map((await current.groups()).map(group => [group.id, group.name || group.id]));
    if (input.group_ids.some(id => !groups.has(id))) {
      throw new AppError('WHATSAPP_GROUP_UNAVAILABLE', 'Некоторые группы больше недоступны. Обновите список получателей.', 409);
    }
    return store.transaction(() => {
      if (replay()) return { id: input.id };
      if (db.prepare("SELECT 1 FROM whatsapp_campaigns WHERE merchant_id=? AND channel=? AND state IN ('queued','paused')").get(merchant, current.key)) {
        throw new AppError('CAMPAIGN_ACTIVE', 'Для этого аккаунта уже есть рассылка в работе или на паузе.', 409);
      }
      db.prepare('INSERT INTO whatsapp_campaigns(id,merchant_id,channel,body,fingerprint,created_at) VALUES (?,?,?,?,?,?)')
        .run(input.id, merchant, current.key, JSON.stringify(input.body), fingerprint, Date.now());
      const add = db.prepare('INSERT INTO whatsapp_campaign_destinations(merchant_id,campaign_id,chat_id,name) VALUES (?,?,?,?)');
      for (const id of input.group_ids) add.run(merchant, input.id, id, groups.get(id));
      return { id: input.id };
    });
  });

  app.get(base, action, async req => {
    const merchant = req.company.id;
    const current = connection(merchant);
    if (!current) return { campaign: null };
    const latest = db.prepare('SELECT id,state FROM whatsapp_campaigns WHERE merchant_id=? AND channel=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(merchant, current.key);
    if (!latest) return { campaign: null };
    const results = db.prepare('SELECT name,state,detail FROM whatsapp_campaign_destinations WHERE merchant_id=? AND campaign_id=? ORDER BY rowid').all(merchant, latest.id);
    return { campaign: { ...latest, counts: Object.fromEntries(count.all(merchant, latest.id).map(row => [row.state, row.total])), results } };
  });

  app.put(base + '/:id', action, async req => {
    const merchant = req.company.id;
    const id = z.uuid().parse(req.params.id);
    const { run } = z.object({ run: z.boolean() }).strict().parse(req.body);
    const campaign = find.get(merchant, id);
    if (!campaign || connection(merchant)?.key !== campaign.channel) throw new AppError('NOT_FOUND', 'Рассылка не найдена.', 404);
    if (campaign.state !== 'finished') setCampaign.run(run ? 'queued' : 'paused', merchant, id);
    return { ok: true };
  });

  let active;
  let stopping = false;
  async function tick() {
    const campaigns = db.prepare("SELECT * FROM whatsapp_campaigns WHERE state='queued' ORDER BY created_at").all();
    for (const campaign of campaigns) {
      const { merchant_id: merchant, id } = campaign;
      const item = queued.get(merchant, id);
      if (!item) { finish(merchant, id); continue; }
      const current = connection(merchant, { resume: true });
      if (!current || current.key !== campaign.channel) continue;
      const mark = (state, detail = null) => setDestination.run(state, detail, merchant, id, item.chat_id);
      mark('sending');
      try {
        await current.send(item.chat_id, JSON.parse(campaign.body));
        mark('accepted');
      } catch (error) {
        if (error.statusCode === 429 || Number(error.data) === 429 || error.code === 'WHATSAPP_NOT_CONNECTED') {
          mark('queued', 'Отправка приостановлена. Проверьте соединение и ограничения WhatsApp.');
          setCampaign.run('paused', merchant, id);
        } else {
          mark('unknown', 'Подтверждение отправки не получено. Проверьте чат перед повтором.');
        }
      }
      finish(merchant, id);
      return;
    }
  }

  const timer = background === false ? null : setInterval(() => {
    if (active || stopping) return;
    active = tick().catch(() => app.log.error('WhatsApp campaign worker failed')).finally(() => { active = undefined; });
  }, 5000);
  timer?.unref();
  return async () => { stopping = true; clearInterval(timer); await active; };
}
