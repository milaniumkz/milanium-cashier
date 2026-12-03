import { getBinaryNodeChild } from '@whiskeysockets/baileys';

export function joinError(error) {
  if (error?.code === 'WHATSAPP_NOT_CONNECTED' || error?.message === 'Connection Closed') {
    return { state: 'not_sent', detail: 'Соединение с WhatsApp закрыто до отправки запроса.' };
  }
  const code = Number(error?.data);
  if (!Number.isInteger(code) || code < 100 || code > 999) {
    const timedOut = error?.output?.statusCode === 408 || /timed out|timeout/i.test(error?.message || '');
    return { state: 'transport_error', detail: timedOut
      ? 'Истекло время ожидания ответа WhatsApp. Доставку запроса подтвердить нельзя.'
      : 'Соединение прервалось без ответа WhatsApp. Доставку запроса подтвердить нельзя.' };
  }
  const reason = String(error.message || '').trim().toLowerCase().replace(/[_-]/g, ' ');
  const detail = 'Код ответа WhatsApp: ' + code + '.';
  if (/already (?:requested|pending)|(?:approval|join) request (?:already )?(?:sent|pending)/.test(reason)) return { state: 'approval_requested', detail };
  if (code === 429 || /rate limit|too many (?:requests|joins)|group join limit/.test(reason)) return { state: 'rate_limited', detail };
  if (/group (?:is )?full|too many participants/.test(reason)) return { state: 'group_full', detail };
  if (code === 404 || code === 410 || /invalid invite|invite (?:expired|revoked)/.test(reason)) return { state: 'unavailable', detail };
  if (code === 403) return { state: 'rejected', detail: detail + ' WhatsApp отказал в доступе.' };
  return { state: 'rejected', detail };
}

export function joinReply(reply) {
  const group = getBinaryNodeChild(reply, 'group');
  const result = getBinaryNodeChild(reply, 'membership_approval_request') ||
    getBinaryNodeChild(group, 'membership_approval_request');
  const state = result?.attrs?.status || result?.attrs?.state;
  if (result && (!state || ['sent', 'requested', 'pending', 'created'].includes(state))) {
    return { state: 'approval_requested', detail: 'WhatsApp подтвердил, что заявка ожидает одобрения администратора.' };
  }
  const id = group?.attrs?.jid;
  if (id && /^[\d-]{10,31}@g\.us$/.test(id)) return { state: 'joined', id, name: group.attrs.subject };
  return { state: 'reply_without_membership', detail: 'WhatsApp ответил на запрос, но не вернул подтверждение участия или заявки.' };
}
