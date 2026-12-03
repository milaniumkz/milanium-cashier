import { z } from 'zod';
import { AppError } from './db.js';
import { joinError } from './whatsapp-join-result.js';

const invite = z.string().regex(/^[A-Za-z0-9]{14,22}$/);
const imports = z.object({ codes: z.array(invite).min(1).max(100) }).strict();
const cities = [
  ['Астана', /(?:^|[^\p{L}])(?:астан[аыеу]|astana|нур[ -]?султан)(?=$|[^\p{L}])/iu],
  ['Алматы', /(?:^|[^\p{L}])(?:алматы|алмата|almaty)(?=$|[^\p{L}])/iu],
  ['Шымкент', /(?:^|[^\p{L}])(?:шымкент|чимкент|shymkent)(?=$|[^\p{L}])/iu],
  ['Караганда', /(?:^|[^\p{L}])(?:караганда|қарағанды|karaganda)(?=$|[^\p{L}])/iu],
  ['Павлодар', /(?:^|[^\p{L}])(?:павлодар|pavlodar)(?=$|[^\p{L}])/iu],
  ['Актобе', /(?:^|[^\p{L}])(?:актобе|ақтөбе|aktobe)(?=$|[^\p{L}])/iu],
  ['Атырау', /(?:^|[^\p{L}])(?:атырау|atyrau)(?=$|[^\p{L}])/iu],
  ['Костанай', /(?:^|[^\p{L}])(?:костанай|қостанай|kostanay)(?=$|[^\p{L}])/iu],
  ['Акмол', /(?:^|[^\p{L}])(?:акмол|ақмол)(?=$|[^\p{L}])/iu]
];
const topics = [
  ['Купля-продажа', /купи[\s-]*продай|барахолк|сату|сатып алу/iu],
  ['Объявления и реклама', /объявлени|реклам|жарнама/iu],
  ['Жилые комплексы', /(?:^|[^\p{L}])жк(?=$|[^\p{L}])|жилой комплекс|тұрғын үй кешені/iu],
  ['Работа', /ваканси|работа|жұмыс/iu],
  ['Родители и дети', /мамочки|мамы|детски|ата-аналар/iu],
  ['Недвижимость', /недвижимост|аренда квартир|посуточно/iu]
];

export function groupCategories(name) {
  return {
    city: cities.find(([, pattern]) => pattern.test(name))?.[0] || '',
    topic: topics.find(([, pattern]) => pattern.test(name))?.[0] || ''
  };
}

