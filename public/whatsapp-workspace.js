const root = '/account/whatsapp-workspace';
const get = id => document.getElementById(id);
const notice = get('notice');
let view = 'chats';
let chats = [];
let groups = [];
let chatNext = null;
let groupNext = null;
let selected;
let messageNext = null;
let busy = false;
let qrUrl;
let directChannel = false;
let importTimer;
let campaignTimer;
let campaignId;
let campaignAttempt;
let importOffset = 0;
const recipients = new Set();

async function api(path = '', method = 'GET', body, binary = false) {
  const response = await fetch(root + path, {
    method, cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  if (response.ok && binary) return response.blob();
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'Запрос не выполнен.');
  return result;
}

function run(action) {
  if (busy) return;
  busy = true;
  notice.textContent = '';
  const controls = [...document.querySelectorAll('button:not(:disabled)')];
  controls.forEach(button => { button.disabled = true; });
  return Promise.resolve().then(action).catch(error => {
    notice.textContent = error.message;
  }).finally(() => {
    controls.forEach(button => { button.disabled = false; });
    busy = false;
  });
}

function route(id) {
  return '/chats/' + encodeURIComponent(id);
}

function hideQR() {
  get('qr-area').hidden = true;
  get('qr').removeAttribute('src');
  if (qrUrl) URL.revokeObjectURL(qrUrl);
  qrUrl = undefined;
}

async function configure() {
  const { configured, legacy, direct } = await api();
  directChannel = direct;
  get('group-import').hidden = !direct;
  get('connection').hidden = direct;
  get('linked').hidden = !legacy;
  get('workspace').hidden = !configured;
  if (configured) await refresh();
}

async function loadChats(offset = 0) {
  const data = await api('/chats?offset=' + offset);
  chats = offset ? chats.concat(data.chats) : data.chats;
  chatNext = data.next;
}

async function loadGroups(offset = 0) {
  const data = await api('/groups?offset=' + offset + (directChannel && view === 'compose' ? '&all=1' : ''));
  groups = offset ? groups.concat(data.groups) : data.groups;
  groupNext = data.next;
}

function text(tag, value) {
  const item = document.createElement(tag);
  item.textContent = value;
  return item;
}

function renderList() {
  const filter = get('search').value.trim().toLocaleLowerCase();
  const list = view === 'groups' ? groups : chats.filter(chat => chat.archived === (view === 'archive'));
  const items = list.filter(item => [item.name, item.city, item.topic].join(' ').toLocaleLowerCase().includes(filter));
  get('items').replaceChildren(...items.map(item => {
    const li = document.createElement('li');
    const button = text('button', [item.name, item.city, item.topic].filter(Boolean).join(' · '));
    button.className = 'secondary';
    button.onclick = () => run(() => openChat(item));
    li.append(button);
    return li;
  }));
  if (!items.length) get('items').append(text('li', 'В загруженном списке ничего нет.'));
  get('more').hidden = (view === 'groups' ? groupNext : chatNext) === null;
}

function options(select, values) {
  const current = select.value;
  select.replaceChildren(new Option('Все', ''), ...[...new Set(values.filter(Boolean))].sort().map(value => new Option(value, value)));
  select.value = [...select.options].some(option => option.value === current) ? current : '';
}

function matchingGroups(city = get('city').value, topic = get('topic').value) {
  return groups.filter(group => (!city || group.city === city) && (!topic || group.topic === topic));
}

function updateRecipientCount() {
  const count = recipients.size;
  get('selected-groups').textContent = 'Выбрано групп: ' + count;
  get('clear-group-selection').hidden = count === 0;
}

function renderRecipients() {
  options(get('city'), groups.map(group => group.city));
  options(get('topic'), groups.map(group => group.topic));
  const filtered = matchingGroups();
  get('recipients').replaceChildren(...filtered.map(group => {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = recipients.has(group.id);
    checkbox.onchange = () => {
      if (checkbox.checked) recipients.add(group.id);
      else recipients.delete(group.id);
      updateRecipientCount();
    };
    const label = document.createElement('label');
    label.append(checkbox, group.name);
    return label;
  }));
  if (!filtered.length) get('recipients').append(text('p', 'Групп в этом списке пока нет.'));
  updateRecipientCount();
  get('select-all-groups').hidden = filtered.length === 0 && groupNext === null;
  get('more-groups').hidden = groupNext === null;
}

async function refresh() {
  if (view === 'groups' || view === 'compose') await loadGroups();
  else await loadChats();
  if (view === 'compose') {
    renderRecipients();
    await campaignStatus();
  }
  else renderList();
  if (selected && view !== 'compose') {
    const item = (view === 'groups' ? groups : chats).find(item => item.id === selected.id);
    if (item) { selected = item; renderChat(); await messages(); }
  }
}

function renderChat() {
  get('chat-name').textContent = selected.name;
  get('archive').hidden = selected.archived === undefined;
  get('archive').textContent = selected.archived ? 'Вернуть из архива' : 'Архивировать';
  get('labels').hidden = view !== 'groups';
  get('labels').elements.city.value = selected.city || '';
  get('labels').elements.topic.value = selected.topic || '';
}

async function messages(offset = 0) {
  const result = await api(route(selected.id) + '/messages?offset=' + offset);
  messageNext = result.next;
  const rows = result.messages.slice().reverse().map(message => {
    const item = document.createElement('li');
    item.dataset.own = String(Boolean(message.from_me));
    const when = message.timestamp ? new Date(message.timestamp * 1000).toLocaleString('ru') : '';
    item.append(text('small', [message.from_me ? 'Вы' : message.sender, when].filter(Boolean).join(' · ')),
      text('p', message.text || (message.type ? '[' + message.type + ']' : '')));
    return item;
  });
  const list = get('messages');
  if (offset) {
    const before = list.scrollHeight;
    list.prepend(...rows);
    list.scrollTop += list.scrollHeight - before;
  } else {
    list.replaceChildren(...rows);
    list.scrollTop = list.scrollHeight;
  }
  get('older').hidden = messageNext === null;
}

async function openChat(item) {
  selected = item;
  get('send').reset();
  get('messages').replaceChildren();
  get('older').hidden = true;
  renderChat();
  get('conversation').hidden = false;
  await messages();
}

async function payload(form) {
  const text = form.elements.text.value.trim();
  const file = form.elements.image.files[0];
  if (!text && !file) throw new Error('Добавьте текст или фото.');
  if (!file) return { text };
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 3 * 1024 * 1024) throw new Error('Выберите JPEG, PNG или WebP до 3 МБ.');
  const image = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Не удалось прочитать фото.'));
    reader.readAsDataURL(file);
  });
  return { text, image };
}

function submit(id, action) {
  const form = get(id);
  form.onsubmit = event => { event.preventDefault(); run(() => action(form)); };
}

submit('connect', async form => {
  await api('', 'PUT', { token: form.elements.token.value.trim() });
  form.reset();
  hideQR();
  selected = undefined;
  recipients.clear();
  chats = [];
  groups = [];
  get('items').replaceChildren();
  get('messages').replaceChildren();
  get('recipients').replaceChildren();
  get('conversation').hidden = true;
  await configure();
});
get('qr-button').onclick = () => run(async () => {
  hideQR();
  qrUrl = URL.createObjectURL(await api('/qr', 'GET', undefined, true));
  get('qr').src = qrUrl;
  get('qr-area').hidden = false;
});
get('disconnect').onclick = () => {
  if (!confirm('Удалить токен канала из MBusiness? Чтобы отвязать само устройство, используйте настройки WhatsApp.')) return;
  run(async () => {
    await api('', 'DELETE');
    hideQR();
    selected = undefined;
    recipients.clear();
    chats = [];
    groups = [];
    get('items').replaceChildren();
    get('messages').replaceChildren();
    get('recipients').replaceChildren();
    get('conversation').hidden = true;
    await configure();
  });
};
for (const button of document.querySelectorAll('[data-view]')) button.onclick = () => run(async () => {
  view = button.dataset.view;
  for (const tab of document.querySelectorAll('[data-view]')) tab.setAttribute('aria-pressed', String(tab === button));
  selected = undefined;
  get('conversation').hidden = true;
  get('join-panel').hidden = view !== 'groups';
  get('inbox').hidden = view === 'compose';
  get('compose').hidden = view !== 'compose';
  await refresh();
});
get('refresh').onclick = () => run(async () => {
  if (view === 'groups' && directChannel) await importStatus();
  await refresh();
});
get('search').oninput = renderList;
get('city').onchange = renderRecipients;
get('topic').onchange = renderRecipients;
get('select-all-groups').onclick = () => run(async () => {
  const city = get('city').value;
  const topic = get('topic').value;
  while (groupNext !== null) {
    const offset = groupNext;
    await loadGroups(offset);
    if (groupNext !== null && groupNext <= offset) throw new Error('Не удалось загрузить все группы.');
  }
  const matching = matchingGroups(city, topic);
  recipients.clear();
  for (const group of matching) recipients.add(group.id);
  renderRecipients();
});
get('clear-group-selection').onclick = () => run(() => {
  recipients.clear();
  renderRecipients();
});
get('more').onclick = () => run(async () => {
  if (view === 'groups') await loadGroups(groupNext);
  else await loadChats(chatNext);
  renderList();
});
get('more-groups').onclick = () => run(async () => { await loadGroups(groupNext); renderRecipients(); });
get('older').onclick = () => run(() => messages(messageNext));
get('archive').onclick = () => run(async () => {
  await api(route(selected.id) + '/archive', 'POST', { archive: !selected.archived });
  selected = undefined;
  get('conversation').hidden = true;
  await refresh();
});
submit('labels', async form => {
  await api('/groups/' + encodeURIComponent(selected.id) + '/labels', 'PUT', {
    city: form.elements.city.value,
    topic: form.elements.topic.value
  });
  await refresh();
});
submit('send', async form => {
  await api(route(selected.id) + '/send', 'POST', await payload(form));
  form.reset();
  notice.textContent = 'Сообщение принято к отправке.';
  await messages();
});
submit('join', async form => {
  const links = [...new Set(form.elements.links.value.trim().split(/\s+/).filter(Boolean))];
  if (links.length > 20) throw new Error('Добавьте до 20 приглашений за один раз.');
  const results = get('join-results');
  results.replaceChildren();
  for (const [index, link] of links.entries()) {
    const item = text('li', 'Приглашение ' + (index + 1));
    results.append(item);
    try {
      const result = await api('/join', 'POST', { link });
      item.append(' · ' + (importStates[result.state] || result.state) + (result.detail ? ' · ' + result.detail : ''));
    } catch (error) { item.append(' · ' + error.message); }
  }
  await refresh();
});
const importStates = {
  pending: 'В очереди · запрос не отправлен',
  processing: 'Запрос обрабатывается',
  archived: 'Вступление подтверждено · в архиве',
  archive_unconfirmed: 'Вступление подтверждено · архивация не подтверждена',
  approval_requested: 'Заявка отправлена · ожидает одобрения',
  not_sent: 'Запрос не отправлен',
  transport_error: 'Ошибка связи · ответ WhatsApp не получен',
  rate_limited: 'WhatsApp сообщил об ограничении · очередь на паузе',
  group_full: 'В группе нет свободных мест',
  rejected: 'WhatsApp отклонил запрос',
  reply_without_membership: 'WhatsApp ответил без подтверждения участия или заявки',
  interrupted: 'Попытка прервана перезапуском сервера',
  unavailable: 'Приглашение недоступно',
  unconfirmed: 'Старая попытка · причина не сохранена'
};