export function registerWhatsAppGroupImport(app, { root, store, channel, action, background }) {
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_group_imports (
      merchant_id TEXT NOT NULL REFERENCES merchants(id), channel TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (merchant_id,channel)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_group_invites (
      merchant_id TEXT NOT NULL REFERENCES merchants(id), channel TEXT NOT NULL,
      code TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', name TEXT, detail TEXT,
      updated_at INTEGER NOT NULL, PRIMARY KEY (merchant_id,channel,code)
    );
    CREATE INDEX IF NOT EXISTS whatsapp_group_invites_pending ON whatsapp_group_invites(merchant_id,channel,state,updated_at);
  `);
  if (!db.prepare('PRAGMA table_info(whatsapp_group_invites)').all().some(column => column.name === 'detail')) {
    db.exec('ALTER TABLE whatsapp_group_invites ADD COLUMN detail TEXT');
  }
  db.prepare("UPDATE whatsapp_group_invites SET state='interrupted', detail=? WHERE state='processing'")
    .run('Сервер перезапустился во время попытки. Ответ WhatsApp не сохранён.');
  const base = root + '/group-import';
  const account = req => [req.company.id, channel.identity(req.company.id)];
  const enabled = db.prepare('SELECT enabled FROM whatsapp_group_imports WHERE merchant_id=? AND channel=?');
  const ensure = db.prepare('INSERT INTO whatsapp_group_imports (merchant_id,channel) VALUES (?,?) ON CONFLICT DO NOTHING');
  const enqueue = db.prepare('INSERT INTO whatsapp_group_invites (merchant_id,channel,code,updated_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING');
  const setEnabled = db.prepare('UPDATE whatsapp_group_imports SET enabled=? WHERE merchant_id=? AND channel=?');
  const setState = db.prepare('UPDATE whatsapp_group_invites SET state=?, name=?, detail=?, updated_at=? WHERE merchant_id=? AND channel=? AND code=?');
  const next = db.prepare("SELECT code FROM whatsapp_group_invites WHERE merchant_id=? AND channel=? AND state IN ('pending','rate_limited','not_sent') ORDER BY CASE WHEN state='pending' THEN 1 ELSE 0 END, updated_at,rowid LIMIT 1");
  const tag = db.prepare('INSERT INTO whatsapp_group_labels VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING');

  app.get(base, action, async req => {
    const filter = account(req);
    const counts = db.prepare('SELECT state,COUNT(*) AS total FROM whatsapp_group_invites WHERE merchant_id=? AND channel=? GROUP BY state').all(...filter);
    const offset = z.coerce.number().int().min(0).max(100000).default(0).parse(req.query.offset);
    const recent = db.prepare("SELECT code,state,name,detail FROM whatsapp_group_invites WHERE merchant_id=? AND channel=? AND state!='pending' ORDER BY updated_at DESC,rowid DESC LIMIT 30 OFFSET ?").all(...filter, offset);
    return { enabled: Boolean(enabled.get(...filter)?.enabled), counts: Object.fromEntries(counts.map(row => [row.state, row.total])), recent, more: counts.some(row => row.state !== 'pending') && counts.filter(row => row.state !== 'pending').reduce((sum, row) => sum + row.total, 0) > offset + 30 };
  });
  app.post(base, action, async req => {
    const filter = account(req);
    const { codes } = imports.parse(req.body);
    const added = store.transaction(() => {
      ensure.run(...filter);
      const now = Date.now();
      return codes.reduce((count, code) => count + Number(enqueue.run(...filter, code, now).changes), 0);
    });
    return { added };
  });
  app.put(base, action, async req => {
    const filter = account(req);
    const { run } = z.object({ run: z.boolean() }).strict().parse(req.body);
    ensure.run(...filter);
    setEnabled.run(Number(run), ...filter);
    return { enabled: run };
  });

  let active;
  let stopping = false;
  async function tick() {
    const jobs = db.prepare('SELECT merchant_id,channel FROM whatsapp_group_imports WHERE enabled=1').all();
    for (const job of jobs) {
      const id = job.merchant_id;
      const filter = [id, job.channel];
      const item = next.get(...filter);
      if (!item) { setEnabled.run(0, ...filter); continue; }
      const state = channel.status(id).state;
      if (state === 'offline') {
        try { channel.start(id); } catch { /* A server connection slot is not available yet. */ }
      }
      if (state !== 'connected' || channel.identity(id) !== job.channel) continue;
      const mark = (state, name = null, detail = null) => setState.run(state, name, detail, Date.now(), ...filter, item.code);
      mark('processing');
      let joined;
      try { joined = await channel.join(id, item.code); }
      catch (error) { joined = joinError(error); }
      if (joined?.state !== 'joined') {
        mark(joined?.state || 'reply_without_membership', joined?.name, joined?.detail);
        if (['rate_limited', 'not_sent', 'transport_error'].includes(joined?.state)) setEnabled.run(0, ...filter);
        return;
      }
      const categories = groupCategories(joined.name || '');
      tag.run(...filter, joined.id, categories.city, categories.topic);
      try {
        if (channel.identity(id) !== job.channel) throw new AppError('WHATSAPP_CHANNEL_CHANGED', 'Аккаунт WhatsApp изменился.', 409);
        await channel.archive(id, joined.id, true);
        mark('archived', joined.name);
      } catch {
        mark('archive_unconfirmed', joined.name, 'Вступление подтверждено. WhatsApp не подтвердил архивацию.');
      }
      return;
    }
  }

  const timer = background === false ? null : setInterval(() => {
    if (active || stopping) return;
    active = tick().catch(() => app.log.error('WhatsApp group import worker failed')).finally(() => { active = undefined; });
  }, 5000);
  timer?.unref();
  return async () => { stopping = true; clearInterval(timer); await active; };
}