async function importStatus() {
  clearTimeout(importTimer);
  const { enabled, counts, recent, more } = await api('/group-import?offset=' + importOffset);
  const summary = Object.entries(importStates).filter(([state]) => counts[state])
    .map(([state, label]) => label + ': ' + counts[state]);
  get('import-progress').textContent = summary.join('  |  ') || 'Очередь пуста.';
  get('import-recent').replaceChildren(...recent.map(item =>
    text('li', (item.name || 'Приглашение …' + item.code.slice(-6)) + ' · ' +
      (importStates[item.state] || item.state) + (item.detail ? ' · ' + item.detail : ''))
  ));
  get('import-start').hidden = enabled || !(counts.pending || counts.rate_limited || counts.not_sent);
  get('import-pause').hidden = !enabled;
  get('import-previous').hidden = importOffset === 0;
  get('import-next').hidden = !more;
  if (enabled && view === 'groups' && importOffset === 0) {
    importTimer = setTimeout(() => importStatus().catch(error => { notice.textContent = error.message; }), 8000);
  }
}

get('import-previous').onclick = () => run(async () => { importOffset = Math.max(0, importOffset - 30); await importStatus(); });
get('import-next').onclick = () => run(async () => { importOffset += 30; await importStatus(); });

submit('import-file', async form => {
  const file = form.elements.invites.files[0];
  if (!file || file.size > 8 * 1024 * 1024) throw new Error('Выберите JSON до 8 МБ.');
  const data = JSON.parse(await file.text());
  if (!Array.isArray(data?.links)) throw new Error('Выберите выгрузку, в которой есть список links.');
  const codes = new Set();
  for (const item of data.links) {
    if ((item?.type && item.type !== 'whatsapp_invite') || typeof item?.url !== 'string') continue;
    const match = /^https:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{14,22})\/?(?:[?#][^\s]*)?$/.exec(item.url.trim());
    if (match) codes.add(match[1]);
  }
  if (!codes.size) throw new Error('В файле нет подходящих приглашений WhatsApp.');
  const items = [...codes];
  let added = 0;
  for (let offset = 0; offset < items.length; offset += 100) {
    const result = await api('/group-import', 'POST', { codes: items.slice(offset, offset + 100) });
    added += result.added;
    notice.textContent = 'Обработано ' + Math.min(offset + 100, items.length) + ' из ' + items.length + ' приглашений.';
  }
  notice.textContent = 'Добавлено в очередь: ' + added + '. Приглашений в файле: ' + items.length + '.';
  form.reset();
  importOffset = 0;
  await importStatus();
});

get('import-start').onclick = () => run(async () => {
  await api('/group-import', 'PUT', { run: true });
  await importStatus();
});
get('import-pause').onclick = () => run(async () => {
  await api('/group-import', 'PUT', { run: false });
  await importStatus();
});

const campaignStates = {
  queued: 'В очереди', sending: 'Передаётся в WhatsApp', accepted: 'Принято WhatsApp',
  unknown: 'Результат неизвестен'
};

async function campaignStatus() {
  clearTimeout(campaignTimer);
  const { campaign } = await api('/campaigns');
  campaignId = campaign?.id;
  get('campaign-pause').hidden = campaign?.state !== 'queued';
  get('campaign-resume').hidden = campaign?.state !== 'paused';
  get('campaign-progress').textContent = campaign ? [
    { queued: 'Рассылка в работе', paused: 'Рассылка на паузе', finished: 'Очередь обработана' }[campaign.state],
    ...Object.entries(campaign.counts).map(([state, count]) => campaignStates[state] + ': ' + count)
  ].join(' · ') : '';
  get('campaign-results').replaceChildren(...(campaign?.results || []).map(item =>
    text('li', item.name + ' · ' + campaignStates[item.state] + (item.detail ? ' · ' + item.detail : ''))));
  if (view === 'compose' && campaign?.state === 'queued') {
    campaignTimer = setTimeout(() => campaignStatus().catch(error => { notice.textContent = error.message; }), 8000);
  }
}

for (const [button, resume] of [['campaign-pause', false], ['campaign-resume', true]]) {
  get(button).onclick = () => run(async () => {
    await api('/campaigns/' + encodeURIComponent(campaignId), 'PUT', { run: resume });
    await campaignStatus();
  });
}

submit('campaign', async form => {
  const destinations = [...recipients];
  if (!destinations.length) throw new Error('Выберите группы для рассылки.');
  const body = await payload(form);
  if (!confirm('Поставить в очередь рассылку в ' + destinations.length + ' групп?')) return;
  const input = { group_ids: destinations, body };
  const signature = JSON.stringify(input);
  if (campaignAttempt?.signature !== signature) campaignAttempt = { id: crypto.randomUUID(), signature };
  await api('/campaigns', 'POST', { ...input, id: campaignAttempt.id });
  campaignAttempt = undefined;
  recipients.clear();
  form.reset();
  renderRecipients();
  notice.textContent = 'Поставлено в очередь: ' + destinations.length + ' групп.';
  await campaignStatus();
});
document.querySelector('[data-view="chats"]').setAttribute('aria-pressed', 'true');
run(configure);
